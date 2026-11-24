import { FieldValue, type DocumentReference, type Transaction } from 'firebase-admin/firestore';
import type { ChatDoc, TurnDoc, TurnErrorCode, Usage } from '../types';
import { eventRef, finishedOutboxRef, usageRef } from './refs';

export interface FailureParams {
  chat: DocumentReference;
  chatData: ChatDoc;
  turn: DocumentReference;
  turnId: string;
  turnData: TurnDoc;
  code: TurnErrorCode;
  message: string;
  extra?: Partial<TurnDoc>;
}

/**
 * 턴이 끝났다는 기록을 남긴다. 턴을 닫는 트랜잭션 안에서 불러야 한다.
 * 문서 ID가 고정이고 create()라서 턴 하나에 한 번만 만들어진다.
 */
export function writeFinishedOutbox(
  tx: Transaction,
  p: { turn: DocumentReference; uid: string; usageDay: string; status: 'completed' | 'failed'; order: number | null; usage: Usage },
): void {
  tx.create(finishedOutboxRef(p.turn), {
    uid: p.uid,
    status: p.status,
    order: p.order,
    usage: p.usage,
    usageDay: p.usageDay,
    createdAt: FieldValue.serverTimestamp(),
  });
}

/** 턴을 실패로 닫는 상태 변경: 턴 상태, 채팅의 진행 중 표시, 사용 횟수 환급, 완료 기록. */
export function writeFailureState(tx: Transaction, p: FailureParams): void {
  tx.update(p.turn, { ...p.extra, status: 'failed', error: { code: p.code, message: p.message }, completedAt: FieldValue.serverTimestamp() });
  writeFinishedOutbox(tx, {
    turn: p.turn,
    uid: p.turnData.uid,
    usageDay: p.turnData.usageDay,
    status: 'failed',
    order: null,
    usage: p.extra?.usage ?? { inputTokens: 0, outputTokens: 0 },
  });
  if (p.chatData.activeTurnId === p.turnId) tx.update(p.chat, { activeTurnId: null });
  // 실패한 턴은 하루 횟수에서 빼 준다.
  tx.set(usageRef(p.turnData.uid, p.turnData.usageDay), { turns: FieldValue.increment(-1) }, { merge: true });
}

/** 종료 이벤트(error)까지 함께 쓴다. 생성 실행 밖에서 턴을 닫을 때 쓴다. */
export function writeFailure(tx: Transaction, p: FailureParams & { seq: number; retryable: boolean }): void {
  tx.create(eventRef(p.turn, p.seq), {
    seq: p.seq,
    attempt: p.turnData.attempt,
    type: 'error',
    data: { code: p.code, message: p.message, retryable: p.retryable },
    at: FieldValue.serverTimestamp(),
  });
  writeFailureState(tx, p);
}
