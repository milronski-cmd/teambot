import { createApp, type AppDeps } from "../src/app.ts";
import { createDevFakes, type DevFakes } from "../src/dev-fakes.ts";

export const TOKEN = "test-session-token-0123456789abcdef";

export interface TestApp {
  app: ReturnType<typeof createApp>;
  fakes: DevFakes;
  /** Authenticated request as the local dashboard. */
  req(path: string, init?: RequestInit & { json?: unknown }): Promise<Response>;
  /** Request without any credentials. */
  anon(path: string, init?: RequestInit & { json?: unknown }): Promise<Response>;
}

export const ORIGIN = "http://127.0.0.1:8790";

export function makeApp(opts: Partial<AppDeps> & { remote?: string } = {}): TestApp {
  const fakes = createDevFakes({ simulate: false });
  const app = createApp({
    services: fakes.services,
    sessionToken: TOKEN,
    responseValidation: "strict",
    remoteAddress: () => opts.remote ?? "127.0.0.1",
    stream: { heartbeatMs: 50 },
    ...opts,
  });
  const build = (init: RequestInit & { json?: unknown } = {}, auth: boolean) => {
    const headers = new Headers(init.headers);
    if (auth && !headers.has("authorization")) headers.set("authorization", `Bearer ${TOKEN}`);
    const { json, ...rest } = init;
    if (json !== undefined) {
      headers.set("content-type", "application/json");
      return { ...rest, headers, body: JSON.stringify(json) };
    }
    return { ...rest, headers };
  };
  const url = (path: string) => (path.startsWith("http") ? path : `${ORIGIN}${path}`);
  return {
    app,
    fakes,
    req: (path, init) => Promise.resolve(app.request(url(path), build(init, true))),
    anon: (path, init) => Promise.resolve(app.request(url(path), build(init, false))),
  };
}

/** Pairs a phone through the API and returns its device token. */
export async function pairPhone(t: TestApp, name = "Test-iPhone"): Promise<{ token: string; deviceId: string }> {
  const { code } = (await (await t.req("/api/v1/devices/pairing-code", { method: "POST" })).json()) as { code: string };
  const res = (await (await t.anon("/api/v1/devices/pair", { method: "POST", json: { code, name, platform: "ios" } })).json()) as { token: string; device: { id: string } };
  return { token: res.token, deviceId: res.device.id };
}

/** Reads SSE frames from a streaming response until `count` data frames arrived (or timeout). */
export async function readSse(res: Response, count: number, timeoutMs = 2000): Promise<{ frames: { id?: string; data?: string; comment?: string; retry?: string }[]; cancel: () => Promise<void> }> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const frames: { id?: string; data?: string; comment?: string; retry?: string }[] = [];
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  while (frames.filter((f) => f.data !== undefined).length < count && Date.now() < deadline) {
    const r = await Promise.race([reader.read(), new Promise<{ done: true; value: undefined }>((res) => setTimeout(() => res({ done: true, value: undefined }), deadline - Date.now()))]);
    if (r.done) break;
    buf += decoder.decode(r.value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const f: { id?: string; data?: string; comment?: string; retry?: string } = {};
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) f.comment = line.slice(1).trim();
        else if (line.startsWith("id: ")) f.id = line.slice(4);
        else if (line.startsWith("data: ")) f.data = (f.data ? f.data + "\n" : "") + line.slice(6);
        else if (line.startsWith("retry: ")) f.retry = line.slice(7);
      }
      frames.push(f);
    }
  }
  return { frames, cancel: () => reader.cancel() };
}
