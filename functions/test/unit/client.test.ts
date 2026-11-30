import { describe, expect, it } from 'vitest';
import { applyEvent, newTurnState, readNdjson, sendTurn } from '../../../client/stream-client.mjs';

const body = (parts: string[]) => ({
  body: (async function* () {
    for (const p of parts) yield new TextEncoder().encode(p);
  })(),
});

describe('클라이언트: NDJSON 읽기', () => {
  it('청크 경계와 줄 경계가 달라도 줄 단위로 읽는다', async () => {
    const out = [];
    for await (const ev of readNdjson(body(['{"a":1}\n{"b"', ':2}\n', '\n{"c":3}\n']))) out.push(ev);
    expect(out).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
  });

  it('한글이 청크 사이에서 잘려도 깨지지 않는다', async () => {
    const bytes = new TextEncoder().encode('{"t":"옥탑방"}\n');
    const parts = [bytes.slice(0, 8), bytes.slice(8)];
    const out = [];
    for await (const ev of readNdjson({ body: (async function* () { yield* parts; })() })) out.push(ev);
    expect(out).toEqual([{ t: '옥탑방' }]);
  });

  it('줄바꿈 없이 끝난 꼬리는 버린다', async () => {
    const out = [];
    for await (const ev of readNdjson(body(['{"a":1}\n{"b":'])) ) out.push(ev);
    expect(out).toEqual([{ a: 1 }]);
  });
});

describe('클라이언트: 이벤트 적용 규칙', () => {
  const ev = (seq: number, attempt: number, type: string, data: Record<string, unknown> = {}) => ({ v: 1, seq, attempt, type, data });

  it('이미 처리한 순번은 버린다', () => {
    const s = newTurnState();
    expect(applyEvent(s, ev(1, 1, 'text.delta', { text: '가' }))).toBe(true);
    expect(applyEvent(s, ev(1, 1, 'text.delta', { text: '가' }))).toBe(false);
    expect(applyEvent(s, ev(2, 1, 'text.delta', { text: '나' }))).toBe(true);
    expect(s.text).toBe('가나');
  });

  it('turn.reset을 받으면 지금까지의 글을 지운다', () => {
    const s = newTurnState();
    applyEvent(s, ev(1, 1, 'text.delta', { text: '버려질 글' }));
    applyEvent(s, ev(2, 2, 'turn.reset', { reason: 'lease_expired' }));
    applyEvent(s, ev(3, 2, 'text.delta', { text: '새 글' }));
    expect(s).toMatchObject({ text: '새 글', attempt: 2, resets: 1 });
  });

  it('ui 이벤트의 A2UI 메시지를 모으고, turn.reset에서 함께 버린다', () => {
    const s = newTurnState();
    applyEvent(s, ev(1, 1, 'ui', { a2ui: [{ version: '1.0', createSurface: { surfaceId: 'a-1' } }] }));
    expect(s.ui).toHaveLength(1);
    applyEvent(s, ev(2, 2, 'turn.reset', { reason: 'lease_expired' }));
    expect(s.ui).toEqual([]);
    applyEvent(s, ev(3, 2, 'ui', { a2ui: [{ version: '1.0', createSurface: { surfaceId: 'a-2' } }] }));
    expect(s.ui).toEqual([{ version: '1.0', createSurface: { surfaceId: 'a-2' } }]);
  });

  it('더 낮은 시도 번호의 이벤트는 순번만 올리고 내용은 버린다', () => {
    const s = newTurnState();
    applyEvent(s, ev(1, 2, 'turn.reset', { reason: 'lease_expired' }));
    expect(applyEvent(s, ev(2, 1, 'text.delta', { text: '예전 실행의 조각' }))).toBe(false);
    expect(applyEvent(s, ev(3, 1, 'turn.end', { finishReason: 'stop', usage: {} }))).toBe(false);
    expect(s).toMatchObject({ text: '', lastSeq: 3, done: false });
  });

  it('heartbeat와 모르는 종류는 상태를 바꾸지 않는다', () => {
    const s = newTurnState();
    expect(applyEvent(s, { v: 1, type: 'heartbeat' })).toBe(false);
    applyEvent(s, ev(1, 1, 'future.kind', { anything: true }));
    expect(s).toMatchObject({ text: '', done: false, lastSeq: 1 });
  });

  it('turn.end와 error에서 끝난다', () => {
    const a = newTurnState();
    applyEvent(a, ev(1, 1, 'turn.end', { finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 2 } }));
    expect(a).toMatchObject({ done: true, finishReason: 'stop', error: null });
    const b = newTurnState();
    applyEvent(b, ev(1, 1, 'error', { code: 'upstream_error', message: 'm', retryable: true }));
    expect(b).toMatchObject({ done: true, error: { code: 'upstream_error' } });
  });
});

describe('클라이언트: 다시 붙기', () => {
  const line = (o: unknown) => new TextEncoder().encode(JSON.stringify(o) + '\n');
  const ok = (gen: AsyncGenerator<Uint8Array>) => ({ status: 200, headers: new Headers(), body: gen });
  const base = { baseUrl: 'http://test', token: 't', chatId: 'c', turnId: 'turn-0001', text: '안녕', baseDelayMs: 1 };

  it('연결은 열려 있는데 아무것도 오지 않으면 스스로 끊고 마지막 순번 뒤부터 다시 받는다', async () => {
    const calls: { url: string; method: string }[] = [];
    const fakeFetch = async (url: string, init: { method?: string; signal: AbortSignal }) => {
      calls.push({ url, method: init.method ?? 'GET' });
      if (calls.length === 1) {
        return ok(
          (async function* () {
            yield line({ v: 1, seq: 1, attempt: 1, type: 'turn.start', data: { chatId: 'c', turnId: 'turn-0001' } });
            yield line({ v: 1, seq: 2, attempt: 1, type: 'text.delta', data: { text: '안' } });
            // 여기서 서버가 사라졌다. 연결은 닫히지 않는다.
            await new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
          })(),
        );
      }
      return ok(
        (async function* () {
          yield line({ v: 1, seq: 3, attempt: 1, type: 'text.delta', data: { text: '녕' } });
          yield line({ v: 1, seq: 4, attempt: 1, type: 'turn.end', data: { finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } } });
        })(),
      );
    };
    const result = await sendTurn({ ...base, idleTimeoutMs: 50, fetch: fakeFetch });
    expect(result).toMatchObject({ text: '안녕', done: true, connections: 2, idleTimeouts: 1 });
    expect(calls[0].method).toBe('POST');
    expect(calls[1]).toEqual({ url: 'http://test/v1/chats/c/turns/turn-0001/events?after=2', method: 'GET' });
  });

  it('heartbeat가 오는 동안에는 끊지 않는다', async () => {
    const fakeFetch = async () =>
      ok(
        (async function* () {
          for (let i = 0; i < 6; i++) {
            await new Promise((r) => setTimeout(r, 20));
            yield line({ v: 1, type: 'heartbeat' });
          }
          yield line({ v: 1, seq: 1, attempt: 1, type: 'turn.end', data: { finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0 } } });
        })(),
      );
    const result = await sendTurn({ ...base, idleTimeoutMs: 60, fetch: fakeFetch });
    expect(result).toMatchObject({ done: true, connections: 1, idleTimeouts: 0 });
  });

  it('서버가 받기 전에 실패했으면 같은 키로 POST를 다시 보낸다', async () => {
    const methods: string[] = [];
    const fakeFetch = async (_url: string, init: { method?: string }) => {
      methods.push(init.method ?? 'GET');
      if (methods.length === 1) throw new TypeError('fetch failed');
      return ok(
        (async function* () {
          yield line({ v: 1, seq: 1, attempt: 1, type: 'turn.end', data: { finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0 } } });
        })(),
      );
    };
    await sendTurn({ ...base, fetch: fakeFetch });
    expect(methods).toEqual(['POST', 'POST']);
  });

  it('계속 실패하면 간격을 두고 정해진 횟수만 시도한 뒤 멈춘다', async () => {
    let calls = 0;
    const fakeFetch = async () => {
      calls++;
      throw new TypeError('fetch failed');
    };
    await expect(sendTurn({ ...base, maxReconnects: 3, fetch: fakeFetch })).rejects.toThrow('다시 연결하지 못했습니다');
    expect(calls).toBe(4); // 첫 시도 + 3번
  });

  it('4xx는 다시 시도하지 않는다', async () => {
    let calls = 0;
    const fakeFetch = async () => {
      calls++;
      return { status: 409, statusText: 'Conflict', headers: new Headers(), json: async () => ({ error: { code: 'idempotency_key_reused', message: 'm' } }) };
    };
    await expect(sendTurn({ ...base, fetch: fakeFetch })).rejects.toMatchObject({ status: 409, code: 'idempotency_key_reused' });
    expect(calls).toBe(1);
  });
});
