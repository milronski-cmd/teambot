import { z } from "zod";
import { AgentDefinition, AgentStatus, Team } from "./agent.ts";
import { Id } from "./common.ts";
import { ChangeLedgerStats, ChangeRecord } from "./change.ts";
import { ChannelSender, ChannelSettings, ChannelStatus, DeviceView, Message, Thread } from "./channel.ts";
import { ComputerSession, HostControl, Login } from "./computer.ts";
import { Decision, DecisionRecord } from "./decision.ts";
import { TeamBotEvent } from "./events.ts";
import { Goal, KpiReading } from "./goal.ts";
import { KnowledgeItem, LearningAction, LearningProposal, Watcher } from "./knowledge.ts";
import { McpServerConfig, McpServerStatus } from "./mcp.ts";
import { MemoryHit, MemoryItem, MemoryJournalEntry, MemorySearch } from "./memory.ts";
import { LocalEmbeddingStatus, ModelChoice, ModelRole, ProviderSettings, ProviderStatus } from "./provider.ts";
import { Job, Routine } from "./routine.ts";
import { SkillAction, SkillMeta, SkillScanReport, SkillStats } from "./skills.ts";
import { Presence, Where } from "./system.ts";
import { Assignment, Run, RunStatus, Task, TaskStepRecord } from "./task.ts";
import { Approval, AuditEntry } from "./tools.ts";

/**
 * HTTP API, served by apps/server under /api/v1. Shared by the dashboard, desktop app, iPhone app
 * and channels. Auth: loopback requests from the desktop shell carry a local session token (Bearer, or the
 * SESSION_COOKIE set by GET /session); phones use a device token from pairing (Authorization: Bearer <token>).
 * Routes marked auth "local" accept only the local session, never a device token. Public routes: health, hello,
 * pair, session (loopback only) and hooks (own token).
 *
 * Other hosts (Settings.network): with network access off the engine listens on loopback only and refuses every
 * request that is not from this PC (loopback connection and loopback Host), 403 "network-access-off". With it on,
 * the engine also listens on the PC's LAN and Tailscale addresses (GET /network); a request from another host
 * needs a paired device token in the Authorization header, except GET /health, GET /hello and POST /devices/pair,
 * which the pairing flow needs (401 "unauthenticated" otherwise; 429 "rate-limited" for too many tokenless
 * requests). The session token never works from another host, and a token in the URL (?access_token=) is never
 * accepted from one.
 * The dashboard (the web app's pages and assets) goes to this PC and to paired devices only: a device's web view
 * trades its token for DEVICE_COOKIE with POST /devices/dashboard-session (same origin); without it another host
 * gets a small sign-in page (401) that holds none of the dashboard.
 * Expected failures answer { error: <code>, message } with the status of the ServiceError (see common.ts).
 * Streams (events SSE, live views) are in LiveRoutes, not in this JSON table.
 */
export const API_PREFIX = "/api/v1";

type Route = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  /** Typed path parameters (named after the :segments). */
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
  response: z.ZodType;
  auth?: "local" | "public";
};

const r = <R extends Route>(route: R) => route;
const ok = z.object({ ok: z.literal(true) });

/**
 * Apple Push Notification service for the iPhone app (Settings.push.apns). The .p8 key itself is never in the
 * settings: PUT /push/apns-key puts it in the vault (login APNS_LOGIN_ID, secret { key }). The engine pushes once
 * keyId, teamId, bundleId and the key are there; the device token's "sandbox:" prefix picks Apple's sandbox host.
 */
export const ApnsSettings = z.object({
  /** Key ID of the APNs auth key (developer.apple.com › Keys), 10 characters. */
  keyId: z.string().regex(/^[A-Z0-9]{10}$/).optional(),
  /** Apple Developer Team ID, 10 characters. */
  teamId: z.string().regex(/^[A-Z0-9]{10}$/).optional(),
  /** The iPhone app's bundle id, the APNs topic (the app's default is app.teambot.companion). */
  bundleId: z.string().max(155).regex(/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/).optional(),
  /** Whether the vault holds the .p8 key; set by the server, ignored on save. */
  hasKey: z.boolean().default(false),
});
export type ApnsSettings = z.infer<typeof ApnsSettings>;

/** Vault login of the APNs .p8 key (secret { key: <PEM> }), written by PUT /push/apns-key, read only by the gateway. */
export const APNS_LOGIN_ID = "push-apns";

/** POST /push/test: one line per paired device with notifications. A device whose token is gone loses it. */
export const PushTestResult = z.object({
  results: z.array(z.object({ deviceId: Id, name: z.string(), ok: z.boolean(), error: z.string().optional() })),
});
export type PushTestResult = z.infer<typeof PushTestResult>;

/**
 * GET /hello: "is this the PC I paired with?", asked before the device token leaves the phone. With `device` (the
 * device id from pairing) and `nonce` (16-128 random [A-Za-z0-9_-]) the engine proves it knows that device's token,
 * without the token travelling:
 *   proof = hex(HMAC-SHA256(key: SHA-256(device token) as 32 raw bytes, message: "teambot-hello-v1\n" + device + "\n" + nonce))
 * No proof: this engine has no such device (never paired here, or revoked). Do not send the token there.
 */
export const HELLO_PROOF_CONTEXT = "teambot-hello-v1";
export const Hello = z.object({
  teambot: z.literal(5),
  version: z.string(),
  proof: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type Hello = z.infer<typeof Hello>;

/** "Today" screen: what waits for you, goal progress, what agents do now, today's cost. */
export const TodaySummary = z.object({
  waitingForYou: z.array(Approval),
  questions: z.array(Message),
  goals: z.array(z.object({ goal: Goal, progress: z.number().min(0).max(1).optional() })),
  agents: z.array(z.object({ agent: AgentDefinition, status: AgentStatus })),
  /** BudgetService.spent({ period: "day" }) (all agents). */
  costTodayUsd: z.number(),
  /** BudgetService.usage({ period: "day" }): tokens, the part on a subscription (USD 0) and agent CLI turns. */
  usageToday: z.object({ tokens: z.number(), subscriptionTokens: z.number(), turns: z.number() }).optional(),
  recentResults: z.array(Task),
  /** One line per quiet routine: "nothing to do". */
  quietLines: z.array(z.string()),
});
export type TodaySummary = z.infer<typeof TodaySummary>;

export const Settings = z.object({
  locale: z.enum(["nl", "en"]),
  theme: z.enum(["system", "light", "dark"]),
  providers: z.record(z.string(), ProviderSettings),
  routing: z.partialRecord(ModelRole, ModelChoice),
  notifications: z.object({ phone: z.boolean(), quietHours: z.string().optional() }),
  channels: ChannelSettings.prefault({}),
  /** The person's "never" list: tool patterns no agent may call (AgentAccess.tools syntax). */
  security: z.object({ denyTools: z.array(z.string()).default([]) }).prefault({}),
  pcAccessHotkey: z.string().default("Ctrl+Alt+Pause"),
  /**
   * Network access for the phone app; off by default. On: the engine also listens on this PC's LAN and Tailscale
   * addresses (see the auth notes above). Applied when saved, no restart.
   */
  network: z.object({ enabled: z.boolean().default(false) }).prefault({}),
  /** Phone push. Only identifiers here; the APNs key is in the vault (PUT /push/apns-key). */
  push: z.object({ apns: ApnsSettings.prefault({}) }).prefault({}),
  /**
   * Local embeddings (LocalEmbeddingStatus). allowModelDownload: the engine may download the local embedding model
   * once from the Hugging Face hub. Off by default: AI providers the person configured are the only outside services.
   * Off, a model already in <home>/models is still used. Read on every use, so a change applies without a restart.
   */
  embeddings: z.object({ allowModelDownload: z.boolean().default(false) }).prefault({}),
});
export type Settings = z.infer<typeof Settings>;

/** One address of this PC that phones can use (GET /network). */
export const NetworkAddress = z.object({
  /** IPv4 address: a private LAN range or Tailscale (100.64.0.0/10). */
  address: z.string(),
  kind: z.enum(["lan", "tailscale"]),
  /** http://<address>:<port>, as the pairing QR code carries it. */
  url: z.string(),
  /** The engine listens here now. */
  listening: z.boolean(),
  /** Why it does not listen here (error code of the last attempt). */
  error: z.string().optional(),
});
export type NetworkAddress = z.infer<typeof NetworkAddress>;

/** GET /network: whether other hosts can reach the engine, and where. Addresses only while network access is on. */
export const NetworkStatus = z.object({
  enabled: z.boolean(),
  port: z.number().int().nonnegative(),
  addresses: z.array(NetworkAddress),
});
export type NetworkStatus = z.infer<typeof NetworkStatus>;

/** Kill switch result (POST /stop-all). Best effort per item; one failure never stops the rest. */
export const StopAllResult = z.object({
  ok: z.literal(true),
  gateHalted: z.boolean(),
  hostStopped: z.boolean(),
  schedulerStopped: z.boolean(),
  pausedTasks: z.array(Id),
  stoppedRuns: z.array(Id),
  releasedComputers: z.array(Id),
  errors: z.array(z.object({ target: z.string(), error: z.string() })),
});
export type StopAllResult = z.infer<typeof StopAllResult>;

export const TaskAction = z.enum(["pause", "resume", "cancel"]);
export type TaskAction = z.infer<typeof TaskAction>;

/** Summary of the latest eval report (evals writes TEAMBOT_HOME/evals/reports/<runId>.json; the server reads the newest). */
export const EvalMetric = z.object({
  name: z.string(),
  description: z.string(),
  direction: z.enum(["up", "down"]),
  value: z.number().nullable(),
  samples: z.number().int(),
  threshold: z.object({ min: z.number().optional(), max: z.number().optional() }).optional(),
  pass: z.boolean().nullable(),
  baseline: z.number().optional(),
  delta: z.number().optional(),
});
export type EvalMetric = z.infer<typeof EvalMetric>;
export const EvalSummary = z.object({
  runId: z.string(),
  mode: z.enum(["offline", "live"]),
  finishedAt: z.string(),
  pass: z.boolean(),
  summary: z.object({ total: z.number(), passed: z.number(), failed: z.number(), errors: z.number(), skipped: z.number() }),
  metrics: z.array(EvalMetric),
  regressions: z.array(z.string()).default([]),
});
export type EvalSummary = z.infer<typeof EvalSummary>;

/** GET /licenses: TeamBot's own licence and notice, and the licences of the third-party code the installed app carries. */
export const Licenses = z.object({
  /** LICENSE followed by NOTICE. */
  teambot: z.string(),
  /** resources/licenses/THIRD_PARTY_LICENSES.txt, written when the desktop app is packed; null in a run from the repo. */
  thirdParty: z.string().nullable(),
});
export type Licenses = z.infer<typeof Licenses>;

const idParam = z.object({ id: Id });

export const Api = {
  health: r({ method: "GET", path: "/health", auth: "public", response: z.object({ ok: z.boolean(), version: z.string(), uptimeSec: z.number() }) }),
  /** Public like health, also from other hosts while network access is on; see Hello for the proof. */
  hello: r({
    method: "GET",
    path: "/hello",
    auth: "public",
    query: z.object({ device: Id.max(100).optional(), nonce: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/).optional() }),
    response: Hello,
  }),
  /** Loopback-only bootstrap for the desktop shell and the local dashboard; also sets SESSION_COOKIE. */
  session: r({ method: "GET", path: "/session", auth: "public", response: z.object({ token: z.string() }) }),
  today: r({ method: "GET", path: "/today", response: TodaySummary }),

  /** Kill switch: halt the gate, stop host control, stop the scheduler, pause open tasks, stop runs, release computers. */
  stopAll: r({ method: "POST", path: "/stop-all", response: StopAllResult }),
  /** Undo the halt: gate and scheduler run again. Paused tasks stay paused until resumed one by one. */
  resumeAll: r({ method: "POST", path: "/resume-all", response: ok }),
  /** Graceful engine shutdown (desktop shell "Quit"). */
  shutdown: r({ method: "POST", path: "/system/shutdown", auth: "local", response: ok }),
  /** Network access state and the addresses phones can use (Settings.network). */
  network: r({ method: "GET", path: "/network", response: NetworkStatus }),
  presence: r({ method: "POST", path: "/presence", auth: "local", body: Presence, response: z.object({ where: Where }) }),

  listAgents: r({ method: "GET", path: "/agents", response: z.array(z.object({ agent: AgentDefinition, status: AgentStatus })) }),
  getAgent: r({ method: "GET", path: "/agents/:id", params: idParam, response: AgentDefinition }),
  /** Create from a plain description ("describe what it should do"); returns a draft to review (not saved). */
  draftAgent: r({ method: "POST", path: "/agents/draft", body: z.object({ description: z.string() }), response: AgentDefinition }),
  saveAgent: r({ method: "PUT", path: "/agents/:id", params: idParam, auth: "local", body: AgentDefinition, response: AgentDefinition }),
  deleteAgent: r({ method: "DELETE", path: "/agents/:id", params: idParam, auth: "local", response: ok }),
  listTeams: r({ method: "GET", path: "/teams", response: z.array(Team) }),
  saveTeam: r({ method: "PUT", path: "/teams/:id", params: idParam, auth: "local", body: Team, response: Team }),
  templates: r({ method: "GET", path: "/templates", response: z.array(z.object({ slug: z.string(), name: z.string(), description: z.string() })) }),
  installTemplate: r({
    method: "POST", path: "/templates/:slug/install", params: z.object({ slug: z.string() }), auth: "local",
    body: z.object({ overrides: AgentDefinition.partial().optional() }), response: AgentDefinition,
  }),

  chat: r({ method: "POST", path: "/chat", body: z.object({ text: z.string(), agentId: Id.optional(), threadId: Id.optional() }), response: z.object({ run: Run, threadId: Id }) }),
  threads: r({ method: "GET", path: "/threads", query: z.object({ agentId: Id.optional() }), response: z.array(Thread) }),
  messages: r({ method: "GET", path: "/threads/:id/messages", params: idParam, response: z.array(Message) }),
  listRuns: r({
    method: "GET", path: "/runs",
    query: z.object({ agentId: Id.optional(), taskId: Id.optional(), status: RunStatus.optional(), limit: z.coerce.number().int().positive().max(500).optional() }),
    response: z.array(Run),
  }),
  steer: r({ method: "POST", path: "/runs/:id/steer", params: idParam, body: z.object({ text: z.string() }), response: ok }),
  stopRun: r({ method: "POST", path: "/runs/:id/stop", params: idParam, response: ok }),
  getRun: r({ method: "GET", path: "/runs/:id", params: idParam, response: z.object({ run: Run, events: z.array(TeamBotEvent) }) }),

  submitTask: r({ method: "POST", path: "/tasks", body: Assignment, response: Task }),
  listTasks: r({ method: "GET", path: "/tasks", query: z.object({ agentId: Id.optional(), status: z.string().optional(), goalId: Id.optional() }), response: z.array(Task) }),
  getTask: r({ method: "GET", path: "/tasks/:id", params: idParam, response: z.object({ task: Task, runs: z.array(Run), subtasks: z.array(Task), steps: z.array(TaskStepRecord).default([]) }) }),
  taskAction: r({ method: "POST", path: "/tasks/:id/:action", params: z.object({ id: Id, action: TaskAction }), body: z.object({}).optional(), response: Task }),
  /** Answer the question of a task in status waiting-user; the task continues. */
  answerTask: r({ method: "POST", path: "/tasks/:id/answer", params: idParam, body: z.object({ text: z.string().min(1) }), response: Task }),

  listGoals: r({ method: "GET", path: "/goals", response: z.array(Goal) }),
  saveGoal: r({ method: "PUT", path: "/goals/:id", params: idParam, body: Goal, response: Goal }),
  deleteGoal: r({ method: "DELETE", path: "/goals/:id", params: idParam, response: ok }),
  goalReadings: r({ method: "GET", path: "/goals/:id/readings", params: idParam, response: z.array(KpiReading) }),

  /**
   * Without status (or "pending"): what waits for the person, oldest first (what the iPhone app reads). status
   * "decided": approved, denied and expired ones, the most recently decided first (ApprovalService.decided); since and
   * limit (default 20) apply to those only.
   */
  approvals: r({
    method: "GET", path: "/approvals",
    query: z.object({ status: z.enum(["pending", "decided"]).optional(), since: z.string().optional(), limit: z.coerce.number().int().positive().max(200).optional() }),
    response: z.array(Approval),
  }),
  /** Also decides council decisions: their approval has kind "decision" and payload { decisionId }. */
  decide: r({ method: "POST", path: "/approvals/:id", params: idParam, body: z.object({ approve: z.boolean(), scope: z.enum(["once", "task", "always-for-agent"]).default("once") }), response: Approval }),
  decisions: r({ method: "GET", path: "/decisions", query: z.object({ status: Decision.shape.status.optional() }), response: z.array(DecisionRecord) }),
  changes: r({ method: "GET", path: "/changes", query: z.object({ resource: z.string().optional() }), response: z.array(ChangeRecord) }),
  changeStats: r({ method: "GET", path: "/changes/stats", query: z.object({ agentId: Id.optional(), since: z.string().optional() }), response: ChangeLedgerStats }),

  /** An empty query lists the most recent items first. */
  memorySearch: r({ method: "POST", path: "/memory/search", body: MemorySearch, response: z.array(MemoryHit) }),
  memoryItem: r({ method: "GET", path: "/memory/items/:id", params: idParam, response: MemoryItem }),
  /** "Why do I know this?": the journal of one item, oldest first. */
  memoryHistory: r({ method: "GET", path: "/memory/items/:id/history", params: idParam, response: z.array(MemoryJournalEntry) }),
  memorySave: r({ method: "PUT", path: "/memory/items/:id", params: idParam, body: MemoryItem, response: MemoryItem }),
  memoryForget: r({ method: "DELETE", path: "/memory/items/:id", params: idParam, response: ok }),
  memoryJournal: r({ method: "GET", path: "/memory/journal", response: z.array(MemoryJournalEntry) }),
  memoryUndo: r({ method: "POST", path: "/memory/journal/:id/undo", params: idParam, response: ok }),
  /** Undo one whole maintenance batch (a night of dreaming). 404 "not-found" when no journal entry has this batch id. */
  memoryUndoBatch: r({
    method: "POST", path: "/memory/batches/:id/undo", params: idParam,
    response: z.object({ undone: z.number().int(), failed: z.array(z.object({ id: z.string(), error: z.string() })) }),
  }),

  skills: r({ method: "GET", path: "/skills", response: z.array(z.object({ meta: SkillMeta, stats: SkillStats.optional() })) }),
  /** A view, not a use: SkillService.body, no load recorded in any run trace. */
  skill: r({ method: "GET", path: "/skills/:id", params: idParam, response: z.object({ meta: SkillMeta, body: z.string(), stats: SkillStats.optional() }) }),
  installSkill: r({ method: "POST", path: "/skills/install", auth: "local", body: z.object({ kind: z.enum(["github", "url", "file"]), ref: z.string() }), response: z.object({ meta: SkillMeta.optional(), scan: SkillScanReport }) }),
  skillAction: r({ method: "POST", path: "/skills/:id/:action", params: z.object({ id: z.string(), action: SkillAction }), response: SkillMeta }),

  knowledge: r({ method: "GET", path: "/knowledge", query: z.object({ q: z.string().optional() }), response: z.array(KnowledgeItem) }),
  watchers: r({ method: "GET", path: "/knowledge/watchers", response: z.array(Watcher) }),
  saveWatcher: r({ method: "PUT", path: "/knowledge/watchers/:id", params: idParam, body: Watcher, response: Watcher }),
  deleteWatcher: r({ method: "DELETE", path: "/knowledge/watchers/:id", params: idParam, response: ok }),
  /** The person forwards a link, repo, tool or skill: an honest verdict whether it adds anything. */
  forwardLink: r({
    method: "POST", path: "/knowledge/forward", body: z.object({ url: z.string(), agentId: Id.optional() }),
    response: z.object({ verdict: z.enum(["useful", "not-useful", "unsure"]), reasoning: z.string(), proposals: z.array(LearningProposal) }),
  }),
  learning: r({ method: "GET", path: "/learning", response: z.array(LearningProposal) }),
  learningAction: r({ method: "POST", path: "/learning/:id/:action", params: z.object({ id: Id, action: LearningAction }), response: LearningProposal }),

  routines: r({ method: "GET", path: "/routines", response: z.array(Routine) }),
  saveRoutine: r({ method: "PUT", path: "/routines/:id", params: idParam, body: Routine, response: Routine }),
  deleteRoutine: r({ method: "DELETE", path: "/routines/:id", params: idParam, response: ok }),
  calendar: r({ method: "GET", path: "/routines/calendar", query: z.object({ from: z.string(), to: z.string() }), response: z.array(z.object({ routineId: Id, at: z.string() })) }),
  /** Timeline: jobs with their results (job.updated events keep it live). */
  jobs: r({
    method: "GET", path: "/jobs",
    query: z.object({ routineId: Id.optional(), agentId: Id.optional(), status: z.string().optional(), limit: z.coerce.number().int().positive().max(500).optional() }),
    response: z.array(Job),
  }),
  /** Webhook trigger (see Trigger "webhook"): public, checked against the routine's token. */
  hook: r({
    method: "POST", path: "/hooks/:path", params: z.object({ path: z.string() }), auth: "public", body: z.unknown(),
    response: z.object({ matched: z.number().int(), jobIds: z.array(Id), duplicate: z.boolean().optional() }),
  }),

  logins: r({ method: "GET", path: "/logins", response: z.array(Login) }),
  saveLogin: r({ method: "PUT", path: "/logins/:id", params: idParam, auth: "local", body: Login, response: Login }),
  /** Write the secret of a login (bot token, IMAP password, API key). Never readable through the API. */
  setLoginSecret: r({ method: "PUT", path: "/logins/:id/secret", params: idParam, auth: "local", body: z.object({ secret: z.record(z.string(), z.string()) }), response: ok }),
  loginStation: r({ method: "POST", path: "/logins/:id/station", params: idParam, auth: "local", response: z.object({ viewUrl: z.string() }) }),
  finishLoginStation: r({ method: "POST", path: "/logins/:id/station/finish", params: idParam, auth: "local", response: z.object({ saved: z.boolean(), status: Login.shape.status }) }),
  cancelLoginStation: r({ method: "POST", path: "/logins/:id/station/cancel", params: idParam, auth: "local", response: ok }),
  computers: r({ method: "GET", path: "/computers", response: z.array(ComputerSession) }),
  host: r({ method: "GET", path: "/host", response: HostControl }),
  /** "Go ahead": an agent may take mouse and keyboard now (for ms), or lift an emergency stop. */
  hostAllow: r({ method: "POST", path: "/host/allow", auth: "local", body: z.object({ ms: z.number().int().positive().optional() }).optional(), response: HostControl }),
  hostStop: r({ method: "POST", path: "/host/stop", response: HostControl }),

  providers: r({ method: "GET", path: "/providers", response: z.array(ProviderStatus) }),
  setProviderKey: r({ method: "PUT", path: "/providers/:id/key", params: idParam, auth: "local", body: z.object({ key: z.string() }), response: ok }),
  settings: r({ method: "GET", path: "/settings", response: Settings }),
  saveSettings: r({ method: "PUT", path: "/settings", auth: "local", body: Settings, response: Settings }),
  /** The local embedding model: present, missing, downloading (poll it) or failed. */
  embeddingModel: r({ method: "GET", path: "/embeddings/model", response: LocalEmbeddingStatus }),
  /** Starts (or retries) the one-time download now; 409 "download-off" while Settings.embeddings.allowModelDownload is off. */
  downloadEmbeddingModel: r({ method: "POST", path: "/embeddings/model/download", auth: "local", response: LocalEmbeddingStatus }),
  mcpServers: r({ method: "GET", path: "/mcp/servers", response: z.array(z.object({ config: McpServerConfig, status: McpServerStatus })) }),
  saveMcpServer: r({ method: "PUT", path: "/mcp/servers/:id", params: idParam, auth: "local", body: McpServerConfig, response: McpServerStatus }),
  deleteMcpServer: r({ method: "DELETE", path: "/mcp/servers/:id", params: idParam, auth: "local", response: ok }),
  /** Start an OAuth sign-in; open authorizationUrl in the browser (the hub's loopback callback finishes it). */
  mcpSignIn: r({ method: "POST", path: "/mcp/servers/:id/auth", params: idParam, auth: "local", response: z.object({ authorizationUrl: z.string().optional() }) }),
  audit: r({ method: "GET", path: "/audit", query: z.object({ from: z.coerce.number().optional() }), response: z.array(AuditEntry) }),
  auditVerify: r({ method: "GET", path: "/audit/verify", response: z.object({ ok: z.boolean(), brokenAt: z.number().int().optional() }) }),
  evalsLatest: r({ method: "GET", path: "/evals/latest", response: EvalSummary.nullable() }),
  licenses: r({ method: "GET", path: "/licenses", response: Licenses }),

  pairingCode: r({
    method: "POST", path: "/devices/pairing-code", auth: "local",
    body: z.object({ purpose: z.enum(["device", "channel-sender"]).default("device"), role: z.enum(["owner", "member"]).optional() }).optional(),
    /**
     * qrPayload of a device code: `teambot://pair?code=<code>&host=<url>&host=<url>…`, one `host` per address of this
     * PC that listens for phones (LAN first, then Tailscale; GET /network), none while network access is off. The
     * iPhone app pairs with the first. `hosts` repeats them for people who type the address.
     */
    response: z.object({ code: z.string(), expiresAt: z.string(), qrPayload: z.string(), hosts: z.array(z.string()).optional() }),
  }),
  pair: r({ method: "POST", path: "/devices/pair", auth: "public", body: z.object({ code: z.string(), name: z.string(), platform: DeviceView.shape.platform, pushToken: z.string().optional() }), response: z.object({ device: DeviceView, token: z.string() }) }),
  devices: r({ method: "GET", path: "/devices", response: z.array(DeviceView) }),
  revokeDevice: r({ method: "DELETE", path: "/devices/:id", params: idParam, response: ok }),
  /** A paired phone renews its own push token (APNs rotation, Web Push resubscribe); undefined removes it. */
  setPushToken: r({ method: "PUT", path: "/devices/:id/push-token", params: idParam, body: z.object({ pushToken: z.string().optional() }), response: DeviceView }),
  /**
   * The dashboard on a paired device: sends the device token in the Authorization header from a page of the same
   * origin (Origin header required and equal to the Host) and gets DEVICE_COOKIE back, so the web view can load the
   * dashboard's pages, assets and live views without a token in any URL. Device tokens only (403 otherwise).
   */
  dashboardSession: r({ method: "POST", path: "/devices/dashboard-session", response: ok }),
  /** Stores the APNs .p8 key (PEM, EC P-256) in the vault; never readable through the API (Settings shows hasKey). */
  setApnsKey: r({ method: "PUT", path: "/push/apns-key", auth: "local", body: z.object({ key: z.string() }), response: ok }),
  /**
   * Sends a test notification to every paired device with notifications, now (quiet hours and presence do not
   * apply). 409 "push-not-configured" (detail.missing) while APNs lacks an id or the key.
   */
  pushTest: r({ method: "POST", path: "/push/test", auth: "local", response: PushTestResult }),
  /** VAPID public key for Web Push subscriptions; absent when Web Push is not configured. */
  pushKey: r({ method: "GET", path: "/devices/push-key", response: z.object({ publicKey: z.string().optional() }) }),
  channels: r({ method: "GET", path: "/channels", response: z.array(ChannelStatus) }),
  channelSenders: r({ method: "GET", path: "/channels/senders", response: z.array(ChannelSender) }),
  revokeSender: r({ method: "DELETE", path: "/channels/senders/:channel/:senderId", params: z.object({ channel: ChannelSender.shape.channel, senderId: z.string() }), auth: "local", response: ok }),
} as const;

export type ApiRoutes = typeof Api;
export type ApiResponse<K extends keyof ApiRoutes> = z.infer<ApiRoutes[K]["response"]>;

/**
 * Streaming routes (not JSON; same auth as Api unless noted). EventSource cannot send headers, so these also take
 * ?access_token=<token> (session or device token).
 *  - events: SSE, each data line one TeamBotEvent JSON with id = seq. Without since: live only; since=0: the whole
 *    log, then live; Last-Event-ID works too. types=a,b filters server-side. Heartbeat comment every 15 s.
 *  - computerLive / stationLive: multipart/x-mixed-replace (MJPEG) of ComputerService.screencast /
 *    stationScreencast; usable directly as <img src>. Watching never starts a computer.
 */
export const LiveRoutes = {
  events: {
    path: "/events",
    kind: "sse",
    query: z.object({ since: z.coerce.number().int().nonnegative().optional(), types: z.string().optional(), access_token: z.string().optional() }),
  },
  computerLive: { path: "/computers/:agentId/live", kind: "mjpeg", query: z.object({ access_token: z.string().optional() }) },
  stationLive: { path: "/logins/:id/station/live", kind: "mjpeg", auth: "local", query: z.object({ access_token: z.string().optional() }) },
} as const;
