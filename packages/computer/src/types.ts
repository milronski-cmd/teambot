import type {
  AgentRegistry,
  ApprovalService,
  AuditLog,
  Clock,
  ComputerService,
  EventBus,
  Locale,
  Login,
  Scheduler,
  Vault,
} from "@teambot/contracts";
import type { BrowserLauncher } from "./browser/launcher.ts";
import type { ProcessControl } from "./browser/orphans.ts";
import type { BrowserProduct } from "./browser/detect.ts";
import type { ContainerConfig } from "./container/runtime.ts";
import type { HostDriverFactory } from "./host/driver.ts";
import type { IdleProbe } from "./host/idle.ts";
import type { CommandRunner } from "./util/process.ts";

export interface ComputerConfig {
  /** Root for agent computers and station profiles. Default: TEAMBOT_HOME/computers. */
  home: string;
  /** Browser executable to use instead of the detected Chrome/Edge/Chromium. */
  browserPath?: string;
  /** Close an agent's browser after this long without tool calls or viewers (profile stays). */
  idleMs: number;
  /** Agent browsers run without a window by default; the login station always has one. */
  headless: boolean;
  /** Report a loopback DevTools URL (cdpUrl) for each agent browser. */
  exposeCdp: boolean;
  /** Same for agents and the login station. Default: the PC's locale and time zone. */
  locale?: string;
  timezoneId?: string;
  /** Language of the texts this package writes for the person (approvals, routine summaries) when deps.locale is not given. */
  language: Locale;
  viewport: { width: number; height: number };
  /** Login station closes (and saves what it has) after this long. */
  stationTimeoutMs: number;
  stationPollMs: number;
  /**
   * Open the login's site in a browser during the session check to catch server-side logouts. Logins with
   * checkUrl + loggedInSelector are always checked live (the person configured a reliable check).
   */
  liveSessionCheck: boolean;
  /** Copy a refreshed session from an agent's browser back to the vault when it is released. */
  writeBack: boolean;
  /** Live view URLs (served by apps/server, see LiveRoutes). */
  viewUrl: (agentId: string) => string;
  stationViewUrl: (loginId: string) => string;
  host: {
    /** The user must have been idle this long before an agent takes mouse and keyboard. */
    requiredIdleMs: number;
    pollMs: number;
    holdMs: number;
    maxWaitMs: number;
    /** How long a host action at "operate-with-approval" waits for the person's answer before giving up. */
    approvalWaitMs: number;
  };
  container: ContainerConfig;
  shell: { timeoutMs: number; maxOutputBytes: number };
  files: { maxReadBytes: number; keepScreenshots: number };
  snapshotMaxChars: number;
}

/**
 * Dependencies of createComputerService. Only events and vault are required.
 * Test seams (launcher, hostDriver, idleProbe, processes, run, findBrowser) default to the real implementations.
 */
export interface ComputerDeps {
  events: EventBus;
  vault: Vault;
  /** Agent lookup: access lists outside a tool call, and which agents exist (unknown ones get no computer). */
  agents?: Pick<AgentRegistry, "get">;
  /** Needed for host control at pc access "operate-with-approval"; without it such actions are refused. */
  approvals?: Pick<ApprovalService, "request" | "waitFor" | "get">;
  /** Host actions and session saves are written to the audit log when given. */
  audit?: Pick<AuditLog, "append">;
  /** Registers the system job JOB_KIND.loginsCheck ("computer.check-logins") when given. */
  scheduler?: Pick<Scheduler, "registerHandler">;
  config?: Partial<Omit<ComputerConfig, "host" | "container" | "shell" | "files">> & {
    host?: Partial<ComputerConfig["host"]>;
    container?: Partial<ContainerConfig>;
    shell?: Partial<ComputerConfig["shell"]>;
    files?: Partial<ComputerConfig["files"]>;
  };
  /** Directory with the tool description prompts. Default: <repo>/prompts/computer. */
  promptsDir?: string;
  launcher?: BrowserLauncher;
  findBrowser?: () => { product: BrowserProduct; executablePath: string } | undefined;
  /** cua-driver for host control. Default: discovered cua-driver, or none (host tools refuse). */
  hostDriver?: HostDriverFactory | null;
  /**
   * Local user-idle measurement next to the desktop's presence reports. Default on Windows: GetLastInputInfo in
   * one long-running PowerShell; null = none (presence only).
   */
  idleProbe?: IdleProbe | null;
  /** Process table access for ending browsers a crashed engine left behind. */
  processes?: ProcessControl;
  run?: CommandRunner;
  /**
   * Settings.locale, read when the text is written: the language of the approval cards and routine summaries this
   * package writes for the person (CONTRACT-DECISIONS section 16). Without it config.language is used.
   */
  locale?: () => Locale;
  now?: Clock;
  log?: (msg: string) => void;
}

export interface LoginCheckResult {
  loginId: string;
  status: Login["status"];
  changed: boolean;
}

/** The contract service plus what only the composition root calls. */
export interface ComputerServiceExt extends ComputerService {
  /**
   * Session check for every browser-session login; emits login.status for each change. The system job
   * JOB_KIND.loginsCheck runs it daily. `live` overrides the live check for this run.
   */
  checkLogins(opts?: { live?: boolean; signal?: AbortSignal }): Promise<LoginCheckResult[]>;
  /** The agent's working folder (files, screenshots, host shell). */
  workspace(agentId: string): string;
  close(): Promise<void>;
}
