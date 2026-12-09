import { describe, expect, it, vi } from "vitest";
import { DEVICE_TOKEN_KEY, forgetDeviceToken, pairBrowser, resolveCredential, streamUrl } from "../src/api/session.ts";

function memoryStorage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), map: m };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("resolveCredential", () => {
  it("uses the local session from GET /session on the PC", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => json({ token: "sess" }));
    const cred = await resolveCredential({ baseUrl: "http://127.0.0.1:4848/", fetch: fetch as unknown as typeof globalThis.fetch, storage: memoryStorage({ [DEVICE_TOKEN_KEY]: "dev" }) });
    expect(cred).toEqual({ token: "sess", kind: "session" });
    expect(fetch.mock.calls[0]![0]).toBe("http://127.0.0.1:4848/api/v1/session");
    expect(fetch.mock.calls[0]![1]?.credentials).toBe("same-origin");
  });

  it("falls back to the paired device token when the server refuses the session (not loopback)", async () => {
    const fetch = vi.fn(async () => json({ error: "forbidden", message: "loopback only" }, 403));
    expect(await resolveCredential({ fetch: fetch as unknown as typeof globalThis.fetch, storage: memoryStorage({ [DEVICE_TOKEN_KEY]: "dev" }) })).toEqual({ token: "dev", kind: "device" });
  });

  it("returns nothing when the server is unreachable and the browser was never paired", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await resolveCredential({ fetch: fetch as unknown as typeof globalThis.fetch, storage: memoryStorage() })).toBeUndefined();
  });
});

describe("pairBrowser", () => {
  it("normalises the code, pairs as a web device and keeps the token", async () => {
    const storage = memoryStorage();
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      json({ device: { id: "dev_1", name: "Laptop", platform: "web", pairedAt: "2026-12-09T08:00:00.000Z", revoked: false, hasPush: false }, token: "tok_1" }),
    );
    const res = await pairBrowser({ baseUrl: "http://pc:4848", code: "abcd efgh", name: "Laptop", fetch: fetch as unknown as typeof globalThis.fetch, storage });
    expect(res.device.id).toBe("dev_1");
    expect(fetch.mock.calls[0]![0]).toBe("http://pc:4848/api/v1/devices/pair");
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toEqual({ code: "ABCDEFGH", name: "Laptop", platform: "web" });
    expect(storage.map.get(DEVICE_TOKEN_KEY)).toBe("tok_1");
    forgetDeviceToken({ storage });
    expect(storage.map.has(DEVICE_TOKEN_KEY)).toBe(false);
  });

  it("does not store anything when the code is refused", async () => {
    const storage = memoryStorage();
    const fetch = vi.fn(async () => json({ error: "invalid-code", message: "unknown or expired pairing code" }, 401));
    await expect(pairBrowser({ code: "ZZZZZZZZ", name: "x", fetch: fetch as unknown as typeof globalThis.fetch, storage })).rejects.toMatchObject({ status: 401, message: "unknown or expired pairing code" });
    expect(storage.map.size).toBe(0);
  });
});

describe("streamUrl", () => {
  it("adds the API prefix and the token as access_token", () => {
    expect(streamUrl("http://pc:4848/", "/computers/agt_a/live", "t k")).toBe("http://pc:4848/api/v1/computers/agt_a/live?access_token=t+k");
    expect(streamUrl("", "/events", undefined, { since: "4" })).toBe("/api/v1/events?since=4");
  });
});
