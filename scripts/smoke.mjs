// 에뮬레이터 위에서 한 턴을 보내 보는 가장 짧은 확인.
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createChat, defaultBaseUrl, emulatorSignUp, sendTurn } from '../client/stream-client.mjs';

const require = createRequire(import.meta.url);
const dev = require('../functions/lib/devtools.js');

await dev.seedCatalog(dev.db());
const { uid, token } = await emulatorSignUp();
await dev.setWatchProgress(uid, dev.SERIES_ID, 3);
const baseUrl = defaultBaseUrl();
const { chatId } = await createChat({ baseUrl, token, characterId: 'seoyul' });
const t0 = Date.now();
for (const text of [process.argv[2] ?? '오늘 하늘 어땠어?', '7화 얘기 해 줘']) {
  const turnId = randomUUID();
  const r = await sendTurn({ baseUrl, token, chatId, turnId, text, onEvent: (ev) => console.log(`+${Date.now() - t0}ms`, JSON.stringify(ev)) });
  console.log('→', r.text, '\n  ', { finishReason: r.finishReason, error: r.error, connections: r.connections, llmCalls: (await dev.fakeLlmCalls(turnId)).length });
}
await new Promise((r) => setTimeout(r, 1500));
const usage = await dev.db().collection('usageDaily').get();
console.log('usageDaily', usage.docs.map((d) => d.data()));
