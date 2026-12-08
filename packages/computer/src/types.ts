import type {
  AgentRegistry,
  ApprovalService,
  AuditLog,
  ComputerService,
  ComputerSession,
  EventBus,
  Scheduler,
  Vault,
} from "@teambot/contracts";
import type { BrowserLauncher } from "./browser/launcher.ts";
import type { Frame } from "./browser/slot.ts";
import type { ContainerConfig } from "./container/runtime.ts";
import type { HostDriverFactory } from "./host/driver.ts";
import type { HostControlState } from "./host/control.ts";
import type { CommandRunner } from "./util/process.ts";

export interface ComputerConfig {
  /** Root for agent computers and station profiles. Default: TEAMBOT_HOME/computers. */
  home: string;
  /** Close an agent's browser after this long without tool calls or viewers (profile stays). */
  idleMs: number;
  /** Agent browsers run without a window by default; the login station always has one. */
  headless: boolean;
  /** Report a loopback DevTools URL (cdpUrl) for each agent browser. */
  exposeCdp: boolean;
  /** Same for agents and the login station. Default: the PC's locale and time zone. */
  locale?: string;
  timezoneId?: string;
  viewport: { width: number; height: number };
  /** Login station closes (and saves what it has) after this long. */
  stationTimeoutMs: number;
  stationPollMs: number;
  /** Open the login's site in a browser during the session check to catch server-side logouts. */
  liveSessionCheck: boolean;
  /** Copy a refreshed session from an agent's browser back to the vault when it is released. */
  writeBack: boolean;
  /** Live view URLs (served by apps/server). */
  viewUrl: (agentId: string) => string;
  stationViewUrl: (loginId: string) => string;
  host: {
    /** The user must have been idle this long before an agent takes mouse and keyboard. */
    requiredIdleMs: number;
    pollMs: number;
    holdMs: number;
    maxWaitMs: number;
  };
  container: ContainerConfig;
  shell: { timeoutMs: number; maxOutputBytes: number };
  files: { maxReadBytes: number };
  snapshotMaxChars: number;
}

/**
 * Dependencies of createComputerService. Only events and vault are required.
 * Test seams (launcher, hostDriver, run, userIdleMs, findBrowser) default to the real implementations.
 */
export interface ComputerDeps {
  events: EventBus;
  vault: Vault;
  /** Agent lookup for applyLogins/acquire outside a tool call (access lists). */
  agents?: Pick<AgentRegistry, "get">;
  /** Needed for host control at pc access "operate-with-approval"; without it such actions are refused. */
  approvals?: ApprovalService;
  /** Host actions and session saves are written to the audit log when given. */
  audit?: AuditLog;
  /** Registers the "computer.check-logins" job handler when given. */
  scheduler?: Scheduler;
  config?: Partial<Omit<ComputerConfig, "host" | "container" | "shell" | "files">> & {
    host?: Partial<ComputerConfig["host"]>;
    container?: Partial<ContainerConfig>;
    shell?: Partial<ComputerConfig["shell"]>;
    files?: Partial<ComputerConfig["files"]>;
  };
  /** Directory with the tool description prompts. Default: <repo>/prompts/computer. */
  promptsDir?: string;
  launcher?: BrowserLauncher;
  findBrowser?: () => { product: "chrome" | "msedge" | "chromium"; executablePath: string } | undefined;
  /** cua-driver for host control. Default: discovered cua-driver, or none (host tools refuse). */
  hostDriver?: HostDriverFactory | null;
  userIdleMs?: () => Promise<number | undefined>;
  run?: CommandRunner;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface LoginCheckResult {
  loginId: string;
  status: string;
  changed: boolean;
}

/**
 * The service plus what the dashboard and server need beyond the contract.
 * CONTRACT-PROPOSAL: add screencast, finishLoginStation, cancelLoginStation, checkLogins,
 * hostState, allowHost and stopHost to ComputerService in contracts/src/services.ts.
 */
export interface ComputerServiceExt extends ComputerService {
  /** Live view of an agent's browser (JPEG frames). Watching keeps it awake but never starts it. */
  screencast(agentId: string): AsyncIterable<Frame>;
  /** Live view of an open login station. */
  stationScreencast(loginId: string): AsyncIterable<Frame>;
  /** The user is done logging in: save the session now and close the station. */
  finishLoginStation(loginId: string): Promise<{ saved: boolean; status: string }>;
  cancelLoginStation(loginId: string): Promise<void>;
  /** Session check for every browser-session login; emits login.status for each change. */
  checkLogins(opts?: { live?: boolean }): Promise<LoginCheckResult[]>;
  hostState(): HostControlState;
  /** "Go ahead": the user lets an agent take mouse and keyboard now, or lifts an emergency stop. */
  allowHost(ms?: number): void;
  /** Emergency stop for host control (wire to the stop hotkey). */
  stopHost(): void;
  workspace(agentId: string): string;
  close(): Promise<void>;
}

export type { ComputerSession, Frame };
