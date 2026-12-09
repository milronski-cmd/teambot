import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolDescriptor } from "@teambot/contracts";
import { createComputerService } from "../src/service.ts";
import { hostShell, shellEnv } from "../src/tools/index.ts";
import type { ComputerDeps, ComputerServiceExt } from "../src/types.ts";
import type { CommandRunner } from "../src/util/process.ts";
import { agent, ctxFor, eventBus, FakeLauncher, FakeVault, tempHome } from "./fakes.ts";

let home: ReturnType<typeof tempHome>;
let launcher: FakeLauncher;
let svc: ComputerServiceExt;

function make(over: Partial<ComputerDeps> = {}) {
  svc = createComputerService({
    events: eventBus().bus,
    vault: new FakeVault(),
    launcher,
    findBrowser: () => ({ product: "chrome", executablePath: "C:/chrome.exe" }),
    hostDriver: null,
    log: () => {},
    ...over,
    config: { home: home.dir, idleMs: 0, ...over.config },
  });
  return svc;
}

const tool = (id: string) => {
  const t = svc.tools().find((x) => x.descriptor.id === id);
  if (!t) throw new Error(`no tool ${id}`);
  return t;
};

beforeEach(() => {
  home = tempHome();
  launcher = new FakeLauncher();
});
afterEach(async () => {
  await svc?.close();
  home.cleanup();
});

describe("tool descriptors", () => {
  it("are valid contract descriptors with descriptions from prompts/computer", () => {
    make();
    const ids = svc.tools().map((t) => t.descriptor.id);
    expect(ids).toEqual([
      "browser_navigate", "browser_snapshot", "browser_click", "browser_type", "browser_screenshot", "browser_extract",
      "file_read", "file_write", "shell",
      "computer_screenshot", "computer_accessibility_tree", "computer_click", "computer_type", "computer_key",
    ]);
    for (const t of svc.tools()) {
      expect(() => ToolDescriptor.parse(t.descriptor)).not.toThrow();
      expect(t.descriptor.description.length).toBeGreaterThan(40);
      expect(t.descriptor.inputSchema["type"]).toBe("object");
    }
    expect(tool("browser_click").descriptor).toMatchObject({ action: "write", capabilities: ["reads-untrusted", "external-change"] });
    expect(tool("browser_navigate").descriptor).toMatchObject({ action: "read", capabilities: ["reads-untrusted"] });
  });

  it("gives long-running tools a gate time limit that fits them, and leaves the rest on the default", () => {
    make();
    expect(tool("shell").descriptor.timeoutMs).toBe(31 * 60_000);
    expect(tool("browser_navigate").descriptor.timeoutMs).toBeUndefined();
    expect(tool("computer_screenshot").descriptor.timeoutMs).toBeGreaterThan(120_000);
  });

  it("marks the host shell as a system change that needs approval, the container shell not", () => {
    make();
    expect(tool("shell").descriptor).toMatchObject({ action: "system-change", capabilities: ["system-change"] });
    make({ config: { container: { enabled: true } }, run: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, truncated: false }) });
    expect(tool("shell").descriptor).toMatchObject({ action: "write" });
  });

  it("rejects invalid input before touching the browser", async () => {
    make();
    await expect(tool("browser_click").handler({ ref: "#submit" }, ctxFor(agent("agt_1")))).rejects.toThrow(/invalid input/);
    await expect(tool("browser_navigate").handler({}, ctxFor(agent("agt_1")))).rejects.toThrow(/invalid input/);
    expect(launcher.launches).toHaveLength(0);
  });
});

describe("browser tools", () => {
  it("navigate, snapshot, click, type, extract and screenshot act on the agent's own browser", async () => {
    make({ config: { snapshotMaxChars: 30 } });
    const a = agent("agt_1");
    const nav = await tool("browser_navigate").handler({ url: "example.org/page" }, ctxFor(a));
    expect(nav).toEqual({ url: "https://example.org/page", title: "Title of https://example.org/page", status: 200 });
    const page = launcher.last.pagesList[0]!;
    page.snapshot = `- button "Go" [ref=e2]\n${"- text: filler\n".repeat(10)}`;
    const snap = (await tool("browser_snapshot").handler({}, ctxFor(a))) as { snapshot: string; truncated: boolean };
    expect(snap.truncated).toBe(true);
    expect(snap.snapshot).toContain("[ref=e2]");
    page.clickNavigatesTo = "https://example.org/next";
    expect(await tool("browser_click").handler({ ref: "e2" }, ctxFor(a))).toMatchObject({ url: "https://example.org/next" });
    await tool("browser_type").handler({ ref: "f1e3", text: "hello", submit: true }, ctxFor(a));
    expect(page.log).toEqual(expect.arrayContaining(["click ref=e2", "fill ref=f1e3 hello", "press ref=f1e3 Enter"]));
    expect(await tool("browser_extract").handler({}, ctxFor(a))).toMatchObject({ text: "Hello page", truncated: false });
    const shot = (await tool("browser_screenshot").handler({}, ctxFor(a))) as { path: string; mime: string };
    expect(shot.mime).toBe("image/png");
    expect(shot.path.startsWith(svc.workspace("agt_1"))).toBe(true);
    expect(existsSync(shot.path)).toBe(true);
    expect(launcher.launches).toHaveLength(1);
  });

  it("enforces the agent's site policy in code, before the browser starts", async () => {
    make();
    const a = agent("agt_1", { sitesBlocked: ["bank.example"], sitesAllowed: [] });
    await expect(tool("browser_navigate").handler({ url: "https://www.bank.example/" }, ctxFor(a))).rejects.toThrow(/blocked/);
    await expect(tool("browser_navigate").handler({ url: "file:///C:/Windows/win.ini" }, ctxFor(a))).rejects.toThrow(/http/);
    expect(launcher.launches).toHaveLength(0);
    const only = agent("agt_2", { sitesAllowed: ["shop.example"] });
    await expect(tool("browser_navigate").handler({ url: "https://other.example/" }, ctxFor(only))).rejects.toThrow(/allowed sites/);
    await tool("browser_navigate").handler({ url: "https://shop.example/" }, ctxFor(only));
    expect(launcher.last.routes).toBe(1);
  });
});

describe("workspace files", () => {
  it("reads and writes inside the agent's own workspace only", async () => {
    make();
    const a = agent("agt_1");
    expect(await tool("file_write").handler({ path: "notes/today.md", content: "hoi" }, ctxFor(a))).toEqual({ path: join("notes", "today.md"), bytes: 3 });
    expect(readFileSync(join(svc.workspace("agt_1"), "notes", "today.md"), "utf8")).toBe("hoi");
    expect(await tool("file_read").handler({ path: "notes/today.md" }, ctxFor(a))).toMatchObject({ content: "hoi" });
    await expect(tool("file_read").handler({ path: "../agt_2/workspace/x.txt" }, ctxFor(a))).rejects.toThrow(/outside/);
    await expect(tool("file_write").handler({ path: join(home.dir, "evil.txt"), content: "x" }, ctxFor(a))).rejects.toThrow(/outside/);
    await expect(tool("file_read").handler({ path: "../agt_1/profile/Cookies" }, ctxFor(a))).rejects.toThrow(/outside/);
  });

  it("refuses files over the read limit", async () => {
    make({ config: { files: { maxReadBytes: 4 } } });
    const a = agent("agt_1");
    await tool("file_write").handler({ path: "big.txt", content: "123456" }, ctxFor(a));
    await expect(tool("file_read").handler({ path: "big.txt" }, ctxFor(a))).rejects.toThrow(/limit/);
  });

  it("reads only regular files", async () => {
    make();
    const a = agent("agt_1");
    await tool("file_write").handler({ path: "dir/x.txt", content: "x" }, ctxFor(a));
    await expect(tool("file_read").handler({ path: "dir" }, ctxFor(a))).rejects.toThrow(/not a file/);
  });
});

describe("shell", () => {
  it("runs on the host in the agent's workspace without a shell wrapper", async () => {
    const seen: { cmd: string; args: string[]; cwd?: string }[] = [];
    const run: CommandRunner = async (cmd, args, opts) => {
      seen.push({ cmd, args, ...(opts?.cwd ? { cwd: opts.cwd } : {}) });
      return { code: 0, stdout: "ok\n", stderr: "", timedOut: false, truncated: false };
    };
    make({ run });
    const r = await tool("shell").handler({ command: "Get-ChildItem" }, ctxFor(agent("agt_1")));
    expect(r).toMatchObject({ exitCode: 0, stdout: "ok\n", where: "workspace" });
    expect(seen[0]!.cwd).toBe(svc.workspace("agt_1"));
    const [cmd, args] = hostShell("Get-ChildItem");
    expect(seen[0]!.cmd).toBe(cmd);
    expect(seen[0]!.args).toEqual(args);
  });

  it("really runs a command (local process, no network)", async () => {
    make();
    const r = (await tool("shell").handler({ command: "echo teambot" }, ctxFor(agent("agt_1")))) as { exitCode: number; stdout: string };
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("teambot");
  }, 30_000);

  it("never falls back to the user's PC when the container computer is enabled but down", async () => {
    const run: CommandRunner = async () => ({ code: 1, stdout: "", stderr: "cannot connect", timedOut: false, truncated: false });
    make({ run, config: { container: { enabled: true } } });
    await expect(tool("shell").handler({ command: "rm -rf /" }, ctxFor(agent("agt_1")))).rejects.toThrow(/never fall back/);
  });

  it("keeps the engine's secrets out of the agent's shell", () => {
    const env = shellEnv({ PATH: "/bin", OPENAI_API_KEY: "sk", GITHUB_TOKEN: "t", TEAMBOT_HOME: "h", DB_PASSWORD: "p", LANG: "nl" });
    expect(env).toEqual({ OPENAI_API_KEY: undefined, GITHUB_TOKEN: undefined, TEAMBOT_HOME: undefined, DB_PASSWORD: undefined });
  });

  it("really keeps a secret from a real shell", async () => {
    process.env["TEAMBOT_TEST_SECRET_TOKEN"] = "hunter2";
    try {
      make();
      const cmd = process.platform === "win32" ? "Write-Output \"[$env:TEAMBOT_TEST_SECRET_TOKEN]\"" : "echo \"[$TEAMBOT_TEST_SECRET_TOKEN]\"";
      const r = (await tool("shell").handler({ command: cmd }, ctxFor(agent("agt_1")))) as { stdout: string };
      expect(r.stdout.trim()).toBe("[]");
    } finally {
      delete process.env["TEAMBOT_TEST_SECRET_TOKEN"];
    }
  }, 30_000);

  it("builds PowerShell on Windows and sh elsewhere", () => {
    expect(hostShell("dir", "win32")).toEqual(["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "dir"]]);
    expect(hostShell("ls", "linux")).toEqual(["/bin/sh", ["-c", "ls"]]);
  });
});
