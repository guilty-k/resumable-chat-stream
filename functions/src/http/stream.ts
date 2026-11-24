import type { Response } from 'express';
import { claimResume, type ClaimResult } from '../core/claim';
import { turnRef } from '../core/refs';
import { runTurn } from '../core/runner';
import { replayRange, tailEvents } from '../core/tail';
import { config } from '../config';
import { ApiError, FencedError, SimulatedCrash } from '../errors';
import { db } from '../firebase';
import { llm } from '../llm';
import { logEvent } from '../obs/log';
import { firestoreCatalog } from '../tools';
import type { StreamEvent } from '../types';

/**
 * 턴 하나의 이벤트를 NDJSON으로 내보낸다. POST(새 요청·재요청)와 GET(이어받기)가 같은 길을 쓴다.
 *
 *  - run:  이 요청이 생성한다. 저장되는 대로 바로 보낸다.
 *  - tail: 다른 곳에서 생성 중이거나 끝났다. 저장된 이벤트를 따라간다.
 *          따라가다 생성하던 쪽이 죽은 것을 발견하면 넘겨받기를 시도한다.
 */
export async function serveTurnStream(
  res: Response,
  p: { uid: string; chatId: string; turnId: string; after: number; via: 'post' | 'resume' },
  first: ClaimResult,
): Promise<void> {
  if (first.kind === 'reject') throw new ApiError(first.status, first.code, first.message, first.retryAfterSec);

  res.status(200).set({
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
    'X-Turn-Id': p.turnId,
  });
  res.flushHeaders();

  const writable = () => !res.writableEnded && !res.destroyed;
  const writeLine = (obj: unknown) => {
    if (writable()) res.write(JSON.stringify(obj) + '\n');
  };
  res.on('error', () => undefined); // 끊긴 연결에 쓰다 나는 오류는 무시한다. 생성은 계속한다.
  const closed = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) closed.abort();
  });
  const heartbeat = setInterval(() => writeLine({ v: 1, type: 'heartbeat' }), config.heartbeatMs);

  const turn = turnRef(p.chatId, p.turnId);
  const deadlineAt = Date.now() + config.maxStreamMs;
  let after = p.after;
  const send = (e: StreamEvent) => {
    if (e.seq <= after) return;
    after = e.seq;
    writeLine(e);
  };

  let claim = first;
  logEvent('stream_opened', { chatId: p.chatId, turnId: p.turnId, via: p.via, mode: claim.kind, after: p.after, attempt: claim.kind === 'run' ? claim.attempt : undefined });
  try {
    while (Date.now() < deadlineAt) {
      if (claim.kind === 'run') {
        // 넘겨받은 경우, 요청이 가진 순번과 내가 쓰기 시작할 순번 사이를 먼저 채운다.
        if (claim.startSeq - 1 > after) await replayRange(turn, after, claim.startSeq - 1, send);
        await runTurn(
          { uid: p.uid, chatId: p.chatId, turnId: p.turnId, attempt: claim.attempt, startSeq: claim.startSeq, runId: claim.runId, userText: claim.userText, plan: claim.plan, deliver: send },
          { llm: llm(), repo: firestoreCatalog(db()) },
        );
        break;
      }
      const result = await tailEvents({ turn, after, deliver: send, signal: closed.signal, deadlineAt });
      if (result.end !== 'stalled') break;
      const next = await claimResume(p);
      if (next.kind === 'reject') break;
      if (next.kind === 'run') logEvent('turn_taken_over', { chatId: p.chatId, turnId: p.turnId, attempt: next.attempt, startSeq: next.startSeq });
      claim = next;
    }
  } catch (e) {
    if (e instanceof SimulatedCrash) {
      // 인스턴스가 죽은 것처럼 종료 이벤트 없이 연결을 닫는다.
      // res.destroy()가 더 비슷하지만 Functions 에뮬레이터는 그 경우 클라이언트 쪽 연결을 닫아 주지 않는다.
      clearInterval(heartbeat);
      res.end();
      return;
    }
    // 임대를 잃은 경우도 종료 이벤트 없이 닫는다. 클라이언트는 다시 붙어서 새 실행을 따라간다.
    if (!(e instanceof FencedError)) logEvent('stream_failed', { chatId: p.chatId, turnId: p.turnId, message: String(e) }, 'error');
  } finally {
    clearInterval(heartbeat);
  }
  if (writable()) res.end();
}
