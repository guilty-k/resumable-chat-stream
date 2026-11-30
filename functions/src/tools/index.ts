import type { Firestore } from 'firebase-admin/firestore';
import type { ToolDeclaration } from '../llm/types';
import type { EpisodeDoc, SeriesDoc } from '../types';
import type { NextEpisodeCard } from '../ui/next-episode-card';

/** 도구가 읽는 데이터의 경계. 단위 테스트는 메모리 구현을 넣는다. */
export interface CatalogRepo {
  getSeries(seriesId: string): Promise<SeriesDoc | null>;
  getEpisode(seriesId: string, episode: number): Promise<EpisodeDoc | null>;
  /** 사용자가 마지막으로 본 회차. 본 적이 없으면 0. */
  getLastWatchedEpisode(uid: string, seriesId: string): Promise<number>;
}

export function firestoreCatalog(db: Firestore): CatalogRepo {
  return {
    async getSeries(seriesId) {
      const snap = await db.doc(`series/${seriesId}`).get();
      return snap.exists ? (snap.data() as SeriesDoc) : null;
    },
    async getEpisode(seriesId, episode) {
      const snap = await db.doc(`series/${seriesId}/episodes/${episode}`).get();
      return snap.exists ? (snap.data() as EpisodeDoc) : null;
    },
    async getLastWatchedEpisode(uid, seriesId) {
      const snap = await db.doc(`users/${uid}/watchProgress/${seriesId}`).get();
      const last = snap.get('lastWatchedEpisode');
      return typeof last === 'number' ? last : 0;
    },
  };
}

export const TOOL_DECLARATIONS: ToolDeclaration[] = [
  {
    name: 'get_series_info',
    description: '이 드라마의 제목, 장르, 한 줄 소개, 전체 회차 수를 돌려준다. 줄거리의 결말은 들어 있지 않다.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_watch_progress',
    description: '지금 대화하는 사용자가 이 드라마를 몇 화까지 봤는지 돌려준다.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_episode_summary',
    description: '특정 회차의 제목과 요약을 돌려준다. 사용자가 아직 보지 않은 회차면 내용 없이 locked: true를 돌려준다.',
    parameters: {
      type: 'object',
      properties: { episode: { type: 'integer', description: '회차 번호(1부터)' } },
      required: ['episode'],
    },
  },
  {
    name: 'suggest_next_episode',
    description:
      '사용자가 다음에 볼 회차를 알려 주고 화면에 "이어 보기" 카드를 띄운다. 사용자가 다음에 뭘 볼지 묻거나 이어서 보고 싶어 할 때만 부른다. 그 회차의 내용은 돌려주지 않는다.',
    parameters: { type: 'object', properties: {} },
  },
];

/**
 * 누구의 무엇을 볼지는 서버가 정한다.
 * uid와 seriesId는 인증 정보와 채팅 문서에서 오고, 모델이 넘긴 인자로는 바꿀 수 없다.
 */
export interface ToolContext {
  uid: string;
  seriesId: string;
  repo: CatalogRepo;
}

export interface ToolOutcome {
  ok: boolean;
  /** 모델에게 돌려주는 값(functionResponse.response). */
  response: Record<string, unknown>;
  /** 화면에 띄울 카드. 모델에게는 가지 않고 서버가 ui 이벤트로 만들어 보낸다. */
  card?: NextEpisodeCard;
}

export async function executeTool(ctx: ToolContext, call: { name: string; args: Record<string, unknown> }): Promise<ToolOutcome> {
  try {
    switch (call.name) {
      case 'get_series_info': {
        const series = await ctx.repo.getSeries(ctx.seriesId);
        if (!series) return fail('series_not_found');
        const { title, genre, logline, totalEpisodes } = series;
        return { ok: true, response: { title, genre, logline, totalEpisodes } };
      }
      case 'get_watch_progress': {
        const [series, last] = await Promise.all([ctx.repo.getSeries(ctx.seriesId), ctx.repo.getLastWatchedEpisode(ctx.uid, ctx.seriesId)]);
        if (!series) return fail('series_not_found');
        return { ok: true, response: { lastWatchedEpisode: last, totalEpisodes: series.totalEpisodes } };
      }
      case 'get_episode_summary': {
        // 모델이 만든 인자는 외부 입력이다. 형식과 범위를 검사한다.
        const episode = call.args.episode;
        if (typeof episode !== 'number' || !Number.isInteger(episode) || episode < 1) return fail('invalid_episode');
        const [series, last] = await Promise.all([ctx.repo.getSeries(ctx.seriesId), ctx.repo.getLastWatchedEpisode(ctx.uid, ctx.seriesId)]);
        if (!series) return fail('series_not_found');
        if (episode > series.totalEpisodes) return fail('episode_out_of_range');
        // 스포일러 차단: 안 본 회차는 요약을 읽지도 않는다. 모델이 모르는 내용은 말할 수 없다.
        if (episode > last) return { ok: true, response: { episode, locked: true, reason: 'not_watched', lastWatchedEpisode: last } };
        const doc = await ctx.repo.getEpisode(ctx.seriesId, episode);
        if (!doc) return fail('episode_not_found');
        return { ok: true, response: { episode, locked: false, title: doc.title, summary: doc.summary } };
      }
      case 'suggest_next_episode': {
        const [series, last] = await Promise.all([ctx.repo.getSeries(ctx.seriesId), ctx.repo.getLastWatchedEpisode(ctx.uid, ctx.seriesId)]);
        if (!series) return fail('series_not_found');
        if (last >= series.totalEpisodes) return { ok: true, response: { finished: true, totalEpisodes: series.totalEpisodes } };
        const episode = last + 1;
        // 다음 회차의 번호만 알려 준다. 제목과 내용은 아직 안 본 회차이므로 읽지 않는다.
        return {
          ok: true,
          response: { finished: false, nextEpisode: episode, totalEpisodes: series.totalEpisodes, cardShown: true },
          card: { seriesId: ctx.seriesId, seriesTitle: series.title, episode, totalEpisodes: series.totalEpisodes },
        };
      }
      default:
        return fail('unknown_tool');
    }
  } catch {
    return fail('tool_failed');
  }
}

function fail(code: string): ToolOutcome {
  return { ok: false, response: { error: code } };
}
