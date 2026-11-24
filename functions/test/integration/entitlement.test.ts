import { beforeAll, describe, expect, it } from 'vitest';
import { createChat } from '../../../client/stream-client.mjs';
import { config } from '../../src/config';
import { baseUrl, dev, errorCode, key, newChat, newUser, post, resume, send, usageOf } from './helpers';

beforeAll(() => dev.seedCatalog(dev.db()));

describe('인증', () => {
  it('토큰이 없거나 틀리면 401', async () => {
    const none = await fetch(`${baseUrl}/v1/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"characterId":"seoyul"}' });
    expect(none.status).toBe(401);
    const bad = await fetch(`${baseUrl}/v1/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer nope' }, body: '{"characterId":"seoyul"}' });
    expect(bad.status).toBe(401);
    expect(await errorCode(bad)).toBe('unauthenticated');
  });

  it('남의 채팅과 턴은 없는 것으로 보인다', async () => {
    const owner = await newUser();
    const other = await newUser();
    const chatId = await newChat(owner);
    const turnId = key();
    await send(owner, chatId, '안녕', { turnId });
    expect((await post(other, chatId, key(), '끼어들기')).status).toBe(404);
    expect((await resume(other, chatId, turnId)).status).toBe(404);
    expect((await fetch(`${baseUrl}/v1/chats/${chatId}/turns/${turnId}`, { headers: { Authorization: `Bearer ${other.token}` } })).status).toBe(404);
  });
});

describe('요청 검사', () => {
  it('멱등성 키가 없거나 형식이 틀리면 400', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    expect((await post(user, chatId, null, '안녕')).status).toBe(400);
    expect((await post(user, chatId, 'short', '안녕')).status).toBe(400);
    expect((await post(user, chatId, 'has space!!', '안녕')).status).toBe(400);
  });

  it('본문이 비었거나 너무 길면 400이고 횟수를 쓰지 않는다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    expect((await post(user, chatId, key(), '   ')).status).toBe(400);
    expect((await post(user, chatId, key(), 'x'.repeat(2001))).status).toBe(400);
    expect((await post(user, chatId, key(), 42)).status).toBe(400);
    expect(await usageOf(user.uid)).toBeUndefined();
  });

  it('없는 턴을 이어받으려 하면 404, after가 숫자가 아니면 400', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    expect((await resume(user, chatId, key())).status).toBe(404);
    const bad = await fetch(`${baseUrl}/v1/chats/${chatId}/turns/${key()}/events?after=abc`, { headers: { Authorization: `Bearer ${user.token}` } });
    expect(bad.status).toBe(400);
  });
});

describe('이용 권한과 상한', () => {
  it('무료 사용자는 하루 횟수를 넘기면 429와 Retry-After를 받는다', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const limit = config.limits.free.turnsPerDay;
    for (let i = 0; i < limit; i++) expect((await send(user, chatId, `${i + 1}번째`)).error).toBeNull();

    const res = await post(user, chatId, key(), '한 번만 더');
    expect(res.status).toBe(429);
    expect(await errorCode(res)).toBe('quota_exceeded');
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await usageOf(user.uid))!.turns).toBe(limit);
  });

  it('유료 사용자는 무료 상한을 넘겨도 쓸 수 있다', async () => {
    const user = await newUser({ plan: 'premium' });
    const chatId = await newChat(user);
    for (let i = 0; i < config.limits.free.turnsPerDay + 1; i++) expect((await send(user, chatId, `${i + 1}번째`)).error).toBeNull();
  });

  it('하루 토큰 예산을 넘기면 429 token_budget_exceeded', async () => {
    const user = await newUser();
    const chatId = await newChat(user);
    const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    await dev.db().doc(`usageDaily/${user.uid}_${day}`).set({ uid: user.uid, day, turns: 0, inputTokens: config.limits.free.tokensPerDay, outputTokens: 0 });
    const res = await post(user, chatId, key(), '안녕');
    expect(res.status).toBe(429);
    expect(await errorCode(res)).toBe('token_budget_exceeded');
  });

  it('구독 전용 캐릭터는 무료 사용자가 채팅을 만들 수 없다', async () => {
    const free = await newUser();
    await expect(createChat({ baseUrl, token: free.token, characterId: 'dohyun' })).rejects.toMatchObject({ status: 403, code: 'entitlement_required' });
    const premium = await newUser({ plan: 'premium' });
    const chatId = await newChat(premium, 'dohyun');
    expect((await send(premium, chatId, '안녕')).error).toBeNull();
  });

  it('구독이 만료되면 만들어 둔 구독 전용 채팅에서도 403', async () => {
    const user = await newUser({ plan: 'premium' });
    const chatId = await newChat(user, 'dohyun');
    await dev.setEntitlement(user.uid, 'premium', new Date(Date.now() - 1000));
    const res = await post(user, chatId, key(), '안녕');
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe('entitlement_required');
  });

  it('없는 캐릭터는 404', async () => {
    const user = await newUser();
    await expect(createChat({ baseUrl, token: user.token, characterId: 'nobody' })).rejects.toMatchObject({ status: 404 });
  });
});
