import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import { applyEvent, newTurnState } from '../../../client/stream-client.mjs';
import { EventWriter } from '../../src/core/event-writer';
import { FencedError } from '../../src/errors';
import type { StreamEvent } from '../../src/types';
import { dev, expectWellFormed, key } from './helpers';

/**
 * 임대가 만료된 줄 알았던 예전 실행(A)이 뒤늦게 깨어나 새 실행(B)과 동시에 쓰는 상황.
 * HTTP로는 만들기 어려워서 저장기를 직접 두 개 띄워 Firestore 에뮬레이터 위에서 확인한다.
 */
describe('두 실행이 같은 턴에 쓰려 할 때', () => {
  it('순번은 한 번씩만 쓰이고, 예전 실행은 물러나며, 클라이언트 규칙으로 읽으면 새 실행의 답만 남는다', async () => {
    const db = dev.db();
    const chat = db.collection('chats').doc();
    const turnId = key();
    const turn = chat.collection('turns').doc(turnId);
    await chat.set({ uid: 'u', characterId: 'seoyul', seriesId: dev.SERIES_ID, premiumOnly: false, activeTurnId: turnId, turnCount: 0 });
    await turn.set({ uid: 'u', chatId: chat.id, status: 'streaming', attempt: 1, leaseOwner: 'A', leaseRenewedAt: Timestamp.now(), usageDay: '20261125', plan: 'free' });

    const seenA: StreamEvent[] = [];
    const seenB: StreamEvent[] = [];
    let failureA: unknown;
    const a = new EventWriter({ chat, turn, runId: 'A', attempt: 1, startSeq: 1, deliver: (e) => seenA.push(e), onFailure: (e) => (failureA = e) });
    a.push('turn.start', { chatId: chat.id, turnId });
    a.text('예전 실행의 답');
    await a.flush();
    expect(seenA.map((e) => e.seq)).toEqual([1, 2]);

    // B가 넘겨받는다(claimResume이 하는 일). 이때 B가 본 마지막 순번은 2다.
    await turn.update({ leaseOwner: 'B', attempt: 2 });
    const b = new EventWriter({ chat, turn, runId: 'B', attempt: 2, startSeq: 3, deliver: (e) => seenB.push(e), onFailure: () => undefined });

    // A가 먼저 3번을 써 버린다. create()는 성공하므로 A는 아직 자기가 밀려난 줄 모른다.
    a.text('뒤늦은 조각');
    await a.flush();
    expect(seenA.at(-1)).toMatchObject({ seq: 3, attempt: 1 });

    // B는 3번이 이미 있어서 부딪히지만, 아직 소유자이므로 다음 순번으로 옮겨 쓴다.
    // 이때 A가 끼워 넣은 3번을 B의 클라이언트에도 먼저 보낸다. 그러지 않으면 B에 붙은 연결만 3번을 건너뛴다.
    b.push('turn.reset', { reason: 'lease_expired' });
    b.text('새 실행의 답');
    await b.flush();
    expect(seenB.map((e) => [e.seq, e.attempt, e.type])).toEqual([
      [3, 1, 'text.delta'],
      [4, 2, 'turn.reset'],
      [5, 2, 'text.delta'],
    ]);

    // A가 또 쓰려 하면 이번에는 B가 쓴 순번과 부딪히고, 소유자가 아니므로 물러난다.
    a.text('또 뒤늦은 조각');
    await expect(a.flush()).rejects.toBeInstanceOf(FencedError);
    expect(failureA).toBeInstanceOf(FencedError);
    expect(seenA).toHaveLength(3); // 저장되지 않은 조각은 클라이언트로 나가지 않았다

    // A는 턴을 끝낼 수도 없다.
    await expect(a.finish('turn.end', { finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0 } }, () => undefined)).rejects.toBeInstanceOf(FencedError);

    await b.finish('turn.end', { finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } }, (tx) => tx.update(turn, { status: 'completed' }));
    expect((await turn.get()).get('status')).toBe('completed');
    // B의 클라이언트가 받은 것(넘겨받기 전의 1, 2번은 이어받기가 채운다)은 저장된 3번 이후와 똑같다.
    expect(seenB.map((e) => e.seq)).toEqual([3, 4, 5, 6]);

    const stored = (await turn.collection('events').orderBy('seq').get()).docs.map((d) => {
      const { seq, attempt, type, data } = d.data();
      return { v: 1 as const, seq, attempt, type, data };
    });
    expectWellFormed(stored);
    expect(stored.map((e) => [e.seq, e.attempt, e.type])).toEqual([
      [1, 1, 'turn.start'],
      [2, 1, 'text.delta'],
      [3, 1, 'text.delta'],
      [4, 2, 'turn.reset'],
      [5, 2, 'text.delta'],
      [6, 2, 'turn.end'],
    ]);
    const state = newTurnState();
    for (const ev of stored) applyEvent(state, ev);
    expect(state).toMatchObject({ text: '새 실행의 답', done: true, attempt: 2 });
  });

  it('소유자가 아닌 실행은 종료 이벤트를 쓰지 못하고 턴 상태도 바꾸지 못한다', async () => {
    const db = dev.db();
    const chat = db.collection('chats').doc();
    const turnId = key();
    const turn = chat.collection('turns').doc(turnId);
    await chat.set({ uid: 'u', activeTurnId: turnId, turnCount: 0 });
    await turn.set({ uid: 'u', status: 'streaming', attempt: 2, leaseOwner: 'B', leaseRenewedAt: Timestamp.now(), usageDay: '20261125' });

    const zombie = new EventWriter({ chat, turn, runId: 'A', attempt: 1, startSeq: 1, deliver: () => undefined, onFailure: () => undefined });
    await expect(zombie.finish('turn.end', { finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0 } }, (tx) => tx.update(turn, { status: 'completed' }))).rejects.toBeInstanceOf(FencedError);
    expect((await turn.get()).get('status')).toBe('streaming');
    expect((await turn.collection('events').get()).size).toBe(0);
  });
});
