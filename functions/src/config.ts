/** 환경 변수로 바꿀 수 있는 설정. 테스트는 임대 시간 등을 짧게 줄여서 돈다. */
const num = (key: string, fallback: number): number => {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`환경 변수 ${key}가 숫자가 아니다: ${raw}`);
  return n;
};

export type Plan = 'free' | 'premium';

export const config = {
  /** 생성 중인 턴의 임대 유효 시간. 이 시간 동안 갱신이 없으면 다른 요청이 생성을 넘겨받는다. */
  leaseTtlMs: num('LEASE_TTL_MS', 15_000),
  leaseRenewMs: num('LEASE_RENEW_MS', 5_000),
  /** 한 턴을 다시 생성할 수 있는 최대 횟수(첫 시도 포함). */
  maxAttempts: num('MAX_TURN_ATTEMPTS', 3),
  /** text.delta를 묶어 저장하는 최소 간격과 강제로 내보내는 글자 수. */
  flushIntervalMs: num('EVENT_FLUSH_MS', 120),
  flushChars: num('EVENT_FLUSH_CHARS', 240),
  heartbeatMs: num('HEARTBEAT_MS', 10_000),
  /** 이어받기 응답이 붙어 있을 수 있는 최대 시간. */
  maxStreamMs: num('MAX_STREAM_MS', 240_000),
  maxToolRounds: num('MAX_TOOL_ROUNDS', 3),
  maxOutputTokens: num('MAX_OUTPUT_TOKENS', 512),
  /** 생성 전에 LLM 호출이 실패했을 때 다시 부르는 횟수. */
  upstreamRetries: num('UPSTREAM_RETRIES', 2),
  upstreamBackoffMs: num('UPSTREAM_BACKOFF_MS', 200),
  historyTurns: num('HISTORY_TURNS', 8),
  /** 요약되지 않은 턴이 이만큼 쌓이면 요약 작업을 큐에 넣는다. */
  summaryEveryTurns: num('SUMMARY_EVERY_TURNS', 6),
  limits: {
    free: { turnsPerDay: num('FREE_TURNS_PER_DAY', 5), tokensPerDay: num('FREE_TOKENS_PER_DAY', 20_000) },
    premium: { turnsPerDay: num('PREMIUM_TURNS_PER_DAY', 200), tokensPerDay: num('PREMIUM_TOKENS_PER_DAY', 400_000) },
  } satisfies Record<Plan, { turnsPerDay: number; tokensPerDay: number }>,
  llmProvider: process.env.LLM_PROVIDER ?? 'fake',
  fakeChunkDelayMs: num('FAKE_LLM_CHUNK_DELAY_MS', 25),
  promptVersion: 'v1',
};
