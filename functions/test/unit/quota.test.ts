import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import { config } from '../../src/config';
import { checkQuota, resolvePlan, secondsUntilNextUtcDay, utcDay } from '../../src/core/quota';

describe('구독 상태와 상한', () => {
  const now = new Date('2026-11-25T10:00:00Z');

  it('구독 문서가 없거나 만료됐으면 무료다', () => {
    expect(resolvePlan(undefined, now)).toBe('free');
    expect(resolvePlan({ plan: 'free', expiresAt: null }, now)).toBe('free');
    expect(resolvePlan({ plan: 'premium', expiresAt: Timestamp.fromDate(new Date('2026-11-25T09:59:59Z')) }, now)).toBe('free');
    expect(resolvePlan({ plan: 'premium', expiresAt: Timestamp.fromDate(now) }, now)).toBe('free');
  });

  it('만료 전이거나 만료일이 없으면 유료다', () => {
    expect(resolvePlan({ plan: 'premium', expiresAt: Timestamp.fromDate(new Date('2026-11-25T10:00:01Z')) }, now)).toBe('premium');
    expect(resolvePlan({ plan: 'premium', expiresAt: null }, now)).toBe('premium');
  });

  it('날짜는 UTC로 자른다', () => {
    expect(utcDay(new Date('2026-11-25T23:59:59Z'))).toBe('20261125');
    expect(utcDay(new Date('2026-11-26T00:00:00Z'))).toBe('20261126');
    expect(secondsUntilNextUtcDay(new Date('2026-11-25T23:59:30Z'))).toBe(30);
    expect(secondsUntilNextUtcDay(new Date('2026-11-25T00:00:00Z'))).toBe(86_400);
  });

  it('횟수와 토큰 상한을 따로 본다', () => {
    const free = config.limits.free;
    expect(checkQuota('free', undefined)).toBeNull();
    expect(checkQuota('free', { turns: free.turnsPerDay - 1 })).toBeNull();
    expect(checkQuota('free', { turns: free.turnsPerDay })?.code).toBe('quota_exceeded');
    expect(checkQuota('free', { turns: 0, inputTokens: free.tokensPerDay - 1, outputTokens: 1 })?.code).toBe('token_budget_exceeded');
    expect(checkQuota('premium', { turns: free.turnsPerDay })).toBeNull();
  });
});
