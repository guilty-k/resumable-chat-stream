import { beforeAll, describe, expect, it } from 'vitest';
import { applyEvent, newTurnState } from '../../../client/stream-client.mjs';
import { baseUrl, collect, dev, errorCode, expectWellFormed, key, newChat, newUser, post, resume, send, textOf, turnDoc, typesOf, usageOf, waitFor } from './helpers';

beforeAll(() => dev.seedCatalog(dev.db()));

describe('스트리밍', () => {
  it('답이 조각으로 나뉘어 시간 간격을 두고 도착하고, 모든 이벤트가 스키마에 맞는다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const arrivals: number[] = [];
    const turnId = key();
    const result = await send(user, chatId, '오늘 하늘 어땠어?', { turnId, onEvent: () => arrivals.push(Date.now()) });

    expect(result.text).toBe(dev.composeReply('오늘 하늘 어땠어?', []));
    expect(result).toMatchObject({ finishReason: 'stop', error: null, attempt: 1, connections: 1 });
    expectWellFormed(result.events);
    expect(typesOf(result.events).at(0)).toBe('turn.start');
    expect(typesOf(result.events).at(-1)).toBe('turn.end');
    expect(result.events.filter((e) => e.type === 'text.delta').length).toBeGreaterThanOrEqual(3);
    // 한꺼번에 오지 않았다: 첫 이벤트와 마지막 이벤트 사이에 실제 시간이 흘렀다.
    expect(arrivals.at(-1)! - arrivals[0]).toBeGreaterThan(300);

    const turn = await turnDoc(chatId, turnId);
    expect(turn).toMatchObject({ status: 'completed', order: 1, replyText: result.text, usage: result.usage });
    expect(turn!.metrics).toMatchObject({ llmCalls: 1, llmRetries: 0, toolCalls: 0 });
    expect(turn!.metrics!.ttftMs).toBeGreaterThanOrEqual(0);
  });

  it('턴 상태 조회로 스트리밍 없이 결과를 받을 수 있다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    const result = await send(user, chatId, '안녕', { turnId });
    const res = await fetch(`${baseUrl}/v1/chats/${chatId}/turns/${turnId}`, { headers: { Authorization: `Bearer ${user.token}` } });
    expect(await res.json()).toEqual({ turnId, status: 'completed', attempt: 1, replyText: result.text, finishReason: 'stop', error: null });
  });
});

describe('연결 끊김과 이어받기', () => {
  it('두 번 끊겨도 이어받아 조립한 답이 끊기지 않은 답과 같고, 생성은 한 번이다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    const text = '요즘 연습은 잘 돼?';
    const result = await send(user, chatId, text, { turnId, dropWhen: (ev) => ev.seq === 3 || ev.seq === 6 });

    expect(result).toMatchObject({ drops: 2, connections: 3, error: null, resets: 0 });
    expect(result.text).toBe(dev.composeReply(text, []));
    expectWellFormed(result.events);

    // 처음부터 다시 받은 이벤트와, 끊기며 받은 이벤트가 한 줄도 다르지 않다.
    const replayed = await collect(await resume(user, chatId, turnId, 0));
    expect(replayed).toEqual(result.events);
    expect(await dev.fakeLlmCalls(turnId)).toHaveLength(1);
  });

  it('after 뒤의 이벤트만 온다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    const result = await send(user, chatId, '안녕', { turnId });
    const tail = await collect(await resume(user, chatId, turnId, 4));
    expect(tail).toEqual(result.events.slice(4));
    expectWellFormed(tail, 5);
    expect(await collect(await resume(user, chatId, turnId, result.lastSeq))).toEqual([]);
  });

  it('생성 중에 다른 연결이 붙으면 같은 이벤트를 실시간으로 따라간다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    const first = send(user, chatId, '오늘 하늘 어땠어? [[fake:delay=40]]', { turnId });
    await waitFor(() => turnDoc(chatId, turnId));
    const second = await collect(await resume(user, chatId, turnId, 0));
    const result = await first;
    expect(second).toEqual(result.events);
    expect(await dev.fakeLlmCalls(turnId)).toHaveLength(1);
  });

  it('응답을 한 줄도 못 읽고 끊겨도 같은 키로 다시 보내면 같은 답을 받는다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    const text = '오늘 하늘 어땠어?';
    const lost = await post(user, chatId, turnId, text);
    await lost.body!.cancel(); // 서버는 요청을 받았지만 클라이언트는 아무것도 읽지 못했다
    const result = await send(user, chatId, text, { turnId });
    expect(result.text).toBe(dev.composeReply(text, []));
    expect(await dev.fakeLlmCalls(turnId)).toHaveLength(1);
    expect((await usageOf(user.uid))!.turns).toBe(1);
  });
});

describe('중복 요청', () => {
  it('같은 키의 요청 5개가 동시에 와도 생성은 한 번이고 모두 같은 이벤트를 받는다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    const text = '동시에 다섯 번 눌렀어';
    const results = await Promise.all(Array.from({ length: 5 }, () => send(user, chatId, text, { turnId })));

    for (const r of results) {
      expect(r.text).toBe(dev.composeReply(text, []));
      expect(r.events).toEqual(results[0].events);
    }
    expect(await dev.fakeLlmCalls(turnId)).toHaveLength(1);
    expect((await usageOf(user.uid))!.turns).toBe(1);
    expect((await turnDoc(chatId, turnId))!.attempt).toBe(1);
  });

  it('끝난 턴을 같은 키로 다시 보내면 저장된 이벤트를 그대로 재생하고 LLM을 부르지 않는다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    const first = await send(user, chatId, '안녕', { turnId });
    const again = await collect(await post(user, chatId, turnId, '안녕'));
    expect(again).toEqual(first.events);
    expect(await dev.fakeLlmCalls(turnId)).toHaveLength(1);
    expect((await usageOf(user.uid))!.turns).toBe(1);
  });

  it('같은 키에 다른 본문이면 409로 거절한다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    await send(user, chatId, '안녕', { turnId });
    const res = await post(user, chatId, turnId, '다른 말');
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('idempotency_key_reused');
  });

  it('앞선 턴이 생성 중이면 다른 키의 요청은 409와 Retry-After를 받는다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const slowId = key();
    const slow = send(user, chatId, '천천히 말해 줘 [[fake:delay=60]]', { turnId: slowId });
    await waitFor(() => turnDoc(chatId, slowId));
    const res = await post(user, chatId, key(), '끼어들기');
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('turn_in_progress');
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    await slow;
    // 앞선 턴이 끝나면 받는다.
    expect((await send(user, chatId, '이제 내 차례')).error).toBeNull();
    expect((await usageOf(user.uid))!.turns).toBe(2); // 거절된 요청은 횟수에 들어가지 않는다
  });
});

describe('도구 호출과 스포일러 차단', () => {
  it('본 회차를 물으면 도구로 찾은 내용을 말한다', async () => {
    const user = await newUser({ watched: 3 });
    const chatId = await newChat(user);
    const turnId = key();
    const result = await send(user, chatId, '2화 얘기 해 줘', { turnId });
    expect(typesOf(result.events)).toEqual(expect.arrayContaining(['tool.call', 'tool.result']));
    expect(result.text).toContain(dev.EPISODES[1].summary);
    expect((await turnDoc(chatId, turnId))!.metrics).toMatchObject({ llmCalls: 2, toolCalls: 1 });
    expectWellFormed(result.events);
  });

  it('안 본 회차를 물으면 그 회차 내용은 답에도 스트림에도 나오지 않는다', async () => {
    const user = await newUser({ watched: 3 });
    const chatId = await newChat(user);
    const result = await send(user, chatId, '7화 얘기 해 줘');
    const wire = JSON.stringify(result.events);
    expect(wire).not.toContain(dev.EPISODES[6].summary);
    expect(wire).not.toContain(dev.EPISODES[6].title);
    expect(result.text).toContain('3화까지');
    const call = result.events.find((e) => e.type === 'tool.call')!;
    expect(call.data).toEqual({ callId: '1-1', name: 'get_episode_summary' }); // 인자는 싣지 않는다
  });

  it('앞선 턴의 대화가 다음 턴의 문맥에 들어간다', async () => {
    const user = await newUser({ watched: 5 });
    const chatId = await newChat(user);
    const a = key();
    const b = key();
    await send(user, chatId, '안녕', { turnId: a });
    await send(user, chatId, '또 왔어', { turnId: b });
    const [first, second] = await Promise.all([turnDoc(chatId, a), turnDoc(chatId, b)]);
    expect(second!.order).toBe(2);
    expect(second!.usage!.inputTokens).toBeGreaterThan(first!.usage!.inputTokens);
  });
});

describe('화면 구성 요소(ui 이벤트)', () => {
  it('다음에 볼 회차를 물으면 답과 함께 이어 보기 카드가 온다. 그 회차의 제목과 내용은 어디에도 없다', async () => {
    const user = await newUser({ watched: 3 });
    const chatId = await newChat(user);
    const turnId = key();
    const result = await send(user, chatId, '다음 화는 뭐야?', { turnId });

    expect(result.error).toBeNull();
    expectWellFormed(result.events);
    expect(typesOf(result.events)).toEqual(expect.arrayContaining(['tool.call', 'tool.result', 'ui']));
    expect(result.ui).toHaveLength(1);
    expect(result.ui[0]).toMatchObject({
      version: '1.0',
      createSurface: { surfaceId: `next-episode-${turnId}-1`, dataModel: { seriesTitle: dev.SERIES.title, label: '4화 · 전체 12화' } },
    });
    expect(result.text).toContain('4화');
    const wire = JSON.stringify(result.events);
    expect(wire).not.toContain(dev.EPISODES[3].title);
    expect(wire).not.toContain(dev.EPISODES[3].summary);

    // 이어받아도 같은 카드가 온다.
    expect(await collect(await resume(user, chatId, turnId, 0))).toEqual(result.events);
  });

  it('끝까지 본 사용자에게는 카드가 오지 않는다', async () => {
    const user = await newUser({ watched: 12 });
    const chatId = await newChat(user);
    const result = await send(user, chatId, '다음 화는 뭐야?');
    expect(result.ui).toEqual([]);
    expect(typesOf(result.events)).not.toContain('ui');
    expect(result.text).toContain('다 봤');
  });
});

describe('클라이언트 규칙으로 다시 읽기', () => {
  it('저장된 이벤트를 처음부터 적용하면 같은 답이 된다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    const result = await send(user, chatId, '오늘 하늘 어땠어?', { turnId });
    const state = newTurnState();
    for (const ev of await collect(await resume(user, chatId, turnId))) applyEvent(state, ev);
    expect(state.text).toBe(result.text);
    expect(textOf(result.events)).toBe(result.text);
  });
});
