import { beforeAll, describe, expect, it } from 'vitest';
import { config } from '../../src/config';
import { chatDoc, dev, key, newChat, newUser, send, sleep, summaryCalls, summaryDoc, turnDoc, usageOf, waitFor } from './helpers';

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

    const summary = await waitFor(() => summaryDoc(chatId));
    expect(summary).toMatchObject({ uptoOrder: every });
    expect(summary.text.length).toBeGreaterThan(0);
    expect((await chatDoc(chatId)).turnCount).toBe(every);
    expect(await summaryCalls(chatId)).toBe(1);

    // 작업 큐가 같은 작업을 한 번 더 전달한 상황.
    expect(await dev.summarizeChat({ chatId, uptoOrder: every }, dev.llm())).toBe('skipped');
    expect(await summaryCalls(chatId)).toBe(1);

    // 요약이 생긴 뒤에도 대화는 이어진다.
    expect((await send(user, chatId, '요약 뒤 첫 마디')).error).toBeNull();
  });

  describe('트리거가 중간에 실패한 뒤 다시 실행될 때', () => {
    /** 트리거를 거치지 않고 끝난 턴 문서를 직접 만든다(set은 수정 이벤트가 아니라서 실제 트리거가 돌지 않는다). */
    async function finishedTurn(order: number) {
      const db = dev.db();
      const uid = `retry-${key()}`;
      const chat = db.collection('chats').doc();
      const turnId = key();
      await chat.set({ uid, characterId: 'seoyul', seriesId: dev.SERIES_ID, premiumOnly: false, activeTurnId: null, turnCount: order });
      const after = { uid, chatId: chat.id, status: 'completed', attempt: 1, usageDay: '20261125', plan: 'free', order, usage: { inputTokens: 100, outputTokens: 20 } };
      await chat.collection('turns').doc(turnId).set(after);
      const event = { chatId: chat.id, turnId, before: { ...after, status: 'streaming' }, after, eventId: key(), eventTime: new Date().toISOString() } as never;
      return { uid, chatId: chat.id, turnId, event };
    }

    it('사용량을 더한 뒤 요약 넣기에서 실패해도, 다시 실행하면 사용량은 한 번만 더해지고 요약은 들어간다', async () => {
      const t = await finishedTurn(config.summaryEveryTurns);
      const enqueued: unknown[] = [];

      await expect(dev.handleTurnFinished(t.event, { enqueueSummary: async () => Promise.reject(new Error('큐 일시 오류')) })).rejects.toThrow('큐 일시 오류');
      expect(await usageOf(t.uid)).toMatchObject({ inputTokens: 100, outputTokens: 20 });

      const second = await dev.handleTurnFinished(t.event, { enqueueSummary: async (task) => (enqueued.push(task), 'enqueued' as const) });
      expect(second).toBe('done');
      expect(await usageOf(t.uid)).toMatchObject({ inputTokens: 100, outputTokens: 20 });
      expect(enqueued).toEqual([{ chatId: t.chatId, uptoOrder: config.summaryEveryTurns }]);
    });

    it('요약 주기가 아닌 턴에서는 큐에 넣지 않는다', async () => {
      const t = await finishedTurn(config.summaryEveryTurns + 1);
      let called = false;
      await dev.handleTurnFinished(t.event, { enqueueSummary: async () => ((called = true), 'enqueued' as const) });
      expect(called).toBe(false);
    });

    it('너무 오래된 이벤트는 처리하지 않고 버린다', async () => {
      const t = await finishedTurn(1);
      const result = await dev.handleTurnFinished(t.event, { enqueueSummary: async () => 'enqueued', now: () => Date.now() + dev.MAX_EVENT_AGE_MS + 1000 });
      expect(result).toBe('dropped');
      expect(await usageOf(t.uid)).toBeUndefined();
    });

    it('턴이 끝난 변경이 아니면 무시한다', async () => {
      const t = await finishedTurn(1);
      const notFinished = { ...(t.event as object), before: (t.event as { after: unknown }).after } as never; // 이미 끝난 턴의 다른 수정
      expect(await dev.handleTurnFinished(notFinished, { enqueueSummary: async () => 'enqueued' })).toBe('ignored');
      expect(await usageOf(t.uid)).toBeUndefined();
    });
  });

  describe('요약 저장과 요청 경로', () => {
    it('채팅 문서를 읽고 쓰는 트랜잭션이 열려 있어도 요약 저장은 기다리지 않는다', async () => {
      const db = dev.db();
      const chat = db.collection('chats').doc();
      await chat.set({ uid: 'u', characterId: 'seoyul', seriesId: dev.SERIES_ID, premiumOnly: false, activeTurnId: null, turnCount: 3 });
      for (let order = 1; order <= 3; order++) {
        await chat.collection('turns').doc(key()).set({ uid: 'u', chatId: chat.id, status: 'completed', order, userText: `${order}번째 질문`, replyText: `${order}번째 답` });
      }

      // 턴 종료가 하는 일과 같은 모양: 채팅 문서를 읽고, 잠시 뒤 쓴다.
      const requestPath = db.runTransaction(async (tx) => {
        const snap = await tx.get(chat);
        await sleep(1500);
        tx.update(chat, { turnCount: (snap.get('turnCount') as number) + 1 });
      });
      await sleep(100);

      const startedAt = Date.now();
      const result = await dev.summarizeChat({ chatId: chat.id, uptoOrder: 3 }, dev.llm());
      const tookMs = Date.now() - startedAt;
      await requestPath;

      expect(result).toBe('updated');
      expect(tookMs, '요약 저장이 채팅 문서의 잠금을 기다렸다').toBeLessThan(1000);
      expect((await chat.get()).get('turnCount')).toBe(4);
    });
  });
});
