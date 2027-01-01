/**
 * Trusted-only cleanup of relay-owned copies written into projects by
 * earlier versions:
 *
 * - `<root>/.agents/RELAY-AGENTS.md` with ownership sidecar
 *   `.RELAY-AGENTS.pi-bolt-relay-managed.json` (identity, version, body
 *   hash) in the same directory.
 * - `<root>/.agents/lead/skills/<skill>/` directories written from the
 *   packaged lead skills, each carrying a
 *   `.pi-bolt-relay-managed.json` marker (identity, version, tree hash).
 *
 * Nothing new is ever written into the project: the lead persona, lead
 * skills and shared instructions are used from the embedded packaged
 * texts. An old copy is deleted only when its ownership marker is valid
 * and its content still matches the marker hash (a CRLF-only difference,
 * as git checkout can introduce, counts as unchanged). Edited, unmarked,
 * linked or otherwise unsafe copies are kept untouched. Symlinks are
 * never followed, and a folder is removed only when empty. Untrusted
 * sessions do nothing at all.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

export const RELAY_INSTRUCTIONS_FILE = "RELAY-AGENTS.md";
export const RELAY_INSTRUCTIONS_SIDECAR_FILE = ".RELAY-AGENTS.pi-bolt-relay-managed.json";
export const RELAY_INSTRUCTIONS_LABEL = "pi-bolt-relay:resources/RELAY-AGENTS.md";
export const MANAGED_MARKER_FILE = ".pi-bolt-relay-managed.json";
export const LEAD_PERSONA_SLUG = "lead";

const INSTRUCTIONS_SIDECAR_IDENTITY = "pi-bolt-relay:relay-agents";
const INSTRUCTIONS_SIDECAR_SCHEMA = 1;
const MARKER_SCHEMA = 2;

export type RelayInstructionsOutcome =
  | "removed"
  | "edited-preserved"
  | "foreign-preserved"
  | "unsafe-preserved"
  | "absent"
  | "packaged-fallback";

export type RelayInstructionsResolution = {
  readonly text: string;
  readonly source: "packaged";
  readonly outcome: RelayInstructionsOutcome;
};

export type LeadSkillOutcome =
  | "removed"
  | "edited-preserved"
  | "foreign-preserved"
  | "unsafe-preserved"
  | "absent"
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
 * resolve into its own `cwd`, not into the home directory.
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

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function hashBody(body: string): string {
  return createHash("sha256").update(normalizeLineEndings(body), "utf8").digest("hex");
}

function hashBodyRaw(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

function crlfLineEndings(text: string): string {
  return normalizeLineEndings(text).replace(/\n/g, "\r\n");
}

/**
 * Accept any line-ending form: copies written from LF sources match
 * their marker after normalization to LF, copies written from CRLF
 * sources match the raw bytes, and LF copies whose marker hash came
 * from CRLF sources match the all-CRLF form — unchanged modulo line
 * endings counts as unchanged in both directions.
 */
function bodyMatchesHash(body: string, sourceHash: string): boolean {
  return (
    hashBodyRaw(body) === sourceHash ||
    hashBody(body) === sourceHash ||
    createHash("sha256").update(crlfLineEndings(body), "utf8").digest("hex") === sourceHash
  );
}

const IGNORED_BASENAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

function crlfLineEndingBytes(data: Buffer): Buffer {
  const normalized = normalizeLineEndingBytes(data);
  const out: number[] = [];
  for (const byte of normalized) {
    if (byte === 10) out.push(13);
    out.push(byte);
  }
  return Buffer.from(out);
}

function normalizeLineEndingBytes(data: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < data.length; i += 1) {
    const byte = data[i] as number;
    if (byte === 13) {
      out.push(10);
      if (data[i + 1] === 10) i += 1;
    } else {
      out.push(byte);
    }
  }
  return Buffer.from(out);
}

/**
 * File-only tree hashes of a directory on disk, comparable against the
 * marker hashes written by earlier versions, in both raw and
 * line-ending-normalized forms: regular files contribute path +
 * content, symlinks contribute path + target (never followed), other
 * entry types contribute a type tag. OS junk files (`.DS_Store`,
 * `Thumbs.db`, `desktop.ini`) are ignored as they were in 0.2.0; any
 * other extra user file inside a managed folder changes the hash.
 */
function hashDiskTree(
  dir: string,
  excludeMarker: boolean,
): { rawHash: string; normalizedHash: string; crlfHash: string } {
  type Entry = { rel: string; data: Buffer | string };
  const entries: Entry[] = [];
  const walk = (current: string): void => {
    const dirents = readdirSync(current, { withFileTypes: true });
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
  const compute = (form: "raw" | "lf" | "crlf"): string => {
    const hash = createHash("sha256");
    for (const entry of entries) {
      if (Buffer.isBuffer(entry.data)) {
        hash.update("f\0");
        hash.update(entry.rel);
        hash.update("\0");
        hash.update(
          form === "lf"
            ? normalizeLineEndingBytes(entry.data)
            : form === "crlf"
              ? crlfLineEndingBytes(entry.data)
              : entry.data,
        );
        hash.update("\0");
      } else {
        hash.update(entry.data);
      }
    }
    return hash.digest("hex");
  };
  return { rawHash: compute("raw"), normalizedHash: compute("lf"), crlfHash: compute("crlf") };
}

type PathKind = "missing" | "link" | "file" | "directory" | "other";

function statKind(path: string): PathKind {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return "link";
    if (stat.isDirectory()) return "directory";
    return stat.isFile() ? "file" : "other";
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

function cleanupInstructions(
  projectRoot: string,
  packaged: string,
  warn: (message: string) => void,
): RelayInstructionsResolution {
  const fallback = (outcome: RelayInstructionsOutcome): RelayInstructionsResolution => ({
    text: packaged,
    source: "packaged",
    outcome,
  });

  const agentsDir = join(projectRoot, ".agents");
  const destination = join(agentsDir, RELAY_INSTRUCTIONS_FILE);
  const sidecarPath = join(agentsDir, RELAY_INSTRUCTIONS_SIDECAR_FILE);

  const parentKind = statKind(agentsDir);
  if (parentKind === "missing") return fallback("absent");
  if (parentKind === "link") {
    warn(`${agentsDir} is a symbolic link; preserving it and its contents.`);
    return fallback("unsafe-preserved");
  }
  if (parentKind !== "directory") {
    warn(`${agentsDir} is not a directory; leaving it untouched.`);
    return fallback("unsafe-preserved");
  }

  const destKind = statKind(destination);
  const sidecarKind = statKind(sidecarPath);
  if (destKind === "missing") {
    // The copy is already gone; a still-valid ownership sidecar left
    // behind by the earlier write is removed with it. An invalid or
    // unsafe sidecar is not ours to delete.
    if (sidecarKind === "missing") return fallback("absent");
    if (sidecarKind !== "file") {
      warn(`${sidecarPath} is unsafe (link or special file); preserving it.`);
      return fallback("unsafe-preserved");
    }
    let orphanRaw: string;
    try {
      orphanRaw = readFileSync(sidecarPath, "utf8");
    } catch {
      warn(`could not read ${sidecarPath}; preserving it.`);
      return fallback("unsafe-preserved");
    }
    if (parseInstructionsSidecar(orphanRaw) === undefined) return fallback("foreign-preserved");
    try {
      rmSync(sidecarPath);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      warn(`could not remove orphaned ownership sidecar at ${sidecarPath}: ${detail}`);
      return fallback("unsafe-preserved");
    }
    return fallback("removed");
  }
  if (
    destKind === "link" ||
    destKind !== "file" ||
    sidecarKind === "link" ||
    (sidecarKind !== "missing" && sidecarKind !== "file")
  ) {
    warn(`${destination} or its ownership sidecar is unsafe (link or special file); preserving it.`);
    return fallback("unsafe-preserved");
  }
  if (sidecarKind === "missing") return fallback("foreign-preserved");

  let sidecarRaw: string;
  try {
    sidecarRaw = readFileSync(sidecarPath, "utf8");
  } catch {
    warn(`could not read ${sidecarPath}; preserving ${destination}.`);
    return fallback("unsafe-preserved");
  }
  const parsedSidecar = parseInstructionsSidecar(sidecarRaw);
  if (parsedSidecar === undefined) return fallback("foreign-preserved");

  let body: string;
  try {
    body = readFileSync(destination, "utf8");
  } catch {
    warn(`could not read ${destination}; preserving it.`);
    return fallback("unsafe-preserved");
  }

  if (!bodyMatchesHash(body, parsedSidecar.sourceHash)) {
    warn(`${destination} was edited since pi-bolt-relay wrote it; keeping it, but it is no longer used.`);
    return fallback("edited-preserved");
  }

  try {
    rmSync(destination);
    rmSync(sidecarPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warn(`could not remove unchanged relay instructions at ${destination}: ${detail}`);
    return fallback("unsafe-preserved");
  }
  return fallback("removed");
}

function groupLeadSkillNames(leadSkillFiles: Readonly<Record<string, string>>): string[] {
  const names = new Set<string>();
  for (const rel of Object.keys(leadSkillFiles)) {
    const slash = rel.indexOf("/");
    if (slash <= 0) continue;
    names.add(rel.slice(0, slash));
  }
  return [...names].sort();
}

/**
 * Delete a tree without following symlinks, deleting the ownership
 * marker last: if a file is locked (Windows), the failure leaves the
 * marker in place so a later start can still prove the tree is ours
 * and retry, instead of a markerless leftover looking foreign.
 */
function deleteTreeMarkerLast(rootDir: string): void {
  type Item = { path: string; isDirectory: boolean };
  const files: Item[] = [];
  const dirs: Item[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(full);
        dirs.push({ path: full, isDirectory: true });
      } else {
        files.push({ path: full, isDirectory: false });
      }
    }
  };
  walk(rootDir);
  const markerPath = join(rootDir, MANAGED_MARKER_FILE);
  for (const file of files) {
    if (file.path !== markerPath) rmSync(file.path, { force: true });
  }
  dirs.sort((a, b) => b.path.length - a.path.length);
  for (const dir of dirs) rmdirSync(dir.path);
  rmSync(markerPath, { force: true });
  rmdirSync(rootDir);
}

/**
 * Remove a proven-ours tree all-or-nothing from its visible location:
 * rename it to a unique dot-prefixed sibling (never onto an existing
 * entry), then delete the renamed copy. A failed rename leaves
 * everything in place; a failed delete leaves only the hidden
 * leftover, which dot-entry skipping keeps out of every skill load
 * and a later start retries via {@link cleanupLeftoverSkillDirs}.
 */
function removeTreeByRename(targetDir: string, skill: string, warn: (message: string) => void): boolean {
  const parentDir = dirname(targetDir);
  let tempDir: string | undefined;
  for (let attempt = 0; attempt < 10 && tempDir === undefined; attempt += 1) {
    const candidate = join(
      parentDir,
      `.${skill}.relay-delete-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    );
    if (statKind(candidate) === "missing") tempDir = candidate;
  }
  if (tempDir === undefined) {
    warn(`could not allocate a staging name for removing ${targetDir}; leaving it in place.`);
    return false;
  }
  try {
    renameSync(targetDir, tempDir);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warn(`could not move ${targetDir} aside for removal; leaving it in place: ${detail}`);
    return false;
  }
  try {
    deleteTreeMarkerLast(tempDir);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warn(
      `could not finish removing ${targetDir}; hidden leftover at ${tempDir} stays out of every skill load. It is removed on a later start only if it is still complete and unchanged; otherwise you can delete ${tempDir} by hand: ${detail}`,
    );
    return false;
  }
  return true;
}

const LEFTOVER_SKILL_PATTERN = /^\.([a-z0-9][a-z0-9_-]*)\.relay-delete-/;

/** Content matches a marker hash in any line-ending form (raw, LF, CRLF). */
function treeMatchesMarkerHash(dir: string, sourceHash: string): boolean {
  const hashes = hashDiskTree(dir, true);
  return (
    hashes.rawHash === sourceHash || hashes.normalizedHash === sourceHash || hashes.crlfHash === sourceHash
  );
}

/**
 * Finish removing hidden leftovers from interrupted removals, but
 * only under the same criterion as the copies themselves: a valid
 * ownership marker AND content matching it (in any line-ending
 * form). Anything else is left in place with a warning.
 */
function cleanupLeftoverSkillDirs(skillsDir: string, warn: (message: string) => void): boolean {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return false;
  }
  let removedAny = false;
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const match = LEFTOVER_SKILL_PATTERN.exec(entry.name);
    if (!match) continue;
    const skill = match[1] as string;
    const dir = join(skillsDir, entry.name);
    const markerPath = join(dir, MANAGED_MARKER_FILE);
    let provenOurs = false;
    if (statKind(dir) === "directory" && statKind(markerPath) === "file") {
      try {
        const parsed = parseMarker(readFileSync(markerPath, "utf8"), skill);
        provenOurs = parsed !== undefined && treeMatchesMarkerHash(dir, parsed.sourceHash);
      } catch {
        provenOurs = false;
      }
    }
    if (!provenOurs) {
      warn(
        `hidden leftover at ${dir} is not provably an unchanged pi-bolt-relay removal staging folder (valid marker and matching content required); preserving it. You can delete ${dir} by hand once you have checked you do not need it.`,
      );
      continue;
    }
    if (removeTreeByRename(dir, skill, warn)) removedAny = true;
  }
  return removedAny;
}

function cleanupOneLeadSkill(
  skillsDir: string,
  skill: string,
  warn: (message: string) => void,
): LeadSkillOutcome {
  const targetDir = join(skillsDir, skill);

  const targetKind = statKind(targetDir);
  if (targetKind === "missing") return "absent";
  if (targetKind === "link") {
    warn(`${targetDir} is a symbolic link; preserving it.`);
    return "unsafe-preserved";
  }
  if (targetKind !== "directory") {
    warn(`${targetDir} is not a directory; preserving it.`);
    return "unsafe-preserved";
  }

  const markerPath = join(targetDir, MANAGED_MARKER_FILE);
  const markerKind = statKind(markerPath);
  if (markerKind === "missing") return "foreign-preserved";
  if (markerKind !== "file") {
    warn(`${markerPath} is unsafe (link or special file); preserving ${targetDir}.`);
    return "unsafe-preserved";
  }
  let markerRaw: string;
  try {
    markerRaw = readFileSync(markerPath, "utf8");
  } catch {
    warn(`could not read ${markerPath}; preserving ${targetDir}.`);
    return "unsafe-preserved";
  }
  const parsedMarker = parseMarker(markerRaw, skill);
  if (!parsedMarker) return "foreign-preserved";

  let matches: boolean;
  try {
    matches = treeMatchesMarkerHash(targetDir, parsedMarker.sourceHash);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warn(`could not inspect ${targetDir}; preserving it: ${detail}`);
    return "unsafe-preserved";
  }

  if (!matches) {
    warn(
      `managed lead skill ${skill} at ${targetDir} was edited since pi-bolt-relay wrote it; keeping it, but it is no longer used.`,
    );
    return "edited-preserved";
  }

  if (!removeTreeByRename(targetDir, skill, warn)) return "unsafe-preserved";
  return "removed";
}

function pruneEmptyDir(dir: string): void {
  if (statKind(dir) !== "directory") return;
  try {
    rmdirSync(dir);
  } catch {
    // Non-empty or otherwise unremovable: the folder stays.
  }
}

/**
 * Remove unchanged relay-owned copies left in the project by earlier
 * versions. Anything edited, unmarked or unsafe is preserved. Untrusted
 * projects are returned packaged fallbacks with zero filesystem effects.
 */
export function reconcileRelayResources(
  options: ReconcileRelayResourcesOptions,
): ReconcileRelayResourcesResult {
  const projectRoot = resolveProjectRoot(options.cwd, options.homeDir ?? homedir());
  const warn = options.warn ?? ((): void => undefined);
  const packaged = options.relayAgentsText;
  const skillNames = groupLeadSkillNames(options.leadSkillFiles);

  if (!options.trusted) {
    return {
      projectRoot,
      instructions: { text: packaged, source: "packaged", outcome: "packaged-fallback" },
      leadSkills: skillNames.map((skill) => ({ skill, outcome: "skipped-untrusted" as const })),
    };
  }

  const agentsDir = join(projectRoot, ".agents");
  const leadDir = join(agentsDir, LEAD_PERSONA_SLUG);
  const skillsDir = join(leadDir, "skills");

  let leadSkills: LeadSkillReconcileResult[];
  let removedLeftover = false;
  const agentsKind = statKind(agentsDir);
  if (agentsKind === "missing") {
    leadSkills = skillNames.map((skill) => ({ skill, outcome: "absent" as const }));
  } else if (agentsKind !== "directory") {
    warn(`${agentsDir} is unsafe (link or not a directory); preserving managed lead skill copies.`);
    leadSkills = skillNames.map((skill) => ({ skill, outcome: "unsafe-preserved" as const }));
  } else {
    const leadKind = statKind(leadDir);
    const skillsKind = leadKind === "directory" ? statKind(skillsDir) : leadKind;
    if (leadKind === "missing" || skillsKind === "missing") {
      leadSkills = skillNames.map((skill) => ({ skill, outcome: "absent" as const }));
    } else if (leadKind !== "directory" || skillsKind !== "directory") {
      const unsafeDir = leadKind !== "directory" ? leadDir : skillsDir;
      warn(`${unsafeDir} is unsafe (link or not a directory); preserving managed lead skill copies.`);
      leadSkills = skillNames.map((skill) => ({ skill, outcome: "unsafe-preserved" as const }));
    } else {
      removedLeftover = cleanupLeftoverSkillDirs(skillsDir, warn);
      leadSkills = skillNames.map((skill) => {
        try {
          return { skill, outcome: cleanupOneLeadSkill(skillsDir, skill, warn) };
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          warn(`could not inspect managed lead skill ${skill} at ${join(skillsDir, skill)}: ${detail}`);
          return { skill, outcome: "unsafe-preserved" as const };
        }
      });
    }
  }

  const instructions = cleanupInstructions(projectRoot, packaged, warn);

  // Prune only folders left empty by a removal made in this run;
  // pre-existing empty folders are the user's and stay.
  const removedSkill = leadSkills.some((s) => s.outcome === "removed") || removedLeftover;
  if (removedSkill) {
    pruneEmptyDir(skillsDir);
    pruneEmptyDir(leadDir);
  }
  if (removedSkill || instructions.outcome === "removed") {
    pruneEmptyDir(agentsDir);
  }

  return { projectRoot, instructions, leadSkills };
}
