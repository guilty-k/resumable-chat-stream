// 스트림 프로토콜 v1 클라이언트(docs/stream-protocol.md 5절의 규칙을 그대로 구현).
// CLI, 데모, 통합 테스트가 함께 쓴다. 의존성 없이 Node 22의 fetch만 쓴다.

/** 응답 본문을 줄 단위 JSON으로 읽는다. 청크 경계와 줄 경계가 달라도 된다. */
export async function* readNdjson(response) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) yield JSON.parse(line);
    }
  }
  // 줄바꿈 없이 끝난 꼬리는 잘린 줄이므로 버린다. 이어받기에서 다시 받는다.
}

export class ApiError extends Error {
  constructor(status, code, message, retryAfterSec) {
    super(`${status} ${code}: ${message}`);
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

async function toApiError(res) {
  let body;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  const retryAfter = res.headers.get('retry-after');
  return new ApiError(res.status, body?.error?.code ?? 'unknown', body?.error?.message ?? res.statusText, retryAfter ? Number(retryAfter) : undefined);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 클라이언트가 턴 하나에 대해 기억하는 상태. */
export function newTurnState() {
  return { lastSeq: 0, attempt: 0, text: '', ui: [], events: [], done: false, finishReason: null, error: null, usage: null, resets: 0 };
}

/** 이벤트 하나를 상태에 반영한다. 화면에 반영해야 하는 이벤트면 true. */
export function applyEvent(state, ev) {
  if (ev.type === 'heartbeat') return false;
  if (ev.seq <= state.lastSeq) return false; // 이미 처리한 이벤트
  state.lastSeq = ev.seq;
  if (ev.attempt < state.attempt) return false; // 물러난 예전 실행이 뒤늦게 쓴 조각
  state.attempt = ev.attempt;
  state.events.push(ev);
  switch (ev.type) {
    case 'turn.reset':
      state.text = '';
      state.ui = []; // 앞선 시도가 띄운 화면 구성 요소도 함께 버린다
      state.resets++;
      break;
    case 'ui':
      if (Array.isArray(ev.data?.a2ui)) state.ui.push(...ev.data.a2ui);
      break;
    case 'text.delta':
      state.text += ev.data.text;
      break;
    case 'turn.end':
      state.done = true;
      state.finishReason = ev.data.finishReason;
      state.usage = ev.data.usage;
      break;
    case 'error':
      state.done = true;
      state.error = ev.data;
      break;
    default:
      break; // 모르는 종류는 무시한다
  }
  return true;
}

/**
 * 메시지를 보내고 답을 끝까지 받는다. 중간에 끊기면 마지막 순번 뒤부터 이어받는다.
 *
 * @param {object} o
 * @param {string} o.baseUrl   예: http://127.0.0.1:5001/demo-resumable-chat/us-central1/api
 * @param {string} o.token     Firebase ID 토큰
 * @param {string} o.chatId
 * @param {string} o.turnId    멱등성 키(메시지마다 새로 만든다)
 * @param {string} o.text
 * @param {(ev: object, state: object) => void} [o.onEvent]
 * @param {(ev: object, state: object) => boolean} [o.dropWhen]  true를 돌려주면 그 이벤트 직후 연결을 끊는다(장애 주입용)
 * @param {number} [o.maxReconnects]  연속 실패 허용 횟수
 * @param {number} [o.baseDelayMs]
 * @param {number} [o.idleTimeoutMs]  이 시간 동안 한 줄도(heartbeat 포함) 안 오면 끊긴 것으로 본다
 * @param {typeof fetch} [o.fetch]    테스트용 주입
 */
export async function sendTurn(o) {
  const state = newTurnState();
  const stats = { connections: 0, drops: 0, reconnects: 0, idleTimeouts: 0 };
  const maxReconnects = o.maxReconnects ?? 5;
  const baseDelayMs = o.baseDelayMs ?? 500;
  const idleTimeoutMs = o.idleTimeoutMs ?? 25_000;
  const doFetch = o.fetch ?? fetch;
  const headers = { Authorization: `Bearer ${o.token}` };
  const turnUrl = `${o.baseUrl}/v1/chats/${o.chatId}/turns`;
  let accepted = false; // 서버가 이 턴을 받았다고 확인됐는가
  let failures = 0;

  while (!state.done) {
    const controller = new AbortController();
    let progressed = false;
    // 연결은 살아 있는데 아무것도 오지 않는 경우(서버가 죽었는데 연결이 안 닫힘)를 잡는다.
    let idleTimer;
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        stats.idleTimeouts++;
        controller.abort();
      }, idleTimeoutMs);
    };
    try {
      stats.connections++;
      armIdle();
      const res = accepted
        ? await doFetch(`${turnUrl}/${o.turnId}/events?after=${state.lastSeq}`, { headers, signal: controller.signal })
        : await doFetch(turnUrl, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': o.turnId },
            body: JSON.stringify({ text: o.text }),
            signal: controller.signal,
          });
      if (res.status !== 200) {
        const err = await toApiError(res);
        if (res.status >= 500) throw err; // 아래에서 간격을 두고 같은 키로 다시 시도한다
        throw Object.assign(err, { fatal: true });
      }
      accepted = true;
      for await (const ev of readNdjson(res)) {
        armIdle();
        if (!applyEvent(state, ev)) continue;
        progressed = true;
        o.onEvent?.(ev, state);
        if (state.done) break;
        if (o.dropWhen?.(ev, state)) {
          stats.drops++;
          controller.abort();
          break;
        }
      }
      if (state.done) break;
      // 종료 이벤트 없이 응답이 끝났다 = 끊겼다.
    } catch (e) {
      if (e?.fatal) throw e;
      if (e?.name !== 'AbortError' && !(e instanceof ApiError) && !isNetworkError(e)) throw e;
    } finally {
      clearTimeout(idleTimer);
      controller.abort();
    }

    // 다시 붙는다. 진전이 있었으면 바로, 없었으면 간격을 늘려 가며.
    stats.reconnects++;
    if (progressed) {
      failures = 0;
      continue;
    }
    failures++;
    if (failures > maxReconnects) throw new Error(`다시 연결하지 못했습니다(${failures - 1}번 시도).`);
    const delay = Math.min(baseDelayMs * 2 ** (failures - 1), 8000);
    await sleep(delay / 2 + Math.random() * (delay / 2));
  }
  return { ...state, ...stats };
}

function isNetworkError(e) {
  return e instanceof TypeError || ['ECONNRESET', 'ECONNREFUSED', 'UND_ERR_SOCKET', 'ERR_STREAM_PREMATURE_CLOSE'].includes(e?.code ?? e?.cause?.code);
}

/** 채팅을 만든다. */
export async function createChat({ baseUrl, token, characterId }) {
  const res = await fetch(`${baseUrl}/v1/chats`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ characterId }),
  });
  if (res.status !== 201) throw await toApiError(res);
  return res.json();
}

/** Auth 에뮬레이터에 익명 사용자를 만들고 ID 토큰을 받는다(로컬 전용). */
export async function emulatorSignUp(authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9099') {
  const res = await fetch(`http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ returnSecureToken: true }),
  });
  if (!res.ok) throw new Error(`Auth 에뮬레이터 가입 실패: ${res.status}`);
  const body = await res.json();
  return { uid: body.localId, token: body.idToken };
}

export function defaultBaseUrl(project = process.env.GCLOUD_PROJECT ?? 'demo-resumable-chat') {
  return `http://127.0.0.1:5001/${project}/us-central1/api`;
}
