import { setGlobalOptions } from 'firebase-functions/v2';
import { onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { onRequest } from 'firebase-functions/v2/https';
import { onTaskDispatched } from 'firebase-functions/v2/tasks';
import { getFunctions } from 'firebase-admin/functions';
import { isAlreadyExists } from './errors';
import { db } from './firebase';
import { createApp } from './http/app';
import { summarizeChat as runSummary, summaryTaskFor, summaryTaskId, type SummaryTask } from './jobs/summary';
import { applyTurnUsage } from './jobs/usage';
import { llm } from './llm';
import { logEvent } from './obs/log';
import type { TurnDoc } from './types';

setGlobalOptions({ region: 'us-central1', maxInstances: 10 });

/** 채팅 API. 스트리밍 응답이 길 수 있어 제한 시간을 늘렸다. */
export const api = onRequest({ timeoutSeconds: 300, memory: '512MiB', concurrency: 40 }, createApp());

/**
 * 턴이 끝나면(완료·실패) 응답과 분리된 뒷일을 한다: 사용량 집계, 요약 작업 넣기.
 * 2세대 Firestore 트리거는 Eventarc를 거쳐 오고 최소 한 번 전달이다. 두 작업 모두 다시 실행돼도 결과가 같다.
 */
export const onTurnFinished = onDocumentUpdated('chats/{chatId}/turns/{turnId}', async (event) => {
  const before = event.data?.before.data() as TurnDoc | undefined;
  const after = event.data?.after.data() as TurnDoc | undefined;
  if (!before || !after || before.status !== 'streaming' || after.status === 'streaming') return;
  const { chatId, turnId } = event.params;
  db(); // Admin SDK 초기화(getFunctions가 기본 앱을 쓴다)

  const applied = await applyTurnUsage(chatId, turnId);
  logEvent('usage_applied', { chatId, turnId, result: applied, eventId: event.id });

  const task = after.status === 'completed' ? summaryTaskFor(chatId, after.order) : null;
  if (!task) return;
  try {
    await getFunctions().taskQueue('summarizeChat').enqueue(task, { id: summaryTaskId(task), dispatchDeadlineSeconds: 120 });
    logEvent('summary_enqueued', { ...task });
  } catch (e) {
    if (!isAlreadyExists(e) && (e as { code?: string }).code !== 'functions/task-already-exists') throw e;
    logEvent('summary_enqueue_duplicate', { ...task });
  }
});

/** 대화 요약. LLM을 부르므로 재시도 간격과 동시 실행 수를 큐에서 조절한다. */
export const summarizeChat = onTaskDispatched<SummaryTask>(
  { retryConfig: { maxAttempts: 5, minBackoffSeconds: 5, maxBackoffSeconds: 120 }, rateLimits: { maxConcurrentDispatches: 5 }, timeoutSeconds: 120 },
  async (req) => {
    db();
    await runSummary(req.data, llm());
  },
);
