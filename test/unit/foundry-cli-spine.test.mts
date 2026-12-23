import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs, parseScalar } from "../../src/lib/foundry-args.ts";
import { runFoundryPublicCommand } from "../../src/runtime-entry.ts";
import {
  datasetPolicyCommands,
  exitCodeForCommand,
  knownCommands,
  publicCommands,
  usage,
} from "../../src/lib/foundry-command-registry.ts";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "..", "..");

const expectedPublicCommands = [
  "doctor",
  "env-check",
  "workflow-check",
  "storage-check",
  "surface-audit",
  "workspace-map",
  "capabilities-list",
  "profiles-list",
  "tidas-handshake",
];

const expectedDatasetPolicyCommands = [
  "execution-capsule-admit",
  "dataset-incremental-change-set-compose",
  "dataset-topology-convergence-compose",
  "final-delivery-promote",
  "dataset-import-ledger-report",
  "library-batch-import",
];

const ownershipNote =
  "Foundry public surface is task/profile/workspace/gate control. Foundry dataset commands are policy, artifact, and owner-command adapters only; deterministic import/conversion/schema validation belongs in Rust tidas, while context, queue state, QA/curation, database write/delete/redo, and readback behavior belongs in tiangong-lca CLI or checked-in skills.";

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function walkFiles(
  relativeDirectory: string,
  predicate: (relativePath: string) => boolean,
): string[] {
  const absoluteDirectory = path.join(repoRoot, relativeDirectory);
  if (!fs.existsSync(absoluteDirectory)) return [];
  return fs.readdirSync(absoluteDirectory, { withFileTypes: true }).flatMap((entry) => {
    const relativePath = path.posix.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) return walkFiles(relativePath, predicate);
    return entry.isFile() && predicate(relativePath) ? [relativePath] : [];
  });
}

function isHistoricalDocument(relativePath: string): boolean {
  if (!relativePath.endsWith(".md")) return false;
  return /^status:\s*historical\s*$/imu.test(
    readRepoFile(relativePath).split(/\r?\n/u).slice(0, 40).join("\n"),
  );
}

test("scalar parsing preserves the established CLI coercion boundary", () => {
  assert.deepEqual(
    [
      undefined,
      null,
      "",
      " true ",
      "false",
      "0",
      "-17",
      "+4",
      "01",
      "1.5",
      '"quoted value"',
      "'single quoted'",
      " mixed ",
    ].map(parseScalar),
    ["", "", "", true, false, 0, -17, "+4", 1, "1.5", "quoted value", "single quoted", "mixed"],
  );
});

test("argument parsing preserves positionals, camel-case keys, repeats, inline values, and flags", () => {
  assert.deepEqual(
    parseArgs([
      "first-positional",
      "--dry-run",
      "--limit",
      "7",
      "--profile=generic",
      "--tag",
      "alpha",
      "--tag=beta",
      "second-positional",
      "--enabled=false",
      "--empty=",
      "--next-flag",
      "--final-flag",
    ]),
    {
      _: ["first-positional", "second-positional"],
      dryRun: true,
      limit: 7,
      profile: "generic",
      tag: ["alpha", "beta"],
      enabled: false,
      empty: "",
      nextFlag: true,
      finalFlag: true,
    },
  );
});

test("repeated flags retain their first parsed value and append in encounter order", () => {
  assert.deepEqual(parseArgs(["--mode", "--mode=false", "--mode", "3"]), {
    _: [],
    mode: [true, false, 3],
  });
});

test("argument parsing preserves equals signs inside inline values and preserves string IDs when booleanFlags are explicit", async () => {
  assert.deepEqual(
    parseArgs([
      "--workspace=/runs/batch=7",
      "--spec=/x=y=z.json",
      "--task-spec=src-1=/runs/a=b/spec.json",
      "--limit=42",
    ]),
    {
      _: [],
      workspace: "/runs/batch=7",
      spec: "/x=y=z.json",
      taskSpec: "src-1=/runs/a=b/spec.json",
      limit: 42,
    },
  );
  assert.deepEqual(
    parseArgs(
      [
        "--workspace=/runs/batch=7",
        "--task=001",
        "--actor=true",
        "--request",
        "false",
        "--json",
        "--dry-run=false",
      ],
      { booleanFlags: new Set(["json", "dryRun"]) },
    ),
    {
      _: [],
      workspace: "/runs/batch=7",
      task: "001",
      actor: "true",
      request: "false",
      json: true,
      dryRun: false,
    },
  );

  // Public runtime entry must not coerce numeric or boolean-looking IDs or truncate '=' in --workspace
  let output = "";
  let exitCode = -1;
  await runFoundryPublicCommand(
    [
      process.execPath,
      "tiangong-foundry",
      "task",
      "status",
      "--workspace=/tmp/foundry-nonexistent-batch=7",
      "--task=001",
      "--actor=true",
      "--json",
    ],
    {
      writeStdout: (text) => {
        output += text;
      },
      setExitCode: (code) => {
        exitCode = code;
      },
    },
  );
  const parsed = JSON.parse(output) as {
    task_id: string | null;
    blockers: Array<{ code: string }>;
  };
  assert.equal(parsed.task_id, "001");
  assert.notEqual(parsed.blockers[0]?.code, "argument_invalid");
  assert.notEqual(exitCode, 0);
});

test("help JSON retains exact command order, categories, and ownership note", () => {
  assert.deepEqual(publicCommands, expectedPublicCommands);
  assert.deepEqual(datasetPolicyCommands, expectedDatasetPolicyCommands);
  assert.deepEqual(knownCommands, [...expectedPublicCommands, ...expectedDatasetPolicyCommands]);
  assert.deepEqual(usage(), {
    public_commands: expectedPublicCommands,
    dataset_policy_commands: expectedDatasetPolicyCommands,
    commands: [...expectedPublicCommands, ...expectedDatasetPolicyCommands],
    ownership_note: ownershipNote,
  });
});

test("exit mapping preserves adapter, aggregate, wrapper, status-family, and default behavior", () => {
  assert.equal(exitCodeForCommand("tidas-handshake", { foundry_adapter: { exit_code: 7 } }), 7);
  assert.equal(exitCodeForCommand("dataset-tidas-import", { status: "help" }), 0);
  assert.equal(exitCodeForCommand("dataset-tidas-validate", { status: "failed" }), 1);

  const healthyDoctor = {
    workflow_check: { ok: true },
    storage_check: { ok: true },
    env_example_surface: { ok: true },
    surface_audit: { status: "passed" },
  };
  assert.equal(exitCodeForCommand("doctor", healthyDoctor), 0);
  assert.equal(exitCodeForCommand("doctor", { ...healthyDoctor, storage_check: { ok: false } }), 1);
  assert.equal(exitCodeForCommand("env-check", { env_example_surface: { ok: true } }), 0);
  assert.equal(exitCodeForCommand("env-check", { env_example_surface: { ok: false } }), 1);

  for (const command of ["workflow-check", "storage-check", "surface-audit", "tasks-check"]) {
    assert.equal(exitCodeForCommand(command, { ok: true }), 0, command);
    assert.equal(exitCodeForCommand(command, { status: "passed" }), 0, command);
    assert.equal(exitCodeForCommand(command, { status: "failed" }), 1, command);
  }
  assert.equal(exitCodeForCommand("acceptance-check", { status: "passed" }), 0);
  assert.equal(exitCodeForCommand("acceptance-check", { status: "failed" }), 1);
  assert.equal(exitCodeForCommand("route-task", { status: "missing_capabilities" }), 1);
  assert.equal(exitCodeForCommand("route-task", { status: "ready" }), 0);

  for (const status of ["help", "ready", "completed"]) {
    assert.equal(exitCodeForCommand("task-complete", { status }), 0, status);
  }
  assert.equal(exitCodeForCommand("task-complete", { status: "blocked" }), 1);
  assert.equal(
    exitCodeForCommand("dataset-curation-queue-build", {
      foundry_wrapper: { exit_code: 0 },
    }),
    0,
  );
  assert.equal(exitCodeForCommand("dataset-patch-apply", { foundry_wrapper: { exit_code: 9 } }), 9);
  assert.equal(exitCodeForCommand("dataset-patch-apply", {}), 1);

  for (const command of ["dataset-authoring-plan", "dataset-library-index-build"]) {
    assert.equal(exitCodeForCommand(command, { status: "failed" }), 0, command);
  }
  for (const status of ["help", "completed"]) {
    assert.equal(exitCodeForCommand("dataset-curation-cleanup", { status }), 0, status);
  }
  assert.equal(
    exitCodeForCommand("dataset-curation-cleanup", {
      status: "blocked_invalid_datetime_metadata",
    }),
    1,
  );
  assert.equal(exitCodeForCommand("dataset-curation-cleanup", { status: "failed" }), 1);
  assert.equal(
    exitCodeForCommand("dataset-bafu-leaf-classification-category-map-project", {
      status: "completed",
    }),
    0,
  );
  assert.equal(
    exitCodeForCommand("dataset-bafu-leaf-classification-category-map-project", {
      status: "completed_with_manual_review",
    }),
    1,
  );
  assert.equal(exitCodeForCommand("execution-capsule-admit", { status: "sealed" }), 0);
  assert.equal(exitCodeForCommand("execution-capsule-admit", { status: "blocked" }), 1);
  assert.equal(
    exitCodeForCommand("dataset-bafu-batch-import-run", {
      status: "paused_with_retryable_failures",
    }),
    0,
  );
  assert.equal(exitCodeForCommand("dataset-bafu-batch-import-run", { status: "failed" }), 1);
  assert.equal(
    exitCodeForCommand("library-batch-import", {
      status: "paused_with_retryable_failures",
    }),
    0,
  );
  assert.equal(exitCodeForCommand("library-batch-import", { status: "blocked" }), 1);
  assert.equal(exitCodeForCommand("library-batch-import", { status: "help" }), 0);
  assert.equal(
    exitCodeForCommand("dataset-identity-preflight-run", {
      status: "completed_with_identity_findings",
    }),
    0,
  );
  assert.equal(
    exitCodeForCommand("dataset-post-authoring-finalize", {
      status: "ready_reference_only",
    }),
    0,
  );
  assert.equal(
    exitCodeForCommand("dataset-commit-handoff-plan", {
      status: "ready_for_explicit_commit",
    }),
    0,
  );
  assert.equal(exitCodeForCommand("unknown-command", { status: "failed" }), 0);
});

test("CLI spine leaves are native TypeScript and every static consumer targets them", () => {
  for (const stem of ["foundry-args", "foundry-command-registry"]) {
    assert.equal(
      fs.existsSync(path.join(repoRoot, `src/lib/${stem}.ts`)),
      true,
      `${stem}.ts must exist`,
    );
    assert.equal(
      fs.existsSync(path.join(repoRoot, `scripts/lib/${stem}.mjs`)),
      false,
      `${stem}.mjs must be removed after the typed migration`,
    );
  }

  const expectedImports = [
    ["src/dev-cli.ts", "./lib/foundry-args.ts"],
    ["src/dev-cli.ts", "./lib/foundry-command-registry.ts"],
    ["src/lib/surface-audit.ts", "./foundry-command-registry.ts"],
    ["test/unit/foundry-command-metadata.test.mts", "../../src/lib/foundry-command-registry.ts"],
  ] as const;
  for (const [consumer, specifier] of expectedImports) {
    assert.match(
      readRepoFile(consumer),
      new RegExp(`from ["']${specifier.replaceAll(".", "\\.")}["']`, "u"),
      `${consumer} must import ${specifier}`,
    );
  }
});

test("active documentation and source contain no references to removed CLI spine modules", () => {
  const removedModulePaths = [
    "scripts/foundry.mjs",
    "lib/foundry-cli.mjs",
    "foundry-args.mjs",
    "foundry-command-registry.mjs",
    "foundry-command-metadata.mjs",
    "surface-audit.mjs",
    "bundle-row-types.mjs",
    "tidas-language-utils.mjs",
    "hash-utils.mjs",
    "dataset-types.mjs",
    "runtime-io.mjs",
    "artifact-inputs.mjs",
    "dataset-payload.mjs",
    "context-inputs.mjs",
    "internal/trace-summary.mjs",
    "canonical-support-mappings.mjs",
    "source-semantics.mjs",
    "trace-coverage.mjs",
    "tidas-row-utils.mjs",
    "decision-task-utils.mjs",
    "identity-reference-rewrite-utils.mjs",
    "identity-preflight-artifacts.mjs",
    "./lib/full-context-proof.mjs",
    "bafu-family-signatures.mjs",
    "lib/import-ledger.mjs",
    "canonical-support-rewrites.mjs",
    "bundle-sample-utils.mjs",
    "fixture-roots.mjs",
    "finalize-fixtures.mjs",
    "foundry-runtime-utils.mjs",
    "location-quality-utils.mjs",
    "prewrite-cleanup.mjs",
    "workflow-queue-context.mjs",
    "internal/full-context-proof.mjs",
    "workflow-decision-apply-context.mjs",
    "profiles-config.mjs",
    "workflow-patch-collect.mjs",
    "workflow-identity-decision-context.mjs",
    "workflow-patch-evidence-context.mjs",
    "workflow-row-transform-context.mjs",
    "workflow-dry-run-context.mjs",
    "workflow-evidence-scope.mjs",
    "workflow-decision-full-context.mjs",
    "workflow-authoring-tasks.mjs",
    "workflow-semantic-actions.mjs",
    "workflow-patch-evidence.mjs",
    "workflow-identity-preflight.mjs",
    "authoring-task-workflow.mjs",
    "authoring-patch-workflow.mjs",
    "authoring-packages.mjs",
    "patch-collect.mjs",
    "curation-gate.mjs",
    "curation-cleanup.mjs",
    "workflow-reference-closure.mjs",
    "workflow-source-reference-context.mjs",
    "mutation-manifest-workflow.mjs",
    "mutation-manifest.mjs",
    "commands/tasks.mjs",
    "commands/import-completion.mjs",
    "commands/commit-handoff.mjs",
    "commands/identity-decision-task.mjs",
    "commands/support-cache.mjs",
    "commands/import-ledger.mjs",
    "commands/tidas-workflow.mjs",
    "commands/identity-reference-rewrites.mjs",
    "commands/uslci-batch-import-run.mjs",
    "commands/worldsteel-batch-import-run.mjs",
    "commands/cli-wrappers.mjs",
    "commands/execution-capsule.mjs",
    "commands/post-write-closeout.mjs",
    "commands/identity-decisions.mjs",
    "commands/classification-decisions.mjs",
    "commands/location-decisions.mjs",
    "lib/import-curation.mjs",
    "import-curation/index.mjs",
    "import-curation/profiles.mjs",
    "import-curation/trace-summary.mjs",
    "commands/library-scope-workflow.mjs",
    "commands/bafu-leaf-classification-tasks.mjs",
    "commands/bafu-auto-authoring.mjs",
    "commands/bafu-process-scope-e2e.mjs",
    "commands/bafu-batch-import-run.mjs",
  ];
  const files = [
    "AGENTS.md",
    "README.md",
    "WORKFLOW.md",
    ...walkFiles("docs", (relativePath) => relativePath.endsWith(".md")),
    ...walkFiles("src", (relativePath) => /\.(?:[cm]?[jt]s)$/u.test(relativePath)),
    ...walkFiles("devops", (relativePath) => /\.(?:[cm]?[jt]s)$/u.test(relativePath)),
  ].filter((relativePath) => !isHistoricalDocument(relativePath));
  const findings = files.flatMap((relativePath) => {
    const text = readRepoFile(relativePath);
    return removedModulePaths
      .filter((removedPath) => text.includes(removedPath))
      .map((removedPath) => ({ path: relativePath, removed_module: removedPath }));
  });

  assert.deepEqual(findings, []);
});
