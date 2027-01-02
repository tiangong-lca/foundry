import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { canonicalizeFoundryPackageArchive } from "../../devops/build/pack-foundry-package.ts";
import { verifyManagedPackageCache } from "../helpers/managed-package-cache.mts";
import { verifyManagedPackageHost } from "../helpers/managed-package-host.mts";
import { createPackageConsumerTiming } from "../helpers/package-consumer-timing.mts";

import {
  isolatedEnvironment,
  command,
  packageManagerCommand,
} from "../helpers/package-consumer-process.mts";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const stageRoot = path.join(repoRoot, "package-stage");
const sourceManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
  version: string;
  packageManager: string;
  dependencies: Record<string, string>;
};
const sourcePackageVersion = sourceManifest.version;
const expectedCliVersion = sourceManifest.dependencies["@tiangong-lca/cli"];
function packageFiles(root: string): Array<{ path: string; bytes: number; sha256: string }> {
  const files: Array<{ path: string; bytes: number; sha256: string }> = [];
  const walk = (directory: string, relativeDirectory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (relativeDirectory === "" && entry.name === "node_modules") continue;
      const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(target, relative);
      else if (entry.isFile()) {
        const bytes = fs.readFileSync(target);
        files.push({
          path: relative,
          bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
      } else throw new Error(`Unexpected package entry ${relative}`);
    }
  };
  walk(root, "");
  return files.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
}

function setReadOnly(root: string): void {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) {
      setReadOnly(target);
      fs.chmodSync(target, 0o555);
    } else if (entry.isFile()) fs.chmodSync(target, 0o444);
  }
  fs.chmodSync(root, 0o555);
}

function restoreWritable(root: string): void {
  if (!fs.existsSync(root)) return;
  fs.chmodSync(root, 0o755);
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) restoreWritable(target);
    else if (entry.isFile()) fs.chmodSync(target, 0o644);
  }
}

function runFacade(entry: string, cwd: string, args: string[], expectedExit: number) {
  const result = command(process.execPath, [entry, ...args], cwd, isolatedEnvironment(cwd));
  assert.equal(result.status, expectedExit, result.stderr || result.stdout);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, "");
  const lines = result.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 1, result.stdout);
  return JSON.parse(lines[0]) as Record<string, unknown>;
}

function installConsumer(
  root: string,
  tarball: string,
  cacheHome: string,
  offline: boolean,
): string {
  const project = path.join(root, "project");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(
    path.join(project, "package.json"),
    '{"name":"foundry-package-consumer","version":"1.0.0","private":true,"type":"module"}\n',
  );
  const result = packageManagerCommand(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--omit=dev",
      "--no-audit",
      "--no-fund",
      "--package-lock=false",
      ...(offline ? ["--offline"] : []),
      tarball,
    ],
    project,
    isolatedEnvironment(cacheHome),
    offline ? 120_000 : 300_000,
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return project;
}

test("packed Foundry installs twice and runs only the public facade from a read-only closure", async (t) => {
  const timing = createPackageConsumerTiming((message) => t.diagnostic(message));
  timing.checkpoint("setup");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-package-consumer-"));
  const installedRoots: string[] = [];
  t.after(() =>
    timing.cleanup(() => {
      for (const installed of installedRoots) restoreWritable(installed);
      fs.rmSync(root, { recursive: true, force: true });
    }),
  );
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ private: true, packageManager: sourceManifest.packageManager }),
  );
  timing.checkpoint("toolchain");
  const packageManager = packageManagerCommand(
    "pnpm",
    ["--version"],
    root,
    isolatedEnvironment(path.join(root, "toolchain-home"), { COREPACK_ENABLE_NETWORK: "1" }),
    300_000,
  );
  assert.equal(packageManager.status, 0, packageManager.stderr || packageManager.stdout);
  assert.equal(`pnpm@${packageManager.stdout.trim()}`, sourceManifest.packageManager);
  timing.checkpoint("build-first");
  const build = command(
    process.execPath,
    [path.join(repoRoot, "devops", "build", "build-foundry-package.ts")],
    repoRoot,
    isolatedEnvironment(path.join(root, "build-home")),
  );
  assert.equal(build.status, 0, build.stderr || build.stdout);
  const firstBuild = packageFiles(stageRoot);
  timing.checkpoint("build-second");
  const rebuilt = command(
    process.execPath,
    [path.join(repoRoot, "devops", "build", "build-foundry-package.ts")],
    repoRoot,
    isolatedEnvironment(path.join(root, "rebuild-home")),
  );
  assert.equal(rebuilt.status, 0, rebuilt.stderr || rebuilt.stdout);
  assert.deepEqual(packageFiles(stageRoot), firstBuild);
  timing.checkpoint("pack-first");
  const artifacts = path.join(root, "artifacts");
  fs.mkdirSync(artifacts);
  const packed = packageManagerCommand(
    "pnpm",
    ["pack", "--json", "--pack-destination", artifacts],
    stageRoot,
    isolatedEnvironment(path.join(root, "pack-home")),
  );
  assert.equal(packed.status, 0, packed.stderr || packed.stdout);
  const packValue = JSON.parse(packed.stdout) as
    | {
        filename: string;
        files: Array<{ path: string }>;
      }
    | Array<{
        filename: string;
        files: Array<{ path: string }>;
      }>;
  const packReport = Array.isArray(packValue) ? packValue : [packValue];
  assert.equal(packReport.length, 1);
  const tarball = path.isAbsolute(packReport[0].filename)
    ? packReport[0].filename
    : path.join(artifacts, packReport[0].filename);
  assert.equal(fs.existsSync(tarball), true);
  timing.checkpoint("pack-second");
  const secondArtifacts = path.join(root, "artifacts-second");
  fs.mkdirSync(secondArtifacts);
  const secondPack = packageManagerCommand(
    "pnpm",
    ["pack", "--json", "--pack-destination", secondArtifacts],
    stageRoot,
    isolatedEnvironment(path.join(root, "second-pack-home")),
  );
  assert.equal(secondPack.status, 0, secondPack.stderr || secondPack.stdout);
  const secondTarball = path.join(secondArtifacts, path.basename(packReport[0].filename));
  assert.deepEqual(fs.readFileSync(secondTarball), fs.readFileSync(tarball));
  timing.checkpoint("package-verify");
  const verified = command(
    process.execPath,
    [path.join(repoRoot, "devops/build/verify-foundry-package.ts")],
    repoRoot,
    isolatedEnvironment(path.join(root, "verify-home")),
  );
  assert.equal(verified.status, 0, verified.stderr || verified.stdout);
  assert.equal(JSON.parse(verified.stdout).status, "passed");
  timing.checkpoint("archive-first");
  const packDriver = pathToFileURL(
    path.join(repoRoot, "devops/build/pack-foundry-package.ts"),
  ).href;
  const driverDestination = path.join(root, "pack driver 中文");
  const canonicalBytes = canonicalizeFoundryPackageArchive(fs.readFileSync(tarball));
  let publishedTarball = tarball;
  for (const attempt of ["first", "reuse"]) {
    if (attempt === "reuse") timing.checkpoint("archive-reuse");
    const archived = command(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { packFoundryPackage } from ${JSON.stringify(packDriver)}; const packed = packFoundryPackage(${JSON.stringify(driverDestination)}); process.stdout.write(packed.path);`,
      ],
      repoRoot,
      isolatedEnvironment(path.join(root, `archive-${attempt}-home`)),
    );
    assert.equal(archived.status, 0, archived.stderr || archived.stdout);
    publishedTarball = archived.stdout.trim();
    assert.deepEqual(fs.readFileSync(publishedTarball), canonicalBytes);
  }
  assert.equal(
    packReport[0].files.some(
      (file) =>
        file.path.endsWith(".map") ||
        (file.path.endsWith(".ts") && !file.path.endsWith(".d.ts")) ||
        /(?:^|\/)(?:test|\.github|\.agents|\.env|src\/cases|devops)(?:\/|\.|$)/iu.test(file.path),
    ),
    false,
  );

  timing.checkpoint("install-online");
  const sharedCache = path.join(root, "shared-npm-home");
  const firstProject = installConsumer(
    path.join(root, "first"),
    publishedTarball,
    sharedCache,
    false,
  );
  timing.checkpoint("install-offline");
  const secondProject = installConsumer(
    path.join(root, "second"),
    publishedTarball,
    sharedCache,
    true,
  );
  timing.checkpoint("installed-identity");
  const firstPackage = path.join(firstProject, "node_modules", "@tiangong-lca", "foundry");
  const secondPackage = path.join(secondProject, "node_modules", "@tiangong-lca", "foundry");
  installedRoots.push(firstPackage, secondPackage);
  const installedManifest = JSON.parse(
    fs.readFileSync(path.join(firstPackage, "package.json"), "utf8"),
  ) as Record<string, unknown>;
  for (const forbidden of [
    "scripts",
    "devDependencies",
    "packageManager",
    "lint-staged",
    "private",
  ])
    assert.equal(Object.hasOwn(installedManifest, forbidden), false, forbidden);
  const api = (await import(
    pathToFileURL(path.join(firstPackage, "package-dist/src/public-api.js")).href
  )) as {
    assertFoundryPackage: (root: string) => {
      package: { name: string; version: string };
      runtime: { supported_platforms: string[] };
    };
    assertFoundryPackageDescriptor: (value: unknown) => unknown;
  };
  assert.equal(api.assertFoundryPackage(firstPackage).package.name, "@tiangong-lca/foundry");
  assert.equal(api.assertFoundryPackage(secondPackage).package.version, sourcePackageVersion);
  const installedResolver = (await import(
    pathToFileURL(path.join(firstPackage, "package-dist/src/lib/foundry-runtime-utils.js")).href
  )) as {
    resolveInstalledTiangongLcaCliPackage: () => { packageVersion: string; binPath: string };
  };
  const installedCli = installedResolver.resolveInstalledTiangongLcaCliPackage();
  assert.equal(installedCli.packageVersion, expectedCliVersion);
  assert.ok(fs.statSync(installedCli.binPath).isFile());
  timing.checkpoint("managed-cache");
  await verifyManagedPackageCache(firstPackage, root);
  timing.checkpoint("managed-host");
  await verifyManagedPackageHost(
    firstPackage,
    root,
    process.env.FOUNDRY_QUALIFICATION_PUBLIC_TIDAS_BIN,
  );
  timing.checkpoint("api-import");
  const consumerModule = path.join(firstProject, "consumer.mjs");
  const apiWorkspace = path.join(root, "api workspace");
  fs.writeFileSync(
    consumerModule,
    `import { execFileSync } from 'node:child_process';\nimport * as foundry from '@tiangong-lca/foundry';\nconst cli = JSON.parse(execFileSync(process.execPath, [${JSON.stringify(installedCli.binPath)}, 'runtime', 'describe', '--json'], { encoding: 'utf8' }));\nconst doctor = foundry.createFoundryFacade({workspace:${JSON.stringify(apiWorkspace)}}).doctor();\nprocess.stdout.write(JSON.stringify({exports:Object.keys(foundry).sort(),cli:{name:cli.package.name,version:cli.package.version},doctor:doctor.status}));\n`,
  );
  const imported = command(
    process.execPath,
    [consumerModule],
    firstProject,
    isolatedEnvironment(path.join(root, "consumer-home")),
  );
  assert.equal(imported.status, 0, imported.stderr);
  const importedResult = JSON.parse(imported.stdout) as {
    exports: string[];
    cli: { name: string; version: string };
    doctor: string;
  };
  assert.deepEqual(importedResult.exports, [
    "FOUNDRY_AUTHORIZATION_INPUT_SCHEMA",
    "FOUNDRY_COMMAND_NEXT_ACTION_BINDING_SCHEMA",
    "FOUNDRY_INTERACTION_INPUT_SCHEMA",
    "FOUNDRY_INTERACTION_STATE_SCHEMA",
    "FOUNDRY_MIGRATED_WORKSPACE_SCHEMA",
    "FOUNDRY_MIGRATION_ACTIVATION_SCHEMA",
    "FOUNDRY_MIGRATION_ADOPTION_PLAN_SCHEMA",
    "FOUNDRY_MIGRATION_TRANSFER_PLAN_SCHEMA",
    "FOUNDRY_MIGRATION_TRANSFER_RECEIPT_SCHEMA",
    "FOUNDRY_OPERATION_RESULT_SCHEMA",
    "FOUNDRY_PACKAGE_DESCRIPTOR_SCHEMA",
    "FOUNDRY_QUALITY_REVIEW_INPUT_SCHEMA",
    "FOUNDRY_RUNTIME_SELECTION_SCHEMA",
    "FOUNDRY_SEMANTIC_INPUT_SCHEMA",
    "FOUNDRY_TASK_START_SPEC_SCHEMA",
    "FOUNDRY_WORKSPACE_MIGRATION_PLAN_SCHEMA",
    "FoundryPackageError",
    "assertFoundryOperationResult",
    "assertFoundryPackage",
    "assertFoundryPackageDescriptor",
    "commandNextActionBindingSha256",
    "createFoundryFacade",
    "createFoundryRuntimeAdoptionQualification",
    "createFoundryWorkspaceAccess",
    "exitCodeForFoundryOperationResult",
    "foundryOperationPermissionStates",
    "foundryOperationStatuses",
    "foundryPublicOperations",
    "parseFoundryTaskStartSpec",
    "runFoundryPublicCommand",
  ]);
  assert.deepEqual(importedResult.cli, { name: "@tiangong-lca/cli", version: expectedCliVersion });
  assert.equal(importedResult.doctor, "ready");

  timing.checkpoint("declarations");
  const typeSource = path.join(firstProject, "consumer.ts");
  fs.writeFileSync(
    typeSource,
    "import { createFoundryFacade, type FoundryOperationResult } from '@tiangong-lca/foundry';\nconst facade = createFoundryFacade({ workspace: '/tmp/example' });\nconst result: FoundryOperationResult = facade.doctor();\nvoid result;\n",
  );
  const typeConfig = path.join(firstProject, "tsconfig.json");
  fs.writeFileSync(
    typeConfig,
    JSON.stringify({
      compilerOptions: {
        target: "ES2024",
        lib: ["ES2024"],
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ["node"],
        typeRoots: [path.join(repoRoot, "node_modules/@types")],
      },
      files: [typeSource],
    }),
  );
  const typed = command(
    process.execPath,
    [path.join(repoRoot, "node_modules/typescript/bin/tsc"), "-p", typeConfig],
    firstProject,
    isolatedEnvironment(path.join(root, "type-home")),
  );
  assert.equal(typed.status, 0, typed.stderr || typed.stdout);

  timing.checkpoint("readonly-facade");
  const before = packageFiles(firstPackage);
  setReadOnly(firstPackage);
  const entry = path.join(firstPackage, "package-dist/src/package-entry.js");
  const cwd = path.join(root, "unrelated 中文 cwd");
  const workspace = path.join(root, "用户 workspace");
  fs.mkdirSync(cwd, { recursive: true });
  const initialized = runFacade(
    entry,
    cwd,
    ["workspace", "init", "--workspace", workspace, "--json"],
    0,
  );
  assert.equal(initialized.operation, "workspace.init");
  const doctor = runFacade(entry, cwd, ["doctor", "--workspace", workspace, "--json"], 0);
  assert.equal(doctor.status, "ready");
  const input = path.join(root, "flow.jsonl");
  const spec = path.join(root, "task.json");
  fs.writeFileSync(input, '{"flowDataSet":{}}\n');
  fs.writeFileSync(
    spec,
    `${JSON.stringify({
      schema: "tiangong-foundry.task-start.v1",
      request_id: "package-case",
      actor_id: "package-consumer",
      lane: "external-dataset-curated-import",
      profile_id: "generic",
      target_entities: ["flow"],
      sources: [{ path: input }],
      seed: null,
      account_intent: null,
      preparation: {
        operation: "dataset-curation-cleanup",
        type: "flow",
        input,
        source_input: null,
        output_directory: "outputs/cleanup",
      },
      brief: {
        original_request: "Review this local flow sample and ask when a unit is missing.",
        goal: "Keep the selected unit and its source clear before authoring.",
        intended_use: "Offline installed-package check.",
        scope: "One incomplete flow sample.",
        deliverables: ["A traceable partial decision recap."],
        user_constraints: ["Do not infer scientific values or write to the platform."],
        ai_assumptions: [],
      },
    })}\n`,
  );
  const started = runFacade(
    entry,
    cwd,
    ["task", "start", "--workspace", workspace, "--spec", spec, "--json"],
    0,
  );
  const taskId = String(started.task_id);
  assert.match(taskId, /^task-[0-9a-f]{64}-r0001$/u);
  const selectedBrief = (started.artifacts as Array<Record<string, unknown>>).find(
    (artifact) => artifact.role === "task_brief",
  );
  assert.ok(
    selectedBrief && selectedBrief.kind === "inline",
    "the installed bin must project the task brief",
  );
  assert.equal(
    (selectedBrief.value as Record<string, unknown>).goal,
    "Keep the selected unit and its source clear before authoring.",
  );
  const taskArgs = ["--workspace", workspace, "--task", taskId, "--actor", "package-consumer"];
  const interactionInput = path.join(root, "interaction.json");
  const sourceSha256 = createHash("sha256").update(fs.readFileSync(input)).digest("hex");
  const submitInteraction = (expected: string | null, events: unknown[], expectedExit = 2) => {
    fs.writeFileSync(
      interactionInput,
      JSON.stringify({
        schema: "tiangong-foundry.interaction-input.v1",
        task_id: taskId,
        actor_id: "package-consumer",
        expected_state_sha256: expected,
        events,
      }),
    );
    return runFacade(
      entry,
      cwd,
      ["task", "resume", ...taskArgs, "--interaction-input", interactionInput, "--json"],
      expectedExit,
    );
  };
  const interactionArtifact = (result: Record<string, unknown>) => {
    const artifact = (result.artifacts as Array<Record<string, unknown>>).find(
      (item) => item.role === "current_interaction_state",
    );
    assert.ok(artifact && artifact.kind === "file");
    assert.equal(typeof artifact.path, "string");
    assert.equal(typeof artifact.sha256, "string");
    return artifact as { path: string; sha256: string };
  };
  const partialRecap = (result: Record<string, unknown>) => {
    const artifact = (result.artifacts as Array<Record<string, unknown>>).find(
      (item) => item.role === "decision_recap",
    );
    assert.ok(artifact && artifact.kind === "inline");
    const value = artifact.value as Record<string, unknown>;
    assert.equal(value.completion_proven, false);
    return value;
  };
  const asked = submitInteraction(null, [
    {
      kind: "question",
      id: "unit-choice",
      dataset_type: "flow",
      missing: "The selected flow sample has no unit.",
      impact: "Its quantity cannot be interpreted reliably.",
      recommendation: "Check the source or keep the unit unresolved.",
      ask: "What unit should be recorded for this sample?",
      choices: ["Provide a unit", "Investigate first"],
      evidence_sha256: [sourceSha256],
      supersedes: null,
    },
  ]);
  assert.equal(asked.status, "needs_input");
  assert.equal(
    asked.permissions && (asked.permissions as Record<string, unknown>).state,
    "not_required",
  );
  assert.ok(
    (asked.next_actions as Array<Record<string, unknown>>).some(
      (action) => action.kind === "human" && action.code === "answer_current_question",
    ),
  );
  const questionState = interactionArtifact(asked);
  assert.equal((partialRecap(asked).unresolved_questions as unknown[]).length, 1);
  const investigated = submitInteraction(questionState.sha256, [
    {
      kind: "answer",
      question_id: "unit-choice",
      decision_id: "investigate-unit",
      supersedes_decision_id: null,
      raw_answer: "I do not know; please investigate first.",
      adopted_decision: null,
      disposition: "investigate",
      evidence_sha256: [],
    },
  ]);
  assert.equal(investigated.status, "needs_input");
  assert.equal((partialRecap(investigated).unresolved_questions as unknown[]).length, 1);
  const investigatedState = interactionArtifact(investigated);
  const correctedAnswer = "For this test, I choose kg; keep it labeled as my choice.";
  const decided = submitInteraction(
    investigatedState.sha256,
    [
      {
        kind: "answer",
        question_id: "unit-choice",
        decision_id: "chosen-unit",
        supersedes_decision_id: "investigate-unit",
        raw_answer: correctedAnswer,
        adopted_decision: "Record the user-selected kg unit without treating it as source proof.",
        disposition: "decided",
        evidence_sha256: [],
      },
    ],
    0,
  );
  assert.equal(decided.status, "ready");
  assert.equal((decided.permissions as Record<string, unknown>).state, "not_required");
  const currentInteraction = interactionArtifact(decided);
  const history = JSON.parse(fs.readFileSync(currentInteraction.path, "utf8")) as {
    events: Array<Record<string, unknown>>;
  };
  assert.equal(history.events.length, 3);
  assert.equal(history.events[1]?.raw_answer, "I do not know; please investigate first.");
  assert.equal(history.events[2]?.raw_answer, correctedAnswer);
  assert.equal(history.events[2]?.supersedes_decision_id, "investigate-unit");
  const recap = partialRecap(decided);
  const choices = recap.user_decisions as Array<Record<string, unknown>>;
  assert.equal(choices.length, 1);
  assert.equal(choices[0]?.decision_id, "chosen-unit");
  assert.equal(choices[0]?.supersedes_decision_id, "investigate-unit");
  assert.equal(
    choices[0]?.raw_answer_sha256,
    createHash("sha256").update(correctedAnswer).digest("hex"),
  );
  assert.equal(JSON.stringify(recap).includes(correctedAnswer), false);
  const restarted = runFacade(entry, cwd, ["task", "status", ...taskArgs, "--json"], 0);
  assert.equal(interactionArtifact(restarted).sha256, currentInteraction.sha256);
  assert.equal(partialRecap(restarted).completion_proven, false);
  const status = runFacade(
    entry,
    cwd,
    [
      "task",
      "status",
      "--workspace",
      workspace,
      "--task",
      taskId,
      "--actor",
      "package-consumer",
      "--json",
    ],
    0,
  );
  assert.equal(status.status, "ready");
  const resumed = runFacade(
    entry,
    cwd,
    [
      "task",
      "resume",
      "--workspace",
      workspace,
      "--task",
      taskId,
      "--actor",
      "package-consumer",
      "--json",
    ],
    0,
  );
  assert.equal(resumed.status, "ready");
  const migration = runFacade(
    entry,
    cwd,
    ["workspace", "migrate", "--workspace", workspace, "--dry-run", "--json"],
    0,
  );
  assert.equal(migration.operation, "workspace.migrate");
  const internal = runFacade(entry, cwd, ["profiles-list", "--workspace", workspace, "--json"], 2);
  assert.equal(internal.operation, "unknown");
  assert.deepEqual(packageFiles(firstPackage), before);

  timing.checkpoint("source-equivalence");
  const sourceWorkspace = path.join(root, "source workspace");
  const source = runFacade(
    path.join(repoRoot, "src/package-entry.ts"),
    cwd,
    ["workspace", "init", "--workspace", sourceWorkspace, "--json"],
    0,
  );
  assert.deepEqual(
    [source.schema, source.operation, source.status],
    [initialized.schema, initialized.operation, initialized.status],
  );

  timing.checkpoint("tamper-rejection");
  const tampered = path.join(root, "tampered-package");
  fs.cpSync(firstPackage, tampered, { recursive: true });
  restoreWritable(tampered);
  fs.appendFileSync(path.join(tampered, "README.md"), "changed\n");
  assert.throws(
    () => api.assertFoundryPackage(tampered),
    (error: unknown) =>
      Boolean(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "package_file_changed",
      ),
  );
  fs.copyFileSync(path.join(firstPackage, "README.md"), path.join(tampered, "README.md"));
  fs.writeFileSync(path.join(tampered, "unexpected.txt"), "extra\n");
  assert.throws(
    () => api.assertFoundryPackage(tampered),
    (error: unknown) =>
      Boolean(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "package_file_set_changed",
      ),
  );
  fs.unlinkSync(path.join(tampered, "unexpected.txt"));
  const tamperedManifest = JSON.parse(fs.readFileSync(path.join(tampered, "package.json"), "utf8"));
  tamperedManifest.scripts = { postinstall: "must-never-run" };
  fs.writeFileSync(path.join(tampered, "package.json"), JSON.stringify(tamperedManifest));
  assert.throws(
    () => api.assertFoundryPackage(tampered),
    (error: unknown) =>
      Boolean(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "package_manifest_changed",
      ),
  );
  fs.copyFileSync(path.join(firstPackage, "package.json"), path.join(tampered, "package.json"));
  if (process.platform !== "win32") {
    fs.symlinkSync("README.md", path.join(tampered, "linked-readme"));
    assert.throws(
      () => api.assertFoundryPackage(tampered),
      (error: unknown) =>
        Boolean(
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "package_file_invalid",
        ),
    );
    fs.unlinkSync(path.join(tampered, "linked-readme"));
    fs.symlinkSync(root, path.join(tampered, "node_modules"));
    assert.throws(
      () => api.assertFoundryPackage(tampered),
      (error: unknown) =>
        Boolean(
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "package_file_invalid",
        ),
    );
    fs.unlinkSync(path.join(tampered, "node_modules"));
  }
  const descriptor = JSON.parse(
    fs.readFileSync(
      path.join(firstPackage, "package-dist/assets/foundry-package-descriptor.json"),
      "utf8",
    ),
  );
  assert.throws(() =>
    api.assertFoundryPackageDescriptor({
      ...descriptor,
      runtime: {
        ...descriptor.runtime,
        supported_platforms: [...descriptor.runtime.supported_platforms, "darwin-x64"],
      },
    }),
  );

  timing.checkpoint("missing-cli");
  const orphan = path.join(root, "orphan-foundry");
  fs.cpSync(firstPackage, orphan, { recursive: true });
  restoreWritable(orphan);
  const orphanWorkspace = path.join(root, "orphan-workspace");
  const orphanInit = command(
    process.execPath,
    [
      path.join(orphan, "package-dist/src/package-entry.js"),
      "workspace",
      "init",
      "--workspace",
      orphanWorkspace,
      "--json",
    ],
    root,
    isolatedEnvironment(path.join(root, "orphan-home")),
  );
  assert.equal(orphanInit.status, 0, orphanInit.stderr);
  assert.equal(fs.existsSync(orphanWorkspace), true);
  const forbiddenWorkspace = path.join(root, "must-not-exist");
  const absentCli = command(
    process.execPath,
    [
      path.join(orphan, "package-dist/src/package-entry.js"),
      "doctor",
      "--workspace",
      forbiddenWorkspace,
      "--json",
    ],
    root,
    isolatedEnvironment(path.join(root, "orphan-home")),
  );
  assert.equal(absentCli.status, 0, absentCli.stderr);
  assert.equal(fs.existsSync(forbiddenWorkspace), false);
  const absentDoctor = JSON.parse(absentCli.stdout) as {
    runtime_identity?: { qualification?: { status?: string } };
    next_actions?: Array<{ code?: string }>;
  };
  assert.equal(absentDoctor.runtime_identity?.qualification?.status, "required");
  assert.ok(
    absentDoctor.next_actions?.some((action) => action.code === "provide_qualified_runtime"),
  );
  const tarballSha256 = createHash("sha256")
    .update(fs.readFileSync(publishedTarball))
    .digest("hex");
  assert.match(tarballSha256, /^[0-9a-f]{64}$/u);
});
