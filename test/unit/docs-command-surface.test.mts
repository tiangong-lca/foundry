import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { knownCommands } from "../../src/lib/foundry-command-registry.ts";
import { resolveInstalledTiangongLcaCliPackage } from "../../src/lib/foundry-runtime-utils.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
};
const installedCli = resolveInstalledTiangongLcaCliPackage();

const PNPM_BUILTINS = new Set(["add", "audit", "dlx", "exec", "install", "run", "test", "update"]);
const PUBLIC_DEV_CLI_GROUPS = new Set(["workspace", "task", "doctor", "help", ...knownCommands]);
const GUARDED_DOCS = [
  "README.md",
  "AGENTS.md",
  "WORKFLOW.md",
  "docs/architecture.md",
  "docs/capability-ownership-policy.md",
  "docs/workspace-project-map.md",
  "docs/runtime-context-contract.md",
  "docs/public-runtime-contract.md",
  "docs/safety-policy.md",
  "docs/foundry-command-surface.md",
] as const;

function readDoc(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function extractCodeSegments(markdown: string): string[] {
  const segments: string[] = [];
  const withoutFences = markdown.replace(/```[^\n]*\n([\s\S]*?)```/gu, (_, block: string) => {
    segments.push(block);
    return "";
  });
  for (const match of withoutFences.matchAll(/`([^`]+)`/gu)) {
    segments.push(match[1]);
  }
  return segments;
}

function expandAlternatives(tokens: readonly string[]): string[][] {
  let combinations: string[][] = [[]];
  for (const token of tokens) {
    let options: string[];
    if (token.startsWith("<") && token.endsWith(">") && token.includes("|")) {
      options = token.slice(1, -1).replaceAll("\\|", "|").split("|").filter(Boolean);
    } else if (token.includes("/") && !token.startsWith(".") && !token.startsWith("/")) {
      options = token.split("/").filter(Boolean);
    } else {
      options = [token];
    }
    const next: string[][] = [];
    for (const prefix of combinations) {
      for (const option of options) next.push([...prefix, option]);
    }
    combinations = next;
  }
  return combinations;
}

test("guarded docs pnpm script commands exist in package.json and avoid pnpm built-in collisions", () => {
  const issues: string[] = [];
  for (const doc of GUARDED_DOCS) {
    const text = readDoc(doc);
    for (const segment of extractCodeSegments(text)) {
      for (const match of segment.matchAll(
        /(?:^|\s|&&\s*)pnpm\s+(run\s+)?([a-z][a-z0-9:_-]*)/gmu,
      )) {
        const usedRun = Boolean(match[1]);
        const script = match[2];
        if (!usedRun && script === "doctor") {
          issues.push(
            `${doc}: bare 'pnpm doctor' collides with pnpm built-in; use 'pnpm run doctor'`,
          );
          continue;
        }
        if (!usedRun && PNPM_BUILTINS.has(script)) continue;
        if (!Object.hasOwn(packageJson.scripts, script)) {
          issues.push(`${doc}: pnpm ${usedRun ? "run " : ""}${script}`);
        }
      }
    }
  }
  assert.deepEqual(issues, [], `Docs reference invalid pnpm commands:\n${issues.join("\n")}`);
});

test("guarded docs dev-cli.ts commands all target exposed entrypoints", () => {
  const disallowed: string[] = [];
  for (const doc of GUARDED_DOCS) {
    const text = readDoc(doc);
    for (const match of text.matchAll(/node\s+src\/dev-cli\.ts\s+([a-z][a-z0-9-]*)/gu)) {
      const command = match[1];
      if (!PUBLIC_DEV_CLI_GROUPS.has(command)) {
        disallowed.push(`${doc}: ${command}`);
      }
    }
  }
  assert.deepEqual(
    disallowed,
    [],
    `Docs reference unexposed dev-cli.ts internal stages: ${disallowed.join(", ")}`,
  );
});

test("README.md library-batch-import example targets ready-scopes.jsonl rather than scope-checkpoints.jsonl", () => {
  const readme = readDoc("README.md");
  const batchExamples = extractCodeSegments(readme).filter((segment) =>
    segment.includes("library-batch-import"),
  );
  assert.ok(batchExamples.length > 0, "Expected README.md to document library-batch-import");
  for (const example of batchExamples) {
    assert.doesNotMatch(
      example,
      /--scope-file\s+\S*scope-checkpoints\.jsonl/u,
      "library-batch-import --scope-file must use ready-scopes.jsonl, not scope-checkpoints.jsonl",
    );
  }
  assert.ok(
    batchExamples.some((example) => /--scope-file\s+\S*ready-scopes\.jsonl/u.test(example)),
    "Expected README.md library-batch-import example to pass ready-scopes.jsonl",
  );
});

test("guarded docs pnpm exec tiangong-lca examples and flags are valid on installed CLI 0.4.6", () => {
  const invalid: string[] = [];
  const helpCache = new Map<
    string,
    { status: number | null; stdout: string; options: Set<string> | null }
  >();

  const inspectCommand = (command: readonly string[]) => {
    const key = command.join(" ");
    let cached = helpCache.get(key);
    if (!cached) {
      const result = spawnSync(
        process.execPath,
        [installedCli.binPath, ...command, "--help", "--json"],
        { encoding: "utf8", shell: false },
      );
      let options: Set<string> | null = null;
      if (result.status === 0) {
        try {
          const parsed = JSON.parse(result.stdout) as { options?: unknown };
          if (Array.isArray(parsed.options)) {
            options = new Set(parsed.options.map((entry) => String(entry)));
          }
        } catch {
          options = null;
        }
      }
      cached = { status: result.status, stdout: result.stdout, options };
      helpCache.set(key, cached);
    }
    return cached;
  };

  for (const doc of GUARDED_DOCS) {
    const text = readDoc(doc);
    for (const segment of extractCodeSegments(text)) {
      const joined = segment.replace(/\\\r?\n/gu, " ");
      for (const line of joined.split(/\r?\n/u)) {
        for (const match of line.matchAll(
          /pnpm\s+exec\s+tiangong-lca\s+((?:<[^>]+>|[^\n;&|])+)/gu,
        )) {
          const rawTokens = match[1].trim().split(/\s+/u).filter(Boolean);
          const subcommandTokens: string[] = [];
          const flags: string[] = [];
          let seenFlag = false;
          for (const token of rawTokens) {
            if (token.startsWith("--")) {
              seenFlag = true;
              flags.push(token.replace(/=.*$/u, ""));
            } else if (
              !seenFlag &&
              subcommandTokens.length < 3 &&
              /^[a-z0-9<|\\/>-]+$/u.test(token)
            ) {
              subcommandTokens.push(token);
            }
          }
          if (subcommandTokens.length === 0) continue;
          for (const concrete of expandAlternatives(subcommandTokens)) {
            const help = inspectCommand(concrete);
            if (help.status !== 0) {
              invalid.push(`${doc}: tiangong-lca ${concrete.join(" ")} (exit ${help.status})`);
              continue;
            }
            for (const flag of flags) {
              const bare = flag.slice(2);
              const supported = help.options ? help.options.has(bare) : help.stdout.includes(flag);
              if (!supported) {
                invalid.push(`${doc}: tiangong-lca ${concrete.join(" ")} unsupported flag ${flag}`);
              }
            }
          }
        }
      }
    }
  }

  assert.ok(
    helpCache.size >= 15,
    `Expected expanded CLI examples to probe >=15 commands, got ${helpCache.size}`,
  );
  assert.deepEqual(
    invalid,
    [],
    `Docs reference removed or unsupported tiangong-lca commands/flags:\n${invalid.join("\n")}`,
  );
});

test("normative safety and contract prose does not require removed 0.1.x batch commands unconditionally", () => {
  const safety = readDoc("docs/safety-policy.md");
  assert.doesNotMatch(
    safety,
    /must be proven by `dataset verify-remote`/u,
    "docs/safety-policy.md must not unconditionally require removed dataset verify-remote on CLI 0.4.6",
  );
  assert.doesNotMatch(
    safety,
    /only a frozen profile may explicitly authorize canonical-cache-miss/u,
    "docs/safety-policy.md must align canonical-cache-miss support authorization with task-authorization",
  );
  for (const doc of GUARDED_DOCS) {
    const lines = readDoc(doc).split(/\r?\n/u);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (
        /`(?:dataset save-draft|flow publish-version|process save-draft|lifecyclemodel save-draft|dataset verify-remote)`/u.test(
          line,
        )
      ) {
        assert.match(
          line,
          /0\.1\.|retained|legacy|removed|does not expose|fail[- ]closed|historical|migration|compatibility/iu,
          `${doc}:${i + 1} references a removed 0.1.x command without scoping it to retained/legacy/removed status: ${line}`,
        );
      }
    }
  }
});

test("guarded docs accurately describe ownership-contact env, library-batch-import boundary, and CLI 0.4.6 batch handoff block", () => {
  const readme = readDoc("README.md");
  assert.match(readme, /FOUNDRY_CASE_OWNERSHIP_CONTACT_ID/u);
  assert.match(readme, /FOUNDRY_CASE_OWNERSHIP_CONTACT_VERSION/u);
  assert.match(readme, /CASE_OWNERSHIP_CONTACT_REQUIRED/u);
  assert.doesNotMatch(
    readme,
    /dataset-library-index-build[\s\S]{0,120}invoked by `node src\/dev-cli\.ts library-batch-import`/u,
  );
  for (const doc of ["README.md", "AGENTS.md", "WORKFLOW.md"]) {
    assert.doesNotMatch(
      readDoc(doc),
      /dataset-tidas-import[^\n]{0,120}or\s+`?(?:node src\/dev-cli\.ts )?library-batch-import`?/u,
      `${doc} must not attribute dataset-tidas-import conversion to library-batch-import`,
    );
  }
  for (const doc of [
    "README.md",
    "AGENTS.md",
    "WORKFLOW.md",
    "docs/workspace-project-map.md",
    "docs/runtime-context-contract.md",
    "docs/safety-policy.md",
    "docs/foundry-command-surface.md",
  ]) {
    assert.match(
      readDoc(doc),
      /cli_v4_legacy_batch_command_removed/u,
      `Expected ${doc} to document the installed CLI 0.4.6 legacy batch handoff block`,
    );
  }
  assert.doesNotMatch(
    readDoc("docs/public-runtime-contract.md"),
    /\bcurrent exact CLI 0\.1\.28\b/u,
    "docs/public-runtime-contract.md must not describe 0.1.28 as the current exact CLI",
  );
  assert.doesNotMatch(
    readDoc("docs/runtime-context-contract.md"),
    /exact installed `@tiangong-lca\/cli@0\.1\.28`/u,
    "docs/runtime-context-contract.md must not describe 0.1.28 as the current installed CLI",
  );
  assert.doesNotMatch(
    readDoc("docs/architecture.md"),
    /\bexact (?:public|installed) CLI 0\.1\.\d+\b/iu,
    "docs/architecture.md must not describe 0.1.x as the exact current/installed CLI",
  );
  assert.doesNotMatch(
    readDoc("docs/capability-ownership-policy.md"),
    /\bCLI 0\.1\.\d+ intent-bound identity receipt\b/iu,
    "docs/capability-ownership-policy.md must not describe 0.1.x as the current identity-receipt CLI",
  );
});
