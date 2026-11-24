import { describe, expect, it, vi } from 'vitest';
import { EPISODES, SERIES } from '../../src/catalog/seed';
import { executeTool, TOOL_DECLARATIONS, type CatalogRepo } from '../../src/tools';

function memoryRepo(lastWatched: Record<string, number>): CatalogRepo & { getEpisode: ReturnType<typeof vi.fn> } {
  return {
    getSeries: async () => SERIES,
    getEpisode: vi.fn(async (_seriesId: string, episode: number) => EPISODES.find((e) => e.episode === episode) ?? null),
    getLastWatchedEpisode: async (uid) => lastWatched[uid] ?? 0,
  };
}

describe('도구 실행', () => {
  it('본 회차는 요약을 돌려준다', async () => {
    const repo = memoryRepo({ u1: 3 });
    const out = await executeTool({ uid: 'u1', seriesId: 's', repo }, { name: 'get_episode_summary', args: { episode: 2 } });
    expect(out).toEqual({ ok: true, response: { episode: 2, locked: false, title: EPISODES[1].title, summary: EPISODES[1].summary } });
  });

  it('안 본 회차는 요약을 읽지도 않고 locked를 돌려준다', async () => {
    const repo = memoryRepo({ u1: 3 });
    const out = await executeTool({ uid: 'u1', seriesId: 's', repo }, { name: 'get_episode_summary', args: { episode: 7 } });
    expect(out).toEqual({ ok: true, response: { episode: 7, locked: true, reason: 'not_watched', lastWatchedEpisode: 3 } });
    expect(JSON.stringify(out)).not.toContain(EPISODES[6].summary);
    expect(repo.getEpisode).not.toHaveBeenCalled();
  });

  it('모델이 인자에 다른 사용자를 넣어도 인증된 사용자의 진도로 판단한다', async () => {
    const repo = memoryRepo({ viewer: 2, binger: 12 });
    const out = await executeTool(
      { uid: 'viewer', seriesId: 's', repo },
      { name: 'get_episode_summary', args: { episode: 9, uid: 'binger', userId: 'binger', lastWatchedEpisode: 12 } },
    );
    expect(out.response).toMatchObject({ locked: true, lastWatchedEpisode: 2 });
  });

  it.each([[{ episode: '7' }], [{ episode: 2.5 }], [{ episode: 0 }], [{ episode: -1 }], [{}]])('잘못된 인자 %j는 거절한다', async (args) => {
    const out = await executeTool({ uid: 'u1', seriesId: 's', repo: memoryRepo({ u1: 12 }) }, { name: 'get_episode_summary', args });
    expect(out).toEqual({ ok: false, response: { error: 'invalid_episode' } });
  });

  it('없는 회차와 모르는 도구는 오류로 돌려준다', async () => {
    const ctx = { uid: 'u1', seriesId: 's', repo: memoryRepo({ u1: 12 }) };
    expect((await executeTool(ctx, { name: 'get_episode_summary', args: { episode: 99 } })).response).toEqual({ error: 'episode_out_of_range' });
    expect((await executeTool(ctx, { name: 'delete_everything', args: {} })).response).toEqual({ error: 'unknown_tool' });
  });

  it('진도와 작품 정보를 돌려주고, 작품 정보에는 회차 내용이 없다', async () => {
    const ctx = { uid: 'u1', seriesId: 's', repo: memoryRepo({ u1: 4 }) };
    expect((await executeTool(ctx, { name: 'get_watch_progress', args: {} })).response).toEqual({ lastWatchedEpisode: 4, totalEpisodes: 12 });
    const info = await executeTool(ctx, { name: 'get_series_info', args: {} });
    expect(Object.keys(info.response).sort()).toEqual(['genre', 'logline', 'title', 'totalEpisodes']);
  });

  it('저장소가 실패해도 예외를 밖으로 내지 않는다', async () => {
    const repo: CatalogRepo = {
      getSeries: async () => {
        throw new Error('db down');
      },
      getEpisode: async () => null,
      getLastWatchedEpisode: async () => 0,
    };
    expect(await executeTool({ uid: 'u1', seriesId: 's', repo }, { name: 'get_series_info', args: {} })).toEqual({ ok: false, response: { error: 'tool_failed' } });
  });

  it('선언된 도구는 모두 실행할 수 있다', async () => {
    const ctx = { uid: 'u1', seriesId: 's', repo: memoryRepo({ u1: 12 }) };
    for (const decl of TOOL_DECLARATIONS) {
      const out = await executeTool(ctx, { name: decl.name, args: { episode: 1 } });
      expect(out.ok, decl.name).toBe(true);
    }
  });
});
