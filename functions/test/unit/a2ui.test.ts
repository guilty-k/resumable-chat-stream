import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import { describe, expect, it } from 'vitest';
import { EPISODES, SERIES, SERIES_ID } from '../../src/catalog/seed';
import { executeTool, type CatalogRepo } from '../../src/tools';
import { buildNextEpisodeCard } from '../../src/ui/next-episode-card';

const fixture = (name: string) => JSON.parse(readFileSync(resolve(__dirname, '../fixtures/a2ui-v1_0', name), 'utf8'));

/**
 * A2UI 명세의 스키마를 그대로 쓴다(test/fixtures/a2ui-v1_0/NOTICE.md).
 * 메시지 스키마는 구성 요소 정의를 같은 폴더의 catalog.json에서 찾으므로, 기본 카탈로그를 그 주소로 등록한다.
 */
function a2uiValidator() {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  ajv.addSchema(fixture('common_types.json'));
  ajv.addSchema({ ...fixture('basic_catalog.json'), $id: 'https://a2ui.org/specification/v1_0/catalog.json' });
  return ajv.compile(fixture('agent_to_renderer.json'));
}

const card = { seriesId: SERIES_ID, seriesTitle: SERIES.title, episode: 4, totalEpisodes: 12, turnId: 'turn-0001', attempt: 1 };

describe('다음 회차 카드(A2UI v1.0)', () => {
  const validate = a2uiValidator();

  it('만든 메시지가 A2UI 메시지 스키마와 기본 카탈로그를 통과한다', () => {
    const messages = buildNextEpisodeCard(card);
    expect(messages).toHaveLength(1);
    for (const m of messages) expect(validate(m), JSON.stringify(validate.errors)).toBe(true);
  });

  it('검사기가 실제로 틀린 메시지를 걸러 낸다', () => {
    const [good] = buildNextEpisodeCard(card);
    const surface = good.createSurface as { components: Record<string, unknown>[] };
    const tamper = (change: (c: Record<string, unknown>[]) => void) => {
      const copy = structuredClone(good) as typeof good;
      change((copy.createSurface as typeof surface).components);
      return validate(copy);
    };
    expect(tamper((c) => (c[0].component = 'Carousel'))).toBe(false); // 카탈로그에 없는 구성 요소
    expect(tamper((c) => delete c[4].action)).toBe(false); // 버튼에 동작이 없음
    expect(tamper((c) => (c[2].color = 'red'))).toBe(false); // 정의되지 않은 속성
    expect(validate({ ...good, version: '0.9' })).toBe(false);
    expect(validate({ version: '1.0', createSurface: { catalogId: 'x' } })).toBe(false); // surfaceId 없음
  });

  it('루트가 있고, 가리키는 자식이 모두 정의돼 있다', () => {
    const [m] = buildNextEpisodeCard(card);
    const components = (m.createSurface as { components: { id: string; child?: string; children?: string[] }[] }).components;
    const ids = new Set(components.map((c) => c.id));
    expect(ids.has('root')).toBe(true);
    expect(ids.size).toBe(components.length);
    for (const c of components) for (const ref of [c.child, ...(c.children ?? [])]) if (ref) expect(ids.has(ref), `${c.id} → ${ref}`).toBe(true);
  });

  it('surfaceId는 턴과 시도마다 다르다', () => {
    const id = (attempt: number, turnId = 'turn-0001') => (buildNextEpisodeCard({ ...card, attempt, turnId })[0].createSurface as { surfaceId: string }).surfaceId;
    expect(new Set([id(1), id(2), id(1, 'turn-0002')]).size).toBe(3);
  });
});

describe('다음 회차 도구', () => {
  const repo = (last: number): CatalogRepo => ({
    getSeries: async () => SERIES,
    getEpisode: async () => {
      throw new Error('회차 내용을 읽으면 안 된다');
    },
    getLastWatchedEpisode: async () => last,
  });

  it('다음 회차의 번호만 알려 주고 카드를 붙인다. 회차 내용은 읽지 않는다', async () => {
    const out = await executeTool({ uid: 'u', seriesId: SERIES_ID, repo: repo(3) }, { name: 'suggest_next_episode', args: {} });
    expect(out.ok).toBe(true);
    expect(out.response).toEqual({ finished: false, nextEpisode: 4, totalEpisodes: 12, cardShown: true });
    expect(out.card).toEqual({ seriesId: SERIES_ID, seriesTitle: SERIES.title, episode: 4, totalEpisodes: 12 });
    const everything = JSON.stringify([out, buildNextEpisodeCard({ ...out.card!, turnId: 't', attempt: 1 })]);
    expect(everything).not.toContain(EPISODES[3].title);
    expect(everything).not.toContain(EPISODES[3].summary);
  });

  it('끝까지 봤으면 카드를 붙이지 않는다', async () => {
    const out = await executeTool({ uid: 'u', seriesId: SERIES_ID, repo: repo(12) }, { name: 'suggest_next_episode', args: {} });
    expect(out).toEqual({ ok: true, response: { finished: true, totalEpisodes: 12 } });
  });
});
