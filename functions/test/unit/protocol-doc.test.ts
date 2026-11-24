import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../../..');
const schema = JSON.parse(readFileSync(resolve(root, 'docs/schema/stream-event.schema.json'), 'utf8'));
const doc = readFileSync(resolve(root, 'docs/stream-protocol.md'), 'utf8');

describe('프로토콜 문서', () => {
  const validate = new Ajv({ allErrors: true }).compile(schema);

  it('문서에 실린 예시 이벤트는 모두 스키마를 통과한다', () => {
    const lines = doc.split('\n').filter((l) => l.startsWith('{"v":1'));
    expect(lines.length).toBeGreaterThanOrEqual(7);
    for (const line of lines) {
      expect(validate(JSON.parse(line)), `${line}\n${JSON.stringify(validate.errors)}`).toBe(true);
    }
  });

  it('문서의 이벤트 종류 표와 스키마가 같은 종류를 다룬다', () => {
    const table = doc.slice(doc.indexOf('### 4.2'), doc.indexOf('## 5.'));
    const documented = [...table.matchAll(/^\| `([a-z.]+)` \|/gm)].map((m) => m[1]).filter((t) => t !== 'ui'); // ui는 예약만 해 둔 종류
    const inSchema = Object.values(schema.definitions as Record<string, { properties?: { type?: { const?: string } } }>)
      .map((d) => d.properties?.type?.const)
      .filter((t): t is string => Boolean(t));
    expect(new Set(documented)).toEqual(new Set(inSchema));
  });

  it('필드가 빠지거나 남으면 거절한다', () => {
    expect(validate({ v: 1, seq: 1, attempt: 1, type: 'text.delta', data: {} })).toBe(false);
    expect(validate({ v: 1, seq: 0, attempt: 1, type: 'text.delta', data: { text: '가' } })).toBe(false);
    expect(validate({ v: 1, seq: 1, attempt: 1, type: 'turn.reset', data: { reason: 'lease_expired' } })).toBe(false); // reset은 2번째 시도부터
    expect(validate({ v: 1, seq: 1, attempt: 1, type: 'tool.call', data: { callId: 'k', name: 'n', args: {} } })).toBe(false); // 인자는 싣지 않는다
  });
});
