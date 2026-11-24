// 대화형 CLI. 다른 터미널에서 `npm run emu`로 에뮬레이터를 띄운 뒤 `npm run chat`.
//   npm run chat -- --character dohyun --premium --watched 5
// 대화 중 명령: /drop (다음 답을 받다가 일부러 연결을 끊는다), /quit
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { ApiError, createChat, defaultBaseUrl, emulatorSignUp, sendTurn } from '../client/stream-client.mjs';
import { loadDevtools } from './lib.mjs';

const { values: opts } = parseArgs({
  options: { character: { type: 'string', default: 'seoyul' }, watched: { type: 'string', default: '3' }, premium: { type: 'boolean', default: false } },
});

const dev = loadDevtools();
await dev.seedCatalog(dev.db());
const { uid, token } = await emulatorSignUp();
await dev.setWatchProgress(uid, dev.SERIES_ID, Number(opts.watched));
if (opts.premium) await dev.setEntitlement(uid, 'premium');

const baseUrl = defaultBaseUrl();
let chatId;
try {
  ({ chatId } = await createChat({ baseUrl, token, characterId: opts.character }));
} catch (e) {
  console.error(e instanceof ApiError ? `채팅을 만들 수 없습니다: ${e.message}` : e);
  process.exit(1);
}
const name = dev.CHARACTERS[opts.character].name;
// 이름 끝 글자에 받침이 있으면 '과', 없으면 '와'.
const withParticle = (name.codePointAt(name.length - 1) - 0xac00) % 28 === 0 ? '와' : '과';
console.log(`"${dev.SERIES.title}"의 ${name}${withParticle} 대화합니다. (${opts.premium ? '구독' : '무료'}, ${opts.watched}화까지 시청)  /drop /quit`);

let dropNext = false;
const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '\n나> ' });
rl.prompt();
for await (const line of rl) {
  const text = line.trim();
  if (text === '/quit') break;
  if (text === '/drop') {
    dropNext = true;
    console.log('(다음 답을 받는 도중에 연결을 끊습니다)');
  } else if (text) {
    const drop = dropNext;
    dropNext = false;
    let dropped = false;
    process.stdout.write(`${name}> `);
    try {
      const result = await sendTurn({
        baseUrl,
        token,
        chatId,
        turnId: randomUUID(),
        text,
        onEvent: (ev) => {
          if (ev.type === 'text.delta') process.stdout.write(ev.data.text);
          else if (ev.type === 'tool.call') process.stdout.write('(기억을 떠올리는 중…) ');
          else if (ev.type === 'ui') {
            // 터미널에는 렌더러가 없으므로 카드의 데이터만 한 줄로 보여 준다.
            for (const m of ev.data.a2ui) process.stdout.write(`\n  ┌ 카드: ${m.createSurface?.dataModel?.seriesTitle} · ${m.createSurface?.dataModel?.label} [이어 보기]\n`);
          }
          else if (ev.type === 'turn.reset') process.stdout.write(`\n(서버가 처음부터 다시 만듭니다)\n${name}> `);
        },
        dropWhen: (ev) => {
          if (!drop || dropped || ev.type !== 'text.delta') return false;
          dropped = true;
          process.stdout.write(' ⟪연결 끊김 → 이어받는 중⟫ ');
          return true;
        },
      });
      if (result.error) process.stdout.write(`\n(실패: ${result.error.code}${result.error.retryable ? ', 다시 보내 보세요' : ''})`);
      process.stdout.write(`\n  [연결 ${result.connections}회, 시도 ${result.attempt}, 토큰 입력 ${result.usage?.inputTokens ?? '-'} / 출력 ${result.usage?.outputTokens ?? '-'}]\n`);
    } catch (e) {
      const wait = e instanceof ApiError && e.retryAfterSec ? ` (${e.retryAfterSec}초 뒤 다시)` : '';
      process.stdout.write(`\n(요청 거절: ${e instanceof ApiError ? e.code : e.message}${wait})\n`);
    }
  }
  rl.prompt();
}
rl.close();
process.exit(0);
