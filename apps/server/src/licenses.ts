import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Licenses } from "@teambot/contracts";

const read = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, "utf8").replace(/\r\n/g, "\n").trim() : undefined);

/**
 * GET /licenses. The installed app's resources/licenses holds TeamBot-LICENSE.txt, TeamBot-NOTICE.txt and
 * THIRD_PARTY_LICENSES.txt (apps/desktop electron-builder.yml); a run from the repo has LICENSE and NOTICE at the
 * root (its resources dir) and no third-party list, which only the desktop pack writes.
 */
export function readLicenses(resourcesDir: string | undefined): Licenses {
  if (!resourcesDir) return { teambot: "", thirdParty: null };
  const dir = join(resourcesDir, "licenses");
  const license = read(join(dir, "TeamBot-LICENSE.txt")) ?? read(join(resourcesDir, "LICENSE"));
  const notice = read(join(dir, "TeamBot-NOTICE.txt")) ?? read(join(resourcesDir, "NOTICE"));
  return {
    teambot: [license, notice].filter((x): x is string => !!x).join("\n\n"),
    thirdParty: read(join(dir, "THIRD_PARTY_LICENSES.txt")) ?? null,
  };
}
