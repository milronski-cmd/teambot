import { describe, expect, test } from "vitest";
import type { ExternalAgentDriver, ProviderStatus, RoutingPolicy } from "@teambot/contracts";
import { createModelGateway, type ModelGatewayDeps } from "../src/index.ts";
import { fakeEmbedder, gatewayWith, manualClock, offlineFetch, scripted, textParts, user, vaultOf } from "./helpers.ts";

const choice = (primary: string, fallback: string[] = [], pause = false) => ({ primary, fallback, pauseInsteadOfWeakerFallback: pause });
const routing = (roles: RoutingPolicy["roles"]): RoutingPolicy => ({ roles });
const byId = (rows: ProviderStatus[]) => Object.fromEntries(rows.map((r) => [r.id, r]));

interface Probe {
  url: string;
  headers: Headers;
}

function probeFetch(answer: (url: string, headers: Headers) => number, seen: Probe[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({ url: String(url), headers });
    return new Response("{}", { status: answer(String(url), headers) });
  }) as typeof fetch;
}

function gateway(extra: Partial<ModelGatewayDeps> & Pick<ModelGatewayDeps, "getRouting">) {
  return createModelGateway({ localEmbedder: fakeEmbedder(), fetch: offlineFetch, ...extra });
}

describe("API keys are checked by status() with a free request, once per key", () => {
  test("each provider is asked in its own way and a rejected key shows as auth-failed", async () => {
    const seen: Probe[] = [];
    const clock = manualClock();
    const gw = gateway({
      getRouting: () => routing({ act: choice("anthropic:claude-sonnet-5-5", ["openai:gpt-5.4", "google:gemini-2.5-pro", "openrouter:x-ai/grok-4.7"]) }),
      getSecret: vaultOf({ anthropic: "ant-ok", openai: "oai-bad", google: "goo-ok", openrouter: "or-ok" }),
      fetch: probeFetch((url, h) => (h.get("authorization") === "Bearer oai-bad" ? 401 : 200), seen),
      now: clock.now,
    });
    const rows = byId(await gw.status());
    expect(rows.anthropic).toMatchObject({ state: "ok", available: true });
    expect(rows.openai).toMatchObject({ state: "auth-failed", available: false });
    expect(Date.parse(rows.openai!.benchedUntil!)).toBeGreaterThan(clock.t);
    expect(rows.google).toMatchObject({ state: "ok" });
    expect(rows.openrouter).toMatchObject({ state: "ok" });

    const at = (prefix: string) => seen.find((s) => s.url.startsWith(prefix))!;
    expect(at("https://api.anthropic.com/v1/models").headers.get("x-api-key")).toBe("ant-ok");
    expect(at("https://api.anthropic.com/v1/models").headers.get("anthropic-version")).toBe("2023-06-01");
    expect(at("https://api.openai.com/v1/models").headers.get("authorization")).toBe("Bearer oai-bad");
    expect(at("https://generativelanguage.googleapis.com/v1beta/models").headers.get("x-goog-api-key")).toBe("goo-ok");
    expect(at("https://openrouter.ai/api/v1/key").headers.get("authorization")).toBe("Bearer or-ok");

    const before = seen.length;
    await gw.status();
    expect(seen.length).toBe(before);
    clock.advance(7 * 60 * 60_000);
    await gw.status();
    expect(seen.length).toBeGreaterThan(before);
  });

  test("a key that status() found rejected is not used for calls", async () => {
    const sonnet = scripted("anthropic:claude-sonnet-5-5", [textParts("never")]);
    const gpt = scripted("openai:gpt-5.4", [textParts("ok")]);
    const { gw } = gatewayWith({ "anthropic:claude-sonnet-5-5": sonnet, "openai:gpt-5.4": gpt }, routing({ act: choice("anthropic:claude-sonnet-5-5", ["openai:gpt-5.4"]) }), {
      fetch: probeFetch((url) => (url.includes("anthropic") ? 401 : 200)),
    });
    await gw.status();
    expect((await gw.generate({ messages: [user("x")] })).model).toBe("openai:gpt-5.4");
    expect(sonnet.calls).toBe(0);
  });

  test("offline: the provider shows unreachable, and the next status() asks again", async () => {
    let online = false;
    const gw = gateway({
      getRouting: () => routing({ act: choice("openai:gpt-5.4") }),
      getSecret: vaultOf({ openai: "k" }),
      fetch: (async () => {
        if (!online) throw new TypeError("fetch failed");
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    expect(byId(await gw.status()).openai).toMatchObject({ state: "unreachable", available: false });
    online = true;
    expect(byId(await gw.status()).openai).toMatchObject({ state: "ok", available: true });
  });

  test("status() does not fail as a whole when the vault throws for one provider", async () => {
    const gw = gateway({
      getRouting: () => routing({ act: choice("anthropic:claude-sonnet-5-5", ["openai:gpt-5.4"]) }),
      getSecret: async (id) => {
        if (id === "provider-anthropic") throw new Error("vault entry for provider-anthropic cannot be decrypted (wrong key or tampered)");
        return { apiKey: "k" };
      },
      fetch: probeFetch(() => 200),
    });
    const rows = byId(await gw.status());
    expect(rows.anthropic).toMatchObject({ state: "auth-failed", available: false });
    expect(rows.anthropic!.detail).toMatch(/^vault: /);
    expect(rows.openai).toMatchObject({ state: "ok" });
  });
});

describe("custom OpenAI-compatible endpoints and needsKey", () => {
  const providers = {
    deepseek: { enabled: true, compatible: "openai" as const, baseUrl: "https://api.deepseek.com/v1", label: "DeepSeek (own)", hasKey: false },
    lanbox: { enabled: true, compatible: "openai" as const, baseUrl: "http://192.168.1.20:8080/v1", hasKey: false },
    openbox: { enabled: true, compatible: "openai" as const, baseUrl: "https://llm.example.org/v1", needsKey: false, hasKey: false },
    llamacpp: { enabled: true, baseUrl: "http://127.0.0.1:18434/v1", needsKey: true, hasKey: false },
    broken: { enabled: true, compatible: "openai" as const, hasKey: false },
  };

  test("remote endpoints need a key by default, LAN endpoints do not; needsKey overrides both", async () => {
    const gw = gateway({ getRouting: () => routing({}), getProviders: () => providers, fetch: probeFetch(() => 200) });
    const rows = byId(await gw.status());
    expect(rows.deepseek).toMatchObject({ kind: "api", state: "no-key", label: "DeepSeek (own)" });
    expect(rows.lanbox).toMatchObject({ kind: "local", state: "ok" });
    expect(rows.openbox).toMatchObject({ kind: "api", state: "ok" });
    expect(rows.llamacpp).toMatchObject({ kind: "local", state: "no-key" });
    expect(rows.broken).toMatchObject({ state: "unreachable", available: false });
    expect(rows.broken!.detail).toMatch(/no baseUrl/);
  });

  test("a keyless remote endpoint is skipped without a call", async () => {
    const own = scripted("deepseek:deepseek-v4-flash", [textParts("never")]);
    const local = scripted("lanbox:qwen3", [textParts("lan answer")]);
    const { gw } = gatewayWith({ "deepseek:deepseek-v4-flash": own, "lanbox:qwen3": local }, routing({ cheap: choice("deepseek:deepseek-v4-flash", ["lanbox:qwen3"]) }), { getProviders: () => providers });
    expect((await gw.generate({ role: "cheap", messages: [user("x")] })).text).toBe("lan answer");
    expect(own.calls).toBe(0);
  });

  test("a custom endpoint gets its key from provider-<id>", async () => {
    const own = scripted("deepseek:deepseek-v4-flash", [textParts("own")]);
    const { gw, seenAuth } = gatewayWith({ "deepseek:deepseek-v4-flash": own }, routing({ cheap: choice("deepseek:deepseek-v4-flash") }), {
      getProviders: () => providers,
      getSecret: vaultOf({ deepseek: "ds-key" }),
    });
    await gw.generate({ role: "cheap", messages: [user("x")] });
    expect(seenAuth).toEqual([{ ref: "deepseek:deepseek-v4-flash", apiKey: "ds-key" }]);
  });
});

function fakeDriver(id: string, label: string, answer: () => Promise<{ ok: boolean; detail?: string; loggedIn?: boolean }>, windows?: ProviderStatus["usageWindows"]): ExternalAgentDriver & { checks: number } {
  const d = {
    id,
    label,
    checks: 0,
    async available() {
      d.checks++;
      return answer();
    },
    async run() {
      return { usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, finish: "stop" as const };
    },
    async close() {},
    ...(windows ? { usageWindows: async () => windows } : {}),
  };
  return d;
}

describe("wired CLI/ACP drivers", () => {
  const claude = () => fakeDriver("cli:claude-code", "Claude Code", async () => ({ ok: true, detail: "2.1.340", loggedIn: true }), [{ name: "5-hour", usedFraction: 0.4, resetsAt: "2026-12-09T15:00:00.000Z" }]);
  const codex = () => fakeDriver("cli:codex", "Codex", async () => ({ ok: true, detail: "codex 1.2", loggedIn: false }));
  const gemini = () => fakeDriver("acp:gemini", "Gemini CLI", async () => ({ ok: false, detail: "Gemini CLI (gemini) not found on PATH" }));

  test("status() lists every wired driver with its state and usage windows", async () => {
    const gw = gateway({ getRouting: () => routing({ act: choice("cli:claude-code", ["cli:aider"]) }), drivers: [claude(), codex(), gemini()] });
    const rows = byId(await gw.status());
    expect(rows["cli:claude-code"]).toEqual({ id: "cli:claude-code", kind: "cli", label: "Claude Code", available: true, state: "ok", detail: "2.1.340", usageWindows: [{ name: "5-hour", usedFraction: 0.4, resetsAt: "2026-12-09T15:00:00.000Z" }] });
    expect(rows["cli:codex"]).toMatchObject({ kind: "cli", available: false, state: "logged-out" });
    expect(rows["acp:gemini"]).toMatchObject({ kind: "acp", available: false, state: "not-installed", detail: "Gemini CLI (gemini) not found on PATH" });
    expect(rows["cli:aider"]).toMatchObject({ available: false, state: "not-installed", detail: "no driver for cli:aider" });
  });

  test("a driver that does not answer in time is unreachable, and status() still returns", async () => {
    const hung = fakeDriver("acp:hermes", "Hermes", () => new Promise(() => {}));
    const gw = gateway({ getRouting: () => routing({}), drivers: [hung], timeouts: { driverMs: 30 } });
    expect(byId(await gw.status())["acp:hermes"]).toMatchObject({ state: "unreachable", available: false });
  });

  test("resolve skips a logged-out driver for the next candidate, and checks a driver at most once a minute", async () => {
    const cx = codex();
    const clock = manualClock();
    const { gw } = gatewayWith({}, routing({ act: choice("cli:codex", ["anthropic:claude-sonnet-5-5"]) }), { drivers: [cx], now: clock.now });
    expect(await gw.resolve("act")).toBe("anthropic:claude-sonnet-5-5");
    expect(await gw.resolve("act")).toBe("anthropic:claude-sonnet-5-5");
    expect(cx.checks).toBe(1);
    clock.advance(61_000);
    await gw.resolve("act");
    expect(cx.checks).toBe(2);
  });

  test("an installed, logged-in driver is resolved and stream() hands it to the engine", async () => {
    const { gw } = gatewayWith({}, routing({ act: choice("cli:claude-code") }), { drivers: [claude()] });
    expect(await gw.resolve("act")).toBe("cli:claude-code");
    await expect(gw.generate({ messages: [user("x")] })).rejects.toMatchObject({ code: "requires-driver", model: "cli:claude-code", role: "act" });
  });

  test("stream() passes over a driver that is not installed instead of sending the engine to it", async () => {
    const sonnet = scripted("anthropic:claude-sonnet-5-5", [textParts("api answer")]);
    const { gw } = gatewayWith({ "anthropic:claude-sonnet-5-5": sonnet }, routing({ act: choice("acp:gemini", ["anthropic:claude-sonnet-5-5"]) }), { drivers: [gemini()] });
    expect((await gw.generate({ messages: [user("x")] })).text).toBe("api answer");
  });

  test("a pause-flagged chain pauses when its driver primary is logged out", async () => {
    const { gw } = gatewayWith({}, routing({ plan: choice("cli:codex", ["anthropic:claude-haiku-5-5"], true) }), { drivers: [codex()] });
    await expect(gw.resolve("plan")).rejects.toMatchObject({ code: "paused-for-model", reason: "logged-out" });
  });
});
