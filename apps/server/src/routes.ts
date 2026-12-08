import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { TaskStatus, nowIso, type Login, type MemoryItem } from "@teambot/contracts";
import { HttpError, badRequest, found, need, type Principal, type Router } from "./http.ts";
import type { AvailableServices, LearningAction, SkillAction } from "./services.ts";
import { buildToday } from "./today.ts";
import { stripFrontMatter } from "./templates.ts";

export interface RouteDeps {
  services: AvailableServices;
  version: string;
  startedAt: number;
  pairLimiter: { allow(key: string): boolean };
}

export function actorOf(p: Principal | undefined): string {
  if (!p) return "anonymous";
  return p.kind === "local" ? "user" : `user@device:${p.device.id}`;
}

const viaOf = (p: Principal | undefined) => (p?.kind === "device" ? "phone" : "dashboard") as "phone" | "dashboard";

const TASK_ACTIONS = ["cancel", "pause", "resume"] as const;
const SKILL_ACTIONS: SkillAction[] = ["enable", "disable", "archive", "pin", "unpin", "promote", "rollback"];
const LEARNING_ACTIONS: LearningAction[] = ["approve", "reject", "rollback"];

/** Vault login that holds a provider's API key. CONTRACT-PROPOSAL: providers read keys from here. */
export const providerLoginId = (providerId: string) => `provider-${providerId}`;

export function registerRoutes(r: Router, d: RouteDeps): void {
  const s = d.services;

  r.on("health", () => ({ ok: true, version: d.version, uptimeSec: Math.round((Date.now() - d.startedAt) / 1000) }));
  r.on("today", () => buildToday(s));

  // ── Agents & teams ─────────────────────────────────────────────────────────────────────
  r.on("listAgents", () => {
    const reg = need(s, "registry");
    return reg.list().map((agent) => ({ agent, status: reg.status(agent.id) }));
  });
  r.on("getAgent", ({ params }) => found(need(s, "registry").get(params.id!), "agent"));
  r.on("draftAgent", ({ body }) => need(s, "drafter").draft(body.description));
  r.on("saveAgent", ({ params, body }) => {
    if (body.id !== params.id) throw badRequest("id-mismatch");
    return need(s, "registry").upsert({ ...body, updatedAt: nowIso() });
  });
  r.on("deleteAgent", ({ params }) => {
    const reg = need(s, "registry");
    const a = found(reg.get(params.id!), "agent");
    if (a.isChiefOfStaff) throw new HttpError(409, "cannot-delete-chief-of-staff");
    reg.remove(a.id);
    return { ok: true as const };
  });
  r.on("listTeams", () => need(s, "registry").teams());
  r.on("saveTeam", ({ params, body }) => {
    if (body.id !== params.id) throw badRequest("id-mismatch");
    return need(s, "registry").upsertTeam(body);
  });
  r.on("templates", () => need(s, "templates").list());

  // ── Chat, threads, runs ────────────────────────────────────────────────────────────────
  r.on("chat", ({ body }) => {
    if (body.text.trim() === "") throw badRequest("empty-text");
    const input: { text: string; agentId?: string; threadId?: string; channel: "app" } = { text: body.text, channel: "app" };
    if (body.agentId) input.agentId = body.agentId;
    if (body.threadId) input.threadId = body.threadId;
    return need(s, "orchestrator").chat(input);
  });
  r.on("threads", ({ query }) => need(s, "threads").threads(query.agentId));
  r.on("messages", ({ params }) => need(s, "threads").messages(params.id!));
  r.on("steer", async ({ params, body }) => {
    if (body.text.trim() === "") throw badRequest("empty-text");
    await need(s, "runtime").steer(params.id!, body.text);
    return { ok: true as const };
  });
  r.on("stopRun", async ({ params }) => {
    await need(s, "runtime").stop(params.id!);
    return { ok: true as const };
  });
  r.on("getRun", ({ params }) => {
    const ev = need(s, "events");
    const run = found(ev.run(params.id!), "run");
    return { run, events: ev.runEvents(run.id) };
  });

  // ── Tasks & goals ──────────────────────────────────────────────────────────────────────
  r.on("submitTask", ({ body }) => need(s, "orchestrator").submit(body, "user"));
  r.on("listTasks", ({ query }) => {
    const filter: { agentId?: string; goalId?: string; status?: TaskStatus[] } = {};
    if (query.agentId) filter.agentId = query.agentId;
    if (query.goalId) filter.goalId = query.goalId;
    if (query.status) {
      const parsed = query.status.split(",").map((x) => TaskStatus.safeParse(x.trim()));
      if (parsed.some((p) => !p.success)) throw badRequest("invalid-status");
      filter.status = parsed.map((p) => p.data!);
    }
    return need(s, "orchestrator").listTasks(filter);
  });
  r.on("getTask", ({ params }) => {
    const o = need(s, "orchestrator");
    const task = found(o.getTask(params.id!), "task");
    return { task, runs: s.events?.runsForTask(task.id) ?? [], subtasks: o.listTasks().filter((t) => t.parentTaskId === task.id) };
  });
  r.on("taskAction", async ({ params }) => {
    const o = need(s, "orchestrator");
    const action = params.action as (typeof TASK_ACTIONS)[number];
    if (!TASK_ACTIONS.includes(action)) throw badRequest("unknown-action", { allowed: TASK_ACTIONS });
    found(o.getTask(params.id!), "task");
    await o[action](params.id!);
    return found(o.getTask(params.id!), "task");
  });
  r.on("listGoals", () => need(s, "orchestrator").goals.list());
  r.on("saveGoal", ({ params, body }) => {
    if (body.id !== params.id) throw badRequest("id-mismatch");
    return need(s, "orchestrator").goals.upsert({ ...body, updatedAt: nowIso() });
  });
  r.on("goalReadings", ({ params }) => {
    const goals = need(s, "orchestrator").goals;
    found(goals.get(params.id!), "goal");
    return goals.readings(params.id!);
  });

  // ── Approvals, decisions, changes ──────────────────────────────────────────────────────
  r.on("approvals", () => need(s, "approvals").pending());
  r.on("decide", ({ params, body, principal }) => {
    const a = need(s, "approvals");
    const pending = a.pending().find((x) => x.id === params.id);
    if (!pending) throw notPendingOrMissing();
    return a.decide(params.id!, body.approve, body.scope, viaOf(principal));
  });
  r.on("decisions", () => {
    if (s.decisionRecords) return s.decisionRecords.records();
    const council = need(s, "council");
    const ev = need(s, "events");
    const out = [];
    for (const decision of council.list()) {
      const proposal = ev.proposal(decision.proposalId);
      const critique = ev.critique(decision.proposalId);
      if (proposal && critique) out.push({ decision, proposal, critique });
    }
    return out;
  });
  r.on("changes", ({ query }) => need(s, "ledger").list(query.resource ? { resource: query.resource } : undefined));

  // ── Memory ─────────────────────────────────────────────────────────────────────────────
  r.on("memorySearch", ({ body }) => need(s, "memory").search(body));
  r.on("memoryItem", ({ params }) => found(need(s, "memory").get(params.id!), "memory-item"));
  r.on("memorySave", ({ params, body, principal }) => {
    if (body.id !== params.id) throw badRequest("id-mismatch");
    const { createdAt: _c, updatedAt: _u, ...rest } = body satisfies MemoryItem;
    return need(s, "memory").write(rest, actorOf(principal));
  });
  r.on("memoryForget", ({ params, principal }) => {
    const m = need(s, "memory");
    found(m.get(params.id!), "memory-item");
    m.forget(params.id!, actorOf(principal));
    return { ok: true as const };
  });
  r.on("memoryJournal", () => need(s, "memory").journal(200));
  r.on("memoryUndo", ({ params, principal }) => {
    need(s, "memory").undo(params.id!, actorOf(principal));
    return { ok: true as const };
  });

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
    const meta = found(sk.get(params.id!), "skill");
    const body = s.skillAdmin ? await s.skillAdmin.body(meta.id) : readSkillBody(meta.path);
    const st = sk.stats(meta.id).find((x) => x.version === meta.version) ?? sk.stats(meta.id)[0];
    return st ? { meta, body, stats: st } : { meta, body };
  });
  r.on("installSkill", ({ body }) => need(s, "skills").install(body), { localOnly: true });
  r.on("skillAction", async ({ params }) => {
    found(need(s, "skills").get(params.id!), "skill");
    const action = params.action as SkillAction;
    if (!SKILL_ACTIONS.includes(action)) throw badRequest("unknown-action", { allowed: SKILL_ACTIONS });
    if (!s.skillAdmin) throw new HttpError(501, "not-implemented", { service: "skillAdmin" });
    return s.skillAdmin.act(params.id!, action);
  });

  // ── Knowledge & learning ───────────────────────────────────────────────────────────────
  r.on("knowledge", ({ query }) => need(s, "knowledge").search(query.q ?? "", undefined, 50));
  r.on("watchers", () => need(s, "knowledge").watchers());
  r.on("saveWatcher", ({ params, body }) => {
    if (body.id !== params.id) throw badRequest("id-mismatch");
    return need(s, "knowledge").upsertWatcher(body);
  });
  r.on("learning", () => need(s, "knowledge").proposals());
  r.on("learningAction", ({ params }) => {
    const action = params.action as LearningAction;
    if (!LEARNING_ACTIONS.includes(action)) throw badRequest("unknown-action", { allowed: LEARNING_ACTIONS });
    if (!s.learningAdmin) throw new HttpError(501, "not-implemented", { service: "learningAdmin" });
    return s.learningAdmin.act(params.id!, action);
  });

  // ── Routines ───────────────────────────────────────────────────────────────────────────
  r.on("routines", () => need(s, "scheduler").routines());
  r.on("saveRoutine", ({ params, body }) => {
    if (body.id !== params.id) throw badRequest("id-mismatch");
    return need(s, "scheduler").upsertRoutine(body);
  });
  r.on("deleteRoutine", ({ params }) => {
    const sch = need(s, "scheduler");
    found(sch.routines().find((x) => x.id === params.id), "routine");
    sch.removeRoutine(params.id!);
    return { ok: true as const };
  });
  r.on("calendar", ({ query }) => {
    const from = Date.parse(query.from);
    const to = Date.parse(query.to);
    if (Number.isNaN(from) || Number.isNaN(to) || to < from) throw badRequest("invalid-range");
    if (to - from > 92 * 86_400_000) throw badRequest("range-too-large", { maxDays: 92 });
    return need(s, "scheduler").calendar(new Date(from).toISOString(), new Date(to).toISOString());
  });

  // ── Logins & computers ─────────────────────────────────────────────────────────────────
  r.on("logins", () => need(s, "vault").logins());
  r.on("saveLogin", ({ params, body }) => {
    if (body.id !== params.id) throw badRequest("id-mismatch");
    return need(s, "vault").upsertLogin(body);
  }, { localOnly: true });
  r.on("loginStation", ({ params }) => {
    found(need(s, "vault").logins().find((l) => l.id === params.id), "login");
    return need(s, "computer").startLoginStation(params.id!);
  }, { localOnly: true });
  r.on("computers", () => need(s, "computer").sessions());

  // ── Providers & settings ───────────────────────────────────────────────────────────────
  r.on("providers", () => need(s, "models").status());
  r.on("setProviderKey", async ({ params, body }) => {
    const id = params.id!;
    if (!/^[a-z0-9-]+$/.test(id)) throw badRequest("invalid-provider-id");
    if (body.key.trim().length < 8) throw badRequest("key-too-short");
    const vault = need(s, "vault");
    const loginId = providerLoginId(id);
    const existing = vault.logins().find((l) => l.id === loginId);
    const login: Login = {
      id: loginId,
      label: existing?.label ?? id,
      service: `provider:${id}`,
      kind: "api-key",
      sites: [],
      allowedAgentIds: [],
      concurrency: "parallel",
      status: "ok",
      lastCheckedAt: nowIso(),
      createdAt: existing?.createdAt ?? nowIso(),
    };
    vault.upsertLogin(login);
    await vault.setSecret(loginId, { apiKey: body.key.trim() });
    if (s.settings) {
      const cur = s.settings.get();
      const prev = cur.providers[id];
      s.settings.save({ ...cur, providers: { ...cur.providers, [id]: { enabled: prev?.enabled ?? true, ...(prev?.baseUrl ? { baseUrl: prev.baseUrl } : {}), hasKey: true } } });
    }
    return { ok: true as const };
  }, { localOnly: true });
  r.on("settings", () => withKeyFlags(need(s, "settings").get(), s));
  r.on("saveSettings", ({ body }) => withKeyFlags(need(s, "settings").save(body), s), { localOnly: true });
  r.on("audit", ({ query }) => need(s, "audit").list(query.from, 500));

  // ── Devices ────────────────────────────────────────────────────────────────────────────
  r.on("pairingCode", () => need(s, "gateway").createPairingCode("device"), { localOnly: true });
  r.on("pair", ({ c, body }) => {
    const ip = c.get("remoteAddress") ?? "unknown";
    if (!d.pairLimiter.allow(ip)) throw new HttpError(429, "too-many-attempts");
    const device: { name: string; platform: typeof body.platform; pushToken?: string } = { name: body.name, platform: body.platform };
    if (body.pushToken) device.pushToken = body.pushToken;
    const res = need(s, "gateway").redeemPairingCode(body.code.trim().toUpperCase(), device);
    if (!res) throw new HttpError(400, "invalid-or-expired-code");
    return res;
  });
  r.on("devices", () => need(s, "gateway").devices());
  r.on("revokeDevice", ({ params, principal }) => {
    if (principal?.kind === "device" && principal.device.id !== params.id) throw new HttpError(403, "local-only");
    const g = need(s, "gateway");
    found(g.devices().find((x) => x.id === params.id), "device");
    g.revokeDevice(params.id!);
    return { ok: true as const };
  });
}

function notPendingOrMissing(): HttpError {
  return new HttpError(409, "approval-not-pending");
}

/** `hasKey` always reflects the vault, never what a client sent. */
function withKeyFlags(settings: ReturnType<NonNullable<AvailableServices["settings"]>["get"]>, s: AvailableServices) {
  if (!s.vault) return settings;
  const ids = new Set(s.vault.logins().filter((l) => l.service.startsWith("provider:")).map((l) => l.service.slice("provider:".length)));
  const providers = Object.fromEntries(Object.entries(settings.providers).map(([id, p]) => [id, { ...p, hasKey: ids.has(id) }]));
  for (const id of ids) if (!providers[id]) providers[id] = { enabled: true, hasKey: true };
  return { ...settings, providers };
}

/** SKILL.md body from a skill folder or file path, without its front matter. */
export function readSkillBody(path: string): string {
  const file = existsSync(path) && statSync(path).isDirectory() ? join(path, "SKILL.md") : path;
  if (!existsSync(file)) throw new HttpError(404, "not-found", { what: "skill-body" });
  return stripFrontMatter(readFileSync(file, "utf8"));
}
