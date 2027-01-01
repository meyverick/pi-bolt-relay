/**
 * Specialist discovery over `./.agents/<slug>/AGENTS.md`.
 *
 * Reserved slugs (`main`, `lead`, `skills`) are never spawnable
 * specialists: `main`/`lead` alias the foreground coordinator and
 * `skills` is the shared-skills directory. Public roster projections carry
 * metadata and skill summaries only — never persona bodies.
 */
import {
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type AgentMetadata,
  parseAndValidateAgentFrontmatter,
  parseSkillFrontmatterSummary,
} from "./frontmatter.js";
import { MANAGED_MARKER_FILE, resolveProjectRoot } from "./reconcile.js";

const AGENT_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const RESERVED_MAIN_HANDLE = "main";
export const RESERVED_LEAD_HANDLE = "lead";
export const RESERVED_SKILLS_SLUG = "skills";
export const RESERVED_SLUGS: readonly string[] = [
  RESERVED_MAIN_HANDLE,
  RESERVED_LEAD_HANDLE,
  RESERVED_SKILLS_SLUG,
];
export const FOREGROUND_HANDLE = RESERVED_LEAD_HANDLE;
export const COORDINATOR_ALIASES: readonly string[] = [RESERVED_MAIN_HANDLE, RESERVED_LEAD_HANDLE];

export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.includes(slug);
}

export function isCoordinatorAlias(handle: string): boolean {
  return COORDINATOR_ALIASES.includes(handle);
}

/** Resolve any coordinator alias to the foreground handle; strip a leading `@`. */
export function resolveHandle(foregroundHandle: string, raw: string): string {
  const target = raw.trim().replace(/^@+/, "");
  if (isCoordinatorAlias(target)) return foregroundHandle;
  return target;
}

export type AgentSkillSummary = {
  readonly name: string;
  readonly description: string;
};

export type AgentPersona = {
  readonly slug: string;
  readonly name: string;
  readonly role: string;
  readonly metadata: AgentMetadata;
  readonly agentsFile: string;
  readonly skillsDir?: string;
  readonly body: string;
};

export type AgentResolveResult =
  | {
      readonly ok: true;
      readonly persona: AgentPersona;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_slug" | "reserved" | "not_found" | "invalid_frontmatter";
      readonly slug: string;
      readonly errors: readonly string[];
    };

export type RelayRosterEntry = {
  readonly slug: string;
  readonly name: string;
  readonly role: string;
  readonly metadata: AgentMetadata;
  readonly skills: readonly AgentSkillSummary[];
};

export type RelayDiagnostic = {
  readonly slug: string;
  readonly errors: readonly string[];
};

export type RelayRosterScan = {
  readonly agents: readonly RelayRosterEntry[];
  readonly diagnostics: readonly RelayDiagnostic[];
};

export function isValidAgentSlug(slug: string): boolean {
  return AGENT_SLUG_PATTERN.test(slug) && !isReservedSlug(slug);
}

function reservedSlugError(slug: string): string {
  if (slug === RESERVED_MAIN_HANDLE || slug === RESERVED_LEAD_HANDLE) {
    return `'${slug}' is reserved for the foreground coordinator (@lead, also reachable as '@main') and cannot be spawned as a specialist`;
  }
  return `'${slug}' is reserved for the shared skills directory and cannot be spawned as a specialist`;
}

function isContainedInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/**
 * Read-only skill summary scan for `<skillsDir>/* /SKILL.md` and `<skillsDir>/*.md`.
 */
export function discoverAgentSkillSummaries(skillsDir?: string): AgentSkillSummary[] {
  if (!skillsDir) return [];

  let entries: Dirent[];
  let realSkillsDir: string;
  try {
    if (!statSync(skillsDir).isDirectory()) return [];
    realSkillsDir = realpathSync(skillsDir);
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const summaries: AgentSkillSummary[] = [];
  const seenNames = new Set<string>();
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;

    const fullPath = join(skillsDir, entry.name);
    let skillFile: string | undefined;
    let fallbackName: string | undefined;

    try {
      const stats = statSync(fullPath);
      if (stats.isDirectory()) {
        const candidate = join(fullPath, "SKILL.md");
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          skillFile = candidate;
          fallbackName = entry.name;
        }
      } else if (stats.isFile() && entry.name.endsWith(".md")) {
        skillFile = fullPath;
        fallbackName = entry.name.slice(0, -3);
      }
    } catch {
      continue;
    }

    if (!skillFile || !fallbackName) continue;

    try {
      const realSkillFile = realpathSync(skillFile);
      if (!isContainedInside(realSkillsDir, realSkillFile)) continue;
      const content = readFileSync(realSkillFile, "utf8");
      const parsed = parseSkillFrontmatterSummary(content);
      if (!parsed.description) continue;
      const name = parsed.name ?? fallbackName;
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      summaries.push({ name, description: parsed.description });
    } catch {
      // Skip unreadable skill files.
    }
  }

  return summaries.sort((a, b) => a.name.localeCompare(b.name));
}

export type ProjectLeadSkills = {
  /** Safe `<project-root>/.agents/lead/skills` directory, when present. */
  readonly skillsDir?: string;
  /**
   * User-entry paths (skill folders and flat `*.md` files) to hand to
   * Pi beside the packaged lead skills, sorted by entry name. Pi's
   * loader applies naming, recursion, ignore and collision rules;
   * only our safety rules are applied here: marker-carrying folders
   * (at any depth) and symlinks escaping `.agents/` are excluded.
   */
  readonly paths: readonly string[];
};

type SafeLeadSkillsDir = {
  readonly skillsDir: string;
  readonly realAgentsRoot: string;
};

/**
 * Resolve `<project-root>/.agents/lead/skills` when it exists, is a
 * directory, and resolves safely inside `<project-root>/.agents/`.
 * A symlinked `.agents` itself is refused outright.
 */
function resolveSafeLeadSkillsDir(
  cwd: string,
  homeDir?: string,
  warn?: (message: string) => void,
): SafeLeadSkillsDir | undefined {
  const projectRoot = resolveProjectRoot(cwd, homeDir);
  const agentsRoot = join(projectRoot, ".agents");
  const leadDir = join(agentsRoot, RESERVED_LEAD_HANDLE);
  const candidateSkills = join(leadDir, "skills");
  try {
    const agentsStat = lstatSync(agentsRoot);
    if (agentsStat.isSymbolicLink()) {
      warn?.(`${agentsRoot} is a symbolic link; refusing to load user lead skills from it.`);
      return undefined;
    }
    if (!agentsStat.isDirectory()) return undefined;
    const realAgentsRoot = realpathSync(agentsRoot);
    for (const dir of [leadDir, candidateSkills]) {
      if (!existsSync(dir) || !statSync(dir).isDirectory()) return undefined;
      if (!isContainedInside(realAgentsRoot, realpathSync(dir))) return undefined;
    }
    return { skillsDir: resolve(candidateSkills), realAgentsRoot };
  } catch {
    return undefined;
  }
}

/**
 * Collect the user's own lead-skill paths under
 * `<project-root>/.agents/lead/skills/` (trusted coordinators only;
 * callers gate on trust) to hand to Pi's loader beside the packaged
 * skills. When the folder holds no marker-carrying folder at any
 * depth and no escaping link, the whole folder is handed over so
 * Pi's own naming, nesting and ignore rules apply exactly;
 * otherwise the safe paths are handed over one by one. Folders
 * carrying the package's ownership marker never load from the
 * project at any depth, and symlinks escaping `.agents/` are refused.
 */
export function resolveProjectLeadSkills(
  cwd: string,
  options: {
    readonly homeDir?: string;
    readonly warn?: (message: string) => void;
  } = {},
): ProjectLeadSkills {
  const safe = resolveSafeLeadSkillsDir(cwd, options.homeDir, options.warn);
  if (!safe) return { paths: [] };
  const { skillsDir, realAgentsRoot } = safe;

  const isContainedInAgents = (path: string): boolean => {
    try {
      return isContainedInside(realAgentsRoot, realpathSync(path));
    } catch {
      return false;
    }
  };
  const hasMarkerDir = (dir: string): boolean => {
    try {
      lstatSync(join(dir, MANAGED_MARKER_FILE));
      return true;
    } catch {
      return false;
    }
  };

  // Per-path contribution (used when marked or escaping entries make
  // handing over the whole folder unsafe): hand Pi the paths and let
  // its own loader apply naming, recursion, ignore and collision
  // rules. We keep only our own safety rules: folders carrying the
  // ownership marker never load (at any depth) and symlinks escaping
  // .agents/ are refused.
  const hasSkillMarkdown = (dir: string): boolean => {
    try {
      const candidate = join(dir, "SKILL.md");
      return statSync(candidate).isFile() && isContainedInAgents(candidate);
    } catch {
      return false;
    }
  };
  // True when a subtree contains a marker folder or an entry escaping
  // .agents/ — handing the parent folder to Pi could then load it.
  const subtreeUnsafe = (dir: string): boolean => {
    let dirEntries: Dirent[];
    try {
      dirEntries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of dirEntries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const fullPath = join(dir, entry.name);
      let stats: ReturnType<typeof statSync>;
      try {
        stats = statSync(fullPath);
      } catch {
        continue;
      }
      if (!isContainedInAgents(fullPath)) return true;
      if (stats.isDirectory()) {
        if (hasMarkerDir(fullPath)) return true;
        if (subtreeUnsafe(fullPath)) return true;
      }
    }
    return false;
  };
  // A renamed copy of a packaged skill (marker copied along, folder
  // renamed so our cleanup no longer recognises it) stays unloaded
  // like any marked folder — but unlike a packaged-name copy, which
  // cleanup already reports, nothing else ever mentions it. Warn
  // once per such folder, naming it and how to make it load.
  const packagedLeadSkillNames = new Set([
    "relay-apply",
    "relay-authoring",
    "relay-staffing",
    "relay-tasking",
  ]);
  const warnMarkedCopy = (dir: string): void => {
    if (packagedLeadSkillNames.has(basename(dir))) return;
    options.warn?.(
      `${dir} is not loaded as a lead skill because it carries a ${MANAGED_MARKER_FILE} marker. Delete ${join(dir, MANAGED_MARKER_FILE)} to load it as your own skill.`,
    );
  };
  const warnMarkedInSubtree = (dir: string): void => {
    let dirEntries: Dirent[];
    try {
      dirEntries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    } catch {
      return;
    }
    for (const entry of dirEntries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const fullPath = join(dir, entry.name);
      let stats: ReturnType<typeof statSync>;
      try {
        stats = statSync(fullPath);
      } catch {
        continue;
      }
      if (!isContainedInAgents(fullPath) || !stats.isDirectory()) continue;
      if (hasMarkerDir(fullPath)) warnMarkedCopy(fullPath);
      warnMarkedInSubtree(fullPath);
    }
  };

  const collectPaths = (dir: string, isRoot: boolean): string[] => {
    let dirEntries: Dirent[];
    try {
      dirEntries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    } catch {
      return [];
    }
    const found: string[] = [];
    for (const entry of dirEntries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const fullPath = join(dir, entry.name);
      let stats: ReturnType<typeof statSync>;
      try {
        stats = statSync(fullPath);
      } catch {
        continue;
      }
      // Refuse symlinks escaping .agents/ at every depth.
      if (!isContainedInAgents(fullPath)) continue;
      if (stats.isDirectory()) {
        // A folder carrying the ownership marker is an old managed
        // copy: it and everything under it never load from the project.
        if (hasMarkerDir(fullPath)) {
          warnMarkedCopy(fullPath);
          warnMarkedInSubtree(fullPath);
          continue;
        }
        if (hasSkillMarkdown(fullPath)) {
          // Pi loads this folder applying its own rules; fall back to
          // the SKILL.md file itself when a marked or escaping entry
          // below could otherwise be reached by Pi's recursion.
          if (subtreeUnsafe(fullPath)) {
            warnMarkedInSubtree(fullPath);
            found.push(join(fullPath, "SKILL.md"));
          } else {
            found.push(fullPath);
          }
        } else {
          found.push(...collectPaths(fullPath, false));
        }
      } else if (isRoot && stats.isFile() && entry.name.endsWith(".md")) {
        found.push(fullPath);
      }
    }
    return found;
  };
  let userPaths: string[];
  if (!subtreeUnsafe(skillsDir)) {
    // Clean folder: hand Pi the whole folder so its root ignore
    // files, recursion, naming and collisions apply exactly.
    userPaths = [skillsDir];
  } else {
    userPaths = collectPaths(skillsDir, true).map((p) => resolve(p));
    for (const filename of [".gitignore", ".ignore", ".fdignore"]) {
      const ignorePath = join(skillsDir, filename);
      try {
        lstatSync(ignorePath);
        options.warn?.(
          `${ignorePath} will not be applied to lead skills because per-skill paths are handed to Pi (marked or escaping entries are present).`,
        );
      } catch {
        // No root ignore file by that name.
      }
    }
  }

  return { skillsDir, paths: userPaths };
}

function resolvePersonaAt(cwd: string, slug: string, homeDir?: string): AgentResolveResult {
  if (!AGENT_SLUG_PATTERN.test(slug)) {
    return {
      ok: false,
      reason: "invalid_slug",
      slug,
      errors: [`Invalid agent slug '${slug}'`],
    };
  }

  const projectRoot = resolveProjectRoot(cwd, homeDir);
  const agentsRoot = join(projectRoot, ".agents");
  let realAgentsRoot: string;
  try {
    realAgentsRoot = realpathSync(agentsRoot);
  } catch {
    return {
      ok: false,
      reason: "not_found",
      slug,
      errors: [`Unknown project agent '${slug}' (expected ./.agents/${slug}/AGENTS.md)`],
    };
  }

  const agentDir = join(agentsRoot, slug);
  const agentsFile = join(agentDir, "AGENTS.md");
  try {
    if (!existsSync(agentsFile) || !statSync(agentsFile).isFile()) {
      return {
        ok: false,
        reason: "not_found",
        slug,
        errors: [`Unknown project agent '${slug}' (expected ./.agents/${slug}/AGENTS.md)`],
      };
    }

    const realAgentsFile = realpathSync(agentsFile);
    if (!isContainedInside(realAgentsRoot, realAgentsFile)) {
      return {
        ok: false,
        reason: "not_found",
        slug,
        errors: [`Unknown project agent '${slug}' (expected ./.agents/${slug}/AGENTS.md)`],
      };
    }

    const rawContent = readFileSync(realAgentsFile, "utf8");
    const validation = parseAndValidateAgentFrontmatter(rawContent);
    if (!validation.ok) {
      return {
        ok: false,
        reason: "invalid_frontmatter",
        slug,
        errors: validation.errors,
      };
    }

    const candidateSkills = join(agentDir, "skills");
    let skillsDir: string | undefined;
    if (existsSync(candidateSkills) && statSync(candidateSkills).isDirectory()) {
      const realSkillsDir = realpathSync(candidateSkills);
      if (isContainedInside(realAgentsRoot, realSkillsDir)) {
        skillsDir = resolve(candidateSkills);
      }
    }

    return {
      ok: true,
      persona: {
        slug,
        name: validation.frontmatter.name,
        role: validation.frontmatter.description,
        metadata: validation.frontmatter.metadata,
        agentsFile: resolve(agentsFile),
        skillsDir,
        body: validation.body,
      },
    };
  } catch {
    return {
      ok: false,
      reason: "not_found",
      slug,
      errors: [`Unknown project agent '${slug}' (expected ./.agents/${slug}/AGENTS.md)`],
    };
  }
}

/**
 * Resolve a spawnable specialist. Reserved slugs (`main`, `lead`, `skills`)
 * are rejected with a reserved reason.
 */
export function resolveAgentResult(cwd: string, slug: string, homeDir?: string): AgentResolveResult {
  const cleaned = slug.trim().replace(/^@+/, "");
  if (isReservedSlug(cleaned)) {
    return {
      ok: false,
      reason: "reserved",
      slug: cleaned,
      errors: [reservedSlugError(cleaned)],
    };
  }
  if (!isValidAgentSlug(cleaned)) {
    return {
      ok: false,
      reason: "invalid_slug",
      slug: cleaned,
      errors: [`Invalid agent slug '${cleaned}'`],
    };
  }
  return resolvePersonaAt(cwd, cleaned, homeDir);
}

export function resolveAgentPersona(cwd: string, slug: string, homeDir?: string): AgentPersona | undefined {
  const result = resolveAgentResult(cwd, slug, homeDir);
  return result.ok ? result.persona : undefined;
}

/**
 * Read-only scan of `<project-root>/.agents/<slug>/AGENTS.md`.
 * Valid agents are returned sorted by slug; agents failing frontmatter
 * validation are reported in `diagnostics`. Reserved directories are
 * skipped silently except a stray `.agents/main/AGENTS.md`, which is
 * reported so the mistake is visible.
 */
export function scanRelayRoster(cwd: string, homeDir?: string): RelayRosterScan {
  const projectRoot = resolveProjectRoot(cwd, homeDir);
  const agentsRoot = join(projectRoot, ".agents");
  let entries: string[];
  try {
    if (!statSync(agentsRoot).isDirectory()) return { agents: [], diagnostics: [] };
    entries = readdirSync(agentsRoot).sort();
  } catch {
    return { agents: [], diagnostics: [] };
  }

  const agents: RelayRosterEntry[] = [];
  const diagnostics: RelayDiagnostic[] = [];

  for (const entry of entries) {
    if (entry === RESERVED_MAIN_HANDLE) {
      if (existsSync(join(agentsRoot, entry, "AGENTS.md"))) {
        diagnostics.push({
          slug: entry,
          errors: [reservedSlugError(entry)],
        });
      }
      continue;
    }
    if (isReservedSlug(entry)) continue;
    if (!isValidAgentSlug(entry)) continue;
    const result = resolveAgentResult(cwd, entry, homeDir);
    if (result.ok) {
      agents.push({
        slug: result.persona.slug,
        name: result.persona.name,
        role: result.persona.role,
        metadata: result.persona.metadata,
        skills: discoverAgentSkillSummaries(result.persona.skillsDir),
      });
    } else if (result.reason === "invalid_frontmatter") {
      diagnostics.push({
        slug: entry,
        errors: result.errors,
      });
    }
  }

  return { agents, diagnostics };
}

export function discoverProjectAgents(cwd: string): string[] {
  return scanRelayRoster(cwd).agents.map((agent) => agent.slug);
}
