import { FieldValue } from 'firebase-admin/firestore';
import { config, type Plan } from '../config';
import { FencedError, SimulatedCrash } from '../errors';
import { db } from '../firebase';
import { buildSystemPrompt } from '../llm/prompt';
import { LlmError, type LlmFinishReason, type LlmMessage, type LlmProvider } from '../llm/types';
import { logEvent } from '../obs/log';
import { buildTurnLog, type TurnLog } from '../obs/turn-log';
import { executeTool, TOOL_DECLARATIONS, type CatalogRepo } from '../tools';
import { buildNextEpisodeCard } from '../ui/next-episode-card';
import type { CharacterDoc, ChatDoc, SeriesDoc, StreamEvent, SummaryDoc, TurnDoc, TurnErrorCode, TurnMetrics, Usage } from '../types';
import { EventWriter } from './event-writer';
import { startLease } from './lease';
import { chatRef, summaryRef, turnRef } from './refs';
import { writeFailureState, writeFinishedOutbox } from './turn-state';

export interface RunParams {
  uid: string;
  chatId: string;
  turnId: string;
  attempt: number;
  startSeq: number;
  runId: string;
  userText: string;
  plan: Plan;
  /** 저장된 이벤트를 연결된 클라이언트로 넘긴다. 연결이 끊겨 있어도 불린다. */
  deliver: (e: StreamEvent) => void;
}

export interface RunDeps {
  llm: LlmProvider;
  repo: CatalogRepo;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function loadContext(chatId: string): Promise<{ chat: ChatDoc; system: string; history: LlmMessage[] }> {
  const chatSnap = await chatRef(chatId).get();
  const chat = chatSnap.data() as ChatDoc;
  const [characterSnap, seriesSnap, summarySnap, turnsSnap] = await Promise.all([
    db().doc(`characters/${chat.characterId}`).get(),
    db().doc(`series/${chat.seriesId}`).get(),
    summaryRef(chatId).get(),
    // 완료된 턴에만 order가 있으므로 실패·진행 중인 턴은 걸러진다.
    chatRef(chatId).collection('turns').orderBy('order', 'desc').limit(config.historyTurns).get(),
  ]);
  const history: LlmMessage[] = [];
  for (const doc of turnsSnap.docs.reverse()) {
    const t = doc.data() as TurnDoc;
    history.push({ role: 'user', parts: [{ text: t.userText }] }, { role: 'model', parts: [{ text: t.replyText ?? '' }] });
  }
  const system = buildSystemPrompt({
    character: characterSnap.data() as CharacterDoc,
    series: seriesSnap.data() as SeriesDoc,
    summary: (summarySnap.data() as SummaryDoc | undefined)?.text,
  });
  return { chat, system, history };
}

/**
 * 턴 하나의 답을 생성한다. 요청 핸들러 안에서 돌지만 클라이언트 연결과는 수명이 다르다.
 * 연결이 끊겨도 끝까지 생성해서 저장하고, 끝나면 턴을 완료 또는 실패로 닫는다.
 *
 * 던지는 경우는 둘뿐이다.
 *  - FencedError: 다른 요청이 생성을 넘겨받았다. 호출한 쪽은 종료 이벤트 없이 응답을 닫는다.
 *  - SimulatedCrash: 테스트용 인스턴스 중단. 아무 정리도 하지 않는다.
 */
export async function runTurn(p: RunParams, deps: RunDeps): Promise<void> {
  const startedAt = Date.now();
  const chat = chatRef(p.chatId);
  const turn = turnRef(p.chatId, p.turnId);
  const abort = new AbortController();
  const writer = new EventWriter({
    chat,
    turn,
    runId: p.runId,
    attempt: p.attempt,
    startSeq: p.startSeq,
    deliver: p.deliver,
    onFailure: (e) => abort.abort(e),
  });
  const lease = startLease({ turn, runId: p.runId, onLost: (e) => abort.abort(e) });

  const counters = { llmCalls: 0, llmRetries: 0, toolCalls: 0 };
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let replyText = '';
  let finishReason: LlmFinishReason = 'stop';

  const metrics = (): TurnMetrics => ({
    ttftMs: writer.firstTextAt === null ? null : writer.firstTextAt - startedAt,
    durationMs: Date.now() - startedAt,
    ...counters,
    eventCount: writer.eventCount,
  });
  const logFinished = (status: TurnLog['status'], extra: { finishReason?: string; errorCode?: string; upstreamStatus?: number; errorMessage?: string } = {}) => {
    const log = buildTurnLog({
      uid: p.uid,
      chatId: p.chatId,
      turnId: p.turnId,
      attempt: p.attempt,
      status,
      plan: p.plan,
      provider: deps.llm.name,
      model: deps.llm.model,
      promptVersion: config.promptVersion,
      usage,
      metrics: metrics(),
      userChars: p.userText.length,
      replyChars: replyText.length,
      ...extra,
    });
    logEvent('turn_finished', { ...log }, status === 'failed' ? 'warn' : 'info');
  };

  try {
    // LLM을 부르기 전에 지금도 내가 소유자인지 확인하고 임대를 새로 건다(lease.ts의 confirm 설명).
    // 이미 넘겨받혔으면 여기서 FencedError가 나고, 아무것도 쓰거나 부르지 않은 채 물러난다.
    const [ctx] = await Promise.all([loadContext(p.chatId), lease.confirm()]);

    if (p.attempt === 1) writer.push('turn.start', { chatId: p.chatId, turnId: p.turnId });
    else writer.push('turn.reset', { reason: 'lease_expired' });

    const messages: LlmMessage[] = [...ctx.history, { role: 'user', parts: [{ text: p.userText }] }];

    for (let round = 0; ; round++) {
      // 마지막 라운드에는 도구를 주지 않는다. 도구만 계속 부르며 끝나지 않는 일을 막는다.
      const tools = round < config.maxToolRounds ? TOOL_DECLARATIONS : [];
      let roundText = '';
      const calls: { name: string; args: Record<string, unknown>; thoughtSignature?: string }[] = [];

      for (let tryNo = 0; ; tryNo++) {
        let emitted = false;
        try {
          const stream = deps.llm.stream({
            system: ctx.system,
            messages,
            tools,
            maxOutputTokens: config.maxOutputTokens,
            signal: abort.signal,
            meta: { purpose: 'chat', chatId: p.chatId, turnId: p.turnId, attempt: p.attempt, callIndex: counters.llmCalls++ },
          });
          for await (const chunk of stream) {
            if (abort.signal.aborted) throw abort.signal.reason;
            if (chunk.type === 'text') {
              emitted = true;
              roundText += chunk.text;
              writer.text(chunk.text);
            } else if (chunk.type === 'tool_call') {
              emitted = true;
              calls.push({ name: chunk.name, args: chunk.args, thoughtSignature: chunk.thoughtSignature });
            } else {
              finishReason = chunk.reason;
              usage.inputTokens += chunk.usage.inputTokens;
              usage.outputTokens += chunk.usage.outputTokens;
            }
          }
          break;
        } catch (e) {
          // 아직 아무것도 내보내지 않았을 때만 다시 부른다. 일부를 내보낸 뒤 다시 부르면 답이 섞인다.
          const canRetry = e instanceof LlmError && e.retryable && !emitted && tryNo < config.upstreamRetries && !abort.signal.aborted;
          if (!canRetry) throw e;
          counters.llmRetries++;
          await sleep(config.upstreamBackoffMs * 2 ** tryNo * (0.5 + Math.random()));
        }
      }

      replyText += roundText;
      if (calls.length === 0 || tools.length === 0) break;

      messages.push({ role: 'model', parts: [...(roundText ? [{ text: roundText }] : []), ...calls.map((c) => ({ functionCall: { name: c.name, args: c.args }, thoughtSignature: c.thoughtSignature }))] });
      const responses: LlmMessage['parts'] = [];
      for (const [i, call] of calls.entries()) {
        const callId = `${round + 1}-${i + 1}`;
        writer.push('tool.call', { callId, name: call.name });
        const outcome = await executeTool({ uid: p.uid, seriesId: ctx.chat.seriesId, repo: deps.repo }, call);
        writer.push('tool.result', { callId, name: call.name, ok: outcome.ok });
        if (outcome.card) writer.push('ui', { a2ui: buildNextEpisodeCard({ ...outcome.card, turnId: p.turnId, attempt: p.attempt }) });
        responses.push({ functionResponse: { name: call.name, response: outcome.response } });
        counters.toolCalls++;
      }
      messages.push({ role: 'user', parts: responses });
    }

    // 닫기 전에 임대 연장을 멈춘다. 연장과 종료가 같은 문서를 두고 서로 기다리는 일을 막는다(lease.ts).
    await lease.stop();
    await writer.finish('turn.end', { finishReason, usage }, (tx, { chatData, turnData }) => {
      const order = chatData.turnCount + 1;
      writeFinishedOutbox(tx, { turn, uid: turnData.uid, usageDay: turnData.usageDay, status: 'completed', order, usage });
      tx.update(turn, { status: 'completed', order, replyText, finishReason, usage, metrics: metrics(), completedAt: FieldValue.serverTimestamp() });
      tx.update(chat, { turnCount: order, activeTurnId: chatData.activeTurnId === p.turnId ? null : chatData.activeTurnId });
    });
    logFinished('completed', { finishReason });
  } catch (e) {
    await lease.stop();
    if (e instanceof SimulatedCrash) {
      writer.abandon();
      throw e;
    }
    const fenced = e instanceof FencedError ? e : abort.signal.reason instanceof FencedError ? abort.signal.reason : null;
    if (fenced) {
      writer.abandon();
      logFinished('fenced');
      throw fenced;
    }

    const code: TurnErrorCode = e instanceof LlmError ? 'upstream_error' : 'internal';
    const retryable = e instanceof LlmError ? e.retryable : true;
    const message = code === 'upstream_error' ? '답을 만드는 중 문제가 생겼습니다.' : '서버 오류가 발생했습니다.';
    try {
      await writer.finish('error', { code, message, retryable }, (tx, { turnData, chatData }) => {
        // 종료 이벤트는 finish가 쓴다. 여기서는 상태·환급만 쓴다.
        writeFailureState(tx, { chat, chatData, turn, turnId: p.turnId, turnData, code, message, extra: { usage, metrics: metrics() } });
      });
    } catch (closeError) {
      if (closeError instanceof FencedError) {
        logFinished('fenced');
        throw closeError;
      }
      // 실패로 닫는 것조차 실패했다. 임대가 만료되면 다음 요청이 처리한다.
      logEvent('turn_close_failed', { chatId: p.chatId, turnId: p.turnId, message: String(closeError) }, 'error');
    }
    logFinished('failed', { errorCode: code, upstreamStatus: e instanceof LlmError ? e.status : undefined, errorMessage: String(e) });
  } finally {
    await lease.stop();
  }
}
