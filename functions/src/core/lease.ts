import { FieldValue, type DocumentReference, type Timestamp } from 'firebase-admin/firestore';
import { config } from '../config';
import { FencedError } from '../errors';
import { db } from '../firebase';
import { logEvent } from '../obs/log';

/**
 * 임대가 끝나는 시각(ms).
 *
 * 만료 시각을 문서에 적지 않고 "연장한 시각"을 서버 타임스탬프로 적는 이유:
 * 트랜잭션 함수가 돈 때와 커밋된 때는 다를 수 있다(잠금 대기, 느린 프로세스). 함수가 돈 때의 시각으로
 * 만료 시각을 계산해 적으면, 커밋이 늦어진 만큼 임대가 깎인 채로 저장된다. 늦어진 시간이 임대 시간에 가까우면
 * 방금 만든 턴을 다른 요청이 "멈췄다"고 보고 넘겨받는다. 서버 타임스탬프는 커밋된 순간에 정해지므로 그런 일이 없다.
 */
export function leaseEndsAtMs(turn: { leaseRenewedAt?: Timestamp | null }): number {
  // 값이 아직 없으면(쓰는 중) 만료되지 않은 것으로 본다.
  return turn.leaseRenewedAt ? turn.leaseRenewedAt.toMillis() + config.leaseTtlMs : Number.POSITIVE_INFINITY;
}

export function leaseExpired(turn: { leaseRenewedAt?: Timestamp | null }, nowMs: number = Date.now()): boolean {
  return leaseEndsAtMs(turn) <= nowMs;
}

/**
 * 생성하는 동안 임대를 주기적으로 연장한다.
 * 연장이 끊기면(인스턴스가 죽으면) 임대가 만료되고, 다시 붙는 요청이 생성을 넘겨받는다.
 * 연장하려는데 소유자가 바뀌어 있으면 onLost를 불러 생성을 멈춘다.
 *
 * stop()은 진행 중인 연장이 끝날 때까지 기다린다. 턴을 닫는 트랜잭션도 턴 문서를 읽고 쓰기 때문에,
 * 연장이 도는 채로 닫으려 하면 두 트랜잭션이 서로의 잠금을 기다리다 한쪽이 시간 초과로 실패한다.
 * 그래서 닫기 전에 반드시 stop()을 기다린다.
 */
export function startLease(p: { turn: DocumentReference; runId: string; onLost: (e: FencedError) => void }): { stop(): Promise<void> } {
  let stopped = false;
  let inFlight: Promise<void> | null = null;

  const renew = async (): Promise<void> => {
    try {
      await db().runTransaction(async (tx) => {
        const snap = await tx.get(p.turn);
        if (snap.get('leaseOwner') !== p.runId || snap.get('status') !== 'streaming') throw new FencedError('임대 연장 시점에 소유자가 아님');
        tx.update(p.turn, { leaseRenewedAt: FieldValue.serverTimestamp() });
      });
    } catch (e) {
      if (stopped) return;
      if (e instanceof FencedError) p.onLost(e);
      else logEvent('lease_renew_failed', { turnPath: p.turn.path, message: String(e) }, 'warn'); // 일시 오류면 다음 주기에 다시 시도한다
    }
  };

  const timer = setInterval(() => {
    if (stopped || inFlight) return; // 앞선 연장이 아직 안 끝났으면 겹쳐 돌리지 않는다
    inFlight = renew().finally(() => {
      inFlight = null;
    });
  }, config.leaseRenewMs);

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}
