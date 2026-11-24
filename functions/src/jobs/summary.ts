import { FieldValue } from 'firebase-admin/firestore';
import { config } from '../config';
import { chatRef, summaryRef } from '../core/refs';
import { db } from '../firebase';
import { buildSummaryPrompt } from '../llm/prompt';
import type { LlmProvider } from '../llm/types';
import { logEvent } from '../obs/log';
import type { CharacterDoc, ChatDoc, SummaryDoc, TurnDoc } from '../types';

export interface SummaryTask {
  chatId: string;
  /** 이 순서의 턴까지 요약한다. */
  uptoOrder: number;
}

/** 이번에 끝난 턴이 요약 주기에 걸리면 큐에 넣을 작업을 돌려준다. */
export function summaryTaskFor(chatId: string, order: number | undefined): SummaryTask | null {
  if (!order || order % config.summaryEveryTurns !== 0) return null;
  return { chatId, uptoOrder: order };
}

/** 같은 작업이 두 번 큐에 들어가지 않게 하는 작업 ID. */
export const summaryTaskId = (task: SummaryTask) => `summary-${task.chatId}-${task.uptoOrder}`;

/**
 * 긴 대화의 앞부분을 요약해 요약 문서에 저장한다. 다음 턴부터 시스템 프롬프트에 들어간다.
 *
 * 작업 큐는 같은 작업을 두 번 이상 전달할 수 있으므로, 이미 그 지점까지 요약돼 있으면 LLM을 부르지 않고 끝낸다.
 * 저장은 요약 문서만 읽고 쓴다. 채팅 문서는 요청 경로가 쓰는 문서라서 여기서는 읽기만 하고 잠금을 걸지 않는다.
 */
export async function summarizeChat(task: SummaryTask, llm: LlmProvider): Promise<'updated' | 'skipped'> {
  const chat = chatRef(task.chatId);
  const summary = summaryRef(task.chatId);
  const [chatSnap, summarySnap] = await Promise.all([chat.get(), summary.get()]);
  const chatData = chatSnap.data() as ChatDoc | undefined;
  if (!chatData) return 'skipped';
  const before = summarySnap.data() as SummaryDoc | undefined;
  const from = before?.uptoOrder ?? 0;
  if (from >= task.uptoOrder) return 'skipped';

  const [characterSnap, turnsSnap] = await Promise.all([
    db().doc(`characters/${chatData.characterId}`).get(),
    chat.collection('turns').where('order', '>', from).where('order', '<=', task.uptoOrder).orderBy('order').get(),
  ]);
  const character = characterSnap.data() as CharacterDoc;
  const transcript = turnsSnap.docs
    .map((d) => d.data() as TurnDoc)
    .map((t) => `사용자: ${t.userText}\n${character.name}: ${t.replyText ?? ''}`)
    .join('\n');
  const input = [before ? `이전 요약: ${before.text}` : null, transcript].filter(Boolean).join('\n\n');

  let text = '';
  let usage = { inputTokens: 0, outputTokens: 0 };
  const stream = llm.stream({
    system: buildSummaryPrompt(character.name),
    messages: [{ role: 'user', parts: [{ text: input }] }],
    tools: [],
    maxOutputTokens: config.maxOutputTokens,
    meta: { purpose: 'summary', chatId: task.chatId, callIndex: 0 },
  });
  for await (const chunk of stream) {
    if (chunk.type === 'text') text += chunk.text;
    else if (chunk.type === 'finish') usage = chunk.usage;
  }

  const result = await db().runTransaction(async (tx) => {
    const now = (await tx.get(summary)).data() as SummaryDoc | undefined;
    // LLM을 부르는 사이에 다른 전달이 먼저 끝냈으면 덮어쓰지 않는다.
    if ((now?.uptoOrder ?? 0) >= task.uptoOrder) return 'skipped' as const;
    tx.set(summary, { text, uptoOrder: task.uptoOrder, updatedAt: FieldValue.serverTimestamp() });
    return 'updated' as const;
  });
  logEvent('summary_finished', { chatId: task.chatId, uptoOrder: task.uptoOrder, result, turns: turnsSnap.size, provider: llm.name, model: llm.model, ...usage });
  return result;
}
