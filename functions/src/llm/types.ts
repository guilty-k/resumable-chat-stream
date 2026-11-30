/** LLM 공급자 경계. Gemini의 요청·응답 모양(parts, functionCall, functionResponse)에 맞췄다. */

export type LlmPart =
  | { text: string }
  | { functionCall: { name: string; args: Record<string, unknown> }; /** 모델이 도구 호출에 붙인 서명. 대화에 그대로 돌려준다. */ thoughtSignature?: string }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

export interface LlmMessage {
  role: 'user' | 'model';
  parts: LlmPart[];
}

export interface ToolDeclaration {
  name: string;
  description: string;
  /** JSON Schema(Gemini functionDeclarations.parameters와 같은 모양). */
  parameters: Record<string, unknown>;
}

export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  tools: ToolDeclaration[];
  maxOutputTokens: number;
  signal?: AbortSignal;
  /** 로그와 호출 추적용. 모델에는 보내지 않는다. */
  meta: {
    purpose: 'chat' | 'summary';
    chatId: string;
    turnId?: string;
    attempt?: number;
    /** 이 실행에서 몇 번째 LLM 호출인지(재시도 포함, 0부터). */
    callIndex: number;
  };
}

export type LlmFinishReason = 'stop' | 'max_tokens' | 'blocked';

export type LlmChunk =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; name: string; args: Record<string, unknown>; thoughtSignature?: string }
  | { type: 'finish'; reason: LlmFinishReason; usage: { inputTokens: number; outputTokens: number } };

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  stream(req: LlmRequest): AsyncIterable<LlmChunk>;
}

/** 공급자 호출 실패. retryable이면 아직 아무것도 내보내지 않았을 때에 한해 다시 부른다. */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
  }
}
