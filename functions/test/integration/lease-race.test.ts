import { Timestamp } from 'firebase-admin/firestore';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config';
import { FencedError } from '../../src/errors';
import { claimResume, claimTurn } from '../../src/core/claim';
import { runTurn } from '../../src/core/runner';
import { FakeLlm } from '../../src/llm/fake';
import { firestoreCatalog } from '../../src/tools';
import type { StreamEvent } from '../../src/types';
import { dev, key, sleep } from './helpers';

beforeAll(() => dev.seedCatalog(dev.db()));

/**
 * 임대 갱신과 턴 종료는 둘 다 턴 문서를 읽고 쓰는 트랜잭션이다. 겹치면 서로의 잠금을 기다린다.
 * 갱신 간격을 아주 짧게 해서 겹치는 상황을 일부러 만든다.
 */
describe('임대 갱신과 턴 종료가 겹칠 때', () => {
  it('종료가 갱신과 부딪혀 늦어지거나 실패하지 않는다', async () => {
    const db = dev.db();
    const uid = `race-${key()}`;
    await dev.setEntitlement(uid, 'premium');
    const chat = db.collection('chats').doc();
    await chat.set({ uid, characterId: 'seoyul', seriesId: dev.SERIES_ID, premiumOnly: false, activeTurnId: null, turnCount: 0 });

    const savedRenewMs = config.leaseRenewMs;
    config.leaseRenewMs = 5;
    const durations: number[] = [];
    try {
      const deps = { llm: new FakeLlm({ chunkDelayMs: 2 }), repo: firestoreCatalog(db) };
      for (let i = 0; i < 12; i++) {
        const turnId = key();
        // 선점부터 잰다. 앞 턴의 뒷일(사용량 집계, 요약)이 도는 중에 다음 턴이 들어오는 상황까지 본다.
        const startedAt = Date.now();
        const claim = await claimTurn({ uid, chatId: chat.id, turnId, text: `안녕 ${i}`, requestHash: `h${i}` });
        if (claim.kind !== 'run') throw new Error(`턴을 선점하지 못했다: ${JSON.stringify(claim)}`);
        const events: StreamEvent[] = [];
        await runTurn({ uid, chatId: chat.id, turnId, ...claim, deliver: (e) => events.push(e) }, deps);
        durations.push(Date.now() - startedAt);
        expect(events.at(-1)?.type, `${i}번째 턴의 마지막 이벤트`).toBe('turn.end');
      }
    } finally {
      config.leaseRenewMs = savedRenewMs;
    }
    // 답 하나는 100자 남짓이고 조각 지연이 2ms라 정상이면 0.2초쯤 걸린다.
    // 잠금 충돌이 한 번이라도 나면 에뮬레이터의 잠금 대기(약 2초)만큼 튄다.
    expect(Math.max(...durations), `턴별 소요(ms): ${durations.join(', ')}`).toBeLessThan(1500);
    expect((await chat.get()).get('turnCount')).toBe(12);
  }, 120_000);
});

/**
 * 턴을 만드는 트랜잭션은 "함수가 돈 때"와 "커밋된 때"가 다를 수 있다. 같은 키의 요청이 겹쳐 잠금을 기다리거나
 * 프로세스가 느리면 그 사이가 벌어진다. 임대를 함수가 돈 때부터 세면, 턴이 만들어진 순간 이미 만료에 가깝다.
 */
describe('턴을 만드는 트랜잭션의 커밋이 늦어질 때', () => {
  async function newChat() {
    const db = dev.db();
    const uid = `late-${key()}`;
    const chat = db.collection('chats').doc();
    await chat.set({ uid, characterId: 'seoyul', seriesId: dev.SERIES_ID, premiumOnly: false, activeTurnId: null, turnCount: 0 });
    return { uid, chat };
  }

  it('임대는 커밋된 때부터 센다. 함수가 임대 시간보다 훨씬 먼저 돌았어도 방금 만들어진 턴은 넘겨받히지 않는다', async () => {
    const { uid, chat } = await newChat();
    const turnId = key();
    // 트랜잭션 함수가 실제 커밋보다 5초 먼저 돈 것처럼 이 프로세스의 시계를 되돌린다(임대 시간은 2초).
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() - 5000);
    let claim;
    try {
      claim = await claimTurn({ uid, chatId: chat.id, turnId, text: '안녕', requestHash: 'h' });
    } finally {
      vi.useRealTimers();
    }
    expect(claim.kind).toBe('run');
    expect((await claimResume({ uid, chatId: chat.id, turnId })).kind).toBe('tail');
  });

  it('넘겨받을 때도 임대는 커밋된 때부터 센다', async () => {
    const { uid, chat } = await newChat();
    const turnId = key();
    expect((await claimTurn({ uid, chatId: chat.id, turnId, text: '안녕', requestHash: 'h' })).kind).toBe('run');
    // 생성하던 쪽이 오래전에 멈춘 것으로 만든다.
    await chat.collection('turns').doc(turnId).update({ leaseRenewedAt: Timestamp.fromMillis(Date.now() - 60_000) });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() - 5000);
    let takeover;
    try {
      takeover = await claimResume({ uid, chatId: chat.id, turnId });
    } finally {
      vi.useRealTimers();
    }
    expect(takeover).toMatchObject({ kind: 'run', attempt: 2 });
    expect((await claimResume({ uid, chatId: chat.id, turnId })).kind).toBe('tail');
  });

  it('다른 트랜잭션이 잠금을 임대 시간보다 오래 쥐고 있어도 마찬가지다', async () => {
    const { uid, chat } = await newChat();
    const holdMs = config.leaseTtlMs + 500;
    const hold = dev.db().runTransaction(async (tx) => {
      await tx.get(chat);
      await sleep(holdMs);
    });
    await sleep(100);

    const turnId = key();
    const startedAt = Date.now();
    const claim = await claimTurn({ uid, chatId: chat.id, turnId, text: '안녕', requestHash: 'h' });
    const waitedMs = Date.now() - startedAt;
    await hold;

    expect(claim.kind).toBe('run');
    expect(waitedMs, '전제: 턴 생성이 잠금을 임대 시간보다 오래 기다렸다').toBeGreaterThan(config.leaseTtlMs);
    expect((await claimResume({ uid, chatId: chat.id, turnId })).kind).toBe('tail');
  });
});

/**
 * 턴이 커밋된 때와 선점한 요청이 생성을 시작하는 때 사이가 벌어질 수 있다(커밋 응답이 늦게 오거나 프로세스가 밀림).
 * 그러면 생성을 막 시작했는데 임대는 이미 거의 다 됐거나 만료돼 있다.
 */
describe('선점한 요청이 생성을 시작할 때 임대가 이미 낡아 있으면', () => {
  async function agedTurn() {
    const db = dev.db();
    const uid = `aged-${key()}`;
    await dev.setEntitlement(uid, 'premium');
    const chat = db.collection('chats').doc();
    await chat.set({ uid, characterId: 'seoyul', seriesId: dev.SERIES_ID, premiumOnly: false, activeTurnId: null, turnCount: 0 });
    const turnId = key();
    const claim = await claimTurn({ uid, chatId: chat.id, turnId, text: '안녕', requestHash: 'h' });
    if (claim.kind !== 'run') throw new Error('선점 실패');
    // 선점은 됐지만 생성을 시작하기까지 임대 시간보다 오래 걸린 상황.
    await chat.collection('turns').doc(turnId).update({ leaseRenewedAt: Timestamp.fromMillis(Date.now() - config.leaseTtlMs - 500) });
    const calls: number[] = [];
    const llm = new FakeLlm({ chunkDelayMs: 40, recordCall: async (c) => void calls.push(c.attempt ?? 0) });
    const run = (c: Extract<typeof claim, { kind: 'run' }>, events: StreamEvent[] = []) =>
      runTurn({ uid, chatId: chat.id, turnId, ...c, deliver: (e) => events.push(e) }, { llm, repo: firestoreCatalog(db) });
    return { uid, chatId: chat.id, turnId, claim, calls, run };
  }

  it('생성을 시작하면서 임대를 새로 건다. 직후에 붙는 요청은 넘겨받지 않는다', async () => {
    const t = await agedTurn();
    const events: StreamEvent[] = [];
    const running = t.run(t.claim, events);
    await sleep(150); // 임대 연장 주기(500ms)보다 짧다. 주기 연장만으로는 아직 임대가 낡은 채다.
    expect((await claimResume({ uid: t.uid, chatId: t.chatId, turnId: t.turnId })).kind).toBe('tail');
    await running;
    expect(events.at(-1)?.type).toBe('turn.end');
    expect(t.calls).toEqual([1]);
  });

  it('시작하기 전에 이미 넘겨받혔으면 LLM을 부르지 않고 물러난다', async () => {
    const t = await agedTurn();
    const takeover = await claimResume({ uid: t.uid, chatId: t.chatId, turnId: t.turnId });
    if (takeover.kind !== 'run') throw new Error('넘겨받기가 일어나야 한다');

    // 원래 선점했던 요청이 뒤늦게 생성을 시작한다.
    const lateEvents: StreamEvent[] = [];
    await expect(t.run(t.claim, lateEvents)).rejects.toBeInstanceOf(FencedError);
    expect(lateEvents).toEqual([]);
    expect(t.calls).toEqual([]); // LLM을 한 번도 부르지 않았다

    const events: StreamEvent[] = [];
    await t.run(takeover, events);
    expect(events.at(-1)?.type).toBe('turn.end');
    expect(t.calls).toEqual([2]); // 넘겨받은 쪽만 한 번 불렀다
  });
});
