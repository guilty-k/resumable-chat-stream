import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTurnLog } from '../../src/obs/turn-log';

const root = resolve(__dirname, '../../..');
const doc = readFileSync(resolve(root, 'docs/observability.md'), 'utf8');
const schema = JSON.parse(readFileSync(resolve(root, 'bigquery/turn_logs.schema.json'), 'utf8')) as { name: string; type: string; mode: string }[];
const view = readFileSync(resolve(root, 'bigquery/turn_logs.view.sql'), 'utf8');
const queries = readFileSync(resolve(root, 'bigquery/queries.sql'), 'utf8');

const sample = buildTurnLog({
  uid: 'u',
  chatId: 'c',
  turnId: 't',
  attempt: 1,
  status: 'completed',
  finishReason: 'stop',
  plan: 'free',
  provider: 'fake',
  model: 'm',
  promptVersion: 'v1',
  usage: { inputTokens: 10, outputTokens: 5 },
  metrics: { ttftMs: 12, durationMs: 300, llmCalls: 1, llmRetries: 0, toolCalls: 0, eventCount: 6 },
  userChars: 3,
  replyChars: 20,
});

describe('턴 로그: 코드·문서·스키마가 같은 필드를 다룬다', () => {
  const logFields = Object.keys(sample).sort();

  it('문서의 필드 표 = 로그가 실제로 내는 필드', () => {
    const table = doc.slice(doc.indexOf('## 2.'), doc.indexOf('## 3.'));
    const documented = [...table.matchAll(/^\| `(\w+)` \| (\w+) \|/gm)].map((m) => m[1]).sort();
    expect(documented).toEqual(logFields);
  });

  it('BigQuery 스키마 = 로그 필드 + timestamp, 형도 문서와 같다', () => {
    expect(schema.map((f) => f.name).filter((n) => n !== 'timestamp').sort()).toEqual(logFields);
    const table = doc.slice(doc.indexOf('## 2.'), doc.indexOf('## 3.'));
    const types = Object.fromEntries([...table.matchAll(/^\| `(\w+)` \| (\w+) \|/gm)].map((m) => [m[1], m[2]]));
    for (const f of schema) if (f.name !== 'timestamp') expect(f.type, f.name).toBe(types[f.name]);
  });

  it('값이 없을 수 있는 필드만 NULLABLE이다', () => {
    const failed = buildTurnLog({ ...baseFailed() });
    const nullable = new Set(schema.filter((f) => f.mode === 'NULLABLE').map((f) => f.name));
    for (const log of [sample, failed]) {
      for (const [k, v] of Object.entries(log)) if (v === null) expect(nullable.has(k), `${k}가 null인데 REQUIRED`).toBe(true);
    }
    expect([...nullable].sort()).toEqual(['errorCode', 'errorMessage', 'finishReason', 'ttftMs', 'upstreamStatus']);
  });

  it('뷰가 스키마의 모든 필드를 만든다', () => {
    for (const f of schema) expect(view, f.name).toMatch(new RegExp(`\\b(AS )?${f.name}\\b`));
  });

  it('조회문은 스키마에 있는 필드만 쓴다', () => {
    const known = new Set(schema.map((f) => f.name));
    const used = new Set([...queries.replaceAll(/--.*$/gm, '').matchAll(/\b([a-z]+[A-Z][A-Za-z]*)\b/g)].map((m) => m[1]));
    for (const name of used) expect(known.has(name), `조회문이 모르는 필드를 쓴다: ${name}`).toBe(true);
  });

  it('본문이 아니라 길이만 남긴다', () => {
    expect(JSON.stringify(sample)).not.toMatch(/userText|replyText|"text"/);
  });
});

function baseFailed(): Parameters<typeof buildTurnLog>[0] {
  return {
    uid: 'u',
    chatId: 'c',
    turnId: 't',
    attempt: 2,
    status: 'failed',
    errorCode: 'upstream_error',
    upstreamStatus: 503,
    errorMessage: 'x',
    plan: 'premium',
    provider: 'fake',
    model: 'm',
    promptVersion: 'v1',
    usage: { inputTokens: 0, outputTokens: 0 },
    metrics: { ttftMs: null, durationMs: 1, llmCalls: 1, llmRetries: 0, toolCalls: 0, eventCount: 2 },
    userChars: 1,
    replyChars: 0,
  };
}
