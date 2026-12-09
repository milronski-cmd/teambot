// Design adapted from OpenMausBot src/state/live-reply.ts (Apache-2.0, Copyright Milind Soni and OpenMausBot
// contributors), which adapts T3 Code's chat timeline and text-delta coalescing (MIT, Copyright (c) 2026 T3 Tools Inc.).
// Replies stream per message id outside React state, so a delta re-renders only the transcript showing that thread,
// and a streamed reply stays drawn until the saved message with the same id, or of the same run, is in the transcript.
import type { TeamBotEvent } from "@teambot/contracts";

export interface LiveReply {
  messageId: string;
  runId: string;
  agentId?: string;
  text: string;
  /** The run finished; the saved message is on its way. */
  done: boolean;
  /** Deltas were lost across a reconnect: the text is incomplete until the saved message replaces it. */
  gapped: boolean;
}

const EMPTY: readonly LiveReply[] = [];
const MAX_TRACKED = 2000;

export class LiveReplies {
  private byThread = new Map<string, readonly LiveReply[]>();
  private runThread = new Map<string, string>();
  private listeners = new Map<string, Set<() => void>>();
  private saved = new Set<string>();
  private gapActive = false;
  private startedSinceGap = new Set<string>();

  /** Links a run to its thread (from the chat response or a run.started event). */
  bindRun(runId: string, threadId: string): void {
    this.runThread.set(runId, threadId);
    if (this.runThread.size > MAX_TRACKED) this.runThread.delete(this.runThread.keys().next().value!);
  }

  note(e: TeamBotEvent): void {
    switch (e.type) {
      case "run.started":
        if (e.data.threadId) this.bindRun(e.data.id, e.data.threadId);
        if (this.gapActive) {
          this.startedSinceGap.add(e.data.id);
          if (this.startedSinceGap.size > MAX_TRACKED) this.startedSinceGap.delete(this.startedSinceGap.values().next().value!);
        }
        return;
      case "run.text": {
        const runId = e.runId;
        const threadId = runId ? this.runThread.get(runId) : undefined;
        if (!runId || !threadId || this.saved.has(e.data.messageId)) return;
        const items = this.byThread.get(threadId) ?? EMPTY;
        const at = items.findIndex((i) => i.messageId === e.data.messageId);
        if (at < 0) {
          if (this.gapActive && !this.startedSinceGap.has(runId)) return;
          const item: LiveReply = { messageId: e.data.messageId, runId, text: e.data.delta, done: false, gapped: false };
          if (e.agentId) item.agentId = e.agentId;
          this.put(threadId, [...items, item]);
          return;
        }
        const cur = items[at]!;
        if (cur.gapped || cur.done) return;
        this.put(threadId, items.map((i, n) => (n === at ? { ...i, text: i.text + e.data.delta } : i)));
        return;
      }
      case "run.finished": {
        const threadId = this.runThread.get(e.data.id) ?? e.data.threadId;
        this.runThread.delete(e.data.id);
        this.startedSinceGap.delete(e.data.id);
        if (!threadId) return;
        const items = this.byThread.get(threadId) ?? EMPTY;
        if (items.some((i) => i.runId === e.data.id && !i.done)) {
          this.put(threadId, items.map((i) => (i.runId === e.data.id ? { ...i, done: true } : i)));
        }
        return;
      }
      case "message.created":
        this.settle(e.data.threadId, e.data.id, e.data.runId);
        return;
      default:
        return;
    }
  }

  /**
   * The saved message replaced the streamed one. The engine streams under a message id per model step while the
   * thread saves the run's answer under its own id, so a saved message also replaces everything its run streamed.
   */
  settle(threadId: string, messageId: string, runId?: string): void {
    this.saved.add(messageId);
    if (this.saved.size > MAX_TRACKED) this.saved.delete(this.saved.values().next().value!);
    const items = this.byThread.get(threadId);
    const replaced = (i: LiveReply) => i.messageId === messageId || (runId !== undefined && i.runId === runId);
    if (items?.some(replaced)) this.put(threadId, items.filter((i) => !replaced(i)));
  }

  /** Stream reconnected without the deltas it missed. */
  gap(): void {
    this.gapActive = true;
    this.startedSinceGap.clear();
    for (const [threadId, items] of this.byThread) {
      if (items.some((i) => !i.done)) this.put(threadId, items.map((i) => (i.done ? i : { ...i, gapped: true })));
    }
  }

  replies(threadId: string | undefined): readonly LiveReply[] {
    return (threadId && this.byThread.get(threadId)) || EMPTY;
  }

  subscribe(threadId: string, fn: () => void): () => void {
    const set = this.listeners.get(threadId) ?? new Set();
    set.add(fn);
    this.listeners.set(threadId, set);
    return () => {
      set.delete(fn);
      if (!set.size) this.listeners.delete(threadId);
    };
  }

  private put(threadId: string, items: readonly LiveReply[]): void {
    if (items.length) this.byThread.set(threadId, items);
    else this.byThread.delete(threadId);
    for (const fn of Array.from(this.listeners.get(threadId) ?? [])) fn();
  }
}
