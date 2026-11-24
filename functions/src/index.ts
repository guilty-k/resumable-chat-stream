import { setGlobalOptions } from 'firebase-functions/v2';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { onRequest } from 'firebase-functions/v2/https';
import { onTaskDispatched } from 'firebase-functions/v2/tasks';
import { getFunctions } from 'firebase-admin/functions';
import { isAlreadyExists } from './errors';
import { db } from './firebase';
import { createApp } from './http/app';
import { summarizeChat as runSummary, summaryTaskId, type SummaryTask } from './jobs/summary';
import { handleTurnFinished } from './jobs/turn-finished';
import { llm } from './llm';
import { OUTBOX_PATH } from './core/refs';
import type { FinishedOutboxDoc } from './types';

setGlobalOptions({ region: 'us-central1', maxInstances: 10 });

/** 채팅 API. 스트리밍 응답이 길 수 있어 제한 시간을 늘렸다. */
export const api = onRequest({ timeoutSeconds: 300, memory: '512MiB', concurrency: 40 }, createApp());

/**
 * 턴이 끝나면(완료·실패) 응답과 분리된 뒷일을 한다: 사용량 집계, 요약 작업 넣기.
 *
 * 턴 문서의 수정이 아니라 완료 기록(outbox/finished)의 생성에 반응한다. 턴 문서는 임대 연장으로도
 * 계속 고쳐지므로, 거기에 걸면 할 일이 없는 실행이 턴마다 여러 번 생긴다.
 * 2세대 Firestore 트리거는 Eventarc를 거쳐 오고 최소 한 번 전달이다. retry를 켜서 일시 오류로
 * 실패한 이벤트를 다시 받는다. 처리기는 다시 실행돼도 결과가 같다(jobs/turn-finished.ts).
 */
export const onTurnFinished = onDocumentCreated({ document: OUTBOX_PATH, retry: true }, async (event) => {
  db(); // Admin SDK 초기화(getFunctions가 기본 앱을 쓴다)
  await handleTurnFinished(
    {
      chatId: event.params.chatId,
      turnId: event.params.turnId,
      outbox: event.data?.data() as FinishedOutboxDoc | undefined,
      eventId: event.id,
      eventTime: event.time,
    },
    { enqueueSummary },
  );
});

async function enqueueSummary(task: SummaryTask): Promise<'enqueued' | 'duplicate'> {
  try {
    await getFunctions().taskQueue('summarizeChat').enqueue(task, { id: summaryTaskId(task), dispatchDeadlineSeconds: 120 });
    return 'enqueued';
  } catch (e) {
    if (isAlreadyExists(e) || (e as { code?: string }).code === 'functions/task-already-exists') return 'duplicate';
    throw e;
  }
}

/** 대화 요약. LLM을 부르므로 재시도 간격과 동시 실행 수를 큐에서 조절한다. */
export const summarizeChat = onTaskDispatched<SummaryTask>(
  { retryConfig: { maxAttempts: 5, minBackoffSeconds: 5, maxBackoffSeconds: 120 }, rateLimits: { maxConcurrentDispatches: 5 }, timeoutSeconds: 120 },
  async (req) => {
    db();
    await runSummary(req.data, llm());
  },
);
