import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Device,
  OutboundMessage,
  type Approval,
  type ApprovalService,
  type AuditLog,
  type ChannelAdapter,
  type ChannelKind,
  type EventBus,
  type InboundMessage,
  type Locale,
  type Message,
  type Orchestrator,
  type Vault,
} from "@teambot/contracts";
import { teambotHome, type Db } from "@teambot/store";
import { createEmailAdapter, type EmailConfig } from "./channels/email.ts";
import { createTelegramAdapter, type TelegramConfig } from "./channels/telegram.ts";
import { isPairingCode, newActionToken, normalizePairingCode } from "./codes.ts";
import { migrate } from "./db.ts";
import { translator, type Translate } from "./i18n.ts";
import { Limiter } from "./limiter.ts";
import { PairingStore } from "./pairing.ts";
import { normalizePushToken } from "./push/token.ts";
import {
  consoleLogger,
  GatewayError,
  type AdapterStatus,
  type ChannelSender,
  type GatewayAdapter,
  type InboundEnvelope,
  type Logger,
  type TeamBotGateway,
} from "./types.ts";

export interface ChannelGatewayDeps {
  db: Db;
  /** Agent replies (message.created) flow back to the channel they came from. */
  bus?: EventBus;
  /** Bot tokens and mail credentials for the configured channels. */
  vault?: Pick<Vault, "getSecret">;
  /** Default route for messages from paired senders. */
  orchestrator?: Pick<Orchestrator, "chat">;
  /** Approve/deny buttons on channels decide through this. */
  approvals?: Pick<ApprovalService, "decide">;
  audit?: Pick<AuditLog, "append">;
  /** Overrides the orchestrator route (composition root or tests). Returns the thread the message landed in. */
  onInbound?: (m: InboundMessage) => Promise<{ threadId?: string } | void>;
  channels?: { telegram?: TelegramConfig; email?: EmailConfig };
  /** Extra or custom adapters (other channels, fakes). */
  adapters?: (GatewayAdapter | ChannelAdapter)[];
  /** Address the phone reaches the engine at, put into the device QR payload. */
  pairingBaseUrl?: string | (() => string | undefined);
  locale?: () => Locale;
  /** Default <TEAMBOT_HOME>/gateway/media. */
  mediaDir?: string;
  /** Default <repo>/prompts/gateway. */
  promptsDir?: string;
  /** Extra Web Push hosts accepted in device push subscriptions. */
  pushHosts?: string[];
  now?: () => Date;
  log?: Logger;
}

interface ActionRow {
  token: string;
  action_id: string;
  label: string;
  channel: string;
  chat_id: string;
  message_ref: string | null;
  text: string;
  group_key: string | null;
  done: number;
}

const APPROVAL_ACTION = /^approval:(.+):(approve|deny)$/;

export const approvalActions = (t: Translate, approvalId: string) => [
  { id: `approval:${approvalId}:approve`, label: t("approval.approve") },
  { id: `approval:${approvalId}:deny`, label: t("approval.deny") },
];

export function approvalNote(t: Translate, a: Pick<Approval, "status" | "decidedVia">): string {
  return t("approval.resolved", { status: t(`approval.${a.status}`), via: t(`via.${a.decidedVia ?? "channel"}`) });
}

/** Wraps a plain contract ChannelAdapter: no buttons, no pairing hints, no notifications. */
export function fromChannelAdapter(a: ChannelAdapter): GatewayAdapter {
  return {
    kind: a.kind,
    supportsActions: false,
    repliesToUnknown: false,
    takesNotifications: false,
    start: (on) => a.start((m) => void on({ message: { ...m, paired: false }, replyTo: m.senderId })),
    stop: () => a.stop(),
    send: async (m) => {
      await a.send({ channel: a.kind, to: m.to, text: m.text, actions: [], priority: m.priority });
      return {};
    },
  };
}

const isGatewayAdapter = (a: GatewayAdapter | ChannelAdapter): a is GatewayAdapter => "supportsActions" in a;

/**
 * `/pair CODE`, `/start CODE` (Telegram deep link) or, on the first line, a bare string that is a well-formed code
 * (only the code alphabet, so ordinary 8-letter words do not count).
 */
export function pairCodeIn(text: string): string | undefined {
  const first = text.trim().split(/\r?\n/)[0]?.trim() ?? "";
  const cmd = /^\/(?:pair|start)(?:@\w+)?\s+([A-Za-z0-9][A-Za-z0-9 -]{6,14})$/i.exec(first)?.[1];
  if (cmd) return normalizePairingCode(cmd);
  const bare = /^([A-Za-z0-9]{4}[ -]?[A-Za-z0-9]{4})$/.exec(first)?.[1];
  const code = bare ? normalizePairingCode(bare) : undefined;
  return code && isPairingCode(code) ? code : undefined;
}

function loadPrompt(dir: string, name: string): string {
  return readFileSync(join(dir, `${name}.md`), "utf8");
}

export function createChannelGateway(deps: ChannelGatewayDeps): TeamBotGateway {
  const { db } = deps;
  migrate(db);
  const now = deps.now ?? (() => new Date());
  const clock = () => now().getTime();
  const log = deps.log ?? consoleLogger;
  const t = translator(deps.locale ?? (() => "en"));
  const store = new PairingStore(db, now);
  const mediaDir = deps.mediaDir ?? join(teambotHome(), "gateway", "media");
  const promptsDir = deps.promptsDir ?? fileURLToPath(new URL("../../../prompts/gateway/", import.meta.url));
  const audit = (action: string, subject?: string, data?: Record<string, unknown>) => deps.audit?.append("gateway", action, subject, data);

  const deviceCodeFails = new Limiter(30, 5 * 60_000, clock);
  const senderCodeFails = new Limiter(5, 15 * 60_000, clock);
  const unknownHints = new Limiter(1, 24 * 3_600_000, clock);
  const allHints = new Limiter(30, 3_600_000, clock);
  const inboundRate = new Limiter(20, 60_000, clock);
  const slowNotices = new Limiter(1, 5 * 60_000, clock);

  const adapters = new Map<ChannelKind, GatewayAdapter>();
  const startErrors = new Map<ChannelKind, string>();
  const add = (a: GatewayAdapter) => {
    if (adapters.has(a.kind)) throw new Error(`two adapters for channel ${a.kind}`);
    adapters.set(a.kind, a);
  };
  if (deps.channels?.telegram || deps.channels?.email) {
    if (!deps.vault) throw new Error("channel credentials need the vault");
    if (deps.channels.telegram) add(createTelegramAdapter({ vault: deps.vault, db, config: deps.channels.telegram, mediaDir, log }));
    if (deps.channels.email) add(createEmailAdapter({ vault: deps.vault, db, config: deps.channels.email, mediaDir, t, log }));
  }
  for (const a of deps.adapters ?? []) add(isGatewayAdapter(a) ? a : fromChannelAdapter(a));

  const running = new Set<ChannelKind>();
  const queues = new Map<string, Promise<void>>();
  const outQueues = new Map<string, Promise<void>>();
  const delivered = new Set<string>();
  const unbound = new Map<string, { m: Message; at: number }[]>();
  let unsubscribe: (() => void) | undefined;
  let warnedNoRoute = false;

  async function deliver(
    adapter: GatewayAdapter,
    to: string,
    text: string,
    opts: { actions?: { id: string; label: string }[]; group?: string; priority?: OutboundMessage["priority"] } = {},
  ): Promise<void> {
    const buttons = adapter.supportsActions ? (opts.actions ?? []).map((a) => ({ ...a, token: newActionToken() })) : [];
    if (!adapter.supportsActions && opts.actions?.length) text = `${text}\n\n${t("email.decideElsewhere")}`;
    const at = now().toISOString();
    for (const b of buttons) {
      db.run(
        "INSERT INTO gateway_actions (token, action_id, label, channel, chat_id, text, group_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [b.token, b.id, b.label, adapter.kind, to, text, opts.group ?? null, at],
      );
    }
    const res = await adapter.send({ to, text, buttons: buttons.map(({ token, label }) => ({ token, label })), priority: opts.priority ?? "normal" });
    if (!res.ref || !buttons.length) return;
    for (const b of buttons) db.run("UPDATE gateway_actions SET message_ref = ? WHERE token = ?", [res.ref, b.token]);
    const closedMeanwhile = db.get<{ note: string | null }>("SELECT note FROM gateway_actions WHERE token = ? AND done = 1", [buttons[0]!.token]);
    if (closedMeanwhile) await adapter.closeActions?.(to, res.ref, `${text}\n\n${closedMeanwhile.note ?? ""}`.trim());
  }

  async function reply(adapter: GatewayAdapter, to: string, text: string): Promise<void> {
    await deliver(adapter, to, text).catch((err: unknown) => log.warn(`${adapter.kind}: reply failed`, { error: err instanceof Error ? err.message : String(err) }));
  }

  async function closeActions(group: string, note: string): Promise<void> {
    const rows = db.all<ActionRow>("SELECT * FROM gateway_actions WHERE group_key = ? AND done = 0", [group]);
    if (!rows.length) return;
    db.run("UPDATE gateway_actions SET done = 1, note = ? WHERE group_key = ?", [note, group]);
    const seen = new Set<string>();
    for (const r of rows) {
      const key = `${r.channel}|${r.chat_id}|${r.message_ref}`;
      if (!r.message_ref || seen.has(key)) continue;
      seen.add(key);
      const adapter = adapters.get(r.channel as ChannelKind);
      await adapter?.closeActions?.(r.chat_id, r.message_ref, `${r.text}\n\n${note}`).catch((err: unknown) =>
        log.warn(`${r.channel}: closing buttons failed`, { error: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  function withAttachments(m: InboundMessage): string {
    if (!m.attachments.length) return m.text;
    const list = m.attachments.map((a) => `- ${a.name} (${a.mime}): ${a.path}`).join("\n");
    return loadPrompt(promptsDir, "inbound-attachments")
      .replace(/\{\{(text|list)\}\}/g, (_, k: string) => (k === "text" ? m.text : list))
      .trim();
  }

  function bindThread(sender: ChannelSender, threadId: string | undefined): void {
    if (!threadId || threadId === sender.threadId) return;
    store.setThread(sender.channel, sender.senderId, threadId);
    const waiting = unbound.get(threadId);
    unbound.delete(threadId);
    for (const w of waiting ?? []) forwardInOrder(w.m);
  }

  async function route(adapter: GatewayAdapter, env: InboundEnvelope, queued: ChannelSender): Promise<void> {
    const sender = store.activeSender(queued.channel, queued.senderId);
    if (!sender) return;
    try {
      const attachments = env.loadAttachments ? await env.loadAttachments() : [];
      const text = env.message.text.trim();
      if (!text && !attachments.length) return;
      const msg: InboundMessage = { ...env.message, paired: true, text, attachments, ...(sender.threadId ? { threadId: sender.threadId } : {}) };
      let threadId: string | undefined;
      if (deps.onInbound) threadId = (await deps.onInbound(msg))?.threadId;
      else if (deps.orchestrator) {
        const res = await deps.orchestrator.chat({ text: withAttachments(msg), ...(msg.threadId ? { threadId: msg.threadId } : {}), channel: msg.channel });
        threadId = res.threadId;
      } else {
        if (!warnedNoRoute) log.warn("no orchestrator or onInbound: channel messages are not routed anywhere");
        warnedNoRoute = true;
        await reply(adapter, env.replyTo, t("error.generic"));
        return;
      }
      bindThread(sender, threadId);
    } catch (err) {
      log.error(`${adapter.kind}: routing inbound message failed`, { error: err instanceof Error ? err.message : String(err) });
      await reply(adapter, env.replyTo, t("error.generic"));
    }
  }

  async function handleAction(adapter: GatewayAdapter, env: InboundEnvelope, sender: ChannelSender | undefined): Promise<void> {
    const action = env.action!;
    const row = db.get<ActionRow>("SELECT * FROM gateway_actions WHERE token = ?", [action.token]);
    if (!sender) return action.ack(t("action.notAllowed"));
    if (!row || row.channel !== adapter.kind || row.chat_id !== env.replyTo || row.done) return action.ack(t("action.done"));
    const approval = APPROVAL_ACTION.exec(row.action_id);
    if (approval) {
      const [, approvalId, verdict] = approval as unknown as [string, string, string];
      if (sender.role !== "owner" || !deps.approvals) return action.ack(t("action.notAllowed"));
      const group = row.group_key ?? `approval:${approvalId}`;
      let decided: Approval;
      try {
        decided = deps.approvals.decide(approvalId, verdict === "approve", "once", "channel");
      } catch {
        await action.ack(t("action.done"));
        await closeActions(group, t("action.done"));
        return;
      }
      audit("approval.decided-via-channel", approvalId, { channel: adapter.kind, senderId: sender.senderId, approve: verdict === "approve" });
      const note = decided.status === "pending" ? t("action.done") : approvalNote(t, decided);
      await action.ack(note);
      await closeActions(group, note);
      return;
    }
    if (row.group_key) await closeActions(row.group_key, row.label);
    else db.run("UPDATE gateway_actions SET done = 1 WHERE token = ?", [row.token]);
    await action.ack();
    enqueue(adapter, { ...env, message: { ...env.message, text: row.label } }, sender);
  }

  function enqueue(adapter: GatewayAdapter, env: InboundEnvelope, sender: ChannelSender): void {
    const key = `${adapter.kind}:${sender.senderId}`;
    const next = (queues.get(key) ?? Promise.resolve()).then(() => route(adapter, env, sender));
    const tail = next.catch(() => undefined).finally(() => {
      if (queues.get(key) === tail) queues.delete(key);
    });
    queues.set(key, tail);
  }

  async function handleInbound(adapter: GatewayAdapter, env: InboundEnvelope): Promise<void> {
    const { channel, senderId } = env.message;
    if (channel !== adapter.kind) return;
    if (env.unauthenticated) {
      log.info(`${channel}: ignored message whose sender could not be verified`);
      return;
    }
    const sender = store.activeSender(channel, senderId);
    if (env.action) return handleAction(adapter, env, sender);
    const text = env.message.text.trim();
    const code = pairCodeIn(text);
    const key = `${channel}:${senderId}`;

    if (!sender) {
      if (code) {
        if (senderCodeFails.blocked(key)) {
          if (slowNotices.hit(key) && allHints.hit(channel)) await reply(adapter, env.replyTo, t("pair.blocked"));
          return;
        }
        const ok = store.consume(code, "channel-sender");
        if (!ok) {
          senderCodeFails.hit(key);
          return reply(adapter, env.replyTo, t("pair.failed"));
        }
        const s = store.addSender({ channel, senderId, replyTo: env.replyTo, ...(env.displayName ? { displayName: env.displayName } : {}), role: ok.role });
        audit("sender.paired", `${channel}:${senderId}`, { role: s.role });
        return reply(adapter, env.replyTo, t("pair.ok"));
      }
      if (adapter.repliesToUnknown && unknownHints.hit(key) && allHints.hit(channel)) await reply(adapter, env.replyTo, t("unknown.hint"));
      return;
    }

    if (/^\/(pair|start)(@\w+)?(\s|$)/i.test(text)) return reply(adapter, env.replyTo, t("pair.already"));
    if (/^\/new(@\w+)?$/i.test(text)) {
      store.setThread(channel, senderId, undefined);
      return reply(adapter, env.replyTo, t("thread.new"));
    }
    if (!inboundRate.hit(key)) {
      if (slowNotices.hit(key)) await reply(adapter, env.replyTo, t("rate.slow"));
      return;
    }
    enqueue(adapter, env, sender);
  }

  async function forward(m: Message): Promise<void> {
    if (delivered.has(m.id)) return;
    const targets = store.sendersByThread(m.threadId);
    if (!targets.length) {
      const list = (unbound.get(m.threadId) ?? []).filter((w) => clock() - w.at < 120_000);
      list.push({ m, at: clock() });
      unbound.set(m.threadId, list.slice(-20));
      if (unbound.size > 200) unbound.delete(unbound.keys().next().value!);
      return;
    }
    delivered.add(m.id);
    if (delivered.size > 5000) delivered.clear();
    for (const s of targets) {
      const adapter = adapters.get(s.channel);
      if (!adapter || !running.has(s.channel)) continue;
      await deliver(adapter, s.replyTo, m.text).catch((err: unknown) =>
        log.warn(`${s.channel}: sending agent reply failed`, { error: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  /** Replies of one thread go out one after another, so a long first reply is never overtaken by the next. */
  function forwardInOrder(m: Message): void {
    const key = `thread:${m.threadId}`;
    const next = (outQueues.get(key) ?? Promise.resolve()).then(() => forward(m));
    const tail = next
      .catch((err: unknown) => log.warn("forwarding agent reply failed", { error: err instanceof Error ? err.message : String(err) }))
      .finally(() => {
        if (outQueues.get(key) === tail) outQueues.delete(key);
      });
    outQueues.set(key, tail);
  }

  const baseUrl = () => (typeof deps.pairingBaseUrl === "function" ? deps.pairingBaseUrl() : deps.pairingBaseUrl);

  const gateway: TeamBotGateway = {
    adapters: () => [...adapters.keys()],

    async send(input) {
      const m = OutboundMessage.parse(input);
      const adapter = adapters.get(m.channel);
      if (!adapter || !running.has(m.channel)) throw new GatewayError("unknown-channel", `channel ${m.channel} is not running`);
      if (!store.activeRecipient(m.channel, m.to)) throw new GatewayError("not-paired", `recipient on ${m.channel} has not paired`);
      await deliver(adapter, m.to, m.text, { actions: m.actions, priority: m.priority });
    },

    createPairingCode(purpose, opts) {
      const { code, expiresAt } = store.createCode(purpose, opts?.role ?? "owner");
      let qrPayload: string;
      if (purpose === "device") {
        const base = baseUrl();
        qrPayload = `teambot://pair?code=${code}${base ? `&host=${encodeURIComponent(base)}` : ""}`;
      } else {
        qrPayload = adapters.get("telegram")?.pairingLink?.(code) ?? `teambot://pair-channel?code=${code}`;
      }
      audit("pairing.code-created", purpose, { expiresAt });
      return { code, expiresAt, qrPayload };
    },

    redeemPairingCode(code, input) {
      if (deviceCodeFails.blocked("device")) return undefined;
      const platform = Device.shape.platform.parse(input.platform);
      const pushToken = input.pushToken ? normalizePushToken(platform, input.pushToken, deps.pushHosts) : undefined;
      if (!store.consume(code, "device")) {
        deviceCodeFails.hit("device");
        return undefined;
      }
      const out = store.addDevice({ name: String(input.name ?? ""), platform, ...(pushToken ? { pushToken } : {}) });
      audit("device.paired", out.device.id, { name: out.device.name, platform });
      return out;
    },

    devices: () => store.devices(false),

    revokeDevice(id) {
      if (store.revokeDevice(id)) audit("device.revoked", id);
    },

    verifyDeviceToken: (token) => store.verifyToken(token),

    setPushToken(id, token) {
      const device = store.device(id);
      if (!device || device.revoked) return undefined;
      return store.setPushToken(id, token ? normalizePushToken(device.platform, token, deps.pushHosts) : undefined);
    },

    pushTargets: () => store.pushTargets(),

    senders: () => store.senders(),

    revokeSender(channel, senderId) {
      if (store.revokeSender(channel, senderId)) audit("sender.revoked", `${channel}:${senderId}`);
    },

    status(): AdapterStatus[] {
      return [...adapters.values()].map((a) => {
        const s = a.status?.();
        const startError = startErrors.get(a.kind);
        if (startError) return { kind: a.kind, state: "error", error: startError };
        if (s) return { kind: a.kind, ...s };
        return { kind: a.kind, state: running.has(a.kind) ? "running" : "stopped" };
      });
    },

    async sendToOwners(m) {
      let count = 0;
      for (const owner of store.owners()) {
        const adapter = adapters.get(owner.channel);
        if (!adapter || !adapter.takesNotifications || !running.has(owner.channel)) continue;
        try {
          await deliver(adapter, owner.replyTo, m.text, { ...(m.actions ? { actions: m.actions } : {}), ...(m.group ? { group: m.group } : {}), priority: m.priority ?? "normal" });
          count++;
        } catch (err) {
          log.warn(`${owner.channel}: notification failed`, { error: err instanceof Error ? err.message : String(err) });
        }
      }
      return count;
    },

    closeActions,

    async start() {
      db.run("DELETE FROM gateway_actions WHERE created_at < ?", [new Date(clock() - 30 * 86_400_000).toISOString()]);
      if (deps.bus && !unsubscribe) {
        unsubscribe = deps.bus.subscribe(
          (e) => {
            if (e.type === "message.created" && e.data.role === "agent" && e.data.text.trim()) forwardInOrder(e.data);
          },
          (e) => e.type === "message.created",
        );
      }
      for (const adapter of adapters.values()) {
        if (running.has(adapter.kind)) continue;
        try {
          await adapter.start((env) =>
            handleInbound(adapter, env).catch((err: unknown) =>
              log.error(`${adapter.kind}: inbound handling failed`, { error: err instanceof Error ? err.message : String(err) }),
            ),
          );
          running.add(adapter.kind);
          startErrors.delete(adapter.kind);
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          startErrors.set(adapter.kind, error);
          log.warn(`${adapter.kind}: could not start`, { error });
          deps.bus?.publish({ type: "system", data: { level: "warn", message: `Channel ${adapter.kind} could not start: ${error}` } });
        }
      }
    },

    async stop() {
      unsubscribe?.();
      unsubscribe = undefined;
      await Promise.all([...adapters.values()].filter((a) => running.has(a.kind)).map((a) => a.stop().catch(() => undefined)));
      running.clear();
      await Promise.race([Promise.all([...queues.values(), ...outQueues.values()]), new Promise((r) => setTimeout(r, 5000).unref())]);
    },
  };
  return gateway;
}
