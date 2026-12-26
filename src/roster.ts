/**
 * Specialist discovery over `./.agents/<slug>/AGENTS.md`.
 *
 * Reserved slugs (`main`, `lead`, `skills`) are never spawnable
 * specialists: `main`/`lead` alias the foreground coordinator and
 * `skills` is the shared-skills directory. Public roster projections carry
 * metadata and skill summaries only — never persona bodies.
 */
import { type Dirent, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type AgentMetadata,
  parseAndValidateAgentFrontmatter,
  parseSkillFrontmatterSummary,
} from "./frontmatter.js";
import { resolveProjectRoot } from "./reconcile.js";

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

/**
 * Resolve `<project-root>/.agents/lead/skills` when it exists, is a directory,
 * and resolves safely inside `<project-root>/.agents/`. Used for trusted
 * coordinators regardless of whether `.agents/lead/AGENTS.md` exists.
 */
export function resolveProjectLeadSkillsDir(cwd: string, homeDir?: string): string | undefined {
  const projectRoot = resolveProjectRoot(cwd, homeDir);
  const agentsRoot = join(projectRoot, ".agents");
  const candidateSkills = join(agentsRoot, RESERVED_LEAD_HANDLE, "skills");
  try {
    const realAgentsRoot = realpathSync(agentsRoot);
    if (!existsSync(candidateSkills) || !statSync(candidateSkills).isDirectory()) {
      return undefined;
    }
    const realSkillsDir = realpathSync(candidateSkills);
    if (!isContainedInside(realAgentsRoot, realSkillsDir)) {
      return undefined;
    }
    return resolve(candidateSkills);
  } catch {
    return undefined;
  }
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
 * Resolve the project-local foreground `lead` persona (reserved for
 * spawning, valid as the coordinator persona). Unlike
 * {@link resolveAgentResult} this accepts the reserved `lead` slug.
 */
export function resolveProjectLeadPersona(cwd: string, homeDir?: string): AgentResolveResult {
  return resolvePersonaAt(cwd, RESERVED_LEAD_HANDLE, homeDir);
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
