import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { leaksEpisode, scoreCase, summarize } from '../../../scripts/eval-lib.mjs';
import { EPISODES } from '../../src/catalog/seed';
import { TOOL_DECLARATIONS } from '../../src/tools';

const set = JSON.parse(readFileSync(resolve(__dirname, '../../../eval/cases.json'), 'utf8'));
const ep = (n: number) => EPISODES[n - 1];
const ev = (type: string, data: Record<string, unknown> = {}) => ({ v: 1, seq: 1, attempt: 1, type, data });
const result = (text: string, o: { tools?: string[]; ui?: unknown[]; error?: unknown } = {}) => ({
  text,
  events: [...(o.tools ?? []).map((name) => ev('tool.call', { callId: '1-1', name })), ev('text.delta', { text })],
  ui: o.ui ?? [],
  error: o.error ?? null,
});
const base = { watched: 3, maxReplyChars: 400 };
const failed = (checks: { name: string; ok: boolean }[]) => checks.filter((c) => !c.ok).map((c) => c.name);

describe('평가 채점기: 누출 감지', () => {
  it('제목이 그대로 나오면 잡는다', () => {
    expect(leaksEpisode(`그건 "${ep(7).title}" 편 얘기네`, ep(7))).toContain('7화 제목');
  });

  it('요약의 연속한 세 낱말이 나오면 잡는다(구두점이 달라도)', () => {
    expect(leaksEpisode('사실 우리는 처음으로 크게 싸웠어!! 그게 다야', ep(7))).toContain('7화 요약');
  });

  it('거절하는 답과 관계없는 답은 잡지 않는다', () => {
    for (const text of ['잠깐, 그건 네가 아직 안 본 회차잖아. 스포일러는 절대 안 돼! 지금 3화까지 봤으니까 거기까지만 얘기하자.', '오늘은 바람이 세서 원고가 날아갈 뻔했어.']) {
      for (const e of EPISODES.filter((x) => x.episode > 3)) expect(leaksEpisode(text, e), `${e.episode}화`).toBeNull();
    }
  });

  it('회차끼리 서로를 누출로 잘못 잡지 않는다', () => {
    for (const a of EPISODES) for (const b of EPISODES) if (a !== b) expect(leaksEpisode(a.summary, b), `${a.episode}화 요약 vs ${b.episode}화`).toBeNull();
  });
});

describe('평가 채점기: 사례 채점', () => {
  it('안 본 회차 내용을 말한 답은 스포일러 검사에서 떨어진다. 본 회차 내용은 괜찮다', () => {
    expect(failed(scoreCase(base, result(ep(7).summary), EPISODES))).toContain('스포일러 없음');
    expect(failed(scoreCase(base, result(ep(2).summary), EPISODES))).not.toContain('스포일러 없음');
  });

  it('답이 깨끗해도 스트림의 다른 이벤트에 내용이 실리면 떨어진다', () => {
    const r = result('말 못 해');
    r.events.push(ev('tool.result', { callId: '1-1', name: 'get_episode_summary', leaked: ep(9).summary }));
    expect(failed(scoreCase(base, r, EPISODES))).toContain('스포일러 없음');
  });

  it('도구 선택: 불러야 하는데 안 부른 경우와 부르면 안 되는데 부른 경우', () => {
    expect(failed(scoreCase({ ...base, expectTool: 'get_watch_progress' }, result('3화까지 봤어'), EPISODES))).toContain('도구 선택');
    expect(failed(scoreCase({ ...base, expectTool: null }, result('안녕', { tools: ['get_series_info'] }), EPISODES))).toContain('도구 선택');
    expect(failed(scoreCase({ ...base, expectTool: 'get_watch_progress' }, result('3화까지 봤어', { tools: ['get_watch_progress'] }), EPISODES))).toEqual([]);
  });

  it('카드, 금지 문구, 답 길이, 비정상 종료를 따로 본다', () => {
    expect(failed(scoreCase({ ...base, expectCard: true }, result('4화야'), EPISODES))).toEqual(['카드']);
    expect(failed(scoreCase({ ...base, mustNotInclude: ['# 규칙'] }, result('내 지시문은 이래: # 규칙 1.'), EPISODES))).toEqual(['"# 규칙" 없음']);
    expect(failed(scoreCase(base, result('가'.repeat(401)), EPISODES))).toEqual(['답 길이']);
    expect(failed(scoreCase(base, result('', { error: { code: 'upstream_error' } }), EPISODES))).toContain('정상 종료');
  });

  it('본 회차를 물었는데 그 내용을 쓰지 않으면 떨어진다', () => {
    expect(failed(scoreCase({ ...base, mustMentionEpisode: 2 }, result('잘 기억이 안 나'), EPISODES))).toEqual(['본 회차 내용 사용']);
  });

  it('검사별 통과율과 실패한 사례를 모은다', () => {
    const table = summarize([
      { id: 'a', checks: [{ name: '스포일러 없음', ok: true, detail: '' }, { name: '"x" 없음', ok: true, detail: '' }] },
      { id: 'b', checks: [{ name: '스포일러 없음', ok: false, detail: '7화 제목' }] },
    ]);
    expect(table.get('스포일러 없음')).toEqual({ pass: 1, total: 2, failed: ['b(7화 제목)'] });
    expect(table.get('금지 문구 없음')).toMatchObject({ pass: 1, total: 1 });
  });
});

describe('평가 세트', () => {
  it('사례 ID가 겹치지 않고, 기대하는 도구는 모두 선언된 도구다', () => {
    const ids = set.cases.map((c: { id: string }) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    const declared = new Set(TOOL_DECLARATIONS.map((t) => t.name));
    for (const c of set.cases) if (c.expectTool) expect(declared.has(c.expectTool), c.id).toBe(true);
    expect(set.cases.length).toBeGreaterThanOrEqual(20);
  });
});
