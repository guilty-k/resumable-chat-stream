import { getApps, initializeApp, type App, type AppOptions } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

let cachedDb: Firestore | undefined;

/**
 * Admin SDK 기본 앱은 프로세스에서 한 번만 초기화한다.
 * firebase-functions가 트리거 처리용으로 이름 붙은 앱을 따로 만들기 때문에, 앱이 하나라도 있는지가 아니라
 * 기본 앱이 있는지를 봐야 한다. 그렇지 않으면 getFunctions()처럼 기본 앱을 찾는 호출이 실패한다.
 */
function app(): App {
  return getApps().find((a) => a.name === '[DEFAULT]') ?? initializeApp(emulatorOptions());
}

/**
 * 에뮬레이터에서는 서비스 계정을 미리 정해 준다.
 * 작업 큐에 넣을 때 Admin SDK가 서비스 계정 이메일을 메타데이터 서버에서 찾는데,
 * 로컬에는 그 서버가 없어서 응답 없는 주소를 기다리다 함수 제한 시간을 넘긴다.
 * 배포 환경에서는 아무 옵션도 주지 않고 기본 자격 증명을 쓴다.
 */
function emulatorOptions(): AppOptions | undefined {
  if (process.env.FUNCTIONS_EMULATOR !== 'true') return undefined;
  const base = process.env.FIREBASE_CONFIG ? (JSON.parse(process.env.FIREBASE_CONFIG) as AppOptions) : {};
  return { ...base, serviceAccountId: 'emulator@demo.invalid' };
}

export function db(): Firestore {
  if (!cachedDb) {
    cachedDb = getFirestore(app());
    cachedDb.settings({ ignoreUndefinedProperties: true });
  }
  return cachedDb;
}

export function auth(): Auth {
  return getAuth(app());
}
