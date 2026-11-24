import { config, type Plan } from '../config';
import type { EntitlementDoc, UsageDailyDoc } from '../types';

/** 구독 문서가 없거나 만료됐으면 무료다. */
export function resolvePlan(ent: EntitlementDoc | undefined, now: Date): Plan {
  if (!ent || ent.plan !== 'premium') return 'free';
  if (ent.expiresAt && ent.expiresAt.toMillis() <= now.getTime()) return 'free';
  return 'premium';
}

/** 사용량을 세는 날짜 단위(UTC). 여러 나라 사용자를 한 기준으로 센다. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10).replaceAll('-', '');
}

export function secondsUntilNextUtcDay(now: Date): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

export type QuotaDenial = { code: 'quota_exceeded' | 'token_budget_exceeded'; message: string };

export function checkQuota(plan: Plan, usage: Partial<UsageDailyDoc> | undefined): QuotaDenial | null {
  const limit = config.limits[plan];
  const turns = usage?.turns ?? 0;
  const tokens = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
  if (turns >= limit.turnsPerDay) return { code: 'quota_exceeded', message: '오늘 대화 횟수를 다 썼습니다.' };
  // 토큰은 턴이 끝난 뒤 비동기로 더해지므로 약간 넘칠 수 있다. 넘치는 폭은 턴 하나의 상한을 넘지 않는다.
  if (tokens >= limit.tokensPerDay) return { code: 'token_budget_exceeded', message: '오늘 사용할 수 있는 양을 다 썼습니다.' };
  return null;
}
