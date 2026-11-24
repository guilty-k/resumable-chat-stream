import { FieldValue } from 'firebase-admin/firestore';
import { finishedOutboxRef, turnRef, usageRef } from '../core/refs';
import { db } from '../firebase';
import type { FinishedOutboxDoc } from '../types';

/**
 * 끝난 턴의 토큰 사용량을 그날의 사용량 문서에 더한다.
 * 트리거는 같은 이벤트를 두 번 이상 전달할 수 있다. 완료 기록에 반영 표시를 같은 트랜잭션으로 남겨 한 번만 더한다.
 * 턴 문서는 읽지도 쓰지도 않는다. 턴 문서는 요청 경로가 쓰는 문서다.
 */
export function applyTurnUsage(chatId: string, turnId: string): Promise<'applied' | 'skipped'> {
  const outbox = finishedOutboxRef(turnRef(chatId, turnId));
  return db().runTransaction(async (tx) => {
    const data = (await tx.get(outbox)).data() as FinishedOutboxDoc | undefined;
    if (!data || data.usageAppliedAt) return 'skipped';
    tx.set(
      usageRef(data.uid, data.usageDay),
      {
        uid: data.uid,
        day: data.usageDay,
        inputTokens: FieldValue.increment(data.usage.inputTokens),
        outputTokens: FieldValue.increment(data.usage.outputTokens),
      },
      { merge: true },
    );
    tx.update(outbox, { usageAppliedAt: FieldValue.serverTimestamp() });
    return 'applied';
  });
}
