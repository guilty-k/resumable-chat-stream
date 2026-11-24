import { logEvent } from '../obs/log';
import type { TurnDoc } from '../types';
import { summaryTaskFor, type SummaryTask } from './summary';
import { applyTurnUsage } from './usage';

/** 이보다 오래된 이벤트는 다시 시도하지 않고 버린다. 고칠 수 없는 오류로 끝없이 재시도되는 것을 막는다. */
export const MAX_EVENT_AGE_MS = 60 * 60 * 1000;

export interface TurnFinishedEvent {
  chatId: string;
  turnId: string;
  before: TurnDoc | undefined;
  after: TurnDoc | undefined;
  eventId: string;
  /** 이벤트가 발생한 시각(ISO 8601). */
  eventTime: string;
}

/**
 * 턴이 끝난 뒤의 뒷일. 재시도가 켜진 트리거에서 불리므로 몇 번을 실행해도 결과가 같아야 한다.
 *  - 사용량 집계: 턴 문서의 반영 표시로 한 번만 더한다.
 *  - 요약 작업 넣기: 작업 ID가 같으면 큐가 한 번만 받는다.
 * 중간에 실패하면 예외를 그대로 던져서 트리거가 다시 실행하게 한다.
 */
export async function handleTurnFinished(
  e: TurnFinishedEvent,
  deps: { enqueueSummary: (task: SummaryTask) => Promise<'enqueued' | 'duplicate'>; now?: () => number },
): Promise<'ignored' | 'dropped' | 'done'> {
  const { before, after } = e;
  if (!before || !after || before.status !== 'streaming' || after.status === 'streaming') return 'ignored';

  const ageMs = (deps.now?.() ?? Date.now()) - Date.parse(e.eventTime);
  if (ageMs > MAX_EVENT_AGE_MS) {
    logEvent('trigger_event_dropped', { chatId: e.chatId, turnId: e.turnId, eventId: e.eventId, ageMs }, 'error');
    return 'dropped';
  }

  const applied = await applyTurnUsage(e.chatId, e.turnId);
  logEvent('usage_applied', { chatId: e.chatId, turnId: e.turnId, result: applied, eventId: e.eventId });

  const task = after.status === 'completed' ? summaryTaskFor(e.chatId, after.order) : null;
  if (task) {
    const result = await deps.enqueueSummary(task);
    logEvent('summary_enqueued', { ...task, result });
  }
  return 'done';
}
