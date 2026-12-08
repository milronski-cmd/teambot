import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Db } from "@teambot/store";
import { createMcpHub, type TeamBotMcpHub } from "../src/index.ts";
import { FakeGate, FakeVault, makeServer, waitFor } from "./helpers.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/stdio-server.mjs", import.meta.url));
const hubs: TeamBotMcpHub[] = [];
const httpServers: HttpServer[] = [];
afterEach(async () => {
  await Promise.all(hubs.splice(0).map((h) => h.close()));
  await Promise.all(httpServers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); })));
});

function hubWith(extra: { vault?: FakeVault; db?: Db } = {}) {
  const db = extra.db ?? Db.memory();
  const hub = createMcpHub({ db, ...(extra.vault ? { vault: extra.vault } : {}), options: { startupTimeoutMs: 10_000, backoff: { initialMs: 50, maxMs: 200 } } });
  hubs.push(hub);
  return { hub, db, gate: new FakeGate() };
}

describe("stdio servers", () => {
  it("spawns the server, passes the secret env from the vault, and masks it in diagnostics", async () => {
    const vault = new FakeVault();
    const { hub, db, gate } = hubWith({ vault });
    await hub.upsert({ id: "fixture", label: "Fixture", enabled: true, transport: { kind: "stdio", command: process.execPath, args: [FIXTURE], env: { FIXTURE_TOKEN: "tok-1234567890", FIXTURE_MODE: "test" } } });

    const row = db.get<{ json: string; secrets_json: string | null }>("SELECT json, secrets_json FROM mcp_servers WHERE id = 'fixture'")!;
    expect(row.json).not.toContain("tok-1234567890");
    expect(row.json).toContain("vault:env.FIXTURE_TOKEN");
    expect(row.json).toContain('"FIXTURE_MODE":"test"');
    expect(row.secrets_json).toBeNull();
    expect(vault.secrets.get("mcp_fixture")).toEqual({ "env.FIXTURE_TOKEN": "tok-1234567890" });
    expect(hub.servers()[0]!.transport).toMatchObject({ env: { FIXTURE_TOKEN: "vault:env.FIXTURE_TOKEN" } });

    process.env.TEAMBOT_TEST_ENGINE_SECRET = "engine-only";
    try {
      await hub.connectAll(gate);
    } finally {
      delete process.env.TEAMBOT_TEST_ENGINE_SECRET;
    }
    expect(hub.status("fixture")[0]!.state).toBe("connected");
    const env = await gate.invoke("mcp:fixture:env");
    expect(JSON.parse((env.output as { text: string }).text)).toEqual({ token: "tok-1234567890", mode: "test", leak: null, hasPath: true });
    await waitFor(() => (hub.status("fixture")[0]?.stderr ?? "").includes("fixture started"), 3_000, "stderr");
    expect(hub.status("fixture")[0]!.stderr).toContain("token ***");
    expect(hub.status("fixture")[0]!.stderr).not.toContain("tok-1234567890");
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

  it("keeps a secret when the dashboard sends its pointer back, and keeps secrets out of the DB without a vault", async () => {
    const { hub, db } = hubWith();
    await hub.upsert({ id: "s", label: "S", enabled: false, transport: { kind: "stdio", command: "x", env: { API_KEY: "secret-value-1" } } });
    const listed = hub.servers()[0]!;
    expect(JSON.stringify(listed)).not.toContain("secret-value-1");
    await hub.upsert({ ...listed, label: "Renamed" });
    const row = db.get<{ json: string; secrets_json: string }>("SELECT json, secrets_json FROM mcp_servers WHERE id = 's'")!;
    expect(row.json).not.toContain("secret-value-1");
    expect(JSON.parse(row.secrets_json)).toEqual({ "env.API_KEY": "secret-value-1" });
    await hub.upsert({ ...listed, transport: { kind: "stdio", command: "x" } });
    expect(JSON.parse(db.get<{ secrets_json: string }>("SELECT secrets_json FROM mcp_servers WHERE id = 's'")!.secrets_json)).toEqual({});
  });
});

describe("server definitions and secrets", () => {
  it("does not keep a server whose secret could not be stored", async () => {
    const vault = new FakeVault();
    vault.setSecret = async () => { throw new Error("vault locked"); };
    const { hub } = hubWith({ vault });
    await expect(hub.upsert({ id: "s", label: "S", enabled: false, transport: { kind: "stdio", command: "x", env: { API_KEY: "secret-value-1" } } })).rejects.toThrow(/vault locked/);
    expect(hub.servers()).toEqual([]);
  });

  it("swaps in only a value's own secret, never another key such as the OAuth tokens", async () => {
    let seen: string | undefined;
    const check = createServer((req, res) => {
      seen = String(req.headers["x-probe"]);
      res.writeHead(404).end();
    });
    httpServers.push(check);
    await new Promise<void>((r) => check.listen(0, "127.0.0.1", r));
    const vault = new FakeVault();
    const { hub, gate } = hubWith({ vault });
    const url = `http://127.0.0.1:${(check.address() as AddressInfo).port}/mcp`;
    await hub.upsert({ id: "r", label: "R", enabled: true, transport: { kind: "http", url, headers: { "X-Probe": "vault:oauth.tokens" } }, oauth: false, httpTransport: "streamable" });
    await vault.setSecret("mcp_r", { "oauth.tokens": "tok-should-not-leak" });
    await hub.connectAll(gate);
    await waitFor(() => seen !== undefined, 3_000, "request");
    expect(seen).toBe("vault:oauth.tokens");
  });
});

describe("Streamable HTTP servers", () => {
  async function startHttp(check: (auth: string | undefined) => boolean): Promise<string> {
    const http = createServer(async (req, res) => {
      if (!check(req.headers.authorization)) {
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
    const vault = new FakeVault();
    const { hub, db, gate } = hubWith({ vault });
    await hub.upsert({ id: "remote", label: "Remote", enabled: true, transport: { kind: "http", url, headers: { Authorization: "Bearer sk-test-abcdef" } }, oauth: false });
    expect(db.get<{ json: string }>("SELECT json FROM mcp_servers")!.json).not.toContain("sk-test");
    await hub.connectAll(gate);
    expect(hub.status("remote")[0]!.state).toBe("connected");
    const res = await gate.invoke("mcp:remote:lookup", { text: "q" });
    expect(res.output).toEqual({ text: 'lookup:{"text":"q"}' });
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
});
