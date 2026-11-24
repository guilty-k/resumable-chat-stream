/** 테스트·데모·시드 스크립트가 쓰는 도우미. 함수로 배포되지 않는다. */
import { Timestamp } from 'firebase-admin/firestore';
import type { Plan } from './config';
import { db } from './firebase';
import { FAKE_CALLS_COLLECTION } from './llm';
import type { FakeCallRecord } from './llm/fake';

export { db } from './firebase';
export { seedCatalog, SERIES_ID, SERIES, EPISODES, CHARACTERS } from './catalog/seed';
export { composeReply } from './llm/fake';
export { applyTurnUsage } from './jobs/usage';
export { summarizeChat } from './jobs/summary';
export { handleTurnFinished, MAX_EVENT_AGE_MS } from './jobs/turn-finished';
export { llm } from './llm';

export async function setEntitlement(uid: string, plan: Plan, expiresAt: Date | null = null): Promise<void> {
  await db().doc(`entitlements/${uid}`).set({ plan, expiresAt: expiresAt ? Timestamp.fromDate(expiresAt) : null });
}

export async function setWatchProgress(uid: string, seriesId: string, lastWatchedEpisode: number): Promise<void> {
  await db().doc(`users/${uid}/watchProgress/${seriesId}`).set({ lastWatchedEpisode });
}

/** 가짜 LLM이 이 턴을 위해 불린 기록. */
export async function fakeLlmCalls(turnId: string): Promise<FakeCallRecord[]> {
  const snap = await db().collection(FAKE_CALLS_COLLECTION).where('turnId', '==', turnId).get();
  return snap.docs.map((d) => d.data() as FakeCallRecord).sort((a, b) => (a.attempt ?? 0) - (b.attempt ?? 0) || a.callIndex - b.callIndex);
}
