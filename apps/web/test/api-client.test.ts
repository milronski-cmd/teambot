import { describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient, httpTransport, resolvePath, type ApiRequest } from "../src/api/client.ts";

const health = { ok: true, version: "5.0.0", uptimeSec: 1 };

describe("createApiClient", () => {
  it("resolves path params, drops empty query values and passes the validated body", async () => {
    const seen: ApiRequest[] = [];
    const api = createApiClient({
      transport: async (req) => {
        seen.push(req);
        return req.key === "listTasks" ? [] : { ok: true };
      },
    });
    await api.call("listTasks", { query: { agentId: "agt_a", status: "" } });
    await api.call("stopRun", { params: { id: "run 1/2" } });
    expect(seen[0]).toMatchObject({ method: "GET", path: "/tasks", query: { agentId: "agt_a" } });
    expect(seen[1]).toMatchObject({ method: "POST", path: "/runs/run%201%2F2/stop" });
  });

  it("applies body defaults from the contract before sending", async () => {
    const seen: ApiRequest[] = [];
    const api = createApiClient({
      transport: async (req) => {
        seen.push(req);
        return {};
      },
      validateResponses: false,
    });
    await api.call("decide", { params: { id: "apr_1" }, body: { approve: true } });
    expect(seen[0]).toMatchObject({ method: "POST", path: "/approvals/apr_1", body: { approve: true, scope: "once" } });
  });

  it("rejects a missing path parameter without calling the transport", async () => {
    const transport = vi.fn();
    const api = createApiClient({ transport });
    await expect(api.call("getAgent")).rejects.toMatchObject({ kind: "input" });
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects an invalid body without calling the transport", async () => {
    const transport = vi.fn();
    const api = createApiClient({ transport });
    // @ts-expect-error deliberately wrong body
    await expect(api.call("draftAgent", { body: { description: 5 } })).rejects.toMatchObject({ kind: "input" });
    expect(transport).not.toHaveBeenCalled();
  });

  it("fails loudly when the response drifts from the contract", async () => {
    const api = createApiClient({ transport: async () => ({ ok: "yes" }) });
    const err = await api.call("health").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ kind: "contract", key: "health" });
  });

  it("resolvePath encodes values", () => {
    expect(resolvePath("skillAction", "/skills/:id/:action", { id: "a b", action: "pin" })).toBe("/skills/a%20b/pin");
    expect(resolvePath("getAgent", "/agents/:id", { id: "../x" })).toBe("/agents/..%2Fx");
  });

  it("refuses dot segments that would make the URL leave its route", () => {
    expect(() => resolvePath("taskAction", "/tasks/:id/:action", { id: "..", action: "cancel" })).toThrow(ApiError);
    expect(() => resolvePath("getAgent", "/agents/:id", { id: "." })).toThrow(ApiError);
  });
});

describe("httpTransport", () => {
  it("prefixes /api/v1, sends the bearer token and JSON body", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(health), { status: 200 }));
    const t = httpTransport({ baseUrl: "http://127.0.0.1:4848/", token: () => "tok", fetch: fetch as unknown as typeof globalThis.fetch });
    await t({ key: "chat", method: "POST", path: "/chat", body: { text: "hoi" }, query: { a: "1" } });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:4848/api/v1/chat?a=1");
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(init?.body).toBe(JSON.stringify({ text: "hoi" }));
  });

  it("omits the authorization header without a token", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
    await httpTransport({ fetch: fetch as unknown as typeof globalThis.fetch })({ key: "health", method: "GET", path: "/health" });
    expect((fetch.mock.calls[0]![1]?.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it("turns an error response into an ApiError with the server message", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: "agent not found" }), { status: 404, statusText: "Not Found" }));
    const err = await httpTransport({ fetch: fetch as unknown as typeof globalThis.fetch })({ key: "getAgent", method: "GET", path: "/agents/x" }).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "http", status: 404, message: "agent not found" });
  });

  it("reads the v2 error body { error: code, message } into message and code", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: "run-not-running", message: "this run is no longer running" }), { status: 409 }));
    const err = await httpTransport({ fetch: fetch as unknown as typeof globalThis.fetch })({ key: "steer", method: "POST", path: "/runs/r/steer", body: { text: "x" } }).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "http", status: 409, code: "run-not-running", message: "this run is no longer running" });
  });

  it("sends cookies for the same origin (the local session cookie)", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
    await httpTransport({ fetch: fetch as unknown as typeof globalThis.fetch })({ key: "health", method: "GET", path: "/health" });
    expect(fetch.mock.calls[0]![1]?.credentials).toBe("same-origin");
  });

  it("reports network failures as kind network", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const err = await httpTransport({ fetch: fetch as unknown as typeof globalThis.fetch })({ key: "health", method: "GET", path: "/health" }).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "network" });
  });
});
