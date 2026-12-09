import type { McpHub, McpServerConfig, McpServerStatus } from "@teambot/contracts";

export const IMPORT_SOURCES = ["claude-code", "claude-desktop", "cursor"] as const;
export type McpImportSource = (typeof IMPORT_SOURCES)[number];

export type McpServerState = McpServerStatus["state"];

/** What McpHub.issueRunAccess receives: the run a TeamBot MCP token acts for. */
export type RunScope = Parameters<McpHub["issueRunAccess"]>[0];

export interface ImportCandidate {
  source: McpImportSource;
  /** Name in the other tool's config. */
  name: string;
  /** File it was read from. */
  path: string;
  settings?: McpServerConfig;
  status: "new" | "exists" | "invalid";
  reason?: string;
}

export interface ImportReport {
  imported: string[];
  skipped: ImportCandidate[];
}

export interface ImportOptions {
  sources?: McpImportSource[];
  /** Overrides for tests: the home folder and %APPDATA%. */
  home?: string;
  appData?: string;
  platform?: NodeJS.Platform;
}
