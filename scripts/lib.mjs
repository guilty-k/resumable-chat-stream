// 스크립트 공통: 에뮬레이터 주소 기본값과 서버 쪽 도우미(빌드된 functions/lib) 불러오기.
import { createRequire } from 'node:module';

process.env.GCLOUD_PROJECT ??= 'demo-resumable-chat';
process.env.FIRESTORE_EMULATOR_HOST ??= '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST ??= '127.0.0.1:9099';

const require = createRequire(import.meta.url);

/** functions/src/devtools.ts의 빌드 결과. `npm run build`가 먼저 돌아야 한다. */
export function loadDevtools() {
  try {
    return require('../functions/lib/devtools.js');
  } catch (e) {
    if (e.code === 'MODULE_NOT_FOUND') throw new Error('functions/lib가 없습니다. 먼저 `npm run build`를 실행하세요.');
    throw e;
  }
}

export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** 시드가 같으면 같은 순서가 나오는 난수(데모 결과를 다시 만들 수 있게). */
export function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
