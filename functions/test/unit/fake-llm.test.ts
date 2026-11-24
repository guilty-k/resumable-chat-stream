import { describe, expect, it } from 'vitest';
import { SimulatedCrash } from '../../src/errors';
import { composeReply, FakeLlm, parseDirectives, pickToolCall, splitChunks, type FakeCallRecord } from '../../src/llm/fake';
import { LlmError, type LlmChunk, type LlmRequest } from '../../src/llm/types';
import { TOOL_DECLARATIONS } from '../../src/tools';

const request = (text: string, over: Partial<LlmRequest> = {}): LlmRequest => ({
  system: '시스템',
  messages: [{ role: 'user', parts: [{ text }] }],
  tools: TOOL_DECLARATIONS,
  maxOutputTokens: 512,
  meta: { purpose: 'chat', chatId: 'c1', turnId: 't1', attempt: 1, callIndex: 0 },
  ...over,
});

async function collect(stream: AsyncIterable<LlmChunk>): Promise<LlmChunk[]> {
  const out: LlmChunk[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

const textOf = (chunks: LlmChunk[]) => chunks.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('');

describe('가짜 LLM', () => {
  const llm = new FakeLlm({ chunkDelayMs: 0 });

  it('표식을 떼어 내고 값으로 읽는다', () => {
    const { clean, directives } = parseDirectives('안녕 [[fake:delay=5]] 반가워 [[fake:fail_once]]');
    expect(clean).toBe('안녕  반가워');
    expect(directives.get('delay')).toBe(5);
    expect(directives.get('fail_once')).toBe(1);
  });

  it('조각을 다시 붙이면 원문이 된다(한글·이모지 포함)', () => {
    const text = '옥상 바람이 세다 🌧️ 풍속 3미터!';
    expect(splitChunks(text).join('')).toBe(text);
  });

  it('같은 입력에는 같은 조각을 같은 순서로 낸다', async () => {
    const a = await collect(llm.stream(request('오늘 하늘 어땠어?')));
    const b = await collect(llm.stream(request('오늘 하늘 어땠어?')));
    expect(a).toEqual(b);
    expect(textOf(a)).toBe(composeReply('오늘 하늘 어땠어?', []));
    expect(a.at(-1)).toMatchObject({ type: 'finish', reason: 'stop' });
  });

  it('회차를 물으면 도구를 부르고, 도구 응답이 오면 그 내용으로 답한다', async () => {
    expect(pickToolCall('7화 얘기 해 줘')).toEqual({ name: 'get_episode_summary', args: { episode: 7 } });
    const first = await collect(llm.stream(request('2화 얘기 해 줘')));
    expect(first[0]).toEqual({ type: 'tool_call', name: 'get_episode_summary', args: { episode: 2 } });

    const second = await collect(
      llm.stream(
        request('2화 얘기 해 줘', {
          messages: [
            { role: 'user', parts: [{ text: '2화 얘기 해 줘' }] },
            { role: 'model', parts: [{ functionCall: { name: 'get_episode_summary', args: { episode: 2 } } }] },
            { role: 'user', parts: [{ functionResponse: { name: 'get_episode_summary', response: { episode: 2, locked: false, title: '내기', summary: '요약문.' } } }] },
          ],
        }),
      ),
    );
    expect(textOf(second)).toContain('요약문.');
  });

  it('도구가 주어지지 않으면 도구를 부르지 않는다', async () => {
    const chunks = await collect(llm.stream(request('7화 얘기 해 줘', { tools: [] })));
    expect(chunks.some((c) => c.type === 'tool_call')).toBe(false);
  });

  it('출력 토큰 상한에서 자르고 max_tokens로 끝낸다', async () => {
    const chunks = await collect(llm.stream(request('오늘 하늘 어땠어?', { maxOutputTokens: 5 })));
    expect(Array.from(textOf(chunks)).length).toBeLessThanOrEqual(10);
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: 'max_tokens' });
  });

  it('fail_once는 첫 호출만 실패한다', async () => {
    await expect(collect(llm.stream(request('안녕 [[fake:fail_once]]')))).rejects.toMatchObject({ retryable: true });
    const retry = request('안녕 [[fake:fail_once]]');
    retry.meta.callIndex = 1;
    expect(textOf(await collect(llm.stream(retry)))).toBe(composeReply('안녕', []));
  });

  it('fail_mid는 조각 N개 뒤에, fail_fatal은 출력 전에 실패한다', async () => {
    const seen: LlmChunk[] = [];
    const run = async () => {
      for await (const c of llm.stream(request('안녕 [[fake:fail_mid=3]]'))) seen.push(c);
    };
    await expect(run()).rejects.toBeInstanceOf(LlmError);
    expect(seen).toHaveLength(3);
    await expect(collect(llm.stream(request('안녕 [[fake:fail_fatal]]')))).rejects.toMatchObject({ retryable: false });
  });

  it('crash_after는 첫 시도에서만, crash_always는 모든 시도에서 중단을 흉내 낸다', async () => {
    await expect(collect(llm.stream(request('안녕 [[fake:crash_after=2]]')))).rejects.toBeInstanceOf(SimulatedCrash);
    const second = request('안녕 [[fake:crash_after=2]]');
    second.meta.attempt = 2;
    expect(textOf(await collect(llm.stream(second)))).toBe(composeReply('안녕', []));
    const always = request('안녕 [[fake:crash_always=2]]');
    always.meta.attempt = 3;
    await expect(collect(llm.stream(always))).rejects.toBeInstanceOf(SimulatedCrash);
  });

  it('호출을 기록한다', async () => {
    const calls: FakeCallRecord[] = [];
    const recording = new FakeLlm({ chunkDelayMs: 0, recordCall: async (c) => void calls.push(c) });
    await collect(recording.stream(request('안녕')));
    expect(calls).toEqual([{ purpose: 'chat', chatId: 'c1', turnId: 't1', attempt: 1, callIndex: 0 }]);
  });
});
