import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, nowIso, type Approval, type Login, type Message, type Vault } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { afterAll } from "vitest";
import type { Logger } from "../src/types.ts";

export const quietLog: Logger = { info: () => {}, warn: () => {}, error: () => {} };

const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A temp dir that is removed after the tests of the file that imports this module (each test file gets its own). */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tb-gateway-"));
  made.push(dir);
  return dir;
}

export function fakeVault(secrets: Record<string, Record<string, string>> = {}): Vault & { secrets: Map<string, Record<string, string>> } {
  const map = new Map(Object.entries(secrets));
  const logins = new Map<string, Login>();
  return {
    secrets: map,
    logins: () => [...logins.values()],
    upsertLogin: (l) => {
      logins.set(l.id, l);
      return l;
    },
    setSecret: async (id, s) => void map.set(id, s),
    getSecret: async (id) => map.get(id),
    removeLogin: async (id) => void map.delete(id),
  };
}

export function memoryBus(db = Db.memory()) {
  return { db, bus: new EventLog(db) };
}

export function approval(over: Partial<Approval> = {}): Approval {
  return {
    id: newId("apr"),
    agentId: "agt_seo",
    kind: "tool-call",
    title: "Publish page /pricing",
    explanation: "The SEO agent wants to publish the rewritten pricing page.",
    payload: {},
    status: "pending",
    createdAt: nowIso(),
    ...over,
  };
}

export function agentMessage(threadId: string, text: string): Message {
  return { id: newId("msg"), threadId, role: "agent", agentId: "agt_cos", text, cards: [], at: nowIso() };
}

export async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}

type Json = Record<string, unknown>;

/**
 * In-process fake of the Telegram Bot API, served through grammY's `fetch` option: no network. Records every call;
 * getUpdates long-polls until an update is queued or 50 ms pass.
 */
export function fakeTelegram(token = "123:SECRET") {
  const queue: Json[] = [];
  const calls: { method: string; body: Json }[] = [];
  const files = new Map<string, { path: string; data: Buffer }>();
  let nextUpdate = 1;
  let nextMessage = 500;
  let wake: (() => void) | undefined;
  let failGetUpdates: { code: number; description: string } | undefined;

  const reply = (result: unknown, status = 200) =>
    new Response(JSON.stringify(status === 200 ? { ok: true, result } : result), { status, headers: { "content-type": "application/json" } });

  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const fileMatch = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname);
    if (fileMatch) {
      const f = [...files.values()].find((x) => x.path === fileMatch[2]);
      return fileMatch[1] === token && f ? new Response(new Uint8Array(f.data)) : new Response("not found", { status: 404 });
    }
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname);
    if (!m) return new Response("bad", { status: 404 });
    if (m[1] !== token) return reply({ ok: false, error_code: 401, description: "Unauthorized" }, 401);
    const method = m[2]!;
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Json;
    calls.push({ method, body });
    switch (method) {
      case "getMe":
        return reply({ id: 999, is_bot: true, first_name: "TeamBot", username: "teambot_test_bot" });
      case "deleteWebhook":
      case "answerCallbackQuery":
        return reply(true);
      case "getUpdates": {
        if (failGetUpdates) return reply({ ok: false, error_code: failGetUpdates.code, description: failGetUpdates.description }, failGetUpdates.code);
        const offset = Number(body.offset ?? 0);
        const ready = () => queue.filter((u) => Number(u.update_id) >= offset);
        if (!ready().length) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 50);
            wake = () => {
              clearTimeout(t);
              resolve();
            };
            init?.signal?.addEventListener("abort", () => {
              clearTimeout(t);
              resolve();
            });
          });
        }
        if (init?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
        return reply(ready());
      }
      case "sendMessage":
        return reply({ message_id: nextMessage++, date: Math.floor(Date.now() / 1000), chat: { id: Number(body.chat_id), type: "private" }, text: body.text });
      case "editMessageText":
        return reply(true);
      case "getFile": {
        const f = files.get(String(body.file_id));
        return f ? reply({ file_id: body.file_id, file_unique_id: "u", file_size: f.data.length, file_path: f.path }) : reply({ ok: false, error_code: 400, description: "file not found" }, 400);
      }
      default:
        return reply({ ok: false, error_code: 404, description: `fake: ${method} not implemented` }, 404);
    }
  }) as typeof fetch;

  const push = (u: Json) => {
    queue.push({ update_id: nextUpdate++, ...u });
    wake?.();
  };

  return {
    token,
    fetch: fetchFn,
    calls,
    sent: () => calls.filter((c) => c.method === "sendMessage").map((c) => c.body),
    addFile: (fileId: string, path: string, data: Buffer) => files.set(fileId, { path, data }),
    failUpdates: (f: { code: number; description: string } | undefined) => (failGetUpdates = f),
    text(fromId: number, text: string, extra: Json = {}) {
      push({
        message: {
          message_id: nextMessage++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: fromId, type: "private", first_name: "Ronnie" },
          from: { id: fromId, is_bot: false, first_name: "Ronnie" },
          text,
          ...extra,
        },
      });
    },
    raw: push,
    press(fromId: number, data: string, messageId = 1) {
      push({
        callback_query: {
          id: `cq${nextUpdate}`,
          from: { id: fromId, is_bot: false, first_name: "Ronnie" },
          chat_instance: "x",
          data,
          message: { message_id: messageId, date: 0, chat: { id: fromId, type: "private", first_name: "Ronnie" } },
        },
      });
    },
  };
}
