-- turn_logs 뷰를 대상으로 한 조회 예시. docs/observability.md 3절의 질문과 짝이다.
-- 미검증: BigQuery에서 실행해 본 것이 아니다. 같은 계산을 로컬 데이터로 하는 scripts/metrics-report.mjs는 실행해 확인했다.

-- 1. 하루 단위 첫 글자 시간과 전체 시간 (도구를 부른 턴과 아닌 턴을 나눠서)
SELECT
  DATE(timestamp) AS day,
  model,
  toolCalls > 0 AS used_tools,
  COUNT(*) AS turns,
  APPROX_QUANTILES(ttftMs, 100)[OFFSET(50)] AS ttft_p50_ms,
  APPROX_QUANTILES(ttftMs, 100)[OFFSET(95)] AS ttft_p95_ms,
  APPROX_QUANTILES(durationMs, 100)[OFFSET(50)] AS duration_p50_ms,
  APPROX_QUANTILES(durationMs, 100)[OFFSET(95)] AS duration_p95_ms
FROM turn_logs
WHERE status = 'completed'
  AND timestamp >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)
GROUP BY day, model, used_tools
ORDER BY day DESC, model, used_tools;

-- 2. 시간 단위 실패율과 오류 분류
SELECT
  TIMESTAMP_TRUNC(timestamp, HOUR) AS hour,
  COUNTIF(status = 'failed') AS failed,
  COUNT(*) AS runs,
  SAFE_DIVIDE(COUNTIF(status = 'failed'), COUNT(*)) AS failure_rate,
  COUNTIF(errorCode = 'upstream_error' AND upstreamStatus = 429) AS upstream_429,
  COUNTIF(errorCode = 'upstream_error' AND upstreamStatus >= 500) AS upstream_5xx,
  COUNTIF(errorCode = 'internal') AS internal
FROM turn_logs
WHERE status IN ('completed', 'failed')
  AND timestamp >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 2 DAY)
GROUP BY hour
ORDER BY hour DESC;

-- 3. 다시 생성한 비율(앞선 실행이 죽은 턴)과 물러난 실행 수
SELECT
  DATE(timestamp) AS day,
  COUNT(DISTINCT turnId) AS turns,
  COUNT(DISTINCT IF(attempt >= 2, turnId, NULL)) AS regenerated_turns,
  SAFE_DIVIDE(COUNT(DISTINCT IF(attempt >= 2, turnId, NULL)), COUNT(DISTINCT turnId)) AS regenerate_rate,
  COUNTIF(status = 'fenced') AS fenced_runs
FROM turn_logs
WHERE timestamp >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)
GROUP BY day
ORDER BY day DESC;

-- 4. 재시도가 호출 수를 얼마나 늘렸나
SELECT
  DATE(timestamp) AS day,
  SUM(llmCalls) AS llm_calls,
  SUM(llmRetries) AS llm_retries,
  SAFE_DIVIDE(SUM(llmRetries), SUM(llmCalls)) AS retry_share
FROM turn_logs
WHERE timestamp >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)
GROUP BY day
ORDER BY day DESC;

-- 5. 구독 상태별 토큰과 턴당 평균
SELECT
  plan,
  COUNT(DISTINCT uid) AS users,
  COUNT(*) AS runs,
  SUM(inputTokens) AS input_tokens,
  SUM(outputTokens) AS output_tokens,
  ROUND(AVG(inputTokens + outputTokens)) AS avg_tokens_per_run
FROM turn_logs
WHERE timestamp >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 1 DAY)
GROUP BY plan;

-- 6. 어제 토큰을 가장 많이 쓴 사용자 20명
SELECT
  uid,
  plan,
  COUNT(*) AS runs,
  SUM(inputTokens + outputTokens) AS tokens
FROM turn_logs
WHERE DATE(timestamp) = DATE_SUB(CURRENT_DATE(), INTERVAL 1 DAY)
GROUP BY uid, plan
ORDER BY tokens DESC
LIMIT 20;

-- 7. 프롬프트 버전별 비교
SELECT
  promptVersion,
  COUNT(*) AS turns,
  ROUND(AVG(outputTokens)) AS avg_output_tokens,
  ROUND(AVG(toolCalls), 2) AS avg_tool_calls,
  SAFE_DIVIDE(COUNTIF(finishReason = 'max_tokens'), COUNT(*)) AS truncated_rate,
  SAFE_DIVIDE(COUNTIF(finishReason = 'blocked'), COUNT(*)) AS blocked_rate
FROM turn_logs
WHERE status = 'completed'
GROUP BY promptVersion
ORDER BY promptVersion;

-- 8. 턴당 저장한 이벤트 수(Firestore 쓰기 비용의 근사)
SELECT
  DATE(timestamp) AS day,
  ROUND(AVG(eventCount), 1) AS avg_events_per_run,
  SUM(eventCount) AS total_events
FROM turn_logs
GROUP BY day
ORDER BY day DESC;
