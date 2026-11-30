import { ApiError, type GenerateContentParameters, type GenerateContentResponse } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { createGeminiLlm, GeminiLlm, isRetryableStatus, toGeminiParams, type GeminiClient } from '../../src/llm/gemini';
import { LlmError, type LlmChunk, type LlmRequest } from '../../src/llm/types';
import { TOOL_DECLARATIONS } from '../../src/tools';

/**
 * 실제 API를 부르지 않는다. SDK 응답과 같은 모양의 가짜 스트림을 넣어 변환만 확인한다.
 * 실제 호출에서만 드러나는 것(모델이 실제로 내는 조각 모양, 요청 거절 사유)은 이 테스트로 알 수 없다.
 */
const request = (over: Partial<LlmRequest> = {}): LlmRequest => ({
  system: '너는 한서율이다.',
  messages: [{ role: 'user', parts: [{ text: '2화 얘기 해 줘' }] }],
  tools: TOOL_DECLARATIONS,
  maxOutputTokens: 256,
  meta: { purpose: 'chat', chatId: 'c', turnId: 't', attempt: 1, callIndex: 0 },
  ...over,
});

const chunk = (o: object) => o as GenerateContentResponse;
function clientOf(chunks: (GenerateContentResponse | Error)[], seen: GenerateContentParameters[] = []): GeminiClient {
  return {
    models: {
      async generateContentStream(params) {
        seen.push(params);
        return (async function* () {
          for (const c of chunks) {
            if (c instanceof Error) throw c;
            yield c;
          }
        })();
      },
    },
  };
}
async function collect(llm: GeminiLlm, req = request()): Promise<LlmChunk[]> {
  const out: LlmChunk[] = [];
  for await (const c of llm.stream(req)) out.push(c);
  return out;
}
const textPart = (text: string, finishReason?: string, usageMetadata?: object) => chunk({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason }], usageMetadata });

describe('Gemini 공급자: 요청 만들기', () => {
  it('시스템 지시, 도구 선언, 출력 상한, 중단 신호, 제한 시간을 넘긴다', () => {
    const signal = new AbortController().signal;
    const params = toGeminiParams('model-x', request({ signal }), 12_000);
    expect(params.model).toBe('model-x');
    expect(params.config).toMatchObject({ systemInstruction: '너는 한서율이다.', maxOutputTokens: 256, abortSignal: signal, httpOptions: { timeout: 12_000 } });
    const declarations = params.config!.tools![0] as { functionDeclarations: { name: string; parametersJsonSchema: unknown }[] };
    expect(declarations.functionDeclarations.map((d) => d.name)).toEqual(TOOL_DECLARATIONS.map((t) => t.name));
    expect(declarations.functionDeclarations[2].parametersJsonSchema).toEqual(TOOL_DECLARATIONS[2].parameters);
  });

  it('도구가 없으면 tools를 보내지 않는다', () => {
    expect(toGeminiParams('m', request({ tools: [] }), 1000).config).not.toHaveProperty('tools');
  });

  it('도구 호출과 그 응답을 대화에 넣고, 모델이 준 서명을 그대로 돌려준다', () => {
    const params = toGeminiParams(
      'm',
      request({
        messages: [
          { role: 'user', parts: [{ text: '2화 얘기 해 줘' }] },
          { role: 'model', parts: [{ functionCall: { name: 'get_episode_summary', args: { episode: 2 } }, thoughtSignature: 'sig-1' }] },
          { role: 'user', parts: [{ functionResponse: { name: 'get_episode_summary', response: { episode: 2, locked: false } } }] },
        ],
      }),
      1000,
    );
    expect(params.contents).toEqual([
      { role: 'user', parts: [{ text: '2화 얘기 해 줘' }] },
      { role: 'model', parts: [{ functionCall: { name: 'get_episode_summary', args: { episode: 2 } }, thoughtSignature: 'sig-1' }] },
      { role: 'user', parts: [{ functionResponse: { name: 'get_episode_summary', response: { episode: 2, locked: false } } }] },
    ]);
  });
});

describe('Gemini 공급자: 응답 읽기', () => {
  it('글 조각을 차례로 내고 마지막에 종료 사유와 사용량을 낸다', async () => {
    const llm = new GeminiLlm(clientOf([textPart('안녕, '), textPart('오늘 하늘 봤어?', 'STOP', { promptTokenCount: 120, candidatesTokenCount: 9, thoughtsTokenCount: 30 })]), 'm');
    expect(await collect(llm)).toEqual([
      { type: 'text', text: '안녕, ' },
      { type: 'text', text: '오늘 하늘 봤어?' },
      { type: 'finish', reason: 'stop', usage: { inputTokens: 120, outputTokens: 39 } }, // 생각 토큰도 출력으로 센다
    ]);
  });

  it('도구 호출을 서명과 함께 내고, 생각 요약은 내보내지 않는다', async () => {
    const llm = new GeminiLlm(
      clientOf([
        chunk({ candidates: [{ content: { parts: [{ text: '회차를 확인해야겠다', thought: true }] } }] }),
        chunk({ candidates: [{ content: { parts: [{ functionCall: { name: 'get_episode_summary', args: { episode: 2 } }, thoughtSignature: 'sig-1' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 8 } }),
      ]),
      'm',
    );
    expect(await collect(llm)).toEqual([
      { type: 'tool_call', name: 'get_episode_summary', args: { episode: 2 }, thoughtSignature: 'sig-1' },
      { type: 'finish', reason: 'stop', usage: { inputTokens: 50, outputTokens: 8 } },
    ]);
  });

  it.each([
    ['MAX_TOKENS', 'max_tokens'],
    ['SAFETY', 'blocked'],
    ['PROHIBITED_CONTENT', 'blocked'],
    ['RECITATION', 'blocked'],
  ])('종료 사유 %s → %s', async (reason, expected) => {
    const out = await collect(new GeminiLlm(clientOf([textPart('가', reason)]), 'm'));
    expect(out.at(-1)).toMatchObject({ type: 'finish', reason: expected });
  });

  it('입력이 막히면 글 없이 blocked로 끝낸다', async () => {
    const out = await collect(new GeminiLlm(clientOf([chunk({ promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 10 } })]), 'm'));
    expect(out).toEqual([{ type: 'finish', reason: 'blocked', usage: { inputTokens: 10, outputTokens: 0 } }]);
  });

  it('종료 사유 없이 끝나거나 모델이 도구 호출을 잘못 만들면 다시 부를 수 있는 실패로 본다', async () => {
    await expect(collect(new GeminiLlm(clientOf([textPart('가')]), 'm'))).rejects.toMatchObject({ retryable: true });
    await expect(collect(new GeminiLlm(clientOf([textPart('', 'MALFORMED_FUNCTION_CALL')]), 'm'))).rejects.toMatchObject({ retryable: true });
  });
});

describe('Gemini 공급자: 실패 분류', () => {
  const apiError = (status: number) => new ApiError({ status, message: `status ${status}` });

  it.each([
    [429, true],
    [500, true],
    [503, true],
    [408, true],
    [400, false],
    [401, false],
    [403, false],
    [404, false],
  ])('HTTP %i → 다시 부르기 %s', async (status, retryable) => {
    expect(isRetryableStatus(status)).toBe(retryable);
    const failing: GeminiClient = { models: { generateContentStream: async () => Promise.reject(apiError(status)) } };
    const error = await collect(new GeminiLlm(failing, 'm')).catch((e) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect(error).toMatchObject({ retryable, status });
  });

  it('스트림 도중의 API 오류도 같은 기준으로 분류한다', async () => {
    const seen: LlmChunk[] = [];
    const llm = new GeminiLlm(clientOf([textPart('가'), apiError(503)]), 'm');
    const run = async () => {
      for await (const c of llm.stream(request())) seen.push(c);
    };
    await expect(run()).rejects.toMatchObject({ retryable: true, status: 503 });
    expect(seen).toEqual([{ type: 'text', text: '가' }]);
  });

  it('네트워크 오류는 다시 부를 수 있는 실패로 본다', async () => {
    const failing: GeminiClient = { models: { generateContentStream: async () => Promise.reject(new TypeError('fetch failed')) } };
    await expect(collect(new GeminiLlm(failing, 'm'))).rejects.toMatchObject({ retryable: true });
  });

  it('우리가 끊은 경우에는 끊은 이유를 그대로 올린다(LLM 실패로 바꾸지 않는다)', async () => {
    const reason = new Error('임대를 잃음');
    const controller = new AbortController();
    controller.abort(reason);
    const failing: GeminiClient = { models: { generateContentStream: async () => Promise.reject(new Error('aborted')) } };
    await expect(collect(new GeminiLlm(failing, 'm'), request({ signal: controller.signal }))).rejects.toBe(reason);
  });
});

describe('Gemini 공급자: 설정', () => {
  it('키나 모델 이름이 없으면 무엇이 필요한지 알려 주며 실패한다', () => {
    expect(() => createGeminiLlm({})).toThrow('GEMINI_API_KEY');
    expect(() => createGeminiLlm({ GEMINI_API_KEY: 'k' })).toThrow('GEMINI_MODEL');
    expect(createGeminiLlm({ GEMINI_API_KEY: 'k', GEMINI_MODEL: 'some-model' })).toMatchObject({ name: 'gemini', model: 'some-model' });
  });
});
