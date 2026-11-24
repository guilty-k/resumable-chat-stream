import { FieldValue } from 'firebase-admin/firestore';
import { turnRef, usageRef } from '../core/refs';
import { db } from '../firebase';
import type { TurnDoc } from '../types';

/**
 * 끝난 턴의 토큰 사용량을 그날의 사용량 문서에 더한다.
 * 트리거는 같은 이벤트를 두 번 이상 전달할 수 있다. 턴 문서에 반영 표시를 같은 트랜잭션으로 남겨 한 번만 더한다.
 */
export function applyTurnUsage(chatId: string, turnId: string): Promise<'applied' | 'skipped'> {
  const turn = turnRef(chatId, turnId);
  return db().runTransaction(async (tx) => {
    const data = (await tx.get(turn)).data() as TurnDoc | undefined;
    if (!data || data.status === 'streaming' || data.usageAppliedAt) return 'skipped';
    const usage = data.usage ?? { inputTokens: 0, outputTokens: 0 };
    tx.set(
      usageRef(data.uid, data.usageDay),
      {
        uid: data.uid,
        day: data.usageDay,
        inputTokens: FieldValue.increment(usage.inputTokens),
        outputTokens: FieldValue.increment(usage.outputTokens),
      },
      { merge: true },
    );
    tx.update(turn, { usageAppliedAt: FieldValue.serverTimestamp() });
    return 'applied';
  });
}
