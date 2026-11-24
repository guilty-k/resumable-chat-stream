import { beforeAll, describe, expect, it } from 'vitest';
import { config } from '../../src/config';
import { chatDoc, dev, key, newChat, newUser, send, summaryCalls, turnDoc, usageOf, waitFor } from './helpers';

beforeAll(() => dev.seedCatalog(dev.db()));

describe('응답과 분리된 뒷일', () => {
  it('턴이 끝나면 트리거가 토큰 사용량을 더한다. 같은 턴을 다시 처리해도 두 번 더하지 않는다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    const result = await send(user, chatId, '안녕', { turnId });

    const usage = await waitFor(async () => {
      const u = await usageOf(user.uid);
      return u?.outputTokens ? u : undefined;
    });
    expect(usage).toMatchObject({ turns: 1, inputTokens: result.usage!.inputTokens, outputTokens: result.usage!.outputTokens });
    expect((await turnDoc(chatId, turnId))!.usageAppliedAt).toBeDefined();

    // 트리거가 같은 이벤트를 한 번 더 전달한 상황.
    expect(await dev.applyTurnUsage(chatId, turnId)).toBe('skipped');
    expect(await usageOf(user.uid)).toEqual(usage);
  });

  it('실패한 턴도 쓴 만큼은 집계한다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    await send(user, chatId, '안녕 [[fake:fail_mid=3]]', { turnId });
    await waitFor(async () => (await turnDoc(chatId, turnId))?.usageAppliedAt);
    expect(await usageOf(user.uid)).toMatchObject({ turns: 0 });
  });

  it('턴이 주기만큼 쌓이면 작업 큐가 대화를 한 번 요약한다. 같은 작업이 또 와도 LLM을 부르지 않는다', async () => {
    const user = await newUser({ plan: 'premium' });
    const chatId = await newChat(user);
    const every = config.summaryEveryTurns;
    for (let i = 0; i < every; i++) await send(user, chatId, `${i + 1}번째 이야기`);

    const chat = await waitFor(async () => {
      const c = await chatDoc(chatId);
      return c.summary ? c : undefined;
    });
    expect(chat.summary).toMatchObject({ uptoOrder: every });
    expect(chat.summary!.text.length).toBeGreaterThan(0);
    expect(await summaryCalls(chatId)).toBe(1);

    // 작업 큐가 같은 작업을 한 번 더 전달한 상황.
    expect(await dev.summarizeChat({ chatId, uptoOrder: every }, dev.llm())).toBe('skipped');
    expect(await summaryCalls(chatId)).toBe(1);

    // 요약이 생긴 뒤에도 대화는 이어진다.
    expect((await send(user, chatId, '요약 뒤 첫 마디')).error).toBeNull();
  });
});
