import { beforeAll, describe, expect, it } from 'vitest';
import { applyEvent, newTurnState } from '../../../client/stream-client.mjs';
import { config } from '../../src/config';
import { collect, dev, expectWellFormed, key, newChat, newUser, outboxCount, outboxDoc, post, resume, send, sleep, turnDoc, typesOf, usageOf } from './helpers';

beforeAll(() => dev.seedCatalog(dev.db()));

describe('생성하던 인스턴스가 죽었을 때', () => {
  it('다시 붙은 요청이 생성을 넘겨받고, 클라이언트는 turn.reset 뒤의 답만 남긴다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    const result = await send(user, chatId, '오늘 하늘 어땠어? [[fake:crash_after=4]]', { turnId });

    expect(result.error).toBeNull();
    expect(result.text).toBe(dev.composeReply('오늘 하늘 어땠어?', []));
    expect(result).toMatchObject({ attempt: 2, resets: 1 });
    expect(result.connections).toBeGreaterThanOrEqual(2);

    expect(await turnDoc(chatId, turnId)).toMatchObject({ status: 'completed', attempt: 2, replyText: result.text });
    const calls = await dev.fakeLlmCalls(turnId);
    expect(calls.map((c) => c.attempt)).toEqual([1, 2]); // 시도마다 한 번씩만 불렀다
    expect((await usageOf(user.uid))!.turns).toBe(1); // 다시 생성해도 횟수는 한 번
    // 두 번 생성했어도 완료 기록은 하나다. 밀려난 첫 실행은 턴을 닫지 못했다.
    expect(await outboxCount(chatId, turnId)).toBe(1);
    expect(await outboxDoc(chatId, turnId)).toMatchObject({ status: 'completed', order: 1 });

    // 저장된 이벤트: 첫 시도의 조각들, turn.reset, 두 번째 시도의 답. 순번은 끊기지 않는다.
    const stored = await collect(await resume(user, chatId, turnId, 0));
    expectWellFormed(stored);
    const resetAt = stored.findIndex((e) => e.type === 'turn.reset');
    expect(resetAt).toBeGreaterThan(0);
    expect(stored.slice(0, resetAt).every((e) => e.attempt === 1)).toBe(true);
    expect(stored.slice(resetAt).every((e) => e.attempt === 2)).toBe(true);
    const state = newTurnState();
    for (const ev of stored) applyEvent(state, ev);
    expect(state.text).toBe(result.text);
  });

  it('상한까지 다시 생성해도 죽으면 실패로 닫고 횟수를 돌려준다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    const result = await send(user, chatId, '안녕 [[fake:crash_always=2]]', { turnId });

    expect(result.error).toMatchObject({ code: 'attempts_exhausted', retryable: true });
    expect(await turnDoc(chatId, turnId)).toMatchObject({ status: 'failed', attempt: config.maxAttempts, error: { code: 'attempts_exhausted' } });
    expect((await dev.fakeLlmCalls(turnId)).map((c) => c.attempt)).toEqual([1, 2, 3]);
    expect((await usageOf(user.uid))!.turns).toBe(0);
    expect(await outboxDoc(chatId, turnId)).toMatchObject({ status: 'failed', order: null });
    // 실패한 턴 뒤에도 채팅은 계속 쓸 수 있다.
    expect((await send(user, chatId, '다시 안녕')).error).toBeNull();
  });

  it('멈춘 턴을 두고 다음 메시지를 보내면 멈춘 턴은 abandoned로 닫힌다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const deadId = key();
    await collect(await post(user, chatId, deadId, '안녕 [[fake:crash_always=2]]')); // 서버가 연결을 끊는다
    expect((await turnDoc(chatId, deadId))!.status).toBe('streaming');
    await sleep(config.leaseTtlMs + 300);

    const next = await send(user, chatId, '새 메시지');
    expect(next.error).toBeNull();
    expect(await turnDoc(chatId, deadId)).toMatchObject({ status: 'failed', error: { code: 'abandoned' } });
    const stored = await collect(await resume(user, chatId, deadId, 0));
    expectWellFormed(stored);
    expect(stored.at(-1)).toMatchObject({ type: 'error', data: { code: 'abandoned', retryable: false } });
    expect(await outboxDoc(chatId, deadId)).toMatchObject({ status: 'failed', order: null });
    expect((await usageOf(user.uid))!.turns).toBe(1); // 멈춘 턴은 환급, 새 턴만 1회
  });
});

describe('LLM 호출 실패', () => {
  it('출력 전에 실패하면 다시 불러서 끝내고, 클라이언트는 실패를 모른다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    const result = await send(user, chatId, '안녕 [[fake:fail_once]]', { turnId });
    expect(result).toMatchObject({ error: null, resets: 0, connections: 1 });
    expect(result.text).toBe(dev.composeReply('안녕', []));
    expect((await turnDoc(chatId, turnId))!.metrics).toMatchObject({ llmCalls: 2, llmRetries: 1 });
    expect(await dev.fakeLlmCalls(turnId)).toHaveLength(2);
  });

  it('일부를 내보낸 뒤 실패하면 다시 부르지 않고 실패로 닫는다. 같은 키로 다시 보내면 같은 실패가 재생된다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    const text = '안녕 [[fake:fail_mid=3]]';
    const result = await send(user, chatId, text, { turnId });
    expect(result.error).toMatchObject({ code: 'upstream_error', retryable: true });
    expect(typesOf(result.events).at(-1)).toBe('error');
    expectWellFormed(result.events);
    expect(await turnDoc(chatId, turnId)).toMatchObject({ status: 'failed', error: { code: 'upstream_error' } });
    expect((await usageOf(user.uid))!.turns).toBe(0);

    const again = await collect(await post(user, chatId, turnId, text));
    expect(again).toEqual(result.events);
    expect(await dev.fakeLlmCalls(turnId)).toHaveLength(1);
    expect((await usageOf(user.uid))!.turns).toBe(0);
  });

  it('다시 불러도 소용없는 실패는 재시도 없이 retryable: false로 닫는다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const turnId = key();
    const result = await send(user, chatId, '안녕 [[fake:fail_fatal]]', { turnId });
    expect(result.error).toMatchObject({ code: 'upstream_error', retryable: false });
    expect(await dev.fakeLlmCalls(turnId)).toHaveLength(1);
  });
});
