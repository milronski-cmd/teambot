import {
  newId,
  systemClock,
  type Approval,
  type ApprovalService,
  type Clock,
  type Device,
  type EventBus,
  type Locale,
  type NotificationInput,
  type Settings,
  type Vault,
  type Where,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { sha256 } from "./codes.ts";
import { HOLD_MS, housekeeping, migrate } from "./db.ts";
import { approvalActions, approvalNote } from "./gateway.ts";
import { translator } from "./i18n.ts";
import { Limiter } from "./limiter.ts";
import { PresenceTracker } from "./presence.ts";
import { createApnsSender, type ApnsConfig, type ApnsSender } from "./push/apns.ts";
import { createWebPushSender, type WebPushConfig, type WebPushSender } from "./push/webpush.ts";
import { inQuietHours, parseQuietHours, quietEnd } from "./quiet-hours.ts";
import {
  consoleLogger,
  type AgentNoticeStatus,
  type Logger,
  type PushMessage,
  type PushResult,
  type PushSender,
  type PushTestLine,
  type SummaryItem,
  type TeamBotGateway,
  type TeamBotNotifier,
} from "./types.ts";

/**
 * Settings.notifications plus two package options: `alwaysPhone` (push to the phone even while the user sits at the
 * PC) and `summaryToChannels` (the daily summary also goes to paired channel owners; default dashboard only).
 */
export type NotifierSettings = Settings["notifications"] & { alwaysPhone?: boolean; summaryToChannels?: boolean };

export interface NotifierDeps {
  db: Db;
  /** Publishes `notification` events (dashboard feed, desktop notification) and listens to approval events. */
  bus?: EventBus;
  /** Devices and channel owners to deliver to. */
  gateway?: Pick<TeamBotGateway, "pushTargets" | "setPushToken" | "sendToOwners" | "closeActions">;
  /** A held or deferred approval is only pushed while it still waits. */
  approvals?: Pick<ApprovalService, "pending">;
  /** APNs key and VAPID keys live here. */
  vault?: Pick<Vault, "getSecret" | "setSecret" | "upsertLogin">;
  /** APNs config may be a getter: the composition root reads it from Settings.push on every send. */
  push?: { apns?: ApnsConfig | (() => ApnsConfig | undefined); webPush?: WebPushConfig };
  /** Overrides the senders built from `push` (tests, other push services). */
  pushSenders?: PushSender[];
  settings?: () => Partial<NotifierSettings>;
  /** Zone for quiet hours; default the PC's zone. */
  timeZone?: string;
  locale?: () => Locale;
  /** Turn approval.requested events into needs-you alerts with approve/deny buttons. Default true. */
  approvalAlerts?: boolean;
  /** Pushes for important-change per hour; the rest goes to the summary. needs-you is never capped. Default 10. */
  maxChangePushesPerHour?: number;
  /** Per agent and day (notify tool): important-change alerts (the rest goes to the summary) and info notices. */
  agentLimits?: { changesPerDay?: number; infoPerDay?: number };
  now?: Clock;
  log?: Logger;
}

interface Alert {
  title: string;
  body: string;
  priority: SummaryItem["priority"];
  reason: "needs-you" | "important-change";
  link?: string;
  approvalId?: string;
}

const DEDUPE_MS = 15 * 60_000;
const SUMMARY_LINES = 30;
const HELD_CHECK_MS = 30_000;
const HELD_MAX = 50;
const DAY_MS = 86_400_000;

export function createNotifier(deps: NotifierDeps): TeamBotNotifier {
  const { db } = deps;
  migrate(db);
  const now = deps.now ?? systemClock;
  const clock = () => now().getTime();
  const iso = (ms: number) => new Date(ms).toISOString();
  const log = deps.log ?? consoleLogger;
  const t = translator(deps.locale ?? (() => "en"));
  const settings = (): Partial<NotifierSettings> => ({ phone: true, ...deps.settings?.() });
  const presence = new PresenceTracker(clock);
  const limiter = (name: string, max: number, windowMs: number) => new Limiter(db, name, max, windowMs, clock);
  const changePushes = limiter("change-push", deps.maxChangePushesPerHour ?? 10, 3_600_000);
  const recent = limiter("dedupe", 1, DEDUPE_MS);
  const agentChanges = limiter("agent-change", deps.agentLimits?.changesPerDay ?? 3, DAY_MS);
  const agentInfos = limiter("agent-info", deps.agentLimits?.infoPerDay ?? 20, DAY_MS);
  const pending = new Set<Promise<void>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let heldTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  let apns: ApnsSender | undefined;
  let webPush: WebPushSender | undefined;
  const senders: PushSender[] = deps.pushSenders ?? [];
  if (!deps.pushSenders && deps.vault) {
    if (deps.push?.apns) senders.push((apns = createApnsSender({ vault: deps.vault, config: deps.push.apns, now: clock })));
    if (deps.push?.webPush) senders.push((webPush = createWebPushSender({ vault: deps.vault, config: deps.push.webPush, now })));
  }

  function track(p: Promise<void>): void {
    const q = p.catch((err: unknown) => log.error("notification delivery failed", { error: err instanceof Error ? err.message : String(err) }));
    pending.add(q);
    void q.finally(() => pending.delete(q));
  }

  function stillWaiting(approvalId: string | undefined): boolean {
    if (!approvalId || !deps.approvals) return true;
    return deps.approvals.pending().some((a) => a.id === approvalId);
  }

  function queueSummary(n: NotificationInput): void {
    db.run("DELETE FROM gateway_summary WHERE at < ?", [iso(clock() - 30 * DAY_MS)]);
    db.run("INSERT INTO gateway_summary (id, at, title, body, priority, reason, link) VALUES (?, ?, ?, ?, ?, ?, ?)", [
      newId("ntf"),
      now().toISOString(),
      n.title,
      n.body,
      n.priority,
      n.reason,
      n.link ?? null,
    ]);
  }

  async function deliverPush(device: Device, sender: PushSender, msg: PushMessage): Promise<PushResult> {
    const res: PushResult = await sender.send(device, msg).catch((err: unknown) => ({ ok: false, gone: false, error: err instanceof Error ? err.message : String(err) }));
    if (res.ok) return res;
    if (res.gone) deps.gateway?.setPushToken(device.id, undefined);
    log.warn(`${sender.kind}: push failed`, { device: device.id, error: res.error });
    return res;
  }

  async function pushOut(a: Alert): Promise<void> {
    if (!stillWaiting(a.approvalId)) return;
    const msg: PushMessage = {
      title: a.title,
      body: a.body,
      ...(a.link ? { link: a.link } : {}),
      tag: a.approvalId ? `apr-${a.approvalId}` : `n-${sha256(`${a.title}|${a.link ?? ""}`).slice(0, 16)}`,
      kind: a.approvalId ? "approval" : a.reason,
      ...(a.approvalId ? { approvalId: a.approvalId } : {}),
      urgent: a.priority === "urgent",
    };
    if (settings().phone !== false && deps.gateway) {
      for (const device of deps.gateway.pushTargets()) {
        const sender = senders.find((s) => s.accepts(device));
        if (sender) await deliverPush(device, sender, msg);
      }
    }
    await deps.gateway?.sendToOwners({
      text: a.body ? `${a.title}\n\n${a.body}` : a.title,
      ...(a.approvalId ? { actions: approvalActions(t, a.approvalId), group: `approval:${a.approvalId}` } : {}),
      priority: a.priority,
    });
  }

  function schedule(): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (closed) return;
    const next = db.get<{ d: string | null }>("SELECT MIN(deliver_after) AS d FROM gateway_deferred")?.d;
    if (!next) return;
    const delay = Math.max(0, Math.min(Date.parse(next) - clock(), 2_147_000_000));
    timer = setTimeout(() => track(releaseDeferred()), delay);
    timer.unref?.();
  }

  async function releaseDeferred(): Promise<void> {
    const due = db.all<{ id: string; json: string }>("SELECT id, json FROM gateway_deferred WHERE deliver_after <= ? ORDER BY at", [now().toISOString()]);
    for (const row of due) db.run("DELETE FROM gateway_deferred WHERE id = ?", [row.id]);
    schedule();
    for (const row of due) route(JSON.parse(row.json) as Alert);
  }

  /** Held alerts are stored: a restart while the user sits at the PC must not lose a needs-you. */
  function hold(a: Alert): void {
    db.tx(() => {
      db.run("INSERT INTO gateway_held (id, at, approval_id, json) VALUES (?, ?, ?, ?)", [newId("ntf"), now().toISOString(), a.approvalId ?? null, JSON.stringify(a)]);
      db.run("DELETE FROM gateway_held WHERE id NOT IN (SELECT id FROM gateway_held ORDER BY at DESC, rowid DESC LIMIT ?)", [HELD_MAX]);
    });
    watchHeld();
  }

  function heldCount(): number {
    db.run("DELETE FROM gateway_held WHERE at < ?", [iso(clock() - HOLD_MS)]);
    return db.get<{ n: number }>("SELECT COUNT(*) AS n FROM gateway_held")?.n ?? 0;
  }

  /** The desktop shell stops reporting when the PC sleeps or the app closes: a held alert must not wait forever. */
  function watchHeld(): void {
    if (heldTimer || closed) return;
    heldTimer = setTimeout(() => {
      heldTimer = undefined;
      if (!heldCount()) return;
      if (presence.where() === "pc") watchHeld();
      else releaseHeld();
    }, HELD_CHECK_MS);
    heldTimer.unref?.();
  }

  function releaseHeld(): void {
    if (heldTimer) clearTimeout(heldTimer);
    heldTimer = undefined;
    const rows = db.tx(() => {
      const list = db.all<{ json: string }>("SELECT json FROM gateway_held WHERE at >= ? ORDER BY at, rowid", [iso(clock() - HOLD_MS)]);
      db.run("DELETE FROM gateway_held");
      return list;
    });
    for (const r of rows) route(JSON.parse(r.json) as Alert);
  }

  function defer(a: Alert, until: Date): void {
    db.run("INSERT INTO gateway_deferred (id, at, deliver_after, json) VALUES (?, ?, ?, ?)", [newId("ntf"), now().toISOString(), until.toISOString(), JSON.stringify(a)]);
    schedule();
  }

  /** Phone and channels, unless the user is at the PC or it is quiet time. */
  function route(a: Alert): void {
    const s = settings();
    if (presence.where() === "pc" && !s.alwaysPhone) {
      if (a.reason === "needs-you") hold(a);
      return;
    }
    const quiet = parseQuietHours(s.quietHours);
    if (a.priority !== "urgent" && inQuietHours(quiet, now(), deps.timeZone)) return defer(a, quietEnd(quiet!, now(), deps.timeZone));
    track(pushOut(a));
  }

  function alert(a: Alert): "alert" | "summary" {
    deps.bus?.publish({
      type: "notification",
      data: { title: a.title, body: a.body, priority: a.priority, reason: a.reason, ...(a.link ? { link: a.link } : {}) },
    });
    if (a.reason === "important-change" && a.priority !== "urgent" && !changePushes.hit("push")) {
      queueSummary(a);
      return "summary";
    }
    route(a);
    return "alert";
  }

  presence.onAway(releaseHeld);

  const unsubscribe = deps.bus?.subscribe(
    (e) => {
      if (e.type === "approval.requested" && deps.approvalAlerts !== false) {
        const a = e.data;
        alert({ title: a.title, body: a.explanation, priority: "high", reason: "needs-you", approvalId: a.id });
      } else if (e.type === "approval.resolved") {
        const a: Approval = e.data;
        db.run("DELETE FROM gateway_held WHERE approval_id = ?", [a.id]);
        for (const row of db.all<{ id: string; json: string }>("SELECT id, json FROM gateway_deferred")) {
          if ((JSON.parse(row.json) as Alert).approvalId === a.id) db.run("DELETE FROM gateway_deferred WHERE id = ?", [row.id]);
        }
        if (deps.gateway) track(deps.gateway.closeActions(`approval:${a.id}`, approvalNote(t, a)));
      }
    },
    (e) => e.type === "approval.requested" || e.type === "approval.resolved",
  );

  schedule();
  if (heldCount()) watchHeld();

  function clean(input: NotificationInput): NotificationInput {
    return {
      title: String(input.title ?? "").slice(0, 200),
      body: String(input.body ?? "").slice(0, 4000),
      priority: input.priority,
      reason: input.reason,
      ...(input.link ? { link: String(input.link).slice(0, 500) } : {}),
    };
  }

  function submit(n: NotificationInput, dedupeKey: string): AgentNoticeStatus | "ignored" {
    if (!n.title && !n.body) return "ignored";
    if (!recent.hit(sha256(dedupeKey))) return "duplicate";
    if (n.reason === "summary" || n.reason === "info") {
      queueSummary(n);
      return "summary";
    }
    return alert({ ...n, reason: n.reason });
  }

  const pendingSummary = (): SummaryItem[] =>
    db
      .all<{ id: string; at: string; title: string; body: string; priority: string; reason: string; link: string | null }>(
        "SELECT id, at, title, body, priority, reason, link FROM gateway_summary WHERE delivered_at IS NULL ORDER BY at, rowid",
      )
      .map((r) => ({
        id: r.id,
        at: r.at,
        title: r.title,
        body: r.body,
        priority: r.priority as SummaryItem["priority"],
        reason: r.reason as SummaryItem["reason"],
        ...(r.link ? { link: r.link } : {}),
      }));

  return {
    notify(input) {
      const n = clean(input);
      submit(n, `${n.reason}|${n.title}|${n.body}|${n.link ?? ""}`);
    },

    notifyFromAgent(agent, notice, ctx) {
      let reason = notice.reason;
      if (reason === "important-change" && !agentChanges.hit(agent.id)) reason = "info";
      if (reason === "info" && !agentInfos.hit(agent.id)) return "rate-limited";
      const link = ctx?.runId ? `/runs?${new URLSearchParams({ ...(ctx.taskId ? { task: ctx.taskId } : {}), run: ctx.runId })}` : undefined;
      const n = clean({
        title: t("notify.agentTitle", { agent: agent.name || agent.id, title: notice.title.trim() }),
        body: notice.body?.trim() ?? "",
        priority: notice.priority ?? "normal",
        reason,
        ...(link ? { link } : {}),
      });
      const status = submit(n, `agent|${agent.id}|${n.title}|${n.body}`);
      return status === "ignored" ? "duplicate" : status;
    },

    reportPresence: (p) => presence.report(p),
    where: (): Where => presence.where(),

    pendingSummary,

    async flushSummary() {
      housekeeping(db, clock());
      const items = pendingSummary();
      if (!items.length) return { count: 0 };
      const lines = items.slice(0, SUMMARY_LINES).map((i) => {
        const detail = i.body.split(/\r?\n/)[0]?.trim();
        return `• ${i.title}${detail ? ` — ${detail}` : ""}`;
      });
      if (items.length > SUMMARY_LINES) lines.push(t("summary.more", { count: items.length - SUMMARY_LINES }));
      const text = `${t("summary.intro", { count: items.length })}\n${lines.join("\n")}`;
      const at = now().toISOString();
      db.tx(() => {
        for (const i of items) db.run("UPDATE gateway_summary SET delivered_at = ? WHERE id = ?", [at, i.id]);
      });
      deps.bus?.publish({ type: "notification", data: { title: t("summary.title"), body: text, priority: "low", reason: "summary" } });
      if (settings().summaryToChannels && deps.gateway) await deps.gateway.sendToOwners({ text: `${t("summary.title")}\n\n${text}`, priority: "low" });
      return { count: items.length, text };
    },

    async idle() {
      while (pending.size) await Promise.all([...pending]);
    },

    webPushPublicKey: async () => (webPush ? await webPush.publicKey() : undefined),

    async testPush() {
      const msg: PushMessage = { title: t("push.testTitle"), body: t("push.testBody"), tag: "teambot-test", kind: "test", urgent: false };
      const out: PushTestLine[] = [];
      for (const device of deps.gateway?.pushTargets() ?? []) {
        const sender = senders.find((s) => s.accepts(device));
        if (!sender) {
          out.push({ deviceId: device.id, name: device.name, ok: false, error: t("push.noSender") });
          continue;
        }
        const res = await deliverPush(device, sender, msg);
        out.push({ deviceId: device.id, name: device.name, ok: res.ok, ...(res.ok ? {} : { error: res.error }) });
      }
      return out;
    },

    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      if (heldTimer) clearTimeout(heldTimer);
      heldTimer = undefined;
      unsubscribe?.();
      apns?.close();
    },
  };
}
