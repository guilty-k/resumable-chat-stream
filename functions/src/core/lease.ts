import { Timestamp, type DocumentReference } from 'firebase-admin/firestore';
import { config } from '../config';
import { FencedError } from '../errors';
import { db } from '../firebase';
import { logEvent } from '../obs/log';

/**
 * 생성하는 동안 임대를 주기적으로 연장한다.
 * 연장이 끊기면(인스턴스가 죽으면) 임대가 만료되고, 다시 붙는 요청이 생성을 넘겨받는다.
 * 연장하려는데 소유자가 바뀌어 있으면 onLost를 불러 생성을 멈춘다.
 */
export function startLease(p: { turn: DocumentReference; runId: string; onLost: (e: FencedError) => void }): { stop(): void } {
  let stopped = false;
  const timer = setInterval(() => {
    void db()
      .runTransaction(async (tx) => {
        const snap = await tx.get(p.turn);
        if (snap.get('leaseOwner') !== p.runId || snap.get('status') !== 'streaming') throw new FencedError('임대 연장 시점에 소유자가 아님');
        tx.update(p.turn, { leaseExpiresAt: Timestamp.fromMillis(Date.now() + config.leaseTtlMs) });
      })
      .catch((e) => {
        if (stopped) return;
        if (e instanceof FencedError) p.onLost(e);
        else logEvent('lease_renew_failed', { turnPath: p.turn.path, message: String(e) }, 'warn'); // 일시 오류면 다음 주기에 다시 시도한다
      });
  }, config.leaseRenewMs);
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
