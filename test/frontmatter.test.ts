import { describe, expect, test } from "bun:test";
import {
  parseAndValidateAgentFrontmatter,
  parseSkillFrontmatterSummary,
  VALID_THINKING_LEVELS,
} from "../src/frontmatter.ts";

function persona(metadataLines: readonly string[]): string {
  return [
    "---",
    "name: backend",
    "description: Owns backend services.",
    ...metadataLines,
    "---",
    "Body",
  ].join("\n");
}

describe("parseAndValidateAgentFrontmatter", () => {
  test("accepts valid frontmatter without metadata and strips it from body", () => {
    const content = [
      "---",
      "name: backend-api-1",
      "description: Owns REST APIs, database migrations, and auth.",
      "---",
      "",
      "# Backend Instructions",
      "Always write tests.",
    ].join("\n");

    const result = parseAndValidateAgentFrontmatter(content);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.frontmatter).toEqual({
      name: "backend-api-1",
      description: "Owns REST APIs, database migrations, and auth.",
      metadata: {},
    });
    expect(result.body).toBe("# Backend Instructions\nAlways write tests.");
  });

  test("accepts metadata.model, thinking, and ignores extra metadata keys", () => {
    for (const level of VALID_THINKING_LEVELS) {
      const result = parseAndValidateAgentFrontmatter(
        persona([
          "metadata:",
          "  model: anthropic/claude-sonnet-4-5",
          `  thinking: ${level}`,
          "  author: relay",
        ]),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.frontmatter.metadata).toEqual({
        model: "anthropic/claude-sonnet-4-5",
        thinking: level,
      });
    }
  });

  test("accepts bare model ids and multi-segment provider/model ids", () => {
    for (const model of ["gpt-5", "openrouter/anthropic/claude-sonnet-4.5"]) {
      const result = parseAndValidateAgentFrontmatter(persona(["metadata:", `  model: ${model}`]));
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.frontmatter.metadata.model).toBe(model);
    }
  });

  test("accepts excludeExtensions and tools as block and flow lists, deduplicated", () => {
    const block = parseAndValidateAgentFrontmatter(
      persona([
        "metadata:",
        "  excludeExtensions:",
        "    - legacy-ext",
        "    - ./local/ext",
        "    - legacy-ext",
        "  tools:",
        "    - read",
        "    - bash",
      ]),
    );
    expect(block.ok).toBe(true);
    if (block.ok) {
      expect(block.frontmatter.metadata.excludeExtensions).toEqual(["legacy-ext", "./local/ext"]);
      expect(block.frontmatter.metadata.tools).toEqual(["read", "bash"]);
    }

    const flow = parseAndValidateAgentFrontmatter(
      persona(["metadata:", "  excludeExtensions: [a-ext, 'b-ext']", '  tools: ["read", "edit"]']),
    );
    expect(flow.ok).toBe(true);
    if (flow.ok) {
      expect(flow.frontmatter.metadata.excludeExtensions).toEqual(["a-ext", "b-ext"]);
      expect(flow.frontmatter.metadata.tools).toEqual(["read", "edit"]);
    }
  });

  test("rejects non-list excludeExtensions/tools and invalid list entries", () => {
    for (const bad of [
      "metadata:\n  excludeExtensions: single",
      "metadata:\n  tools: read",
      "metadata:\n  tools: 42",
      "metadata:\n  tools: ['']",
      "metadata:\n  tools: ['has space']",
      "metadata:\n  tools: [123]",
    ]) {
      const result = parseAndValidateAgentFrontmatter(persona(bad.split("\n")));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(
          result.errors.some((e) => e.includes("metadata.tools") || e.includes("metadata.excludeExtensions")),
        ).toBe(true);
      }
    }
  });

  test("rejects non-mapping metadata values", () => {
    for (const badMeta of [
      "metadata: invalid",
      "metadata: null",
      "metadata:\n  - a\n  - b",
      "metadata: 42",
    ]) {
      const result = parseAndValidateAgentFrontmatter(persona(badMeta.split("\n")));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.some((e) => e.includes("'metadata' must be a YAML mapping"))).toBe(true);
      }
    }
  });

  test("rejects invalid metadata.model formats including non-string scalars", () => {
    for (const badModel of [
      "openai/",
      "/gpt-4o",
      "openai//gpt-4o",
      "openai/gpt 4o",
      "openai/<script>",
      "",
      "   ",
    ]) {
      const result = parseAndValidateAgentFrontmatter(persona(["metadata:", `  model: "${badModel}"`]));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.some((e) => e.includes("metadata.model"))).toBe(true);
      }
    }
    const numericModel = parseAndValidateAgentFrontmatter(persona(["metadata:", "  model: 123"]));
    expect(numericModel.ok).toBe(false);
  });

  test("rejects invalid metadata.thinking values including booleans", () => {
    for (const badThinking of ["ultra", "none", "HIGH", "", "true"]) {
      const result = parseAndValidateAgentFrontmatter(persona(["metadata:", `  thinking: "${badThinking}"`]));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.some((e) => e.includes("metadata.thinking"))).toBe(true);
      }
    }
    const boolThinking = parseAndValidateAgentFrontmatter(persona(["metadata:", "  thinking: true"]));
    expect(boolThinking.ok).toBe(false);
  });

  test("handles UTF-8 BOM and CRLF line endings", () => {
    const content =
      "---\r\nname: qa-lead\r\ndescription: Owns end-to-end verification.\r\n---\r\n\r\nBody line.\r\n";
    const result = parseAndValidateAgentFrontmatter(`\uFEFF${content}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.frontmatter.name).toBe("qa-lead");
    expect(result.body).toBe("Body line.");
  });

  test("rejects missing frontmatter, missing name, and blank description", () => {
    const missing = parseAndValidateAgentFrontmatter("# No frontmatter here\nJust instructions.");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.errors.some((e) => e.includes("YAML frontmatter"))).toBe(true);

    const missingName = parseAndValidateAgentFrontmatter("---\ndescription: Valid description.\n---\nBody");
    expect(missingName.ok).toBe(false);
    if (!missingName.ok) expect(missingName.errors.some((e) => e.includes("'name' is required"))).toBe(true);

    const blankDesc = parseAndValidateAgentFrontmatter("---\nname: backend\ndescription: '   '\n---\nBody");
    expect(blankDesc.ok).toBe(false);
    if (!blankDesc.ok)
      expect(blankDesc.errors.some((e) => e.includes("'description' is required"))).toBe(true);
  });

  test("accepts exact max-length name (64) and description (1024), rejects oversized", () => {
    const exactName = "a".repeat(64);
    const exactDesc = "d".repeat(1024);
    const okResult = parseAndValidateAgentFrontmatter(
      `---\nname: ${exactName}\ndescription: ${exactDesc}\n---\nBody`,
    );
    expect(okResult.ok).toBe(true);

    const tooLong = parseAndValidateAgentFrontmatter(
      `---\nname: ${"a".repeat(65)}\ndescription: ${"d".repeat(1025)}\n---\nBody`,
    );
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) {
      expect(tooLong.errors.some((e) => e.includes("exceeds 64 characters"))).toBe(true);
      expect(tooLong.errors.some((e) => e.includes("exceeds 1024 characters"))).toBe(true);
    }
  });

  test("rejects oversized or malformed names and XML tags", () => {
    for (const badName of ["Backend", "back_end", "-backend", "backend-", "back--end", "back<tag>"]) {
      const result = parseAndValidateAgentFrontmatter(`---\nname: "${badName}"\ndescription: Valid.\n---\n`);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.some((e) => e.includes("'name'"))).toBe(true);
    }
    const xmlResult = parseAndValidateAgentFrontmatter(
      "---\nname: backend\ndescription: Owns <script>alert(1)</script> APIs.\n---\n",
    );
    expect(xmlResult.ok).toBe(false);
    if (!xmlResult.ok) expect(xmlResult.errors.some((e) => e.includes("XML tags"))).toBe(true);
  });

  test("rejects duplicate keys instead of silently overwriting", () => {
    const result = parseAndValidateAgentFrontmatter(
      "---\nname: backend\nname: other\ndescription: Valid.\n---\nBody",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.includes("Map keys must be unique"))).toBe(true);
  });

  test("accepts quoted scalars containing ': ' and rejects unquoted ones", () => {
    const quoted = parseAndValidateAgentFrontmatter(
      '---\nname: backend\ndescription: "Owns: APIs and data"\n---\nBody',
    );
    expect(quoted.ok).toBe(true);
    if (quoted.ok) expect(quoted.frontmatter.description).toBe("Owns: APIs and data");

    const plain = parseAndValidateAgentFrontmatter("---\nname: backend\ndescription: Owns: APIs\n---\nBody");
    expect(plain.ok).toBe(false);
  });

  test("accepts literal block scalar descriptions", () => {
    const result = parseAndValidateAgentFrontmatter(
      "---\nname: backend\ndescription: |\n  Owns APIs.\n  Owns data.\n---\nBody",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.frontmatter.description).toBe("Owns APIs.\nOwns data.");
  });

  test("accepts escaped quotes, multi-line double-quoted, and next-line plain scalars (yaml parity)", () => {
    const escaped = parseAndValidateAgentFrontmatter(
      '---\nname: backend\ndescription: "x \\"y\\" \\n z: # no"\n---\nBody',
    );
    expect(escaped.ok).toBe(true);
    if (escaped.ok) expect(escaped.frontmatter.description).toBe('x "y" \n z: # no');

    const multiline = parseAndValidateAgentFrontmatter(
      '---\nname: backend\ndescription: "first line\n  second line"\n---\nBody',
    );
    expect(multiline.ok).toBe(true);
    if (multiline.ok) expect(multiline.frontmatter.description).toBe("first line second line");

    const nextLine = parseAndValidateAgentFrontmatter(
      "---\nname: backend\ndescription:\n  on next line\n---\nBody",
    );
    expect(nextLine.ok).toBe(true);
    if (nextLine.ok) expect(nextLine.frontmatter.description).toBe("on next line");
  });

  test("rejects malformed YAML cleanly: unclosed flow, tab indentation, unterminated quotes", () => {
    for (const bad of [
      "---\nname: [unclosed\ndescription: ok\n---\nBody",
      "---\nname: backend\ndescription: ok\nmetadata:\n\tmodel: a/b\n---\nBody",
      "---\nname: 'unterminated\ndescription: ok\n---\nBody",
    ]) {
      const result = parseAndValidateAgentFrontmatter(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.some((e) => e.includes("Invalid YAML frontmatter"))).toBe(true);
    }
  });
});

describe("parseSkillFrontmatterSummary", () => {
  test("extracts name and description from valid skill markdown", () => {
    const parsed = parseSkillFrontmatterSummary(
      "---\nname: db-migrate\ndescription: Run schema migrations.\n---\n# Skill",
    );
    expect(parsed).toEqual({ name: "db-migrate", description: "Run schema migrations." });
  });

  test("returns empty object when frontmatter is missing or invalid", () => {
    expect(parseSkillFrontmatterSummary("# Plain markdown")).toEqual({});
    expect(parseSkillFrontmatterSummary("---\nname: [broken\n---\n")).toEqual({});
  });
});
