-- turn_finished 로그를 조회문이 쓰는 모양(turn_logs.schema.json)으로 펴는 뷰.
--
-- 미검증: 이 레포에서는 로그 싱크를 만들어 보지 않았다. 아래의 원본 테이블 이름과
-- jsonPayload 컬럼 모양은 배포한 뒤 실제 테이블을 보고 맞춰야 한다. 조회문(queries.sql)은
-- 이 뷰만 보므로, 달라지는 부분은 이 파일 하나다.
CREATE OR REPLACE VIEW `PROJECT.DATASET.turn_logs` AS
SELECT
  timestamp,
  jsonPayload.uid AS uid,
  jsonPayload.chatId AS chatId,
  jsonPayload.turnId AS turnId,
  CAST(jsonPayload.attempt AS INT64) AS attempt,
  jsonPayload.status AS status,
  jsonPayload.finishReason AS finishReason,
  jsonPayload.errorCode AS errorCode,
  CAST(jsonPayload.upstreamStatus AS INT64) AS upstreamStatus,
  jsonPayload.errorMessage AS errorMessage,
  jsonPayload.plan AS plan,
  jsonPayload.provider AS provider,
  jsonPayload.model AS model,
  jsonPayload.promptVersion AS promptVersion,
  CAST(jsonPayload.inputTokens AS INT64) AS inputTokens,
  CAST(jsonPayload.outputTokens AS INT64) AS outputTokens,
  CAST(jsonPayload.ttftMs AS INT64) AS ttftMs,
  CAST(jsonPayload.durationMs AS INT64) AS durationMs,
  CAST(jsonPayload.llmCalls AS INT64) AS llmCalls,
  CAST(jsonPayload.llmRetries AS INT64) AS llmRetries,
  CAST(jsonPayload.toolCalls AS INT64) AS toolCalls,
  CAST(jsonPayload.eventCount AS INT64) AS eventCount,
  CAST(jsonPayload.userChars AS INT64) AS userChars,
  CAST(jsonPayload.replyChars AS INT64) AS replyChars
FROM `PROJECT.DATASET.LOG_SINK_TABLE`
WHERE jsonPayload.event = 'turn_finished';
