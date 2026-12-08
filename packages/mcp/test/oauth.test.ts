import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { TeamBotEvent } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { createMcpHub, type TeamBotMcpHub } from "../src/index.ts";
import { FakeGate, FakeVault, makeServer, waitFor } from "./helpers.ts";

const hubs: TeamBotMcpHub[] = [];
const servers: HttpServer[] = [];
afterEach(async () => {
  await Promise.all(hubs.splice(0).map((h) => h.close()));
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); })));
});

async function body(req: IncomingMessage): Promise<string> {
  let s = "";
  for await (const c of req) s += String(c);
  return s;
}

/** An OAuth 2.1 authorization server (PKCE + dynamic registration + refresh) in front of an MCP endpoint. */
async function startProtectedServer() {
  const state = { valid: new Set<string>(), issued: 0, refreshes: 0, pending: new Map<string, { challenge: string; redirect: string }>(), origin: "" };
  const http = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", state.origin);
    const json = (status: number, data: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return json(200, { resource: `${state.origin}/mcp`, authorization_servers: [state.origin] });
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(200, {
        issuer: state.origin, authorization_endpoint: `${state.origin}/authorize`, token_endpoint: `${state.origin}/token`, registration_endpoint: `${state.origin}/register`,
        response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (url.pathname === "/register") return json(201, { ...JSON.parse(await body(req)), client_id: "client-1", client_id_issued_at: Math.floor(Date.now() / 1000) });
    if (url.pathname === "/authorize") {
      const code = `code-${state.pending.size + 1}`;
      state.pending.set(code, { challenge: url.searchParams.get("code_challenge") ?? "", redirect: url.searchParams.get("redirect_uri") ?? "" });
      const to = new URL(url.searchParams.get("redirect_uri")!);
      to.searchParams.set("code", code);
      to.searchParams.set("state", url.searchParams.get("state") ?? "");
      return res.writeHead(302, { location: to.toString() }).end();
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(await body(req));
      const issue = () => {
        const token = `at-${++state.issued}`;
        state.valid.add(token);
        return json(200, { access_token: token, token_type: "Bearer", expires_in: 3600, refresh_token: `rt-${state.issued}` });
      };
      if (form.get("grant_type") === "authorization_code") {
        const p = state.pending.get(form.get("code") ?? "");
        const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (!p || p.challenge !== challenge || p.redirect !== form.get("redirect_uri")) return json(400, { error: "invalid_grant" });
        state.pending.delete(form.get("code")!);
        return issue();
      }
      if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") === `rt-${state.issued}`) {
        state.refreshes++;
        return issue();
      }
      return json(400, { error: "invalid_grant" });
    }
    if (url.pathname === "/mcp") {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      if (!token || !state.valid.has(token)) {
        return res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${state.origin}/.well-known/oauth-protected-resource/mcp"` }).end();
      }
      const server = makeServer([{ name: "inbox", readOnly: true }]);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => void transport.close());
      await server.connect(transport);
      return transport.handleRequest(req, res);
    }
    res.writeHead(404).end();
  });
  servers.push(http);
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  state.origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return state;
}

describe("OAuth for remote MCP servers", () => {
  it("asks the user to sign in, completes PKCE via the loopback callback, keeps tokens in the vault and refreshes them", async () => {
    const as = await startProtectedServer();
    const db = Db.memory();
    const events = new EventLog(db);
    const seen: TeamBotEvent[] = [];
    events.subscribe((e) => seen.push(e));
    const vault = new FakeVault();
    const hub = createMcpHub({ db, vault, events, locale: "en", options: { startupTimeoutMs: 5_000, backoff: { initialMs: 50, maxMs: 200 } } });
    hubs.push(hub);
    const gate = new FakeGate();
    await hub.upsert({ id: "mail", label: "Mail", enabled: true, transport: { kind: "http", url: `${as.origin}/mcp` } });
    await hub.connectAll(gate);

    const waiting = hub.status("mail")[0]!;
    expect(waiting.state).toBe("needs-auth");
    expect(gate.tools.size).toBe(0);
    const authUrl = new URL(waiting.authorizationUrl!);
    expect(authUrl.origin).toBe(as.origin);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
    expect(vault.loginsById.get("mcp_mail")).toMatchObject({ kind: "oauth", status: "needs-login", service: "mcp:mail" });
    expect(seen.some((e) => e.type === "notification" && e.data.reason === "needs-you")).toBe(true);

    const toCallback = await fetch(authUrl, { redirect: "manual" });
    const callback = await fetch(toCallback.headers.get("location")!);
    expect(callback.status).toBe(200);
    expect(await callback.text()).toContain("Signed in to Mail");

    await waitFor(() => hub.status("mail")[0]?.state === "connected", 5_000, "connected after sign-in");
    expect(gate.tools.has("mcp:mail:inbox")).toBe(true);
    expect(vault.loginsById.get("mcp_mail")!.status).toBe("ok");
    const stored = vault.secrets.get("mcp_mail")!;
    expect(JSON.parse(stored["oauth.tokens"]!)).toMatchObject({ access_token: "at-1", refresh_token: "rt-1" });
    expect(stored["oauth.verifier"]).toBeUndefined();
    expect(JSON.stringify(db.all("SELECT * FROM mcp_servers"))).not.toContain("at-1");
    expect((await gate.invoke("mcp:mail:inbox")).ok).toBe(true);

    as.valid.clear();
    const afterExpiry = await gate.invoke("mcp:mail:inbox");
    expect(afterExpiry.ok).toBe(true);
    expect(as.refreshes).toBe(1);
    expect(JSON.parse(vault.secrets.get("mcp_mail")!["oauth.tokens"]!).access_token).toBe("at-2");
  });

  it("asks once per due sign-in, not again on every engine restart", async () => {
    const as = await startProtectedServer();
    const db = Db.memory();
    const vault = new FakeVault();
    const needsYou = async () => {
      const events = new EventLog(db);
      const seen: TeamBotEvent[] = [];
      events.subscribe((e) => seen.push(e));
      const hub = createMcpHub({ db, vault, events, options: { startupTimeoutMs: 5_000 } });
      hubs.push(hub);
      if (hub.servers().length === 0) await hub.upsert({ id: "mail", label: "Mail", enabled: true, transport: { kind: "http", url: `${as.origin}/mcp` } });
      await hub.connectAll(new FakeGate());
      await waitFor(() => hub.status("mail")[0]?.state === "needs-auth", 5_000, "needs-auth");
      await new Promise((r) => setTimeout(r, 20));
      await hub.close();
      return seen.filter((e) => e.type === "notification" && e.data.reason === "needs-you").length;
    };
    expect(await needsYou()).toBe(1);
    expect(await needsYou()).toBe(0);
  });

  it("rejects a callback with an unknown state", async () => {
    const hub = createMcpHub({ db: Db.memory(), locale: "en" });
    hubs.push(hub);
    const { httpUrl } = await hub.serveTeamBotTools(new FakeGate());
    const res = await fetch(httpUrl.replace(/\/mcp$/, "/oauth/callback?code=x&state=forged"));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("not valid");
  });

  it("starts a sign-in on request and refuses servers without OAuth", async () => {
    const as = await startProtectedServer();
    const hub = createMcpHub({ db: Db.memory(), vault: new FakeVault() });
    hubs.push(hub);
    await hub.upsert({ id: "mail", label: "Mail", enabled: false, transport: { kind: "http", url: `${as.origin}/mcp` } });
    const { authorizationUrl } = await hub.startAuth("mail");
    expect(authorizationUrl).toContain(`${as.origin}/authorize`);
    await hub.upsert({ id: "plain", label: "Plain", enabled: false, transport: { kind: "stdio", command: "x" } });
    await expect(hub.startAuth("plain")).rejects.toThrow(/does not use OAuth/);
  });
});
