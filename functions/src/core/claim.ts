import { randomUUID } from 'node:crypto';
import { FieldValue, Timestamp, type DocumentReference, type Transaction } from 'firebase-admin/firestore';
import { config, type Plan } from '../config';
import { db } from '../firebase';
import type { ChatDoc, EntitlementDoc, TurnDoc, UsageDailyDoc } from '../types';
import { checkQuota, resolvePlan, secondsUntilNextUtcDay, utcDay } from './quota';
import { leaseEndsAtMs, leaseExpired } from './lease';
import { chatRef, entitlementRef, turnRef, usageRef } from './refs';
import { writeFailure } from './turn-state';

/**
 * 요청이 턴에 대해 무엇을 할지 정한다. 전부 Firestore 트랜잭션 한 번 안에서 결정하므로
 * 같은 키의 요청이 동시에 와도 "생성한다"는 답은 하나만 나온다.
 */
export type ClaimResult =
  /** 이 요청이 생성한다(새 턴이거나, 임대가 만료된 턴을 넘겨받음). */
  | { kind: 'run'; attempt: number; startSeq: number; runId: string; userText: string; plan: Plan }
  /** 다른 요청이 생성 중이거나 이미 끝났다. 저장된 이벤트를 따라간다. */
  | { kind: 'tail' }
  | { kind: 'reject'; status: number; code: string; message: string; retryAfterSec?: number };

const NOT_FOUND: ClaimResult = { kind: 'reject', status: 404, code: 'not_found', message: '채팅 또는 턴을 찾을 수 없습니다.' };

async function lastSeqOf(tx: Transaction, turn: DocumentReference): Promise<number> {
  const snap = await tx.get(turn.collection('events').orderBy('seq', 'desc').limit(1));
  return snap.empty ? 0 : (snap.docs[0].get('seq') as number);
}

/** 이미 있는 턴에 붙는 요청의 처리. 읽기만 먼저 하고 쓰기는 마지막에 한다. */
async function resolveExisting(
  tx: Transaction,
  p: { chat: DocumentReference; chatData: ChatDoc; turn: DocumentReference; turnId: string; turnData: TurnDoc; now: Date },
): Promise<ClaimResult> {
  const { turnData, now } = p;
  if (turnData.status !== 'streaming') return { kind: 'tail' };
  if (!leaseExpired(turnData, now.getTime())) return { kind: 'tail' };

  // 임대가 만료됐다. 생성하던 인스턴스가 죽었거나 멈췄다고 본다.
  const lastSeq = await lastSeqOf(tx, p.turn);
  if (turnData.attempt >= config.maxAttempts) {
    writeFailure(tx, { ...p, seq: lastSeq + 1, code: 'attempts_exhausted', message: '답을 만들지 못했습니다. 다시 보내 주세요.', retryable: true });
    return { kind: 'tail' };
  }
  const runId = randomUUID();
  tx.update(p.turn, {
    attempt: turnData.attempt + 1,
    leaseOwner: runId,
    leaseRenewedAt: FieldValue.serverTimestamp(),
  });
  return { kind: 'run', attempt: turnData.attempt + 1, startSeq: lastSeq + 1, runId, userText: turnData.userText, plan: turnData.plan };
}

/** POST /turns. 새 턴이면 권한·상한을 검사하고 만든다. 있는 턴이면 붙는다. */
export function claimTurn(p: { uid: string; chatId: string; turnId: string; text: string; requestHash: string }): Promise<ClaimResult> {
  const chat = chatRef(p.chatId);
  const turn = turnRef(p.chatId, p.turnId);
  return db().runTransaction(async (tx): Promise<ClaimResult> => {
    const now = new Date();
    const [chatSnap, turnSnap] = await Promise.all([tx.get(chat), tx.get(turn)]);
    const chatData = chatSnap.data() as ChatDoc | undefined;
    if (!chatData || chatData.uid !== p.uid) return NOT_FOUND;

    if (turnSnap.exists) {
      const turnData = turnSnap.data() as TurnDoc;
      if (turnData.requestHash !== p.requestHash) {
        return { kind: 'reject', status: 409, code: 'idempotency_key_reused', message: '같은 키로 다른 내용을 보냈습니다. 새 키를 쓰세요.' };
      }
      return resolveExisting(tx, { chat, chatData, turn, turnId: p.turnId, turnData, now });
    }

    // ── 새 턴 ──────────────────────────────────────────────
    const day = utcDay(now);
    const usage = usageRef(p.uid, day);
    const [entSnap, usageSnap] = await Promise.all([tx.get(entitlementRef(p.uid)), tx.get(usage)]);

    // 채팅 하나에 진행 중인 턴은 하나다.
    let stale: { ref: DocumentReference; id: string; data: TurnDoc; lastSeq: number } | undefined;
    if (chatData.activeTurnId) {
      const otherRef = turnRef(p.chatId, chatData.activeTurnId);
      const other = (await tx.get(otherRef)).data() as TurnDoc | undefined;
      if (other?.status === 'streaming') {
        const remainingMs = leaseEndsAtMs(other) - now.getTime();
        if (remainingMs > 0) {
          return {
            kind: 'reject',
            status: 409,
            code: 'turn_in_progress',
            message: '앞선 메시지의 답을 아직 만들고 있습니다.',
            retryAfterSec: Math.ceil(remainingMs / 1000),
          };
        }
        stale = { ref: otherRef, id: chatData.activeTurnId, data: other, lastSeq: await lastSeqOf(tx, otherRef) };
      }
    }

    const plan = resolvePlan(entSnap.data() as EntitlementDoc | undefined, now);
    if (chatData.premiumOnly && plan !== 'premium') {
      return { kind: 'reject', status: 403, code: 'entitlement_required', message: '구독이 필요한 캐릭터입니다.' };
    }
    const denial = checkQuota(plan, usageSnap.data() as UsageDailyDoc | undefined);
    if (denial) return { kind: 'reject', status: 429, ...denial, retryAfterSec: secondsUntilNextUtcDay(now) };

    // 여기부터 쓰기.
    if (stale) {
      // 멈춘 턴을 두고 사용자가 다음 메시지를 보냈다. 멈춘 턴은 닫는다.
      writeFailure(tx, {
        chat,
        chatData: { ...chatData, activeTurnId: null }, // 아래에서 새 턴으로 덮어쓴다
        turn: stale.ref,
        turnId: stale.id,
        turnData: stale.data,
        seq: stale.lastSeq + 1,
        code: 'abandoned',
        message: '답을 만들다 멈췄습니다.',
        retryable: false,
      });
    }
    const runId = randomUUID();
    const doc: TurnDoc = {
      uid: p.uid,
      chatId: p.chatId,
      requestHash: p.requestHash,
      userText: p.text,
      status: 'streaming',
      attempt: 1,
      leaseOwner: runId,
      leaseRenewedAt: FieldValue.serverTimestamp() as unknown as Timestamp, // 커밋된 시각으로 채워진다
      usageDay: day,
      plan,
      createdAt: Timestamp.fromDate(now),
    };
    tx.create(turn, doc);
    tx.update(chat, { activeTurnId: p.turnId });
    // 횟수는 여기서 한 번만 올린다. 같은 키의 재요청은 이 분기로 오지 않는다.
    tx.set(usage, { uid: p.uid, day, turns: FieldValue.increment(1) }, { merge: true });
    return { kind: 'run', attempt: 1, startSeq: 1, runId, userText: p.text, plan };
  });
}

/** GET /events(이어받기). 턴이 멈춰 있으면 이 요청이 생성을 넘겨받는다. */
export function claimResume(p: { uid: string; chatId: string; turnId: string }): Promise<ClaimResult> {
  const chat = chatRef(p.chatId);
  const turn = turnRef(p.chatId, p.turnId);
  return db().runTransaction(async (tx): Promise<ClaimResult> => {
    const [chatSnap, turnSnap] = await Promise.all([tx.get(chat), tx.get(turn)]);
    const chatData = chatSnap.data() as ChatDoc | undefined;
    const turnData = turnSnap.data() as TurnDoc | undefined;
    if (!chatData || chatData.uid !== p.uid || !turnData) return NOT_FOUND;
    return resolveExisting(tx, { chat, chatData, turn, turnId: p.turnId, turnData, now: new Date() });
  });
}
