/**
 * "다음 회차 카드"를 A2UI v1.0 메시지로 만든다.
 *
 * 카드의 모양은 서버가 정한다. 모델은 카드를 띄울지 말지만 도구 호출로 정하고, A2UI JSON을 직접 쓰지 않는다.
 * 그래서 내려가는 메시지는 항상 명세에 맞고, 모델 출력이 화면 구성에 끼어들 여지가 없다.
 * 명세: https://a2ui.org/specification/v1.0-a2ui/ (메시지가 스키마를 통과하는지는 테스트가 확인한다)
 */

export const A2UI_VERSION = '1.0';
export const BASIC_CATALOG_ID = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';

export interface NextEpisodeCard {
  seriesId: string;
  seriesTitle: string;
  episode: number;
  totalEpisodes: number;
}

export type A2uiMessage = { version: typeof A2UI_VERSION; createSurface: Record<string, unknown> };

export function buildNextEpisodeCard(p: NextEpisodeCard & { turnId: string; attempt: number }): A2uiMessage[] {
  return [
    {
      version: A2UI_VERSION,
      createSurface: {
        // surfaceId는 렌더러에서 유일해야 한다. 턴을 다시 생성하면 카드도 다시 나가므로 시도 번호까지 넣는다.
        surfaceId: `next-episode-${p.turnId}-${p.attempt}`,
        catalogId: BASIC_CATALOG_ID,
        components: [
          { id: 'root', component: 'Card', child: 'body' },
          { id: 'body', component: 'Column', children: ['series', 'episode', 'watch'] },
          { id: 'series', component: 'Text', text: { '@path': '/seriesTitle' }, variant: 'caption' },
          { id: 'episode', component: 'Text', text: { '@path': '/label' } },
          {
            id: 'watch',
            component: 'Button',
            child: 'watchLabel',
            variant: 'primary',
            // 누르면 앱이 받을 이벤트. 값은 고정이므로 경로 대신 글자 그대로 넣는다.
            action: { event: { name: 'watch_episode', context: { seriesId: p.seriesId, episode: p.episode } } },
          },
          { id: 'watchLabel', component: 'Text', text: '이어 보기' },
        ],
        dataModel: {
          seriesTitle: p.seriesTitle,
          label: `${p.episode}화 · 전체 ${p.totalEpisodes}화`,
        },
      },
    },
  ];
}
