import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Approval, Device, Presence } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { createNotifier, createSummaryJob, inQuietHours, parseQuietHours, quietEnd, type NotifierDeps, type NotifierSettings, type PushMessage, type PushResult, type PushSender } from "../src/index.ts";
import { approval, quietLog } from "./helpers.ts";

const at = (idleSeconds: number, locked: boolean): Presence => ({ idleSeconds, locked, shell: "desktop" });

const iphone = (): Device => ({ id: "dev_phone", name: "iPhone", platform: "ios", pushToken: "ab".repeat(32), pairedAt: "2026-12-01T00:00:00Z", revoked: false });

function setup(
  opts: { settings?: Partial<NotifierSettings>; pending?: Approval[]; result?: PushResult; db?: Db; maxChange?: number; throws?: boolean; agentLimits?: NotifierDeps["agentLimits"] } = {},
) {
  const db = opts.db ?? Db.memory();
  const bus = new EventLog(db);
  const devices = [iphone()];
  const pushed: PushMessage[] = [];
  const owners: { text: string; actions?: { id: string; label: string }[]; group?: string }[] = [];
  const closed: { group: string; note: string }[] = [];
  const sender: PushSender = {
    kind: "apns",
    accepts: (d) => d.platform === "ios",
    send: async (_d, msg) => {
      if (opts.throws) throw new Error("bad key");
      return (pushed.push(msg), opts.result ?? { ok: true });
    },
  };
  const pending = opts.pending;
  const notifier = createNotifier({
    db,
    bus,
    log: quietLog,
    timeZone: "UTC",
    pushSenders: [sender],
    settings: () => opts.settings ?? {},
    ...(pending ? { approvals: { pending: () => pending } } : {}),
    ...(opts.maxChange ? { maxChangePushesPerHour: opts.maxChange } : {}),
    ...(opts.agentLimits ? { agentLimits: opts.agentLimits } : {}),
    gateway: {
      pushTargets: () => devices.filter((d) => d.pushToken),
      setPushToken: (id, token) => {
        const d = devices.find((x) => x.id === id)!;
        if (token) d.pushToken = token;
        else delete d.pushToken;
        return { id: d.id, name: d.name, platform: d.platform, pairedAt: d.pairedAt, revoked: d.revoked, hasPush: !!d.pushToken };
      },
      sendToOwners: async (m) => (owners.push(m), 1),
      closeActions: async (group, note) => void closed.push({ group, note }),
    },
  });
  const events = () => bus.since(0).filter((e) => e.type === "notification");
  return { db, bus, notifier, devices, pushed, owners, closed, events };
}

const needsYou = { title: "Budget bijna op", body: "De SEO-agent heeft 90% van zijn maandbudget gebruikt.", priority: "high" as const, reason: "needs-you" as const };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-12-08T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

describe("Notifier: quiet unless useful", () => {
  it("never pushes info or summary items; they wait for the daily summary", async () => {
    const s = setup();
    s.notifier.notify({ title: "Routine klaar", body: "Niets te doen.", priority: "low", reason: "info" });
    s.notifier.notify({ title: "Rankings gemeten", body: "Geen veranderingen.", priority: "normal", reason: "summary" });
    await s.notifier.idle();
    expect(s.pushed).toEqual([]);
    expect(s.owners).toEqual([]);
    expect(s.events()).toEqual([]);
    expect(s.notifier.pendingSummary().map((i) => i.title)).toEqual(["Routine klaar", "Rankings gemeten"]);
  });

  it("the daily summary says nothing when there is nothing to say", async () => {
    const s = setup({ settings: { phone: true, summaryToChannels: true } });
    expect(await s.notifier.flushSummary()).toEqual({ count: 0 });
    expect(s.events()).toEqual([]);
    expect(s.owners).toEqual([]);
  });

  it("the daily summary lists each item once", async () => {
    const s = setup();
    s.notifier.notify({ title: "Routine klaar", body: "Niets te doen.\nDetails volgen", priority: "low", reason: "info" });
    const out = await s.notifier.flushSummary();
    expect(out.count).toBe(1);
    expect(out.text).toContain("• Routine klaar — Niets te doen.");
    expect(out.text).not.toContain("Details volgen");
    expect(s.events().map((e) => e.data.reason)).toEqual(["summary"]);
    expect(s.owners).toEqual([]);
    expect(await s.notifier.flushSummary()).toEqual({ count: 0 });
  });

  it("pushes needs-you to the phone and paired channel owners when nobody reports presence", async () => {
    const s = setup();
    s.notifier.notify(needsYou);
    await s.notifier.idle();
    expect(s.pushed).toHaveLength(1);
    expect(s.pushed[0]).toMatchObject({ title: "Budget bijna op", kind: "needs-you", urgent: false });
    expect(s.owners[0]?.text).toBe("Budget bijna op\n\nDe SEO-agent heeft 90% van zijn maandbudget gebruikt.");
    expect(s.events().map((e) => e.data.reason)).toEqual(["needs-you"]);
  });

  it("at the PC only the desktop event; a held needs-you goes to the phone when the user walks away", async () => {
    const s = setup();
    expect(s.notifier.reportPresence(at(5, false))).toBe("pc");
    s.notifier.notify(needsYou);
    s.notifier.notify({ title: "Positie gestegen", body: "/pricing staat op 3.", priority: "normal", reason: "important-change" });
    await s.notifier.idle();
    expect(s.events()).toHaveLength(2);
    expect(s.pushed).toEqual([]);
    expect(s.notifier.reportPresence(at(0, true))).toBe("away");
    await s.notifier.idle();
    expect(s.pushed.map((p) => p.title)).toEqual(["Budget bijna op"]);
  });

  it("does not push a held approval that was decided in the meantime", async () => {
    const a = approval();
    const s = setup({ pending: [] });
    s.notifier.reportPresence(at(0, false));
    s.bus.publish({ type: "approval.requested", data: a });
    s.notifier.reportPresence(at(600, false));
    await s.notifier.idle();
    expect(s.pushed).toEqual([]);
  });

  it("turns approval requests into needs-you with buttons, and closes them when resolved", async () => {
    const a = approval();
    const s = setup({ pending: [a] });
    s.bus.publish({ type: "approval.requested", data: a });
    await s.notifier.idle();
    expect(s.pushed[0]).toMatchObject({ kind: "approval", approvalId: a.id, tag: `apr-${a.id}` });
    expect(s.owners[0]?.actions?.map((x) => x.id)).toEqual([`approval:${a.id}:approve`, `approval:${a.id}:deny`]);
    expect(s.owners[0]?.group).toBe(`approval:${a.id}`);
    s.bus.publish({ type: "approval.resolved", data: { ...a, status: "approved", decidedVia: "phone" } });
    await s.notifier.idle();
    expect(s.closed).toEqual([{ group: `approval:${a.id}`, note: "Approved via the phone" }]);
  });

  it("defers pushes during quiet hours to their end; urgent ones go through", async () => {
    vi.setSystemTime(new Date("2026-12-08T23:00:00Z"));
    const s = setup({ settings: { phone: true, quietHours: "22:00-07:00" } });
    s.notifier.notify(needsYou);
    s.notifier.notify({ title: "Site offline", body: "voorbeeld.nl geeft 500.", priority: "urgent", reason: "important-change" });
    await s.notifier.idle();
    expect(s.pushed.map((p) => p.title)).toEqual(["Site offline"]);
    expect(s.events()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(7 * 3_600_000);
    await s.notifier.idle();
    expect(s.pushed.map((p) => p.title)).toEqual(["Site offline"]);
    await vi.advanceTimersByTimeAsync(3_600_000);
    await s.notifier.idle();
    expect(s.pushed.map((p) => p.title)).toEqual(["Site offline", "Budget bijna op"]);
    s.notifier.close();
  });

  it("deferred pushes survive a restart", async () => {
    vi.setSystemTime(new Date("2026-12-08T23:00:00Z"));
    const db = Db.memory();
    const first = setup({ db, settings: { phone: true, quietHours: "22:00-07:00" } });
    first.notifier.notify(needsYou);
    first.notifier.close();
    const second = setup({ db, settings: { phone: true, quietHours: "22:00-07:00" } });
    await vi.advanceTimersByTimeAsync(8 * 3_600_000);
    await second.notifier.idle();
    expect(second.pushed.map((p) => p.title)).toEqual(["Budget bijna op"]);
    second.notifier.close();
  });

  it("ignores the same notification twice within 15 minutes", async () => {
    const s = setup();
    s.notifier.notify(needsYou);
    s.notifier.notify(needsYou);
    await s.notifier.idle();
    expect(s.pushed).toHaveLength(1);
    vi.setSystemTime(new Date("2026-12-08T12:16:00Z"));
    s.notifier.notify(needsYou);
    await s.notifier.idle();
    expect(s.pushed).toHaveLength(2);
  });

  it("caps important-change pushes per hour; the rest goes to the summary", async () => {
    const s = setup({ maxChange: 2 });
    for (let i = 1; i <= 4; i++) s.notifier.notify({ title: `Wijziging ${i}`, body: "", priority: "normal", reason: "important-change" });
    s.notifier.notify(needsYou);
    await s.notifier.idle();
    expect(s.pushed.map((p) => p.title)).toEqual(["Wijziging 1", "Wijziging 2", "Budget bijna op"]);
    expect(s.notifier.pendingSummary().map((i) => i.title)).toEqual(["Wijziging 3", "Wijziging 4"]);
  });

  it("removes a push token the push service reports as gone", async () => {
    const s = setup({ result: { ok: false, gone: true, error: "APNs: Unregistered" } });
    s.notifier.notify(needsYou);
    await s.notifier.idle();
    expect(s.devices[0]?.pushToken).toBeUndefined();
  });

  it("sends the test notification now, also at the PC, in quiet hours and with phone pushes off, and reports per device", async () => {
    const s = setup({ settings: { phone: false, quietHours: "00:00-23:59" } });
    s.devices.push({ id: "dev_browser", name: "Laptop", platform: "web", pushToken: "{}", pairedAt: "", revoked: false });
    s.notifier.reportPresence(at(0, false));
    expect(await s.notifier.testPush()).toEqual([
      { deviceId: "dev_phone", name: "iPhone", ok: true },
      { deviceId: "dev_browser", name: "Laptop", ok: false, error: "No push service set up for this device" },
    ]);
    expect(s.pushed).toEqual([{ title: "TeamBot test notification", body: expect.any(String), tag: "teambot-test", kind: "test", urgent: false }]);
    expect(s.events()).toEqual([]);
  });

  it("a test notification that finds the device token gone removes it and says why", async () => {
    const s = setup({ result: { ok: false, gone: true, error: "APNs: Unregistered" } });
    expect(await s.notifier.testPush()).toEqual([{ deviceId: "dev_phone", name: "iPhone", ok: false, error: "APNs: Unregistered" }]);
    expect(s.devices[0]?.pushToken).toBeUndefined();
    expect(await s.notifier.testPush()).toEqual([]);
  });

  it("a held needs-you still reaches the phone when the desktop app stops reporting (PC asleep)", async () => {
    const s = setup();
    s.notifier.reportPresence(at(0, false));
    s.notifier.notify(needsYou);
    await vi.advanceTimersByTimeAsync(30_000);
    await s.notifier.idle();
    expect(s.pushed).toEqual([]);
    await vi.advanceTimersByTimeAsync(90_000);
    await s.notifier.idle();
    expect(s.notifier.where()).toBe("unknown");
    expect(s.pushed.map((p) => p.title)).toEqual(["Budget bijna op"]);
    s.notifier.close();
  });

  it("a needs-you held back by quiet hours waits at the PC instead of being dropped", async () => {
    vi.setSystemTime(new Date("2026-12-08T23:00:00Z"));
    const s = setup({ settings: { phone: true, quietHours: "22:00-07:00" } });
    s.notifier.notify(needsYou);
    await vi.advanceTimersByTimeAsync(8 * 3_600_000 - 20_000);
    s.notifier.reportPresence(at(0, false));
    await vi.advanceTimersByTimeAsync(25_000);
    await s.notifier.idle();
    expect(s.pushed).toEqual([]);
    s.notifier.reportPresence(at(0, true));
    await s.notifier.idle();
    expect(s.pushed.map((p) => p.title)).toEqual(["Budget bijna op"]);
    s.notifier.close();
  });

  it("a failing push sender does not stop delivery to paired channel owners", async () => {
    const s = setup({ throws: true });
    s.notifier.notify(needsYou);
    await s.notifier.idle();
    expect(s.owners).toHaveLength(1);
  });

  it("drops summary items nobody summarised within 30 days", async () => {
    const s = setup();
    s.notifier.notify({ title: "Oud", body: "", priority: "low", reason: "info" });
    vi.setSystemTime(new Date("2027-01-09T12:00:00Z"));
    s.notifier.notify({ title: "Nieuw", body: "", priority: "low", reason: "info" });
    expect(s.notifier.pendingSummary().map((i) => i.title)).toEqual(["Nieuw"]);
  });

  it("with phone pushes off, still reaches paired channel owners", async () => {
    const s = setup({ settings: { phone: false } });
    s.notifier.notify(needsYou);
    await s.notifier.idle();
    expect(s.pushed).toEqual([]);
    expect(s.owners).toHaveLength(1);
  });

  it("a held needs-you survives a restart and reaches the phone once nobody reports being at the PC", async () => {
    const db = Db.memory();
    const first = setup({ db });
    first.notifier.reportPresence(at(0, false));
    first.notifier.notify(needsYou);
    await first.notifier.idle();
    expect(first.pushed).toEqual([]);
    first.notifier.close();
    const second = setup({ db });
    await vi.advanceTimersByTimeAsync(30_000);
    await second.notifier.idle();
    expect(second.pushed.map((p) => p.title)).toEqual(["Budget bijna op"]);
    second.notifier.close();
  });

  it("a held approval that was decided is gone, also after a restart", async () => {
    const db = Db.memory();
    const a = approval();
    const first = setup({ db });
    first.notifier.reportPresence(at(0, false));
    first.bus.publish({ type: "approval.requested", data: a });
    first.bus.publish({ type: "approval.resolved", data: { ...a, status: "approved", decidedVia: "dashboard" } });
    first.notifier.close();
    const second = setup({ db });
    await vi.advanceTimersByTimeAsync(60_000);
    await second.notifier.idle();
    expect(second.pushed).toEqual([]);
    second.notifier.close();
  });

  it("does not repeat a notification after a restart within 15 minutes", async () => {
    const db = Db.memory();
    const first = setup({ db });
    first.notifier.notify(needsYou);
    await first.notifier.idle();
    first.notifier.close();
    const second = setup({ db });
    second.notifier.notify(needsYou);
    await second.notifier.idle();
    expect(first.pushed).toHaveLength(1);
    expect(second.pushed).toEqual([]);
  });

  it("the daily summary job prunes old button rows and expired limiter hits, and says nothing when empty", async () => {
    const s = setup();
    const insert = "INSERT INTO gateway_actions (token, action_id, label, channel, chat_id, text, created_at) VALUES (?, 'x', 'x', 'telegram', '1', 't', ?)";
    s.db.run(insert, ["old", "2026-10-01T00:00:00.000Z"]);
    s.db.run(insert, ["new", "2026-12-08T00:00:00.000Z"]);
    s.db.run("INSERT INTO gateway_hits (key, at, until) VALUES ('test:old', 1, 2)");
    const job = createSummaryJob(s.notifier);
    const run = () => job({} as never, {} as never);
    expect(await run()).toEqual({ nothing: true, important: false, needsYou: false });
    expect(s.db.all("SELECT token FROM gateway_actions")).toEqual([{ token: "new" }]);
    expect(s.db.all("SELECT key FROM gateway_hits WHERE key = 'test:old'")).toEqual([]);
    expect(s.events()).toEqual([]);
    s.notifier.notify({ title: "Routine klaar", body: "", priority: "low", reason: "info" });
    expect(await run()).toEqual({ nothing: false, important: false, needsYou: false, summary: "Daily summary sent (1)." });
    expect(s.events().map((e) => e.data.reason)).toEqual(["summary"]);
  });
});

describe("Notifier: agent notices", () => {
  const seo = { id: "agt_seo", name: "SEO" };

  it("info waits for the summary; an important change goes out with the agent's name and a link to the run", async () => {
    const s = setup();
    expect(s.notifier.notifyFromAgent(seo, { title: "Sitemap bijgewerkt", reason: "info" }, { runId: "run_1" })).toBe("summary");
    expect(s.notifier.notifyFromAgent(seo, { title: "/pricing staat op 3", body: "Was 9.", reason: "important-change" }, { runId: "run_2", taskId: "tsk_1" })).toBe("alert");
    await s.notifier.idle();
    expect(s.pushed).toHaveLength(1);
    expect(s.pushed[0]).toMatchObject({ title: "SEO: /pricing staat op 3", body: "Was 9.", link: "/runs?task=tsk_1&run=run_2", kind: "important-change" });
    expect(s.events().map((e) => e.data)).toEqual([{ title: "SEO: /pricing staat op 3", body: "Was 9.", priority: "normal", reason: "important-change", link: "/runs?task=tsk_1&run=run_2" }]);
    expect(s.notifier.pendingSummary().map((i) => i.title)).toEqual(["SEO: Sitemap bijgewerkt"]);
  });

  it("caps important changes per agent and day, also across a restart; the rest goes to the summary", async () => {
    const db = Db.memory();
    const first = setup({ db, agentLimits: { changesPerDay: 2 } });
    for (const n of [1, 2]) expect(first.notifier.notifyFromAgent(seo, { title: `Wijziging ${n}`, reason: "important-change" })).toBe("alert");
    first.notifier.close();
    const second = setup({ db, agentLimits: { changesPerDay: 2 } });
    expect(second.notifier.notifyFromAgent(seo, { title: "Wijziging 3", reason: "important-change" })).toBe("summary");
    expect(second.notifier.notifyFromAgent({ id: "agt_ads", name: "Ads" }, { title: "Wijziging 4", reason: "important-change" })).toBe("alert");
    vi.setSystemTime(new Date("2026-12-09T12:00:01Z"));
    expect(second.notifier.notifyFromAgent(seo, { title: "Wijziging 5", reason: "important-change" })).toBe("alert");
    await second.notifier.idle();
    expect(second.notifier.pendingSummary().map((i) => i.title)).toEqual(["SEO: Wijziging 3"]);
    second.notifier.close();
  });

  it("refuses info notices over the daily limit and drops repeats", () => {
    const s = setup({ agentLimits: { infoPerDay: 2 } });
    expect(s.notifier.notifyFromAgent(seo, { title: "Een", reason: "info" })).toBe("summary");
    expect(s.notifier.notifyFromAgent(seo, { title: "Een", reason: "info" })).toBe("duplicate");
    expect(s.notifier.notifyFromAgent(seo, { title: "Twee", reason: "info" })).toBe("rate-limited");
    expect(s.notifier.pendingSummary().map((i) => i.title)).toEqual(["SEO: Een"]);
  });
});

describe("quiet hours", () => {
  it("wrap midnight and end at the right moment", () => {
    const q = parseQuietHours("22:00-07:00")!;
    expect(inQuietHours(q, new Date("2026-12-08T23:30:00Z"), "UTC")).toBe(true);
    expect(inQuietHours(q, new Date("2026-12-08T06:59:00Z"), "UTC")).toBe(true);
    expect(inQuietHours(q, new Date("2026-12-08T07:00:00Z"), "UTC")).toBe(false);
    expect(quietEnd(q, new Date("2026-12-08T23:30:00Z"), "UTC").toISOString()).toBe("2026-12-09T07:00:00.000Z");
    expect(inQuietHours(q, new Date("2026-12-08T22:30:00Z"), "Europe/Amsterdam")).toBe(true);
    expect(parseQuietHours("nonsense")).toBeUndefined();
    expect(parseQuietHours("25:00-07:00")).toBeUndefined();
  });
});
