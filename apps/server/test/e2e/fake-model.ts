import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A loopback OpenAI-compatible model server with scripted answers (what llama.cpp, Ollama or LM Studio expose), so
 * the end-to-end tests drive the real ModelGateway, AI SDK provider, engine loop and orchestrator without a network.
 *
 * Every request is turned into a ModelRequest and handed to the scenario's brain. A brain that returns nothing gets
 * the default: structured requests get the smallest valid answer for their schema ("nothing to report", the
 * learning loops' do-nothing answer); free-form requests get a short text.
 */

type OpenAiToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type OpenAiMessage = { role: "system" | "user" | "assistant" | "tool"; content?: string | null | { type: string; text?: string }[]; tool_calls?: OpenAiToolCall[]; tool_call_id?: string };

export interface ToolResultSeen {
  name: string;
  callId: string;
  args: Record<string, unknown>;
  content: string;
}

export interface ModelRequest {
  /** The model part of the ref ("agent" for fake:agent). */
  model: string;
  system: string;
  /** Text of the first user message (a task's goal, a chat message). */
  userText: string;
  /** Text of the last user message. */
  lastUserText: string;
  /** Provider tool names offered (TeamBot ids for provider-safe ids such as task_report). */
  tools: string[];
  /** JSON Schema of a structured request (response_format json_schema). */
  schema?: Record<string, unknown>;
  /** Agent name from the engine's system prompt ("You are <name>, <role>."). */
  agent?: string;
  /** Title of the task in a task run ("## Your task" section); undefined in chat runs. */
  taskTitle?: string;
  /** Tool calls already made in this conversation, with their results. */
  results: ToolResultSeen[];
  raw: Record<string, unknown>;
}

export interface Reply {
  text?: string;
  toolCalls?: { name: string; args: Record<string, unknown> }[];
  /** Structured answer (sent as the JSON text of the message). */
  json?: unknown;
  /** The response waits for this before it is sent (a model that is still thinking). */
  hold?: Promise<unknown>;
  /** Streamed requests get the text word by word, this many ms apart (a model that types); default all at once. */
  streamDelayMs?: number;
}

export type Brain = (req: ModelRequest) => Reply | undefined | Promise<Reply | undefined>;

export interface FakeModelServer {
  /** http://127.0.0.1:<port>/v1 */
  baseUrl: string;
  requests: ModelRequest[];
  embedCalls: number;
  setBrain(brain: Brain): void;
  close(): Promise<void>;
}

const text = (c: OpenAiMessage["content"]): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p.text ?? "").join("") : "");

export function parseRequest(body: Record<string, unknown>): ModelRequest {
  const messages = (body.messages as OpenAiMessage[] | undefined) ?? [];
  const system = messages.filter((m) => m.role === "system").map((m) => text(m.content)).join("\n\n");
  const users = messages.filter((m) => m.role === "user").map((m) => text(m.content));
  const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
  for (const m of messages) {
    for (const c of m.tool_calls ?? []) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(c.function.arguments || "{}") as Record<string, unknown>;
      } catch {
        args = {};
      }
      calls.set(c.id, { name: c.function.name, args });
    }
  }
  const results: ToolResultSeen[] = messages
    .filter((m) => m.role === "tool" && m.tool_call_id)
    .map((m) => {
      const call = calls.get(m.tool_call_id!);
      return { name: call?.name ?? "?", callId: m.tool_call_id!, args: call?.args ?? {}, content: text(m.content) };
    });
  const format = body.response_format as { type?: string; json_schema?: { schema?: Record<string, unknown> } } | undefined;
  const tools = ((body.tools as { function: { name: string } }[] | undefined) ?? []).map((t) => t.function.name);
  const agent = /You are (.+?), /.exec(system)?.[1];
  const taskTitle = /## Your task\nTitle: (.*)/.exec(system)?.[1];
  return {
    model: String(body.model ?? ""),
    system,
    userText: users[0] ?? "",
    lastUserText: users.at(-1) ?? "",
    tools,
    ...(format?.type === "json_schema" && format.json_schema?.schema ? { schema: format.json_schema.schema } : {}),
    ...(agent ? { agent } : {}),
    ...(taskTitle ? { taskTitle } : {}),
    results,
    raw: body,
  };
}

/** The smallest value a JSON Schema accepts: empty arrays, false, 0, the first enum value, "x" for strings. */
export function minimalInstance(schema: Record<string, unknown> | undefined, defs: Record<string, unknown> = {}): unknown {
  if (!schema) return {};
  const allDefs = { ...defs, ...((schema.$defs as Record<string, unknown>) ?? {}), ...((schema.definitions as Record<string, unknown>) ?? {}) };
  if (typeof schema.$ref === "string") {
    const target = allDefs[schema.$ref.split("/").pop() ?? ""] as Record<string, unknown> | undefined;
    return minimalInstance(target, allDefs);
  }
  if ("default" in schema) return schema.default;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  if ("const" in schema) return schema.const;
  const variants = (schema.anyOf ?? schema.oneOf) as Record<string, unknown>[] | undefined;
  if (variants?.length) return minimalInstance(variants[0], allDefs);
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type;
  switch (type) {
    case "object": {
      const props = (schema.properties as Record<string, Record<string, unknown>>) ?? {};
      const required = new Set((schema.required as string[]) ?? []);
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(props)) if (required.has(k)) out[k] = minimalInstance(v, allDefs);
      return out;
    }
    case "array": {
      const min = Number(schema.minItems ?? 0);
      return Array.from({ length: min }, () => minimalInstance(schema.items as Record<string, unknown>, allDefs));
    }
    case "string":
      return "x".repeat(Math.max(1, Number(schema.minLength ?? 1)));
    case "number":
    case "integer":
      return Number(schema.minimum ?? 0);
    case "boolean":
      return false;
    default:
      return {};
  }
}

/** Keys of a structured request's schema (what kind of answer the caller wants). */
export const schemaKeys = (req: ModelRequest): string[] => Object.keys((req.schema?.properties as Record<string, unknown>) ?? {});

/** Deterministic bag-of-words embedding: texts that share words are close. */
export function embedText(input: string, dims = 64): number[] {
  const v = new Array<number>(dims).fill(0);
  const words = input
    .toLowerCase()
    .replace(/^(query|passage):\s*/, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 2);
  for (const w of words) {
    const h = createHash("sha256").update(w).digest();
    v[h[0]! % dims]! += 1;
    v[h[1]! % dims]! += 0.5;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const part of req) raw += String(part);
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

let callSeq = 0;

function completion(model: string, reply: Reply, stream: boolean, res: ServerResponse): void {
  const content = reply.json !== undefined ? JSON.stringify(reply.json) : (reply.text ?? "");
  const toolCalls: OpenAiToolCall[] = (reply.toolCalls ?? []).map((c) => ({ id: `call_${++callSeq}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }));
  const finish = toolCalls.length ? "tool_calls" : "stop";
  const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
  if (!stream) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "cmpl", object: "chat.completion", created: 1, model, choices: [{ index: 0, message: { role: "assistant", content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }], usage }));
    return;
  }
  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({ id: "cmpl", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finishReason }] });
  const delay = reply.streamDelayMs ?? 0;
  const pieces = delay > 0 && content ? (content.match(/\S+\s*|\s+/g) ?? [content]) : [content];
  const frames: unknown[] = [chunk({ role: "assistant", ...(pieces[0] ? { content: pieces[0] } : {}) })];
  for (const piece of pieces.slice(1)) frames.push(chunk({ content: piece }));
  toolCalls.forEach((c, index) => frames.push(chunk({ tool_calls: [{ index, ...c }] })));
  frames.push(chunk({}, finish));
  frames.push({ id: "cmpl", object: "chat.completion.chunk", created: 1, model, choices: [], usage });
  res.writeHead(200, { "content-type": "text/event-stream" });
  const lines = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`);
  if (delay <= 0) {
    res.end(lines.join("") + "data: [DONE]\n\n");
    return;
  }
  void (async () => {
    for (const line of lines) {
      if (res.destroyed) return;
      res.write(line);
      await new Promise((r) => setTimeout(r, delay));
    }
    res.end("data: [DONE]\n\n");
  })();
}

export async function startFakeModel(initial?: Brain): Promise<FakeModelServer> {
  let brain: Brain = initial ?? (() => undefined);
  const requests: ModelRequest[] = [];
  const state = { embedCalls: 0 };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const body = await readJson(req);
      const path = (req.url ?? "").replace(/\?.*$/, "");
      if (path.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "agent", object: "model" }] }));
        return;
      }
      if (path.endsWith("/embeddings")) {
        state.embedCalls++;
        const input = Array.isArray(body.input) ? (body.input as string[]) : [String(body.input ?? "")];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: input.map((t, index) => ({ object: "embedding", index, embedding: embedText(t) })), model: body.model, usage: { prompt_tokens: input.length, total_tokens: input.length } }));
        return;
      }
      if (!path.endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      const parsed = parseRequest(body);
      requests.push(parsed);
      let reply: Reply | undefined;
      try {
        reply = await brain(parsed);
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `brain failed: ${err instanceof Error ? err.message : String(err)}` } }));
        return;
      }
      reply ??= parsed.schema ? { json: minimalInstance(parsed.schema) } : { text: "OK." };
      if (reply.hold) await reply.hold;
      completion(parsed.model, reply, body.stream === true, res);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    get embedCalls() {
      return state.embedCalls;
    },
    setBrain(b) {
      brain = b;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
