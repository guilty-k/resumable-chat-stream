import type { DocumentReference } from 'firebase-admin/firestore';
import { db } from '../firebase';
import type { StreamEvent } from '../types';

export const chatRef = (chatId: string) => db().doc(`chats/${chatId}`);
export const turnRef = (chatId: string, turnId: string) => db().doc(`chats/${chatId}/turns/${turnId}`);
export const summaryRef = (chatId: string) => db().doc(`chats/${chatId}/memory/summary`);
export const OUTBOX_PATH = 'chats/{chatId}/turns/{turnId}/outbox/{docId}';
export const finishedOutboxRef = (turn: DocumentReference) => turn.collection('outbox').doc('finished');
export const entitlementRef = (uid: string) => db().doc(`entitlements/${uid}`);
export const usageRef = (uid: string, day: string) => db().doc(`usageDaily/${uid}_${day}`);

/** 이벤트 문서 ID는 순번이다. create()만 쓰므로 같은 순번은 한 번만 쓰인다. */
export const eventRef = (turn: DocumentReference, seq: number) => turn.collection('events').doc(String(seq).padStart(8, '0'));

export function toWire(doc: FirebaseFirestore.DocumentData): StreamEvent {
  return { v: 1, seq: doc.seq, attempt: doc.attempt, type: doc.type, data: doc.data ?? {} };
}
