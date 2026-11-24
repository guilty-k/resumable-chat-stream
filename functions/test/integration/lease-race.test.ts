import { beforeAll, describe, expect, it } from 'vitest';
import { config } from '../../src/config';
import { claimTurn } from '../../src/core/claim';
import { runTurn } from '../../src/core/runner';
import { FakeLlm } from '../../src/llm/fake';
import { firestoreCatalog } from '../../src/tools';
import type { StreamEvent } from '../../src/types';
import { dev, key } from './helpers';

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
        const claim = await claimTurn({ uid, chatId: chat.id, turnId, text: `안녕 ${i}`, requestHash: `h${i}` });
        if (claim.kind !== 'run') throw new Error(`턴을 선점하지 못했다: ${JSON.stringify(claim)}`);
        const events: StreamEvent[] = [];
        const startedAt = Date.now();
        await runTurn({ uid, chatId: chat.id, turnId, ...claim, deliver: (e) => events.push(e) }, deps);
        durations.push(Date.now() - startedAt);
        expect(events.at(-1)?.type, `${i}번째 턴의 마지막 이벤트`).toBe('turn.end');
      }
    } finally {
      config.leaseRenewMs = savedRenewMs;
    }
    // 답 하나는 100자 남짓이고 조각 지연이 2ms라 정상이면 1초 안에 끝난다.
    expect(Math.max(...durations), `턴별 소요(ms): ${durations.join(', ')}`).toBeLessThan(3000);
    expect((await chat.get()).get('turnCount')).toBe(12);
  }, 120_000);
});
