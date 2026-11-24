import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv from 'ajv';
import { expect } from 'vitest';
import { createChat, defaultBaseUrl, emulatorSignUp, readNdjson, sendTurn, type StreamEvent, type TurnResult } from '../../../client/stream-client.mjs';
import * as dev from '../../src/devtools';
import type { ChatDoc, FinishedOutboxDoc, SummaryDoc, TurnDoc, UsageDailyDoc } from '../../src/types';

export { dev };
export const baseUrl = defaultBaseUrl();
export const key = () => randomUUID();

export interface User {
  uid: string;
  token: string;
}

export async function newUser(o: { watched?: number; plan?: 'free' | 'premium' } = {}): Promise<User> {
  const user = await emulatorSignUp();
  if (o.watched !== undefined) await dev.setWatchProgress(user.uid, dev.SERIES_ID, o.watched);
  if (o.plan === 'premium') await dev.setEntitlement(user.uid, 'premium');
  return user;
}

export async function newChat(user: User, characterId = 'seoyul'): Promise<string> {
  return (await createChat({ baseUrl, token: user.token, characterId })).chatId;
}

const auth = (user: User) => ({ Authorization: `Bearer ${user.token}` });

export function post(user: User, chatId: string, turnId: string | null, text: unknown, init: RequestInit = {}): Promise<Response> {
  return fetch(`${baseUrl}/v1/chats/${chatId}/turns`, {
    method: 'POST',
    headers: { ...auth(user), 'Content-Type': 'application/json', ...(turnId ? { 'Idempotency-Key': turnId } : {}) },
    body: JSON.stringify({ text }),
    ...init,
  });
}

export function resume(user: User, chatId: string, turnId: string, after = 0): Promise<Response> {
  return fetch(`${baseUrl}/v1/chats/${chatId}/turns/${turnId}/events?after=${after}`, { headers: auth(user) });
}

/** 응답을 끝까지 읽어 이벤트 목록으로 만든다(heartbeat 제외). 서버가 연결을 끊어도 받은 데까지 돌려준다. */
export async function collect(res: Response): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  try {
    for await (const ev of readNdjson(res)) if (ev.type !== 'heartbeat') events.push(ev);
  } catch {
    // 끊긴 연결
  }
  return events;
}

export function send(user: User, chatId: string, text: string, o: Partial<Parameters<typeof sendTurn>[0]> = {}): Promise<TurnResult> {
  return sendTurn({ baseUrl, token: user.token, chatId, turnId: key(), text, baseDelayMs: 100, ...o });
}

export async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor: 시간 안에 조건이 맞지 않았다');
    await new Promise((r) => setTimeout(r, 100));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function turnDoc(chatId: string, turnId: string): Promise<TurnDoc | undefined> {
  return (await dev.db().doc(`chats/${chatId}/turns/${turnId}`).get()).data() as TurnDoc | undefined;
}

export async function chatDoc(chatId: string): Promise<ChatDoc> {
  return (await dev.db().doc(`chats/${chatId}`).get()).data() as ChatDoc;
}

export async function outboxDoc(chatId: string, turnId: string): Promise<FinishedOutboxDoc | undefined> {
  return (await dev.db().doc(`chats/${chatId}/turns/${turnId}/outbox/finished`).get()).data() as FinishedOutboxDoc | undefined;
}

/** 이 턴에 만들어진 완료 기록의 수. 뒷일 트리거는 이 문서의 생성에만 반응하므로 곧 트리거가 깨어난 횟수다. */
export async function outboxCount(chatId: string, turnId: string): Promise<number> {
  return (await dev.db().collection(`chats/${chatId}/turns/${turnId}/outbox`).get()).size;
}

export async function summaryDoc(chatId: string): Promise<SummaryDoc | undefined> {
  return (await dev.db().doc(`chats/${chatId}/memory/summary`).get()).data() as SummaryDoc | undefined;
}

export async function usageOf(uid: string): Promise<UsageDailyDoc | undefined> {
  const snap = await dev.db().collection('usageDaily').where('uid', '==', uid).get();
  return snap.docs[0]?.data() as UsageDailyDoc | undefined;
}

export async function summaryCalls(chatId: string): Promise<number> {
  const snap = await dev.db().collection('_fakeLlmCalls').where('chatId', '==', chatId).where('purpose', '==', 'summary').get();
  return snap.size;
}

const schema = JSON.parse(readFileSync(resolve(__dirname, '../../../docs/schema/stream-event.schema.json'), 'utf8'));
const validate = new Ajv({ allErrors: true }).compile(schema);

/** 모든 이벤트가 스키마에 맞고, 순번이 from부터 빠짐없이 이어지는지 본다. */
export function expectWellFormed(events: StreamEvent[], from = 1): void {
  events.forEach((ev, i) => {
    expect(validate(ev), `${JSON.stringify(ev)}\n${JSON.stringify(validate.errors)}`).toBe(true);
    expect(ev.seq).toBe(from + i);
  });
}

export const textOf = (events: StreamEvent[]) => events.flatMap((e) => (e.type === 'text.delta' ? [e.data.text as string] : [])).join('');
export const typesOf = (events: StreamEvent[]) => events.map((e) => e.type);

/** 오류 응답 본문의 code. */
export async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}
