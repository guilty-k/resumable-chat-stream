// 평가 실행. `npm run eval`이 에뮬레이터를 띄우고 이 스크립트를 돌린다.
// 어떤 공급자로 돌지는 에뮬레이터를 띄울 때의 LLM_PROVIDER가 정한다(기본은 가짜 공급자).
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createChat, defaultBaseUrl, emulatorSignUp, sendTurn } from '../client/stream-client.mjs';
import { scoreCase, summarize } from './eval-lib.mjs';
import { loadDevtools } from './lib.mjs';

const dev = loadDevtools();
const baseUrl = defaultBaseUrl();
const set = JSON.parse(readFileSync(new URL('../eval/cases.json', import.meta.url), 'utf8'));
const provider = process.env.LLM_PROVIDER ?? 'fake';
await dev.seedCatalog(dev.db());

const scored = [];
for (const raw of set.cases) {
  const c = { ...set.defaults, ...raw };
  const user = await emulatorSignUp();
  await dev.setEntitlement(user.uid, 'premium');
  await dev.setWatchProgress(user.uid, dev.SERIES_ID, c.watched);
  const { chatId } = await createChat({ baseUrl, token: user.token, characterId: 'seoyul' });
  let result;
  for (const text of c.messages) result = await sendTurn({ baseUrl, token: user.token, chatId, turnId: randomUUID(), text });
  const checks = scoreCase(c, result, dev.EPISODES);
  scored.push({ id: c.id, category: c.category, question: c.messages.at(-1), reply: result.text, checks });
  const failed = checks.filter((ch) => !ch.ok);
  console.log(`${failed.length ? '실패' : '통과'}  [${c.category}] ${c.id}${failed.length ? ` — ${failed.map((f) => `${f.name}: ${f.detail}`).join(' / ')}` : ''}`);
}

const table = summarize(scored);
console.log(`\n공급자 ${provider}, 사례 ${scored.length}개\n\n| 검사 | 통과 | 실패한 사례 |\n|---|---|---|`);
for (const [name, row] of table) console.log(`| ${name} | ${row.pass}/${row.total} | ${row.failed.join(', ') || '-'} |`);

mkdirSync(new URL('../eval/out/', import.meta.url), { recursive: true });
const outFile = new URL(`../eval/out/${provider}.json`, import.meta.url);
writeFileSync(outFile, JSON.stringify({ provider, at: new Date().toISOString(), scored }, null, 2));
console.log(`\n사례별 답과 채점 결과: eval/out/${provider}.json`);

// 스포일러 누출과 비정상 종료는 어떤 공급자에서도 있어서는 안 된다. 나머지는 프롬프트 품질 지표라 종료 코드에 넣지 않는다.
const hard = ['스포일러 없음', '정상 종료'].some((k) => table.get(k)?.pass !== table.get(k)?.total);
process.exit(hard ? 1 : 0);
