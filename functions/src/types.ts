import type { Timestamp } from 'firebase-admin/firestore';
import type { Plan } from './config';

export type EventType =
  | 'turn.start'
  | 'text.delta'
  | 'tool.call'
  | 'tool.result'
  | 'ui'
  | 'turn.reset'
  | 'turn.end'
  | 'error';

/** 스트림으로 나가는 이벤트이자 Firestore에 저장되는 이벤트. docs/stream-protocol.md 4절. */
export interface StreamEvent {
  v: 1;
  seq: number;
  attempt: number;
  type: EventType;
  data: Record<string, unknown>;
}

export const TERMINAL_EVENTS: ReadonlySet<string> = new Set(['turn.end', 'error']);

export type TurnStatus = 'streaming' | 'completed' | 'failed';
export type FinishReason = 'stop' | 'max_tokens' | 'blocked';
export type TurnErrorCode = 'upstream_error' | 'attempts_exhausted' | 'abandoned' | 'internal';

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface TurnMetrics {
  /** 생성 시작부터 첫 text.delta 저장까지. */
  ttftMs: number | null;
  durationMs: number;
  llmCalls: number;
  llmRetries: number;
  toolCalls: number;
  eventCount: number;
}

export interface ChatDoc {
  uid: string;
  characterId: string;
  seriesId: string;
  premiumOnly: boolean;
  /** 진행 중인 턴. 채팅 하나에서 동시에 생성되는 턴은 하나다. */
  activeTurnId: string | null;
  turnCount: number;
  createdAt: Timestamp;
}

/**
 * 대화 요약. 채팅 문서가 아니라 chats/{chatId}/memory/summary에 따로 둔다.
 * 채팅 문서는 요청 경로(턴 선점·종료)가 읽고 쓰는 문서라서, 백그라운드 작업이 같은 문서를 쓰면
 * 서로의 잠금을 기다리며 응답이 늦어진다.
 */
export interface SummaryDoc {
  text: string;
  /** 이 순서의 턴까지 요약에 들어 있다. */
  uptoOrder: number;
  updatedAt: Timestamp;
}

export interface TurnDoc {
  uid: string;
  chatId: string;
  /** 본문 해시. 같은 키에 다른 본문이 오면 거절하는 데 쓴다. */
  requestHash: string;
  userText: string;
  status: TurnStatus;
  attempt: number;
  leaseOwner: string;
  /**
   * 임대를 마지막으로 연장한 시각. 서버 타임스탬프(커밋된 시각)로 쓴다.
   * 만료는 읽는 쪽이 이 시각 + 임대 시간으로 판단한다(core/lease.ts).
   */
  leaseRenewedAt: Timestamp;
  /** 사용 횟수를 올린 날(UTC, yyyymmdd). 실패하면 이 날의 횟수를 돌려준다. */
  usageDay: string;
  plan: Plan;
  createdAt: Timestamp;
  completedAt?: Timestamp;
  /** 완료된 턴의 채팅 안 순서(1부터). 실패한 턴에는 없다. */
  order?: number;
  replyText?: string;
  finishReason?: FinishReason;
  usage?: Usage;
  metrics?: TurnMetrics;
  error?: { code: TurnErrorCode; message: string };
}

/**
 * 턴이 끝났다는 기록. chats/{chatId}/turns/{turnId}/outbox/finished에, 턴을 닫는 트랜잭션 안에서 함께 만든다.
 *
 * 뒷일 트리거는 이 문서의 생성에만 반응한다. 턴 문서의 수정에 반응하게 하면 임대 연장 같은
 * 관계없는 수정에도 함수가 실행된다. 턴을 닫는 것과 이 문서를 만드는 것이 한 트랜잭션이라
 * "턴은 닫혔는데 뒷일이 시작되지 않는" 일도 없다.
 */
export interface FinishedOutboxDoc {
  uid: string;
  status: Exclude<TurnStatus, 'streaming'>;
  /** 완료된 턴의 채팅 안 순서. 실패한 턴에는 없다. */
  order: number | null;
  usage: Usage;
  usageDay: string;
  createdAt: Timestamp;
  /** 사용량 집계가 반영된 시각. 트리거가 중복 전달돼도 한 번만 더하게 한다. */
  usageAppliedAt?: Timestamp;
}

export interface EntitlementDoc {
  plan: Plan;
  expiresAt: Timestamp | null;
}

export interface UsageDailyDoc {
  uid: string;
  day: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
}

export interface CharacterDoc {
  seriesId: string;
  name: string;
  persona: string;
  speechStyle: string;
  premiumOnly: boolean;
}

export interface SeriesDoc {
  title: string;
  genre: string;
  logline: string;
  totalEpisodes: number;
  characters: string[];
}

export interface EpisodeDoc {
  episode: number;
  title: string;
  summary: string;
}
