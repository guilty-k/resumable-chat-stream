export interface StreamEvent {
  v: 1;
  seq: number;
  attempt: number;
  type: string;
  data: Record<string, any>;
}

export interface TurnState {
  lastSeq: number;
  attempt: number;
  text: string;
  /** 이번 시도에서 받은 A2UI 메시지. */
  ui: Record<string, any>[];
  events: StreamEvent[];
  done: boolean;
  finishReason: string | null;
  error: { code: string; message: string; retryable: boolean } | null;
  usage: { inputTokens: number; outputTokens: number } | null;
  resets: number;
}

export interface TurnResult extends TurnState {
  connections: number;
  drops: number;
  reconnects: number;
  idleTimeouts: number;
}

export class ApiError extends Error {
  status: number;
  code: string;
  retryAfterSec?: number;
}

export function readNdjson(response: { body: AsyncIterable<Uint8Array> | null }): AsyncGenerator<any>;
export function newTurnState(): TurnState;
export function applyEvent(state: TurnState, ev: any): boolean;
export function sendTurn(o: {
  baseUrl: string;
  token: string;
  chatId: string;
  turnId: string;
  text: string;
  onEvent?: (ev: StreamEvent, state: TurnState) => void;
  dropWhen?: (ev: StreamEvent, state: TurnState) => boolean;
  maxReconnects?: number;
  baseDelayMs?: number;
  idleTimeoutMs?: number;
  fetch?: (url: string, init?: any) => Promise<any>;
}): Promise<TurnResult>;
export function createChat(o: { baseUrl: string; token: string; characterId: string }): Promise<{ chatId: string; characterId: string; seriesId: string }>;
export function emulatorSignUp(authHost?: string): Promise<{ uid: string; token: string }>;
export function defaultBaseUrl(project?: string): string;
