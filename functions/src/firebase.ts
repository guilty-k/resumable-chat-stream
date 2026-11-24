import { getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

let cachedDb: Firestore | undefined;

/** Admin SDK는 프로세스에서 한 번만 초기화한다. */
function app(): App {
  return getApps()[0] ?? initializeApp();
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
