import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, relative } from "node:path";
import type { Page } from "playwright-core";
import { z } from "zod";
import {
  actor,
  callValue,
  describeWith,
  type ActionKind,
  type AgentAccess,
  type Approval,
  type ApprovalService,
  type AuditLog,
  type Capability,
  type Clock,
  type Locale,
  type ToolCallDescriber,
  type ToolContext,
  type ToolDescriptor,
  type ToolHandler,
} from "@teambot/contracts";
import type { ContainerBackend } from "../container/runtime.ts";
import { accessibilityArgs, auditArgs, clickArgs, driverCall, keyArgs, screenshotArgs, typeArgs } from "../host/args.ts";
import type { HostController } from "../host/control.ts";
import type { HostDriver } from "../host/driver.ts";
import type { McpToolResult } from "../host/mcp-client.ts";
import { t } from "../i18n.ts";
import { loadToolPrompt } from "../prompts.ts";
import type { ComputerConfig } from "../types.ts";
import { secretlessOverrides } from "../util/env.ts";
import type { AgentDirs } from "../util/paths.ts";
import { resolveInside } from "../util/paths.ts";
import type { CommandRunner } from "../util/process.ts";
import { pruneScreenshots, screenshotPath } from "../util/screenshots.ts";
import { checkSite } from "../util/sites.ts";

export interface Toolkit {
  cfg: ComputerConfig;
  /** The language of the texts the person reads (Settings.locale). */
  personLocale: () => Locale;
  clock: Clock;
  run: CommandRunner;
  containers: ContainerBackend;
  host: HostController;
  hostDriver: () => Promise<HostDriver>;
  hostAvailable: () => boolean;
  /** Why host input is impossible right now (no desktop presence, locked PC). */
  hostInputBlocked: () => string | undefined;
  hostApprovals: Map<string, { scope: "task" | "always-for-agent"; taskId?: string }>;
  /** Approval asked for an identical host call that is still open, by call key. */
  pendingHostApprovals: Map<string, string>;
  approvals: Pick<ApprovalService, "request" | "waitFor" | "get"> | undefined;
  audit: Pick<AuditLog, "append"> | undefined;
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
  describeCall?: ToolCallDescriber;
}

const keyCombo = (input: Record<string, unknown>): string | undefined => {
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const keys = list(input.keys).length ? list(input.keys) : typeof input.key === "string" ? [...list(input.modifiers), input.key] : [];
  return keys.length ? callValue(keys.join("+")) : undefined;
};

/**
 * Approval-card phrases (ToolCallDescriber) per tool: what the call will do, in the person's language. Used by the
 * gate's approval and by hostApproval below.
 */
const DESCRIBE: Record<string, ToolCallDescriber> = {
  browser_navigate: describeWith({ nl: "{url} openen in de browser", en: "open {url} in the browser" }),
  browser_snapshot: describeWith({ nl: "de open webpagina lezen", en: "read the open web page" }),
  browser_click: describeWith({ nl: "op element {ref} van de open webpagina klikken", en: "click element {ref} on the open web page" }),
  browser_type: (input, locale) => {
    const text = callValue(input.text);
    if (!text) return undefined;
    const submit = input.submit === true;
    if (locale === "en") return `fill in “${text}” on the open web page${submit ? " and submit it" : ""}`;
    return `“${text}” invullen op de open webpagina${submit ? " en versturen" : ""}`;
  },
  browser_screenshot: describeWith({ nl: "een schermafbeelding van de open webpagina maken", en: "take a screenshot of the open web page" }),
  browser_extract: describeWith({ nl: "de tekst van de open webpagina overnemen", en: "copy the text of the open web page" }),
  file_read: describeWith({ nl: "het bestand {path} lezen", en: "read the file {path}" }),
  file_write: describeWith({ nl: "het bestand {path} schrijven", en: "write the file {path}" }),
  computer_screenshot: describeWith({ nl: "een schermafbeelding van je pc maken", en: "take a screenshot of your PC" }),
  computer_accessibility_tree: describeWith({ nl: "de vensters op je pc uitlezen", en: "read the windows on your PC" }),
  computer_click: describeWith({ nl: "op je pc klikken op ({x}, {y})", en: "click on your PC at ({x}, {y})" }, { nl: "op je pc op een element klikken", en: "click an element on your PC" }),
  computer_type: describeWith({ nl: "“{text}” typen op je pc", en: "type “{text}” on your PC" }),
  computer_key: (input, locale) => {
    const combo = keyCombo(input);
    if (!combo) return undefined;
    return locale === "en" ? `press ${combo} on your PC` : `${combo} indrukken op je pc`;
  },
};
const describeShell = (inContainer: boolean): ToolCallDescriber =>
  inContainer
    ? describeWith({ nl: "de opdracht “{command}” uitvoeren in zijn eigen container", en: "run the command “{command}” in its own container" })
    : describeWith({ nl: "de opdracht “{command}” uitvoeren op je pc", en: "run the command “{command}” on your PC" });

const REF = z.string().regex(/^[a-z]?\d*[a-z]\d+$/i, "a ref like e12 from browser_snapshot");
const ACTION_TIMEOUT_MS = 15_000;
const MAX_SHELL_MS = 30 * 60_000;
/** Room on top of a tool's own waits before the gate's per-call limit ends it. */
const MARGIN_MS = 60_000;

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
    meta: { action: ActionKind; capabilities: Capability[]; deferred?: boolean; timeoutMs?: number; describeCall?: ToolCallDescriber },
    fn: (input: z.infer<S>, ctx: ToolContext) => Promise<unknown>,
  ) => {
    const describeCall = meta.describeCall ?? DESCRIBE[id];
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
        ...(meta.timeoutMs ? { timeoutMs: meta.timeoutMs } : {}),
      },
      handler: async (input, ctx) => {
        const parsed = schema.safeParse(input);
        if (!parsed.success) throw new Error(`invalid input for ${id}: ${z.prettifyError(parsed.error)}`);
        return fn(parsed.data, ctx);
      },
      ...(describeCall ? { describeCall } : {}),
    });
  };

  const pageInfo = async (page: Page) => ({ url: page.url(), title: await page.title().catch(() => "") });

  // ── Browser ───────────────────────────────────────────────────────────────────────────────
  def("browser_navigate", z.object({ url: z.string().min(1) }), { action: "read", capabilities: ["reads-untrusted"] }, async ({ url }, ctx) => {
    const target = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`;
    const verdict = checkSite(target, k.access(ctx));
    if (!verdict.ok) throw new Error(verdict.reason);
    return k.withPage(ctx, async (page) => {
      let response;
      try {
        response = await page.goto(target, { waitUntil: "domcontentloaded", timeout: 45_000 });
      } catch (err) {
        // Chrome commits its error page just after a failed load; left pending, it would cut off the next navigation.
        if (err instanceof Error && err.message.includes("net::ERR_")) {
          await page.waitForURL((u) => u.protocol === "chrome-error:", { waitUntil: "commit", timeout: 3000 }).catch(() => {});
        }
        throw err;
      }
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
      const file = screenshotPath(ws, k.clock(), "", "png");
      await page.screenshot({ path: file, fullPage: fullPage ?? false, timeout: 30_000 });
      pruneScreenshots(ws, k.cfg.files.keepScreenshots);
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
    z.object({ command: z.string().min(1), timeoutMs: z.number().int().positive().max(MAX_SHELL_MS).optional() }),
    inContainer
      ? { action: "write", capabilities: [], timeoutMs: MAX_SHELL_MS + MARGIN_MS, describeCall: describeShell(true) }
      : { action: "system-change", capabilities: ["system-change"], timeoutMs: MAX_SHELL_MS + MARGIN_MS, describeCall: describeShell(false) },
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
  const hostWaitMs = k.cfg.host.maxWaitMs + MARGIN_MS;
  const hostTool = (id: string, input: boolean, schema: z.ZodType<Record<string, unknown>>) =>
    def(
      id,
      schema,
      input
        ? { action: "system-change", capabilities: ["system-change", "sensitive-data"], deferred: true, timeoutMs: hostWaitMs + k.cfg.host.approvalWaitMs }
        : { action: "read", capabilities: ["sensitive-data"], deferred: true, timeoutMs: hostWaitMs },
      async (args, ctx) => {
        const pc = ctx.agent.access.pc;
        if (pc === "none") throw new Error("this agent has no access to the user's PC");
        if (input && pc === "view") throw new Error("this agent may only look at the user's PC (pc access: view)");
        if (!k.hostAvailable()) throw new Error("host control is not available: cua-driver is not installed");
        if (input) {
          const why = k.hostInputBlocked();
          if (why) throw new Error(why);
        }
        const approvalId = ctx.approvalId ?? (input && pc === "operate-with-approval" ? await hostApproval(k, id, args, ctx) : undefined);
        const signal = await k.host.acquire(ctx.agent.id, { input, ...(ctx.signal ? { signal: ctx.signal } : {}) });
        try {
          const driver = await k.hostDriver();
          const call = driverCall(id, args);
          const result = await driver.callTool(call.name, call.args, signal);
          k.audit?.append(actor.agent(ctx.agent.id), `host.${call.name}`, id, {
            runId: ctx.runId,
            ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
            ...(approvalId ? { approvalId } : {}),
            ...(input ? { args: auditArgs(call.name, call.args) } : {}),
          });
          return hostResult(k, result, k.workspace(ctx.agent.id));
        } finally {
          k.host.done(ctx.agent.id, input);
        }
      },
    );
  hostTool("computer_screenshot", false, screenshotArgs);
  hostTool("computer_accessibility_tree", false, accessibilityArgs);
  hostTool("computer_click", true, clickArgs);
  hostTool("computer_type", true, typeArgs);
  hostTool("computer_key", true, keyArgs);

  return tools;
}

/** Security invariant: the engine's own secrets (provider keys, tokens) never reach an agent's shell. */
export const shellEnv = secretlessOverrides;

export function hostShell(command: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  return platform === "win32"
    ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command]]
    : ["/bin/sh", ["-c", command]];
}

const canonical = (v: unknown): string =>
  v && typeof v === "object" && !Array.isArray(v)
    ? `{${Object.keys(v).sort().map((key) => `${JSON.stringify(key)}:${canonical((v as Record<string, unknown>)[key])}`).join(",")}}`
    : JSON.stringify(v) ?? "null";

/**
 * Host input at "operate-with-approval" when the gate did not already ask (no ToolContext.approvalId): asks the
 * person once per identical call, remembers task / always-for-agent answers, and waits at most approvalWaitMs.
 */
async function hostApproval(k: Toolkit, toolId: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string | undefined> {
  const granted = k.hostApprovals.get(ctx.agent.id);
  if (granted && (granted.scope === "always-for-agent" || (granted.taskId !== undefined && granted.taskId === ctx.taskId))) return undefined;
  if (!k.approvals) throw new Error("operating the user's PC needs approval, but no approval service is connected");
  const key = `${ctx.agent.id}\n${toolId}\n${canonical(args)}`;
  const openId = k.pendingHostApprovals.get(key);
  let approval: Approval | undefined = openId ? k.approvals.get(openId) : undefined;
  if (!approval || (approval.status !== "pending" && approval.status !== "approved")) {
    const lang = k.personLocale();
    const action = DESCRIBE[toolId]?.(args, lang) ?? t(lang, "hostApproval.generic", { tool: toolId });
    const vars = { agent: ctx.agent.name, tool: toolId, action, input: JSON.stringify(args).slice(0, 300) };
    approval = k.approvals.request({
      agentId: ctx.agent.id,
      runId: ctx.runId,
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
      kind: "tool-call",
      title: t(lang, "hostApproval.title", vars),
      explanation: t(lang, "hostApproval.explanation", vars),
      payload: { toolId, input: args },
    });
    k.pendingHostApprovals.set(key, approval.id);
  }
  let decided = approval;
  if (decided.status === "pending") {
    const timeout = AbortSignal.timeout(k.cfg.host.approvalWaitMs);
    try {
      decided = await k.approvals.waitFor(approval.id, ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout);
    } catch (err) {
      if (timeout.aborted && !ctx.signal?.aborted) {
        throw new Error("the user has not answered the approval to operate their PC yet; it stays open: call this tool again later with the same input");
      }
      throw err;
    }
  }
  k.pendingHostApprovals.delete(key);
  if (decided.status !== "approved") throw new Error("the user did not approve operating their PC");
  if (decided.scope === "always-for-agent") k.hostApprovals.set(ctx.agent.id, { scope: "always-for-agent" });
  else if (decided.scope === "task" && ctx.taskId) k.hostApprovals.set(ctx.agent.id, { scope: "task", taskId: ctx.taskId });
  return decided.id;
}

/** Driver results: text parts joined, images saved in the workspace (models get a path, not base64). */
function hostResult(k: Toolkit, r: McpToolResult, workspace: string): unknown {
  const texts: string[] = [];
  const images: { path: string; mime: string }[] = [];
  for (const part of r.content ?? []) {
    if (part.type === "text" && typeof part["text"] === "string") texts.push(part["text"] as string);
    if (part.type === "image" && typeof part["data"] === "string") {
      const mime = typeof part["mimeType"] === "string" ? (part["mimeType"] as string) : "image/png";
      const file = screenshotPath(workspace, k.clock(), "host-", mime.includes("jpeg") ? "jpg" : "png");
      writeFileSync(file, Buffer.from(part["data"] as string, "base64"));
      images.push({ path: file, mime });
    }
  }
  if (images.length > 0) pruneScreenshots(workspace, k.cfg.files.keepScreenshots);
  if (r.isError) throw new Error(texts.join("\n") || "the desktop driver refused the action");
  return { text: texts.join("\n"), images, ...(r.structuredContent ? { data: r.structuredContent } : {}) };
}
