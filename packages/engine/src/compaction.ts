import type { ChatMessage, ChatPart } from "@teambot/contracts";
import { stableStringify } from "./util.ts";

const SHORT_TEXT_CHARS = 2000;
const ELIDE_MIN_CHARS = 200;
const DROPPED_NOTE = "[engine] Earlier parts of this conversation were left out to fit the context window.";

function partSize(p: ChatPart): number {
  switch (p.type) {
    case "text":
      return p.text.length;
    case "image":
      return 1000;
    case "tool-call":
      return p.toolId.length + stableStringify(p.input).length;
    case "tool-result":
      return typeof p.output === "string" ? p.output.length : stableStringify(p.output).length;
  }
}

export function messagesSize(messages: ChatMessage[]): number {
  let n = 0;
  for (const m of messages) for (const p of m.parts) n += partSize(p);
  return n;
}

export interface CompactOptions {
  maxChars: number;
  /** Tool messages at the end that are never elided. */
  keepRecentToolResults: number;
  /** Index of the current run's first message (its input): it and later messages are never dropped wholesale. */
  inputIndex: number;
}

/**
 * Fits the messages for one model call into a character budget without a model call, in four passes that stop as
 * soon as the budget is met: (1) elide old tool outputs (the call stays, so the model can call again), (2) shorten
 * long texts of older messages, (3) drop the oldest history, (4) drop the oldest turns of the current run after its
 * input. Tool calls and their results are always kept or dropped together. The stored transcript is not changed.
 */
export function compactMessages(input: ChatMessage[], opts: CompactOptions): { messages: ChatMessage[]; compacted: boolean } {
  let size = messagesSize(input);
  if (size <= opts.maxChars) return { messages: input, compacted: false };
  const messages = input.map((m) => ({ role: m.role, parts: [...m.parts] }));
  let inputIndex = Math.min(Math.max(0, opts.inputIndex), messages.length - 1);

  const toolIdx = messages.flatMap((m, i) => (m.role === "tool" ? [i] : []));
  const protectedTools = new Set(toolIdx.slice(Math.max(0, toolIdx.length - opts.keepRecentToolResults)));
  for (const i of toolIdx) {
    if (size <= opts.maxChars) break;
    if (protectedTools.has(i)) continue;
    const m = messages[i] as ChatMessage;
    m.parts = m.parts.map((p) => {
      if (p.type !== "tool-result") return p;
      const n = partSize(p);
      if (n < ELIDE_MIN_CHARS) return p;
      const output = `[elided: earlier output of ${p.toolId}, ${n} characters. Call the tool again if you need it.]`;
      size -= n - output.length;
      return { ...p, output };
    });
  }

  const recentFrom = Math.max(inputIndex + 1, messages.length - 2 * Math.max(1, opts.keepRecentToolResults));
  for (let i = 0; i < recentFrom && size > opts.maxChars; i++) {
    if (i === inputIndex) continue;
    const m = messages[i] as ChatMessage;
    m.parts = m.parts.map((p) => {
      if (p.type !== "text" || p.text.length <= SHORT_TEXT_CHARS) return p;
      const text = `${p.text.slice(0, SHORT_TEXT_CHARS)}\n…[shortened from ${p.text.length} characters]`;
      size -= p.text.length - text.length;
      return { ...p, text };
    });
  }

  let dropped = false;
  const dropAt = (i: number) => {
    do {
      const [m] = messages.splice(i, 1);
      if (m) size -= messagesSize([m]);
      if (i < inputIndex) inputIndex--;
    } while (i < messages.length && messages[i]?.role === "tool" && i !== inputIndex);
    dropped = true;
  };
  while (size > opts.maxChars && inputIndex > 0) dropAt(0);
  const keepTail = 2 * Math.max(1, opts.keepRecentToolResults);
  while (size > opts.maxChars && messages.length - (inputIndex + 1) > keepTail) dropAt(inputIndex + 1);

  if (dropped) {
    const first = messages[inputIndex];
    if (first) messages[inputIndex] = { role: first.role, parts: [{ type: "text", text: DROPPED_NOTE }, ...first.parts] };
  }
  return { messages, compacted: true };
}

/** Drops tool calls without a result and results without a call (a run that ended mid-step), and empty messages. */
export function sanitizeTranscript(messages: ChatMessage[]): ChatMessage[] {
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type === "tool-call") calls.add(p.callId);
      if (p.type === "tool-result") results.add(p.callId);
    }
  }
  return messages
    .map((m) => ({
      role: m.role,
      parts: m.parts.filter((p) => (p.type === "tool-call" ? results.has(p.callId) : p.type === "tool-result" ? calls.has(p.callId) : true)),
    }))
    .filter((m) => m.parts.length > 0);
}
