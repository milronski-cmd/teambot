import { paths } from "@teambot/store";
import { API_PREFIX } from "@teambot/contracts";
import { DEFAULT_CONTAINER } from "./container/runtime.ts";
import type { ComputerConfig, ComputerDeps } from "./types.ts";

export function resolveConfig(c: ComputerDeps["config"] = {}): ComputerConfig {
  const { host, container, shell, files, ...rest } = c;
  return {
    home: paths.computers(),
    idleMs: 10 * 60_000,
    headless: true,
    exposeCdp: true,
    viewport: { width: 1280, height: 800 },
    stationTimeoutMs: 30 * 60_000,
    stationPollMs: 3000,
    liveSessionCheck: false,
    writeBack: true,
    viewUrl: (agentId) => `${API_PREFIX}/computers/${encodeURIComponent(agentId)}/live`,
    stationViewUrl: (loginId) => `${API_PREFIX}/logins/${encodeURIComponent(loginId)}/station/live`,
    snapshotMaxChars: 40_000,
    ...rest,
    host: { requiredIdleMs: 2 * 60_000, pollMs: 5000, holdMs: 2 * 60_000, maxWaitMs: 30 * 60_000, ...host },
    container: { ...DEFAULT_CONTAINER, ...container },
    shell: { timeoutMs: 2 * 60_000, maxOutputBytes: 64 * 1024, ...shell },
    files: { maxReadBytes: 1024 * 1024, ...files },
  };
}
