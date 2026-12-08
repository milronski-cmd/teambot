import { homedir } from "node:os";
import { join } from "node:path";

/** Data home. Override with TEAMBOT_HOME (tests and fixtures must always use a temp dir). */
export function teambotHome(): string {
  return process.env.TEAMBOT_HOME ?? join(homedir(), ".teambot");
}

export const paths = {
  db: () => join(teambotHome(), "teambot.db"),
  agents: () => join(teambotHome(), "agents"),
  skills: () => join(teambotHome(), "skills"),
  memory: () => join(teambotHome(), "memory"),
  vault: () => join(teambotHome(), "vault"),
  computers: () => join(teambotHome(), "computers"),
  logs: () => join(teambotHome(), "logs"),
};
