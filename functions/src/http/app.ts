import { createHash } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { claimResume, claimTurn } from '../core/claim';
import { resolvePlan } from '../core/quota';
import { chatRef, entitlementRef, turnRef } from '../core/refs';
import { ApiError } from '../errors';
import { auth, db } from '../firebase';
import { logEvent } from '../obs/log';
import type { CharacterDoc, ChatDoc, EntitlementDoc, TurnDoc } from '../types';
import { serveTurnStream } from './stream';

const KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_TEXT = 2000;

const uidOf = (res: Response): string => res.locals.uid as string;

async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const match = /^Bearer (.+)$/.exec(req.get('authorization') ?? '');
  if (!match) throw new ApiError(401, 'unauthenticated', '인증 토큰이 필요합니다.');
  try {
    const decoded = await auth().verifyIdToken(match[1]);
    res.locals.uid = decoded.uid;
  } catch (e) {
    logEvent('auth_rejected', { reason: (e as { code?: string }).code ?? String(e) }, 'warn');
    throw new ApiError(401, 'unauthenticated', '인증 토큰이 유효하지 않습니다.');
  }
  next();
}

export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(requireAuth);

  app.post('/v1/chats', async (req, res) => {
    const characterId = (req.body as { characterId?: unknown } | undefined)?.characterId;
    if (typeof characterId !== 'string' || !/^[a-z0-9-]{1,40}$/.test(characterId)) throw new ApiError(400, 'invalid_request', 'characterId가 필요합니다.');
    const uid = uidOf(res);
    const [characterSnap, entSnap] = await Promise.all([db().doc(`characters/${characterId}`).get(), entitlementRef(uid).get()]);
    const character = characterSnap.data() as CharacterDoc | undefined;
    if (!character) throw new ApiError(404, 'not_found', '캐릭터를 찾을 수 없습니다.');
    const plan = resolvePlan(entSnap.data() as EntitlementDoc | undefined, new Date());
    if (character.premiumOnly && plan !== 'premium') throw new ApiError(403, 'entitlement_required', '구독이 필요한 캐릭터입니다.');

    const ref = db().collection('chats').doc();
    await ref.set({
      uid,
      characterId,
      seriesId: character.seriesId,
      premiumOnly: character.premiumOnly,
      activeTurnId: null,
      turnCount: 0,
      createdAt: FieldValue.serverTimestamp(),
    } as unknown as ChatDoc);
    res.status(201).json({ chatId: ref.id, characterId, seriesId: character.seriesId });
  });

  app.post('/v1/chats/:chatId/turns', async (req, res) => {
    const turnId = req.get('idempotency-key') ?? '';
    if (!KEY_PATTERN.test(turnId)) throw new ApiError(400, 'invalid_request', 'Idempotency-Key 헤더가 없거나 형식이 틀렸습니다.');
    const text = (req.body as { text?: unknown } | undefined)?.text;
    if (typeof text !== 'string' || text.trim().length === 0 || text.length > MAX_TEXT) {
      throw new ApiError(400, 'invalid_request', `text는 1~${MAX_TEXT}자여야 합니다.`);
    }
    const uid = uidOf(res);
    const { chatId } = req.params;
    const requestHash = createHash('sha256').update(JSON.stringify({ text })).digest('hex');
    const claim = await claimTurn({ uid, chatId, turnId, text, requestHash });
    if (claim.kind === 'reject') logEvent('turn_rejected', { chatId, turnId, code: claim.code, status: claim.status });
    await serveTurnStream(res, { uid, chatId, turnId, after: 0, via: 'post' }, claim);
  });

  app.get('/v1/chats/:chatId/turns/:turnId/events', async (req, res) => {
    const raw = req.query.after;
    const after = raw === undefined ? 0 : Number(raw);
    if (!Number.isInteger(after) || after < 0) throw new ApiError(400, 'invalid_request', 'after는 0 이상의 정수여야 합니다.');
    const uid = uidOf(res);
    const { chatId, turnId } = req.params;
    const claim = await claimResume({ uid, chatId, turnId });
    await serveTurnStream(res, { uid, chatId, turnId, after, via: 'resume' }, claim);
  });

  app.get('/v1/chats/:chatId/turns/:turnId', async (req, res) => {
    const { chatId, turnId } = req.params;
    const [chatSnap, turnSnap] = await Promise.all([chatRef(chatId).get(), turnRef(chatId, turnId).get()]);
    const turn = turnSnap.data() as TurnDoc | undefined;
    if (chatSnap.get('uid') !== uidOf(res) || !turn) throw new ApiError(404, 'not_found', '채팅 또는 턴을 찾을 수 없습니다.');
    res.json({
      turnId,
      status: turn.status,
      attempt: turn.attempt,
      replyText: turn.status === 'completed' ? turn.replyText : undefined,
      finishReason: turn.finishReason ?? null,
      error: turn.error ?? null,
    });
  });

  app.use((_req, _res) => {
    throw new ApiError(404, 'not_found', '없는 경로입니다.');
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      // 스트림이 시작된 뒤에는 상태 코드를 바꿀 수 없다. 닫기만 한다.
      if (!res.writableEnded) res.end();
      return;
    }
    if (err instanceof ApiError) {
      if (err.retryAfterSec) res.set('Retry-After', String(err.retryAfterSec));
      res.status(err.status).json({ error: { code: err.code, message: err.message } });
      return;
    }
    logEvent('request_failed', { message: String(err) }, 'error');
    res.status(500).json({ error: { code: 'internal', message: '서버 오류가 발생했습니다.' } });
  });

  return app;
}
