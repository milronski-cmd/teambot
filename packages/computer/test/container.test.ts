import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ContainerBackend,
  DEFAULT_CONTAINER,
  containerExecArgs,
  containerName,
  containerRunArgs,
  detectContainerRuntime,
  engineHostPath,
} from "../src/container/runtime.ts";
import { createComputerService } from "../src/service.ts";
import type { CommandRunner, RunResult } from "../src/util/process.ts";
import { agent, ctxFor, eventBus, FakeLauncher, FakeVault, tempHome } from "./fakes.ts";

const res = (code: number, stdout = ""): RunResult => ({ code, stdout, stderr: code ? "err" : "", timedOut: false, truncated: false });

function fakeRunner(script: (cmd: string, args: string[]) => RunResult) {
  const calls: string[][] = [];
  const run: CommandRunner = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return script(cmd, args);
  };
  return { run, calls };
}

describe("container commands", () => {
  it("names containers by digest, never by agent-controlled text", () => {
    expect(containerName("agt_1")).toMatch(/^teambot-computer-[0-9a-f]{16}$/);
    expect(containerName("../../x")).toMatch(/^teambot-computer-[0-9a-f]{16}$/);
    expect(containerName("agt_1")).not.toBe(containerName("agt_2"));
  });

  it("builds a hardened run command for podman on Windows, with a pinned image and no password in it", () => {
    const args = containerRunArgs({
      runtime: "podman", platform: "win32", agentId: "agt_1", workspaceDir: "C:\\Users\\u\\.teambot\\computers\\agt_1\\workspace",
      envFile: "C:\\Users\\u\\.teambot\\computers\\agt_1\\container.env", timezone: "Europe/Amsterdam", locale: "nl-NL", config: DEFAULT_CONTAINER,
    });
    expect(args.slice(0, 4)).toEqual(["run", "-d", "--name", containerName("agt_1")]);
    expect(args).toContain("keep-id:uid=1000,gid=1000");
    expect(args.join(" ")).toContain("--shm-size 1g");
    expect(args.join(" ")).toContain("--security-opt no-new-privileges");
    expect(args).toContain("type=bind,source=/mnt/c/Users/u/.teambot/computers/agt_1/workspace,target=/home/cua/workspace,relabel=private");
    expect(args).toContain("127.0.0.1::6901");
    expect(args).toContain("TZ=Europe/Amsterdam");
    expect(args).toContain("LANG=nl_NL.UTF-8");
    expect(args[args.length - 1]).toMatch(/^docker\.io\/trycua\/xfce-cua@sha256:[0-9a-f]{64}$/);
    expect(args[args.indexOf("--env-file") + 1]).toBe("C:\\Users\\u\\.teambot\\computers\\agt_1\\container.env");
    expect(args.some((a) => a.startsWith("VNC_PW"))).toBe(false);
  });

  it("keeps Windows paths for docker and maps them for podman", () => {
    expect(engineHostPath("docker", "C:\\a\\b", "win32")).toBe("C:\\a\\b");
    expect(engineHostPath("podman", "D:\\x y\\z", "win32")).toBe("/mnt/d/x y/z");
    expect(engineHostPath("podman", "/home/u", "linux")).toBe("/home/u");
  });

  it("runs commands as the desktop user in the workspace", () => {
    expect(containerExecArgs("agt_1", "ls -la", { user: "cua", cwd: "/home/cua/workspace" }))
      .toEqual(["exec", "--user", "cua", "--workdir", "/home/cua/workspace", containerName("agt_1"), "bash", "-lc", "ls -la"]);
  });

});

describe("container detection and lifecycle", () => {
  let home: ReturnType<typeof tempHome>;
  beforeEach(() => { home = tempHome(); });
  afterEach(() => home.cleanup());

  it("prefers a healthy podman on Windows and finds nothing on this kind of PC", async () => {
    expect(await detectContainerRuntime(fakeRunner((cmd) => res(cmd === "podman" ? 0 : 1)).run, "win32")).toBe("podman");
    expect(await detectContainerRuntime(fakeRunner((cmd) => res(cmd === "docker" ? 0 : 1)).run, "win32")).toBe("docker");
    expect(await detectContainerRuntime(fakeRunner(() => res(1)).run, "win32")).toBeUndefined();
    const throwing: CommandRunner = async () => { throw new Error("ENOENT"); };
    expect(await detectContainerRuntime(throwing, "win32")).toBeUndefined();
  });

  it("is off unless enabled, even when a runtime exists", async () => {
    const { run, calls } = fakeRunner(() => res(0));
    const b = new ContainerBackend({ run, config: DEFAULT_CONTAINER, home: home.dir, identity: { timezone: "UTC", locale: "en-US" } });
    expect(await b.available()).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("creates a missing container with the password only in a short-lived env file, and starts a stopped one", async () => {
    let state: "missing" | "exited" | "running" = "missing";
    const dirs = { root: join(home.dir, "agt_1"), workspace: join(home.dir, "agt_1", "workspace") };
    let envFileSeen = "";
    const { run, calls } = fakeRunner((_cmd, args) => {
      if (args[0] === "info") return res(0);
      if (args[0] === "inspect") return state === "missing" ? res(1) : res(0, `${state}\n`);
      if (args[0] === "run") {
        envFileSeen = readFileSync(args[args.indexOf("--env-file") + 1]!, "utf8");
        state = "running";
        return res(0, "id");
      }
      if (args[0] === "start") { state = "running"; return res(0); }
      return res(0);
    });
    const b = new ContainerBackend({ run, config: { ...DEFAULT_CONTAINER, enabled: true }, home: home.dir, identity: { timezone: "UTC", locale: "en-US" } });
    await b.ensure("agt_1", dirs);
    const password = (JSON.parse(readFileSync(join(dirs.root, "container.json"), "utf8")) as { vncPassword: string }).vncPassword;
    expect(envFileSeen).toBe(`VNC_PW=${password}\n`);
    expect(existsSync(join(dirs.root, "container.env"))).toBe(false);
    expect(calls.flat().some((a) => a.includes(password))).toBe(false);
    expect(calls.filter((c) => c[1] === "run")).toHaveLength(1);
    state = "exited";
    await b.ensure("agt_1", dirs);
    expect(calls.filter((c) => c[1] === "start")).toHaveLength(1);
  });

  it("starts a container once when asked twice at once, and stops it when idle", async () => {
    let created = false;
    const { run, calls } = fakeRunner((_cmd, args) => {
      if (args[0] === "info") return res(0);
      if (args[0] === "inspect") return created ? res(0, "running") : res(1);
      if (args[0] === "run") { created = true; return res(0, "id"); }
      return res(0);
    });
    const b = new ContainerBackend({ run, config: { ...DEFAULT_CONTAINER, enabled: true }, home: home.dir, identity: { timezone: "UTC", locale: "en-US" }, idleMs: 30 });
    const dirs = { root: `${home.dir}/agt_1`, workspace: `${home.dir}/agt_1/workspace` };
    await Promise.all([b.ensure("agt_1", dirs), b.ensure("agt_1", dirs)]);
    expect(calls.filter((c) => c[1] === "run")).toHaveLength(1);
    expect(calls.some((c) => c[1] === "stop")).toBe(false);
    await new Promise((r) => setTimeout(r, 80));
    expect(calls.filter((c) => c[1] === "stop")).toHaveLength(1);
    b.dispose();
  });

  it("caps shell output inside the container like on the PC", async () => {
    const seen: (number | undefined)[] = [];
    const run: CommandRunner = async (_cmd, args, opts) => {
      if (args[0] === "exec") seen.push(opts?.maxOutputBytes);
      return res(0);
    };
    const b = new ContainerBackend({ run, config: { ...DEFAULT_CONTAINER, enabled: true }, home: home.dir, identity: { timezone: "UTC", locale: "en-US" }, runtime: "podman" });
    await b.exec("agt_1", "ls", { timeoutMs: 1000, maxOutputBytes: 123 });
    expect(seen).toEqual([123]);
  });

  it("gives an agent a container computer and runs its shell inside it", async () => {
    const { run, calls } = fakeRunner((_cmd, args) => {
      if (args[0] === "inspect") return res(0, "running");
      if (args[0] === "exec") return res(0, "inside\n");
      return res(0);
    });
    const svc = createComputerService({
      events: eventBus().bus, vault: new FakeVault(), launcher: new FakeLauncher(), hostDriver: null, run, log: () => {},
      findBrowser: () => ({ product: "chrome", executablePath: "C:/chrome.exe" }),
      config: { home: home.dir, container: { enabled: true } },
    });
    const session = await svc.acquire("agt_1");
    expect(session.kind).toBe("container");
    expect(session.viewUrl).toBe("/api/v1/computers/agt_1/live");
    const shell = svc.tools().find((t) => t.descriptor.id === "shell")!;
    expect(await shell.handler({ command: "uname -a" }, ctxFor(agent("agt_1")))).toMatchObject({ exitCode: 0, stdout: "inside\n", where: "container" });
    expect(calls.some((c) => c[1] === "exec" && c.includes("uname -a"))).toBe(true);
    await svc.release("agt_1");
    expect(calls.some((c) => c[1] === "stop")).toBe(true);
    await svc.close();
  });
});
