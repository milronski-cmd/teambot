import { mkdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { Api, GrammyError } from "grammy";
import type { Message, Update } from "grammy/types";
import { newId, systemClock, type Clock, type Vault } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { getState, migrate, setState } from "../db.ts";
import { translator, type Translate } from "../i18n.ts";
import { consoleLogger, type AdapterOutbound, type Attachment, type GatewayAdapter, type InboundEnvelope, type Logger } from "../types.ts";
import { chunkText } from "./chunk.ts";

export const TELEGRAM_MAX_TEXT = 4096;
/** Bot API getFile limit. */
const DEFAULT_MAX_DOWNLOAD = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const INIT_TIMEOUT_MS = 20_000;

export interface TelegramConfig {
  /** Vault login holding the bot token from BotFather, in secret field `token`. */
  loginId: string;
  tokenField?: string;
  /** Only for tests or a self-hosted Bot API server. No trailing slash. */
  apiRoot?: string;
  /** Long-polling timeout in seconds (Telegram holds the request open this long). */
  pollTimeoutSec?: number;
  /** Paired owners get needs-you notifications (with approve/deny buttons) here. Default true. */
  takesNotifications?: boolean;
  maxDownloadBytes?: number;
  /** First retry delay when Telegram is unreachable at start (doubles up to a minute). Default 2000. */
  retryBaseMs?: number;
}

export interface TelegramAdapterDeps {
  vault: Pick<Vault, "getSecret">;
  db: Db;
  config: TelegramConfig;
  /** Where voice notes, photos and documents of paired senders are stored. */
  mediaDir: string;
  /** Test seam: a fake Bot API. Also used for file downloads. */
  fetch?: typeof fetch;
  /** Status texts the dashboard shows; default English. */
  t?: Translate;
  now?: Clock;
  log?: Logger;
}

type FileRef = { fileId: string; name: string; mime: string; size?: number };

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });

function filesOf(m: Message): FileRef[] {
  const out: FileRef[] = [];
  if (m.voice) out.push({ fileId: m.voice.file_id, name: "voice.ogg", mime: m.voice.mime_type ?? "audio/ogg", ...(m.voice.file_size ? { size: m.voice.file_size } : {}) });
  if (m.audio) out.push({ fileId: m.audio.file_id, name: m.audio.file_name ?? "audio", mime: m.audio.mime_type ?? "audio/mpeg", ...(m.audio.file_size ? { size: m.audio.file_size } : {}) });
  if (m.video_note) out.push({ fileId: m.video_note.file_id, name: "video-note.mp4", mime: "video/mp4", ...(m.video_note.file_size ? { size: m.video_note.file_size } : {}) });
  const photo = m.photo?.at(-1);
  if (photo) out.push({ fileId: photo.file_id, name: "photo.jpg", mime: "image/jpeg", ...(photo.file_size ? { size: photo.file_size } : {}) });
  if (m.document) out.push({ fileId: m.document.file_id, name: m.document.file_name ?? "document", mime: m.document.mime_type ?? "application/octet-stream", ...(m.document.file_size ? { size: m.document.file_size } : {}) });
  return out;
}

const safeExt = (name: string): string => {
  const ext = extname(name).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : "";
};

/**
 * Telegram over the Bot API with grammY, long polling. Private chats only; messages from bots are ignored (no
 * bot-to-bot loops). The update offset is persisted before an update is handled, so a crash never makes the gateway
 * process the same message twice (at most once is the right trade-off for chat: a duplicate costs a model run).
 * Text is sent as plain text: no Markdown parse mode, so model output can never fail on escaping.
 */
export function createTelegramAdapter(deps: TelegramAdapterDeps): GatewayAdapter {
  const log = deps.log ?? consoleLogger;
  const t = deps.t ?? translator(() => "en");
  const now = deps.now ?? systemClock;
  migrate(deps.db);
  const apiRoot = deps.config.apiRoot ?? "https://api.telegram.org";
  const fetchFn = deps.fetch ?? fetch;
  const maxDownload = deps.config.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD;
  let api: Api | undefined;
  let token = "";
  let username: string | undefined;
  let abort = new AbortController();
  let loop: Promise<void> | undefined;
  let state: "stopped" | "running" | "error" = "stopped";
  let lastError: string | undefined;

  async function call<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        const retryAfter = err instanceof GrammyError && err.error_code === 429 ? err.parameters.retry_after : undefined;
        if (retryAfter === undefined || attempt >= 3 || retryAfter > 60) throw err;
        await sleep(retryAfter * 1000, abort.signal);
      }
    }
  }

  async function download(files: FileRef[]): Promise<Attachment[]> {
    const out: Attachment[] = [];
    for (const f of files) {
      if (f.size !== undefined && f.size > maxDownload) continue;
      try {
        const file = await call(() => api!.getFile(f.fileId));
        if (!file.file_path) continue;
        const res = await fetchFn(`${apiRoot}/file/bot${token}/${file.file_path}`, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]) });
        if (!res.ok) throw new Error(`file download HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > maxDownload) continue;
        await mkdir(deps.mediaDir, { recursive: true });
        const path = join(deps.mediaDir, `${newId("att")}${safeExt(f.name) || safeExt(file.file_path)}`);
        await writeFile(path, buf);
        out.push({ name: f.name, mime: f.mime, path });
      } catch (err) {
        log.warn("telegram: attachment download failed", { error: err instanceof Error ? err.message.replaceAll(token, "***") : "unknown" });
      }
    }
    return out;
  }

  function envelopeOf(u: Update): InboundEnvelope | undefined {
    if (u.message) {
      const m = u.message;
      if (m.chat.type !== "private" || !m.from || m.from.is_bot) return undefined;
      const files = filesOf(m);
      const displayName = [m.from.first_name, m.from.last_name].filter(Boolean).join(" ") || m.from.username;
      return {
        message: {
          id: newId("inb"),
          channel: "telegram",
          senderId: String(m.from.id),
          paired: false,
          text: m.text ?? m.caption ?? "",
          attachments: [],
          at: new Date(m.date * 1000).toISOString(),
        },
        replyTo: String(m.chat.id),
        ...(displayName ? { displayName } : {}),
        ...(files.length ? { loadAttachments: () => download(files) } : {}),
      };
    }
    if (u.callback_query) {
      const cq = u.callback_query;
      const ack = async (text?: string) => {
        await call(() => api!.answerCallbackQuery(cq.id, text ? { text: text.slice(0, 200) } : {})).catch(() => undefined);
      };
      const chat = cq.message?.chat;
      if ((chat && chat.type !== "private") || cq.from.is_bot || !cq.data?.startsWith("a:")) {
        void ack();
        return undefined;
      }
      return {
        message: { id: newId("inb"), channel: "telegram", senderId: String(cq.from.id), paired: false, text: "", attachments: [], at: now().toISOString() },
        replyTo: String(chat?.id ?? cq.from.id),
        action: { token: cq.data.slice(2), ack },
      };
    }
    return undefined;
  }

  async function poll(botId: number, onInbound: (env: InboundEnvelope) => Promise<void>): Promise<void> {
    const key = `telegram:${botId}:offset`;
    let offset = Number(getState(deps.db, key) ?? 0);
    let backoff = 1000;
    const signal = abort.signal;
    while (!signal.aborted) {
      let updates: Update[];
      try {
        updates = await api!.getUpdates({ offset, timeout: deps.config.pollTimeoutSec ?? 30, allowed_updates: ["message", "callback_query"] }, signal as never);
        backoff = 1000;
      } catch (err) {
        if (signal.aborted) break;
        if (err instanceof GrammyError && (err.error_code === 401 || err.error_code === 404)) {
          state = "error";
          lastError = t("telegram.error", { error: err.description });
          log.error("telegram: bot token rejected; adapter stopped");
          return;
        }
        const conflict = err instanceof GrammyError && err.error_code === 409;
        if (conflict) log.warn("telegram: another process polls this bot; retrying");
        await sleep(conflict ? 10_000 : backoff, signal);
        backoff = Math.min(backoff * 2, 60_000);
        continue;
      }
      for (const u of updates) {
        if (u.update_id < offset) continue;
        offset = u.update_id + 1;
        setState(deps.db, key, String(offset));
        const env = envelopeOf(u);
        if (!env) continue;
        try {
          await onInbound(env);
        } catch (err) {
          log.error("telegram: inbound handler failed", { error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
  }

  return {
    kind: "telegram",
    supportsActions: true,
    repliesToUnknown: true,
    takesNotifications: deps.config.takesNotifications ?? true,

    pairingLink: (code) => (username ? `https://t.me/${username}?start=${code}` : undefined),

    async start(onInbound) {
      if (state === "running") return;
      const secret = await deps.vault.getSecret(deps.config.loginId);
      token = secret?.[deps.config.tokenField ?? "token"] ?? "";
      if (!token) {
        state = "error";
        lastError = t("telegram.noToken", { loginId: deps.config.loginId });
        throw new Error(lastError);
      }
      api = new Api(token, { apiRoot, fetch: fetchFn as never });
      abort = new AbortController();
      const signal = abort.signal;
      const init = async () => {
        const limit = () => AbortSignal.any([signal, AbortSignal.timeout(INIT_TIMEOUT_MS)]) as never;
        const me = await api!.getMe(limit());
        username = me.username;
        await api!.deleteWebhook(undefined, limit());
        state = "running";
        lastError = undefined;
        return me.id;
      };
      const rejected = (err: unknown) => err instanceof GrammyError && (err.error_code === 401 || err.error_code === 404);
      try {
        loop = poll(await init(), onInbound);
      } catch (err) {
        state = "error";
        if (rejected(err)) {
          lastError = t("telegram.error", { error: (err as GrammyError).description });
          throw new Error(lastError);
        }
        lastError = t("telegram.unreachable");
        log.warn("telegram: not reachable at start; retrying in the background");
        loop = (async () => {
          let backoff = deps.config.retryBaseMs ?? 2000;
          while (!signal.aborted) {
            await sleep(backoff, signal);
            if (signal.aborted) return;
            try {
              return await poll(await init(), onInbound);
            } catch (e) {
              if (rejected(e)) {
                lastError = t("telegram.error", { error: (e as GrammyError).description });
                return;
              }
              backoff = Math.min(backoff * 2, 60_000);
            }
          }
        })();
      }
    },

    async stop() {
      abort.abort();
      await loop;
      loop = undefined;
      state = "stopped";
    },

    async send(m: AdapterOutbound) {
      if (!api) throw new Error("telegram adapter not started");
      const chunks = chunkText(m.text, TELEGRAM_MAX_TEXT);
      if (!chunks.length && m.buttons.length) chunks.push("…");
      let ref: string | undefined;
      for (const [i, chunk] of chunks.entries()) {
        const last = i === chunks.length - 1;
        const sent = await call(() =>
          api!.sendMessage(m.to, chunk, {
            link_preview_options: { is_disabled: true },
            ...(m.priority === "low" ? { disable_notification: true } : {}),
            ...(last && m.buttons.length
              ? { reply_markup: { inline_keyboard: m.buttons.map((b) => [{ text: b.label.slice(0, 64), callback_data: `a:${b.token}` }]) } }
              : {}),
          }),
        );
        ref = String(sent.message_id);
      }
      return ref ? { ref } : {};
    },

    async closeActions(to, ref, text) {
      if (!api) return;
      try {
        await call(() => api!.editMessageText(to, Number(ref), chunkText(text, TELEGRAM_MAX_TEXT).at(-1) ?? "…", { reply_markup: { inline_keyboard: [] } }));
      } catch (err) {
        if (err instanceof GrammyError && /not modified|not found/i.test(err.description)) return;
        throw err;
      }
    },

    status: () => (lastError ? { state, error: lastError } : { state }),
  };
}
