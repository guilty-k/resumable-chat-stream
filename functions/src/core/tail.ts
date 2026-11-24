import type { DocumentReference } from 'firebase-admin/firestore';
import { config } from '../config';
import { TERMINAL_EVENTS, type StreamEvent } from '../types';
import { toWire } from './refs';

export type TailEnd =
  /** 종료 이벤트까지 보냈다. */
  | 'terminal'
  /** 턴이 생성 중인데 임대가 만료됐다. 호출한 쪽이 넘겨받기를 시도한다. */
  | 'stalled'
  | 'timeout'
  | 'closed';

/**
 * 저장된 이벤트를 after 다음부터 보내고, 턴이 진행 중이면 새로 저장되는 이벤트를 이어서 보낸다.
 * 생성하는 인스턴스와 이 요청을 받은 인스턴스가 달라도 되도록 Firestore 실시간 리스너를 쓴다.
 */
export function tailEvents(p: {
  turn: DocumentReference;
  after: number;
  deliver: (e: StreamEvent) => void;
  signal: AbortSignal;
  deadlineAt: number;
}): Promise<{ lastSeq: number; end: TailEnd }> {
  return new Promise((resolve, reject) => {
    let lastSeq = p.after;
    let settled = false;

    const finish = (end: TailEnd, error?: unknown) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      clearInterval(watchdog);
      p.signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve({ lastSeq, end });
    };
    const onAbort = () => finish('closed');

    const unsubscribe = p.turn
      .collection('events')
      .where('seq', '>', p.after)
      .orderBy('seq')
      .onSnapshot(
        (snap) => {
          for (const change of snap.docChanges()) {
            if (settled || change.type !== 'added') continue;
            const event = toWire(change.doc.data());
            if (event.seq <= lastSeq) continue;
            lastSeq = event.seq;
            p.deliver(event);
            if (TERMINAL_EVENTS.has(event.type)) finish('terminal');
          }
        },
        (e) => finish('closed', e),
      );

    // 이벤트가 안 오는 동안 생성하던 쪽이 죽었는지 본다.
    const watchdog = setInterval(() => {
      if (Date.now() >= p.deadlineAt) return finish('timeout');
      void p.turn.get().then(
        (snap) => {
          if (settled || snap.get('status') !== 'streaming') return; // 끝났으면 종료 이벤트가 리스너로 온다
          const expiresAt = snap.get('leaseExpiresAt') as FirebaseFirestore.Timestamp;
          if (expiresAt.toMillis() <= Date.now()) finish('stalled');
        },
        () => undefined, // 일시 오류면 다음 주기에 다시 본다
      );
    }, Math.min(config.leaseRenewMs, 2_000));

    if (p.signal.aborted) onAbort();
    else p.signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** (after, upto] 범위의 저장된 이벤트를 한 번에 보낸다. 넘겨받은 요청이 자기 앞의 이벤트를 채울 때 쓴다. */
export async function replayRange(turn: DocumentReference, after: number, upto: number, deliver: (e: StreamEvent) => void): Promise<number> {
  const snap = await turn.collection('events').where('seq', '>', after).where('seq', '<=', upto).orderBy('seq').get();
  let lastSeq = after;
  for (const doc of snap.docs) {
    const event = toWire(doc.data());
    lastSeq = event.seq;
    deliver(event);
  }
  return lastSeq;
}
