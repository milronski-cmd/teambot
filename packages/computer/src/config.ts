import { paths } from "@teambot/store";
import { API_PREFIX, LiveRoutes } from "@teambot/contracts";
import { DEFAULT_CONTAINER } from "./container/runtime.ts";
import type { ComputerConfig, ComputerDeps } from "./types.ts";

export const computerLiveUrl = (agentId: string): string =>
  `${API_PREFIX}${LiveRoutes.computerLive.path.replace(":agentId", encodeURIComponent(agentId))}`;

export const stationLiveUrl = (loginId: string): string =>
  `${API_PREFIX}${LiveRoutes.stationLive.path.replace(":id", encodeURIComponent(loginId))}`;

export function resolveConfig(c: ComputerDeps["config"] = {}): ComputerConfig {
  const { host, container, shell, files, ...rest } = c;
  return {
    home: paths.computers(),
    idleMs: 10 * 60_000,
    headless: true,
    exposeCdp: true,
    language: "nl",
    viewport: { width: 1280, height: 800 },
    stationTimeoutMs: 30 * 60_000,
    stationPollMs: 2000,
    liveSessionCheck: false,
    writeBack: true,
    viewUrl: computerLiveUrl,
    stationViewUrl: stationLiveUrl,
    snapshotMaxChars: 40_000,
    ...rest,
    host: { requiredIdleMs: 2 * 60_000, pollMs: 5000, holdMs: 2 * 60_000, maxWaitMs: 30 * 60_000, approvalWaitMs: 15 * 60_000, ...host },
    container: { ...DEFAULT_CONTAINER, ...container },
    shell: { timeoutMs: 2 * 60_000, maxOutputBytes: 64 * 1024, ...shell },
    files: { maxReadBytes: 1024 * 1024, keepScreenshots: 50, ...files },
  };
}
