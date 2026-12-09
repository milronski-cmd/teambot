import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeApp, type TestApp } from "./helpers.ts";

let dist: string;
let t: TestApp;
beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), "tb-web-"));
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>TeamBot</title>");
  writeFileSync(join(dist, "assets", "app.js"), "console.log(1)");
});
afterEach(() => {
  t?.fakes.close();
  rmSync(dist, { recursive: true, force: true });
});

describe("dashboard static files", () => {
  it("serves assets, falls back to index.html for client routes, and keeps API 404s as JSON", async () => {
    t = makeApp({ webDistDir: dist });
    const js = await t.anon("/assets/app.js");
    expect(js.status).toBe(200);
    expect(await js.text()).toBe("console.log(1)");
    const route = await t.anon("/team/agt_demo_seo");
    expect(route.status).toBe(200);
    expect(await route.text()).toContain("<title>TeamBot</title>");
    const api = await t.req("/api/v1/does-not-exist");
    expect(api.status).toBe(404);
    expect(await api.json()).toEqual({ error: "not-found", message: "no such route" });
    expect((await t.req("/api/v1/health")).status).toBe(200);
  });

  it("refuses to serve the dashboard under a foreign host name (DNS rebinding)", async () => {
    t = makeApp({ webDistDir: dist });
    expect((await t.anon("http://evil.example/")).status).toBe(403);
    expect((await t.anon("/", { headers: { host: "evil.example" } })).status).toBe(403);
  });

  it("does not mount anything when the build is missing", async () => {
    t = makeApp({ webDistDir: join(dist, "missing") });
    expect((await t.anon("/")).status).toBe(404);
  });
});
