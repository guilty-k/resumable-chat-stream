import { FieldValue, type DocumentReference, type Transaction } from 'firebase-admin/firestore';
import { config } from '../config';
import { FencedError, isAlreadyExists } from '../errors';
import { db } from '../firebase';
import type { ChatDoc, EventType, StreamEvent, TurnDoc } from '../types';
import { eventRef, toWire } from './refs';

type Pending = { type: EventType; data: Record<string, unknown> };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const MAX_SEQ_RETRIES = 3;

/**
 * 한 번의 생성 실행이 내보내는 이벤트를 저장하고, 저장된 것만 연결된 클라이언트로 넘긴다.
 *
 * 순서가 "저장 → 전달"인 이유: 클라이언트가 본 이벤트는 반드시 저장돼 있어야
 * after=lastSeq 이어받기에서 빠지는 이벤트가 없다.
 *
 * text.delta는 토큰마다 쓰지 않고 묶는다. 앞선 쓰기가 끝날 때까지 들어온 조각은
 * 다음 쓰기에 합쳐지므로, 저장이 느려지면 묶음이 커질 뿐 밀리지 않는다.
 */
export class EventWriter {
  private seq: number;
  private queue: Pending[] = [];
  private textBuf = '';
  private pump: Promise<void> | null = null;
  private lastCommitAt = 0;
  private textFlushedOnce = false;
  private forceFlush = false;
  private closed = false;
  private failure: unknown;
  /** 첫 text.delta가 저장된 시각. 첫 토큰까지 걸린 시간을 재는 데 쓴다. */
  firstTextAt: number | null = null;
  eventCount = 0;

  constructor(
    private readonly p: {
      chat: DocumentReference;
      turn: DocumentReference;
      runId: string;
      attempt: number;
      startSeq: number;
      deliver: (e: StreamEvent) => void;
      /** 저장에 실패했을 때(임대 상실 포함) 생성을 멈추게 한다. */
      onFailure: (e: unknown) => void;
    },
  ) {
    this.seq = p.startSeq;
  }

  push(type: EventType, data: Record<string, unknown>): void {
    this.throwIfFailed();
    if (this.closed) return;
    this.absorbText();
    this.queue.push({ type, data });
    this.kick();
  }

  text(chunk: string): void {
    this.throwIfFailed();
    if (!chunk || this.closed) return;
    this.textBuf += chunk;
    this.kick();
  }

  /** 쌓인 것을 모두 저장할 때까지 기다린다. */
  async flush(): Promise<void> {
    this.forceFlush = true;
    try {
      while (!this.failure && (this.pump || this.queue.length > 0 || this.textBuf)) {
        this.kick();
        await this.pump;
      }
    } finally {
      this.forceFlush = false;
    }
    this.throwIfFailed();
  }

  /**
   * 종료 이벤트를 턴 상태 변경과 한 트랜잭션으로 쓴다.
   * 이벤트만 쓰이고 상태가 안 바뀌거나 그 반대가 되는 일이 없게 한다.
   */
  async finish(
    type: 'turn.end' | 'error',
    data: Record<string, unknown>,
    apply: (tx: Transaction, s: { turnData: TurnDoc; chatData: ChatDoc }) => void,
  ): Promise<void> {
    if (type === 'turn.end') await this.flush();
    else await this.flush().catch(() => undefined); // 실패로 닫을 때는 남은 조각 저장이 안 돼도 닫는다
    this.closed = true;

    for (let tries = 0; ; tries++) {
      const seq = this.seq;
      try {
        await db().runTransaction(async (tx) => {
          const [turnSnap, chatSnap] = await Promise.all([tx.get(this.p.turn), tx.get(this.p.chat)]);
          const turnData = turnSnap.data() as TurnDoc | undefined;
          const chatData = chatSnap.data() as ChatDoc | undefined;
          if (!turnData || !chatData) throw new Error('턴 또는 채팅 문서가 없다');
          if (turnData.leaseOwner !== this.p.runId || turnData.status !== 'streaming') throw new FencedError('종료 시점에 소유자가 아님');
          tx.create(eventRef(this.p.turn, seq), { seq, attempt: this.p.attempt, type, data, at: FieldValue.serverTimestamp() });
          apply(tx, { turnData, chatData });
        });
        this.seq = seq + 1;
        this.eventCount++;
        this.p.deliver({ v: 1, seq, attempt: this.p.attempt, type, data });
        return;
      } catch (e) {
        if (!isAlreadyExists(e) || tries >= MAX_SEQ_RETRIES) throw e;
        await this.resyncOrFence();
      }
    }
  }

  /** 아무것도 더 쓰지 않는다(임대를 잃었거나 인스턴스 중단을 흉내 낼 때). */
  abandon(): void {
    this.closed = true;
    this.queue = [];
    this.textBuf = '';
  }

  private throwIfFailed(): void {
    if (this.failure) throw this.failure;
  }

  private absorbText(): void {
    if (!this.textBuf) return;
    const last = this.queue[this.queue.length - 1];
    if (last?.type === 'text.delta') last.data.text = String(last.data.text) + this.textBuf;
    else this.queue.push({ type: 'text.delta', data: { text: this.textBuf } });
    this.textBuf = '';
    this.textFlushedOnce = true;
  }

  private kick(): void {
    if (this.closed || this.pump || this.failure) return;
    this.pump = this.run()
      .catch((e) => {
        this.failure = e;
        this.p.onFailure(e);
      })
      .finally(() => {
        this.pump = null;
        if (this.queue.length > 0 || this.textBuf) this.kick();
      });
  }

  /** 글자만 쌓여 있을 때 얼마나 더 모을지. 첫 조각은 바로 내보낸다. */
  private textHoldMs(): number {
    if (this.forceFlush || !this.textFlushedOnce || this.textBuf.length >= config.flushChars) return 0;
    return Math.max(0, this.lastCommitAt + config.flushIntervalMs - Date.now());
  }

  private async run(): Promise<void> {
    for (;;) {
      if (this.closed) return;
      if (this.queue.length === 0 && this.textBuf) {
        const wait = this.textHoldMs();
        if (wait > 0) {
          await sleep(Math.min(wait, 20));
          continue;
        }
      }
      this.absorbText();
      if (this.queue.length === 0) return;
      const items = this.queue.splice(0);
      const events = await this.commit(items);
      this.lastCommitAt = Date.now();
      for (const e of events) {
        if (e.type === 'text.delta' && this.firstTextAt === null) this.firstTextAt = this.lastCommitAt;
        this.eventCount++;
        this.p.deliver(e);
      }
    }
  }

  private async commit(items: Pending[]): Promise<StreamEvent[]> {
    for (let tries = 0; ; tries++) {
      const events = items.map((it, i): StreamEvent => ({ v: 1, seq: this.seq + i, attempt: this.p.attempt, type: it.type, data: it.data }));
      const batch = db().batch();
      for (const e of events) {
        // create()는 문서가 이미 있으면 실패한다. 같은 순번을 두 실행이 쓰는 일을 막는다.
        batch.create(eventRef(this.p.turn, e.seq), { seq: e.seq, attempt: e.attempt, type: e.type, data: e.data, at: FieldValue.serverTimestamp() });
      }
      try {
        await batch.commit();
        this.seq += events.length;
        return events;
      } catch (e) {
        if (!isAlreadyExists(e) || tries >= MAX_SEQ_RETRIES) throw e;
        await this.resyncOrFence();
      }
    }
  }

  /**
   * 순번이 이미 쓰여 있었다. 내가 아직 소유자면(멈췄다 깨어난 예전 실행이 끼어든 경우) 다음 순번으로 옮기고,
   * 소유자가 아니면 내가 그 예전 실행이므로 물러난다.
   *
   * 옮길 때는 끼어든 이벤트를 내 클라이언트에도 먼저 보낸다. 나는 내가 쓴 이벤트만 전달하므로,
   * 그러지 않으면 내게 붙은 연결만 그 순번을 못 받아 "순번은 건너뛰지 않는다"는 약속이 깨진다.
   */
  private async resyncOrFence(): Promise<void> {
    const [turnSnap, foreign] = await Promise.all([this.p.turn.get(), this.p.turn.collection('events').where('seq', '>=', this.seq).orderBy('seq').get()]);
    if (turnSnap.get('leaseOwner') !== this.p.runId || turnSnap.get('status') !== 'streaming') throw new FencedError('순번 충돌');
    for (const doc of foreign.docs) {
      const event = toWire(doc.data());
      this.p.deliver(event);
      this.seq = event.seq + 1;
    }
  }
}
