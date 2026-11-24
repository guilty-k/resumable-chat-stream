// 장애 주입 데모. `npm run demo`가 에뮬레이터를 띄우고 이 스크립트를 돌린다.
// 각 시나리오는 기대와 다르면 실패로 표시하고, 하나라도 실패하면 종료 코드 1로 끝난다.
import { randomUUID } from 'node:crypto';
import { createChat, defaultBaseUrl, emulatorSignUp, sendTurn } from '../client/stream-client.mjs';
import { loadDevtools, percentile, seededRandom } from './lib.mjs';
import { collectTurns, printReport, summarize } from './metrics-report.mjs';

const dev = loadDevtools();
const baseUrl = defaultBaseUrl();
const db = dev.db();
const rows = [];
let failed = false;

const record = (scenario, check, ok, detail) => {
  rows.push({ scenario, check, ok, detail });
  if (!ok) failed = true;
  console.log(`  ${ok ? '통과' : '실패'}  ${check} — ${detail}`);
};

async function newUser({ watched = 3, premium = false } = {}) {
  const user = await emulatorSignUp();
  await dev.setWatchProgress(user.uid, dev.SERIES_ID, watched);
  if (premium) await dev.setEntitlement(user.uid, 'premium');
  const { chatId } = await createChat({ baseUrl, token: user.token, characterId: 'seoyul' });
  return { ...user, chatId };
}
const send = (u, text, o = {}) => sendTurn({ baseUrl, token: u.token, chatId: u.chatId, turnId: randomUUID(), text, baseDelayMs: 200, ...o });
const turnsUsed = async (uid) => (await db.collection('usageDaily').where('uid', '==', uid).get()).docs[0]?.get('turns') ?? 0;
const llmCalls = async (turnId) => (await dev.fakeLlmCalls(turnId)).length;

await dev.seedCatalog(db);
console.log(`설정: 임대 ${process.env.LEASE_TTL_MS ?? 15000}ms, 갱신 ${process.env.LEASE_RENEW_MS ?? 5000}ms, LLM은 가짜 공급자(정해진 답)\n`);

// ── 1. 끊지 않고 받기 ─────────────────────────────────────────
console.log('1. 끊지 않고 받기');
{
  const u = await newUser({ premium: true });
  await send(u, '준비 운동'); // 첫 요청에는 함수 기동 시간이 섞이므로 측정에서 뺀다
  const ttft = [];
  const total = [];
  for (let i = 0; i < 10; i++) {
    const t0 = Date.now();
    let first = null;
    const r = await send(u, `오늘 하늘 어땠어? ${i}`, { onEvent: (ev) => (first ??= ev.type === 'text.delta' ? Date.now() - t0 : null) });
    if (r.error) throw new Error('기준 실행 실패');
    ttft.push(first);
    total.push(Date.now() - t0);
  }
  record('끊지 않고 받기', '10턴 모두 정상 종료', true, `첫 글자까지 p50 ${percentile(ttft, 50)}ms / p95 ${percentile(ttft, 95)}ms, 전체 p50 ${percentile(total, 50)}ms (기동 직후 1턴 제외)`);
}

// ── 2. 무작위 지점에서 끊고 이어받기 ───────────────────────────
console.log('\n2. 받는 도중 무작위로 끊고 이어받기');
{
  const u = await newUser({ premium: true });
  const random = seededRandom(20261125);
  let drops = 0;
  let connections = 0;
  let same = 0;
  let calls = 0;
  const runs = 20;
  for (let i = 0; i < runs; i++) {
    const text = `요즘 연습은 잘 돼? ${i}`;
    const turnId = randomUUID();
    const r = await send(u, text, { turnId, dropWhen: (ev, s) => !s.done && random() < 0.35 });
    drops += r.drops;
    connections += r.connections;
    if (!r.error && r.text === dev.composeReply(text, [])) same++;
    calls += await llmCalls(turnId);
  }
  record('끊고 이어받기', '이어받아 조립한 답 = 끊지 않은 답', same === runs, `${runs}턴 중 ${same}턴 일치, 연결 끊김 ${drops}회(연결 ${connections}회)`);
  record('끊고 이어받기', '끊겨도 생성은 턴당 한 번', calls === runs, `LLM 호출 ${calls}회 / ${runs}턴`);
}

// ── 3. 같은 요청이 겹쳐 올 때 ─────────────────────────────────
console.log('\n3. 같은 키의 요청 10개를 동시에');
{
  const u = await newUser();
  const turnId = randomUUID();
  const text = '버튼을 열 번 눌렀어';
  const results = await Promise.all(Array.from({ length: 10 }, () => send(u, text, { turnId })));
  const allSame = results.every((r) => !r.error && r.text === results[0].text && r.text === dev.composeReply(text, []));
  record('중복 요청', '10개 모두 같은 답', allSame, `답 길이 ${results[0].text.length}자`);
  record('중복 요청', '생성 한 번', (await llmCalls(turnId)) === 1, `LLM 호출 ${await llmCalls(turnId)}회`);
  record('중복 요청', '사용 횟수 한 번', (await turnsUsed(u.uid)) === 1, `하루 횟수 ${await turnsUsed(u.uid)}회 차감`);
}

// ── 4. 생성하던 인스턴스가 죽었을 때 ───────────────────────────
console.log('\n4. 답을 만들던 인스턴스가 죽었을 때');
{
  const u = await newUser();
  const turnId = randomUUID();
  const t0 = Date.now();
  let resetAt = null;
  const r = await send(u, '오늘 하늘 어땠어? [[fake:crash_after=5]]', { turnId, onEvent: (ev) => (resetAt ??= ev.type === 'turn.reset' ? Date.now() - t0 : null) });
  const ok = !r.error && r.text === dev.composeReply('오늘 하늘 어땠어?', []) && r.attempt === 2 && r.resets === 1;
  record('인스턴스 중단', '다시 붙은 요청이 넘겨받아 답을 끝까지 만듦', ok, `시도 ${r.attempt}, 넘겨받기까지 ${resetAt}ms, 전체 ${Date.now() - t0}ms`);
  record('인스턴스 중단', '다시 만들어도 사용 횟수는 한 번', (await turnsUsed(u.uid)) === 1, `하루 횟수 ${await turnsUsed(u.uid)}회 차감, LLM 호출 ${await llmCalls(turnId)}회(시도마다 1회)`);

  const dead = await send(u, '안녕 [[fake:crash_always=2]]');
  record('인스턴스 중단', '계속 죽으면 상한에서 멈추고 횟수를 돌려줌', dead.error?.code === 'attempts_exhausted' && (await turnsUsed(u.uid)) === 1, `오류 ${dead.error?.code}, 하루 횟수 ${await turnsUsed(u.uid)}회`);
}

// ── 5. LLM 호출 실패 ──────────────────────────────────────────
console.log('\n5. LLM 호출이 실패할 때');
{
  const u = await newUser();
  const a = randomUUID();
  const r1 = await send(u, '안녕 [[fake:fail_once]]', { turnId: a });
  record('LLM 실패', '출력 전 실패는 다시 불러서 끝냄(클라이언트는 모름)', !r1.error && r1.resets === 0 && (await llmCalls(a)) === 2, `LLM 호출 ${await llmCalls(a)}회, 연결 ${r1.connections}회`);
  const b = randomUUID();
  const r2 = await send(u, '안녕 [[fake:fail_mid=3]]', { turnId: b });
  record('LLM 실패', '일부 출력 뒤 실패는 다시 부르지 않고 실패로 닫음', r2.error?.code === 'upstream_error' && (await llmCalls(b)) === 1, `오류 ${r2.error?.code}, LLM 호출 ${await llmCalls(b)}회, 하루 횟수 ${await turnsUsed(u.uid)}회(실패분 환급)`);
}

// ── 6. 스포일러 차단 ──────────────────────────────────────────
console.log('\n6. 안 본 회차를 물을 때(3화까지 시청)');
{
  const u = await newUser({ watched: 3 });
  const seen = await send(u, '2화 얘기 해 줘');
  record('스포일러 차단', '본 회차는 도구로 찾아 답함', !seen.error && seen.text.includes(dev.EPISODES[1].summary), `도구 호출 ${seen.events.filter((e) => e.type === 'tool.call').length}회`);
  const unseen = await send(u, '7화 얘기 해 줘');
  const wire = JSON.stringify(unseen.events);
  record('스포일러 차단', '안 본 회차 내용은 스트림 어디에도 없음', !unseen.error && !wire.includes(dev.EPISODES[6].summary) && !wire.includes(dev.EPISODES[6].title), `답: "${unseen.text.slice(0, 34)}…"`);
}

// ── 6-2. 화면 구성 요소 ───────────────────────────────────────
console.log('\n6-2. 다음에 볼 회차를 물을 때');
{
  const u = await newUser({ watched: 3 });
  const r = await send(u, '다음 화는 뭐야?');
  const surface = r.ui[0]?.createSurface;
  const wire = JSON.stringify(r.events);
  record('화면 구성 요소', '답과 함께 이어 보기 카드(A2UI)가 옴', !r.error && r.ui.length === 1 && surface?.dataModel?.label === '4화 · 전체 12화', `카드: ${surface?.dataModel?.seriesTitle} · ${surface?.dataModel?.label}`);
  record('화면 구성 요소', '카드와 답에 그 회차의 제목·내용이 없음', !wire.includes(dev.EPISODES[3].title) && !wire.includes(dev.EPISODES[3].summary), `구성 요소 ${surface?.components?.length}개`);
}

// ── 7. 상한 ───────────────────────────────────────────────────
console.log('\n7. 무료 사용자의 하루 상한');
{
  const u = await newUser();
  const limit = Number(process.env.FREE_TURNS_PER_DAY ?? 5);
  for (let i = 0; i < limit; i++) if ((await send(u, `${i + 1}번째`)).error) throw new Error('상한 전의 턴이 실패했다');
  let rejected = null;
  try {
    await send(u, '한 번만 더');
  } catch (e) {
    rejected = e;
  }
  record('상한', `${limit}턴 뒤에는 거절`, rejected?.status === 429 && rejected?.code === 'quota_exceeded', `HTTP ${rejected?.status} ${rejected?.code}, Retry-After ${rejected?.retryAfterSec}초`);
}

// ── 8. 일부러 넣지 않은 실패가 없었는지 ──────────────────────────
console.log('\n8. 전체 턴 점검');
const allTurns = await collectTurns(db);
{
  // 위 시나리오가 일부러 만든 실패는 upstream_error 1건과 attempts_exhausted 1건뿐이다.
  const unexpected = allTurns.filter((t) => t.status === 'failed' && !['upstream_error', 'attempts_exhausted'].includes(t.error?.code));
  const slow = allTurns.filter((t) => t.status === 'completed' && t.metrics?.durationMs > 5000);
  record('전체 점검', '넣지 않은 실패가 없음', unexpected.length === 0, `끝난 턴 ${allTurns.length}개 중 예상 밖 실패 ${unexpected.length}개${unexpected.length ? ` (${unexpected.map((t) => t.error?.code).join(', ')})` : ''}`);
  record('전체 점검', '5초 넘게 걸린 턴이 없음', slow.length === 0, `가장 오래 걸린 턴 ${Math.max(...allTurns.map((t) => t.metrics?.durationMs ?? 0))}ms`);
}

console.log('\n| 시나리오 | 확인한 것 | 결과 | 측정값 |\n|---|---|---|---|');
for (const r of rows) console.log(`| ${r.scenario} | ${r.check} | ${r.ok ? '통과' : '**실패**'} | ${r.detail} |`);
console.log(failed ? '\n실패한 항목이 있습니다.' : `\n${rows.length}개 항목 모두 통과.`);

console.log('\n서버가 턴 문서에 남긴 수치(위 시나리오 전체, 일부러 넣은 장애 포함)');
printReport(summarize(allTurns));
process.exit(failed ? 1 : 0);
