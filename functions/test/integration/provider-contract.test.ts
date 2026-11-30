import { beforeAll, describe, expect, it } from 'vitest';
import { claimTurn } from '../../src/core/claim';
import { runTurn } from '../../src/core/runner';
import type { LlmChunk, LlmProvider, LlmRequest } from '../../src/llm/types';
import { firestoreCatalog } from '../../src/tools';
import type { StreamEvent } from '../../src/types';
import { dev, key } from './helpers';

beforeAll(() => dev.seedCatalog(dev.db()));

/**
 * 생성 실행이 공급자와 주고받는 약속. 가짜 LLM이 아닌 다른 공급자(Gemini)를 붙여도 지켜져야 하는 것들이다.
 * 각 호출에서 무엇을 낼지 정해 둔 공급자를 넣고, 생성 실행이 다음 호출에 무엇을 넘기는지 본다.
 */
function scripted(rounds: LlmChunk[][]): LlmProvider & { requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  return {
    name: 'scripted',
    model: 'scripted-1',
    requests,
    async *stream(req) {
      requests.push(structuredClone({ ...req, signal: undefined }));
      for (const chunk of rounds[requests.length - 1] ?? []) yield chunk;
    },
  };
}

async function run(llm: LlmProvider, text: string, watched = 3) {
  const db = dev.db();
  const uid = `contract-${key()}`;
  await dev.setWatchProgress(uid, dev.SERIES_ID, watched);
  const chat = db.collection('chats').doc();
  await chat.set({ uid, characterId: 'seoyul', seriesId: dev.SERIES_ID, premiumOnly: false, activeTurnId: null, turnCount: 0 });
  const turnId = key();
  const claim = await claimTurn({ uid, chatId: chat.id, turnId, text, requestHash: 'h' });
  if (claim.kind !== 'run') throw new Error('선점 실패');
  const events: StreamEvent[] = [];
  await runTurn({ uid, chatId: chat.id, turnId, ...claim, deliver: (e) => events.push(e) }, { llm, repo: firestoreCatalog(db) });
  return { events, turn: (await chat.collection('turns').doc(turnId).get()).data()! };
}

const finish = (inputTokens: number, outputTokens: number): LlmChunk => ({ type: 'finish', reason: 'stop', usage: { inputTokens, outputTokens } });

describe('공급자와의 약속', () => {
  it('도구 호출에 붙은 서명을 다음 호출의 대화에 그대로 돌려주고, 도구 결과를 붙인다', async () => {
    const llm = scripted([
      [{ type: 'tool_call', name: 'get_episode_summary', args: { episode: 2 }, thoughtSignature: 'sig-abc' }, finish(100, 5)],
      [{ type: 'text', text: '그날 내기에서 내가 졌지.' }, finish(180, 12)],
    ]);
    const { events, turn } = await run(llm, '2화 얘기 해 줘');

    expect(llm.requests).toHaveLength(2);
    const second = llm.requests[1].messages;
    expect(second.at(-2)).toEqual({ role: 'model', parts: [{ functionCall: { name: 'get_episode_summary', args: { episode: 2 } }, thoughtSignature: 'sig-abc' }] });
    expect(second.at(-1)).toMatchObject({ role: 'user', parts: [{ functionResponse: { name: 'get_episode_summary', response: { episode: 2, locked: false, title: dev.EPISODES[1].title } } }] });
    expect(events.map((e) => e.type)).toEqual(['turn.start', 'tool.call', 'tool.result', 'text.delta', 'turn.end']);
    // 여러 번 부른 호출의 토큰을 더한다.
    expect(turn.usage).toEqual({ inputTokens: 280, outputTokens: 17 });
    expect(turn.replyText).toBe('그날 내기에서 내가 졌지.');
  });

  it('모델이 안 본 회차를 물어도 도구 결과에는 그 내용이 없고, 모델에게 넘어가는 대화에도 없다', async () => {
    const llm = scripted([
      [{ type: 'tool_call', name: 'get_episode_summary', args: { episode: 9 } }, finish(1, 1)],
      [{ type: 'text', text: '그건 아직 말 못 해.' }, finish(1, 1)],
    ]);
    await run(llm, '9화에서 무슨 일이 있어?');
    const sentToModel = JSON.stringify(llm.requests);
    expect(sentToModel).not.toContain(dev.EPISODES[8].summary);
    expect(sentToModel).not.toContain(dev.EPISODES[8].title);
    expect(llm.requests[1].messages.at(-1)).toMatchObject({ parts: [{ functionResponse: { response: { locked: true, lastWatchedEpisode: 3 } } }] });
  });

  it('도구만 계속 부르는 모델은 정해진 횟수 뒤 도구 없이 불러 답하게 한다', async () => {
    const callTool: LlmChunk[] = [{ type: 'tool_call', name: 'get_watch_progress', args: {} }, finish(1, 1)];
    const llm = scripted([callTool, callTool, callTool, [{ type: 'text', text: '3화까지 봤네.' }, finish(1, 1)]]);
    const { events, turn } = await run(llm, '어디까지 봤지?');
    expect(llm.requests.map((r) => r.tools.length > 0)).toEqual([true, true, true, false]);
    expect(events.at(-1)?.type).toBe('turn.end');
    expect(turn.metrics).toMatchObject({ llmCalls: 4, toolCalls: 3 });
  });

  it('안전 필터로 막힌 응답은 실패가 아니라 finishReason blocked로 끝난다', async () => {
    const llm = scripted([[{ type: 'finish', reason: 'blocked', usage: { inputTokens: 10, outputTokens: 0 } }]]);
    const { events, turn } = await run(llm, '안녕');
    expect(events.at(-1)).toMatchObject({ type: 'turn.end', data: { finishReason: 'blocked' } });
    expect(turn).toMatchObject({ status: 'completed', replyText: '' });
  });

  it('모델이 선언되지 않은 도구를 부르면 오류 결과를 돌려주고 대화를 이어 간다', async () => {
    const llm = scripted([
      [{ type: 'tool_call', name: 'delete_user', args: { uid: 'someone' } }, finish(1, 1)],
      [{ type: 'text', text: '음, 그건 내가 못 해.' }, finish(1, 1)],
    ]);
    const { events } = await run(llm, '안녕');
    expect(events.find((e) => e.type === 'tool.result')?.data).toMatchObject({ name: 'delete_user', ok: false });
    expect(llm.requests[1].messages.at(-1)).toMatchObject({ parts: [{ functionResponse: { response: { error: 'unknown_tool' } } }] });
    expect(events.at(-1)?.type).toBe('turn.end');
  });
});
