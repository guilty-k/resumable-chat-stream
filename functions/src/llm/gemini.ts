import { ApiError, FinishReason, GoogleGenAI, type Content, type GenerateContentParameters, type GenerateContentResponse, type Part } from '@google/genai';
import { LlmError, type LlmChunk, type LlmFinishReason, type LlmMessage, type LlmProvider, type LlmRequest } from './types';

/**
 * Gemini API 공급자.
 *
 * 검증 범위: SDK 타입에 맞춰 작성했고, 요청·응답 변환은 SDK 응답 모양의 가짜 스트림으로 단위 테스트한다.
 * **실제 API를 불러 확인하지는 않았다**(API 키 없이 작성). 실제 호출에서 드러날 수 있는 차이는 이슈 #10에 남겨 둔다.
 */

/** 이 공급자가 SDK에서 쓰는 부분. 테스트는 이 모양의 가짜를 넣는다. */
export interface GeminiClient {
  models: { generateContentStream(params: GenerateContentParameters): Promise<AsyncIterable<GenerateContentResponse>> };
}

const BLOCKED: ReadonlySet<string> = new Set([
  FinishReason.SAFETY,
  FinishReason.RECITATION,
  FinishReason.BLOCKLIST,
  FinishReason.PROHIBITED_CONTENT,
  FinishReason.SPII,
  FinishReason.LANGUAGE,
]);

/** HTTP 상태로 다시 불러도 되는 실패인지 가른다. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function toContents(messages: LlmMessage[]): Content[] {
  return messages.map((m) => ({
    role: m.role,
    parts: m.parts.map((p): Part => {
      if ('text' in p) return { text: p.text };
      if ('functionCall' in p) {
        // 모델이 도구 호출에 붙여 준 서명은 대화에 그대로 돌려줘야 한다(생각 기능이 있는 모델의 요구).
        return { functionCall: { name: p.functionCall.name, args: p.functionCall.args }, ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}) };
      }
      return { functionResponse: { name: p.functionResponse.name, response: p.functionResponse.response } };
    }),
  }));
}

export function toGeminiParams(model: string, req: LlmRequest, timeoutMs: number): GenerateContentParameters {
  return {
    model,
    contents: toContents(req.messages),
    config: {
      systemInstruction: req.system,
      maxOutputTokens: req.maxOutputTokens,
      abortSignal: req.signal,
      httpOptions: { timeout: timeoutMs },
      ...(req.tools.length > 0
        ? { tools: [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }] }
        : {}),
    },
  };
}

export class GeminiLlm implements LlmProvider {
  readonly name = 'gemini';

  constructor(
    private readonly client: GeminiClient,
    readonly model: string,
    private readonly timeoutMs = 30_000,
  ) {}

  async *stream(req: LlmRequest): AsyncIterable<LlmChunk> {
    let stream: AsyncIterable<GenerateContentResponse>;
    try {
      stream = await this.client.models.generateContentStream(toGeminiParams(this.model, req, this.timeoutMs));
    } catch (e) {
      throw toLlmError(e, req.signal);
    }

    let finish: string | undefined;
    let usage = { inputTokens: 0, outputTokens: 0 };
    try {
      for await (const chunk of stream) {
        if (chunk.promptFeedback?.blockReason) {
          // 입력 단계에서 막혔다. 후보가 없다.
          yield { type: 'finish', reason: 'blocked', usage: readUsage(chunk) ?? usage };
          return;
        }
        const candidate = chunk.candidates?.[0];
        for (const part of candidate?.content?.parts ?? []) {
          if (part.thought) continue; // 생각 요약은 사용자에게 보내지 않는다
          if (part.functionCall?.name) {
            yield { type: 'tool_call', name: part.functionCall.name, args: part.functionCall.args ?? {}, thoughtSignature: part.thoughtSignature };
          } else if (part.text) {
            yield { type: 'text', text: part.text };
          }
        }
        usage = readUsage(chunk) ?? usage;
        if (candidate?.finishReason) finish = candidate.finishReason;
      }
    } catch (e) {
      throw toLlmError(e, req.signal);
    }

    yield { type: 'finish', reason: toFinishReason(finish), usage };
  }
}

function readUsage(chunk: GenerateContentResponse): { inputTokens: number; outputTokens: number } | undefined {
  const u = chunk.usageMetadata;
  if (!u) return undefined;
  // 생각에 쓴 토큰도 출력으로 과금되므로 함께 센다.
  return { inputTokens: u.promptTokenCount ?? 0, outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) };
}

function toFinishReason(reason: string | undefined): LlmFinishReason {
  if (reason === FinishReason.STOP) return 'stop';
  if (reason === FinishReason.MAX_TOKENS) return 'max_tokens';
  if (reason && BLOCKED.has(reason)) return 'blocked';
  // 종료 사유 없이 끝났거나(연결이 중간에 끊김) 모델이 도구 호출을 잘못 만든 경우. 다시 부르면 될 수 있다.
  throw new LlmError(`Gemini 응답이 정상 종료되지 않음: ${reason ?? '종료 사유 없음'}`, true);
}

function toLlmError(e: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted) return signal.reason ?? e; // 우리가 끊은 것이다. 그대로 올린다.
  if (e instanceof LlmError) return e;
  if (e instanceof ApiError) return new LlmError(`Gemini API ${e.status}: ${e.message}`, isRetryableStatus(e.status), e.status);
  // 그 밖의 것은 네트워크 오류로 본다.
  return new LlmError(`Gemini 호출 실패: ${e instanceof Error ? e.message : String(e)}`, true);
}

export function createGeminiLlm(env: NodeJS.ProcessEnv = process.env): GeminiLlm {
  const apiKey = env.GEMINI_API_KEY;
  const model = env.GEMINI_MODEL;
  if (!apiKey) throw new Error('LLM_PROVIDER=gemini에는 환경 변수 GEMINI_API_KEY가 필요하다');
  // 모델 이름은 자주 바뀌므로 기본값을 두지 않는다. 쓸 모델을 명시하게 한다.
  if (!model) throw new Error('LLM_PROVIDER=gemini에는 환경 변수 GEMINI_MODEL(사용할 모델 이름)이 필요하다');
  return new GeminiLlm(new GoogleGenAI({ apiKey }), model);
}
