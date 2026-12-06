import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "..", "..");
const typedPath = path.join(repoRoot, "src/commands/post-authoring-finalize.ts");
const ownerPath = path.join(repoRoot, "src/lib/finalize-owners/post-authoring.ts");
const legacyPath = path.join(repoRoot, "src/commands/post-authoring-finalize.mjs");

function implementationSource(): string {
  return fs.readFileSync(ownerPath, "utf8");
}

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

test("post-authoring finalize help retains exact stage, type, and byte contract", () => {
  const result = spawnSync(
    process.execPath,
    ["test/fixtures/run-internal-stage.ts", "dataset-post-authoring-finalize", "--help"],
    { cwd: repoRoot, encoding: null },
  );
  assert.equal(result.status, 0);
  assert.equal(result.stderr.length, 0);
  assert.equal(result.stdout.length, 5662);
  assert.equal(
    createHash("sha256").update(result.stdout).digest("hex"),
    "c7b46b053b067f808847dcb138533de5355699fa983b2b276a64bd2960064369",
  );
  const help = JSON.parse(result.stdout.toString()) as Record<string, unknown>;
  assert.deepEqual(help.supported_types, [
    "contact",
    "source",
    "support",
    "process",
    "flow",
    "lifecyclemodel",
  ]);
  assert.equal(help.remote_write_mode, "read-only");
  const cleanup = (help.stage_pipeline as Array<Record<string, unknown>>).find(
    (stage) => stage.stage === "rewrite_and_cleanup",
  );
  assert.ok(cleanup);
  assert.ok(
    (cleanup.inputs as string[]).includes("selected read-only Process validation references"),
  );
  assert.deepEqual(cleanup.outputs, ["rewritten rows", "cleaned rows", "rewrite reports"]);
});

test("post-authoring finalize preserves rewrite, evidence, gate, manifest, and handoff order", () => {
  const source = implementationSource();
  const runnerSource = source.slice(source.indexOf("function* finalizeStages"));
  const orderedStages = [
    "applyIdentityReferenceRewrites({",
    "externalizeUnresolvedProcessFlowExchanges({",
    "applySourceContactRewrites({",
    "applyCanonicalSupportRewrites({",
    "runDatasetCurationCleanup({",
    "runFinalizeIdentityPreflightStage(identityRequest)",
    "runFinalizeAutoCurationQueue({",
    "runTidasRowsValidation({",
    "runTiangongJsonStage(`${datasetType}_qa`",
    'runTiangongJsonStage("location_audit"',
    "runDatasetCurationGate({",
    "runTiangongJsonStage(dryRunStageName",
    "runDatasetMutationManifest({",
    "runDatasetCommitHandoffPlan({",
  ];
  let previous = -1;
  for (const token of orderedStages) {
    const index = runnerSource.indexOf(token);
    assert.ok(index > previous, token);
    previous = index;
  }
  const ownerContractSurface = [
    source,
    readRepoFile("src/lib/finalize-owners/post-authoring-report-counts.ts"),
    readRepoFile("src/lib/finalize-owners/post-authoring-support-rewrites.ts"),
    readRepoFile("src/lib/finalize-owners/post-authoring-reports.ts"),
  ].join("\n");
  for (const contract of [
    "source_reference_rewrites",
    "identity_reference_rewrites",
    "verifiedReferenceLedgerFiles",
    "canonical_unit_group_reference_keys",
    "source_contact_support_finalize",
    "canonical_support_blockers",
    "location_audit_blockers",
    "full_context_scope_blockers",
    "mutation_manifest_blockers",
    "commit_handoff_blockers",
    "final_rows",
    "patch_evidence",
  ]) {
    assert.match(ownerContractSurface, new RegExp(contract, "u"));
  }
  assert.match(source, /remote_write_mode:\s*"read-only"/u);
  assert.match(source, /This command never commits rows/u);
  assert.doesNotMatch(source, /spawnSync|execSync|execFileSync|shell:\s*true/u);
});

test("source/contact support finalize waits for parent cleanup and owns its output path", () => {
  const source = implementationSource();
  const runnerSource = source.slice(source.indexOf("function* finalizeStages"));
  assert.ok(
    runnerSource.indexOf('timeStage("curation_cleanup"') <
      runnerSource.indexOf("sourceContactSupportFinalize = timeStage("),
  );
  const nestedCall = source.slice(
    source.indexOf("const finalizeSourceContactSupport"),
    source.indexOf("const canonicalSupportRewriteStage"),
  );
  for (const alias of ["cleanedRowsFile", "cleanedRows", "outFile", "out"]) {
    assert.match(nestedCall, new RegExp(`${alias}: null`, "u"), alias);
  }
});

test("post-authoring finalize owner exists only as zero-escape native TypeScript", () => {
  assert.equal(fs.existsSync(typedPath), true);
  assert.equal(fs.existsSync(legacyPath), false);
  assert.equal(
    fs.readFileSync(typedPath, "utf8").trim(),
    'export { createPostAuthoringFinalizeCommands } from "../lib/finalize-owners/post-authoring.ts";',
  );
  const source = fs.readFileSync(ownerPath, "utf8");
  assert.doesNotMatch(source, /\bas\s+any\b|:\s*any\b|\bany\s*\[\]|<\s*any\b|,\s*any\s*>/u);
  assert.doesNotMatch(source, /@ts-(?:no)?check|@ts-ignore/u);
  assert.deepEqual(
    [...source.matchAll(/export function\s+([A-Za-z0-9_]+)/gu)].map((match) => match[1]),
    ["createPostAuthoringFinalizeCommands"],
  );
});

test("post-authoring finalize consumers and metadata target the typed owner", () => {
  for (const consumer of ["src/dev-cli.ts", "src/lib/foundry-command-metadata.ts"]) {
    const source = readRepoFile(consumer);
    assert.match(
      source,
      /(?:commands\/|scripts\/commands\/)post-authoring-finalize\.ts/u,
      consumer,
    );
    assert.doesNotMatch(
      source,
      /(?:commands\/|scripts\/commands\/)post-authoring-finalize\.mjs/u,
      consumer,
    );
  }
});
