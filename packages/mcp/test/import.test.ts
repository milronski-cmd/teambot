import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Db } from "@teambot/store";
import { createMcpHub, importPaths, type TeamBotMcpHub } from "../src/index.ts";
import { parseJsonc } from "../src/import.ts";
import { FakeGate, FakeVault } from "./helpers.ts";

const dirs: string[] = [];
const hubs: TeamBotMcpHub[] = [];
afterEach(async () => {
  await Promise.all(hubs.splice(0).map((h) => h.close()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeHome(): { home: string; appData: string } {
  const home = mkdtempSync(join(tmpdir(), "tb-mcp-import-"));
  dirs.push(home);
  const appData = join(home, "AppData", "Roaming");
  writeFileSync(join(home, ".claude.json"), JSON.stringify({
    numStartups: 12,
    projects: { "C:/work": { history: ["private"], mcpServers: { project: { command: "proj" } } } },
    mcpServers: {
      "GitHub Tools": { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_abcdefghijklmnop" } },
      context7: { type: "http", url: "https://mcp.context7.com/mcp", headers: { "X-Api-Key": "c7-secret-key" } },
      broken: { type: "stdio" },
    },
  }));
  mkdirSync(join(appData, "Claude"), { recursive: true });
  writeFileSync(join(appData, "Claude", "claude_desktop_config.json"), JSON.stringify({
    mcpServers: {
      filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "C:/Users/me/Documents"] },
      github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
    },
  }));
  mkdirSync(join(home, ".cursor"), { recursive: true });
  writeFileSync(join(home, ".cursor", "mcp.json"), `{
    // Cursor file with a comment and a trailing comma
    "mcpServers": {
      "linear": { "url": "https://mcp.linear.app/sse", },
      "filesystem": { "command": "uvx", "args": ["mcp-server-fs"] },
    },
  }`);
  return { home, appData };
}

describe("import from other AI tools", () => {
  it("knows where Claude Code, Claude Desktop and Cursor keep their MCP config on Windows", () => {
    const p = importPaths({ home: "C:\\Users\\me", appData: "C:\\Users\\me\\AppData\\Roaming", platform: "win32" });
    expect(p["claude-code"]).toBe(join("C:\\Users\\me", ".claude.json"));
    expect(p["claude-desktop"]).toBe(join("C:\\Users\\me\\AppData\\Roaming", "Claude", "claude_desktop_config.json"));
    expect(p.cursor).toBe(join("C:\\Users\\me", ".cursor", "mcp.json"));
  });

  it("imports every server switched off, secrets into the vault, duplicates and invalid entries skipped", async () => {
    const { home, appData } = fakeHome();
    const vault = new FakeVault();
    const db = Db.memory();
    const hub = createMcpHub({ db, vault });
    hubs.push(hub);

    const report = await hub.importServers({ home, appData, platform: "win32" });
    expect(report.imported.sort()).toEqual(["context7", "filesystem", "filesystem-2", "github-tools", "linear"]);
    expect(report.skipped.map((s) => [s.source, s.name, s.status])).toEqual(
      expect.arrayContaining([["claude-code", "broken", "invalid"], ["claude-desktop", "github", "exists"]]),
    );
    expect(report.skipped.some((s) => s.name === "project")).toBe(false);

    const servers = hub.servers();
    expect(servers.every((s) => !s.enabled)).toBe(true);
    const gh = servers.find((s) => s.id === "github-tools")!;
    expect(gh).toMatchObject({ label: "GitHub Tools", source: "claude-code", transport: { kind: "stdio", command: "npx", env: { GITHUB_PERSONAL_ACCESS_TOKEN: "vault:mcp_github-tools#env.GITHUB_PERSONAL_ACCESS_TOKEN" } } });
    expect(vault.secrets.get("mcp_github-tools")).toEqual({ "env.GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_abcdefghijklmnop" });
    expect(servers.find((s) => s.id === "context7")).toMatchObject({ httpTransport: "streamable", transport: { headers: { "X-Api-Key": "vault:mcp_context7#header.X-Api-Key" } } });
    expect(servers.find((s) => s.id === "linear")).toMatchObject({ source: "cursor", httpTransport: "auto" });
    expect(JSON.stringify(db.all("SELECT * FROM mcp_servers"))).not.toMatch(/ghp_abc|c7-secret/);

    const gate = new FakeGate();
    await hub.connectAll(gate);
    expect(gate.tools.size).toBe(0);
    expect(hub.status().every((s) => s.state === "disabled")).toBe(true);

    const again = await hub.importServers({ home, appData, platform: "win32" });
    expect(again.imported).toEqual([]);
  });

  it("finds nothing (and changes nothing) when the tools are not installed", async () => {
    const empty = mkdtempSync(join(tmpdir(), "tb-mcp-empty-"));
    dirs.push(empty);
    const hub = createMcpHub({ db: Db.memory(), vault: new FakeVault() });
    hubs.push(hub);
    expect(hub.detectImports({ home: empty, appData: join(empty, "AppData"), platform: "win32" })).toEqual([]);
    expect(await hub.importServers({ home: empty, appData: join(empty, "AppData"), platform: "win32" })).toEqual({ imported: [], skipped: [] });
    expect(hub.servers()).toEqual([]);
  });

  it("keeps the reserved id free, refuses non-http URLs and recognises a server whose secret arguments moved to the vault", async () => {
    const home = mkdtempSync(join(tmpdir(), "tb-mcp-import-"));
    dirs.push(home);
    writeFileSync(join(home, ".claude.json"), JSON.stringify({
      mcpServers: {
        teambot: { command: "teambot-mcp" },
        ftp: { url: "ftp://files.example.com/mcp" },
        brave: { command: "npx", args: ["-y", "brave-search", "--api-key", "BSA-secret-0123456789"] },
      },
    }));
    const vault = new FakeVault();
    const hub = createMcpHub({ db: Db.memory(), vault });
    hubs.push(hub);
    const opts = { home, appData: join(home, "AppData"), platform: "win32" as const, sources: ["claude-code" as const] };
    const report = await hub.importServers(opts);
    expect(report.imported.sort()).toEqual(["brave", "teambot-2"]);
    expect(report.skipped).toEqual([expect.objectContaining({ name: "ftp", status: "invalid" })]);
    expect(hub.servers().find((s) => s.id === "brave")!.transport).toMatchObject({ args: ["-y", "brave-search", "--api-key", "${vault:mcp_brave#arg.api-key}"] });
    expect(vault.secrets.get("mcp_brave")).toEqual({ "arg.api-key": "BSA-secret-0123456789" });

    const again = hub.detectImports(opts);
    expect(again.find((c) => c.name === "brave")).toMatchObject({ status: "exists", reason: 'same server as "brave"' });
    expect((await hub.importServers(opts)).imported).toEqual([]);
  });

  it("parses JSON with comments and trailing commas without touching strings", () => {
    expect(parseJsonc('{ "a": "http://x//y", /* c */ "b": [1, 2,], }')).toEqual({ a: "http://x//y", b: [1, 2] });
  });
});
