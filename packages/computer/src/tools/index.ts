import { mkdirSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { Page } from "playwright-core";
import { z } from "zod";
import type {
  ActionKind,
  AgentAccess,
  ApprovalService,
  AuditLog,
  Capability,
  ToolContext,
  ToolDescriptor,
  ToolHandler,
} from "@teambot/contracts";
import type { ContainerBackend } from "../container/runtime.ts";
import type { HostControl } from "../host/control.ts";
import type { HostDriver } from "../host/driver.ts";
import type { McpToolResult } from "../host/mcp-client.ts";
import { t } from "../i18n.ts";
import { loadToolPrompt } from "../prompts.ts";
import type { ComputerConfig } from "../types.ts";
import type { AgentDirs } from "../util/paths.ts";
import { resolveInside } from "../util/paths.ts";
import type { CommandRunner } from "../util/process.ts";
import { checkSite } from "../util/sites.ts";

export interface Toolkit {
  cfg: ComputerConfig;
  run: CommandRunner;
  containers: ContainerBackend;
  host: HostControl;
  hostDriver: () => Promise<HostDriver>;
  hostAvailable: () => boolean;
  hostApprovals: Map<string, { scope: "task" | "always-for-agent"; taskId?: string }>;
  approvals: ApprovalService | undefined;
  audit: AuditLog | undefined;
  log: (msg: string) => void;
  workspace: (agentId: string) => string;
  dirs: (agentId: string) => AgentDirs;
  withPage: <T>(ctx: ToolContext, fn: (page: Page) => Promise<T>) => Promise<T>;
  access: (ctx: ToolContext) => AgentAccess;
  afterNavigation: (ctx: ToolContext, url: string, page: Page) => void;
}

export interface ToolEntry {
  descriptor: ToolDescriptor;
  handler: ToolHandler;
}

const REF = z.string().regex(/^[a-z]?\d*[a-z]\d+$/i, "a ref like e12 from browser_snapshot");
const ACTION_TIMEOUT_MS = 15_000;

/**
 * After a click or Enter: if the page starts navigating within a moment (form submits are
 * asynchronous), wait for the new document instead of reading the old one.
 */
async function act(page: Page, action: () => Promise<void>): Promise<void> {
  let navigated = false;
  const onNav = (frame: unknown) => {
    if (frame === page.mainFrame()) navigated = true;
  };
  page.on("framenavigated", onNav);
  try {
    await action();
    for (let i = 0; i < 10 && !navigated; i++) await new Promise((r) => setTimeout(r, 50));
  } finally {
    page.off("framenavigated", onNav);
  }
  if (navigated) await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {});
}

function truncate(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max ? { text: `${text.slice(0, max)}\n…`, truncated: true } : { text, truncated: false };
}

export function buildTools(k: Toolkit, promptsDir: string): ToolEntry[] {
  const tools: ToolEntry[] = [];
  const def = <S extends z.ZodType>(
    id: string,
    schema: S,
    meta: { action: ActionKind; capabilities: Capability[]; deferred?: boolean },
    fn: (input: z.infer<S>, ctx: ToolContext) => Promise<unknown>,
  ) => {
    const inputSchema = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
    delete inputSchema["$schema"];
    tools.push({
      descriptor: {
        id,
        name: id,
        description: loadToolPrompt(promptsDir, id),
        inputSchema,
        capabilities: meta.capabilities,
        action: meta.action,
        source: "core",
        requiresChangeProposal: false,
        deferred: meta.deferred ?? false,
      },
      handler: async (input, ctx) => {
        const parsed = schema.safeParse(input);
        if (!parsed.success) throw new Error(`invalid input for ${id}: ${z.prettifyError(parsed.error)}`);
        return fn(parsed.data, ctx);
      },
    });
  };

  const pageInfo = async (page: Page) => ({ url: page.url(), title: await page.title().catch(() => "") });

  // ── Browser ───────────────────────────────────────────────────────────────────────────────
  def("browser_navigate", z.object({ url: z.string().min(1) }), { action: "read", capabilities: ["reads-untrusted"] }, async ({ url }, ctx) => {
    const target = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`;
    const verdict = checkSite(target, k.access(ctx));
    if (!verdict.ok) throw new Error(verdict.reason);
    return k.withPage(ctx, async (page) => {
      const response = await page.goto(target, { waitUntil: "domcontentloaded", timeout: 45_000 });
      const info = await pageInfo(page);
      k.afterNavigation(ctx, info.url, page);
      return { ...info, status: response?.status() ?? null };
    });
  });

  def("browser_snapshot", z.object({}), { action: "read", capabilities: ["reads-untrusted"] }, async (_input, ctx) =>
    k.withPage(ctx, async (page) => {
      const snap = truncate(await page.ariaSnapshot({ mode: "ai", timeout: ACTION_TIMEOUT_MS }), k.cfg.snapshotMaxChars);
      return { ...(await pageInfo(page)), snapshot: snap.text, truncated: snap.truncated };
    }));

  def("browser_click", z.object({ ref: REF }), { action: "write", capabilities: ["reads-untrusted", "external-change"] }, async ({ ref }, ctx) =>
    k.withPage(ctx, async (page) => {
      await act(page, () => page.getByRef(ref).click({ timeout: ACTION_TIMEOUT_MS }));
      const info = await pageInfo(page);
      k.afterNavigation(ctx, info.url, page);
      return info;
    }));

  def(
    "browser_type",
    z.object({ ref: REF, text: z.string(), submit: z.boolean().optional() }),
    { action: "write", capabilities: ["reads-untrusted", "external-change"] },
    async ({ ref, text, submit }, ctx) =>
      k.withPage(ctx, async (page) => {
        const field = page.getByRef(ref);
        await field.fill(text, { timeout: ACTION_TIMEOUT_MS });
        if (submit) await act(page, () => field.press("Enter", { timeout: ACTION_TIMEOUT_MS }));
        return pageInfo(page);
      }),
  );

  def("browser_screenshot", z.object({ fullPage: z.boolean().optional() }), { action: "read", capabilities: ["reads-untrusted"] }, async ({ fullPage }, ctx) =>
    k.withPage(ctx, async (page) => {
      const ws = k.workspace(ctx.agent.id);
      const file = join(ws, "screenshots", `${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
      mkdirSync(dirname(file), { recursive: true });
      await page.screenshot({ path: file, fullPage: fullPage ?? false, timeout: 30_000 });
      return { ...(await pageInfo(page)), path: file, mime: "image/png" };
    }));

  def(
    "browser_extract",
    z.object({ ref: REF.optional(), maxChars: z.number().int().positive().max(200_000).optional() }),
    { action: "read", capabilities: ["reads-untrusted"] },
    async ({ ref, maxChars }, ctx) =>
      k.withPage(ctx, async (page) => {
        const raw = ref ? await page.getByRef(ref).innerText({ timeout: ACTION_TIMEOUT_MS }) : await page.locator("body").innerText({ timeout: ACTION_TIMEOUT_MS });
        const out = truncate(raw.replace(/\n{3,}/g, "\n\n").trim(), maxChars ?? 20_000);
        return { ...(await pageInfo(page)), text: out.text, truncated: out.truncated };
      }),
  );

  // ── Files in the agent's workspace ────────────────────────────────────────────────────────
  def("file_read", z.object({ path: z.string().min(1) }), { action: "read", capabilities: [] }, async ({ path }, ctx) => {
    const ws = k.workspace(ctx.agent.id);
    const file = resolveInside(ws, path);
    const st = statSync(file);
    if (!st.isFile()) throw new Error(`${path} is not a file`);
    const size = st.size;
    if (size > k.cfg.files.maxReadBytes) throw new Error(`file is ${size} bytes; the limit is ${k.cfg.files.maxReadBytes}`);
    return { path: relative(ws, file), content: await readFile(file, "utf8") };
  });

  def("file_write", z.object({ path: z.string().min(1), content: z.string() }), { action: "write", capabilities: [] }, async ({ path, content }, ctx) => {
    const ws = k.workspace(ctx.agent.id);
    const file = resolveInside(ws, path);
    mkdirSync(dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
    return { path: relative(ws, file), bytes: Buffer.byteLength(content) };
  });

  // ── Shell ─────────────────────────────────────────────────────────────────────────────────
  const inContainer = k.cfg.container.enabled;
  def(
    "shell",
    z.object({ command: z.string().min(1), timeoutMs: z.number().int().positive().max(30 * 60_000).optional() }),
    inContainer ? { action: "write", capabilities: [] } : { action: "system-change", capabilities: ["system-change"] },
    async ({ command, timeoutMs }, ctx) => {
      const timeout = timeoutMs ?? k.cfg.shell.timeoutMs;
      let r;
      if (inContainer) {
        if (!(await k.containers.available())) {
          throw new Error("the agent's container computer is not running and commands never fall back to the user's PC");
        }
        await k.containers.ensure(ctx.agent.id, k.dirs(ctx.agent.id));
        r = await k.containers.exec(ctx.agent.id, command, { timeoutMs: timeout, maxOutputBytes: k.cfg.shell.maxOutputBytes, ...(ctx.signal ? { signal: ctx.signal } : {}) });
      } else {
        const [cmd, args] = hostShell(command);
        r = await k.run(cmd, args, {
          cwd: k.workspace(ctx.agent.id),
          env: shellEnv(),
          timeoutMs: timeout,
          maxOutputBytes: k.cfg.shell.maxOutputBytes,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
      }
      return { exitCode: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut, truncated: r.truncated, where: inContainer ? "container" : "workspace" };
    },
  );

  // ── The user's own PC (host control through cua-driver) ───────────────────────────────────
  const hostTool = (id: string, driverTool: string | ((input: Record<string, unknown>) => string), input: boolean, schema: z.ZodType<Record<string, unknown>>) =>
    def(
      id,
      schema,
      input ? { action: "system-change", capabilities: ["system-change", "sensitive-data"], deferred: true } : { action: "read", capabilities: ["sensitive-data"], deferred: true },
      async (args, ctx) => {
        const pc = ctx.agent.access.pc;
        if (pc === "none") throw new Error("this agent has no access to the user's PC");
        if (input && pc === "view") throw new Error("this agent may only look at the user's PC (pc access: view)");
        if (!k.hostAvailable()) throw new Error("host control is not available: cua-driver is not installed");
        if (input && pc === "operate-with-approval") await hostApproval(k, id, args, ctx);
        const signal = await k.host.acquire(ctx.agent.id, { input, ...(ctx.signal ? { signal: ctx.signal } : {}) });
        try {
          const driver = await k.hostDriver();
          const name = typeof driverTool === "string" ? driverTool : driverTool(args);
          const result = await driver.callTool(name, args, signal);
          k.audit?.append(ctx.agent.id, `host.${name}`, undefined, { toolId: id, runId: ctx.runId, ...(input ? { args } : {}) });
          return hostResult(result, k.workspace(ctx.agent.id));
        } finally {
          k.host.done(ctx.agent.id, input);
        }
      },
    );
  const loose = z.record(z.string(), z.unknown());
  hostTool("computer_screenshot", "screenshot", false, loose);
  hostTool("computer_accessibility_tree", (a) => (a["pid"] !== undefined && a["window_id"] !== undefined ? "get_window_state" : "get_accessibility_tree"), false, loose);
  hostTool("computer_click", "click", true, loose);
  hostTool("computer_type", "type_text", true, z.object({ text: z.string() }).catchall(z.unknown()));
  hostTool("computer_key", (a) => (Array.isArray(a["keys"]) ? "hotkey" : "press_key"), true,
    z.object({ key: z.string().optional(), keys: z.array(z.string()).optional() }).catchall(z.unknown()));

  return tools;
}

const SECRET_ENV = /(^TEAMBOT_|API_?KEY|_KEY$|TOKEN|SECRET|PASSW|CREDENTIAL)/i;

/** Security invariant: the engine's own secrets (provider keys, tokens) never reach an agent's shell. */
export function shellEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const name of Object.keys(env)) if (SECRET_ENV.test(name)) out[name] = undefined;
  return out;
}

export function hostShell(command: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  return platform === "win32"
    ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command]]
    : ["/bin/sh", ["-c", command]];
}

async function hostApproval(k: Toolkit, toolId: string, args: Record<string, unknown>, ctx: ToolContext): Promise<void> {
  const granted = k.hostApprovals.get(ctx.agent.id);
  if (granted && (granted.scope === "always-for-agent" || (granted.taskId !== undefined && granted.taskId === ctx.taskId))) return;
  if (!k.approvals) throw new Error("operating the user's PC needs approval, but no approval service is connected");
  const lang = ctx.agent.language;
  const vars = { agent: ctx.agent.name, tool: toolId, input: JSON.stringify(args).slice(0, 300) };
  const req = k.approvals.request({
    agentId: ctx.agent.id,
    runId: ctx.runId,
    ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
    kind: "tool-call",
    title: t(lang, "hostApproval.title", vars),
    explanation: t(lang, "hostApproval.explanation", vars),
    payload: { toolId, input: args },
  });
  const decided = await k.approvals.waitFor(req.id, ctx.signal);
  if (decided.status !== "approved") throw new Error("the user did not approve operating their PC");
  if (decided.scope === "always-for-agent") k.hostApprovals.set(ctx.agent.id, { scope: "always-for-agent" });
  else if (decided.scope === "task" && ctx.taskId) k.hostApprovals.set(ctx.agent.id, { scope: "task", taskId: ctx.taskId });
}

/** Driver results: text parts joined, images saved in the workspace (models get a path, not base64). */
async function hostResult(r: McpToolResult, workspace: string): Promise<unknown> {
  const texts: string[] = [];
  const images: { path: string; mime: string }[] = [];
  for (const part of r.content ?? []) {
    if (part.type === "text" && typeof part["text"] === "string") texts.push(part["text"] as string);
    if (part.type === "image" && typeof part["data"] === "string") {
      const mime = typeof part["mimeType"] === "string" ? (part["mimeType"] as string) : "image/png";
      const file = join(workspace, "screenshots", `host-${new Date().toISOString().replace(/[:.]/g, "-")}.${mime.includes("jpeg") ? "jpg" : "png"}`);
      mkdirSync(dirname(file), { recursive: true });
      await writeFile(file, Buffer.from(part["data"] as string, "base64"));
      images.push({ path: file, mime });
    }
  }
  if (r.isError) throw new Error(texts.join("\n") || "the desktop driver refused the action");
  return { text: texts.join("\n"), images, ...(r.structuredContent ? { data: r.structuredContent } : {}) };
}
