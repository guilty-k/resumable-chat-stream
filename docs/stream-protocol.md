# 스트림 프로토콜 v1

앱 개발자가 이 문서만 보고 채팅 화면을 붙일 수 있게 쓴다. 서버 구현보다 이 문서가 먼저이고, 서버와 테스트는 `docs/schema/stream-event.schema.json`을 그대로 검증에 쓴다.

## 1. 용어

| 용어 | 뜻 |
|------|----|
| 채팅(chat) | 사용자 한 명과 캐릭터 한 명의 대화방 |
| 턴(turn) | 사용자 메시지 하나와 그에 대한 캐릭터의 답 하나 |
| 턴 ID | 클라이언트가 만든 멱등성 키. 턴을 가리키는 주소로도 쓴다 |
| 이벤트 | 스트림의 한 줄(JSON 객체 하나) |
| 순번(seq) | 턴 안에서 1부터 1씩 늘어나는 이벤트 번호 |
| 시도(attempt) | 같은 턴을 생성한 횟수. 서버가 생성 도중 죽으면 다시 생성하면서 1 늘어난다 |

## 2. 인증

모든 요청에 `Authorization: Bearer <Firebase ID 토큰>`을 넣는다. 없거나 틀리면 `401 unauthenticated`.

## 3. 엔드포인트

### 3.1 채팅 만들기

```
POST /v1/chats
Content-Type: application/json

{ "characterId": "seoyul" }
```

```
201
{ "chatId": "…", "characterId": "seoyul", "seriesId": "…" }
```

### 3.2 메시지 보내기(턴 시작)

```
POST /v1/chats/{chatId}/turns
Content-Type: application/json
Idempotency-Key: <턴 ID>

{ "text": "오늘 하늘은 어땠어?" }
```

- `Idempotency-Key`는 필수다. 형식은 `[A-Za-z0-9_-]{8,64}`. 메시지마다 클라이언트가 새로 만든다(UUID 권장).
- `text`는 1~2000자.
- 성공하면 `200`, `Content-Type: application/x-ndjson`으로 이벤트가 한 줄씩 온다. 응답 헤더 `X-Turn-Id`에 턴 ID가 들어 있다.

같은 키로 다시 보냈을 때:

| 상황 | 서버 동작 |
|------|-----------|
| 본문이 같고 답을 생성하는 중 | 새로 생성하지 않는다. 진행 중인 턴의 이벤트를 1번부터 보낸다 |
| 본문이 같고 턴이 끝남 | 저장된 이벤트를 그대로 다시 보낸다. LLM을 부르지 않는다 |
| 본문이 다름 | `409 idempotency_key_reused` |

그래서 **응답을 못 받았으면 같은 키로 다시 보내도 안전하다.** 답이 두 번 생성되거나 사용 횟수가 두 번 깎이지 않는다.

### 3.3 이어받기

```
GET /v1/chats/{chatId}/turns/{turnId}/events?after={seq}
```

- `after`보다 큰 순번의 이벤트부터 보낸다. 생략하면 0(처음부터).
- 턴이 아직 진행 중이면 저장된 이벤트를 보낸 뒤 새 이벤트를 이어서 보내고, 종료 이벤트(`turn.end` 또는 `error`)를 보낸 뒤 응답을 닫는다.
- 턴 ID는 클라이언트가 만든 값이므로, 3.2의 응답을 한 줄도 못 받았어도 이 주소를 부를 수 있다. 서버가 요청을 받지 못했다면 `404 not_found`다(그때는 3.2를 같은 키로 다시 보낸다).

### 3.4 턴 상태 조회(스트리밍을 못 쓰는 클라이언트용)

```
GET /v1/chats/{chatId}/turns/{turnId}
```

```
200
{ "turnId": "…", "status": "streaming | completed | failed", "attempt": 1,
  "replyText": "…", "finishReason": "stop", "error": null }
```

`replyText`는 `completed`일 때만 들어 있다.

## 4. 스트림 형식

- 한 줄에 JSON 객체 하나, 줄 끝은 `\n`(NDJSON). 인코딩은 UTF-8.
- HTTP 청크 전송이다. 청크 경계와 줄 경계는 일치하지 않을 수 있으니 반드시 `\n`으로 잘라서 읽는다.

```json
{"v":1,"seq":1,"attempt":1,"type":"turn.start","data":{"chatId":"c1","turnId":"t1"}}
{"v":1,"seq":2,"attempt":1,"type":"text.delta","data":{"text":"오늘은 "}}
{"v":1,"seq":3,"attempt":1,"type":"tool.call","data":{"callId":"k1","name":"get_watch_progress"}}
{"v":1,"seq":4,"attempt":1,"type":"tool.result","data":{"callId":"k1","name":"get_watch_progress","ok":true}}
{"v":1,"seq":5,"attempt":1,"type":"text.delta","data":{"text":"3화까지 봤구나!"}}
{"v":1,"type":"heartbeat"}
{"v":1,"seq":6,"attempt":1,"type":"turn.end","data":{"finishReason":"stop","usage":{"inputTokens":412,"outputTokens":38}}}
```

### 4.1 공통 필드

| 필드 | 설명 |
|------|------|
| `v` | 프로토콜 버전. 지금은 1 |
| `seq` | 순번. `heartbeat`에는 없다 |
| `attempt` | 이 이벤트를 만든 시도 번호. `heartbeat`에는 없다 |
| `type` | 이벤트 종류 |
| `data` | 종류별 내용 |

### 4.2 이벤트 종류

| type | data | 뜻 | 화면에서 할 일 |
|------|------|----|----------------|
| `turn.start` | `chatId`, `turnId` | 생성 시작 | 입력 중 표시 |
| `text.delta` | `text` | 답의 다음 조각 | 말풍선 뒤에 붙인다 |
| `tool.call` | `callId`, `name` | 캐릭터가 정보를 찾는 중 | "기억을 떠올리는 중" 같은 표시(선택) |
| `tool.result` | `callId`, `name`, `ok` | 찾기 끝 | 표시 제거 |
| `turn.reset` | `reason` | 서버가 처음부터 다시 생성한다 | **지금까지 받은 말풍선 내용을 지운다** |
| `turn.end` | `finishReason`, `usage` | 정상 종료(마지막 이벤트) | 입력 중 표시 제거 |
| `error` | `code`, `message`, `retryable` | 실패 종료(마지막 이벤트) | 오류 표시, 5.4 참고 |
| `heartbeat` | 없음 | 연결 유지용. 저장되지 않는다 | 무시 |
| `ui` | `a2ui` | 화면에 띄울 구성 요소(4.3절) | A2UI 렌더러에 넘긴다. 렌더러가 없으면 무시 |

모르는 `type`은 무시한다. 종류는 v1 안에서 추가될 수 있다.

`finishReason`: `stop`(정상), `max_tokens`(길이 상한에서 잘림), `blocked`(안전 필터).

`tool.call`·`tool.result`에는 도구 인자와 결과를 싣지 않는다. 내부 식별자와 아직 안 본 회차 내용이 화면 쪽으로 새지 않게 하기 위해서다.

### 4.3 `ui` 이벤트

캐릭터가 다음 회차를 권할 때 글과 함께 "이어 보기" 카드를 내려보낸다. `data.a2ui`는 [A2UI v1.0](https://a2ui.org/specification/v1.0-a2ui/) 메시지의 배열이고, 순서대로 A2UI 렌더러에 넘기면 된다.

```json
{"v":1,"seq":5,"attempt":1,"type":"ui","data":{"a2ui":[{"version":"1.0","createSurface":{"surfaceId":"next-episode-t1-1","catalogId":"https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json","components":[{"id":"root","component":"Card","child":"body"},{"id":"body","component":"Column","children":["series","episode","watch"]},{"id":"series","component":"Text","text":{"@path":"/seriesTitle"},"variant":"caption"},{"id":"episode","component":"Text","text":{"@path":"/label"}},{"id":"watch","component":"Button","child":"watchLabel","variant":"primary","action":{"event":{"name":"watch_episode","context":{"seriesId":"rooftop-weather","episode":4}}}},{"id":"watchLabel","component":"Text","text":"이어 보기"}],"dataModel":{"seriesTitle":"옥탑방 기상청","label":"4화 · 전체 12화"}}}]}}
```

- 구성 요소는 A2UI 기본 카탈로그만 쓴다.
- 카드의 모양은 서버가 만든다. 모델이 쓴 글이 화면 구성에 들어가지 않는다.
- 버튼을 누르면 렌더러가 `watch_episode` 이벤트를 낸다. 앱은 `context`의 `seriesId`, `episode`로 재생 화면을 연다. 이 이벤트를 서버로 다시 보낼 필요는 없다.
- `surfaceId`에는 턴 ID와 시도 번호가 들어 있다. `turn.reset`을 받으면 앞선 시도가 띄운 카드를 지운다(5.2).
- 카드에는 아직 안 본 회차의 번호만 들어간다. 제목과 내용은 넣지 않는다.

## 5. 클라이언트가 지켜야 할 규칙

### 5.1 순번

- 마지막으로 처리한 순번 `lastSeq`를 기억한다.
- `seq <= lastSeq`인 이벤트는 버린다(다시 보내기·이어받기에서 겹칠 수 있다).
- 서버는 순번을 건너뛰지 않는다.

### 5.2 시도 번호

- 지금까지 본 가장 큰 `attempt`를 기억한다.
- 그보다 작은 `attempt`의 이벤트는 `lastSeq`만 올리고 내용은 버린다. 죽은 줄 알았던 서버가 뒤늦게 쓴 조각일 수 있다.
- `turn.reset`을 받으면 말풍선 내용과 앞선 시도가 띄운 `ui` 구성 요소를 지우고, 그 뒤 이벤트부터 다시 쌓는다.

### 5.3 연결이 끊겼을 때

다음 셋 중 하나면 끊긴 것이다.

- 종료 이벤트 없이 응답이 끝났다.
- 네트워크 오류가 났다.
- 25초 동안 한 줄도 오지 않았다. 서버는 10초마다 `heartbeat`를 보내므로, 이만큼 조용하면 연결만 열려 있고 반대쪽은 없는 것이다. 이때는 클라이언트가 연결을 끊는다.

1. 3.3을 `after=lastSeq`로 부른다.
2. 실패하면 간격을 두 배씩 늘리며(0.5초부터 최대 8초, 무작위 흔들림 포함) 최대 5번 다시 시도한다.
3. 그래도 안 되면 사용자에게 알리고 멈춘다. **간격 없이 반복하지 않는다.**

서버는 연결이 끊겨도 생성을 계속하고 저장한다. 그래서 늦게 다시 붙어도 답을 받을 수 있다.

### 5.4 오류

스트림이 시작되기 전의 오류는 HTTP 상태 코드와 JSON으로 온다.

```json
{ "error": { "code": "quota_exceeded", "message": "오늘 대화 횟수를 다 썼습니다." } }
```

| 상태 | code | 뜻 | 다시 시도 |
|------|------|----|-----------|
| 400 | `invalid_request` | 본문·키 형식 오류 | 고쳐서 보낸다 |
| 401 | `unauthenticated` | 토큰 없음·만료 | 토큰 갱신 후 같은 키로 |
| 403 | `entitlement_required` | 유료 구독이 필요한 캐릭터 | 구독 안내 |
| 404 | `not_found` | 채팅·턴이 없거나 내 것이 아님 | 안 함 |
| 409 | `idempotency_key_reused` | 같은 키에 다른 본문 | 새 키로 |
| 409 | `turn_in_progress` | 이 채팅의 앞선 턴이 아직 생성 중 | `Retry-After` 뒤 같은 키로 |
| 429 | `quota_exceeded` | 하루 대화 횟수 초과 | `Retry-After` 뒤(다음 날) |
| 429 | `token_budget_exceeded` | 하루 토큰 예산 초과 | `Retry-After` 뒤(다음 날) |
| 5xx | `internal` | 서버 오류 | 5.3의 간격 규칙으로 같은 키로 |

스트림 안의 `error` 이벤트는 그 턴이 실패로 끝났다는 뜻이다.

| code | 뜻 | `retryable` |
|------|----|-------------|
| `upstream_error` | LLM 호출 실패 | true |
| `attempts_exhausted` | 다시 생성하기를 상한까지 했는데도 실패 | true |
| `abandoned` | 생성이 멈춘 뒤 사용자가 다음 메시지를 보냄 | false |
| `internal` | 서버 오류 | true |

**실패한 턴은 같은 키로 다시 보내도 같은 실패가 재생된다.** `retryable: true`이면 사용자가 다시 보내기를 눌렀을 때 **새 키**로 보낸다. 실패한 턴은 하루 대화 횟수에서 빼 준다.

## 6. 서버가 보장하는 것

1. 클라이언트가 받은 이벤트는 모두 저장돼 있다. 그래서 `after=lastSeq`로 이어받으면 빠지는 이벤트가 없다.
2. 같은 키의 요청이 동시에 여러 개 와도 생성은 한 번이다.
3. 끊기지 않고 받은 답과, 끊겼다가 이어받아 조립한 답은 같다.
4. 생성하던 서버가 죽으면 일정 시간 뒤 다시 붙는 요청이 생성을 넘겨받는다. 이때 `turn.reset`이 오고 `attempt`가 늘어난다.
5. 채팅 하나에서 동시에 진행되는 턴은 하나다.

## 7. 버전

- 필드와 이벤트 종류의 추가는 v1 안에서 한다. 클라이언트는 모르는 필드와 종류를 무시해야 한다.
- 필드의 뜻을 바꾸거나 없애는 변경은 `v`를 올리고 경로도 `/v2`로 나눈다.
