/**
 * Trust-gated reconciliation of package-managed project files:
 *
 * - `<root>/.agents/RELAY-AGENTS.md` with ownership sidecar
 *   `.RELAY-AGENTS.pi-bolt-relay-managed.json` (identity, version, body
 *   hash) in the same directory.
 * - `<root>/.agents/lead/skills/<skill>/` directories written from the
 *   embedded packaged lead skills, each carrying a
 *   `.pi-bolt-relay-managed.json` marker (identity, version, tree hash).
 *   Only the skills subtree is managed: a project-local
 *   `.agents/lead/AGENTS.md` persona is never touched.
 *
 * Foreign files (no valid ownership marker) and unsafe paths (symlinks or
 * special files at any managed component) are preserved untouched with an
 * in-memory packaged fallback. Untrusted sessions never write.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { PACKAGE_VERSION } from "./version.js";

export const RELAY_INSTRUCTIONS_FILE = "RELAY-AGENTS.md";
export const RELAY_INSTRUCTIONS_SIDECAR_FILE = ".RELAY-AGENTS.pi-bolt-relay-managed.json";
export const RELAY_INSTRUCTIONS_LABEL = "pi-bolt-relay:resources/RELAY-AGENTS.md";
export const MANAGED_MARKER_FILE = ".pi-bolt-relay-managed.json";
export const LEAD_PERSONA_SLUG = "lead";

const INSTRUCTIONS_SIDECAR_IDENTITY = "pi-bolt-relay:relay-agents";
const INSTRUCTIONS_SIDECAR_SCHEMA = 1;
const MARKER_SCHEMA = 2;

export type RelayInstructionsOutcome =
  | "created"
  | "updated"
  | "restored"
  | "unchanged"
  | "foreign-preserved"
  | "unsafe-preserved"
  | "unavailable-fallback"
  | "packaged-fallback";

export type RelayInstructionsResolution = {
  readonly text: string;
  readonly source: "managed" | "packaged";
  readonly managedPath?: string;
  readonly outcome: RelayInstructionsOutcome;
};

export type LeadSkillOutcome =
  | "created"
  | "updated"
  | "reset"
  | "unchanged"
  | "foreign-preserved"
  | "unsafe-preserved"
  | "skipped-untrusted";

export type LeadSkillReconcileResult = {
  readonly skill: string;
  readonly outcome: LeadSkillOutcome;
};

export type ReconcileRelayResourcesOptions = {
  readonly cwd: string;
  readonly trusted: boolean;
  /** Packaged RELAY-AGENTS.md body (embedded text). */
  readonly relayAgentsText: string;
  /** Packaged lead skill files keyed by POSIX path relative to the skills root. */
  readonly leadSkillFiles: Readonly<Record<string, string>>;
  readonly version?: string;
  /** Home directory that project-root discovery must never adopt. Injectable for tests. */
  readonly homeDir?: string;
  readonly warn?: (message: string) => void;
};

export type ReconcileRelayResourcesResult = {
  readonly projectRoot: string;
  readonly instructions: RelayInstructionsResolution;
  readonly leadSkills: readonly LeadSkillReconcileResult[];
};

type InstructionsSidecar = {
  readonly schema: 1;
  readonly name: typeof INSTRUCTIONS_SIDECAR_IDENTITY;
  readonly version: string;
  readonly sourceHash: string;
};

type ManagedMarker = {
  readonly schema: 2;
  readonly name: string;
  readonly version: string;
  readonly sourceHash: string;
};

function canonicalizeForComparison(targetPath: string): string {
  const resolved = resolve(targetPath);
  let normalized = resolved;
  try {
    normalized =
      typeof realpathSync.native === "function" ? realpathSync.native(resolved) : realpathSync(resolved);
  } catch {
    normalized = resolved;
  }
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Nearest ancestor of `cwd` containing `.git` or `.agents`, falling back to `cwd`.
 *
 * The home directory itself is never adopted as a project root (and the
 * walk never continues to its ancestors): users commonly have a
 * `~/.agents` directory, and a trusted non-git folder under home must
 * reconcile into its own `cwd`, not into the home directory.
 */
export function resolveProjectRoot(cwd: string, homeDir: string = homedir()): string {
  const start = resolve(cwd);
  const homeKey = canonicalizeForComparison(homeDir);
  let dir = start;
  while (true) {
    if (canonicalizeForComparison(dir) === homeKey) return start;
    if (existsSync(join(dir, ".git")) || existsSync(join(dir, ".agents"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

function hashBody(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

function hashEmbeddedFiles(files: Readonly<Record<string, string>>): string {
  const hash = createHash("sha256");
  for (const rel of Object.keys(files).sort()) {
    hash.update("f\0");
    hash.update(rel);
    hash.update("\0");
    hash.update(files[rel] as string);
    hash.update("\0");
  }
  return hash.digest("hex");
}

const IGNORED_BASENAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

/**
 * File-only tree hash of a directory on disk, comparable against
 * {@link hashEmbeddedFiles}: regular files contribute path+content,
 * symlinks contribute path+target (never followed), other entry types
 * contribute a type tag. Directories themselves do not contribute.
 */
function hashDiskTree(dir: string, excludeMarker: boolean): string {
  type Entry = { rel: string; data: Buffer | string };
  const entries: Entry[] = [];
  const walk = (current: string): void => {
    let dirents: import("node:fs").Dirent[];
    try {
      dirents = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirents) {
      if (IGNORED_BASENAMES.has(entry.name)) continue;
      const full = join(current, entry.name);
      const rel = relative(dir, full).split(sep).join("/");
      if (excludeMarker && rel === MANAGED_MARKER_FILE) continue;
      if (entry.isSymbolicLink()) {
        let target = "";
        try {
          target = readlinkSync(full);
        } catch {
          target = "";
        }
        entries.push({ rel, data: `l\0${rel}\0${target}\0` });
      } else if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        entries.push({ rel, data: readFileSync(full) });
      } else {
        const tag = entry.isFIFO()
          ? "fifo"
          : entry.isSocket()
            ? "socket"
            : entry.isBlockDevice()
              ? "block"
              : entry.isCharacterDevice()
                ? "char"
                : "other";
        entries.push({ rel, data: `o\0${rel}\0${tag}\0` });
      }
    }
  };
  walk(dir);
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = createHash("sha256");
  for (const entry of entries) {
    if (Buffer.isBuffer(entry.data)) {
      hash.update("f\0");
      hash.update(entry.rel);
      hash.update("\0");
      hash.update(entry.data);
      hash.update("\0");
    } else {
      hash.update(entry.data);
    }
  }
  return hash.digest("hex");
}

type LinkState = "missing" | "present" | "link" | "other";

function linkState(path: string): LinkState {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return "link";
    return stat.isFile() || stat.isDirectory() ? "present" : "other";
  } catch (error) {
    return isMissing(error) ? "missing" : "other";
  }
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function atomicWrite(destination: string, content: string): void {
  const dir = dirname(destination);
  mkdirSync(dir, { recursive: true });
  const tmp = join(
    dir,
    `.${basename(destination)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  writeFileSync(tmp, content, { encoding: "utf8", flag: "wx" });
  try {
    renameSync(tmp, destination);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup failures; the original error propagates.
    }
    throw error;
  }
}

function formatSidecar(sidecar: InstructionsSidecar): string {
  return `${JSON.stringify(sidecar, null, 2)}\n`;
}

function parseInstructionsSidecar(raw: string): InstructionsSidecar | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.schema !== INSTRUCTIONS_SIDECAR_SCHEMA || record.name !== INSTRUCTIONS_SIDECAR_IDENTITY) {
    return undefined;
  }
  if (typeof record.version !== "string" || typeof record.sourceHash !== "string") return undefined;
  if (!/^[0-9a-f]{64}$/u.test(record.sourceHash)) return undefined;
  return {
    schema: INSTRUCTIONS_SIDECAR_SCHEMA,
    name: INSTRUCTIONS_SIDECAR_IDENTITY,
    version: record.version,
    sourceHash: record.sourceHash,
  };
}

function parseMarker(raw: string, expectedName: string): ManagedMarker | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.schema !== MARKER_SCHEMA || record.name !== expectedName) return undefined;
  if (typeof record.version !== "string" || typeof record.sourceHash !== "string") return undefined;
  if (!/^[0-9a-f]{64}$/u.test(record.sourceHash)) return undefined;
  return {
    schema: MARKER_SCHEMA,
    name: expectedName,
    version: record.version,
    sourceHash: record.sourceHash,
  };
}

function reconcileInstructions(
  projectRoot: string,
  packaged: string,
  version: string,
  warn: (message: string) => void,
): RelayInstructionsResolution {
  const packagedHash = hashBody(packaged);
  const fallback = (outcome: RelayInstructionsOutcome): RelayInstructionsResolution => ({
    text: packaged,
    source: "packaged",
    outcome,
  });

  const agentsDir = join(projectRoot, ".agents");
  const destination = join(agentsDir, RELAY_INSTRUCTIONS_FILE);
  const sidecarPath = join(agentsDir, RELAY_INSTRUCTIONS_SIDECAR_FILE);
  const sidecar: InstructionsSidecar = {
    schema: INSTRUCTIONS_SIDECAR_SCHEMA,
    name: INSTRUCTIONS_SIDECAR_IDENTITY,
    version,
    sourceHash: packagedHash,
  };

  const parentState = linkState(agentsDir);
  if (parentState === "link") {
    warn(
      `pi-bolt-relay: ${agentsDir} is a symbolic link; preserving it and using packaged relay instructions.`,
    );
    return fallback("unsafe-preserved");
  }
  if (parentState === "other") {
    warn(`pi-bolt-relay: ${agentsDir} is not a directory; using packaged relay instructions.`);
    return fallback("unavailable-fallback");
  }
  const destState = linkState(destination);
  const sidecarState = linkState(sidecarPath);
  if (destState === "link" || sidecarState === "link" || destState === "other" || sidecarState === "other") {
    warn(
      `pi-bolt-relay: ${destination} or its ownership sidecar is unsafe (link or special file); preserving it and using packaged relay instructions.`,
    );
    return fallback("unsafe-preserved");
  }

  const installBoth = (outcome: RelayInstructionsOutcome): RelayInstructionsResolution => {
    try {
      atomicWrite(destination, packaged);
      atomicWrite(sidecarPath, formatSidecar(sidecar));
    } catch {
      warn(`pi-bolt-relay: could not install ${destination}; using packaged relay instructions.`);
      return fallback("unavailable-fallback");
    }
    return { text: packaged, source: "managed", managedPath: destination, outcome };
  };

  let sidecarRaw: string | undefined;
  try {
    sidecarRaw = readFileSync(sidecarPath, "utf8");
  } catch (error) {
    if (!isMissing(error)) {
      warn(`pi-bolt-relay: could not read ${sidecarPath}; using packaged relay instructions.`);
      return fallback("unavailable-fallback");
    }
  }
  const parsedSidecar = sidecarRaw !== undefined ? parseInstructionsSidecar(sidecarRaw) : undefined;

  if (parsedSidecar === undefined) {
    if (destState === "missing" && sidecarRaw === undefined) {
      return installBoth("created");
    }
    warn(
      `pi-bolt-relay: ${destination} exists without valid pi-bolt-relay ownership; preserving it and using packaged relay instructions.`,
    );
    return fallback("foreign-preserved");
  }

  let body: string | undefined;
  try {
    body = readFileSync(destination, "utf8");
  } catch (error) {
    if (!isMissing(error)) {
      warn(`pi-bolt-relay: could not read ${destination}; using packaged relay instructions.`);
      return fallback("unavailable-fallback");
    }
  }

  if (body === undefined) {
    return installBoth(parsedSidecar.sourceHash === packagedHash ? "created" : "updated");
  }

  if (hashBody(body) !== parsedSidecar.sourceHash) {
    const restored = installBoth("restored");
    if (restored.source === "managed") {
      warn(`pi-bolt-relay: restored managed relay instructions at ${destination} (local edits discarded).`);
    }
    return restored;
  }

  if (parsedSidecar.sourceHash === packagedHash && parsedSidecar.version === version) {
    return { text: body, source: "managed", managedPath: destination, outcome: "unchanged" };
  }

  return installBoth("updated");
}

function groupLeadSkillFiles(
  leadSkillFiles: Readonly<Record<string, string>>,
): Map<string, Record<string, string>> {
  const groups = new Map<string, Record<string, string>>();
  for (const [rel, content] of Object.entries(leadSkillFiles)) {
    const slash = rel.indexOf("/");
    if (slash <= 0) continue;
    const skill = rel.slice(0, slash);
    const inner = rel.slice(slash + 1);
    const group = groups.get(skill) ?? {};
    group[inner] = content;
    groups.set(skill, group);
  }
  return groups;
}

function replaceSkillDir(
  targetDir: string,
  files: Readonly<Record<string, string>>,
  marker: ManagedMarker,
): void {
  const parent = dirname(targetDir);
  mkdirSync(parent, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}`;
  const name = basename(targetDir);
  const tempDir = join(parent, `.${name}.tmp-${suffix}`);
  const backupDir = join(parent, `.${name}.old-${suffix}`);

  rmSync(tempDir, { recursive: true, force: true });
  mkdirSync(tempDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const destination = join(tempDir, rel);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, content, "utf8");
  }
  writeFileSync(join(tempDir, MANAGED_MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`, "utf8");

  let backedUp = false;
  try {
    if (existsSync(targetDir)) {
      renameSync(targetDir, backupDir);
      backedUp = true;
    }
    renameSync(tempDir, targetDir);
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    if (backedUp && !existsSync(targetDir)) renameSync(backupDir, targetDir);
    throw error;
  } finally {
    rmSync(backupDir, { recursive: true, force: true });
  }
}

function reconcileOneLeadSkill(
  agentsDir: string,
  skill: string,
  files: Record<string, string>,
  version: string,
  warn: (message: string) => void,
): LeadSkillOutcome {
  const leadDir = join(agentsDir, LEAD_PERSONA_SLUG);
  const skillsDir = join(leadDir, "skills");
  const targetDir = join(skillsDir, skill);

  // Validate every managed path component before any access or mutation.
  for (const component of [agentsDir, leadDir, skillsDir]) {
    const state = linkState(component);
    if (state === "link" || state === "other") {
      warn(
        `pi-bolt-relay: ${component} is unsafe (link or special file); preserving managed lead skill ${skill}.`,
      );
      return "unsafe-preserved";
    }
  }

  const targetState = linkState(targetDir);
  if (targetState === "link" || targetState === "other") {
    warn(`pi-bolt-relay: ${targetDir} is unsafe (link or special file); preserving it.`);
    return "unsafe-preserved";
  }

  const sourceHash = hashEmbeddedFiles(files);
  const marker: ManagedMarker = { schema: MARKER_SCHEMA, name: skill, version, sourceHash };

  if (targetState === "missing") {
    replaceSkillDir(targetDir, files, marker);
    return "created";
  }

  const markerPath = join(targetDir, MANAGED_MARKER_FILE);
  const markerState = linkState(markerPath);
  if (markerState === "link" || markerState === "other") {
    warn(`pi-bolt-relay: ${markerPath} is unsafe (link or special file); preserving ${targetDir}.`);
    return "unsafe-preserved";
  }
  let markerRaw: string | undefined;
  try {
    markerRaw = readFileSync(markerPath, "utf8");
  } catch {
    markerRaw = undefined;
  }
  const parsedMarker = markerRaw !== undefined ? parseMarker(markerRaw, skill) : undefined;
  if (!parsedMarker) {
    warn(
      `pi-bolt-relay: ${targetDir} exists without a valid ${MANAGED_MARKER_FILE} marker; leaving it untouched.`,
    );
    return "foreign-preserved";
  }

  const diskHash = hashDiskTree(targetDir, true);
  if (diskHash === sourceHash && parsedMarker.version === version) {
    return "unchanged";
  }
  const drifted = diskHash !== parsedMarker.sourceHash;
  replaceSkillDir(targetDir, files, marker);
  if (drifted) {
    warn(`pi-bolt-relay: reset managed lead skill ${skill} (local edits discarded).`);
    return "reset";
  }
  return "updated";
}

/**
 * Reconcile packaged relay instructions and lead skills into the project.
 * Untrusted projects receive packaged fallbacks and zero writes.
 */
export function reconcileRelayResources(
  options: ReconcileRelayResourcesOptions,
): ReconcileRelayResourcesResult {
  const projectRoot = resolveProjectRoot(options.cwd, options.homeDir ?? homedir());
  const warn = options.warn ?? ((): void => undefined);
  const version = options.version ?? PACKAGE_VERSION;
  const packaged = options.relayAgentsText;
  const skillGroups = groupLeadSkillFiles(options.leadSkillFiles);
  const skillNames = [...skillGroups.keys()].sort();

  if (!options.trusted) {
    return {
      projectRoot,
      instructions: { text: packaged, source: "packaged", outcome: "packaged-fallback" },
      leadSkills: skillNames.map((skill) => ({ skill, outcome: "skipped-untrusted" as const })),
    };
  }

  const instructions = reconcileInstructions(projectRoot, packaged, version, warn);
  const agentsDir = join(projectRoot, ".agents");
  const leadSkills: LeadSkillReconcileResult[] = [];
  for (const skill of skillNames) {
    try {
      const files = skillGroups.get(skill) as Record<string, string>;
      leadSkills.push({ skill, outcome: reconcileOneLeadSkill(agentsDir, skill, files, version, warn) });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      warn(`pi-bolt-relay: could not reconcile managed lead skill ${skill}: ${detail}`);
      leadSkills.push({ skill, outcome: "unsafe-preserved" });
    }
  }

  return { projectRoot, instructions, leadSkills };
}
