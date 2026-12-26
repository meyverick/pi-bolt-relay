/**
 * Package-root discovery shared by sidecar binary lookup and packaged
 * lead-skill fallback resolution.
 *
 * Walks upward from the running module's directory until it finds the
 * `@meyverick/pi-bolt-relay` manifest. Works across source checkouts,
 * installed npm tarballs, and `pi-bolt compile` builds (where Pi-Bolt
 * rewrites `import.meta.url` to the installed file path on disk).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_NAME = "@meyverick/pi-bolt-relay";

export function findPackageRoot(moduleUrl: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(moduleUrl));
  while (true) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown };
      if (parsed.name === PACKAGE_NAME) return dir;
    } catch {
      // keep walking
    }
    const parent = dirname(dir);
    if (parent === dir) return dirname(fileURLToPath(moduleUrl));
    dir = parent;
  }
}

/**
 * Locate the installed package's bundled `resources/personas/lead/skills`
 * directory on disk. Returns `undefined` when unavailable (for example in
 * a stripped bundle) so callers fail open without throwing.
 */
export function resolvePackagedLeadSkillsDir(moduleUrl: string = import.meta.url): string | undefined {
  const candidate = join(findPackageRoot(moduleUrl), "resources", "personas", "lead", "skills");
  try {
    if (existsSync(candidate) && statSync(candidate).isDirectory()) {
      return candidate;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
