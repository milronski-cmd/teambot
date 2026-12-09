import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { errorStatus } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { createMcpHub, type TeamBotMcpHub } from "../src/index.ts";
import { isAlive } from "../src/stdio.ts";
import { FakeGate, FakeVault, makeServer, waitFor } from "./helpers.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/stdio-server.mjs", import.meta.url));
const TREE_FIXTURE = fileURLToPath(new URL("./fixtures/tree-server.mjs", import.meta.url));
const hubs: TeamBotMcpHub[] = [];
const httpServers: HttpServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(hubs.splice(0).map((h) => h.close()));
  await Promise.all(httpServers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); })));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function hubWith(extra: { vault?: FakeVault; db?: Db } = {}) {
  const db = extra.db ?? Db.memory();
  const vault = extra.vault ?? new FakeVault();
  const hub = createMcpHub({ db, vault, options: { startupTimeoutMs: 10_000, backoff: { initialMs: 50, maxMs: 200 } } });
  hubs.push(hub);
  return { hub, db, vault, gate: new FakeGate() };
}

const envReport = async (gate: FakeGate, id = "fixture") => JSON.parse(((await gate.invoke(`mcp:${id}:env`)).output as { text: string }).text) as Record<string, unknown>;

describe("stdio servers", () => {
  it("spawns the server, passes the secret env from the vault, and masks it in diagnostics", async () => {
    const { hub, db, vault, gate } = hubWith();
    await hub.upsert({ id: "fixture", label: "Fixture", enabled: true, transport: { kind: "stdio", command: process.execPath, args: [FIXTURE], env: { FIXTURE_TOKEN: "tok-1234567890", FIXTURE_MODE: "test" } } });

    const row = db.get<{ json: string }>("SELECT json FROM mcp_servers WHERE id = 'fixture'")!;
    expect(row.json).not.toContain("tok-1234567890");
    expect(row.json).toContain("vault:mcp_fixture#env.FIXTURE_TOKEN");
    expect(row.json).toContain('"FIXTURE_MODE":"test"');
    expect(vault.secrets.get("mcp_fixture")).toEqual({ "env.FIXTURE_TOKEN": "tok-1234567890" });
    expect(hub.servers()[0]!.transport).toMatchObject({ env: { FIXTURE_TOKEN: "vault:mcp_fixture#env.FIXTURE_TOKEN" } });

    process.env.TEAMBOT_TEST_ENGINE_SECRET = "engine-only";
    try {
      await hub.connectAll(gate);
    } finally {
      delete process.env.TEAMBOT_TEST_ENGINE_SECRET;
    }
    expect(hub.status("fixture")[0]!.state).toBe("connected");
    expect(await envReport(gate)).toMatchObject({ token: "tok-1234567890", mode: "test", leak: null, hasPath: true });
    await waitFor(() => (hub.status("fixture")[0]?.stderr ?? "").includes("fixture started"), 3_000, "stderr");
    expect(hub.status("fixture")[0]!.stderr).toContain("token ***");
    expect(hub.status("fixture")[0]!.stderr).not.toContain("tok-1234567890");
  });

  it("expands only allow-listed variables, never the engine's own keys", async () => {
    const { hub, gate } = hubWith();
    process.env.TEAMBOT_TEST_ENGINE_SECRET = "sk-engine-provider-key";
    try {
      await hub.upsert({
        id: "fixture", label: "Fixture", enabled: true,
        transport: { kind: "stdio", command: process.execPath, args: [FIXTURE, "--home=${PATH}", "--key=${TEAMBOT_TEST_ENGINE_SECRET}", "--fallback=${TEAMBOT_TEST_ENGINE_SECRET:-none}"], env: { FIXTURE_EXPANDED: "${TEAMBOT_TEST_ENGINE_SECRET}", FIXTURE_MODE: "${PATH}" } },
      });
      await hub.connectAll(gate);
      const report = await envReport(gate);
      expect(report.expanded).toBe("");
      expect(report.mode).toBe(process.env.PATH);
      expect(report.argv).toEqual([`--home=${process.env.PATH}`, "--key=", "--fallback=none"]);
      expect(JSON.stringify(report)).not.toContain("sk-engine-provider-key");
    } finally {
      delete process.env.TEAMBOT_TEST_ENGINE_SECRET;
    }
  });

  it("moves secret arguments into the vault and passes them only when the server starts", async () => {
    const { hub, db, vault, gate } = hubWith();
    await hub.upsert({ id: "fixture", label: "Fixture", enabled: true, transport: { kind: "stdio", command: process.execPath, args: [FIXTURE, "--api-key=k-123456789", "--token", "t-abcdefghij", "ghp_literalsecret12345", "--verbose"] } });
    const stored = hub.servers()[0]!.transport;
    expect(stored).toMatchObject({ args: [FIXTURE, "--api-key=${vault:mcp_fixture#arg.api-key}", "--token", "${vault:mcp_fixture#arg.token}", "${vault:mcp_fixture#arg.4}", "--verbose"] });
    expect(db.get<{ json: string }>("SELECT json FROM mcp_servers")!.json).not.toMatch(/k-123456789|t-abcdefghij|ghp_literal/);
    expect(vault.secrets.get("mcp_fixture")).toEqual({ "arg.api-key": "k-123456789", "arg.token": "t-abcdefghij", "arg.4": "ghp_literalsecret12345" });
    await hub.connectAll(gate);
    expect((await envReport(gate)).argv).toEqual(["--api-key=k-123456789", "--token", "t-abcdefghij", "ghp_literalsecret12345", "--verbose"]);

    await hub.upsert({ ...hub.servers()[0]!, label: "Renamed" });
    expect(vault.secrets.get("mcp_fixture")).toEqual({ "arg.api-key": "k-123456789", "arg.token": "t-abcdefghij", "arg.4": "ghp_literalsecret12345" });
  });

  it("restarts a crashed server process and keeps working", async () => {
    const { hub, gate } = hubWith();
    await hub.upsert({ id: "fixture", label: "Fixture", enabled: true, transport: { kind: "stdio", command: process.execPath, args: [FIXTURE] } });
    await hub.connectAll(gate);
    expect((await gate.invoke("mcp:fixture:crash")).ok).toBe(true);
    await waitFor(() => hub.status("fixture")[0]?.state !== "connected", 5_000, "crash noticed");
    await waitFor(() => hub.status("fixture")[0]?.state === "connected", 10_000, "restart");
    const echo = await gate.invoke("mcp:fixture:echo", { text: "again" });
    expect(echo.output).toEqual({ text: "again" });
  });

  it("reports a command that does not exist as failed without throwing", async () => {
    const { hub, gate } = hubWith();
    await hub.upsert({ id: "missing", label: "Missing", enabled: true, transport: { kind: "stdio", command: "teambot-no-such-command-xyz" } });
    await hub.connectAll(gate);
    const st = hub.status("missing")[0]!;
    expect(st.state).toBe("failed");
    expect(st.error).toBeTruthy();
    expect(gate.tools.size).toBe(0);
  });

  it.runIf(process.platform === "win32")("stops a server as a whole process tree on Windows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-mcp-tree-"));
    dirs.push(dir);
    const pidFile = join(dir, "child.pid");
    const launcher = join(dir, "launch-server.cmd");
    writeFileSync(launcher, `@"${process.execPath}" "${TREE_FIXTURE}"\r\n`);
    const { hub, gate } = hubWith();
    await hub.upsert({ id: "tree", label: "Tree", enabled: true, transport: { kind: "stdio", command: launcher, env: { TREE_PID_FILE: pidFile } } });
    await hub.connectAll(gate);
    expect(hub.status("tree")[0]!.state).toBe("connected");
    const childPid = (JSON.parse(readFileSync(pidFile, "utf8")) as { pid: number }).pid;
    expect(isAlive(childPid)).toBe(true);
    await hub.close();
    await waitFor(() => !isAlive(childPid), 5_000, "child process gone");
  }, 20_000);
});

describe("server definitions and secrets", () => {
  it("keeps a secret when the dashboard sends its pointer back, and drops it when the entry goes", async () => {
    const { hub, db, vault } = hubWith();
    await hub.upsert({ id: "s", label: "S", enabled: false, transport: { kind: "stdio", command: "x", env: { API_KEY: "secret-value-1" } } });
    const listed = hub.servers()[0]!;
    expect(JSON.stringify(listed)).not.toContain("secret-value-1");
    await hub.upsert({ ...listed, label: "Renamed" });
    expect(db.get<{ json: string }>("SELECT json FROM mcp_servers WHERE id = 's'")!.json).not.toContain("secret-value-1");
    expect(vault.secrets.get("mcp_s")).toEqual({ "env.API_KEY": "secret-value-1" });
    await hub.upsert({ ...listed, transport: { kind: "stdio", command: "x" } });
    expect(vault.secrets.get("mcp_s")).toEqual({});
  });

  it("does not keep a server, nor an empty vault login, when its secret could not be stored", async () => {
    const vault = new FakeVault();
    vault.setSecret = async () => { throw new Error("vault locked"); };
    const { hub } = hubWith({ vault });
    await expect(hub.upsert({ id: "s", label: "S", enabled: false, transport: { kind: "stdio", command: "x", env: { API_KEY: "secret-value-1" } } })).rejects.toThrow(/vault locked/);
    expect(hub.servers()).toEqual([]);
    expect(vault.logins()).toEqual([]);
  });

  it("serializes saves of one server, so concurrent saves leave exactly the last definition's secrets", async () => {
    const vault = new FakeVault();
    const realGet = vault.getSecret.bind(vault);
    vault.getSecret = async (id) => {
      await new Promise((r) => setTimeout(r, 5));
      return realGet(id);
    };
    const { hub } = hubWith({ vault });
    const a = hub.upsert({ id: "s", label: "A", enabled: false, transport: { kind: "stdio", command: "x", env: { A_TOKEN: "token-aaaaaaa" } } });
    const b = hub.upsert({ id: "s", label: "B", enabled: false, transport: { kind: "stdio", command: "x", env: { B_TOKEN: "token-bbbbbbb" } } });
    await Promise.all([a, b]);
    expect(hub.servers()[0]!.label).toBe("B");
    expect(vault.secrets.get("mcp_s")).toEqual({ "env.B_TOKEN": "token-bbbbbbb" });
  });

  it("refuses references to another vault login, to the OAuth state and to secrets that do not exist", async () => {
    const vault = new FakeVault();
    await vault.setSecret("provider-anthropic", { apiKey: "sk-ant-provider" });
    await vault.setSecret("mcp_r", { "oauth.tokens": "tok-should-not-leak" });
    const { hub } = hubWith({ vault });
    const cfg = (value: string) => ({ id: "r", label: "R", enabled: false, transport: { kind: "http" as const, url: "http://127.0.0.1:1/mcp", headers: { "X-Probe": value } }, oauth: false as const });
    for (const value of ["vault:provider-anthropic#apiKey", "Bearer ${vault:provider-anthropic#apiKey}", "vault:mcp_r#oauth.tokens", "vault:mcp_r#header.Nope"]) {
      const err = await hub.upsert(cfg(value)).catch((e: unknown) => e);
      expect(errorStatus(err), value).toBe(400);
    }
    expect(hub.servers()).toEqual([]);
  });
});

describe("Streamable HTTP servers", () => {
  async function startHttp(check: (auth: string | undefined, url: URL) => boolean): Promise<string> {
    const http = createServer(async (req, res) => {
      if (!check(req.headers.authorization, new URL(req.url ?? "/", "http://127.0.0.1"))) {
        res.writeHead(403).end();
        return;
      }
      const server = makeServer([{ name: "lookup", readOnly: true }]);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => void transport.close());
      await server.connect(transport);
      await transport.handleRequest(req, res);
    });
    httpServers.push(http);
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  }

  it("connects with a static auth header kept in the vault", async () => {
    const url = await startHttp((auth) => auth === "Bearer sk-test-abcdef");
    const { hub, db, gate } = hubWith();
    await hub.upsert({ id: "remote", label: "Remote", enabled: true, transport: { kind: "http", url, headers: { Authorization: "Bearer sk-test-abcdef" } }, oauth: false });
    expect(db.get<{ json: string }>("SELECT json FROM mcp_servers")!.json).not.toContain("sk-test");
    await hub.connectAll(gate);
    expect(hub.status("remote")[0]!.state).toBe("connected");
    const res = await gate.invoke("mcp:remote:lookup", { text: "q" });
    expect(res.output).toEqual({ text: 'lookup:{"text":"q"}' });
  });

  it("moves a key in the URL query into the vault and sends it URL-encoded", async () => {
    const url = await startHttp((_auth, u) => u.searchParams.get("api_key") === "k&1 2=3" && u.searchParams.get("region") === "eu");
    const { hub, db, vault, gate } = hubWith();
    await hub.upsert({ id: "q", label: "Q", enabled: true, transport: { kind: "http", url: `${url}?region=eu&api_key=k%261%202%3D3#frag` }, oauth: false });
    expect(hub.servers()[0]!.transport).toMatchObject({ url: `${url}?region=eu&api_key=\${vault:mcp_q#query.api_key}#frag` });
    expect(db.get<{ json: string }>("SELECT json FROM mcp_servers")!.json).not.toContain("k%261");
    expect(vault.secrets.get("mcp_q")).toEqual({ "query.api_key": "k&1 2=3" });
    await hub.connectAll(gate);
    expect(hub.status("q")[0]!.state).toBe("connected");
  });

  it("falls back to the older SSE transport when the server does not speak Streamable HTTP", async () => {
    const sessions = new Map<string, SSEServerTransport>();
    const http = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/sse") {
        const transport = new SSEServerTransport("/messages", res);
        sessions.set(transport.sessionId, transport);
        await makeServer([{ name: "legacy", readOnly: true }]).connect(transport);
        return;
      }
      if (req.method === "POST" && url.pathname === "/messages") {
        const t = sessions.get(url.searchParams.get("sessionId") ?? "");
        if (t) return t.handlePostMessage(req, res);
      }
      res.writeHead(405).end();
    });
    httpServers.push(http);
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/sse`;
    const { hub, gate } = hubWith();
    await hub.upsert({ id: "legacy", label: "Legacy", enabled: true, transport: { kind: "http", url }, oauth: false });
    await hub.connectAll(gate);
    expect(hub.status("legacy")[0]!.state).toBe("connected");
    expect((await gate.invoke("mcp:legacy:legacy", { text: "x" })).output).toEqual({ text: 'legacy:{"text":"x"}' });
  });

  it("marks an unreachable URL as failed and keeps retrying in the background", async () => {
    const url = await startHttp(() => true);
    const dead = url.replace(/:\d+\//, ":1/");
    const { hub, gate } = hubWith();
    await hub.upsert({ id: "dead", label: "Dead", enabled: true, transport: { kind: "http", url: dead }, oauth: false });
    await hub.upsert({ id: "live", label: "Live", enabled: true, transport: { kind: "http", url }, oauth: false });
    await hub.connectAll(gate);
    expect(hub.status("dead")[0]!.state).toBe("failed");
    expect(hub.status("live")[0]!.state).toBe("connected");
    await waitFor(() => (hub.status("dead")[0]?.attempts ?? 0) >= 2, 3_000, "retry");
  });

  it("says which placeholders stayed empty when a server fails", async () => {
    const { hub, gate } = hubWith();
    await hub.upsert({ id: "dead", label: "Dead", enabled: true, transport: { kind: "http", url: "http://127.0.0.1:1/mcp", headers: { "X-Org": "${MY_ORG_ID}" } }, oauth: false });
    await hub.connectAll(gate);
    expect(hub.status("dead")[0]!.error).toContain("not expanded: ${MY_ORG_ID}");
  });
});
