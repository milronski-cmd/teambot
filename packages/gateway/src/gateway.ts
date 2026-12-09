import { join } from "node:path";
import {
  actor,
  ChannelSettings,
  Device,
  OutboundMessage,
  systemClock,
  type Approval,
  type ApprovalService,
  type AuditLog,
  type ChannelAdapter,
  type ChannelKind,
  type ChannelStatus,
  type Clock,
  type EventBus,
  type InboundMessage,
  type Locale,
  type Message,
  type Orchestrator,
  type Vault,
} from "@teambot/contracts";
import { teambotHome, type Db } from "@teambot/store";
import { createEmailAdapter, type EmailConfig, type Mailbox, type MailTransport } from "./channels/email.ts";
import { createTelegramAdapter, type TelegramConfig } from "./channels/telegram.ts";
import { isPairingCode, newActionToken, normalizePairingCode, sha256 } from "./codes.ts";
import { housekeeping, migrate } from "./db.ts";
import { translator, type Translate } from "./i18n.ts";
import { Limiter } from "./limiter.ts";
import { PairingStore, senderView } from "./pairing.ts";
import { normalizePushToken } from "./push/token.ts";
import { consoleLogger, GatewayError, type GatewayAdapter, type InboundEnvelope, type Logger, type StoredSender, type TeamBotGateway } from "./types.ts";

/** What Settings.channels does not carry: test seams, a self-hosted Bot API, mail-server specifics. */
export interface ChannelOptions {
  telegram?: Omit<TelegramConfig, "loginId" | "takesNotifications"> & { fetch?: typeof fetch };
  email?: Pick<EmailConfig, "requireAuthenticatedSender" | "authServId"> & {
    pollSeconds?: number;
    transport?: MailTransport;
    openMailbox?: () => Promise<Mailbox>;
  };
}

export interface ChannelGatewayDeps {
  db: Db;
  /** Agent replies (message.created) flow back to the channel they came from; pairing.changed and system events. */
  bus?: EventBus;
  /** Bot tokens and mail credentials of the configured channels (Settings.channels loginIds). */
  vault?: Pick<Vault, "getSecret">;
  /** Default route for messages from paired senders. */
  orchestrator?: Pick<Orchestrator, "chat">;
  /** Approve/deny buttons on channels decide through this. */
  approvals?: Pick<ApprovalService, "decide">;
  audit?: Pick<AuditLog, "append">;
  /** Overrides the orchestrator route (composition root or tests). Returns the thread the message landed in. */
  onInbound?: (m: InboundMessage) => Promise<{ threadId?: string } | void>;
  /** Settings.channels, applied by start() unless configure() ran first. */
  channels?: ChannelSettings;
  channelOptions?: ChannelOptions;
  /** Extra or custom adapters (other channels, fakes). A custom adapter wins over the settings for its channel. */
  adapters?: (GatewayAdapter | ChannelAdapter)[];
  /**
   * Addresses the phone reaches the engine at, best first, put into the device QR payload as one `host=` each (the
   * iPhone app pairs with the first one). Loopback addresses are left out: on a phone they are the phone itself.
   */
  pairingBaseUrl?: string | string[] | (() => string | string[] | undefined);
  locale?: () => Locale;
  /** Where channel attachments are saved. Default <TEAMBOT_HOME>/gateway/media. */
  mediaDir?: string;
  /** Extra Web Push hosts accepted in device push subscriptions. */
  pushHosts?: string[];
  now?: Clock;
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

type ManagedKind = "telegram" | "email";
const MANAGED: ManagedKind[] = ["telegram", "email"];

/** A channel run from Settings.channels: its adapter, or why there is none. */
interface Slot {
  adapter?: GatewayAdapter;
  fingerprint?: string;
  error?: string;
}

interface Wanted {
  /** Settings part plus the secrets it points at; a change of either restarts the adapter. */
  identity: unknown;
  loginIds: string[];
  create(): GatewayAdapter;
}

const APPROVAL_ACTION = /^approval:(.+):(approve|deny)$/;

/** Per client: 10 wrong device codes in 5 minutes; for everyone together: 100 (backstop). */
const DEVICE_FAILS_PER_CLIENT = 10;
const DEVICE_FAILS_ALL = 100;
const DEVICE_FAILS_WINDOW_MS = 5 * 60_000;
/** A QR code with more than a few addresses gets dense; the first one is what the app pairs with. */
const MAX_QR_HOSTS = 4;

function isLoopbackUrl(url: string): boolean {
  try {
    const h = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`).hostname.toLowerCase();
    return h === "localhost" || h.endsWith(".localhost") || h === "[::1]" || /^127\./.test(h);
  } catch {
    return true;
  }
}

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

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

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

export function createChannelGateway(deps: ChannelGatewayDeps): TeamBotGateway {
  const { db } = deps;
  migrate(db);
  const now = deps.now ?? systemClock;
  const clock = () => now().getTime();
  const log = deps.log ?? consoleLogger;
  const t = translator(deps.locale ?? (() => "en"));
  const store = new PairingStore(db, now);
  const mediaDir = deps.mediaDir ?? join(teambotHome(), "gateway", "media");
  const audit = (who: string, action: string, subject?: string, data?: Record<string, unknown>) => deps.audit?.append(who, action, subject, data);
  const pairingChanged = (purpose: "device" | "channel-sender", id: string, label: string | undefined, state: "paired" | "revoked") =>
    deps.bus?.publish({ type: "pairing.changed", data: { purpose, id, ...(label ? { label } : {}), state } });

  const limiter = (name: string, max: number, windowMs: number) => new Limiter(db, name, max, windowMs, clock);
  const deviceFails = limiter("pair-device", DEVICE_FAILS_PER_CLIENT, DEVICE_FAILS_WINDOW_MS);
  const deviceFailsAll = limiter("pair-device-all", DEVICE_FAILS_ALL, DEVICE_FAILS_WINDOW_MS);
  const senderCodeFails = limiter("pair-sender", 5, 15 * 60_000);
  const unknownHints = limiter("hint", 1, 24 * 3_600_000);
  const allHints = limiter("hint-all", 30, 3_600_000);
  const inboundRate = limiter("inbound", 20, 60_000);
  const slowNotices = limiter("slow", 1, 5 * 60_000);

  const statics = new Map<ChannelKind, GatewayAdapter>();
  for (const a of deps.adapters ?? []) {
    const adapter = isGatewayAdapter(a) ? a : fromChannelAdapter(a);
    if (statics.has(adapter.kind)) throw new Error(`two adapters for channel ${adapter.kind}`);
    statics.set(adapter.kind, adapter);
  }
  const managed = new Map<ManagedKind, Slot>();
  let settings: ChannelSettings | undefined;
  let configured = false;
  let started = false;
  let lock: Promise<unknown> = Promise.resolve();

  const running = new Set<GatewayAdapter>();
  const startErrors = new Map<GatewayAdapter, string>();
  const queues = new Map<string, Promise<void>>();
  const outQueues = new Map<string, Promise<void>>();
  const delivered = new Set<string>();
  const unbound = new Map<string, { m: Message; at: number }[]>();
  let unsubscribe: (() => void) | undefined;
  let warnedNoRoute = false;

  /** configure, start and stop run one at a time: two quick settings saves never race. */
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = lock.then(fn, fn);
    lock = next.catch(() => undefined);
    return next;
  }

  const adapterOf = (kind: ChannelKind): GatewayAdapter | undefined => statics.get(kind) ?? managed.get(kind as ManagedKind)?.adapter;
  const allAdapters = (): GatewayAdapter[] => [...statics.values(), ...[...managed.values()].flatMap((s) => (s.adapter ? [s.adapter] : []))];
  const isLive = (a: GatewayAdapter): boolean => running.has(a) && adapterOf(a.kind) === a;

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
    await deliver(adapter, to, text).catch((err: unknown) => log.warn(`${adapter.kind}: reply failed`, { error: errText(err) }));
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
      const adapter = adapterOf(r.channel as ChannelKind);
      await adapter?.closeActions?.(r.chat_id, r.message_ref, `${r.text}\n\n${note}`).catch((err: unknown) =>
        log.warn(`${r.channel}: closing buttons failed`, { error: errText(err) }),
      );
    }
  }

  function bindThread(sender: StoredSender, threadId: string | undefined): void {
    if (!threadId || threadId === sender.threadId) return;
    store.setThread(sender.channel, sender.senderId, threadId);
    const waiting = unbound.get(threadId);
    unbound.delete(threadId);
    for (const w of waiting ?? []) forwardInOrder(w.m);
  }

  async function route(adapter: GatewayAdapter, env: InboundEnvelope, queued: StoredSender): Promise<void> {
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
        const res = await deps.orchestrator.chat({
          text: msg.text,
          ...(msg.threadId ? { threadId: msg.threadId } : {}),
          channel: msg.channel,
          ...(attachments.length ? { attachments: attachments.map((a) => ({ name: a.name, mime: a.mime, path: a.path })) } : {}),
        });
        threadId = res.threadId;
      } else {
        if (!warnedNoRoute) log.warn("no orchestrator or onInbound: channel messages are not routed anywhere");
        warnedNoRoute = true;
        await reply(adapter, env.replyTo, t("error.generic"));
        return;
      }
      bindThread(sender, threadId);
    } catch (err) {
      log.error(`${adapter.kind}: routing inbound message failed`, { error: errText(err) });
      await reply(adapter, env.replyTo, t("error.generic"));
    }
  }

  async function handleAction(adapter: GatewayAdapter, env: InboundEnvelope, sender: StoredSender | undefined): Promise<void> {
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
      audit(actor.channel(adapter.kind, sender.senderId), "approval.decided-via-channel", approvalId, { approve: verdict === "approve", status: decided.status });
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

  function enqueue(adapter: GatewayAdapter, env: InboundEnvelope, sender: StoredSender): void {
    const key = `${adapter.kind}:${sender.senderId}`;
    const next = (queues.get(key) ?? Promise.resolve()).then(() => route(adapter, env, sender));
    const tail = next.catch(() => undefined).finally(() => {
      if (queues.get(key) === tail) queues.delete(key);
    });
    queues.set(key, tail);
  }

  async function handleInbound(adapter: GatewayAdapter, env: InboundEnvelope): Promise<void> {
    const { channel, senderId } = env.message;
    if (channel !== adapter.kind || adapterOf(channel) !== adapter) return;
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
        audit(actor.channel(channel, senderId), "sender.paired", key, { role: s.role });
        pairingChanged("channel-sender", key, s.displayName ?? senderId, "paired");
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
      const adapter = adapterOf(s.channel);
      if (!adapter || !running.has(adapter)) continue;
      await deliver(adapter, s.replyTo, m.text).catch((err: unknown) => log.warn(`${s.channel}: sending agent reply failed`, { error: errText(err) }));
    }
  }

  /** Replies of one thread go out one after another, so a long first reply is never overtaken by the next. */
  function forwardInOrder(m: Message): void {
    const key = `thread:${m.threadId}`;
    const next = (outQueues.get(key) ?? Promise.resolve()).then(() => forward(m));
    const tail = next
      .catch((err: unknown) => log.warn("forwarding agent reply failed", { error: errText(err) }))
      .finally(() => {
        if (outQueues.get(key) === tail) outQueues.delete(key);
      });
    outQueues.set(key, tail);
  }

  async function startAdapter(a: GatewayAdapter): Promise<void> {
    if (running.has(a)) return;
    try {
      await a.start((env) => handleInbound(a, env).catch((err: unknown) => log.error(`${a.kind}: inbound handling failed`, { error: errText(err) })));
      running.add(a);
      startErrors.delete(a);
    } catch (err) {
      const error = errText(err);
      startErrors.set(a, error);
      log.warn(`${a.kind}: could not start`, { error });
      deps.bus?.publish({ type: "system", data: { level: "warn", message: t("system.channelStartFailed", { channel: a.kind, error }) } });
    }
  }

  async function retire(a: GatewayAdapter): Promise<void> {
    running.delete(a);
    startErrors.delete(a);
    await a.stop().catch((err: unknown) => log.warn(`${a.kind}: stopping failed`, { error: errText(err) }));
  }

  function wanted(kind: ManagedKind, s: ChannelSettings): Wanted | { error: string } | undefined {
    const vault = deps.vault;
    if (kind === "telegram") {
      const c = s.telegram;
      if (!c?.enabled) return undefined;
      if (!c.loginId) return { error: t("channel.noLogin") };
      if (!vault) return { error: t("channel.noVault") };
      const { fetch: fetchFn, ...extra } = deps.channelOptions?.telegram ?? {};
      const config: TelegramConfig = { ...extra, loginId: c.loginId, takesNotifications: c.takesNotifications };
      return {
        identity: config,
        loginIds: [c.loginId],
        create: () => createTelegramAdapter({ vault, db, config, mediaDir, t, now, log, ...(fetchFn ? { fetch: fetchFn } : {}) }),
      };
    }
    const c = s.email;
    if (!c?.enabled) return undefined;
    if (!vault) return { error: t("channel.noVault") };
    const { transport, openMailbox, pollSeconds, ...extra } = deps.channelOptions?.email ?? {};
    const config: EmailConfig = {
      ...extra,
      address: c.address,
      smtp: c.smtp,
      ...(c.imap ? { imap: { ...c.imap, ...(pollSeconds ? { pollSeconds } : {}) } } : {}),
      takesNotifications: c.takesNotifications,
    };
    return {
      identity: config,
      loginIds: [c.smtp.loginId, ...(c.imap ? [c.imap.loginId] : [])],
      create: () =>
        createEmailAdapter({ vault, db, config, mediaDir, t, now, log, ...(transport ? { transport } : {}), ...(openMailbox ? { openMailbox } : {}) }),
    };
  }

  /** Brings one settings-managed channel in line with the settings: start, stop or restart its adapter. */
  async function apply(kind: ManagedKind, s: ChannelSettings): Promise<void> {
    if (statics.has(kind)) return;
    const slot = managed.get(kind);
    const want = wanted(kind, s);
    if (!want || "error" in want) {
      if (slot?.adapter) await retire(slot.adapter);
      if (want) managed.set(kind, { error: want.error });
      else managed.delete(kind);
      return;
    }
    let fingerprint: string;
    try {
      const secrets = await Promise.all(want.loginIds.map((id) => deps.vault!.getSecret(id)));
      fingerprint = sha256(JSON.stringify([want.identity, secrets]));
    } catch (err) {
      if (slot?.adapter) await retire(slot.adapter);
      managed.set(kind, { error: errText(err) });
      return;
    }
    const current = slot?.adapter;
    const healthy = current && slot?.fingerprint === fingerprint && !startErrors.has(current) && current.status?.().state !== "error";
    if (current && healthy) {
      if (started) await startAdapter(current);
      return;
    }
    if (current) await retire(current);
    const adapter = want.create();
    managed.set(kind, { adapter, fingerprint });
    if (started) await startAdapter(adapter);
  }

  async function applyAll(channels: ChannelSettings): Promise<void> {
    const parsed = ChannelSettings.safeParse(channels ?? {});
    if (!parsed.success) throw new GatewayError("invalid-settings", parsed.error.issues.map((i) => `channels.${i.path.join(".")}: ${i.message}`).join("; "));
    settings = parsed.data;
    configured = true;
    for (const kind of MANAGED) await apply(kind, settings);
  }

  function adapterStatus(a: GatewayAdapter): ChannelStatus {
    const startError = startErrors.get(a);
    if (startError) return { kind: a.kind, state: "error", error: startError };
    if (!running.has(a)) return { kind: a.kind, state: "stopped" };
    const s = a.status?.();
    return s ? { kind: a.kind, ...s } : { kind: a.kind, state: "running" };
  }

  function status(): ChannelStatus[] {
    const out = new Map<ChannelKind, ChannelStatus>();
    for (const kind of MANAGED) if (settings?.[kind]) out.set(kind, { kind, state: "stopped" });
    for (const [kind, slot] of managed) out.set(kind, slot.adapter ? adapterStatus(slot.adapter) : { kind, state: "error", ...(slot.error ? { error: slot.error } : {}) });
    for (const a of statics.values()) out.set(a.kind, adapterStatus(a));
    return [...out.values()];
  }

  const pairingHosts = (): string[] => {
    const raw = typeof deps.pairingBaseUrl === "function" ? deps.pairingBaseUrl() : deps.pairingBaseUrl;
    return (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((u) => !isLoopbackUrl(u)).slice(0, MAX_QR_HOSTS);
  };

  const gateway: TeamBotGateway = {
    adapters: () => allAdapters().map((a) => a.kind),

    async send(input) {
      const m = OutboundMessage.parse(input);
      const adapter = adapterOf(m.channel);
      if (!adapter || !isLive(adapter)) throw new GatewayError("unknown-channel", `channel ${m.channel} is not running`);
      const recipient = store.activeRecipient(m.channel, m.to);
      if (!recipient) throw new GatewayError("not-paired", `recipient on ${m.channel} has not paired`);
      const actions = recipient.role === "owner" ? m.actions : m.actions.filter((a) => !APPROVAL_ACTION.test(a.id));
      await deliver(adapter, m.to, m.text, { actions, priority: m.priority });
    },

    configure: (channels) => serial(async () => (await applyAll(channels), status())),

    status,

    createPairingCode(purpose, opts) {
      const { code, expiresAt } = store.createCode(purpose, opts?.role ?? "owner");
      let qrPayload: string;
      if (purpose === "device") {
        qrPayload = `teambot://pair?code=${code}${pairingHosts().map((h) => `&host=${encodeURIComponent(h)}`).join("")}`;
      } else {
        const telegram = adapterOf("telegram");
        qrPayload = (telegram && isLive(telegram) ? telegram.pairingLink?.(code) : undefined) ?? `teambot://pair-channel?code=${code}`;
      }
      audit(actor.user, "pairing.code-created", purpose, { expiresAt, ...(purpose === "channel-sender" ? { role: opts?.role ?? "owner" } : {}) });
      return { code, expiresAt, qrPayload };
    },

    redeemPairingCode(code, input, opts) {
      const client = opts?.clientKey?.trim() || "unknown";
      if (deviceFails.blocked(client) || deviceFailsAll.blocked("all")) throw new GatewayError("rate-limited", "too many wrong pairing codes; try again later");
      const platform = Device.shape.platform.safeParse(input.platform);
      if (!platform.success) throw new GatewayError("invalid-platform", `unknown platform ${String(input.platform)}`);
      const pushToken = input.pushToken ? normalizePushToken(platform.data, input.pushToken, deps.pushHosts) : undefined;
      if (!store.consume(code, "device")) {
        deviceFails.hit(client);
        deviceFailsAll.hit("all");
        return undefined;
      }
      const out = store.addDevice({ name: String(input.name ?? ""), platform: platform.data, ...(pushToken ? { pushToken } : {}) });
      audit(actor.device(out.device.id), "device.paired", out.device.id, { name: out.device.name, platform: platform.data, ...(opts?.clientKey ? { client: opts.clientKey } : {}) });
      pairingChanged("device", out.device.id, out.device.name, "paired");
      return out;
    },

    devices: () => store.devices(),

    revokeDevice(id) {
      const device = store.revokeDevice(id);
      if (!device) return;
      audit(actor.user, "device.revoked", id);
      pairingChanged("device", id, device.name, "revoked");
    },

    verifyDeviceToken: (token) => store.verifyToken(token),

    helloProof: (deviceId, nonce) => store.helloProof(deviceId, nonce),

    setPushToken(id, token) {
      const device = store.device(id);
      if (!device || device.revoked) return undefined;
      return store.setPushToken(id, token ? normalizePushToken(device.platform, token, deps.pushHosts) : undefined);
    },

    pushTargets: () => store.pushTargets(),

    senders: () => store.senders().map(senderView),

    revokeSender(channel, senderId) {
      const s = store.revokeSender(channel, senderId);
      if (!s) return;
      audit(actor.user, "sender.revoked", `${channel}:${senderId}`);
      pairingChanged("channel-sender", `${channel}:${senderId}`, s.displayName ?? senderId, "revoked");
    },

    async sendToOwners(m) {
      let count = 0;
      for (const owner of store.owners()) {
        const adapter = adapterOf(owner.channel);
        if (!adapter || !adapter.takesNotifications || !running.has(adapter)) continue;
        try {
          await deliver(adapter, owner.replyTo, m.text, { ...(m.actions ? { actions: m.actions } : {}), ...(m.group ? { group: m.group } : {}), priority: m.priority ?? "normal" });
          count++;
        } catch (err) {
          log.warn(`${owner.channel}: notification failed`, { error: errText(err) });
        }
      }
      return count;
    },

    closeActions,

    start: () =>
      serial(async () => {
        housekeeping(db, clock());
        if (!configured && deps.channels) await applyAll(deps.channels);
        started = true;
        if (deps.bus && !unsubscribe) {
          unsubscribe = deps.bus.subscribe(
            (e) => {
              if (e.type === "message.created" && e.data.role === "agent" && e.data.text.trim()) forwardInOrder(e.data);
            },
            (e) => e.type === "message.created",
          );
        }
        for (const a of allAdapters()) await startAdapter(a);
      }),

    stop: () =>
      serial(async () => {
        started = false;
        unsubscribe?.();
        unsubscribe = undefined;
        await Promise.all(allAdapters().filter((a) => running.has(a)).map((a) => a.stop().catch(() => undefined)));
        running.clear();
        startErrors.clear();
        await Promise.race([Promise.all([...queues.values(), ...outQueues.values()]), new Promise((r) => setTimeout(r, 5000).unref())]);
      }),
  };
  return gateway;
}
