# 관측

턴이 느리거나 실패했을 때 로그만 보고 원인을 좁힐 수 있게 하는 것이 목표다.

- 로그는 `firebase-functions`의 logger로 구조화해서 남긴다. 배포 환경에서는 Cloud Logging의 `jsonPayload`가 된다.
- 모든 로그에는 `event` 필드가 있다. 종류를 이 값으로 가른다.
- **사용자 메시지와 답의 본문은 남기지 않는다.** 길이와 토큰 수만 남긴다.

## 1. 로그 종류

| event | 언제 | 수준 |
|-------|------|------|
| `turn_finished` | 생성 실행 하나가 끝날 때(완료, 실패, 넘겨주고 물러남) | info / warn(실패) |
| `stream_opened` | 스트림 응답을 시작할 때(새 요청, 재요청, 이어받기) | info |
| `turn_taken_over` | 이어받던 요청이 멈춘 턴의 생성을 넘겨받을 때 | info |
| `turn_rejected` | 턴 요청을 스트림 시작 전에 거절할 때(409, 403, 429) | info |
| `usage_applied` | 트리거가 사용량을 집계할 때 | info |
| `summary_enqueued` | 요약 작업을 큐에 넣을 때 | info |
| `summary_finished` | 요약 작업이 끝날 때 | info |
| `auth_rejected` | 토큰 검증 실패 | warn |
| `lease_renew_failed` | 임대 연장이 일시 오류로 실패 | warn |
| `trigger_event_dropped` | 너무 오래된 트리거 이벤트를 버릴 때 | error |
| `turn_close_failed` | 턴을 실패로 닫는 것조차 실패 | error |
| `stream_failed`, `request_failed` | 처리하지 못한 예외 | error |

## 2. `turn_finished` 필드

핵심 로그다. 생성 실행 하나에 한 줄이 남는다. 턴이 다시 생성되면 시도마다 한 줄씩 남는다.

| 필드 | 형 | 뜻 |
|------|----|----|
| `uid` | STRING | 사용자 ID |
| `chatId` | STRING | 채팅 ID |
| `turnId` | STRING | 턴 ID(멱등성 키) |
| `attempt` | INTEGER | 시도 번호. 2 이상이면 앞선 실행이 죽어서 다시 생성한 것 |
| `status` | STRING | `completed`, `failed`, `fenced`(다른 실행에 넘겨주고 물러남) |
| `finishReason` | STRING | `stop`, `max_tokens`, `blocked`. 완료일 때만 |
| `errorCode` | STRING | `upstream_error`, `internal`. 실패일 때만 |
| `upstreamStatus` | INTEGER | LLM 공급자가 돌려준 HTTP 상태. LLM 실패일 때만 |
| `errorMessage` | STRING | 예외 메시지. 실패일 때만 |
| `plan` | STRING | 요청 시점의 구독 상태(`free`, `premium`) |
| `provider` | STRING | LLM 공급자 |
| `model` | STRING | 모델 이름 |
| `promptVersion` | STRING | 시스템 프롬프트 버전 |
| `inputTokens` | INTEGER | 입력 토큰 합(도구 호출 왕복 포함) |
| `outputTokens` | INTEGER | 출력 토큰 합 |
| `ttftMs` | INTEGER | 생성 시작부터 첫 글 조각을 저장할 때까지. 글이 한 번도 안 나왔으면 비어 있음 |
| `durationMs` | INTEGER | 생성 시작부터 끝까지 |
| `llmCalls` | INTEGER | LLM 호출 수(도구 왕복과 재시도 포함) |
| `llmRetries` | INTEGER | 출력 전 실패로 다시 부른 횟수 |
| `toolCalls` | INTEGER | 실행한 도구 수 |
| `eventCount` | INTEGER | 저장한 스트림 이벤트 수(= Firestore 쓰기 수와 거의 같다) |
| `userChars` | INTEGER | 사용자 메시지 길이 |
| `replyChars` | INTEGER | 답 길이 |

## 3. 이 로그로 답할 수 있는 질문

| 질문 | 보는 것 |
|------|---------|
| 첫 글자가 늦다 | `ttftMs`의 p50·p95를 `model`, `toolCalls` 유무로 나눠 본다. 도구를 부른 턴만 느리면 도구 왕복이 원인 |
| 실패가 늘었다 | `status = 'failed'` 비율을 `errorCode`, `upstreamStatus`로 나눈다. 429·503이면 공급자 쪽 |
| 인스턴스가 자주 죽는다 | `attempt >= 2`인 비율, `status = 'fenced'` 수 |
| 재시도가 비용을 키우고 있나 | `llmRetries` 합과 `llmCalls` 대비 비율 |
| 누가 토큰을 많이 쓰나 | `uid`, `plan`별 `inputTokens + outputTokens` 합 |
| 프롬프트를 바꾼 뒤 달라졌나 | `promptVersion`별 `outputTokens`, `toolCalls`, `finishReason` 분포 |
| 저장 비용은 | `eventCount` 합(턴당 평균 쓰기 수) |

조회문은 `bigquery/queries.sql`에 있다.

## 4. BigQuery

- 스키마: `bigquery/turn_logs.schema.json`. 위 표와 같은 필드에 `timestamp`를 더했다.
- 조회문은 `turn_logs`라는 뷰를 대상으로 쓴다. 로그 싱크가 만드는 테이블의 이름과 컬럼 모양은 배포해 봐야 확정되므로, 그 차이는 뷰 정의(`bigquery/turn_logs.view.sql`) 한 곳에서 흡수한다.
- **이 레포에서는 BigQuery에 실제로 적재해 보지 않았다.** 뷰 정의와 조회문은 실행해서 확인한 것이 아니다. 배포 이슈에서 확인한다.

## 5. 로컬에서 같은 수치 보기

로그 대신 Firestore 에뮬레이터의 턴 문서(`metrics`, `usage`, `status`)에서 같은 수치를 계산한다.

```
npm run demo        # 시나리오를 돌린 뒤 마지막에 집계 표를 출력한다
```

턴 문서는 마지막 시도의 값만 가지므로, 시도별 한 줄이 남는 로그와 달리 "넘겨주고 물러남" 수는 세지 못한다.
