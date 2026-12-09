import { createPrivateKey } from "node:crypto";
import {
  APNS_LOGIN_ID,
  DEVICE_COOKIE,
  DEVICE_COOKIE_MAX_AGE_S,
  Job,
  PROVIDER_KEY_FIELD,
  SESSION_COOKIE,
  TaskStatus,
  nowIso,
  providerLoginId,
  type Clock,
  type Login,
  type McpServerStatus,
  type MemoryItem,
  type Settings,
} from "@teambot/contracts";
import { allLoopback, isAllowedOrigin, isLoopbackAddress, requestHosts } from "./auth.ts";
import { readLatestEval } from "./evals-latest.ts";
import { readLicenses } from "./licenses.ts";
import { ApiError, actorOf, badRequest, found, need, notFound, type Principal, type Router } from "./http.ts";
import type { NetworkAccess } from "./network.ts";
import type { AvailableServices } from "./services.ts";
import { resumeAll, stopAll } from "./stop-all.ts";
import { buildToday } from "./today.ts";

export interface RouteDeps {
  services: AvailableServices;
  version: string;
  now: Clock;
  startedAt: number;
  sessionToken: string;
  /** GET /session hands the session token to loopback callers. Default true. */
  allowLoopbackBootstrap?: boolean;
  extraOrigins: readonly string[];
  /** TEAMBOT_HOME, for GET /evals/latest; without it that route answers null. */
  home?: string;
  /** prompts/, templates/, skills/ and (installed app) licenses/, for GET /licenses. */
  resourcesDir?: string;
  pairLimiter: { allow(key: string): boolean };
  hookLimiter: { allow(key: string): boolean };
  onShutdownRequest?: () => void;
  network?: Pick<NetworkAccess, "sync" | "status" | "urls">;
}

export { actorOf };

const viaOf = (p: Principal | undefined) => (p?.kind === "device" ? "phone" : "dashboard") as "phone" | "dashboard";
const ok = { ok: true as const };
const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

function sameId(bodyId: string, paramId: string): void {
  if (bodyId !== paramId) throw badRequest("id-mismatch", "the id in the body differs from the id in the path");
}

/** Comma list of enum values (`status=queued,running`) -> array; undefined when absent. */
function enumList<T extends string>(raw: string | undefined, schema: { safeParse(v: unknown): { success: boolean; data?: T } }): T[] | undefined {
  if (!raw) return undefined;
  const out: T[] = [];
  for (const part of raw.split(",")) {
    const r = schema.safeParse(part.trim());
    if (!r.success) throw badRequest("invalid-status", `unknown status "${part.trim()}"`);
    out.push(r.data as T);
  }
  return out;
}

const defined = <T extends Record<string, unknown>>(o: T): { [K in keyof T]?: Exclude<T[K], undefined> } =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };

export function registerRoutes(r: Router, d: RouteDeps): void {
  const s = d.services;

  // ── System ─────────────────────────────────────────────────────────────────────────────
  r.on("health", () => ({ ok: true, version: d.version, uptimeSec: Math.max(0, Math.round((d.now().getTime() - d.startedAt) / 1000)) }));
  r.on("hello", ({ query, c }) => {
    c.header("Cache-Control", "no-store");
    const proof = query.device && query.nonce ? s.gateway?.helloProof(query.device, query.nonce) : undefined;
    return { teambot: 5 as const, version: d.version, ...(proof ? { proof } : {}) };
  });
  // Bootstrap for the dashboard in a plain browser: loopback connection, loopback Host (DNS rebinding) and no
  // foreign Origin. The token is the same one any process of this user can read from TEAMBOT_HOME.
  r.on("session", ({ c }) => {
    if (d.allowLoopbackBootstrap === false) throw new ApiError("bootstrap-disabled", 403, "the session bootstrap is disabled");
    const origin = c.req.header("origin");
    const hosts = requestHosts(c);
    if (!isLoopbackAddress(c.get("remoteAddress")) || !allLoopback(hosts) || (origin && !isAllowedOrigin(origin, hosts[0], d.extraOrigins))) {
      throw new ApiError("loopback-only", 403, "the session is only handed out to this PC");
    }
    c.header("Set-Cookie", `${SESSION_COOKIE}=${encodeURIComponent(d.sessionToken)}; Path=/; HttpOnly; SameSite=Strict`);
    c.header("Cache-Control", "no-store");
    return { token: d.sessionToken };
  });
  r.on("today", () => buildToday(s, d.now()));
  r.on("stopAll", ({ principal }) => stopAll(s, actorOf(principal)));
  r.on("resumeAll", ({ principal }) => resumeAll(s, actorOf(principal)));
  r.on("shutdown", ({ principal }) => {
    if (!d.onShutdownRequest) throw new ApiError("not-implemented", 501, "this engine cannot be shut down over HTTP");
    s.audit?.append(actorOf(principal), "engine.shutdown");
    setTimeout(d.onShutdownRequest, 50).unref?.();
    return ok;
  });
  r.on("network", () => d.network?.status() ?? { enabled: s.settings?.get().network.enabled ?? false, port: 0, addresses: [] });
  r.on("presence", ({ body }) => {
    s.computer?.reportPresence(body);
    return { where: s.notifier?.reportPresence(body) ?? "unknown" };
  });

  // ── Agents & teams ─────────────────────────────────────────────────────────────────────
  r.on("listAgents", () => {
    const reg = need(s, "registry");
    return reg.list().map((agent) => ({ agent, status: reg.status(agent.id) }));
  });
  r.on("getAgent", ({ params }) => found(need(s, "registry").get(params.id), "agent"));
  r.on("draftAgent", ({ body }) => {
    if (body.description.trim() === "") throw badRequest("empty-description", "describe what the agent should do");
    return need(s, "registry").draftAgent(body.description.trim());
  });
  r.on("saveAgent", ({ params, body }) => {
    sameId(body.id, params.id);
    return need(s, "registry").upsert({ ...body, updatedAt: nowIso(d.now) });
  });
  r.on("deleteAgent", ({ params }) => {
    const reg = need(s, "registry");
    const a = found(reg.get(params.id), "agent");
    if (a.isChiefOfStaff) throw new ApiError("cannot-delete-chief-of-staff", 409, "the chief of staff cannot be deleted");
    reg.remove(a.id);
    return ok;
  });
  r.on("listTeams", () => need(s, "registry").teams());
  r.on("saveTeam", ({ params, body }) => {
    sameId(body.id, params.id);
    return need(s, "registry").upsertTeam(body);
  });
  r.on("templates", () => need(s, "registry").templates());
  r.on("installTemplate", ({ params, body }) => {
    const reg = need(s, "registry");
    if (!reg.templates().some((t) => t.slug === params.slug)) throw notFound("template");
    return reg.installTemplate(params.slug, body.overrides);
  });

  // ── Chat, threads, runs ────────────────────────────────────────────────────────────────
  r.on("chat", ({ body }) => {
    if (body.text.trim() === "") throw badRequest("empty-text", "the message is empty");
    return need(s, "orchestrator").chat({ text: body.text, channel: "app", ...defined({ agentId: body.agentId, threadId: body.threadId }) });
  });
  r.on("threads", ({ query }) => need(s, "threads").threads(query.agentId));
  r.on("messages", ({ params }) => {
    const t = need(s, "threads");
    found(t.get(params.id), "thread");
    return t.messages(params.id);
  });
  r.on("listRuns", ({ query }) =>
    need(s, "runtime").list(defined({ agentId: query.agentId, taskId: query.taskId, status: query.status ? [query.status] : undefined, limit: query.limit ?? 100 })),
  );
  r.on("steer", async ({ params, body }) => {
    if (body.text.trim() === "") throw badRequest("empty-text", "the message is empty");
    const rt = need(s, "runtime");
    found(rt.get(params.id), "run");
    await rt.steer(params.id, body.text);
    return ok;
  });
  r.on("stopRun", async ({ params }) => {
    const rt = need(s, "runtime");
    found(rt.get(params.id), "run");
    await rt.stop(params.id);
    return ok;
  });
  r.on("getRun", ({ params }) => {
    const run = found(need(s, "runtime").get(params.id), "run");
    return { run, events: s.bus.forRun(run.id) };
  });

  // ── Tasks & goals ──────────────────────────────────────────────────────────────────────
  r.on("submitTask", ({ body, principal }) => need(s, "orchestrator").submit(body, actorOf(principal)));
  r.on("listTasks", ({ query }) =>
    need(s, "orchestrator").listTasks(defined({ agentId: query.agentId, goalId: query.goalId, status: enumList(query.status, TaskStatus) })),
  );
  r.on("getTask", ({ params }) => {
    const o = need(s, "orchestrator");
    const task = found(o.getTask(params.id), "task");
    return {
      task,
      runs: s.runtime?.list({ taskId: task.id }) ?? [],
      subtasks: o.listTasks().filter((t) => t.parentTaskId === task.id),
      steps: o.steps(task.id),
    };
  });
  // Before taskAction: /tasks/:id/answer would otherwise match /tasks/:id/:action.
  r.on("answerTask", ({ params, body }) => {
    const o = need(s, "orchestrator");
    found(o.getTask(params.id), "task");
    return o.answer(params.id, body.text);
  });
  r.on("taskAction", async ({ params }) => {
    const o = need(s, "orchestrator");
    found(o.getTask(params.id), "task");
    await o[params.action](params.id);
    return found(o.getTask(params.id), "task");
  });
  r.on("listGoals", () => need(s, "orchestrator").goals.list());
  r.on("saveGoal", ({ params, body }) => {
    sameId(body.id, params.id);
    return need(s, "orchestrator").goals.upsert({ ...body, updatedAt: nowIso(d.now) });
  });
  r.on("deleteGoal", ({ params }) => {
    const goals = need(s, "orchestrator").goals;
    found(goals.get(params.id), "goal");
    goals.remove(params.id);
    return ok;
  });
  r.on("goalReadings", ({ params }) => {
    const goals = need(s, "orchestrator").goals;
    found(goals.get(params.id), "goal");
    return goals.readings(params.id);
  });

  // ── Approvals, decisions, changes ──────────────────────────────────────────────────────
  r.on("approvals", ({ query }) =>
    query.status === "decided" ? need(s, "approvals").decided(defined({ since: query.since, limit: query.limit })) : need(s, "approvals").pending());
  r.on("decide", ({ params, body, principal }) => {
    const a = need(s, "approvals");
    const current = found(a.get(params.id), "approval");
    if (current.status !== "pending") throw new ApiError("approval-not-pending", 409, `the approval is already ${current.status}`);
    return a.decide(params.id, body.approve, body.scope, viaOf(principal), actorOf(principal));
  });
  r.on("decisions", ({ query }) => need(s, "council").records(query.status ? { status: [query.status] } : undefined));
  r.on("changes", ({ query }) => need(s, "ledger").list(query.resource ? { resource: query.resource } : undefined));
  r.on("changeStats", ({ query }) => need(s, "ledger").stats(defined({ agentId: query.agentId, since: query.since })));

  // ── Memory ─────────────────────────────────────────────────────────────────────────────
  r.on("memorySearch", ({ body }) => need(s, "memory").search(body));
  r.on("memoryItem", ({ params }) => found(need(s, "memory").get(params.id), "memory item"));
  r.on("memoryHistory", ({ params }) => {
    const m = need(s, "memory");
    const history = m.history(params.id);
    if (history.length === 0 && !m.get(params.id)) throw notFound("memory item");
    return history;
  });
  r.on("memorySave", ({ params, body, principal }) => {
    sameId(body.id, params.id);
    const { createdAt: _c, updatedAt: _u, ...rest } = body satisfies MemoryItem;
    return need(s, "memory").write(rest, actorOf(principal));
  });
  r.on("memoryForget", ({ params, principal }) => {
    const m = need(s, "memory");
    found(m.get(params.id), "memory item");
    m.forget(params.id, actorOf(principal));
    return ok;
  });
  r.on("memoryJournal", () => need(s, "memory").journal(200));
  r.on("memoryUndo", ({ params, principal }) => {
    need(s, "memory").undo(params.id, actorOf(principal));
    return ok;
  });
  r.on("memoryUndoBatch", ({ params, principal }) => need(s, "memory").undoBatch(params.id, actorOf(principal)));

  // ── Skills ─────────────────────────────────────────────────────────────────────────────
  r.on("skills", () => {
    const sk = need(s, "skills");
    const stats = new Map(sk.stats().map((st) => [st.skillId, st]));
    return sk.list().map((meta) => {
      const st = stats.get(meta.id);
      return st ? { meta, stats: st } : { meta };
    });
  });
  r.on("skill", async ({ params }) => {
    const sk = need(s, "skills");
    const meta = found(sk.get(params.id), "skill");
    const body = await sk.body(meta.id);
    const all = sk.stats(meta.id);
    const st = all.find((x) => x.version === meta.version) ?? all[0];
    return st ? { meta, body, stats: st } : { meta, body };
  });
  r.on("installSkill", ({ body }) => need(s, "skills").install(body));
  r.on("skillAction", ({ params }) => {
    const sk = need(s, "skills");
    found(sk.get(params.id), "skill");
    return sk.act(params.id, params.action);
  });

  // ── Knowledge & learning ───────────────────────────────────────────────────────────────
  r.on("knowledge", ({ query }) => need(s, "knowledge").search(query.q ?? "", undefined, 50));
  r.on("watchers", () => need(s, "knowledge").watchers());
  r.on("saveWatcher", ({ params, body }) => {
    sameId(body.id, params.id);
    return need(s, "knowledge").upsertWatcher(body);
  });
  r.on("deleteWatcher", ({ params }) => {
    if (!need(s, "knowledge").removeWatcher(params.id)) throw notFound("watcher");
    return ok;
  });
  r.on("forwardLink", ({ body }) => {
    let url: URL;
    try {
      url = new URL(body.url.trim());
    } catch {
      throw badRequest("invalid-url", "send a full http(s) link");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw badRequest("invalid-url", "send a full http(s) link");
    const agentId = body.agentId ?? s.registry?.chiefOfStaff()?.id;
    if (!agentId) throw new ApiError("no-agent", 409, "there is no chief of staff to judge the link");
    return need(s, "knowledge").evaluateForwarded(url.href, agentId);
  });
  r.on("learning", () => need(s, "knowledge").proposals());
  r.on("learningAction", ({ params }) => need(s, "knowledge").act(params.id, params.action));

  // ── Routines & jobs ────────────────────────────────────────────────────────────────────
  r.on("routines", () => need(s, "scheduler").routines());
  r.on("saveRoutine", ({ params, body }) => {
    sameId(body.id, params.id);
    return need(s, "scheduler").upsertRoutine(body);
  });
  r.on("deleteRoutine", ({ params }) => {
    const sch = need(s, "scheduler");
    found(sch.routines().find((x) => x.id === params.id), "routine");
    sch.removeRoutine(params.id);
    return ok;
  });
  r.on("calendar", ({ query }) => {
    const from = Date.parse(query.from);
    const to = Date.parse(query.to);
    if (Number.isNaN(from) || Number.isNaN(to) || to < from) throw badRequest("invalid-range", "from and to must be dates, from before to");
    if (to - from > 92 * 86_400_000) throw badRequest("range-too-large", "at most 92 days", { maxDays: 92 });
    return need(s, "scheduler").calendar(new Date(from).toISOString(), new Date(to).toISOString());
  });
  r.on("jobs", ({ query }) =>
    need(s, "scheduler").jobs(
      defined({ routineId: query.routineId, agentId: query.agentId, status: enumList(query.status, Job.shape.status), limit: query.limit ?? 100 }),
    ),
  );
  r.on("hook", ({ c, params, body, principal }) => {
    const sch = need(s, "scheduler");
    if (!principal && !d.hookLimiter.allow(c.get("remoteAddress") ?? "unknown")) throw new ApiError("rate-limited", 429, "too many webhook calls");
    const bearer = c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    const token = c.req.header("x-teambot-hook-token") ?? c.req.query("token") ?? (principal ? undefined : bearer);
    const deliveryId = c.req.header("x-teambot-delivery") ?? c.req.header("x-github-delivery") ?? c.req.header("idempotency-key");
    return sch.handleWebhook(params.path, body, { authenticated: principal !== undefined, ...defined({ token, deliveryId }) });
  });

  // ── Logins, computers, host control ────────────────────────────────────────────────────
  const login = (id: string) => found(need(s, "vault").logins().find((l) => l.id === id), "login");
  r.on("logins", () => need(s, "vault").logins());
  r.on("saveLogin", ({ params, body, principal }) => {
    sameId(body.id, params.id);
    return need(s, "vault").upsertLogin(body, actorOf(principal));
  });
  r.on("setLoginSecret", async ({ params, body, principal }) => {
    login(params.id);
    if (Object.keys(body.secret).length === 0) throw badRequest("empty-secret", "the secret has no fields");
    await need(s, "vault").setSecret(params.id, body.secret, actorOf(principal));
    // A channel picks up a new token here; channels whose settings and secret are unchanged are left alone.
    if (s.gateway && s.settings) await s.gateway.configure(s.settings.get().channels).catch((err: unknown) => console.warn("[server] applying channel settings failed:", err instanceof Error ? err.message : err));
    return ok;
  });
  r.on("loginStation", ({ params }) => {
    login(params.id);
    return need(s, "computer").startLoginStation(params.id);
  });
  r.on("finishLoginStation", ({ params }) => {
    login(params.id);
    return need(s, "computer").finishLoginStation(params.id);
  });
  r.on("cancelLoginStation", async ({ params }) => {
    await need(s, "computer").cancelLoginStation(params.id);
    return ok;
  });
  r.on("computers", () => need(s, "computer").sessions());
  r.on("host", () => need(s, "computer").hostState());
  r.on("hostAllow", ({ body }) => need(s, "computer").allowHost(body?.ms));
  r.on("hostStop", ({ principal }) => {
    const state = need(s, "computer").stopHost();
    s.audit?.append(actorOf(principal), "host.stop");
    return state;
  });

  // ── Providers, settings, MCP ───────────────────────────────────────────────────────────
  r.on("providers", () => need(s, "models").status());
  r.on("setProviderKey", async ({ params, body, principal }) => {
    const id = params.id;
    if (!PROVIDER_ID.test(id)) throw badRequest("invalid-provider-id", "provider ids are lowercase letters, digits and dashes");
    const key = body.key.trim();
    if (key.length < 8) throw badRequest("key-too-short", "that does not look like an API key");
    const vault = need(s, "vault");
    const loginId = providerLoginId(id);
    const existing = vault.logins().find((l) => l.id === loginId);
    const at = nowIso(d.now);
    const entry: Login = {
      id: loginId,
      label: existing?.label ?? id,
      service: `provider:${id}`,
      kind: "api-key",
      sites: [],
      allowedAgentIds: [],
      concurrency: "parallel",
      status: "ok",
      lastCheckedAt: at,
      createdAt: existing?.createdAt ?? at,
    };
    const by = actorOf(principal);
    vault.upsertLogin(entry, by);
    await vault.setSecret(loginId, { [PROVIDER_KEY_FIELD]: key }, by);
    if (s.settings) {
      // A first key switches the provider on; an explicit "off" in settings stays off.
      const cur = s.settings.get();
      if (!cur.providers[id]) s.settings.save({ ...cur, providers: { ...cur.providers, [id]: { enabled: true, hasKey: true } } });
    }
    return ok;
  });
  r.on("settings", () => withKeyFlags(need(s, "settings").get(), s));
  r.on("setApnsKey", async ({ body, principal }) => {
    const key = apnsKey(body.key);
    const vault = need(s, "vault");
    const existing = vault.logins().find((l) => l.id === APNS_LOGIN_ID);
    const at = nowIso(d.now);
    const by = actorOf(principal);
    vault.upsertLogin(
      {
        id: APNS_LOGIN_ID,
        label: existing?.label ?? "Apple Push Notifications (APNs)",
        service: "push:apns",
        kind: "api-key",
        sites: [],
        allowedAgentIds: [],
        concurrency: "parallel",
        status: "ok",
        lastCheckedAt: at,
        createdAt: existing?.createdAt ?? at,
      },
      by,
    );
    await vault.setSecret(APNS_LOGIN_ID, { key }, by);
    return ok;
  });
  r.on("pushTest", async () => {
    const apns = withKeyFlags(need(s, "settings").get(), s).push.apns;
    const missing: string[] = [...(["keyId", "teamId", "bundleId"] as const).filter((k) => !apns[k]), ...(apns.hasKey ? [] : ["key"])];
    if (missing.length) throw new ApiError("push-not-configured", 409, `APNs is not set up yet: ${missing.join(", ")} missing`, { missing });
    const notifier = need(s, "notifier");
    if (!notifier.testPush) throw new ApiError("not-implemented", 501, "this engine cannot send a test notification");
    return { results: await notifier.testPush() };
  });
  r.on("saveSettings", async ({ body }) => {
    const store = need(s, "settings");
    const before = store.get();
    const saved = store.save(body);
    const embeddingsChanged = JSON.stringify([before.embeddings, before.routing.embedding]) !== JSON.stringify([saved.embeddings, saved.routing.embedding]);
    if (s.embeddings && embeddingsChanged) {
      try {
        await s.embeddings.apply();
      } catch (err) {
        console.warn("[server] applying the embedding settings failed:", err instanceof Error ? err.message : err);
      }
    }
    // Network access goes on or off with the save (listeners opened or closed, phones cut off at once).
    await d.network?.sync().catch((err: unknown) => console.warn("[server] applying network access failed:", err instanceof Error ? err.message : err));
    if (s.gateway) {
      try {
        await s.gateway.configure(saved.channels);
      } catch (err) {
        // Saved anyway: channel problems show up in GET /channels, they must not lose the person's settings.
        console.warn("[server] applying channel settings failed:", err instanceof Error ? err.message : err);
      }
    }
    return withKeyFlags(saved, s);
  });
  r.on("embeddingModel", () => need(s, "embeddings").status());
  r.on("downloadEmbeddingModel", () => need(s, "embeddings").download());
  r.on("mcpServers", () => {
    const mcp = need(s, "mcp");
    const statuses = new Map(mcp.status().map((st) => [st.id, st]));
    return mcp.servers().map((config) => ({ config, status: statuses.get(config.id) ?? idleStatus(config.id, config.label, !config.enabled) }));
  });
  r.on("saveMcpServer", ({ params, body }) => {
    sameId(body.id, params.id);
    return need(s, "mcp").upsert(body);
  });
  r.on("deleteMcpServer", async ({ params }) => {
    const mcp = need(s, "mcp");
    found(mcp.servers().find((x) => x.id === params.id), "MCP server");
    await mcp.remove(params.id);
    return ok;
  });
  r.on("mcpSignIn", ({ params }) => {
    const mcp = need(s, "mcp");
    found(mcp.servers().find((x) => x.id === params.id), "MCP server");
    return mcp.startAuth(params.id);
  });
  r.on("audit", ({ query }) => need(s, "audit").list(query.from, 500));
  r.on("auditVerify", () => {
    const v = need(s, "audit").verify();
    return v.ok ? { ok: true } : { ok: false, brokenAt: v.brokenAt };
  });
  r.on("evalsLatest", () => (d.home ? readLatestEval(d.home) : null));
  r.on("licenses", () => readLicenses(d.resourcesDir));

  // ── Devices & channels ─────────────────────────────────────────────────────────────────
  r.on("pairingCode", ({ body }) => {
    const purpose = body?.purpose ?? "device";
    const res = need(s, "gateway").createPairingCode(purpose, body?.role ? { role: body.role } : undefined);
    return purpose === "device" ? { ...res, hosts: qrHosts(res.qrPayload) } : res;
  });
  r.on("pair", ({ c, body }) => {
    const ip = c.get("remoteAddress") ?? "unknown";
    if (!d.pairLimiter.allow(ip)) throw new ApiError("rate-limited", 429, "too many pairing attempts, wait a few minutes");
    const device = { name: body.name, platform: body.platform, ...defined({ pushToken: body.pushToken }) };
    const res = need(s, "gateway").redeemPairingCode(body.code.trim().toUpperCase(), device, { clientKey: ip });
    if (!res) throw badRequest("invalid-or-expired-code", "the code is wrong or has expired");
    return res;
  });
  r.on("devices", () => need(s, "gateway").devices());
  r.on("revokeDevice", ({ params, principal }) => {
    if (principal?.kind === "device" && principal.device.id !== params.id) throw new ApiError("forbidden", 403, "a phone can only unpair itself");
    const g = need(s, "gateway");
    found(g.devices().find((x) => x.id === params.id), "device");
    g.revokeDevice(params.id);
    return ok;
  });
  r.on("setPushToken", ({ params, body, principal }) => {
    if (principal?.kind === "device" && principal.device.id !== params.id) throw new ApiError("forbidden", 403, "a phone can only change its own push token");
    return found(need(s, "gateway").setPushToken(params.id, body.pushToken), "device");
  });
  // The dashboard on a paired device: the page (same origin, token in a header) gets the device cookie, so its web
  // view loads pages, assets and live views without a token in a URL. The cookie only reads (see authenticate).
  r.on("dashboardSession", ({ c, principal }) => {
    if (principal?.kind !== "device" || principal.via !== "bearer") throw new ApiError("device-only", 403, "only a paired device can open the dashboard this way");
    if (!sameOrigin(c.req.header("origin"), requestHosts(c)[0])) throw new ApiError("origin-not-allowed", 403, "only a page of this engine may ask for the dashboard cookie");
    const token = c.req.header("authorization")!.replace(/^Bearer\s+/i, "").trim();
    // Max-Age: the web view keeps the cookie across app restarts; revoking the device still ends it on the next request.
    c.header("Set-Cookie", `${DEVICE_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${DEVICE_COOKIE_MAX_AGE_S}; HttpOnly; SameSite=Strict`);
    c.header("Cache-Control", "no-store");
    return ok;
  });
  r.on("pushKey", async () => {
    const publicKey = await s.notifier?.webPushPublicKey();
    return publicKey ? { publicKey } : {};
  });
  r.on("channels", () => need(s, "gateway").status());
  r.on("channelSenders", () => need(s, "gateway").senders());
  r.on("revokeSender", ({ params }) => {
    const g = need(s, "gateway");
    found(g.senders().find((x) => x.channel === params.channel && x.senderId === params.senderId), "sender");
    g.revokeSender(params.channel, params.senderId);
    return ok;
  });
}

/** The Origin of a page served by this engine under the Host the request went to (no other site, no other port). */
function sameOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin || !host) return false;
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && u.host === host.toLowerCase();
  } catch {
    return false;
  }
}

/** The addresses a device pairing QR code carries (`host=`, best first), for people who type them. */
function qrHosts(qrPayload: string): string[] {
  try {
    return new URL(qrPayload).searchParams.getAll("host");
  } catch {
    return [];
  }
}

function idleStatus(id: string, label: string, disabled: boolean): McpServerStatus {
  return { id, label, state: disabled ? "disabled" : "idle", toolCount: 0, deferred: false, attempts: 0 };
}

/** `hasKey` always reflects the vault, never what a client sent (no vault wired: no keys). */
export function withKeyFlags(settings: Settings, s: AvailableServices): Settings {
  const prefix = providerLoginId("");
  const logins = s.vault?.logins() ?? [];
  const withKey = new Set(logins.filter((l) => l.id.startsWith(prefix) && l.kind === "api-key").map((l) => l.id.slice(prefix.length)));
  const providers = Object.fromEntries(Object.entries(settings.providers).map(([id, p]) => [id, { ...p, hasKey: withKey.has(id) }]));
  for (const id of withKey) if (!providers[id]) providers[id] = { enabled: true, hasKey: true };
  const apns = { ...settings.push.apns, hasKey: logins.some((l) => l.id === APNS_LOGIN_ID) };
  return { ...settings, providers, push: { ...settings.push, apns } };
}

/** An APNs auth key as Apple hands it out: a PKCS#8 PEM of an EC P-256 private key. Never echoed in errors. */
function apnsKey(raw: string): string {
  const pem = raw.trim().replace(/\r\n/g, "\n");
  if (pem.length > 4096 || !/^-----BEGIN PRIVATE KEY-----\n[\s\S]+\n-----END PRIVATE KEY-----$/.test(pem)) {
    throw badRequest("invalid-apns-key", "paste the whole AuthKey_….p8 file, with the BEGIN and END lines");
  }
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1") return `${pem}\n`;
  } catch {
    // Same answer as a wrong key type below.
  }
  throw badRequest("invalid-apns-key", "this is not an APNs auth key (an EC P-256 private key from developer.apple.com › Keys)");
}
