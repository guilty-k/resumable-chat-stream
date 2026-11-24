import { describe, expect, it } from 'vitest';
import { applyEvent, newTurnState, readNdjson } from '../../../client/stream-client.mjs';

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
    applyEvent(s, ev(1, 1, 'ui', { anything: true }));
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
