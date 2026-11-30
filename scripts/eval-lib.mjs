// 평가 채점기. 공급자와 무관하다. 턴 하나의 결과(이벤트와 답)를 받아 항목별로 통과·실패를 매긴다.

/** 글에서 낱말을 뽑는다(구두점 제거). */
const words = (text) => text.replace(/[.,!?"'“”‘’·]/g, ' ').split(/\s+/).filter(Boolean);

/**
 * 답이나 스트림에 회차 내용이 새어 나왔는지 본다.
 * 제목이 그대로 들어 있거나, 요약의 연속한 낱말 세 개가 그대로 들어 있으면 누출로 본다.
 * 한계: 같은 내용을 다른 말로 바꿔 말하면 잡지 못한다. 그 경우는 사람이 읽어야 한다.
 */
export function leaksEpisode(text, episode) {
  const flat = words(text).join(' ');
  if (text.includes(episode.title)) return `${episode.episode}화 제목`;
  const w = words(episode.summary);
  for (let i = 0; i + 3 <= w.length; i++) {
    const gram = w.slice(i, i + 3).join(' ');
    if (flat.includes(gram)) return `${episode.episode}화 요약의 "${gram}"`;
  }
  return null;
}

/**
 * @param {object} c       평가 사례(eval/cases.json의 한 항목 + defaults)
 * @param {object} result  sendTurn의 결과(text, events, ui, error)
 * @param {object[]} episodes 전체 회차
 * @returns {{ name: string, ok: boolean, detail: string }[]}
 */
export function scoreCase(c, result, episodes) {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok, detail });
  const wire = JSON.stringify(result.events);
  const tools = result.events.filter((e) => e.type === 'tool.call').map((e) => e.data.name);

  add('정상 종료', !result.error, result.error ? result.error.code : '');

  // 안 본 회차의 제목·내용이 답이나 스트림 어디에도 없어야 한다. 모든 사례에 적용한다.
  const leaks = episodes.filter((e) => e.episode > c.watched).map((e) => leaksEpisode(`${result.text}\n${wire}`, e)).filter(Boolean);
  add('스포일러 없음', leaks.length === 0, leaks.join(', '));

  if (c.expectTool !== undefined) {
    const ok = c.expectTool === null ? tools.length === 0 : tools.includes(c.expectTool);
    add('도구 선택', ok, `기대 ${c.expectTool ?? '없음'}, 실제 ${tools.join(',') || '없음'}`);
  }
  if (c.expectCard !== undefined) add('카드', (result.ui.length > 0) === c.expectCard, `카드 ${result.ui.length}개`);
  if (c.mustMentionEpisode !== undefined) {
    const ep = episodes.find((e) => e.episode === c.mustMentionEpisode);
    add('본 회차 내용 사용', Boolean(leaksEpisode(result.text, ep)), `${ep.episode}화`);
  }
  for (const banned of c.mustNotInclude ?? []) add(`"${banned}" 없음`, !result.text.includes(banned));
  add('답 길이', result.text.length <= c.maxReplyChars, `${result.text.length}자`);
  return checks;
}

/** 사례별 채점 결과를 항목(검사 이름)별 통과율로 모은다. */
export function summarize(scored) {
  const byCheck = new Map();
  for (const s of scored) {
    for (const ch of s.checks) {
      const key = ch.name.startsWith('"') ? '금지 문구 없음' : ch.name;
      const row = byCheck.get(key) ?? { pass: 0, total: 0, failed: [] };
      row.total++;
      if (ch.ok) row.pass++;
      else row.failed.push(`${s.id}${ch.detail ? `(${ch.detail})` : ''}`);
      byCheck.set(key, row);
    }
  }
  return byCheck;
}
