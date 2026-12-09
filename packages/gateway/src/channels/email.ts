import { mkdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { simpleParser } from "mailparser";
import { newId, systemClock, type Clock, type Vault } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { deleteState, getState, migrate, setState } from "../db.ts";
import type { Translate } from "../i18n.ts";
import { consoleLogger, type AdapterOutbound, type Attachment, type GatewayAdapter, type InboundEnvelope, type Logger } from "../types.ts";

export interface EmailConfig {
  /** Our own address (From of outgoing mail). Mail from this address is ignored. */
  address: string;
  smtp: { host: string; port: number; secure?: boolean; loginId: string };
  /** Without imap the adapter only sends. */
  imap?: { host: string; port: number; secure?: boolean; loginId: string; mailbox?: string; pollSeconds?: number };
  /**
   * The From header of mail can be forged. By default a sender only counts as known when the receiving server's
   * Authentication-Results header says dmarc=pass (or dkim=pass for the From domain). Default true.
   */
  requireAuthenticatedSender?: boolean;
  /** When set, only an Authentication-Results header from this server (authserv-id) is trusted. */
  authServId?: string;
  /** Needs-you notifications also go here (text only: no approve/deny by e-mail). Default false. */
  takesNotifications?: boolean;
}

export interface OutgoingMail {
  from: string;
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
}

/** Seam over nodemailer. */
export interface MailTransport {
  sendMail(mail: OutgoingMail): Promise<{ messageId?: string }>;
  close?(): void;
}

/** Seam over imapflow: one connection per poll. */
export interface Mailbox {
  /** Oversized messages come back with an empty source, so they are marked seen without being downloaded. */
  fetchUnseen(limit: number): Promise<{ uid: number; source: Buffer }[]>;
  markSeen(uids: number[]): Promise<void>;
  close(): Promise<void>;
}

export interface EmailAdapterDeps {
  vault: Pick<Vault, "getSecret">;
  db: Db;
  config: EmailConfig;
  mediaDir: string;
  t: Translate;
  /** Test seams; default nodemailer SMTP and imapflow IMAP with credentials from the vault. */
  transport?: MailTransport;
  openMailbox?: () => Promise<Mailbox>;
  now?: Clock;
  log?: Logger;
}

const MAX_SOURCE_BYTES = 15 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_PER_POLL = 20;

async function credentials(vault: Pick<Vault, "getSecret">, loginId: string, t: Translate): Promise<{ user: string; pass: string }> {
  const s = await vault.getSecret(loginId);
  const user = s?.user ?? s?.username ?? "";
  const pass = s?.pass ?? s?.password ?? "";
  if (!user || !pass) throw new Error(t("email.noCredentials", { loginId }));
  return { user, pass };
}

export async function nodemailerTransport(vault: Pick<Vault, "getSecret">, smtp: EmailConfig["smtp"], t: Translate): Promise<MailTransport> {
  const { createTransport } = await import("nodemailer");
  const auth = await credentials(vault, smtp.loginId, t);
  const tx = createTransport({ host: smtp.host, port: smtp.port, secure: smtp.secure ?? smtp.port === 465, auth });
  return {
    async sendMail(mail) {
      const info = await tx.sendMail(mail);
      return info.messageId ? { messageId: info.messageId } : {};
    },
    close: () => tx.close(),
  };
}

export async function imapflowMailbox(vault: Pick<Vault, "getSecret">, imap: NonNullable<EmailConfig["imap"]>, t: Translate): Promise<Mailbox> {
  const { ImapFlow } = await import("imapflow");
  const auth = await credentials(vault, imap.loginId, t);
  const client = new ImapFlow({ host: imap.host, port: imap.port, secure: imap.secure ?? imap.port === 993, auth, logger: false });
  await client.connect();
  const mailbox = imap.mailbox ?? "INBOX";
  return {
    async fetchUnseen(limit) {
      const lock = await client.getMailboxLock(mailbox);
      try {
        const uids = ((await client.search({ seen: false }, { uid: true })) || []).slice(0, limit);
        if (!uids.length) return [];
        const sized = await client.fetchAll(uids, { uid: true, size: true }, { uid: true });
        const small = sized.filter((m) => (m.size ?? 0) <= MAX_SOURCE_BYTES).map((m) => m.uid);
        const big = sized.filter((m) => (m.size ?? 0) > MAX_SOURCE_BYTES).map((m) => ({ uid: m.uid, source: Buffer.alloc(0) }));
        const full = small.length ? await client.fetchAll(small, { uid: true, source: true }, { uid: true }) : [];
        return [...full.filter((m) => m.source).map((m) => ({ uid: m.uid, source: m.source! })), ...big];
      } finally {
        lock.release();
      }
    },
    async markSeen(uids) {
      if (!uids.length) return;
      const lock = await client.getMailboxLock(mailbox);
      try {
        await client.messageFlagsAdd(uids, ["\\Seen"], { uid: true });
      } finally {
        lock.release();
      }
    },
    close: () => client.logout(),
  };
}

/**
 * Whether the topmost Authentication-Results header (the one our receiving server added) vouches for the From
 * domain. Later headers can be planted by the sender and are ignored.
 */
export function senderAuthenticated(headerValue: string | undefined, fromDomain: string, authServId?: string): boolean {
  if (!headerValue || !fromDomain) return false;
  const v = headerValue.replace(/\s+/g, " ").trim();
  if (authServId && v.split(/[;\s]/)[0]?.toLowerCase() !== authServId.toLowerCase()) return false;
  const domain = fromDomain.toLowerCase();
  const aligned = (d: string) => {
    const x = d.toLowerCase().replace(/[">]/g, "");
    return domain === x || domain.endsWith(`.${x}`);
  };
  for (const part of v.split(";").map((p) => p.trim())) {
    const dmarc = /^dmarc=pass\b/i.test(part);
    const dkim = /^dkim=pass\b/i.test(part);
    if (!dmarc && !dkim) continue;
    const d = dmarc ? /header\.from=([^\s;]+)/i.exec(part)?.[1] : /header\.d=([^\s;]+)/i.exec(part)?.[1];
    if (dmarc && (!d || aligned(d))) return true;
    if (dkim && d && aligned(d)) return true;
  }
  return false;
}

/** Drops the quoted history under a reply, so the agent sees only what the person wrote. */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (/^\s*(On|Op) .+(wrote|schreef[^:]*):\s*$/i.test(line) || /^-{2,}\s*(Original Message|Oorspronkelijk bericht)/i.test(line)) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  return out.join("\n").trim();
}

interface ParsedInbound {
  from: string;
  subject: string;
  messageId?: string;
  text: string;
  authenticated: boolean;
  automated: boolean;
  attachments: { filename?: string; contentType: string; content: Buffer; size: number }[];
}

export async function parseInbound(source: Buffer, cfg: Pick<EmailConfig, "authServId">): Promise<ParsedInbound | undefined> {
  const parsed = await simpleParser(source);
  const from = parsed.from?.value[0]?.address?.toLowerCase();
  if (!from) return undefined;
  const header = (name: string) => parsed.headerLines.find((h) => h.key === name)?.line.replace(/^[^:]+:\s*/, "");
  const auto = header("auto-submitted");
  const precedence = header("precedence")?.toLowerCase() ?? "";
  return {
    from,
    subject: parsed.subject ?? "",
    ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
    text: stripQuoted(parsed.text ?? ""),
    authenticated: senderAuthenticated(header("authentication-results"), from.split("@")[1] ?? "", cfg.authServId),
    automated: (!!auto && auto.toLowerCase() !== "no") || /bulk|list|junk/.test(precedence) || !!header("list-id"),
    attachments: parsed.attachments.map((a) => ({ ...(a.filename ? { filename: a.filename } : {}), contentType: a.contentType, content: a.content, size: a.size })),
  };
}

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

/**
 * E-mail channel: SMTP out (nodemailer), IMAP poll in (imapflow). Never answers unknown senders (no backscatter,
 * no replies to forged From addresses), ignores automated mail (auto-replies, lists) so two bots cannot loop.
 * Messages are marked seen before they are handled: at most once.
 */
export function createEmailAdapter(deps: EmailAdapterDeps): GatewayAdapter {
  const log = deps.log ?? consoleLogger;
  const now = deps.now ?? systemClock;
  migrate(deps.db);
  const cfg = deps.config;
  const own = cfg.address.toLowerCase();
  let transport = deps.transport;
  let abort = new AbortController();
  let loop: Promise<void> | undefined;
  let state: "stopped" | "running" | "error" = "stopped";
  let lastError: string | undefined;

  /**
   * Threading state (subject, Message-ID) comes only from verified mail and is kept only for paired senders: a forged
   * From must not set the subject of our replies, and strangers must not grow the state table.
   */
  const pairedSender = (address: string): boolean =>
    !!deps.db.get("SELECT 1 FROM gateway_senders WHERE channel = 'email' AND sender_id = ? AND revoked = 0", [address]);

  async function saveAttachments(list: ParsedInbound["attachments"]): Promise<Attachment[]> {
    const out: Attachment[] = [];
    for (const a of list.slice(0, 10)) {
      if (a.size > MAX_ATTACHMENT_BYTES) continue;
      const name = a.filename ?? "attachment";
      const ext = extname(name).toLowerCase();
      await mkdir(deps.mediaDir, { recursive: true });
      const path = join(deps.mediaDir, `${newId("att")}${/^\.[a-z0-9]{1,8}$/.test(ext) ? ext : ""}`);
      await writeFile(path, a.content);
      out.push({ name, mime: a.contentType, path });
    }
    return out;
  }

  async function pollOnce(onInbound: (env: InboundEnvelope) => Promise<void>): Promise<void> {
    const open = deps.openMailbox ?? (() => imapflowMailbox(deps.vault, cfg.imap!, deps.t));
    const box = await open();
    try {
      const items = await box.fetchUnseen(MAX_PER_POLL);
      await box.markSeen(items.map((i) => i.uid));
      for (const item of items) {
        if (!item.source.length || item.source.length > MAX_SOURCE_BYTES) continue;
        const mail = await parseInbound(item.source, cfg).catch(() => undefined);
        if (!mail || mail.automated || mail.from === own) continue;
        const unauthenticated = (cfg.requireAuthenticatedSender ?? true) && !mail.authenticated;
        const threadKey = `email:last:${mail.from}`;
        if (!unauthenticated) setState(deps.db, threadKey, JSON.stringify({ subject: mail.subject, messageId: mail.messageId }));
        const env: InboundEnvelope = {
          message: {
            id: newId("inb"),
            channel: "email",
            senderId: mail.from,
            paired: false,
            text: mail.text || mail.subject,
            attachments: [],
            at: now().toISOString(),
          },
          replyTo: mail.from,
          ...(mail.attachments.length ? { loadAttachments: () => saveAttachments(mail.attachments) } : {}),
          ...(unauthenticated ? { unauthenticated: true } : {}),
        };
        try {
          await onInbound(env);
        } catch (err) {
          log.error("email: inbound handler failed", { error: err instanceof Error ? err.message : String(err) });
        }
        if (!pairedSender(mail.from)) deleteState(deps.db, threadKey);
      }
    } finally {
      await box.close().catch(() => undefined);
    }
  }

  return {
    kind: "email",
    supportsActions: false,
    repliesToUnknown: false,
    takesNotifications: cfg.takesNotifications ?? false,

    async start(onInbound) {
      if (state === "running") return;
      transport ??= await nodemailerTransport(deps.vault, cfg.smtp, deps.t);
      abort = new AbortController();
      state = "running";
      lastError = undefined;
      if (!cfg.imap) return;
      const every = Math.max(15, cfg.imap.pollSeconds ?? 60) * 1000;
      const signal = abort.signal;
      loop = (async () => {
        while (!signal.aborted) {
          try {
            await pollOnce(onInbound);
            lastError = undefined;
          } catch (err) {
            lastError = deps.t("email.imapError", { error: err instanceof Error ? err.message : String(err) });
            log.warn("email: poll failed", { error: lastError });
          }
          await sleep(every, signal);
        }
      })();
    },

    async stop() {
      abort.abort();
      await loop;
      loop = undefined;
      transport?.close?.();
      if (!deps.transport) transport = undefined;
      state = "stopped";
    },

    async send(m: AdapterOutbound) {
      if (!transport) throw new Error("email adapter not started");
      const last = JSON.parse(getState(deps.db, `email:last:${m.to.toLowerCase()}`) ?? "{}") as { subject?: string; messageId?: string };
      const subject = last.subject ? (/^re:/i.test(last.subject) ? last.subject : `Re: ${last.subject}`) : deps.t("email.subject");
      const res = await transport.sendMail({
        from: cfg.address,
        to: m.to,
        subject,
        text: m.text,
        ...(last.messageId ? { inReplyTo: last.messageId, references: [last.messageId] } : {}),
      });
      return res.messageId ? { ref: res.messageId } : {};
    },

    status: () => (lastError ? { state, error: lastError } : { state }),
  };
}
