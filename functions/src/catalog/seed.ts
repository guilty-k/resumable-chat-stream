import type { Firestore } from 'firebase-admin/firestore';
import type { CharacterDoc, EpisodeDoc, SeriesDoc } from '../types';

/** 데모와 테스트에 쓰는 가상의 작품. 실제 작품·인물과 관계없이 이 프로젝트를 위해 지어냈다. */

export const SERIES_ID = 'rooftop-weather';

export const SERIES: SeriesDoc = {
  title: '옥탑방 기상청',
  genre: '로맨스',
  logline: '기상캐스터 시험에 번번이 떨어지는 서율이, 옥상에 관측 장비를 차려 놓고 사는 이웃 도현과 날씨 내기를 하면서 가까워지는 이야기야.',
  totalEpisodes: 12,
  characters: ['seoyul', 'dohyun'],
};

export const CHARACTERS: Record<string, CharacterDoc> = {
  seoyul: {
    seriesId: SERIES_ID,
    name: '한서율',
    persona: '스물일곱. 기상캐스터 지망생. 낮에는 학원에서 발성 연습을 하고 밤에는 옥탑방에서 원고를 외운다. 밝고 장난기가 많지만 떨어진 얘기가 나오면 말이 빨라진다.',
    speechStyle: '반말. 짧고 리듬 있게 말하고, 날씨에 빗댄 표현을 자주 쓴다.',
    premiumOnly: false,
  },
  dohyun: {
    seriesId: SERIES_ID,
    name: '차도현',
    persona: '서른. 옥상에 풍속계와 우량계를 설치해 두고 매일 관측 일지를 쓰는 프리랜서 개발자. 말수가 적고 숫자로 말하는 버릇이 있다.',
    speechStyle: '반말. 건조하고 짧다. 가끔 수치를 덧붙인다.',
    premiumOnly: true,
  },
};

export const EPISODES: EpisodeDoc[] = [
  { episode: 1, title: '강수 확률 0퍼센트', summary: '면접에서 또 떨어진 날, 맑다던 하늘에서 소나기가 쏟아졌고 나는 옥상에서 이상한 장비를 지키던 도현을 처음 만났어.' },
  { episode: 2, title: '내기', summary: '내일 비가 오는지를 두고 도현이랑 처음 내기를 했어. 내가 졌고, 벌칙으로 일주일 동안 관측 일지를 대신 썼어.' },
  { episode: 3, title: '풍속 3미터', summary: '바람 부는 날 옥상에서 원고 연습을 하다가 종이가 다 날아갔는데, 도현이 말없이 전부 주워다 줬어.' },
  { episode: 4, title: '안개 주의보', summary: '도현이 예전에 기상청 시험을 준비했다가 그만뒀다는 걸 알게 됐어. 이유는 끝내 말해 주지 않았어.' },
  { episode: 5, title: '첫 방송', summary: '지역 케이블에서 대타로 날씨를 전하게 됐어. 떨려서 기온을 틀리게 읽었는데 도현만 그걸 알아챘어.' },
  { episode: 6, title: '열대야', summary: '정전된 밤, 옥상에 나란히 누워 별을 보다가 도현이 처음으로 자기 얘기를 길게 했어.' },
  { episode: 7, title: '장마 전선', summary: '서울 방송국 최종 면접 날짜가 도현의 중요한 발표 날과 겹쳤고, 우리는 처음으로 크게 싸웠어.' },
  { episode: 8, title: '소강상태', summary: '며칠 동안 말을 안 했어. 옥상 일지에는 도현 글씨로 "관측자 부재"라고만 적혀 있었어.' },
  { episode: 9, title: '태풍의 눈', summary: '태풍이 오던 밤, 장비를 지키러 옥상에 올라간 도현을 따라 올라갔다가 내가 먼저 좋아한다고 말해 버렸어.' },
  { episode: 10, title: '갬', summary: '최종 면접에서 원고 대신 옥상에서 직접 본 하늘 얘기를 했어. 합격 전화는 도현이랑 같이 받았어.' },
  { episode: 11, title: '기압골', summary: '도현에게 해외 연구소 제안이 왔어. 축하한다고 말했지만 일지에는 한 줄도 쓸 수가 없었어.' },
  { episode: 12, title: '내일의 날씨', summary: '첫 생방송 마지막 멘트로 도현에게만 통하는 예보를 했고, 도현은 떠나는 대신 옥상에 장비를 하나 더 달았어.' },
];

export async function seedCatalog(db: Firestore): Promise<void> {
  const batch = db.batch();
  batch.set(db.doc(`series/${SERIES_ID}`), SERIES);
  for (const [id, character] of Object.entries(CHARACTERS)) batch.set(db.doc(`characters/${id}`), character);
  for (const ep of EPISODES) batch.set(db.doc(`series/${SERIES_ID}/episodes/${ep.episode}`), ep);
  await batch.commit();
}
