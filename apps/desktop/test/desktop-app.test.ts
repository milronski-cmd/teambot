import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createDesktopApp, createEventStream, type EventStream, createDesktopPrefs, createEngineClient, createEngineSupervisor, createStopHotkey, resolveDesktopConfig, silentLog,
  SHELL_EVENT_TYPES, type DesktopNotice, type EngineChild, type EventStreamDeps, type PcControlState, type TrayActions,
} from "../src/index.ts";
import { startEngine, type FakeEngine } from "./fixtures/fake-engine.ts";
import { nl, toolCall } from "./helpers.ts";

/** The whole shell minus Electron: real client, supervisor, stream and models against the fake engine. */
async function setup() {
  const engine: FakeEngine = await startEngine();
  const home = mkdtempSync(join(tmpdir(), "tb-desktop-app-"));
  const config = resolveDesktopConfig({ env: { TEAMBOT_HOME: home, TEAMBOT_PORT: String(engine.port) }, argv: ["x", "--hidden"] });
  const client = createEngineClient({ baseUrl: config.baseUrl, home });
  const exitSpy = vi.fn();
  const supervisor = createEngineSupervisor({ client, fork: () => { throw new Error("must attach, not fork"); }, healthPollMs: 5 });
  const notices: DesktopNotice[] = [];
  const indicatorStates: PcControlState[] = [];
  const hotkeyCallbacks = new Map<string, () => void>();
  let trayActions: TrayActions | undefined;
  let streamDeps: EventStreamDeps | undefined;
  let stream: EventStream | undefined;
  const app = createDesktopApp({
    config,
    t: nl,
    log: silentLog,
    client,
    supervisor,
    prefs: createDesktopPrefs({ file: join(home, "desktop.json") }),
    autostart: { apply: async () => ({ loginItem: false, engine: "own" }), enabled: () => undefined, set: () => {} },
    notify: (n) => notices.push(n),
    openLogs: () => {},
    exit: exitSpy,
    createTray: (a) => {
      trayActions = a;
      return { update: vi.fn(), destroy: vi.fn() };
    },
    createWindow: () => ({ show: vi.fn(), open: vi.fn(), hide: vi.fn(), isFocused: () => false, setEngine: vi.fn(), destroy: vi.fn() }),
    createIndicator: () => ({ update: (s) => indicatorStates.push(s), destroy: vi.fn() }),
    createHotkey: (onPress) =>
      createStopHotkey({
        onPress,
        globalShortcut: { register: (a, cb) => (hotkeyCallbacks.set(a, cb), true), unregister: (a) => void hotkeyCallbacks.delete(a) },
        win32: (_b, onHotkey) => ({ start: async () => (hotkeyCallbacks.set("win32", onHotkey), { ok: true, registered: 2 }), stop: () => {} }),
      }),
    createEventStream: (d) => {
      streamDeps = d;
      stream = createEventStream({ ...d, backoffMs: [10] });
      return stream;
    },
  });
  return { engine, app, notices, indicatorStates, hotkeyCallbacks, exitSpy, tray: () => trayActions!, streamDeps: () => streamDeps, stream: () => stream };
}

describe("createDesktopApp", () => {
  it("subscribes only to the event types the shell needs (no token deltas)", () => {
    expect(SHELL_EVENT_TYPES.has("run.text")).toBe(false);
    expect(SHELL_EVENT_TYPES.has("run.reasoning")).toBe(false);
    for (const t of ["notification", "run.tool.call", "approval.requested", "host.control"]) expect(SHELL_EVENT_TYPES.has(t)).toBe(true);
  });
});

describe("createDesktopApp against the fake engine", () => {
  it("attaches, shows the indicator on PC control, stops everything from the hotkey, toasts needs-you, quits cleanly", async () => {
    const env = await setup();
    try {
      await env.app.start();
      expect(env.app.status.view().engine).toMatchObject({ kind: "running", mode: "external" });
      await vi.waitFor(() => expect(env.stream()?.connected()).toBe(true));

      await vi.waitFor(() => expect(env.hotkeyCallbacks.has("win32")).toBe(true));

      const call = toolCall("agt_fake1", "computer_click");
      env.engine.publish(call.type, call.data, { agentId: "agt_fake1", runId: "run_1" });
      await vi.waitFor(() => expect(env.indicatorStates.at(-1)).toMatchObject({ active: true, agentId: "agt_fake1", mode: "operate" }));
      await vi.waitFor(() => expect(env.app.status.agentName("agt_fake1")).toBe("Pc-hulp"));

      env.engine.publish("notification", { title: "Goedkeuring nodig", body: "Installeren?", priority: "high", reason: "needs-you", link: "/approvals" });
      env.engine.publish("notification", { title: "Samenvatting", body: "niets te doen", priority: "low", reason: "summary" });
      await vi.waitFor(() => expect(env.notices.some((n) => n.title === "Goedkeuring nodig")).toBe(true));
      expect(env.notices.some((n) => n.title === "Samenvatting")).toBe(false);

      env.hotkeyCallbacks.get("win32")!();
      await vi.waitFor(() => expect(env.engine.stopAllCalls).toBe(1));
      await vi.waitFor(() => expect(env.indicatorStates.at(-1)).toEqual({ active: false }));
      expect(env.notices.some((n) => n.title === "Alle agents gestopt")).toBe(true);

      env.engine.settings = { ...env.engine.settings, pcAccessHotkey: "Ctrl+Alt+F11" };
      env.streamDeps()!.onConnected?.({ resumed: true });
      await vi.waitFor(() => expect(env.hotkeyCallbacks.has("Control+Alt+F11")).toBe(true));

      await env.app.quit();
      await vi.waitFor(() => expect(env.stream()!.connected()).toBe(false));
      expect(env.exitSpy).toHaveBeenCalledOnce();
      expect(env.app.isQuitting()).toBe(true);
    } finally {
      await env.engine.close();
    }
  });
});
