import type { Plan } from '../config';
import type { TurnMetrics, Usage } from '../types';

/**
 * 턴 하나가 끝날 때 남기는 로그. 필드의 뜻은 docs/observability.md에 있고,
 * 문서·BigQuery 스키마·이 타입이 같은 필드를 다루는지는 테스트가 확인한다.
 */
export interface TurnLog {
  uid: string;
  chatId: string;
  turnId: string;
  attempt: number;
  /** completed: 정상 종료, failed: 실패로 닫음, fenced: 다른 실행에 넘겨주고 물러남 */
  status: 'completed' | 'failed' | 'fenced';
  finishReason: string | null;
  errorCode: string | null;
  /** LLM 공급자가 돌려준 HTTP 상태(실패했을 때만). */
  upstreamStatus: number | null;
  errorMessage: string | null;
  plan: Plan;
  provider: string;
  model: string;
  promptVersion: string;
  inputTokens: number;
  outputTokens: number;
  ttftMs: number | null;
  durationMs: number;
  llmCalls: number;
  llmRetries: number;
  toolCalls: number;
  eventCount: number;
  userChars: number;
  replyChars: number;
}

export function buildTurnLog(p: {
  uid: string;
  chatId: string;
  turnId: string;
  attempt: number;
  status: TurnLog['status'];
  finishReason?: string;
  errorCode?: string;
  upstreamStatus?: number;
  errorMessage?: string;
  plan: Plan;
  provider: string;
  model: string;
  promptVersion: string;
  usage: Usage;
  metrics: TurnMetrics;
  userChars: number;
  replyChars: number;
}): TurnLog {
  return {
    uid: p.uid,
    chatId: p.chatId,
    turnId: p.turnId,
    attempt: p.attempt,
    status: p.status,
    finishReason: p.finishReason ?? null,
    errorCode: p.errorCode ?? null,
    upstreamStatus: p.upstreamStatus ?? null,
    errorMessage: p.errorMessage ?? null,
    plan: p.plan,
    provider: p.provider,
    model: p.model,
    promptVersion: p.promptVersion,
    inputTokens: p.usage.inputTokens,
    outputTokens: p.usage.outputTokens,
    ttftMs: p.metrics.ttftMs,
    durationMs: p.metrics.durationMs,
    llmCalls: p.metrics.llmCalls,
    llmRetries: p.metrics.llmRetries,
    toolCalls: p.metrics.toolCalls,
    eventCount: p.metrics.eventCount,
    userChars: p.userChars,
    replyChars: p.replyChars,
  };
}
