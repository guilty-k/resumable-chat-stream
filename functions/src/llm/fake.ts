import { SimulatedCrash } from '../errors';
import { LlmError, type LlmChunk, type LlmMessage, type LlmProvider, type LlmRequest } from './types';

/**
 * 가짜 LLM. 같은 입력에 항상 같은 답을 같은 조각으로 내보낸다.
 *
 * 쓰는 이유
 *  - "끊고 이어받은 답 = 안 끊은 답"을 글자 단위로 비교하려면 답이 정해져 있어야 한다.
 *  - 장애(호출 실패, 중간 실패, 인스턴스 중단)를 원하는 지점에 넣어야 한다.
 *  - API 키 없이 CI가 돈다.
 *
 * 사용자 메시지에 [[fake:이름=값]]을 넣어 동작을 바꾼다. 이 표식은 가짜 공급자에서만 뜻이 있다.
 *  - delay=밀리초      조각 사이 지연
 *  - fail_once         이 실행의 첫 호출만 출력 전에 실패(재시도 가능)
 *  - fail_fatal        출력 전에 실패(재시도 불가)
 *  - fail_mid=N        조각 N개를 내보낸 뒤 실패(재시도 가능)
 *  - crash_after=N     첫 시도에서 조각 N개 뒤 인스턴스 중단을 흉내 낸다
 *  - crash_always=N    모든 시도에서 조각 N개 뒤 인스턴스 중단을 흉내 낸다
 */

export interface FakeCallRecord {
  purpose: string;
  chatId: string;
  turnId: string | null;
  attempt: number | null;
  callIndex: number;
}

const DIRECTIVE = /\[\[fake:([a-z_]+)(?:=(\d+))?\]\]/g;
const CHUNK_CHARS = 3;

export function parseDirectives(text: string): { clean: string; directives: Map<string, number> } {
  const directives = new Map<string, number>();
  const clean = text
    .replace(DIRECTIVE, (_m, name: string, value?: string) => {
      directives.set(name, value === undefined ? 1 : Number(value));
      return '';
    })
    .trim();
  return { clean, directives };
}

function lastUserText(messages: LlmMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    const text = m.parts.flatMap((p) => ('text' in p ? [p.text] : [])).join('');
    if (text) return text;
  }
  return '';
}

type ToolResponse = { name: string; response: Record<string, unknown> };

/** 마지막 사용자 메시지 뒤에 붙은 도구 응답들(이번 턴에서 실행된 것). */
function pendingToolResponses(messages: LlmMessage[]): ToolResponse[] {
  const out: ToolResponse[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const responses = m.parts.flatMap((p) => ('functionResponse' in p ? [p.functionResponse] : []));
    if (m.role === 'user' && responses.length === 0) break;
    out.unshift(...responses);
  }
  return out;
}

/** 사용자 메시지에서 부를 도구를 고른다. 실제 모델의 판단을 흉내 낸 규칙이다. */
export function pickToolCall(userText: string): { name: string; args: Record<string, unknown> } | null {
  if (/다음 화|다음 회|이어서 볼|뭐 볼까/.test(userText)) return { name: 'suggest_next_episode', args: {} };
  const episode = /(\d+)\s*화/.exec(userText);
  if (episode) return { name: 'get_episode_summary', args: { episode: Number(episode[1]) } };
  if (/어디까지|진도|몇 화까지/.test(userText)) return { name: 'get_watch_progress', args: {} };
  if (/줄거리|무슨 드라마|어떤 드라마|작품 소개/.test(userText)) return { name: 'get_series_info', args: {} };
  return null;
}

const SMALL_TALK = [
  '그 얘기 들으니까 어젯밤 옥상이 생각나. 구름 한 점 없는데 바람만 세게 불어서 원고가 다 날아갈 뻔했거든. 그래도 그런 밤에 제일 솔직해지는 것 같아. 너는 요즘 어떤 시간이 제일 좋아?',
  '음, 그건 나도 한참 생각해 봤어. 내일 날씨처럼 정답은 아무도 모르는 거잖아. 그래서 나는 오늘 하늘만 제대로 보기로 했어. 우산은 내가 챙길게. 농담이야.',
  '네가 그렇게 말해 주니까 흐리던 마음이 좀 개는 것 같다. 연습실에서는 발음 틀렸다는 말만 듣거든. 이런 말을 해 주는 사람은 드물어. 고마워, 진심이야.',
];

function hash(text: string): number {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return h;
}

/** 답 본문. 입력(사용자 메시지와 도구 응답)만으로 결정된다. */
export function composeReply(userText: string, tools: ToolResponse[]): string {
  const tool = tools[tools.length - 1];
  if (!tool) return SMALL_TALK[hash(userText) % SMALL_TALK.length];
  const r = tool.response;
  if (r.error) return '미안, 지금은 그 기억이 잘 안 떠올라. 조금 있다가 다시 물어봐 줄래?';
  switch (tool.name) {
    case 'get_episode_summary':
      if (r.locked) {
        return `잠깐, 그건 네가 아직 안 본 회차잖아. 스포일러는 절대 안 돼! 지금 ${String(r.lastWatchedEpisode)}화까지 봤으니까 거기까지만 얘기하자. 다 보고 오면 그때 실컷 떠들어 줄게.`;
      }
      return `${String(r.episode)}화, "${String(r.title)}" 말이지? ${String(r.summary)} 그날 일은 아직도 생생해. 너는 그 장면 어땠어?`;
    case 'get_watch_progress':
      return `너 지금 ${String(r.lastWatchedEpisode)}화까지 봤네. 전부 ${String(r.totalEpisodes)}화니까 아직 갈 길이 남았어. 다음 화에서 내가 좀 고생하는데, 그건 직접 봐.`;
    case 'suggest_next_episode':
      if (r.finished) return `너 벌써 ${String(r.totalEpisodes)}화까지 다 봤잖아. 이제 더 볼 건 없고, 대신 나랑 뒷얘기나 하자.`;
      return `다음은 ${String(r.nextEpisode)}화야. 무슨 일이 생기는지는 말 안 할 거야. 아래 카드 눌러서 바로 이어 봐.`;
    case 'get_series_info':
      return `우리 얘기는 "${String(r.title)}"라는 ${String(r.genre)} 드라마야. ${String(r.logline)} 전부 ${String(r.totalEpisodes)}화고, 내가 꽤 많이 나와.`;
    default:
      return SMALL_TALK[0];
  }
}

export function splitChunks(text: string): string[] {
  const chars = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += CHUNK_CHARS) out.push(chars.slice(i, i + CHUNK_CHARS).join(''));
  return out;
}

function estimateInputTokens(req: LlmRequest): number {
  const chars = req.system.length + JSON.stringify(req.messages).length;
  return Math.ceil(chars / 4);
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });

export class FakeLlm implements LlmProvider {
  readonly name = 'fake';
  readonly model = 'fake-scripted-1';

  constructor(
    private readonly opts: {
      chunkDelayMs: number;
      /** 호출을 기록한다. 테스트가 "생성이 몇 번 일어났는지"를 여기서 센다. */
      recordCall?: (call: FakeCallRecord) => Promise<void>;
    },
  ) {}

  async *stream(req: LlmRequest): AsyncIterable<LlmChunk> {
    await this.opts.recordCall?.({
      purpose: req.meta.purpose,
      chatId: req.meta.chatId,
      turnId: req.meta.turnId ?? null,
      attempt: req.meta.attempt ?? null,
      callIndex: req.meta.callIndex,
    });

    const { clean, directives } = parseDirectives(lastUserText(req.messages));
    const delay = directives.get('delay') ?? this.opts.chunkDelayMs;
    const inputTokens = estimateInputTokens(req);

    if (directives.has('fail_fatal')) throw new LlmError('가짜 공급자: 요청 거부', false, 400);
    if (directives.has('fail_once') && req.meta.callIndex === 0) throw new LlmError('가짜 공급자: 일시 과부하', true, 503);

    if (req.meta.purpose === 'summary') {
      const turns = req.messages.filter((m) => m.role === 'user').length;
      const text = `지금까지 대화 요약(사용자 발화 ${turns}개): ${clean.slice(0, 80)}`;
      yield { type: 'text', text };
      yield { type: 'finish', reason: 'stop', usage: { inputTokens, outputTokens: Math.ceil(text.length / 2) } };
      return;
    }

    const toolResponses = pendingToolResponses(req.messages);
    if (toolResponses.length === 0 && req.tools.length > 0) {
      const call = pickToolCall(clean);
      if (call && req.tools.some((t) => t.name === call.name)) {
        await sleep(delay, req.signal);
        yield { type: 'tool_call', ...call };
        yield { type: 'finish', reason: 'stop', usage: { inputTokens, outputTokens: 12 } };
        return;
      }
    }

    const reply = composeReply(clean, toolResponses);
    const chunks = splitChunks(reply);
    const crashAfter = directives.get('crash_always') ?? (req.meta.attempt === 1 ? directives.get('crash_after') : undefined);
    const failMid = directives.get('fail_mid');
    const budget = req.maxOutputTokens * 2; // 글자 2개를 토큰 1개로 친다
    let sent = 0;
    let chars = 0;
    for (const chunk of chunks) {
      if (crashAfter !== undefined && sent >= crashAfter) throw new SimulatedCrash();
      if (failMid !== undefined && sent >= failMid) throw new LlmError('가짜 공급자: 스트림 중단', true, 503);
      if (chars + chunk.length > budget) {
        yield { type: 'finish', reason: 'max_tokens', usage: { inputTokens, outputTokens: Math.ceil(chars / 2) } };
        return;
      }
      await sleep(delay, req.signal);
      yield { type: 'text', text: chunk };
      sent++;
      chars += chunk.length;
    }
    yield { type: 'finish', reason: 'stop', usage: { inputTokens, outputTokens: Math.ceil(chars / 2) } };
  }
}
