/**
 * Every `relay_x({...})` call example in resources/, examples/, and
 * wiki/ must use only parameters the registered tool schemas declare
 * (schemas are additionalProperties:false, so a stale parameter name in
 * the docs makes the lead's first real call fail validation).
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ActionLogStore } from "../src/action-log.ts";
import { ConversationStore } from "../src/conversations.ts";
import type { ProcessPolicy } from "../src/process-policy.ts";
import { registerRelayTools, type RelayWorkerHost } from "../src/tools-relay.ts";
import { registerProcessTools } from "../src/tools-process.ts";
import { makeFakePi } from "./fakes.ts";

const packageRoot = join(import.meta.dir, "..");

function registeredSchemas(): Map<string, ReadonlySet<string>> {
  const fake = makeFakePi({ relay: true });
  const host: RelayWorkerHost = {
    spawnAgent: async () => {
      throw new Error("unused");
    },
    despawnAgent: async () => {
      throw new Error("unused");
    },
    listLiveAgents: () => [],
  };
  registerRelayTools(fake.pi, {
    caller: { handle: "lead", role: "coordinator" },
    foreground: { handle: "lead", name: "lead", role: "coordinator", skills: [] },
    conversations: new ConversationStore(),
    actionLog: new ActionLogStore(),
    workerHost: host,
  });
  registerProcessTools(fake.pi, {
    caller: { handle: "lead", role: "coordinator" },
    policy: {} as unknown as ProcessPolicy,
    foregroundHandle: "lead",
    isLiveParticipant: () => true,
  });
  const schemas = new Map<string, ReadonlySet<string>>();
  for (const [name, tool] of fake.tools) {
    const params = tool.parameters as { properties?: Record<string, unknown> };
    schemas.set(name, new Set(Object.keys(params.properties ?? {})));
  }
  return schemas;
}

function collectMarkdown(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectMarkdown(full));
    else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full);
  }
  return out.sort();
}

/** Extract the balanced `{...}` object text starting at `start` (index of `{`), or undefined. */
function balancedObject(text: string, start: number): string | undefined {
  let depth = 0;
  let quote: string | undefined;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (quote !== undefined) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

/** Top-level keys of a `{...}` object literal snippet. */
function topLevelKeys(objectText: string): string[] {
  const inner = objectText.slice(1, -1);
  const segments: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] as string;
    if (quote !== undefined) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "{" || ch === "[" || ch === "(") depth += 1;
    else if (ch === "}" || ch === "]" || ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      segments.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(inner.slice(start));

  const keys: string[] = [];
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const colonMatch = /^([A-Za-z_$][\w$]*)\??\s*:/.exec(trimmed);
    if (colonMatch) {
      keys.push(colonMatch[1] as string);
      continue;
    }
    const quotedMatch = /^["']([^"']+)["']\s*:/.exec(trimmed);
    if (quotedMatch) {
      keys.push(quotedMatch[1] as string);
      continue;
    }
    const shorthandMatch = /^([A-Za-z_$][\w$]*)$/.exec(trimmed);
    if (shorthandMatch) keys.push(shorthandMatch[1] as string);
  }
  return keys;
}

describe("documentation tool-call examples match registered schemas (C1)", () => {
  test("every relay_x({...}) example in resources/, examples/, wiki/ uses declared parameters only", () => {
    const schemas = registeredSchemas();
    expect(schemas.size).toBe(14);

    const files = [
      ...collectMarkdown(join(packageRoot, "resources")),
      ...collectMarkdown(join(packageRoot, "examples")),
      ...collectMarkdown(join(packageRoot, "wiki")),
    ];
    expect(files.length).toBeGreaterThan(10);

    const violations: string[] = [];
    let examplesFound = 0;
    const callPattern = /(relay_[a-z_]+)\s*\(/g;

    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const rel = file.slice(packageRoot.length + 1);
      for (const match of text.matchAll(callPattern)) {
        const toolName = match[1] as string;
        const openParen = text.indexOf("(", match.index);
        const braceStart = text.indexOf("{", openParen);
        const closeParen = text.indexOf(")", openParen);
        if (braceStart === -1 || (closeParen !== -1 && closeParen < braceStart)) continue;
        const objectText = balancedObject(text, braceStart);
        if (!objectText) continue;
        examplesFound += 1;
        const allowed = schemas.get(toolName);
        if (!allowed) {
          violations.push(`${rel}: unknown tool ${toolName}`);
          continue;
        }
        for (const key of topLevelKeys(objectText)) {
          if (!allowed.has(key)) {
            violations.push(
              `${rel}: ${toolName}({...}) uses undeclared parameter '${key}' (allowed: ${[...allowed].join(", ")})`,
            );
          }
        }
      }
    }

    expect(examplesFound).toBeGreaterThanOrEqual(20);
    expect(violations).toEqual([]);
  });
});
