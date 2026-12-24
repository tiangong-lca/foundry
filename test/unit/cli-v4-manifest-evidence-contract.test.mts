import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  contactPayload,
  validateCommit,
  validateDryRun,
} from "../../src/cases/production-contact-draft-reports.ts";
import { createFoundryApplication } from "../../src/dev-cli.ts";
import { executeHandoff } from "../../src/lib/bafu-orchestration/process-handoff.ts";
import { createLibraryBatchRuntimeHelpers } from "../../src/lib/batch-orchestration/library-batch-runtime-helpers.ts";
import { createLibraryBatchStageServices } from "../../src/lib/batch-orchestration/library-batch-stage-wiring.ts";
import { createBatchPostWriteHandoffService } from "../../src/lib/batch-orchestration/post-write-handoff.ts";
import {
  createAuthorizedReadyScopeMatcher,
  handoffCommitCandidatesForSpec,
  isFreshFileInsideDir,
  resolveFreshHandoffReportPath,
  snapshotDirectoryJsonFiles,
  snapshotHandoffReportPaths,
  snapshotSingleFile,
  snapshotStageOutputBeforeRun,
} from "../../src/lib/finalize-owners/handoff-report-freshness.ts";
import {
  attachDryRunReportFile,
  runRemoteVerifyFinalizeStageBody,
} from "../../src/lib/finalize-owners/post-authoring-reports.ts";
import { createPostAuthoringFinalizeCommands } from "../../src/lib/finalize-owners/post-authoring.ts";
import {
  validateCloseoutCommitReport,
  validateCloseoutVerifyReportHeader,
} from "../../src/lib/finalize-owners/post-write-commit-report.ts";
import { createPostWriteCloseoutCommands } from "../../src/lib/finalize-owners/post-write-closeout.ts";
import {
  reconcileUpstreamFinalRowsArtifacts,
  resolveVerifiedReadyScopeHandoffPlan,
} from "../../src/lib/finalize-owners/ready-scope-authority.ts";
import {
  TYPED_COMMIT_BOOL_FLAGS,
  TYPED_COMMIT_VALUE_FLAGS,
  extractOptionValues,
  isCanonicalCliToken,
  parseStrictTypedFlags,
} from "../../src/lib/finalize-owners/typed-cli-v4-ready-commit.ts";
import { assertReceiptBoundHandoffAccount } from "../../src/lib/production-case-policy.ts";
import { createReadyProcessScopeRunner } from "../../src/lib/library-orchestration/ready-process-scope-runner.ts";
import { unwrapStrictDatasetRow } from "../../src/lib/post-write-root-proof.ts";
import {
  buildRemovedV4RuntimeStage,
  detectRemovedV4BatchCommandWithInstalledCli,
  resolveEffectiveCommandCwd,
} from "../../src/lib/finalize-owners/typed-cli-v4-guard.ts";
import { createCliWrapperCommands } from "../../src/lib/finalize-owners/cli-wrappers.ts";
import {
  formatRedactedCommandDisplay,
  redactArgv,
  redactCredentialText,
  redactDiagnosticValue,
} from "../../src/lib/finalize-owners/secret-redaction.ts";
import {
  guardV4LegacyBatchStage,
  isValidSupabaseProjectRef,
  parseStrictCliStageArgs,
  resolveAuthoritativeExpectedOrigin,
  validateTypedV4MutationEnvelope,
} from "../../src/lib/finalize-owners/typed-cli-v4-envelope.ts";
import {
  snapshotVerifyReportBeforeRun,
  verifyReadyScopeReadbackEvidence,
  verifyReadyScopeStageResult,
} from "../../src/lib/finalize-owners/typed-cli-v4-handoff-guard.ts";
import {
  acceptTraceHashOnlyRemoteVerificationMismatch,
  normalizeAllowedTraceHashDifference,
} from "../../src/lib/remote-verification-accepted-diff.ts";
import {
  collectPayloadReferenceOccurrences,
  validateTypedDryRunEvidence,
} from "../../src/lib/import-curation/internal/workflow-evidence-primitives.ts";
import {
  TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
  runTypedV4VerifyRemoteStage,
} from "../../src/lib/finalize-owners/typed-cli-v4-remote-verify.ts";
import {
  TYPED_CLI_V4_DRY_RUN_SCHEMA,
  assertQualifiedHandoffCommandSpecs,
  commandSpecArtifactsMatch,
  detectRemovedV4BatchCommand,
  detectRemovedV4BatchCommandWithPrefix,
  runTypedV4DryRunStage,
  validateTypedV4GetEnvelope,
} from "../../src/lib/finalize-owners/typed-cli-v4-stage.ts";
import { createFoundryCommandSpec } from "../../src/lib/foundry-command-spec.ts";
import { buildEdgeSupportPlan } from "../../src/lib/foundry-edge-support-plan.ts";
import { captureFoundryInput } from "../../src/lib/foundry-runtime-context.ts";
import {
  createFoundryRuntimeUtils,
  resolveInstalledTiangongLcaCliPackage,
  resolveTiangongLcaCliRuntimeCommand,
} from "../../src/lib/foundry-runtime-utils.ts";
import { createReadyScopeCommandExecutor } from "../../src/lib/library-orchestration/ready-scope-command.ts";
import { createQualifiedRetainedLegacyCliStub } from "../fixtures/retained-cli-stub.ts";
import { buildEvidenceScopeBlockers } from "../../src/lib/import-curation/internal/workflow-evidence-scope.ts";
import { buildReferenceClosureBlockers } from "../../src/lib/import-curation/internal/workflow-reference-closure.ts";
import { runDatasetMutationManifest } from "../../src/lib/import-curation/mutation-manifest.ts";
import { canonicalPayloadSha256 } from "../../src/lib/post-write-root-proof.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const installedCli = resolveInstalledTiangongLcaCliPackage();
const TEST_ENV = "https://qgzvkongdjqiiamzbbts.supabase.co";
const USER_ID = "c536ee37-64ab-427b-b7e3-4e2bb4fdffb7";

function sourceDoc(id: string, version: string, extra: Record<string, unknown> = {}) {
  return {
    sourceDataSet: {
      sourceInformation: { dataSetInformation: { "common:UUID": id, ...extra } },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": version },
      },
    },
  };
}

function getFoundEnvelope(
  type: string,
  id: string,
  requestedVersion: string,
  subjectVersion: string,
  stateCode: number | null,
  owner: string | null,
  content: Record<string, unknown>,
  environment = TEST_ENV,
  completeness: Record<string, unknown> = {
    returned: 1,
    hasMore: false,
    nextCursor: null,
    truncated: false,
  },
) {
  const subject = { type, id, version: subjectVersion, owner, stateCode };
  return {
    exitCode: 0,
    stderr: "",
    report: {
      schemaVersion: 1,
      operation: `dataset ${type} get`,
      status: "completed",
      outcome: "dataset_read",
      error: null,
      context: {
        environment,
        subjects: [subject],
        effectiveInput: { type, action: "get", id, version: requestedVersion, limit: 1 },
      },
      completeness,
      data: {
        subject,
        content,
      },
    },
  };
}

test("mutation manifest passes a complete control fixture and blocks foreign roots/refs, conflicting checks, stripped failures, and env overrides", async (t) => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "foundry-v4-manifest-security-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const contactId = "11111111-2222-4333-8444-555555555555";
  const ownerRefId = "22222222-3333-4444-8555-666666666666";
  const formatSourceId = "a97a0155-0234-4b87-b4ce-a45da52f2a40";
  const row = contactPayload(contactId, new Date("2026-08-25T12:36:00.000Z"), {
    id: ownerRefId,
    version: "00.00.001",
  });
  const rowsFile = path.join(root, "contacts.jsonl");
  fs.writeFileSync(rowsFile, `${JSON.stringify(row)}\n`);
  const rowsSha = createHash("sha256").update(fs.readFileSync(rowsFile)).digest("hex");

  const schemaPath = path.join(root, "schema.json");
  fs.writeFileSync(
    schemaPath,
    JSON.stringify({
      input_path: rowsFile,
      rows: [{ index: 0, id: contactId, version: "00.00.001", status: "valid" }],
    }),
  );
  const cleanupPath = path.join(root, "cleanup.json");
  fs.writeFileSync(
    cleanupPath,
    JSON.stringify({ status: "completed", rows_file: rowsFile, cleaned_rows_file: rowsFile }),
  );
  const progressPath = path.join(root, "progress.jsonl");
  const failuresPath = path.join(root, "failures.jsonl");
  fs.writeFileSync(
    progressPath,
    `${JSON.stringify({
      row_index: 0,
      id: contactId,
      version: "00.00.001",
      type: "contact",
      table: "contacts",
      payload_sha256: canonicalPayloadSha256(row),
      status: "prepared",
      operation: "save_draft_prepared",
    })}\n`,
  );
  fs.writeFileSync(failuresPath, "");
  const dryRunPath = path.join(root, "dry-run.json");
  const validDryRun = {
    schema: TYPED_CLI_V4_DRY_RUN_SCHEMA,
    status: "completed",
    mode: "dry_run",
    dry_run: true,
    commit: false,
    input_path: rowsFile,
    input_sha256: rowsSha,
    counts: { selected: 1, prepared: 1, executed: 0, failed: 0 },
    files: { progress_jsonl: progressPath, failures_jsonl: failuresPath },
  };
  fs.writeFileSync(dryRunPath, JSON.stringify(validDryRun));

  const validChecks = [
    {
      row_index: 0,
      role: "root",
      table: "contacts",
      id: contactId,
      version: "00.00.001",
      path: "/contactDataSet",
      status: "ok",
      exact_version: null,
      latest_version: null,
    },
    {
      row_index: 0,
      role: "reference",
      table: "contacts",
      id: ownerRefId,
      version: "00.00.001",
      status: "ok",
      exact_version: "00.00.001",
      latest_version: "00.00.001",
      remote_state_code: 100,
      remote_user_id: null,
    },
    {
      row_index: 0,
      role: "reference",
      table: "sources",
      id: formatSourceId,
      version: "03.00.003",
      status: "ok",
      exact_version: "03.00.003",
      latest_version: "03.00.003",
      remote_state_code: 100,
      remote_user_id: null,
    },
  ];
  const validChecksPath = path.join(root, "valid-checks.jsonl");
  fs.writeFileSync(validChecksPath, validChecks.map((c) => JSON.stringify(c)).join("\n") + "\n");
  const validVerifyPath = path.join(root, "valid-verify.json");
  const validVerifyDoc = {
    schema: TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
    status: "passed_remote_verification",
    root_policy: "candidate",
    compare_root_payload: false,
    environment: TEST_ENV,
    target_user_id: USER_ID,
    input_path: rowsFile,
    input_sha256: rowsSha,
    counts: { rows: 1, blockers: 0, root_payload_mismatches: 0 },
    blockers: [],
    files: { checks: validChecksPath },
  };
  fs.writeFileSync(validVerifyPath, JSON.stringify(validVerifyDoc));

  const runManifest = (
    name: string,
    overrides: {
      dryRun?: Record<string, unknown>;
      verify?: Record<string, unknown>;
      checks?: Record<string, unknown>[];
      expectedEnvironment?: string;
      targetUserId?: string;
      rootPolicy?: string;
      trustedContext?: NonNullable<
        Parameters<typeof runDatasetMutationManifest>[0]
      >["trustedContext"];
    } = {},
  ) => {
    const subDir = path.join(root, name);
    fs.mkdirSync(subDir, { recursive: true });
    let dPath = dryRunPath;
    if (overrides.dryRun) {
      dPath = path.join(subDir, "dry-run.json");
      fs.writeFileSync(dPath, JSON.stringify(overrides.dryRun));
    }
    let cPath = validChecksPath;
    if (overrides.checks) {
      cPath = path.join(subDir, "checks.jsonl");
      fs.writeFileSync(cPath, overrides.checks.map((c) => JSON.stringify(c)).join("\n") + "\n");
    }
    let vPath = validVerifyPath;
    if (overrides.verify || overrides.checks) {
      vPath = path.join(subDir, "verify.json");
      const doc = {
        ...validVerifyDoc,
        ...(overrides.verify ?? {}),
        files: { checks: cPath },
      };
      fs.writeFileSync(vPath, JSON.stringify(doc));
    }
    return runDatasetMutationManifest({
      repoRoot: root,
      options: {
        type: "contact",
        rowsFile,
        schemaReport: schemaPath,
        cleanupReport: cleanupPath,
        dryRunReport: dPath,
        remoteVerifyReport: vPath,
        targetUserId: overrides.targetUserId ?? USER_ID,
        ...(overrides.rootPolicy ? { rootPolicy: overrides.rootPolicy } : {}),
        ...(overrides.expectedEnvironment
          ? { expectedEnvironment: overrides.expectedEnvironment }
          : {}),
        outDir: path.join(subDir, "out"),
      },
      ...(overrides.trustedContext ? { trustedContext: overrides.trustedContext } : {}),
    }) as { status: string; evidence: { scope_blockers: Array<{ code: string }> } };
  };

  // Passing control fixture proves negative assertions fail ONLY because of the injected defect
  const control = runManifest("control");
  assert.equal(control.status, "ready_for_remote_write", JSON.stringify(control.evidence));
  assert.deepEqual(control.evidence.scope_blockers, []);

  // Negative cases against the passing control
  const foreignRef = runManifest("foreign-ref", {
    checks: [
      validChecks[0],
      { ...validChecks[1], remote_state_code: 0, remote_user_id: "other-user" },
      validChecks[2],
    ],
  });
  assert.equal(foreignRef.status, "blocked");
  assert.ok(foreignRef.evidence.scope_blockers.some((b) => b.code === "remote_verify_failed"));
  assert.ok(
    buildReferenceClosureBlockers({
      repoRoot: root,
      rows: [row],
      datasetType: "contact",
      targetUserId: USER_ID,
      remoteVerifyArtifact: {
        value: {
          ...validVerifyDoc,
          files: { checks: path.join(root, "foreign-ref", "checks.jsonl") },
        },
      },
    }).length > 0,
  );

  const foreignRoot = runManifest("foreign-root", {
    verify: { root_policy: "existing" },
    checks: [
      {
        ...validChecks[0],
        exact_version: "00.00.001",
        remote_state_code: 0,
        remote_user_id: "other-user",
      },
      validChecks[1],
      validChecks[2],
    ],
  });
  assert.equal(foreignRoot.status, "blocked");
  assert.ok(foreignRoot.evidence.scope_blockers.some((b) => b.code === "remote_verify_failed"));

  const nullVersionsRef = runManifest("null-versions-ref", {
    checks: [
      validChecks[0],
      { ...validChecks[1], exact_version: null, latest_version: null },
      validChecks[2],
    ],
  });
  assert.equal(nullVersionsRef.status, "blocked");
  assert.ok(nullVersionsRef.evidence.scope_blockers.some((b) => b.code === "remote_verify_failed"));

  const mismatchCount = runManifest("mismatch-count", {
    verify: { counts: { rows: 1, blockers: 0, root_payload_mismatches: 1 } },
  });
  assert.equal(mismatchCount.status, "blocked");
  assert.ok(mismatchCount.evidence.scope_blockers.some((b) => b.code === "remote_verify_failed"));

  const inlineVsDiskConflict = runManifest("inline-disk-conflict", {
    verify: { checks: validChecks },
    checks: [
      validChecks[0],
      { ...validChecks[1], remote_state_code: 0, remote_user_id: "other-user" },
      validChecks[2],
    ],
  });
  assert.equal(inlineVsDiskConflict.status, "blocked");
  assert.ok(
    inlineVsDiskConflict.evidence.scope_blockers.some((b) => b.code === "remote_verify_failed"),
  );

  const strippedDryRunFailed = runManifest("stripped-dryrun-failed", {
    dryRun: {
      status: "completed",
      input_path: rowsFile,
      counts: { selected: 1, prepared: 0, failed: 1 },
      files: { progress_jsonl: progressPath, failures_jsonl: failuresPath },
    },
  });
  assert.equal(strippedDryRunFailed.status, "blocked");
  assert.ok(
    strippedDryRunFailed.evidence.scope_blockers.some((b) => b.code === "dry_run_report_failed"),
  );

  const strippedBlockedVerify = runManifest("stripped-blocked-verify", {
    verify: {
      schema: undefined,
      status: "blocked_remote_verification",
      input_sha256: "0".repeat(64),
      counts: { rows: 1, blockers: 1 },
      blockers: [{ code: "missing_dataset" }],
    },
  });
  assert.equal(strippedBlockedVerify.status, "blocked");
  assert.ok(
    strippedBlockedVerify.evidence.scope_blockers.some(
      (b) => b.code === "remote_verify_input_sha_mismatch",
    ),
  );

  // Typed dry-run with counts.executed > 0 or stripped schema under typed evidence must block
  const executedDryRun = runManifest("typed-dryrun-executed", {
    dryRun: {
      schema: TYPED_CLI_V4_DRY_RUN_SCHEMA,
      status: "completed",
      mode: "dry_run",
      dry_run: true,
      commit: false,
      input_path: rowsFile,
      input_sha256: rowsSha,
      counts: { selected: 1, prepared: 1, executed: 1, failed: 0 },
      files: { progress_jsonl: progressPath, failures_jsonl: failuresPath },
    },
  });
  assert.equal(executedDryRun.status, "blocked");
  assert.ok(executedDryRun.evidence.scope_blockers.some((b) => b.code === "dry_run_report_failed"));

  const strippedDryRunWithTypedVerify = runManifest("stripped-dryrun-with-typed-verify", {
    dryRun: {
      status: "completed",
      input_path: rowsFile,
      counts: { selected: 1, prepared: 1, failed: 0 },
      files: { progress_jsonl: progressPath, failures_jsonl: failuresPath },
    },
  });
  assert.equal(strippedDryRunWithTypedVerify.status, "blocked");
  assert.ok(
    strippedDryRunWithTypedVerify.evidence.scope_blockers.some(
      (b) => b.code === "dry_run_report_failed",
    ),
  );

  // Untrusted Edge-relabeling downgrade attack MUST block even when env vars are unset
  const untrustedEdgeRelabel = runManifest("untrusted-edge-relabel", {
    verify: {
      schema: "tiangong-foundry.edge-support-precommit.v1",
      status: "passed_remote_verification",
      input_path: rowsFile,
      environment: undefined,
      input_sha256: undefined,
      target_user_id: undefined,
      counts: { rows: 1, blockers: 0 },
      blockers: [],
    },
  });
  assert.equal(untrustedEdgeRelabel.status, "blocked");
  assert.ok(
    untrustedEdgeRelabel.evidence.scope_blockers.some((b) => b.code === "remote_verify_failed"),
  );

  // Simultaneous removal of BOTH dry-run and remote-verify schemas must STILL block through both direct manifest and standalone Dev-CLI dispatcher
  const bothSchemasRemoved = runManifest("both-schemas-removed", {
    dryRun: {
      status: "completed",
      input_path: rowsFile,
      counts: { selected: 1, prepared: 1, failed: 0 },
      files: { progress_jsonl: progressPath, failures_jsonl: failuresPath },
    },
    verify: {
      schema: undefined,
      status: "passed_remote_verification",
      input_path: rowsFile,
      input_sha256: undefined,
      environment: undefined,
      target_user_id: undefined,
      counts: { rows: 1, blockers: 0 },
      blockers: [],
    },
    checks: [
      { role: "root", table: "contacts", id: contactId, status: "ok" },
      { role: "reference", table: "contacts", id: ownerRefId, version: "00.00.001", status: "ok" },
      {
        role: "reference",
        table: "sources",
        id: formatSourceId,
        version: "03.00.003",
        status: "ok",
      },
    ],
  });
  assert.equal(bothSchemasRemoved.status, "blocked");
  assert.ok(
    bothSchemasRemoved.evidence.scope_blockers.some((b) => b.code === "dry_run_report_failed"),
  );
  assert.ok(
    bothSchemasRemoved.evidence.scope_blockers.some((b) => b.code === "remote_verify_failed"),
  );
  const standaloneApp = createFoundryApplication({ repoRoot });
  const standaloneStripped = (await standaloneApp.execute("dataset-mutation-manifest", {
    type: "contact",
    rowsFile,
    schemaReport: schemaPath,
    cleanupReport: cleanupPath,
    dryRunReport: path.join(root, "both-schemas-removed", "dry-run.json"),
    remoteVerifyReport: path.join(root, "both-schemas-removed", "verify.json"),
    targetUserId: USER_ID,
    outDir: path.join(root, "both-schemas-removed", "standalone-out"),
  })) as { status: string };
  assert.equal(standaloneStripped.status, "blocked");

  // Fabricated all-zero readback hashes and bare candidate root checks must block typed manifest
  const fabricatedReadbackHashes = runManifest("fabricated-readback-hashes", {
    verify: { compare_root_payload: true, root_policy: "existing" },
    rootPolicy: "existing",
    checks: [
      {
        ...validChecks[0],
        exact_version: "00.00.001",
        remote_state_code: 0,
        remote_user_id: USER_ID,
      },
      {
        role: "root",
        row_index: 0,
        table: "contacts",
        id: contactId,
        version: "00.00.001",
        exact_version: "00.00.001",
        path: "/contactDataSet#readback",
        status: "ok",
        remote_state_code: 0,
        remote_user_id: USER_ID,
        local_payload_sha256: "0".repeat(64),
        remote_payload_sha256: "0".repeat(64),
      },
      validChecks[1],
      validChecks[2],
    ],
  });
  assert.equal(fabricatedReadbackHashes.status, "blocked");
  assert.ok(
    fabricatedReadbackHashes.evidence.scope_blockers.some((b) => b.code === "remote_verify_failed"),
  );

  const bareCandidateRoot = runManifest("bare-candidate-root", {
    checks: [
      { role: "root", table: "contacts", id: contactId, status: "ok" },
      validChecks[1],
      validChecks[2],
    ],
  });
  assert.equal(bareCandidateRoot.status, "blocked");
  assert.ok(
    bareCandidateRoot.evidence.scope_blockers.some((b) => b.code === "remote_verify_failed"),
  );

  // Stale ownership reference claiming status="ok" with latest_version > exact_version must block, while referenceToPrecedingDataSetVersion is allowed
  const staleOkRef = runManifest("stale-ok-ref", {
    checks: [validChecks[0], { ...validChecks[1], latest_version: "99.99.999" }, validChecks[2]],
  });
  assert.equal(staleOkRef.status, "blocked");
  assert.ok(staleOkRef.evidence.scope_blockers.some((b) => b.code === "remote_verify_failed"));

  // Foreign public state-100 root on root_policy: existing must block even if report declares state_code: 100
  const publicRootAbuse = runManifest("public-root-abuse", {
    rootPolicy: "existing",
    verify: { root_policy: "existing", state_code: 100 },
    checks: [
      {
        ...validChecks[0],
        exact_version: "00.00.001",
        remote_state_code: 100,
        remote_user_id: "foreign-user",
      },
      validChecks[1],
      validChecks[2],
    ],
  });
  assert.equal(publicRootAbuse.status, "blocked");
  assert.ok(publicRootAbuse.evidence.scope_blockers.some((b) => b.code === "remote_verify_failed"));

  // FOUNDRY_VERIFIED_PROJECT_REF and FOUNDRY_VERIFIED_USER_ID beat caller options; trusted Edge support validates cryptographic plan SHA
  const prevVerifiedRef = process.env.FOUNDRY_VERIFIED_PROJECT_REF;
  const prevVerifiedUser = process.env.FOUNDRY_VERIFIED_USER_ID;
  process.env.FOUNDRY_VERIFIED_PROJECT_REF = "project-b";
  process.env.FOUNDRY_VERIFIED_USER_ID = USER_ID;
  try {
    const envConflict = runManifest("env-conflict", {
      verify: { environment: "https://project-a.supabase.co" },
      expectedEnvironment: "https://project-a.supabase.co",
    });
    assert.equal(envConflict.status, "blocked");
    assert.ok(
      envConflict.evidence.scope_blockers.some(
        (b) => b.code === "remote_verify_environment_mismatch",
      ),
    );

    const userConflict = runManifest("user-conflict", {
      targetUserId: "99999999-9999-4999-8999-999999999999",
    });
    assert.equal(userConflict.status, "blocked");
    assert.ok(
      userConflict.evidence.scope_blockers.some(
        (b) => b.code === "remote_verify_target_user_mismatch",
      ),
    );

    const edgePlan = buildEdgeSupportPlan(
      "contact",
      captureFoundryInput(rowsFile),
      { project_ref: "project-b", user_id: USER_ID },
      [row],
    );
    const edgeChecks = [
      {
        role: "reference",
        table: "contacts",
        id: ownerRefId,
        version: "00.00.001",
        status: "ok",
        remote_state_code: 0,
        remote_user_id: USER_ID,
        remote_payload_sha256: "a".repeat(64),
      },
      {
        role: "reference",
        table: "sources",
        id: formatSourceId,
        version: "03.00.003",
        status: "ok",
        remote_state_code: 100,
        remote_user_id: "00000000-0000-4000-8000-000000000001",
        remote_payload_sha256: "b".repeat(64),
      },
    ];
    const prevAmbientTarget = process.env.FOUNDRY_TARGET_USER_ID;
    const prevAmbientApiUrl = process.env.TIANGONG_LCA_API_BASE_URL;
    process.env.FOUNDRY_TARGET_USER_ID = "99999999-9999-4999-8999-999999999999";
    process.env.TIANGONG_LCA_API_BASE_URL = "https://unrelated-ambient.supabase.co/functions/v1";
    try {
      const edgeSupportOk = runManifest("edge-support-ok", {
        dryRun: {
          schema: "tiangong-foundry.edge-support-dry-run.v1",
          status: "completed_dataset_save_draft",
          mode: "dry_run",
          dry_run: true,
          commit: false,
          input_path: rowsFile,
          counts: { selected: 1, executed: 0, failed: 0 },
          files: { progress_jsonl: progressPath },
        },
        verify: {
          schema: "tiangong-foundry.edge-support-precommit.v1",
          status: "passed_remote_verification",
          input_path: rowsFile,
          edge_plan_sha256: edgePlan.sha256,
          environment: undefined,
          input_sha256: undefined,
          target_user_id: undefined,
          checks: edgeChecks,
          counts: { rows: 1, blockers: 0 },
          blockers: [],
        },
        checks: edgeChecks,
        trustedContext: {
          evidenceContract: "edge_support",
          executionEnvironment: {},
          verifiedProjectRef: "project-b",
          verifiedUserId: USER_ID,
          datasetType: "contact",
          validateEdgeSupportPrecommit: ({ rowsFile: rf, rows: rs, report, reportPath }) => {
            buildEdgeSupportPlan(
              "contact",
              captureFoundryInput(rf),
              { project_ref: "project-b", user_id: USER_ID },
              [...rs],
              { fact: captureFoundryInput(reportPath), report },
            );
          },
        },
      });
      assert.equal(
        edgeSupportOk.status,
        "ready_for_remote_write",
        JSON.stringify(edgeSupportOk.evidence),
      );
    } finally {
      if (prevAmbientTarget === undefined) delete process.env.FOUNDRY_TARGET_USER_ID;
      else process.env.FOUNDRY_TARGET_USER_ID = prevAmbientTarget;
      if (prevAmbientApiUrl === undefined) delete process.env.TIANGONG_LCA_API_BASE_URL;
      else process.env.TIANGONG_LCA_API_BASE_URL = prevAmbientApiUrl;
    }

    const edgeTamperedSha = runManifest("edge-tampered-sha", {
      dryRun: {
        schema: "tiangong-foundry.edge-support-dry-run.v1",
        status: "completed_dataset_save_draft",
        mode: "dry_run",
        dry_run: true,
        commit: false,
        input_path: rowsFile,
        counts: { selected: 1, executed: 0, failed: 0 },
        files: { progress_jsonl: progressPath },
      },
      verify: {
        schema: "tiangong-foundry.edge-support-precommit.v1",
        status: "passed_remote_verification",
        input_path: rowsFile,
        edge_plan_sha256: "0".repeat(64),
        checks: edgeChecks,
        counts: { rows: 1, blockers: 0 },
        blockers: [],
      },
      checks: edgeChecks,
      trustedContext: {
        evidenceContract: "edge_support",
        verifiedProjectRef: "project-b",
        verifiedUserId: USER_ID,
        datasetType: "contact",
        validateEdgeSupportPrecommit: ({ rowsFile: rf, rows: rs, report, reportPath }) => {
          buildEdgeSupportPlan(
            "contact",
            captureFoundryInput(rf),
            { project_ref: "project-b", user_id: USER_ID },
            [...rs],
            { fact: captureFoundryInput(reportPath), report },
          );
        },
      },
    });
    assert.equal(edgeTamperedSha.status, "blocked");
    assert.ok(
      edgeTamperedSha.evidence.scope_blockers.some((b) => b.code === "remote_verify_failed"),
    );
  } finally {
    if (prevVerifiedRef === undefined) delete process.env.FOUNDRY_VERIFIED_PROJECT_REF;
    else process.env.FOUNDRY_VERIFIED_PROJECT_REF = prevVerifiedRef;
    if (prevVerifiedUser === undefined) delete process.env.FOUNDRY_VERIFIED_USER_ID;
    else process.env.FOUNDRY_VERIFIED_USER_ID = prevVerifiedUser;
  }

  // Producer-to-consumer control: runTypedV4VerifyRemoteStage with --compare-root-payload feeds mutation manifest cleanly for both candidate and existing policies
  const ownerContactDoc = contactPayload(ownerRefId, new Date("2026-08-25T12:36:00.000Z"));
  const formatSourceDoc = sourceDoc(formatSourceId, "03.00.003");
  const realListRefs = (args: string[], cwd?: string) => {
    const child = spawnSync(process.execPath, [installedCli.binPath, ...args], {
      cwd,
      encoding: "utf8",
      shell: false,
    });
    return {
      exitCode: child.status ?? 1,
      stderr: child.stderr ?? "",
      report: JSON.parse(child.stdout) as Record<string, unknown>,
    };
  };
  for (const policy of ["candidate", "existing"] as const) {
    const verifyOut = path.join(root, `producer-compare-${policy}`);
    const stageRes = runTypedV4VerifyRemoteStage({
      stage: "remote_verify",
      argv: [
        "dataset",
        "verify-remote",
        "--input",
        rowsFile,
        "--out-dir",
        verifyOut,
        "--root-policy",
        policy,
        "--compare-root-payload",
        "--target-user-id",
        USER_ID,
        "--state-code",
        "0",
        "--json",
      ],
      cli: resolveTiangongLcaCliRuntimeCommand({}),
      localPath: (value) => path.resolve(root, String(value ?? "")),
      expectedEnvironment: TEST_ENV,
      runJsonCli: (args, _err, cwd) => {
        if (args[2] === "list-references") return realListRefs(args, cwd);
        if (args[2] === "get") {
          const id = args[args.indexOf("--id") + 1];
          const ver = args[args.indexOf("--version") + 1];
          if (id === contactId) {
            return getFoundEnvelope("contact", id, ver, "00.00.001", 0, USER_ID, row);
          }
          if (id === ownerRefId) {
            return getFoundEnvelope("contact", id, ver, "00.00.001", 0, USER_ID, ownerContactDoc);
          }
          return getFoundEnvelope("source", id, ver, "03.00.003", 100, null, formatSourceDoc);
        }
        return { exitCode: 1, stderr: "", report: {} };
      },
    });
    assert.ok(stageRes);
    assert.equal(stageRes.exit_code, 0, JSON.stringify(stageRes.report));
    assert.equal((stageRes.report as Record<string, unknown>).compare_root_payload, true, policy);
    const manifestRes = runDatasetMutationManifest({
      repoRoot: root,
      options: {
        type: "contact",
        rowsFile,
        schemaReport: schemaPath,
        cleanupReport: cleanupPath,
        dryRunReport: dryRunPath,
        remoteVerifyReport: String(stageRes.report_file),
        targetUserId: USER_ID,
        rootPolicy: policy,
        outDir: path.join(root, `producer-manifest-${policy}`),
      },
      trustedContext: {
        evidenceContract: "typed_v4",
        verifiedProjectRef: "qgzvkongdjqiiamzbbts",
        verifiedUserId: USER_ID,
        expectedRootPolicy: policy,
      },
    }) as { status: string; evidence: { scope_blockers: unknown[] } };
    assert.equal(
      manifestRes.status,
      "ready_for_remote_write",
      `${policy}: ${JSON.stringify(manifestRes.evidence)}`,
    );
  }

  // Externalized Foundry trace references under /common:other/tiangongfoundry:*trace* are ignored by typed verify-remote while formal references are still checked
  const traceRow = structuredClone(row) as Record<string, unknown>;
  const contactDataSet = traceRow.contactDataSet as Record<string, unknown>;
  contactDataSet["common:other"] = {
    "tiangongfoundry:unresolvedExchangeTrace": [
      {
        original_exchange: {
          referenceToFlowDataSet: {
            "@type": "flow data set",
            "@refObjectId": "88888888-8888-4888-8888-888888888888",
            "@version": "00.00.001",
          },
        },
      },
    ],
  };
  const traceRowsFile = path.join(root, "trace-contact.jsonl");
  fs.writeFileSync(traceRowsFile, `${JSON.stringify(traceRow)}\n`);
  const queriedIds: string[] = [];
  const traceVerify = runTypedV4VerifyRemoteStage({
    stage: "remote_verify",
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      traceRowsFile,
      "--out-dir",
      path.join(root, "trace-verify-out"),
      "--root-policy",
      "candidate",
      "--target-user-id",
      USER_ID,
      "--state-code",
      "0",
      "--json",
    ],
    cli: resolveTiangongLcaCliRuntimeCommand({}),
    localPath: (value) => path.resolve(root, String(value ?? "")),
    expectedEnvironment: TEST_ENV,
    runJsonCli: (args, _err, cwd) => {
      if (args[2] === "list-references") return realListRefs(args, cwd);
      const id = args[args.indexOf("--id") + 1];
      const ver = args[args.indexOf("--version") + 1];
      queriedIds.push(id);
      if (id === contactId) {
        return {
          exitCode: 1,
          stderr: "",
          report: {
            schemaVersion: 1,
            operation: "dataset contact get",
            status: "failed",
            outcome: "not_found_or_not_visible",
            data: {},
            context: {
              environment: TEST_ENV,
              effectiveInput: { type: "contact", action: "get", id, version: ver },
            },
            completeness: {
              returned: 0,
              total: 0,
              hasMore: false,
              nextCursor: null,
              truncated: false,
            },
            error: { category: "not_found_or_not_visible", code: "DATASET_NOT_FOUND" },
          },
        };
      }
      if (id === ownerRefId) {
        return getFoundEnvelope("contact", id, ver, "00.00.001", 0, USER_ID, ownerContactDoc);
      }
      return getFoundEnvelope("source", id, ver, "03.00.003", 100, null, formatSourceDoc);
    },
  });
  assert.ok(traceVerify);
  assert.equal(traceVerify.exit_code, 0, JSON.stringify(traceVerify.report));
  assert.equal(
    queriedIds.includes("88888888-8888-4888-8888-888888888888"),
    false,
    "externalized trace reference must not be queried as a live remote dependency",
  );
  assert.equal(queriedIds.includes(ownerRefId), true);
  assert.equal(queriedIds.includes(formatSourceId), true);
});

test("CLI 0.4.6 runtime overrides, launcher guards, handoff bindings, manifest evidence, and Edge contract boundaries", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foundry-v4-r8-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = resolveInstalledTiangongLcaCliPackage();

  // P1-1: relative TIANGONG_LCA_CLI_BIN=./node_modules/.bin/tiangong-lca from a nested cwd
  const origCwd = process.cwd();
  try {
    process.chdir(path.join(repoRoot, "src"));
    const relCli = resolveTiangongLcaCliRuntimeCommand({
      TIANGONG_LCA_CLI_BIN: "./node_modules/.bin/tiangong-lca",
    });
    assert.equal(relCli.package_version, installed.packageVersion);
  } finally {
    process.chdir(origCwd);
  }

  // P1-2: node --dns-result-order verbatim <installed-bin> and corepack pnpm exec tiangong-lca
  const guardOpts = {
    installedCli: {
      binPath: installed.binPath,
      packageRoot: installed.packageRoot,
      packageVersion: installed.packageVersion,
    },
    repoRoot,
    cwd: repoRoot,
    env: process.env,
  };
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      [
        process.execPath,
        "--dns-result-order",
        "verbatim",
        installed.binPath,
        "dataset",
        "verify-remote",
      ],
      guardOpts,
    ),
    "dataset verify-remote",
  );
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      [
        process.execPath,
        "--future-node-opt",
        "someval",
        installed.binPath,
        "dataset",
        "verify-remote",
      ],
      guardOpts,
    ),
    "dataset verify-remote",
  );
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      ["corepack", "pnpm", "exec", "tiangong-lca", "dataset", "verify-remote"],
      guardOpts,
    ),
    "dataset verify-remote",
  );
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      ["corepack", "pnpm@11.24.0", "exec", "tiangong-lca", "dataset", "verify-remote"],
      guardOpts,
    ),
    "dataset verify-remote",
  );
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      [process.execPath, "/tmp/pnpm.mjs", "exec", "tiangong-lca", "dataset", "verify-remote"],
      guardOpts,
    ),
    "dataset verify-remote",
  );
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      [
        "npm",
        "exec",
        "--package",
        "@tiangong-lca/cli",
        "--",
        "tiangong-lca",
        "dataset",
        "verify-remote",
      ],
      guardOpts,
    ),
    "unsupported_launcher_syntax",
  );
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      ["npm", "exec", "--", "tiangong-lca", "dataset", "verify-remote"],
      guardOpts,
    ),
    "dataset verify-remote",
  );
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(["tiangong-lca.js", "dataset", "verify-remote"], {
      ...guardOpts,
      env: {
        ...process.env,
        PATH: `${path.dirname(installed.binPath)}${path.delimiter}${process.env.PATH ?? ""}`,
      },
    }),
    "dataset verify-remote",
  );
  // pnpm -C <subdir> changes effective child cwd for relative --input paths
  const subDir = path.join(root, "sub");
  fs.mkdirSync(subDir, { recursive: true });
  const subRowsA = path.join(subDir, "rows-a.jsonl");
  fs.writeFileSync(subRowsA, '{"id":"sub-a"}\n');

  // P1-2 & P1-3: batch and BAFU dispatchers reject --input drift, missing --input, node value flags, and corepack pre-spawn
  const rowsA = path.join(root, "rows-a.jsonl");
  const rowsB = path.join(root, "rows-b.jsonl");
  fs.writeFileSync(rowsA, '{"id":"a"}\n');
  fs.writeFileSync(rowsB, '{"id":"b"}\n');
  const shaA = createHash("sha256").update(fs.readFileSync(rowsA)).digest("hex");
  const artifactA = {
    role: "final_rows",
    path: "rows-a.jsonl",
    bytes: fs.statSync(rowsA).size,
    sha256: shaA,
  };
  const makeSpec = (executable: string, argv: string[]) =>
    createFoundryCommandSpec({ executable, argv, binding: { artifacts: [artifactA] } });

  const badPairs: Array<[string, ReturnType<typeof makeSpec>, ReturnType<typeof makeSpec>]> = [
    [
      "pnpm-chdir-input-drift",
      makeSpec("pnpm", [
        "-C",
        "sub",
        "exec",
        "/legacy-cli",
        "dataset",
        "save-draft",
        "--input",
        "rows-a.jsonl",
      ]),
      makeSpec("/legacy-cli", ["dataset", "verify-remote", "--input", "rows-a.jsonl"]),
    ],
    [
      "input-drift",
      makeSpec("/legacy-cli", ["dataset", "save-draft", "--input", "rows-b.jsonl"]),
      makeSpec("/legacy-cli", ["dataset", "verify-remote", "--input", "rows-a.jsonl"]),
    ],
    [
      "missing-input",
      makeSpec("/legacy-cli", ["dataset", "save-draft"]),
      makeSpec("/legacy-cli", ["dataset", "verify-remote", "--input", "rows-a.jsonl"]),
    ],
    [
      "node-dns-order",
      makeSpec("/legacy-cli", ["dataset", "save-draft", "--input", "rows-a.jsonl"]),
      makeSpec(process.execPath, [
        "--dns-result-order",
        "verbatim",
        installed.binPath,
        "dataset",
        "verify-remote",
        "--input",
        "rows-a.jsonl",
      ]),
    ],
    [
      "corepack-pnpm",
      makeSpec("/legacy-cli", ["dataset", "save-draft", "--input", "rows-a.jsonl"]),
      makeSpec("corepack", [
        "pnpm",
        "-C",
        repoRoot,
        "exec",
        "tiangong-lca",
        "dataset",
        "verify-remote",
        "--input",
        rowsA,
      ]),
    ],
  ];

  for (const [label, commitSpec, verifySpec] of badPairs) {
    const planPath = path.join(root, `plan-${label}.json`);
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        status: "ready_for_explicit_commit",
        final_rows_artifact: artifactA,
        commands: { commit: commitSpec, post_write_verify: verifySpec },
        files: { expected_commit_report_dir: "out/c", expected_post_write_verify_dir: "out/v" },
      }),
    );
    let batchSpawned = false;
    const batchSvc = createBatchPostWriteHandoffService({
      processExecutable: process.execPath,
      foundryEntryPath: path.join(repoRoot, "src/dev-cli.ts"),
      repoRoot: root,
      environment: process.env,
      resolveRepoPath: (v) => (typeof v === "string" ? path.resolve(root, v) : null),
      repoRelative: (v) => (v ? path.relative(root, v) : null),
      fileExists: (v) => Boolean(v && fs.existsSync(v)),
      readJson: (v) => JSON.parse(fs.readFileSync(v, "utf8")),
      findFiles: () => [],
      joinPath: (...p) => path.join(...p),
      basename: (p) => path.basename(p),
      asText: (v) => (v == null ? "" : String(v).trim()),
      integerOption: () => 1,
      assertReceiptBoundHandoffAccount: () => undefined,
      assertCommandSpecBindsArtifact: (v) => v as ReturnType<typeof makeSpec>,
      assertCommandSpecArtifactsCurrent: (v) => v,
      runStage: async () => {
        batchSpawned = true;
        return { stage: "commit", exit_code: 0 };
      },
      sleep: async () => undefined,
      traceHashNormalizationAllowed: () => false,
      acceptTraceHashOnlyRemoteVerificationMismatch: () => ({ accepted: false }),
    });
    const batchRes = await batchSvc.execute({
      handoffPlanPath: planPath,
      ledgerDir: path.join(root, `ledger-${label}`),
      outDir: path.join(root, `out-${label}`),
      logDir: path.join(root, `logs-${label}`),
      label,
    });
    assert.equal(batchSpawned, false, `batch must not spawn for ${label}`);
    assert.equal(batchRes.status, "failed", label);
    assert.equal(batchRes.commit_dispatched, false, label);

    let bafuSpawned = false;
    const bafuRes = executeHandoff(
      {
        handoffPlanPath: planPath,
        ledgerDir: path.join(root, `bafu-ledger-${label}`),
        outDir: path.join(root, `bafu-out-${label}`),
        logDir: path.join(root, `bafu-logs-${label}`),
        label,
      },
      {
        processExecutable: process.execPath,
        foundryEntryPath: path.join(repoRoot, "src/dev-cli.ts"),
        repoRoot: root,
        environment: process.env,
        resolveRepoPath: (v) => (typeof v === "string" ? path.resolve(root, v) : null),
        repoRelative: (v) => (v ? path.relative(root, v) : ""),
        fileExists: (v) => Boolean(v && fs.existsSync(v)),
        readJson: (v) => JSON.parse(fs.readFileSync(v, "utf8")),
        textValue: (v) => (v == null ? "" : String(v).trim()),
        joinPath: (...p) => path.join(...p),
        basename: (p) => path.basename(p),
        listFilesRecursively: () => [],
        assertReceiptBoundHandoffAccount: () => undefined,
        assertCommandSpecBindsArtifact: (v) => v as ReturnType<typeof makeSpec>,
        assertCommandSpecArtifactsCurrent: () => undefined,
        runCommandSpecStage: () => {
          bafuSpawned = true;
          return { result: { status: 0 }, stdoutLog: "", stderrLog: "" };
        },
        runArgvStage: () => ({ result: { status: 0 }, stdoutLog: "", stderrLog: "" }),
        projectCommandStage: ({ stage }) => ({ stage, exit_code: 0 }),
        commandString: (a) => a.join(" "),
        retryAttempts: () => 1,
        retryDelayMs: () => 0,
        retryReason: () => null,
        sleep: () => undefined,
        traceHashNormalizationAllowed: () => false,
        acceptTraceHashOnlyRemoteVerificationMismatch: () => ({ accepted: false }),
      },
    );
    assert.equal(bafuSpawned, false, `BAFU must not spawn for ${label}`);
    assert.equal(bafuRes.status, "failed", label);
    assert.equal(bafuRes.commit_dispatched, false, label);
  }

  // P1-4, P2-1, P2-3: preceding-version forgery, tampered dry-run progress, and edge dry-run substitution
  const contactId = "11111111-2222-4333-8444-555555555555";
  const ownerRefId = "33333333-4444-4555-8666-777777777777";
  const formatSourceId = "a97a0155-0234-4b87-b4ce-a45da52f2a40";
  const row = contactPayload(contactId, new Date("2026-08-25T12:36:00.000Z"), {
    id: ownerRefId,
    version: "00.00.001",
  });
  const rowsFile = path.join(root, "contact.jsonl");
  fs.writeFileSync(rowsFile, `${JSON.stringify(row)}\n`);
  const rowsSha = createHash("sha256").update(fs.readFileSync(rowsFile)).digest("hex");
  const rowPayloadSha = canonicalPayloadSha256(row);
  const schemaPath = path.join(root, "schema.json");
  const cleanupPath = path.join(root, "cleanup.json");
  fs.writeFileSync(
    schemaPath,
    JSON.stringify({
      status: "completed",
      input_path: rowsFile,
      rows: [{ id: contactId, version: "00.00.001", valid: true, issues: [] }],
    }),
  );
  fs.writeFileSync(
    cleanupPath,
    JSON.stringify({ status: "completed", rows_file: rowsFile, cleaned_rows_file: rowsFile }),
  );
  const progressPath = path.join(root, "progress.jsonl");
  const failuresPath = path.join(root, "failures.jsonl");
  const validProgressEntry = {
    row_index: 0,
    id: contactId,
    version: "00.00.001",
    type: "contact",
    table: "contacts",
    payload_sha256: rowPayloadSha,
    status: "prepared",
    operation: "save_draft_prepared",
  };
  fs.writeFileSync(progressPath, `${JSON.stringify(validProgressEntry)}\n`);
  fs.writeFileSync(failuresPath, "");
  const dryRunPath = path.join(root, "dry-run.json");
  fs.writeFileSync(
    dryRunPath,
    JSON.stringify({
      schema: TYPED_CLI_V4_DRY_RUN_SCHEMA,
      status: "completed",
      mode: "dry_run",
      dry_run: true,
      commit: false,
      requested_type: "contact",
      input_path: rowsFile,
      input_sha256: rowsSha,
      counts: { selected: 1, prepared: 1, executed: 0, failed: 0 },
      files: { progress_jsonl: progressPath, failures_jsonl: failuresPath },
    }),
  );

  // P1-4: forged preceding version paths on stale ownership contact MUST block both manifest and reference closure
  for (const [label, forgedPath] of [
    ["substring-extra", "/referenceToPrecedingDataSetVersionExtra"],
    [
      "exact-forged-path",
      "/contactDataSet/administrativeInformation/publicationAndOwnership/common:referenceToPrecedingDataSetVersion",
    ],
  ] as const) {
    const forgedChecksPath = path.join(root, `forged-${label}.jsonl`);
    fs.writeFileSync(
      forgedChecksPath,
      [
        {
          row_index: 0,
          role: "root",
          table: "contacts",
          id: contactId,
          version: "00.00.001",
          path: "/contactDataSet",
          status: "ok",
          exact_version: null,
          latest_version: null,
        },
        {
          row_index: 0,
          role: "reference",
          table: "contacts",
          id: ownerRefId,
          version: "00.00.001",
          path: forgedPath,
          status: "ok",
          exact_version: "00.00.001",
          latest_version: "00.00.002",
          remote_state_code: 100,
          remote_user_id: null,
        },
        {
          row_index: 0,
          role: "reference",
          table: "sources",
          id: formatSourceId,
          version: "03.00.003",
          path: "/contactDataSet/administrativeInformation/dataEntryBy/common:referenceToDataSetFormat",
          status: "ok",
          exact_version: "03.00.003",
          latest_version: "03.00.003",
          remote_state_code: 100,
          remote_user_id: null,
        },
      ]
        .map((c) => JSON.stringify(c))
        .join("\n") + "\n",
    );
    const forgedVerifyPath = path.join(root, `forged-verify-${label}.json`);
    const forgedVerifyDoc = {
      schema: TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
      status: "passed_remote_verification",
      root_policy: "candidate",
      compare_root_payload: false,
      environment: TEST_ENV,
      target_user_id: USER_ID,
      input_path: rowsFile,
      input_sha256: rowsSha,
      counts: { rows: 1, blockers: 0, root_payload_mismatches: 0 },
      blockers: [],
      files: { checks: forgedChecksPath },
    };
    fs.writeFileSync(forgedVerifyPath, JSON.stringify(forgedVerifyDoc));
    const res = runDatasetMutationManifest({
      repoRoot: root,
      options: {
        type: "contact",
        rowsFile,
        schemaReport: schemaPath,
        cleanupReport: cleanupPath,
        dryRunReport: dryRunPath,
        remoteVerifyReport: forgedVerifyPath,
        targetUserId: USER_ID,
        outDir: path.join(root, `out-forged-${label}`),
      },
      trustedContext: {
        evidenceContract: "typed_v4",
        verifiedProjectRef: "qgzvkongdjqiiamzbbts",
        verifiedUserId: USER_ID,
      },
    }) as { status: string; evidence: { scope_blockers: Array<{ code: string }> } };
    assert.equal(res.status, "blocked", label);
    assert.ok(
      res.evidence.scope_blockers.some((b) => b.code === "remote_verify_failed"),
      label,
    );
    assert.ok(
      buildReferenceClosureBlockers({
        repoRoot: root,
        rows: [row],
        datasetType: "contact",
        targetUserId: USER_ID,
        remoteVerifyArtifact: { value: forgedVerifyDoc },
      }).length > 0,
      `reference closure must also reject ${label}`,
    );
  }

  // P2-1: fabricated progress.jsonl row_index, table, payload_sha256, or operation MUST block
  const validChecksPath = path.join(root, "good-checks.jsonl");
  fs.writeFileSync(
    validChecksPath,
    [
      {
        row_index: 0,
        role: "root",
        table: "contacts",
        id: contactId,
        version: "00.00.001",
        path: "/contactDataSet",
        status: "ok",
        exact_version: null,
        latest_version: null,
      },
      {
        row_index: 0,
        role: "reference",
        table: "contacts",
        id: ownerRefId,
        version: "00.00.001",
        path: "/contactDataSet/administrativeInformation/publicationAndOwnership/common:referenceToOwnershipOfDataSet",
        status: "ok",
        exact_version: "00.00.001",
        latest_version: "00.00.001",
        remote_state_code: 100,
        remote_user_id: null,
      },
      {
        row_index: 0,
        role: "reference",
        table: "sources",
        id: formatSourceId,
        version: "03.00.003",
        path: "/contactDataSet/administrativeInformation/dataEntryBy/common:referenceToDataSetFormat",
        status: "ok",
        exact_version: "03.00.003",
        latest_version: "03.00.003",
        remote_state_code: 100,
        remote_user_id: null,
      },
    ]
      .map((c) => JSON.stringify(c))
      .join("\n") + "\n",
  );
  const goodVerifyPath = path.join(root, "good-verify.json");
  fs.writeFileSync(
    goodVerifyPath,
    JSON.stringify({
      schema: TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
      status: "passed_remote_verification",
      root_policy: "candidate",
      compare_root_payload: false,
      environment: TEST_ENV,
      target_user_id: USER_ID,
      input_path: rowsFile,
      input_sha256: rowsSha,
      counts: { rows: 1, blockers: 0, root_payload_mismatches: 0 },
      blockers: [],
      files: { checks: validChecksPath },
    }),
  );
  for (const [label, mutatedEntry] of [
    ["wrong-index", { ...validProgressEntry, row_index: 12 }],
    ["wrong-table", { ...validProgressEntry, table: "flows" }],
    ["wrong-sha", { ...validProgressEntry, payload_sha256: "0".repeat(64) }],
    ["wrong-op", { ...validProgressEntry, operation: "would_insert" }],
  ] as const) {
    const pFile = path.join(root, `progress-${label}.jsonl`);
    fs.writeFileSync(pFile, `${JSON.stringify(mutatedEntry)}\n`);
    const dFile = path.join(root, `dry-${label}.json`);
    fs.writeFileSync(
      dFile,
      JSON.stringify({
        schema: TYPED_CLI_V4_DRY_RUN_SCHEMA,
        status: "completed",
        mode: "dry_run",
        dry_run: true,
        commit: false,
        requested_type: "contact",
        input_path: rowsFile,
        input_sha256: rowsSha,
        counts: { selected: 1, prepared: 1, executed: 0, failed: 0 },
        files: { progress_jsonl: pFile, failures_jsonl: failuresPath },
      }),
    );
    const res = runDatasetMutationManifest({
      repoRoot: root,
      options: {
        type: "contact",
        rowsFile,
        schemaReport: schemaPath,
        cleanupReport: cleanupPath,
        dryRunReport: dFile,
        remoteVerifyReport: goodVerifyPath,
        targetUserId: USER_ID,
        outDir: path.join(root, `out-prog-${label}`),
      },
      trustedContext: {
        evidenceContract: "typed_v4",
        verifiedProjectRef: "qgzvkongdjqiiamzbbts",
        verifiedUserId: USER_ID,
      },
    }) as { status: string; evidence: { scope_blockers: Array<{ code: string }> } };
    assert.equal(res.status, "blocked", label);
    assert.ok(
      res.evidence.scope_blockers.some((b) => b.code === "dry_run_report_failed"),
      label,
    );
  }

  // P2-3: typed Dev-CLI dry-run report CANNOT substitute for Edge dry-run under edge_support contract
  const edgeSub = buildEvidenceScopeBlockers({
    repoRoot: root,
    rowsFile,
    rows: [row],
    datasetType: "contact",
    requireCurationGate: false,
    evidenceContract: "edge_support",
    schemaReportArtifact: { path: schemaPath, value: { input_path: rowsFile } },
    dryRunReportArtifact: {
      path: dryRunPath,
      value: JSON.parse(fs.readFileSync(dryRunPath, "utf8")),
    },
  });
  assert.ok(
    edgeSub.some((b) => b.code === "dry_run_report_failed"),
    `edge_support must reject typed Dev-CLI dry-run substitution: ${JSON.stringify(edgeSub)}`,
  );

  // Round 9 P1-1 & P1-2: npm --prefix keeps original exec cwd; node <pnpm.cjs> -C changes cwd; npm-cli.js caught
  assert.equal(
    resolveEffectiveCommandCwd(["npm", "--prefix", "sub", "exec", "--", "/legacy-cli"], root),
    root,
  );
  assert.equal(
    resolveEffectiveCommandCwd(
      [process.execPath, "/tmp/pnpm.cjs", "-C", "sub", "exec", "/legacy-cli"],
      root,
    ),
    path.join(root, "sub"),
  );
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      [
        process.execPath,
        "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
        "exec",
        "--",
        "tiangong-lca",
        "dataset",
        "verify-remote",
      ],
      guardOpts,
    ),
    "dataset verify-remote",
  );

  // Round 9 P1-3: unqualified / nonexistent TIANGONG_LCA_CLI_BIN does NOT downgrade manifest to legacy
  const strippedDryPath = path.join(root, "stripped-dry-r9.json");
  fs.writeFileSync(
    strippedDryPath,
    JSON.stringify({
      status: "completed",
      input_path: rowsFile,
      counts: { selected: 1, prepared: 1, failed: 0 },
    }),
  );
  const strippedVerifyPath = path.join(root, "stripped-verify-r9.json");
  fs.writeFileSync(
    strippedVerifyPath,
    JSON.stringify({
      status: "passed_remote_verification",
      input_path: rowsFile,
      counts: { rows: 1, blockers: 0 },
      blockers: [],
      checks: [
        {
          role: "reference",
          table: "contacts",
          id: ownerRefId,
          version: "00.00.001",
          status: "ok",
        },
        {
          role: "reference",
          table: "sources",
          id: formatSourceId,
          version: "03.00.003",
          status: "ok",
        },
      ],
    }),
  );
  const noDowngrade = runDatasetMutationManifest({
    repoRoot: root,
    options: {
      type: "contact",
      rowsFile,
      schemaReport: schemaPath,
      cleanupReport: cleanupPath,
      dryRunReport: strippedDryPath,
      remoteVerifyReport: strippedVerifyPath,
      targetUserId: USER_ID,
      outDir: path.join(root, "out-no-downgrade"),
    },
    trustedContext: {
      executionEnvironment: { TIANGONG_LCA_CLI_BIN: "/nonexistent/arbitrary-cli" },
    },
  }) as { status: string; evidence: { scope_blockers: Array<{ code: string }> } };
  assert.equal(noDowngrade.status, "blocked");
  assert.ok(noDowngrade.evidence.scope_blockers.some((b) => b.code === "dry_run_report_failed"));

  // Round 9 P1-4: conflicting flow/progress dry-run file aliases MUST block
  const dualAliasDry = path.join(root, "dual-alias-dry.json");
  const fakeSuccessList = path.join(root, "success-list.json");
  const fakeRemoteFailed = path.join(root, "remote-failed.jsonl");
  fs.writeFileSync(fakeSuccessList, "[]\n");
  fs.writeFileSync(fakeRemoteFailed, "");
  fs.writeFileSync(
    dualAliasDry,
    JSON.stringify({
      schema: TYPED_CLI_V4_DRY_RUN_SCHEMA,
      status: "completed",
      mode: "dry_run",
      dry_run: true,
      commit: false,
      requested_type: "contact",
      input_path: rowsFile,
      input_sha256: rowsSha,
      counts: { selected: 1, prepared: 1, executed: 0, failed: 0 },
      files: {
        progress_jsonl: progressPath,
        failures_jsonl: failuresPath,
        success_list: fakeSuccessList,
        remote_failed: fakeRemoteFailed,
      },
    }),
  );
  const dualAliasRes = buildEvidenceScopeBlockers({
    repoRoot: root,
    rowsFile,
    rows: [row],
    datasetType: "contact",
    requireCurationGate: false,
    evidenceContract: "typed_v4",
    schemaReportArtifact: { path: schemaPath, value: { input_path: rowsFile } },
    dryRunReportArtifact: {
      path: dualAliasDry,
      value: JSON.parse(fs.readFileSync(dualAliasDry, "utf8")),
    },
  });
  assert.ok(dualAliasRes.some((b) => b.code === "dry_run_report_failed"));

  // Round 9 P1-5: candidate absent root + extra #readback, existing root with missing or older latest_version MUST block
  const refChecksOnly = [
    {
      row_index: 0,
      role: "reference",
      table: "contacts",
      id: ownerRefId,
      version: "00.00.001",
      path: "/contactDataSet/administrativeInformation/publicationAndOwnership/common:referenceToOwnershipOfDataSet",
      status: "ok",
      exact_version: "00.00.001",
      latest_version: "00.00.001",
      remote_state_code: 100,
      remote_user_id: null,
    },
    {
      row_index: 0,
      role: "reference",
      table: "sources",
      id: formatSourceId,
      version: "03.00.003",
      path: "/contactDataSet/administrativeInformation/dataEntryBy/common:referenceToDataSetFormat",
      status: "ok",
      exact_version: "03.00.003",
      latest_version: "03.00.003",
      remote_state_code: 100,
      remote_user_id: null,
    },
  ];
  for (const [label, policy, rootChecks] of [
    [
      "candidate-with-extra-readback",
      "candidate",
      [
        {
          row_index: 0,
          role: "root",
          table: "contacts",
          id: contactId,
          version: "00.00.001",
          path: "/contactDataSet",
          status: "ok",
          exact_version: null,
          latest_version: null,
        },
        {
          row_index: 0,
          role: "root",
          table: "contacts",
          id: contactId,
          version: "00.00.001",
          path: "/contactDataSet#readback",
          status: "ok",
          exact_version: "00.00.001",
          remote_user_id: USER_ID,
          remote_state_code: 0,
          local_payload_sha256: rowPayloadSha,
          remote_payload_sha256: rowPayloadSha,
        },
      ],
    ],
    [
      "existing-missing-latest",
      "existing",
      [
        {
          row_index: 0,
          role: "root",
          table: "contacts",
          id: contactId,
          version: "00.00.001",
          path: "/contactDataSet",
          status: "ok",
          exact_version: "00.00.001",
          latest_version: null,
          remote_user_id: USER_ID,
          remote_state_code: 0,
        },
      ],
    ],
    [
      "existing-older-latest",
      "existing",
      [
        {
          row_index: 0,
          role: "root",
          table: "contacts",
          id: contactId,
          version: "00.00.002",
          path: "/contactDataSet",
          status: "ok",
          exact_version: "00.00.002",
          latest_version: "00.00.001",
          remote_user_id: USER_ID,
          remote_state_code: 0,
        },
      ],
    ],
  ] as const) {
    const isV2 = label === "existing-older-latest";
    const activeRow = isV2 ? structuredClone(row) : row;
    if (isV2) {
      (
        activeRow.contactDataSet as Record<string, Record<string, Record<string, unknown>>>
      ).administrativeInformation.publicationAndOwnership["common:dataSetVersion"] = "00.00.002";
    }
    const activeRowsFile = isV2 ? path.join(root, "contact-v2.jsonl") : rowsFile;
    if (isV2) fs.writeFileSync(activeRowsFile, `${JSON.stringify(activeRow)}\n`);
    const activeRowsSha = isV2
      ? createHash("sha256").update(fs.readFileSync(activeRowsFile)).digest("hex")
      : rowsSha;
    const cPath = path.join(root, `r9-${label}.jsonl`);
    fs.writeFileSync(
      cPath,
      [...rootChecks, ...refChecksOnly].map((c) => JSON.stringify(c)).join("\n") + "\n",
    );
    const vPath = path.join(root, `r9-${label}.json`);
    const vDoc = {
      schema: TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
      status: "passed_remote_verification",
      root_policy: policy,
      compare_root_payload: false,
      environment: TEST_ENV,
      target_user_id: USER_ID,
      input_path: activeRowsFile,
      input_sha256: activeRowsSha,
      counts: { rows: 1, blockers: 0, root_readback_checks: 0, root_payload_mismatches: 0 },
      blockers: [],
      files: { checks: cPath },
    };
    fs.writeFileSync(vPath, JSON.stringify(vDoc));
    const blockers = buildEvidenceScopeBlockers({
      repoRoot: root,
      rowsFile: activeRowsFile,
      rows: [activeRow],
      datasetType: "contact",
      requireCurationGate: false,
      evidenceContract: "typed_v4",
      expectedTargetUserId: USER_ID,
      expectedEnvironment: TEST_ENV,
      schemaReportArtifact: { path: schemaPath, value: { input_path: activeRowsFile } },
      dryRunReportArtifact: {
        path: dryRunPath,
        value: { ...JSON.parse(fs.readFileSync(dryRunPath, "utf8")), input_path: activeRowsFile },
      },
      remoteVerifyArtifact: { path: vPath, value: vDoc },
    });
    assert.ok(
      blockers.some((b) => b.code === "remote_verify_failed"),
      label,
    );
  }

  // Round 9 P2-8: validateTypedV4GetEnvelope rejects not_found with contradictory data.subject or unexpected owner/state filters
  const badNotFound = validateTypedV4GetEnvelope(
    {
      exitCode: 1,
      report: {
        schemaVersion: 1,
        operation: "dataset contact get",
        status: "failed",
        outcome: "not_found_or_not_visible",
        data: { subject: { type: "contact", id: contactId, version: "00.00.001" } },
        context: {
          environment: TEST_ENV,
          effectiveInput: { type: "contact", action: "get", id: contactId, version: "00.00.001" },
        },
        completeness: { returned: 0, total: 0, hasMore: false, nextCursor: null, truncated: false },
        error: { category: "not_found_or_not_visible", code: "DATASET_NOT_FOUND" },
      },
    },
    {
      cliType: "contact",
      expectedId: contactId,
      expectedVersion: "00.00.001",
      allowLatest: false,
      expectedOrigin: TEST_ENV,
    },
  );
  assert.equal(badNotFound.kind, "invalid");

  const filteredNotFound = validateTypedV4GetEnvelope(
    {
      exitCode: 1,
      report: {
        schemaVersion: 1,
        operation: "dataset contact get",
        status: "failed",
        outcome: "not_found_or_not_visible",
        data: {},
        context: {
          environment: TEST_ENV,
          effectiveInput: {
            type: "contact",
            action: "get",
            id: contactId,
            version: "00.00.001",
            owner: USER_ID,
            state: 0,
          },
        },
        completeness: { returned: 0, total: 0, hasMore: false, nextCursor: null, truncated: false },
        error: { category: "not_found_or_not_visible", code: "DATASET_NOT_FOUND" },
      },
    },
    {
      cliType: "contact",
      expectedId: contactId,
      expectedVersion: "00.00.001",
      allowLatest: false,
      expectedOrigin: TEST_ENV,
    },
  );
  assert.equal(filteredNotFound.kind, "invalid");

  // P1-1: unrelated file beneath @tiangong-lca/cli@0.4.7 package MUST NOT downgrade manifest validation
  const fakePkgDir = path.join(root, "fake-cli-047");
  fs.mkdirSync(fakePkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(fakePkgDir, "package.json"),
    JSON.stringify({
      name: "@tiangong-lca/cli",
      version: "0.4.7",
      bin: { "tiangong-lca": "./bin.js" },
    }),
  );
  const fakeReadme = path.join(fakePkgDir, "README.md");
  fs.writeFileSync(fakeReadme, "# unrelated\n");
  assert.equal(
    resolveTiangongLcaCliRuntimeCommand({ TIANGONG_LCA_CLI_BIN: fakeReadme }).package_version,
    null,
  );
  const noDowngrade047 = runDatasetMutationManifest({
    repoRoot: root,
    options: {
      type: "contact",
      rowsFile,
      schemaReport: schemaPath,
      cleanupReport: cleanupPath,
      dryRunReport: strippedDryPath,
      remoteVerifyReport: strippedVerifyPath,
      targetUserId: USER_ID,
      outDir: path.join(root, "out-no-downgrade-047"),
    },
    trustedContext: { executionEnvironment: { TIANGONG_LCA_CLI_BIN: fakeReadme } },
  }) as { status: string; evidence: { scope_blockers: Array<{ code: string }> } };
  assert.equal(noDowngrade047.status, "blocked");
  assert.ok(noDowngrade047.evidence.scope_blockers.some((b) => b.code === "dry_run_report_failed"));

  // P1-2: attached env -Csrc, ambiguous env -S, npm --loglevel warn exec, unknown npm flags, workspace flags, and excessive nesting
  assert.equal(
    resolveEffectiveCommandCwd(["env", "-Csub", "/legacy-cli"], root),
    path.join(root, "sub"),
  );
  assert.equal(resolveEffectiveCommandCwd(["env", "-S", "echo hi"], root), null);
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      ["npm", "--loglevel", "warn", "exec", "--", "tiangong-lca", "dataset", "verify-remote"],
      guardOpts,
    ),
    "dataset verify-remote",
  );
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      [
        "npm",
        "--fetch-retry-mintimeout",
        "100",
        "exec",
        "--",
        "tiangong-lca",
        "dataset",
        "verify-remote",
      ],
      guardOpts,
    ),
    "unsupported_launcher_syntax",
  );
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      ["npm", "--workspace", "sub", "exec", "--", "/legacy-cli", "dataset", "save-draft"],
      guardOpts,
    ),
    "unsupported_launcher_syntax",
  );
  assert.equal(
    resolveEffectiveCommandCwd(["npm", "-w", "sub", "exec", "--", "/legacy-cli"], root),
    null,
  );
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      ["env", "env", "env", "env", "env", "env", "env", "env", "/legacy-cli"],
      guardOpts,
    ),
    "unsupported_launcher_syntax",
  );

  // P1-3: non-executable file earlier on POSIX PATH cannot shadow a later executable CLI
  if (process.platform !== "win32") {
    const nonExecDir = path.join(root, "non-exec-path");
    fs.mkdirSync(nonExecDir, { recursive: true });
    const fakeNonExec = path.join(nonExecDir, "tiangong-lca");
    fs.writeFileSync(
      path.join(nonExecDir, "package.json"),
      JSON.stringify({
        name: "@tiangong-lca/cli",
        version: "0.1.28",
        bin: { "tiangong-lca": "./tiangong-lca" },
      }),
    );
    fs.writeFileSync(fakeNonExec, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(fakeNonExec, 0o644);
    const pathShadowed = resolveTiangongLcaCliRuntimeCommand(
      {
        TIANGONG_LCA_CLI_BIN: "tiangong-lca",
        PATH: `${nonExecDir}${path.delimiter}${path.join(repoRoot, "node_modules", ".bin")}`,
      },
      root,
    );
    assert.equal(pathShadowed.package_version, installed.packageVersion);
  }

  // P2-3: support scope rejects non-support requested_type such as process
  const supportBadReqRes = buildEvidenceScopeBlockers({
    repoRoot: root,
    rowsFile,
    rows: [row],
    datasetType: "support",
    requireCurationGate: false,
    evidenceContract: "typed_v4",
    schemaReportArtifact: { path: schemaPath, value: { input_path: rowsFile } },
    dryRunReportArtifact: {
      path: path.join(root, "support-bad-req.json"),
      value: {
        schema: TYPED_CLI_V4_DRY_RUN_SCHEMA,
        status: "completed",
        mode: "dry_run",
        dry_run: true,
        commit: false,
        requested_type: "process",
        input_path: rowsFile,
        input_sha256: rowsSha,
        counts: { selected: 1, prepared: 1, executed: 0, failed: 0 },
        files: { progress_jsonl: progressPath, failures_jsonl: failuresPath },
      },
    },
  });
  assert.ok(supportBadReqRes.some((b) => b.code === "dry_run_report_failed"));

  // P1-5 & P2-7: conflicting version_outdated ref, unrecognized typed role, non-empty declared blockers file, and readback latest_version conflict
  const nonEmptyBlockersFile = path.join(root, "non-empty-blockers.jsonl");
  fs.writeFileSync(nonEmptyBlockersFile, `${JSON.stringify({ code: "missing_dataset" })}\n`);
  for (const [label, extraChecks, extraVerify] of [
    [
      "contradictory-outdated-ref",
      [
        {
          row_index: 0,
          role: "reference",
          table: "contacts",
          id: ownerRefId,
          version: "00.00.001",
          path: "/contactDataSet/administrativeInformation/publicationAndOwnership/common:referenceToOwnershipOfDataSet",
          status: "version_outdated",
          exact_version: "00.00.001",
          latest_version: "00.00.002",
          remote_state_code: 100,
          remote_user_id: null,
        },
      ],
      {},
    ],
    [
      "unrecognized-typed-role",
      [{ row_index: 0, role: "unexpected_role", status: "missing_dataset" }],
      {},
    ],
    ["declared-non-empty-blockers-file", [], { files_blockers: nonEmptyBlockersFile }],
  ] as const) {
    const cPath = path.join(root, `r10-${label}.jsonl`);
    const baseRoot = {
      row_index: 0,
      role: "root",
      table: "contacts",
      id: contactId,
      version: "00.00.001",
      path: "/contactDataSet",
      status: "ok",
      exact_version: null,
      latest_version: null,
    };
    fs.writeFileSync(
      cPath,
      [baseRoot, ...refChecksOnly, ...extraChecks].map((c) => JSON.stringify(c)).join("\n") + "\n",
    );
    const vPath = path.join(root, `r10-${label}.json`);
    const vDoc = {
      schema: TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
      status: "passed_remote_verification",
      root_policy: "candidate",
      compare_root_payload: false,
      environment: TEST_ENV,
      target_user_id: USER_ID,
      input_path: rowsFile,
      input_sha256: rowsSha,
      counts: { rows: 1, blockers: 0, root_readback_checks: 0, root_payload_mismatches: 0 },
      blockers: [],
      files: {
        checks: cPath,
        ...("files_blockers" in extraVerify ? { blockers: extraVerify.files_blockers } : {}),
      },
    };
    fs.writeFileSync(vPath, JSON.stringify(vDoc));
    const blockers = buildEvidenceScopeBlockers({
      repoRoot: root,
      rowsFile,
      rows: [row],
      datasetType: "contact",
      requireCurationGate: false,
      evidenceContract: "typed_v4",
      expectedTargetUserId: USER_ID,
      expectedEnvironment: TEST_ENV,
      schemaReportArtifact: { path: schemaPath, value: { input_path: rowsFile } },
      dryRunReportArtifact: {
        path: dryRunPath,
        value: JSON.parse(fs.readFileSync(dryRunPath, "utf8")),
      },
      remoteVerifyArtifact: { path: vPath, value: vDoc },
    });
    assert.ok(
      blockers.some((b) => b.code === "remote_verify_failed"),
      label,
    );
  }

  // P2-6: contact manifest rejects requested_type:"process" and flow manifest rejects save_draft_prepared even without requested_type
  const wrongReqTypeDry = path.join(root, "wrong-req-type-dry.json");
  fs.writeFileSync(
    wrongReqTypeDry,
    JSON.stringify({
      schema: TYPED_CLI_V4_DRY_RUN_SCHEMA,
      status: "completed",
      mode: "dry_run",
      dry_run: true,
      commit: false,
      requested_type: "process",
      input_path: rowsFile,
      input_sha256: rowsSha,
      counts: { selected: 1, prepared: 1, executed: 0, failed: 0 },
      files: { progress_jsonl: progressPath, failures_jsonl: failuresPath },
    }),
  );
  const wrongReqRes = buildEvidenceScopeBlockers({
    repoRoot: root,
    rowsFile,
    rows: [row],
    datasetType: "contact",
    requireCurationGate: false,
    evidenceContract: "typed_v4",
    schemaReportArtifact: { path: schemaPath, value: { input_path: rowsFile } },
    dryRunReportArtifact: {
      path: wrongReqTypeDry,
      value: JSON.parse(fs.readFileSync(wrongReqTypeDry, "utf8")),
    },
  });
  assert.ok(wrongReqRes.some((b) => b.code === "dry_run_report_failed"));

  const flowId = "55555555-6666-4777-8888-999999999999";
  const flowRow = {
    flowDataSet: {
      flowInformation: { dataSetInformation: { "common:UUID": flowId } },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  };
  const flowRowsFile = path.join(root, "flow-p26.jsonl");
  fs.writeFileSync(flowRowsFile, `${JSON.stringify(flowRow)}\n`);
  const flowRowsSha = createHash("sha256").update(fs.readFileSync(flowRowsFile)).digest("hex");
  const flowSuccessPath = path.join(root, "flow-p26-success.json");
  const flowFailPath = path.join(root, "flow-p26-fail.jsonl");
  fs.writeFileSync(
    flowSuccessPath,
    JSON.stringify([
      {
        row_index: 0,
        id: flowId,
        version: "00.00.001",
        type: "flow",
        table: "flows",
        payload_sha256: canonicalPayloadSha256(flowRow),
        status: "prepared",
        operation: "save_draft_prepared",
      },
    ]),
  );
  fs.writeFileSync(flowFailPath, "");
  const flowDryNoReqType = path.join(root, "flow-p26-dry.json");
  fs.writeFileSync(
    flowDryNoReqType,
    JSON.stringify({
      schema: TYPED_CLI_V4_DRY_RUN_SCHEMA,
      status: "completed",
      mode: "dry_run",
      dry_run: true,
      commit: false,
      input_path: flowRowsFile,
      input_sha256: flowRowsSha,
      counts: { selected: 1, prepared: 1, executed: 0, failed: 0 },
      files: { success_list: flowSuccessPath, remote_failed: flowFailPath },
    }),
  );
  const flowWrongOpRes = buildEvidenceScopeBlockers({
    repoRoot: root,
    rowsFile: flowRowsFile,
    rows: [flowRow],
    datasetType: "flow",
    requireCurationGate: false,
    evidenceContract: "typed_v4",
    schemaReportArtifact: { path: schemaPath, value: { input_path: flowRowsFile } },
    dryRunReportArtifact: {
      path: flowDryNoReqType,
      value: JSON.parse(fs.readFileSync(flowDryNoReqType, "utf8")),
    },
  });
  assert.ok(flowWrongOpRes.some((b) => b.code === "dry_run_report_failed"));
});

test("Round 12 trust boundaries: unqualified CLI, handoff roles/bindings, readback evidence, reference rosters, secret redaction, strict counters, and flow operation derivation", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foundry-r12-guards-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const retainedCli = createQualifiedRetainedLegacyCliStub(path.join(root, "retained-cli"));

  // P1-1: unqualified runtime or unrecognized project package cannot execute removed batch verbs
  const guardOpts = { installedCli, repoRoot: root, cwd: root };
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      ["/nonexistent/legacy-cli", "flow", "publish-version"],
      guardOpts,
    ),
    "unqualified_cli_runtime:flow publish-version",
  );
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      ["pnpm", "--dir", root, "exec", "tiangong-lca", "dataset", "save-draft"],
      guardOpts,
    ),
    "unqualified_cli_runtime:dataset save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      [retainedCli, "flow", "publish-version", "--commit"],
      { ...guardOpts, env: { TIANGONG_LCA_CLI_BIN: retainedCli } },
    ),
    null,
  );
  assert.equal(
    detectRemovedV4BatchCommandWithInstalledCli(
      [retainedCli, "flow", "publish-version", "--commit"],
      guardOpts,
    ),
    "unqualified_cli_runtime:flow publish-version",
  );
  const prevCli = process.env.TIANGONG_LCA_CLI_BIN;
  process.env.TIANGONG_LCA_CLI_BIN = "/nonexistent/unqualified-cli";
  try {
    const rt = createFoundryRuntimeUtils({ parseScalar: (v) => v, repoRoot: root });
    const blocked = rt.runTiangongJsonStage("unqualified_commit", [
      "dataset",
      "save-draft",
      "--commit",
    ]);
    assert.equal(blocked.exit_code, 2);
    assert.equal(blocked.spawned, false);
    assert.equal(blocked.report?.error_code, "cli_v4_legacy_batch_command_removed");
  } finally {
    if (prevCli === undefined) delete process.env.TIANGONG_LCA_CLI_BIN;
    else process.env.TIANGONG_LCA_CLI_BIN = prevCli;
  }

  // P1-2: handoff qualification validates command roles, distinct specs, secondary bindings, account options, and ready-scope readback
  const rowsFile = path.join(root, "rows.jsonl");
  const contractFile = path.join(root, "contract.json");
  const otherContract = path.join(root, "other-contract.json");
  const intentFile = path.join(root, "intent.json");
  const otherIntent = path.join(root, "other-intent.json");
  const precommitFile = path.join(root, "precommit.json");
  const reviewFile = path.join(root, "review.json");
  fs.writeFileSync(rowsFile, '{"row":1}\n');
  fs.writeFileSync(contractFile, '{"c":1}\n');
  fs.writeFileSync(otherContract, '{"c":2}\n');
  fs.writeFileSync(intentFile, '{"i":1}\n');
  fs.writeFileSync(otherIntent, '{"i":2}\n');
  fs.writeFileSync(precommitFile, '{"p":1}\n');
  fs.writeFileSync(reviewFile, '{"r":1}\n');
  const factOf = (role: string, filePath: string) => {
    const bytes = fs.readFileSync(filePath);
    return {
      role,
      path: path.relative(root, filePath),
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  };
  const baseArtifacts = [
    factOf("final_rows", rowsFile),
    factOf("execution_contract", contractFile),
    factOf("reference_intent", intentFile),
    factOf("reference_precommit", precommitFile),
    factOf("reference_review", reviewFile),
  ];
  const makeSpec = (argv: string[], artifacts = baseArtifacts) =>
    createFoundryCommandSpec({ executable: retainedCli, argv, binding: { artifacts } });
  const goodCommit = makeSpec([
    "dataset",
    "save-draft",
    "--type",
    "process",
    "--input",
    "rows.jsonl",
    "--out-dir",
    "out/commit/process-save-draft",
    "--execution-contract",
    "contract.json",
    "--target-user-id",
    USER_ID,
    "--commit",
  ]);
  const goodVerify = makeSpec([
    "dataset",
    "verify-remote",
    "--input",
    "rows.jsonl",
    "--out-dir",
    "out/verify",
    "--reference-intent-file",
    "intent.json",
    "--target-user-id",
    USER_ID,
    "--state-code",
    "0",
    "--compare-root-payload",
  ]);
  const plan = {
    dataset_type: "process",
    target_user_id: USER_ID,
    verified_user_id: USER_ID,
    verified_project_ref: "fixture",
    account_mode: "ordinary",
    expected_state_code: "0",
    execution_contract: { artifact: factOf("execution_contract", contractFile) },
    reference_intent: {
      artifact: factOf("reference_intent", intentFile),
      precommit_artifact: factOf("reference_precommit", precommitFile),
      review_artifacts: [factOf("reference_review", reviewFile)],
    },
    files: {
      expected_commit_report_dir: "out/commit",
      expected_post_write_verify_dir: "out/verify",
    },
  };
  const matchOpts = {
    cwd: root,
    repoRoot: root,
    env: {
      TIANGONG_LCA_CLI_BIN: retainedCli,
      FOUNDRY_VERIFIED_USER_ID: USER_ID,
      FOUNDRY_VERIFIED_PROJECT_REF: "fixture",
      FOUNDRY_ACCOUNT_MODE: "ordinary",
    },
    resolveArtifactPath: (p: string) => path.resolve(root, p),
    handoffPlan: plan,
  };
  assert.doesNotThrow(() => assertQualifiedHandoffCommandSpecs(goodCommit, goodVerify, matchOpts));
  // Identical specs, swapped roles, --dry-run commit, mutating verify, drifted secondary inputs, wrong account/state all rejected
  assert.equal(commandSpecArtifactsMatch(goodCommit, goodCommit, matchOpts), false);
  assert.equal(commandSpecArtifactsMatch(goodVerify, goodCommit, matchOpts), false);
  assert.equal(
    commandSpecArtifactsMatch(
      makeSpec([
        "dataset",
        "save-draft",
        "--type",
        "process",
        "--input",
        "rows.jsonl",
        "--dry-run",
      ]),
      goodVerify,
      matchOpts,
    ),
    false,
  );
  assert.equal(
    commandSpecArtifactsMatch(
      goodCommit,
      makeSpec([
        "dataset",
        "save-draft",
        "--input",
        "rows.jsonl",
        "--commit",
        "--reference-intent-file",
        "intent.json",
      ]),
      matchOpts,
    ),
    false,
  );
  assert.equal(
    commandSpecArtifactsMatch(
      makeSpec([
        "dataset",
        "save-draft",
        "--type",
        "process",
        "--input",
        "rows.jsonl",
        "--execution-contract",
        "other-contract.json",
        "--commit",
      ]),
      goodVerify,
      matchOpts,
    ),
    false,
  );
  assert.equal(
    commandSpecArtifactsMatch(
      goodCommit,
      makeSpec([
        "dataset",
        "verify-remote",
        "--input",
        "rows.jsonl",
        "--reference-intent-file",
        "other-intent.json",
        "--target-user-id",
        USER_ID,
        "--state-code",
        "0",
        "--compare-root-payload",
      ]),
      matchOpts,
    ),
    false,
  );
  assert.equal(
    commandSpecArtifactsMatch(
      goodCommit,
      makeSpec([
        "dataset",
        "verify-remote",
        "--input",
        "rows.jsonl",
        "--reference-intent-file",
        "intent.json",
        "--target-user-id",
        "00000000-0000-4000-8000-000000000000",
        "--state-code",
        "0",
        "--compare-root-payload",
      ]),
      matchOpts,
    ),
    false,
  );

  // Ready-scope executor requires independent readback report on verify-remote and redacts secrets before writing logs (P1-2 + P1-5)
  const readyRowsFile = path.join(root, "ready-process-rows.jsonl");
  fs.writeFileSync(
    readyRowsFile,
    `${JSON.stringify({
      processDataSet: {
        processInformation: {
          dataSetInformation: { "common:UUID": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
        },
        administrativeInformation: {
          publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
        },
      },
    })}\n`,
  );
  const readyOutDir = path.join(root, "ready-verify-out");
  const verifySpecWithOut = createFoundryCommandSpec({
    executable: retainedCli,
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      "ready-process-rows.jsonl",
      "--out-dir",
      "ready-verify-out",
      "--target-user-id",
      USER_ID,
      "--state-code",
      "0",
      "--compare-root-payload",
    ],
    binding: { artifacts: [factOf("final_rows", readyRowsFile)] },
  });
  const executor = createReadyScopeCommandExecutor({
    resolveArtifactPath: (p) => path.resolve(root, p),
    repoRelativePath: (p) => path.relative(root, p),
    executeCommandSpec: async () => ({
      status: 0,
      signal: null,
      stdout: "Authorization: Bearer synthetic-ready-secret-123\n",
      stderr: "refreshToken=synthetic-ready-refresh-456\n",
    }),
  });
  const verifyNoReport = await executor.run(verifySpecWithOut, {
    cwd: root,
    environment: {
      TIANGONG_LCA_CLI_BIN: retainedCli,
      FOUNDRY_VERIFIED_USER_ID: USER_ID,
      FOUNDRY_VERIFIED_PROJECT_REF: "fixture",
    },
    logDir: path.join(root, "logs"),
    token: "scope-1",
    stage: "verify",
  });
  assert.equal(verifyNoReport.exit_code, 1, "verify without readback report cannot mark verified");
  assert.match(String(verifyNoReport.error), /remote verification report/u);
  const outLogText = fs.readFileSync(path.join(root, String(verifyNoReport.stdout_log)), "utf8");
  const errLogText = fs.readFileSync(path.join(root, String(verifyNoReport.stderr_log)), "utf8");
  assert.doesNotMatch(outLogText, /synthetic-ready-secret-123/u);
  assert.doesNotMatch(errLogText, /synthetic-ready-refresh-456/u);
  assert.match(outLogText, /\[REDACTED\]/u);
  assert.match(errLogText, /\[REDACTED\]/u);
  assert.equal(fs.existsSync(readyOutDir), false);

  // P1-5: runTiangongJsonStage redacts secret-bearing non-JSON diagnostics in thrown errors
  const prevForRedact = process.env.TIANGONG_LCA_CLI_BIN;
  process.env.TIANGONG_LCA_CLI_BIN = process.execPath;
  try {
    const rt = createFoundryRuntimeUtils({ parseScalar: (v) => v, repoRoot: root });
    assert.throws(
      () =>
        rt.runTiangongJsonStage("bad-json-secret", [
          "-e",
          'console.log("Authorization: Bearer synthetic-throw-token-789"); console.error("set-cookie: sid=secret-cookie-999");',
        ]),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.doesNotMatch(msg, /synthetic-throw-token-789/u);
        assert.doesNotMatch(msg, /secret-cookie-999/u);
        assert.match(msg, /\[REDACTED\]/u);
        return true;
      },
    );
  } finally {
    if (prevForRedact === undefined) delete process.env.TIANGONG_LCA_CLI_BIN;
    else process.env.TIANGONG_LCA_CLI_BIN = prevForRedact;
  }

  // P1-3: validateTypedV4GetEnvelope rejects missing or conflicting context.subjects
  const sourceId = "a97a0155-0234-4b87-b4ce-a45da52f2a40";
  const goodGet = getFoundEnvelope(
    "source",
    sourceId,
    "03.00.003",
    "03.00.003",
    100,
    null,
    sourceDoc(sourceId, "03.00.003"),
  );
  assert.equal(
    validateTypedV4GetEnvelope(goodGet, {
      cliType: "source",
      expectedId: sourceId,
      expectedVersion: "03.00.003",
      expectedOrigin: TEST_ENV,
    }).kind,
    "found",
  );
  const conflictingGet = structuredClone(goodGet);
  (conflictingGet.report.context as Record<string, unknown>).subjects = [
    { type: "source", id: sourceId, version: "03.00.003", owner: "other", stateCode: 0 },
  ];
  assert.equal(
    validateTypedV4GetEnvelope(conflictingGet, {
      cliType: "source",
      expectedId: sourceId,
      expectedVersion: "03.00.003",
      expectedOrigin: TEST_ENV,
    }).kind,
    "invalid",
  );

  // P1-4 + P2-10: process dry-run persists reference_files roster and manifest reconciles it against cleanup, QA, and disk
  const refFile = path.join(root, "ref-unitgroup.jsonl");
  const ugId = "93a60a56-a3c8-11da-a746-0800200b9a66";
  const ugDoc = {
    unitGroupDataSet: {
      unitGroupInformation: { dataSetInformation: { "common:UUID": ugId } },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "03.00.003" },
      },
    },
  };
  fs.writeFileSync(refFile, `${JSON.stringify(ugDoc)}\n`);
  const refFact = captureFoundryInput(refFile);
  const procId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
  const procRow = {
    processDataSet: {
      processInformation: { dataSetInformation: { "common:UUID": procId } },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  };
  const procRowsFile = path.join(root, "proc.jsonl");
  fs.writeFileSync(procRowsFile, `${JSON.stringify(procRow)}\n`);
  const procOutDir = path.join(root, "proc-dry");
  const procDry = runTypedV4DryRunStage({
    stage: "process_dry_run",
    argv: [
      "process",
      "save-draft",
      "--input",
      procRowsFile,
      "--out-dir",
      procOutDir,
      "--reference-rows-file",
      refFile,
      "--dry-run",
      "--json",
    ],
    cli: resolveTiangongLcaCliRuntimeCommand({}),
    localPath: (v) => path.resolve(root, String(v)),
    runJsonCli: (args) => {
      const inputIdx = args.indexOf("--input");
      const outIdx = args.indexOf("--output");
      const doc = JSON.parse(fs.readFileSync(args[inputIdx + 1], "utf8"));
      const digest = createHash("sha256").update(JSON.stringify(doc)).digest("hex");
      const complete = {
        status: "passed",
        type: "process",
        id: procId,
        version: "00.00.001",
        payload_sha256: canonicalPayloadSha256(procRow),
        issue_count: 0,
        issues: [],
        checks: ["schema", "business"],
      };
      fs.writeFileSync(args[outIdx + 1], JSON.stringify(complete));
      const bytes = fs.statSync(args[outIdx + 1]).size;
      return {
        exitCode: 0,
        stderr: "",
        report: {
          schemaVersion: 1,
          operation: "dataset process validate",
          status: "completed",
          outcome: "validation_passed",
          error: null,
          context: { effectiveInput: { contentDigest: digest } },
          artifacts: [{ path: args[outIdx + 1], purpose: "complete_result", bytes }],
          data: { validation: complete },
        },
      };
    },
  });
  assert.ok(procDry);
  assert.equal(procDry.exit_code, 0);
  const procDryReport = procDry.report as Record<string, unknown>;
  assert.deepEqual(procDryReport.reference_files, [
    { path: refFile, bytes: refFact.bytes, sha256: refFact.sha256 },
  ]);
  const qaFile = path.join(root, "process-qa-report.json");
  fs.writeFileSync(
    qaFile,
    JSON.stringify({
      rows_file: procRowsFile,
      reference_evidence: [{ path: refFile, bytes: refFact.bytes, sha256: "f".repeat(64) }],
    }),
  );
  const gateFile = path.join(root, "curation-gate.json");
  fs.writeFileSync(
    gateFile,
    JSON.stringify({ status: "ready", rows_file: procRowsFile, qa_report: qaFile }),
  );
  const refMismatchBlockers = buildEvidenceScopeBlockers({
    repoRoot: root,
    rowsFile: procRowsFile,
    rows: [procRow],
    datasetType: "process",
    evidenceContract: "typed_v4",
    schemaReportArtifact: { path: path.join(root, "s.json"), value: { input_path: procRowsFile } },
    curationGateArtifact: { path: gateFile, value: JSON.parse(fs.readFileSync(gateFile, "utf8")) },
    dryRunReportArtifact: { path: String(procDry.report_file), value: procDryReport },
  });
  assert.ok(
    refMismatchBlockers.some(
      (b) => b.code === "dry_run_report_failed" && String(b.message).includes("QA reference"),
    ),
  );
  // Missing counts.executed in typed dry-run rejected (P2-10)
  const missingExecutedReport = structuredClone(procDryReport);
  delete (missingExecutedReport.counts as Record<string, unknown>).executed;
  const missingExecBlockers = buildEvidenceScopeBlockers({
    repoRoot: root,
    rowsFile: procRowsFile,
    rows: [procRow],
    datasetType: "process",
    requireCurationGate: false,
    evidenceContract: "typed_v4",
    schemaReportArtifact: { path: path.join(root, "s.json"), value: { input_path: procRowsFile } },
    dryRunReportArtifact: { path: String(procDry.report_file), value: missingExecutedReport },
  });
  assert.ok(missingExecBlockers.some((b) => b.code === "dry_run_report_failed"));

  // P1-7 & P2-10: candidate remote verify requires explicit latest_version property and actual blockers array / safe-int counts
  const flowId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  const flowRow = {
    flowDataSet: {
      flowInformation: { dataSetInformation: { "common:UUID": flowId } },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  };
  const flowRowsFile = path.join(root, "flow-r12.jsonl");
  fs.writeFileSync(flowRowsFile, `${JSON.stringify(flowRow)}\n`);
  const flowRowsSha = createHash("sha256").update(fs.readFileSync(flowRowsFile)).digest("hex");
  const flowDryOut = path.join(root, "flow-dry-r12");
  const flowDryStage = runTypedV4DryRunStage({
    stage: "flow_dry_run",
    argv: [
      "flow",
      "publish-version",
      "--input-file",
      flowRowsFile,
      "--out-dir",
      flowDryOut,
      "--dry-run",
      "--json",
    ],
    cli: resolveTiangongLcaCliRuntimeCommand({}),
    localPath: (v) => path.resolve(root, String(v)),
    runJsonCli: (args) => {
      const inputIdx = args.indexOf("--input");
      const outIdx = args.indexOf("--output");
      const doc = JSON.parse(fs.readFileSync(args[inputIdx + 1], "utf8"));
      const digest = createHash("sha256").update(JSON.stringify(doc)).digest("hex");
      const complete = {
        status: "passed",
        type: "flow",
        id: flowId,
        version: "00.00.001",
        payload_sha256: canonicalPayloadSha256(flowRow),
        issue_count: 0,
        issues: [],
        checks: ["schema", "business"],
      };
      fs.writeFileSync(args[outIdx + 1], JSON.stringify(complete));
      const bytes = fs.statSync(args[outIdx + 1]).size;
      return {
        exitCode: 0,
        stderr: "",
        report: {
          schemaVersion: 1,
          operation: "dataset flow validate",
          status: "completed",
          outcome: "validation_passed",
          error: null,
          context: { effectiveInput: { contentDigest: digest } },
          artifacts: [{ path: args[outIdx + 1], purpose: "complete_result", bytes }],
          data: { validation: complete },
        },
      };
    },
  });
  assert.ok(flowDryStage);
  assert.equal(flowDryStage.exit_code, 0);
  const flowSuccessList = JSON.parse(
    fs.readFileSync(
      String((flowDryStage.report as Record<string, Record<string, unknown>>).files.success_list),
      "utf8",
    ),
  ) as Array<Record<string, unknown>>;
  assert.equal(flowSuccessList[0].operation, "validation_prepared");

  // P1-7: missing latest_version on candidate root check rejected; non-array blockers rejected (P2-10)
  const candMissingLatest = {
    schema: TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
    status: "passed_remote_verification",
    root_policy: "candidate",
    compare_root_payload: false,
    target_user_id: USER_ID,
    environment: TEST_ENV,
    input_path: flowRowsFile,
    input_sha256: flowRowsSha,
    counts: {
      rows: 1,
      checked: 1,
      blockers: 0,
      root_readback_checks: 0,
      root_payload_mismatches: 0,
    },
    blockers: [],
    checks: [
      {
        row_index: 0,
        role: "root",
        table: "flows",
        id: flowId,
        version: "00.00.001",
        path: "/flowDataSet",
        status: "ok",
        exact_version: null,
      },
    ],
    files: {},
  };
  for (const [label, mutated] of [
    ["missing-latest-version", candMissingLatest],
    [
      "non-array-blockers",
      {
        ...candMissingLatest,
        blockers: { not: "array" },
        checks: [{ ...candMissingLatest.checks[0], latest_version: null }],
      },
    ],
    [
      "coerced-string-rows",
      {
        ...candMissingLatest,
        counts: { ...candMissingLatest.counts, rows: "1" },
        checks: [{ ...candMissingLatest.checks[0], latest_version: null }],
      },
    ],
  ] as const) {
    const rvBlockers = buildEvidenceScopeBlockers({
      repoRoot: root,
      rowsFile: flowRowsFile,
      rows: [flowRow],
      datasetType: "flow",
      requireCurationGate: false,
      evidenceContract: "typed_v4",
      expectedTargetUserId: USER_ID,
      expectedEnvironment: TEST_ENV,
      expectedRootPolicy: "candidate",
      expectedCompareRootPayload: false,
      schemaReportArtifact: {
        path: path.join(root, "s.json"),
        value: { input_path: flowRowsFile },
      },
      dryRunReportArtifact: {
        path: String(flowDryStage.report_file),
        value: flowDryStage.report as Record<string, unknown>,
      },
      remoteVerifyArtifact: { path: path.join(root, `${label}.json`), value: mutated },
    });
    assert.ok(
      rvBlockers.some((b) => b.code === "remote_verify_failed"),
      label,
    );
  }

  // P2-8: mutation manifest derives flow operation ("insert" vs "update_existing") from qualified remote verify
  const flowSchemaPath = path.join(root, "flow-schema.json");
  const flowCleanupPath = path.join(root, "flow-cleanup.json");
  fs.writeFileSync(
    flowSchemaPath,
    JSON.stringify({
      input_path: flowRowsFile,
      rows: [{ id: flowId, version: "00.00.001", status: "valid" }],
    }),
  );
  fs.writeFileSync(
    flowCleanupPath,
    JSON.stringify({ status: "completed", cleaned_rows_file: flowRowsFile }),
  );
  const candRvPath = path.join(root, "flow-rv-candidate.json");
  fs.writeFileSync(
    candRvPath,
    JSON.stringify({
      ...candMissingLatest,
      checks: [{ ...candMissingLatest.checks[0], latest_version: null }],
    }),
  );
  const existingRvPath = path.join(root, "flow-rv-existing.json");
  fs.writeFileSync(
    existingRvPath,
    JSON.stringify({
      ...candMissingLatest,
      root_policy: "existing",
      checks: [
        {
          ...candMissingLatest.checks[0],
          exact_version: "00.00.001",
          latest_version: "00.00.001",
          remote_user_id: USER_ID,
          remote_state_code: 0,
        },
      ],
    }),
  );
  const candManifest = runDatasetMutationManifest({
    repoRoot: root,
    options: {
      type: "flow",
      rowsFile: flowRowsFile,
      schemaReport: flowSchemaPath,
      cleanupReport: flowCleanupPath,
      dryRunReport: String(flowDryStage.report_file),
      remoteVerifyReport: candRvPath,
      requireCurationGate: false,
      targetUserId: USER_ID,
      rootPolicy: "candidate",
      outDir: path.join(root, "manifest-cand"),
    },
    trustedContext: {
      evidenceContract: "typed_v4",
      verifiedProjectRef: "qgzvkongdjqiiamzbbts",
      verifiedUserId: USER_ID,
      expectedRootPolicy: "candidate",
      expectedCompareRootPayload: false,
    },
  });
  assert.equal(candManifest.status, "ready_for_remote_write", JSON.stringify(candManifest));
  const candItems = fs
    .readFileSync(
      path.join(root, String((candManifest.files as Record<string, unknown>).items)),
      "utf8",
    )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(candItems[0].operation, "insert");

  const existingManifest = runDatasetMutationManifest({
    repoRoot: root,
    options: {
      type: "flow",
      rowsFile: flowRowsFile,
      schemaReport: flowSchemaPath,
      cleanupReport: flowCleanupPath,
      dryRunReport: String(flowDryStage.report_file),
      remoteVerifyReport: existingRvPath,
      requireCurationGate: false,
      targetUserId: USER_ID,
      rootPolicy: "existing",
      outDir: path.join(root, "manifest-existing"),
    },
    trustedContext: {
      evidenceContract: "typed_v4",
      verifiedProjectRef: "qgzvkongdjqiiamzbbts",
      verifiedUserId: USER_ID,
      expectedRootPolicy: "existing",
      expectedCompareRootPayload: false,
    },
  });
  assert.equal(existingManifest.status, "ready_for_remote_write", JSON.stringify(existingManifest));
  const existingItems = fs
    .readFileSync(
      path.join(root, String((existingManifest.files as Record<string, unknown>).items)),
      "utf8",
    )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(existingItems[0].operation, "update_existing");
});

test("Round 13 trust boundaries: ready-scope readback proof, .bin shim checks, null installedCli, secondary handoff artifacts, typed verify verbs, diagnostic redaction, and process reference rosters", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-r13-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const factOf = (role: string, filePath: string) => {
    const bytes = fs.readFileSync(filePath);
    return {
      role,
      path: path.relative(root, filePath),
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  };

  // P1-2: .bin shim verification for retained runtime + npm -p / pnpm / yarn launcher tightening
  const fakeNoShim = path.join(root, "proj-no-shim");
  const noShimPkgDir = path.join(fakeNoShim, "node_modules", "@tiangong-lca", "cli");
  fs.mkdirSync(path.join(noShimPkgDir, "bin"), { recursive: true });
  const noShimBin = path.join(noShimPkgDir, "bin", "tiangong-lca.js");
  fs.writeFileSync(noShimBin, "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(noShimPkgDir, "package.json"),
    JSON.stringify({
      name: "@tiangong-lca/cli",
      version: "0.1.28",
      bin: { "tiangong-lca": "./bin/tiangong-lca.js" },
    }),
  );
  assert.equal(
    detectRemovedV4BatchCommand(["pnpm", "exec", "tiangong-lca", "dataset", "verify-remote"], {
      repoRoot,
      cwd: fakeNoShim,
    }),
    "unqualified_cli_runtime:dataset verify-remote",
    "0.1.28 package without .bin/tiangong-lca shim must fail closed",
  );

  // .bin/tiangong-lca pointing to installed 0.4.6 inside a 0.1.28 project MUST fail closed
  const fakeWrongShim = path.join(root, "proj-wrong-shim");
  const wrongPkgDir = path.join(fakeWrongShim, "node_modules", "@tiangong-lca", "cli");
  fs.mkdirSync(path.join(wrongPkgDir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(fakeWrongShim, "node_modules", ".bin"), { recursive: true });
  fs.writeFileSync(path.join(wrongPkgDir, "bin", "tiangong-lca.js"), "#!/usr/bin/env node\n", {
    mode: 0o755,
  });
  fs.writeFileSync(
    path.join(wrongPkgDir, "package.json"),
    JSON.stringify({
      name: "@tiangong-lca/cli",
      version: "0.1.28",
      bin: { "tiangong-lca": "./bin/tiangong-lca.js" },
    }),
  );
  fs.symlinkSync(
    installedCli.binPath,
    path.join(fakeWrongShim, "node_modules", ".bin", "tiangong-lca"),
  );
  assert.equal(
    detectRemovedV4BatchCommand(["pnpm", "exec", "tiangong-lca", "dataset", "verify-remote"], {
      repoRoot,
      cwd: fakeWrongShim,
    }),
    "dataset verify-remote",
    ".bin shim pointing to 0.4.6 must fail closed even if package.json says 0.1.28",
  );

  // Valid .bin/tiangong-lca symlinked to declared 0.1.28 pkg.bin IS positively qualified retained
  const validRetainedProj = path.join(root, "proj-valid-retained");
  const validPkgDir = path.join(validRetainedProj, "node_modules", "@tiangong-lca", "cli");
  fs.mkdirSync(path.join(validPkgDir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(validRetainedProj, "node_modules", ".bin"), { recursive: true });
  const validBin = path.join(validPkgDir, "bin", "tiangong-lca.js");
  fs.writeFileSync(validBin, "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(validPkgDir, "package.json"),
    JSON.stringify({
      name: "@tiangong-lca/cli",
      version: "0.1.28",
      bin: { "tiangong-lca": "./bin/tiangong-lca.js" },
    }),
  );
  fs.symlinkSync(validBin, path.join(validRetainedProj, "node_modules", ".bin", "tiangong-lca"));
  assert.equal(
    detectRemovedV4BatchCommand(["pnpm", "exec", "tiangong-lca", "dataset", "verify-remote"], {
      repoRoot,
      cwd: validRetainedProj,
    }),
    "unqualified_cli_runtime:dataset verify-remote",
    "arbitrary project .bin shim without authorized TIANGONG_LCA_CLI_BIN binding fails closed",
  );
  assert.equal(
    detectRemovedV4BatchCommand(["pnpm", "exec", "tiangong-lca", "dataset", "verify-remote"], {
      repoRoot,
      cwd: validRetainedProj,
      env: { TIANGONG_LCA_CLI_BIN: validBin },
    }),
    null,
    "verified .bin shim pointing to declared 0.1.28 bin is allowed when authorized via TIANGONG_LCA_CLI_BIN",
  );

  // Tightened npm -p / pnpm non-exec / yarn non-exec launcher syntax
  for (const argv of [
    [
      "npm",
      "exec",
      "-p",
      "@tiangong-lca/cli@0.1.28",
      "--",
      "tiangong-lca",
      "dataset",
      "verify-remote",
    ],
    [
      "npm",
      "exec",
      "--package=@tiangong-lca/cli@0.1.28",
      "--",
      "tiangong-lca",
      "dataset",
      "verify-remote",
    ],
    ["pnpm", "custom-script", "dataset", "verify-remote"],
    ["yarn", "custom-script", "dataset", "verify-remote"],
  ]) {
    assert.equal(
      detectRemovedV4BatchCommand(argv, { repoRoot, cwd: validRetainedProj }),
      "unsupported_launcher_syntax",
      JSON.stringify(argv),
    );
  }

  // P1-3: Runtime resolution failure (empty repoRoot without node_modules) MUST NOT disable guard
  const emptyRepo = path.join(root, "empty-repo");
  fs.mkdirSync(emptyRepo, { recursive: true });
  const unqualifiedBin = path.join(emptyRepo, "fake-cli.js");
  fs.writeFileSync(unqualifiedBin, "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o755 });
  assert.equal(
    detectRemovedV4BatchCommand([unqualifiedBin, "dataset", "verify-remote"], {
      repoRoot: emptyRepo,
      cwd: emptyRepo,
      env: {},
    }),
    "unqualified_cli_runtime:dataset verify-remote",
  );
  const blockedStage = buildRemovedV4RuntimeStage({
    stage: "verify-remote",
    repoRoot: emptyRepo,
    cwd: emptyRepo,
    cli: {
      command: unqualifiedBin,
      spawn_args: ["dataset", "verify-remote"],
      display: `${unqualifiedBin} dataset verify-remote`,
      package: null,
    },
    cliArgs: ["dataset", "verify-remote"],
    env: {},
    resolveInstalled: () => {
      throw new Error("missing installed cli");
    },
  });
  assert.ok(blockedStage && blockedStage.exit_code === 2);
  const allowedRetainedStage = buildRemovedV4RuntimeStage({
    stage: "verify-remote",
    repoRoot: emptyRepo,
    cwd: emptyRepo,
    cli: {
      command: validBin,
      spawn_args: ["dataset", "verify-remote"],
      display: `${validBin} dataset verify-remote`,
      package: "@tiangong-lca/cli@0.1.28",
    },
    cliArgs: ["dataset", "verify-remote"],
    env: { TIANGONG_LCA_CLI_BIN: validBin },
    resolveInstalled: () => {
      throw new Error("missing installed cli");
    },
  });
  assert.equal(allowedRetainedStage, null);

  // P1-4 & P1-5: Secondary handoff artifacts (precommit + review_artifacts) & typed verify verb restrictions
  const contactId = "11111111-2222-4333-8444-555555555555";
  const singleContact = contactPayload(contactId, new Date("2026-08-25T12:36:00.000Z"));
  const singleRowFile = path.join(root, "single-contact.json");
  const twoRowFile = path.join(root, "two-contacts.jsonl");
  const contractFile = path.join(root, "exec-contract.json");
  const intentFile = path.join(root, "ref-intent.json");
  const precommitFile = path.join(root, "ref-precommit.json");
  const reviewFile = path.join(root, "ref-review.json");
  const driftedReviewFile = path.join(root, "ref-review-drifted.json");
  fs.writeFileSync(singleRowFile, JSON.stringify(singleContact));
  fs.writeFileSync(
    twoRowFile,
    `${JSON.stringify(singleContact)}\n${JSON.stringify(singleContact)}\n`,
  );
  fs.writeFileSync(contractFile, JSON.stringify({ contract: 1 }));
  fs.writeFileSync(intentFile, JSON.stringify({ intent: 1 }));
  fs.writeFileSync(precommitFile, JSON.stringify({ precommit: 1 }));
  fs.writeFileSync(reviewFile, JSON.stringify({ review: 1 }));
  fs.writeFileSync(driftedReviewFile, JSON.stringify({ review: 2 }));

  const retainedCli = createQualifiedRetainedLegacyCliStub(path.join(root, "r13-retained"));
  const goodRetainedCommit = createFoundryCommandSpec({
    executable: retainedCli,
    argv: [
      "dataset",
      "save-draft",
      "--type",
      "contact",
      "--input",
      "single-contact.json",
      "--out-dir",
      "out/commit/contact-save-draft",
      "--execution-contract",
      "exec-contract.json",
      "--target-user-id",
      USER_ID,
      "--commit",
    ],
    binding: {
      artifacts: [
        factOf("final_rows", singleRowFile),
        factOf("execution_contract", contractFile),
        factOf("reference_intent", intentFile),
        factOf("reference_precommit", precommitFile),
        factOf("reference_review", reviewFile),
      ],
    },
  });
  const goodRetainedVerify = createFoundryCommandSpec({
    executable: retainedCli,
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      "single-contact.json",
      "--out-dir",
      "out/verify",
      "--reference-intent-file",
      "ref-intent.json",
      "--target-user-id",
      USER_ID,
      "--state-code",
      "0",
      "--compare-root-payload",
    ],
    binding: {
      artifacts: [
        factOf("final_rows", singleRowFile),
        factOf("execution_contract", contractFile),
        factOf("reference_intent", intentFile),
        factOf("reference_precommit", precommitFile),
        factOf("reference_review", reviewFile),
      ],
    },
  });
  const realShapePlan = {
    dataset_type: "contact",
    target_user_id: USER_ID,
    verified_user_id: USER_ID,
    verified_project_ref: "fixture",
    account_mode: "ordinary",
    expected_state_code: "0",
    execution_contract: { artifact: factOf("execution_contract", contractFile) },
    reference_intent: {
      artifact: factOf("reference_intent", intentFile),
      precommit_artifact: factOf("reference_precommit", precommitFile),
      review_artifacts: [factOf("reference_review", reviewFile)],
    },
    files: {
      expected_commit_report_dir: "out/commit",
      expected_post_write_verify_dir: "out/verify",
    },
  };
  const handoffMatchOpts = {
    cwd: root,
    repoRoot: root,
    env: {
      TIANGONG_LCA_CLI_BIN: retainedCli,
      FOUNDRY_VERIFIED_USER_ID: USER_ID,
      FOUNDRY_VERIFIED_PROJECT_REF: "fixture",
      FOUNDRY_ACCOUNT_MODE: "ordinary",
    },
    resolveArtifactPath: (p: string) => path.resolve(root, p),
    handoffPlan: realShapePlan,
  };
  assert.equal(
    commandSpecArtifactsMatch(goodRetainedCommit, goodRetainedVerify, handoffMatchOpts),
    true,
  );
  // Drifted review_artifacts or missing precommit_artifact in plan rejected
  assert.equal(
    commandSpecArtifactsMatch(goodRetainedCommit, goodRetainedVerify, {
      ...handoffMatchOpts,
      handoffPlan: {
        ...realShapePlan,
        reference_intent: {
          ...realShapePlan.reference_intent,
          review_artifacts: [factOf("reference_review", driftedReviewFile)],
        },
      },
    }),
    false,
  );
  assert.equal(
    commandSpecArtifactsMatch(goodRetainedCommit, goodRetainedVerify, {
      ...handoffMatchOpts,
      handoffPlan: {
        ...realShapePlan,
        reference_intent: {
          artifact: factOf("reference_intent", intentFile),
        },
      },
    }),
    false,
  );

  // P1-5: Typed 0.4.6 incompatible verify/commit verbs rejected; single-row create (with typed_write_request)+get accepted
  const writeRequestFile = path.join(root, "contact-create-request.json");
  fs.writeFileSync(
    writeRequestFile,
    JSON.stringify({
      id: contactId,
      version: "00.00.001",
      requestId: "req-r14-contact-1",
      expectedActor: USER_ID,
      expectedEnvironment: TEST_ENV,
      content: singleContact,
    }),
  );
  const singleContactArtifacts = [factOf("final_rows", singleRowFile)];
  const v4CreateCommit = createFoundryCommandSpec({
    executable: installedCli.binPath,
    argv: ["dataset", "contact", "create", "--input", "contact-create-request.json", "--json"],
    binding: {
      artifacts: [
        factOf("final_rows", singleRowFile),
        factOf("typed_write_request", writeRequestFile),
      ],
    },
  });
  const v4GetVerify = createFoundryCommandSpec({
    executable: installedCli.binPath,
    argv: ["dataset", "contact", "get", "--id", contactId, "--version", "00.00.001", "--json"],
    binding: { artifacts: singleContactArtifacts },
  });
  const v4Opts = {
    cwd: root,
    repoRoot,
    env: {
      FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
      FOUNDRY_VERIFIED_USER_ID: USER_ID,
    },
    resolveArtifactPath: (p: string) => path.resolve(root, p),
  };
  assert.equal(commandSpecArtifactsMatch(v4CreateCommit, v4GetVerify, v4Opts), true);
  // Raw final-rows file passed directly as --input to typed create MUST be rejected
  assert.equal(
    commandSpecArtifactsMatch(
      createFoundryCommandSpec({
        executable: installedCli.binPath,
        argv: ["dataset", "contact", "create", "--input", "single-contact.json", "--json"],
        binding: { artifacts: singleContactArtifacts },
      }),
      v4GetVerify,
      v4Opts,
    ),
    false,
  );
  // --help on typed commit MUST be rejected
  assert.equal(
    commandSpecArtifactsMatch(
      createFoundryCommandSpec({
        executable: installedCli.binPath,
        argv: [
          "dataset",
          "contact",
          "create",
          "--input",
          "contact-create-request.json",
          "--json",
          "--help",
        ],
        binding: {
          artifacts: [
            factOf("final_rows", singleRowFile),
            factOf("typed_write_request", writeRequestFile),
          ],
        },
      }),
      v4GetVerify,
      v4Opts,
    ),
    false,
  );
  for (const badVerifyArgv of [
    ["dataset", "contact", "versions", "--id", contactId, "--json"],
    ["dataset", "contact", "list", "--json"],
    [
      "dataset",
      "contact",
      "list-references",
      "--id",
      contactId,
      "--version",
      "00.00.001",
      "--json",
    ],
    [
      "dataset",
      "contact",
      "get",
      "--input",
      "single-contact.json",
      "--id",
      contactId,
      "--version",
      "00.00.001",
      "--json",
    ],
    [
      "dataset",
      "contact",
      "get",
      "--id",
      "99999999-9999-4999-8999-999999999999",
      "--version",
      "00.00.001",
      "--json",
    ],
  ]) {
    assert.equal(
      commandSpecArtifactsMatch(
        v4CreateCommit,
        createFoundryCommandSpec({
          executable: installedCli.binPath,
          argv: badVerifyArgv,
          binding: { artifacts: singleContactArtifacts },
        }),
        v4Opts,
      ),
      false,
      JSON.stringify(badVerifyArgv),
    );
  }
  assert.equal(
    commandSpecArtifactsMatch(
      createFoundryCommandSpec({
        executable: installedCli.binPath,
        argv: ["dataset", "batch-apply", "--input", "single-contact.json"],
        binding: { artifacts: singleContactArtifacts },
      }),
      v4GetVerify,
      v4Opts,
    ),
    false,
  );
  // Multi-row bound file cannot pair with single-row typed get
  const twoRowArtifacts = [factOf("final_rows", twoRowFile)];
  assert.equal(
    commandSpecArtifactsMatch(
      createFoundryCommandSpec({
        executable: installedCli.binPath,
        argv: ["dataset", "contact", "create", "--input", "two-contacts.jsonl", "--json"],
        binding: { artifacts: twoRowArtifacts },
      }),
      createFoundryCommandSpec({
        executable: installedCli.binPath,
        argv: ["dataset", "contact", "get", "--id", contactId, "--version", "00.00.001", "--json"],
        binding: { artifacts: twoRowArtifacts },
      }),
      v4Opts,
    ),
    false,
  );

  // P1-1 & P1-7: Production ready-scope executor rejects node -e, stale reports, wrong owner/hash, and validates typed get readback
  const prodExec = createReadyScopeCommandExecutor({
    resolveArtifactPath: (p) => path.resolve(root, p),
    repoRelativePath: (p) => path.relative(root, p),
  });
  const nodeCommit = createFoundryCommandSpec({
    executable: process.execPath,
    argv: ["-e", "console.log('ok')"],
    binding: { artifacts: [factOf("scope_rows", singleRowFile)] },
  });
  const nodeVerify = createFoundryCommandSpec({
    executable: process.execPath,
    argv: ["-e", "console.log('ok')"],
    binding: { artifacts: [factOf("scope_rows", singleRowFile)] },
  });
  const pairRes = prodExec.qualifyPair(nodeCommit, nodeVerify, {
    cwd: root,
    environment: {},
    logDir: path.join(root, "prod-logs"),
    token: "node-pair",
  });
  assert.equal(pairRes.ok, false, "production ready-scope must reject unrecognized node -e specs");

  // Typed get readback check: accepts exact owner/origin/state/hash, rejects wrong owner or payload drift
  const validGetStdout = JSON.stringify(
    getFoundEnvelope("contact", contactId, "00.00.001", "00.00.001", 0, USER_ID, singleContact)
      .report,
  );
  const v4VerifyOk = verifyReadyScopeReadbackEvidence({
    spec: v4GetVerify,
    cwd: root,
    env: {
      FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
      FOUNDRY_VERIFIED_USER_ID: USER_ID,
    },
    resolveArtifactPath: (p) => path.resolve(root, p),
    stdout: validGetStdout,
  });
  assert.equal(v4VerifyOk.ok, true, JSON.stringify(v4VerifyOk));
  const v4VerifyWrongOwner = verifyReadyScopeReadbackEvidence({
    spec: v4GetVerify,
    cwd: root,
    env: {
      FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
      FOUNDRY_VERIFIED_USER_ID: "other-user",
    },
    resolveArtifactPath: (p) => path.resolve(root, p),
    stdout: validGetStdout,
  });
  assert.equal(v4VerifyWrongOwner.ok, false);

  // Stale pre-existing remote-verification-report.json rejected by snapshot comparison
  const staleDir = path.join(root, "stale-verify-out");
  const staleOutputs = path.join(staleDir, "outputs");
  fs.mkdirSync(staleOutputs, { recursive: true });
  const staleChecksPath = path.join(staleOutputs, "remote-verification.jsonl");
  const staleReportPath = path.join(staleOutputs, "remote-verification-report.json");
  const contactSha = canonicalPayloadSha256(singleContact);
  fs.writeFileSync(
    staleChecksPath,
    `${JSON.stringify({
      role: "root",
      table: "contacts",
      id: contactId,
      version: "00.00.001",
      row_index: 0,
      path: "/contactDataSet#readback",
      status: "ok",
      local_payload_sha256: contactSha,
      remote_payload_sha256: contactSha,
      remote_user_id: USER_ID,
      remote_state_code: 0,
    })}\n`,
  );
  fs.writeFileSync(
    staleReportPath,
    JSON.stringify({
      status: "passed_remote_verification",
      input_path: singleRowFile,
      input_sha256: factOf("final_rows", singleRowFile).sha256,
      compare_root_payload: true,
      target_user_id: USER_ID,
      state_code: 0,
      counts: { rows: 1, blockers: 0, root_readback_checks: 1, root_payload_mismatches: 0 },
      blockers: [],
      files: { report: staleReportPath, checks: staleChecksPath },
    }),
  );
  const staleSpec = createFoundryCommandSpec({
    executable: retainedCli,
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      "single-contact.json",
      "--out-dir",
      "stale-verify-out",
      "--target-user-id",
      USER_ID,
      "--state-code",
      "0",
      "--compare-root-payload",
    ],
    binding: { artifacts: [factOf("final_rows", singleRowFile)] },
  });
  const preSnap = snapshotVerifyReportBeforeRun(staleSpec, root);
  const staleRes = verifyReadyScopeReadbackEvidence({
    spec: staleSpec,
    cwd: root,
    env: {},
    resolveArtifactPath: (p) => path.resolve(root, p),
    stdout: "",
    preRunSnapshot: preSnap,
  });
  assert.equal(staleRes.ok, false);
  assert.match(staleRes.error, /stale/u);
  // Freshly written report (no pre-existing file in snapshot) passes exact-root proof under verified session
  assert.equal(
    verifyReadyScopeReadbackEvidence({
      spec: staleSpec,
      cwd: root,
      env: {},
      resolveArtifactPath: (p) => path.resolve(root, p),
      stdout: "",
      preRunSnapshot: {
        startedAtMs: Date.now(),
        reportPath: staleReportPath,
        existed: false,
        mtimeMs: 0,
        ctimeMs: 0,
        sha256: null,
      },
    }).ok,
    false,
  );
  const freshRes = verifyReadyScopeReadbackEvidence({
    spec: staleSpec,
    cwd: root,
    env: {
      FOUNDRY_VERIFIED_USER_ID: USER_ID,
      FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
    },
    resolveArtifactPath: (p) => path.resolve(root, p),
    stdout: "",
    preRunSnapshot: {
      startedAtMs: Date.now(),
      reportPath: staleReportPath,
      existed: false,
      mtimeMs: 0,
      ctimeMs: 0,
      sha256: null,
    },
  });
  assert.equal(freshRes.ok, true, JSON.stringify(freshRes));

  // P1-6: Secret redaction in nested objects, runTiangongJsonStage, and runJsonCli
  const redactedObj = redactDiagnosticValue({
    nested: [{ Authorization: "Bearer secret-jwt-val", access_token: "tok-123", safe: "ok" }],
  }) as { nested: Array<Record<string, unknown>> };
  assert.equal(redactedObj.nested[0].safe, "ok");
  assert.equal(redactedObj.nested[0].access_token, "[REDACTED]");
  assert.doesNotMatch(JSON.stringify(redactedObj), /secret-jwt-val|tok-123/u);

  const prevBin = process.env.TIANGONG_LCA_CLI_BIN;
  process.env.TIANGONG_LCA_CLI_BIN = process.execPath;
  try {
    const rt = createFoundryRuntimeUtils({ parseScalar: (v) => v, repoRoot: root });
    const stageOut = rt.runTiangongJsonStage("secret-json-stage", [
      "-e",
      'console.log(JSON.stringify({ status: "failed", token: "sb_secret_r13_test_1234567890", msg: "Bearer r13-secret-token" })); console.error("apikey=r13-stderr-key");',
    ]);
    assert.doesNotMatch(
      JSON.stringify({ report: stageOut.report, stderr: stageOut.stderr }),
      /sb_secret_r13_test_1234567890|r13-secret-token|r13-stderr-key/u,
    );
    assert.match(JSON.stringify(stageOut.report), /\[REDACTED\]/u);
    assert.match(String(stageOut.stderr), /\[REDACTED\]/u);
  } finally {
    if (prevBin === undefined) delete process.env.TIANGONG_LCA_CLI_BIN;
    else process.env.TIANGONG_LCA_CLI_BIN = prevBin;
  }
  const secretCliScript = path.join(root, "secret-wrapper-cli.js");
  fs.writeFileSync(
    secretCliScript,
    '#!/usr/bin/env node\nconsole.log(JSON.stringify({ status: "failed", error: "Authorization: Bearer wrapper-secret-token-xyz", refresh_token: "ref-xyz" }));\nconsole.error("password=wrapper-stderr-pass");\n',
    { mode: 0o755 },
  );
  const wrappers = createCliWrapperCommands({
    repoRoot: root,
    appendOption: (args, opt, val) => {
      if (val !== undefined && val !== null) args.push(opt, String(val));
    },
    appendRepeatedOptions: () => {},
    resolveTiangongLcaCliBin: () => secretCliScript,
    resolveTiangongLcaCliCommand: () => ({
      command: process.execPath,
      args: [secretCliScript],
      display: secretCliScript,
      package: null,
    }),
  });
  const wrapperOut = wrappers.runDatasetPatchApply({ input: singleRowFile, patch: contractFile });
  assert.doesNotMatch(
    JSON.stringify(wrapperOut),
    /wrapper-secret-token-xyz|ref-xyz|wrapper-stderr-pass/u,
  );
  assert.match(JSON.stringify(wrapperOut), /\[REDACTED\]/u);

  // P2-8: Process dry-run reference reconciliation rejects missing cleanup/QA reference rosters and unlisted selectedReferenceFile
  const procRowFile = path.join(root, "proc-rows.jsonl");
  const refFlowFile = path.join(root, "ref-flows.jsonl");
  const unlistedRefFile = path.join(root, "unlisted-ref.jsonl");
  const progressFile = path.join(root, "progress.jsonl");
  const failuresFile = path.join(root, "failures.jsonl");
  const procId = "22222222-3333-4444-8555-666666666666";
  const procDoc = {
    processDataSet: {
      processInformation: { dataSetInformation: { "common:UUID": procId } },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  };
  fs.writeFileSync(procRowFile, `${JSON.stringify(procDoc)}\n`);
  fs.writeFileSync(refFlowFile, `${JSON.stringify(singleContact)}\n`);
  fs.writeFileSync(unlistedRefFile, `${JSON.stringify(singleContact)}\n`);
  fs.writeFileSync(
    progressFile,
    `${JSON.stringify({ row_index: 0, dataset_type: "process", id: procId, version: "00.00.001", status: "prepared" })}\n`,
  );
  fs.writeFileSync(failuresFile, "");
  const procDryReport = {
    schema: TYPED_CLI_V4_DRY_RUN_SCHEMA,
    status: "completed",
    mode: "dry_run",
    dry_run: true,
    commit: false,
    requested_type: "process",
    input_sha256: factOf("final_rows", procRowFile).sha256,
    counts: { selected: 1, prepared: 1, failed: 0, executed: 0 },
    files: { progress_jsonl: progressFile, failures_jsonl: failuresFile },
    reference_files: [factOf("reference", refFlowFile)],
  };
  assert.equal(
    validateTypedDryRunEvidence({
      repoRoot: root,
      finalRowsFile: procRowFile,
      rows: [procDoc],
      datasetType: "process",
      dryRunReport: procDryReport,
      cleanupReport: { status: "completed" },
    }).ok,
    false,
    "missing cleanupReport.process_validation_references.files must reject when dryRoster is non-empty",
  );
  assert.equal(
    validateTypedDryRunEvidence({
      repoRoot: root,
      finalRowsFile: procRowFile,
      rows: [procDoc],
      datasetType: "process",
      dryRunReport: procDryReport,
      qaReport: { status: "passed" },
    }).ok,
    false,
    "missing qaReport.reference_evidence must reject when dryRoster is non-empty",
  );
  assert.equal(
    validateTypedDryRunEvidence({
      repoRoot: root,
      finalRowsFile: procRowFile,
      rows: [procDoc],
      datasetType: "process",
      dryRunReport: procDryReport,
      selectedReferenceFile: unlistedRefFile,
    }).ok,
    false,
    "selectedReferenceFile absent from dry-run reference_files roster must reject",
  );

  // P2-11: Production runtime source inventory includes secret-redaction.ts
  const prodRuntimeSrc = fs.readFileSync(
    path.join(repoRoot, "src/cases/production-contact-draft-runtime.ts"),
    "utf8",
  );
  assert.match(prodRuntimeSrc, /src\/lib\/finalize-owners\/secret-redaction\.ts/u);
});

test("Round 14 trust boundaries: shim exec validation, node runtime guard, ready-scope binding, symmetric secondary artifacts, typed commit ack, handoff freshness, closeout strictness, and isolated secret redaction", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-r14-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const factOf = (role: string, filePath: string) => {
    const bytes = fs.readFileSync(filePath);
    return {
      role,
      path: path.relative(root, filePath),
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  };

  // P1-1: Forged shell shim with fake # cmd-shim-target comment MUST fail closed (even with missing installedCli)
  const forgedProj = path.join(root, "forged-shim-proj");
  const forgedPkg = path.join(forgedProj, "node_modules", "@tiangong-lca", "cli");
  fs.mkdirSync(path.join(forgedPkg, "bin"), { recursive: true });
  fs.mkdirSync(path.join(forgedProj, "node_modules", ".bin"), { recursive: true });
  const declaredRetainedBin = path.join(forgedPkg, "bin", "tiangong-lca.js");
  fs.writeFileSync(declaredRetainedBin, "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(forgedPkg, "package.json"),
    JSON.stringify({
      name: "@tiangong-lca/cli",
      version: "0.1.28",
      bin: { "tiangong-lca": "./bin/tiangong-lca.js" },
    }),
  );
  fs.writeFileSync(
    path.join(forgedProj, "node_modules", ".bin", "tiangong-lca"),
    `#!/bin/sh\nexec /bin/echo forged "$@"\n# cmd-shim-target=${declaredRetainedBin}\n`,
    { mode: 0o755 },
  );
  assert.equal(
    detectRemovedV4BatchCommand(["pnpm", "exec", "tiangong-lca", "dataset", "verify-remote"], {
      repoRoot: path.join(root, "no-installed-cli"),
      cwd: forgedProj,
    }),
    "unqualified_cli_runtime:dataset verify-remote",
  );
  // Real installed pnpm .bin/tiangong-lca shim IS recognized as v4
  assert.equal(
    detectRemovedV4BatchCommand(["pnpm", "exec", "tiangong-lca", "dataset", "verify-remote"], {
      repoRoot,
      cwd: repoRoot,
    }),
    "dataset verify-remote",
  );

  // P1-2: buildRemovedV4RuntimeStage blocks TIANGONG_LCA_CLI_BIN=node with cliArgs=["dataset","verify-remote"]
  const nodeBlockedStage = buildRemovedV4RuntimeStage({
    stage: "verify-remote",
    repoRoot: path.join(root, "no-installed-cli"),
    cwd: root,
    cli: {
      command: process.execPath,
      spawn_args: ["dataset", "verify-remote"],
      display: `${process.execPath} dataset verify-remote`,
      package: null,
    },
    cliArgs: ["dataset", "verify-remote"],
    env: {},
    resolveInstalled: () => {
      throw new Error("no installed cli");
    },
  });
  assert.ok(nodeBlockedStage && nodeBlockedStage.exit_code === 2 && !nodeBlockedStage.spawned);

  // P1-3, P1-4, P1-5: Ready-scope account/state/scope binding, symmetric artifacts, complete ref group, typed commit ack
  const retainedCli = createQualifiedRetainedLegacyCliStub(path.join(root, "retained-r14"));
  const procId = "33333333-4444-4555-8666-777777777777";
  const otherProcId = "44444444-5555-4666-8777-888888888888";
  const procRow = {
    processDataSet: {
      processInformation: { dataSetInformation: { "common:UUID": procId } },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  };
  const procFile = path.join(root, "proc.jsonl");
  const intentFile = path.join(root, "intent.json");
  const precommitFile = path.join(root, "precommit.json");
  const reviewFile = path.join(root, "review.json");
  fs.writeFileSync(procFile, `${JSON.stringify(procRow)}\n`);
  fs.writeFileSync(intentFile, '{"intent":1}');
  fs.writeFileSync(precommitFile, '{"pre":1}');
  fs.writeFileSync(reviewFile, '{"rev":1}');

  const baseCommit = createFoundryCommandSpec({
    executable: retainedCli,
    argv: [
      "dataset",
      "save-draft",
      "--type",
      "process",
      "--input",
      "proc.jsonl",
      "--out-dir",
      "out/commit/process-save-draft",
      "--target-user-id",
      USER_ID,
      "--commit",
    ],
    binding: { artifacts: [factOf("final_rows", procFile)] },
  });
  const baseVerify = createFoundryCommandSpec({
    executable: retainedCli,
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      "proc.jsonl",
      "--out-dir",
      "out/verify",
      "--target-user-id",
      USER_ID,
      "--state-code",
      "0",
      "--compare-root-payload",
    ],
    binding: { artifacts: [factOf("final_rows", procFile)] },
  });
  const baseMatchOpts = {
    cwd: root,
    repoRoot: root,
    env: {
      TIANGONG_LCA_CLI_BIN: retainedCli,
      FOUNDRY_VERIFIED_USER_ID: USER_ID,
      FOUNDRY_VERIFIED_PROJECT_REF: "fixture",
    },
    resolveArtifactPath: (p: string) => path.resolve(root, p),
    expectedScope: { datasetType: "process", id: procId, version: "00.00.001" },
  };
  assert.equal(commandSpecArtifactsMatch(baseCommit, baseVerify, baseMatchOpts), true);
  // Missing account/state flags, mismatched FOUNDRY_VERIFIED_USER_ID, state-code 100, wrong scope id all rejected
  assert.equal(
    commandSpecArtifactsMatch(
      createFoundryCommandSpec({
        executable: retainedCli,
        argv: ["dataset", "save-draft", "--type", "process", "--input", "proc.jsonl", "--commit"],
        binding: { artifacts: [factOf("final_rows", procFile)] },
      }),
      createFoundryCommandSpec({
        executable: retainedCli,
        argv: ["dataset", "verify-remote", "--input", "proc.jsonl", "--compare-root-payload"],
        binding: { artifacts: [factOf("final_rows", procFile)] },
      }),
      baseMatchOpts,
    ),
    false,
  );
  assert.equal(
    commandSpecArtifactsMatch(baseCommit, baseVerify, {
      ...baseMatchOpts,
      env: { FOUNDRY_VERIFIED_USER_ID: "different-user-id" },
    }),
    false,
  );
  assert.equal(
    commandSpecArtifactsMatch(
      baseCommit,
      createFoundryCommandSpec({
        executable: retainedCli,
        argv: [
          "dataset",
          "verify-remote",
          "--input",
          "proc.jsonl",
          "--target-user-id",
          USER_ID,
          "--state-code",
          "100",
          "--compare-root-payload",
        ],
        binding: { artifacts: [factOf("final_rows", procFile)] },
      }),
      baseMatchOpts,
    ),
    false,
  );
  assert.equal(
    commandSpecArtifactsMatch(baseCommit, baseVerify, {
      ...baseMatchOpts,
      expectedScope: { datasetType: "process", id: otherProcId, version: "00.00.001" },
    }),
    false,
  );

  // P1-4: Asymmetric artifacts (extra verify artifacts not on commit) & incomplete ref group rejected
  assert.equal(
    commandSpecArtifactsMatch(
      baseCommit,
      createFoundryCommandSpec({
        executable: retainedCli,
        argv: [
          "dataset",
          "verify-remote",
          "--input",
          "proc.jsonl",
          "--reference-intent-file",
          "intent.json",
          "--target-user-id",
          USER_ID,
          "--state-code",
          "0",
          "--compare-root-payload",
        ],
        binding: {
          artifacts: [
            factOf("final_rows", procFile),
            factOf("reference_intent", intentFile),
            factOf("reference_precommit", precommitFile),
            factOf("reference_review", reviewFile),
          ],
        },
      }),
      baseMatchOpts,
    ),
    false,
  );
  assert.equal(
    commandSpecArtifactsMatch(
      createFoundryCommandSpec({
        executable: retainedCli,
        argv: baseCommit.argv,
        binding: {
          artifacts: [factOf("final_rows", procFile), factOf("reference_intent", intentFile)],
        },
      }),
      createFoundryCommandSpec({
        executable: retainedCli,
        argv: [
          "dataset",
          "verify-remote",
          "--input",
          "proc.jsonl",
          "--reference-intent-file",
          "intent.json",
          "--target-user-id",
          USER_ID,
          "--state-code",
          "0",
          "--compare-root-payload",
        ],
        binding: {
          artifacts: [factOf("final_rows", procFile), factOf("reference_intent", intentFile)],
        },
      }),
      baseMatchOpts,
    ),
    false,
  );

  // P1-5: Typed commit stage result validation rejects no-op stdout & accepts valid 0.4.6 envelope; unrelated package file rejected as commit executable
  const contactId = "55555555-6666-4777-8888-999999999999";
  const cDoc = contactPayload(contactId, new Date("2026-08-25T12:36:00.000Z"));
  const cFile = path.join(root, "c.json");
  const cReqFile = path.join(root, "c-req.json");
  fs.writeFileSync(cFile, JSON.stringify(cDoc));
  fs.writeFileSync(
    cReqFile,
    JSON.stringify({
      id: contactId,
      version: "00.00.001",
      requestId: "req-r14-2",
      expectedActor: USER_ID,
      expectedEnvironment: TEST_ENV,
      content: cDoc,
    }),
  );
  const typedCommitSpec = createFoundryCommandSpec({
    executable: installedCli.binPath,
    argv: ["dataset", "contact", "create", "--input", "c-req.json", "--json"],
    binding: {
      artifacts: [factOf("final_rows", cFile), factOf("typed_write_request", cReqFile)],
    },
  });
  const typedGetSpec = createFoundryCommandSpec({
    executable: installedCli.binPath,
    argv: ["dataset", "contact", "get", "--id", contactId, "--version", "00.00.001", "--json"],
    binding: { artifacts: [factOf("final_rows", cFile)] },
  });
  const unrelatedPkgFile = path.join(installedCli.packageRoot, "dist", "src", "main.js");
  assert.equal(
    commandSpecArtifactsMatch(
      createFoundryCommandSpec({
        executable: unrelatedPkgFile,
        argv: ["dataset", "contact", "create", "--input", "c-req.json", "--json"],
        binding: {
          artifacts: [factOf("final_rows", cFile), factOf("typed_write_request", cReqFile)],
        },
      }),
      typedGetSpec,
      {
        cwd: root,
        repoRoot,
        env: {
          FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
          FOUNDRY_VERIFIED_USER_ID: USER_ID,
        },
        resolveArtifactPath: (p) => path.resolve(root, p),
      },
    ),
    false,
    "unrelated file inside installed CLI package must not qualify as typed commit executable",
  );
  assert.equal(
    verifyReadyScopeStageResult({
      stage: "commit",
      spec: typedCommitSpec,
      cwd: root,
      env: {
        FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
        FOUNDRY_VERIFIED_USER_ID: USER_ID,
      },
      resolveArtifactPath: (p) => path.resolve(root, p),
      stdout: "Usage: tiangong-lca dataset contact create [options]\n",
    }).ok,
    false,
  );
  const cDocDigest = createHash("sha256").update(JSON.stringify(cDoc)).digest("hex");
  assert.equal(
    verifyReadyScopeStageResult({
      stage: "commit",
      spec: typedCommitSpec,
      cwd: root,
      env: {
        FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
        FOUNDRY_VERIFIED_USER_ID: USER_ID,
      },
      resolveArtifactPath: (p) => path.resolve(root, p),
      stdout: JSON.stringify({
        schemaVersion: 1,
        operation: "dataset contact create",
        status: "completed",
        outcome: "dataset_written",
        error: null,
        context: {
          environment: TEST_ENV,
          actor: { id: USER_ID, source: "online" },
          requestId: "req-r14-2",
          effectiveInput: {
            id: contactId,
            version: "00.00.001",
            action: "create",
            contentDigest: cDocDigest,
          },
          observation: { source: "remote", time: "2026-08-25T12:36:01.000Z" },
        },
        data: {
          subject: { type: "contact", id: contactId, version: "00.00.001" },
          contentDigest: cDocDigest,
          stage: "readback",
          acknowledged: true,
          acknowledgement: { received: true, ok: true },
          readback: {
            contentMatchesIntent: true,
            subject: { type: "contact", id: contactId, version: "00.00.001" },
          },
        },
      }),
    }).ok,
    true,
  );

  // P1-6: Missing --out-dir when handoffPlan declares expected_*_dir rejected; stale pre-existing verify report rejected even when verify spawns and exits 0
  assert.equal(
    commandSpecArtifactsMatch(baseCommit, baseVerify, {
      ...baseMatchOpts,
      handoffPlan: {
        dataset_type: "process",
        target_user_id: USER_ID,
        expected_state_code: "0",
        files: {
          expected_commit_report_dir: "out/c",
          expected_post_write_verify_dir: "out/v",
        },
      },
    }),
    false,
  );
  const staleHandoffRoot = path.join(root, "stale-handoff");
  const staleVerifyReport = path.join(
    staleHandoffRoot,
    "out",
    "verify",
    "outputs",
    "remote-verification-report.json",
  );
  fs.mkdirSync(path.dirname(staleVerifyReport), { recursive: true });
  fs.writeFileSync(staleVerifyReport, JSON.stringify({ status: "passed_remote_verification" }));
  const stalePlanPath = path.join(staleHandoffRoot, "handoff.json");
  const staleRowsPath = path.join(staleHandoffRoot, "rows.jsonl");
  fs.writeFileSync(staleRowsPath, `${JSON.stringify(procRow)}\n`);
  const staleFact = {
    role: "final_rows",
    path: "rows.jsonl",
    bytes: fs.statSync(staleRowsPath).size,
    sha256: createHash("sha256").update(fs.readFileSync(staleRowsPath)).digest("hex"),
  };
  const staleCommitSpec = createFoundryCommandSpec({
    executable: retainedCli,
    argv: [
      "process",
      "save-draft",
      "--input",
      "rows.jsonl",
      "--out-dir",
      "out/commit/process-save-draft",
      "--target-user-id",
      USER_ID,
      "--commit",
    ],
    binding: { artifacts: [staleFact] },
  });
  const staleVerifySpec = createFoundryCommandSpec({
    executable: retainedCli,
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      "rows.jsonl",
      "--out-dir",
      "out/verify",
      "--target-user-id",
      USER_ID,
      "--state-code",
      "0",
      "--compare-root-payload",
    ],
    binding: { artifacts: [staleFact] },
  });
  fs.writeFileSync(
    stalePlanPath,
    JSON.stringify({
      status: "ready_for_explicit_commit",
      dataset_type: "process",
      target_user_id: USER_ID,
      verified_user_id: USER_ID,
      verified_project_ref: "fixture",
      account_mode: "ordinary",
      expected_state_code: "0",
      final_rows_artifact: staleFact,
      commands: { commit: staleCommitSpec, post_write_verify: staleVerifySpec },
      files: {
        expected_commit_report_dir: "out/commit",
        expected_post_write_verify_dir: "out/verify",
      },
    }),
  );
  const staleCommitReport = path.join(
    staleHandoffRoot,
    "out",
    "commit",
    "process-save-draft",
    "outputs",
    "save-draft-rpc",
    "summary.json",
  );
  const staleBatchRes = await createBatchPostWriteHandoffService({
    processExecutable: process.execPath,
    foundryEntryPath: path.join(repoRoot, "src/dev-cli.ts"),
    repoRoot: staleHandoffRoot,
    environment: {
      TIANGONG_LCA_CLI_BIN: retainedCli,
      FOUNDRY_VERIFIED_USER_ID: USER_ID,
      FOUNDRY_VERIFIED_PROJECT_REF: "fixture",
      FOUNDRY_ACCOUNT_MODE: "ordinary",
    },
    resolveRepoPath: (v) => (typeof v === "string" ? path.resolve(staleHandoffRoot, v) : null),
    repoRelative: (p) => (p ? path.relative(staleHandoffRoot, p) : null),
    fileExists: (p) => Boolean(p && fs.existsSync(p)),
    readJson: (p) => JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>,
    findFiles: () => [],
    joinPath: (...parts) => path.join(...parts),
    basename: (p) => path.basename(p),
    asText: (v) => String(v ?? ""),
    integerOption: () => 1,
    assertReceiptBoundHandoffAccount: () => {},
    assertCommandSpecBindsArtifact: (v) => v as ReturnType<typeof createFoundryCommandSpec>,
    assertCommandSpecArtifactsCurrent: (v) => v,
    runStage: async ({ stage }) => {
      if (stage.endsWith(".commit")) {
        fs.mkdirSync(path.dirname(staleCommitReport), { recursive: true });
        fs.writeFileSync(staleCommitReport, JSON.stringify({ status: "completed" }));
      }
      // post_write_verify spawns and exits 0 WITHOUT updating pre-existing staleVerifyReport
      return { stage, exit_code: 0, spawned: true };
    },
    sleep: async () => {},
    traceHashNormalizationAllowed: () => false,
    acceptTraceHashOnlyRemoteVerificationMismatch: () => ({ accepted: false }),
  }).execute({
    handoffPlanPath: stalePlanPath,
    ledgerDir: path.join(staleHandoffRoot, "ledger"),
    outDir: path.join(staleHandoffRoot, "handoff-out"),
    logDir: path.join(staleHandoffRoot, "logs"),
    label: "process",
  });
  assert.equal(
    staleBatchRes.status,
    "failed",
    "untouched pre-existing verify report must not pass",
  );
  assert.equal(staleBatchRes.commit_dispatched, true);

  // P1-7: Post-write closeout rejects contradictory origin/input_sha/compare_root_payload/non-ok ref/caller override/over-executed count/blocked status
  const cSha = canonicalPayloadSha256(cDoc);
  const cRawSha = createHash("sha256").update(fs.readFileSync(cFile)).digest("hex");
  const coRoot = path.join(root, "closeout-r14");
  fs.mkdirSync(coRoot, { recursive: true });
  const coFinalize = path.join(coRoot, "finalize.json");
  const coManifest = path.join(coRoot, "manifest.json");
  const coHandoff = path.join(coRoot, "handoff.json");
  const coCommit = path.join(coRoot, "commit.json");
  const coVerify = path.join(coRoot, "verify.json");
  const coChecks = path.join(coRoot, "checks.jsonl");
  const okLookup = {
    role: "root",
    table: "contacts",
    id: contactId,
    version: "00.00.001",
    row_index: 0,
    path: "/contactDataSet",
    status: "ok",
    exact_version: "00.00.001",
    latest_version: "00.00.001",
    remote_user_id: USER_ID,
    remote_state_code: 0,
  };
  const okCheck = {
    role: "root",
    table: "contacts",
    id: contactId,
    version: "00.00.001",
    row_index: 0,
    path: "/contactDataSet#readback",
    status: "ok",
    exact_version: "00.00.001",
    local_payload_sha256: cSha,
    remote_payload_sha256: cSha,
    remote_user_id: USER_ID,
    remote_state_code: 0,
  };
  fs.writeFileSync(
    coFinalize,
    JSON.stringify({
      status: "ready_for_remote_write",
      dataset_type: "contact",
      profile: "generic",
      files: { final_rows: cFile, mutation_manifest: coManifest },
    }),
  );
  fs.writeFileSync(
    coManifest,
    JSON.stringify({
      status: "ready_for_remote_write",
      dataset_type: "contact",
      profile: "generic",
      rows_file: cFile,
      files: { final_rows: cFile },
    }),
  );
  fs.writeFileSync(
    coHandoff,
    JSON.stringify({
      status: "ready_for_explicit_commit",
      dataset_type: "contact",
      profile: "generic",
      account_mode: "ordinary",
      verified_project_ref: "qgzvkongdjqiiamzbbts",
      target_user_id: USER_ID,
      expected_state_code: "0",
      finalize_report: coFinalize,
      mutation_manifest: coManifest,
      final_rows_file: cFile,
      final_rows_artifact: factOf("final_rows", cFile),
      files: { final_rows: cFile },
    }),
  );
  const coApp = createFoundryApplication({ repoRoot: root });
  const runCloseoutCase = async (
    name: string,
    commitOverride: Record<string, unknown>,
    verifyOverride: Record<string, unknown>,
    checksList: unknown[],
    extraOpts: Record<string, unknown> = {},
  ) => {
    fs.writeFileSync(
      coCommit,
      JSON.stringify({
        status: "completed",
        mode: "commit",
        commit: true,
        input_path: cFile,
        counts: { selected: 1, executed: 1, success_count: 1, failed: 0 },
        ...commitOverride,
      }),
    );
    fs.writeFileSync(coChecks, checksList.map((r) => JSON.stringify(r)).join("\n") + "\n");
    fs.writeFileSync(
      coVerify,
      JSON.stringify({
        schema: TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
        status: "passed_remote_verification",
        environment: TEST_ENV,
        target_user_id: USER_ID,
        state_code: 0,
        input_path: cFile,
        input_sha256: cRawSha,
        compare_root_payload: true,
        counts: {
          rows: 1,
          checked: checksList.length,
          blockers: 0,
          root_readback_checks: 1,
          root_payload_mismatches: 0,
        },
        blockers: [],
        files: { report: coVerify, checks: coChecks },
        ...verifyOverride,
      }),
    );
    return (await coApp.execute("dataset-post-write-closeout", {
      handoffPlan: coHandoff,
      commitReport: coCommit,
      postWriteVerifyReport: coVerify,
      outDir: path.join(coRoot, `out-${name}`),
      ...extraOpts,
    })) as Record<string, unknown>;
  };
  const okRefChecks = collectPayloadReferenceOccurrences(cDoc, "contacts").map((ref) => ({
    role: "reference",
    table: ref.table,
    id: ref.id,
    version: ref.version,
    row_index: 0,
    path: ref.path,
    status: "ok",
    exact_version: ref.version,
    latest_version: ref.version,
    remote_state_code: 100,
    remote_user_id: null,
  }));
  const baselineCloseout = await runCloseoutCase("baseline-ok", {}, {}, [
    okLookup,
    okCheck,
    ...okRefChecks,
  ]);
  assert.equal(baselineCloseout.status, "completed", JSON.stringify(baselineCloseout.blockers));
  assert.equal(
    (
      await runCloseoutCase("wrong-origin", {}, { environment: "https://other.supabase.co" }, [
        okCheck,
      ])
    ).status,
    "blocked",
  );
  assert.equal(
    (await runCloseoutCase("wrong-sha", {}, { input_sha256: "f".repeat(64) }, [okCheck])).status,
    "blocked",
  );
  assert.equal(
    (await runCloseoutCase("compare-false", {}, { compare_root_payload: false }, [okCheck])).status,
    "blocked",
  );
  assert.equal(
    (
      await runCloseoutCase("missing-ref", {}, {}, [
        okCheck,
        {
          role: "reference",
          table: "sources",
          id: "11111111-1111-4111-8111-111111111111",
          version: "00.00.001",
          status: "missing_dataset",
        },
      ])
    ).status,
    "blocked",
  );
  assert.equal(
    (await runCloseoutCase("override-user", {}, {}, [okCheck], { targetUserId: "other-user" }))
      .status,
    "blocked",
  );
  assert.equal(
    (
      await runCloseoutCase(
        "over-executed",
        { counts: { selected: 1, executed: 2, success_count: 2, failed: 0 } },
        {},
        [okCheck],
      )
    ).status,
    "blocked",
  );
  assert.equal(
    (await runCloseoutCase("blocked-commit-status", { status: "blocked" }, {}, [okCheck])).status,
    "blocked",
  );

  // P1-8: Secret redaction covers opaque token, truncated JSON, known secret in JSON key, and accepted-diff rejects secret-bearing reports without spreading extra fields
  assert.doesNotMatch(
    JSON.stringify(redactDiagnosticValue({ token: "opaque-tok-999" })),
    /opaque-tok-999/u,
  );
  assert.doesNotMatch(
    redactCredentialText('{"access_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.trunc'),
    /eyJhbGci/u,
  );
  const secretInKey = redactDiagnosticValue({ "my-secret-val": "ok" }, ["my-secret-val"]);
  assert.doesNotMatch(JSON.stringify(secretInKey), /my-secret-val/u);

  const secretVerifyPath = path.join(root, "secret-verify.json");
  const secretChecksPath = path.join(root, "secret-checks.jsonl");
  fs.writeFileSync(
    secretChecksPath,
    `${JSON.stringify({ ...okCheck, status: "payload_mismatch" })}\n`,
  );
  fs.writeFileSync(
    secretVerifyPath,
    JSON.stringify({
      status: "blocked_remote_verification",
      refresh_token: "leaked-refresh-token-r14",
      input_path: cFile,
      counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
      blockers: [
        {
          code: "payload_mismatch",
          role: "root",
          table: "contacts",
          id: contactId,
          version: "00.00.001",
          row_index: 0,
          path: "/contactDataSet#readback",
        },
      ],
      files: { report: secretVerifyPath, checks: secretChecksPath },
    }),
  );
  const secretDiffRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: secretVerifyPath,
    outDir: path.join(root, "secret-diff-out"),
    repoRoot: root,
    runCliGet: () => ({ ok: true, payload: cDoc }),
  });
  assert.equal(secretDiffRes.accepted, false);
  assert.equal(secretDiffRes.reason, "verify_report_contains_secret_material");

  // P1-8: runJsonCli preserves raw business payload so unequal payloads containing Bearer-shaped text are NOT mutated to equal hashes
  const mkContactWithShortName = (shortName: string) => ({
    contactDataSet: {
      contactInformation: {
        dataSetInformation: {
          "common:UUID": contactId,
          "common:shortName": { "@xml:lang": "en", "#text": shortName },
        },
      },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  });
  const contactA = mkContactWithShortName("Bearer alpha-111");
  const contactB = mkContactWithShortName("Bearer beta-222");
  const rawRowAFile = path.join(root, "raw-a.jsonl");
  fs.writeFileSync(rawRowAFile, `${JSON.stringify(contactA)}\n`);
  const fakeGetScript = path.join(root, "fake-get-raw-b.js");
  fs.writeFileSync(
    fakeGetScript,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[2] === "versions") {
  console.log(JSON.stringify({ schemaVersion: 1, operation: "dataset contact versions", status: "completed", outcome: "versions_listed", error: null, context: { environment: ${JSON.stringify(TEST_ENV)}, subjects: [{ type: "contact", id: ${JSON.stringify(contactId)}, version: "00.00.001", owner: ${JSON.stringify(USER_ID)}, stateCode: 0 }] }, completeness: { returned: 1, hasMore: false, nextCursor: null, truncated: false }, data: { items: [{ id: ${JSON.stringify(contactId)}, version: "00.00.001", owner: ${JSON.stringify(USER_ID)}, stateCode: 0 }] } }));
  process.exit(0);
}
console.log(JSON.stringify(${JSON.stringify(getFoundEnvelope("contact", contactId, "00.00.001", "00.00.001", 0, USER_ID, contactB).report)}));
`,
    { mode: 0o755 },
  );
  const wrappersForRaw = createCliWrapperCommands({
    repoRoot: root,
    executionEnvironment: { FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts" },
    appendOption: (args, opt, val) => {
      if (val !== undefined && val !== null) args.push(opt, String(val));
    },
    appendRepeatedOptions: () => {},
    resolveTiangongLcaCliBin: () => fakeGetScript,
    resolveTiangongLcaCliCommand: () => ({
      command: process.execPath,
      args: [fakeGetScript],
      display: fakeGetScript,
      package: "@tiangong-lca/cli@0.4.6",
      package_version: "0.4.6",
    }),
  });
  const rawRvStage = wrappersForRaw.runDatasetFinalizeCliStage("verify-raw-isolation", [
    "dataset",
    "verify-remote",
    "--input",
    rawRowAFile,
    "--out-dir",
    path.join(root, "rv-raw-iso"),
    "--root-policy",
    "existing",
    "--target-user-id",
    USER_ID,
    "--state-code",
    "0",
    "--compare-root-payload",
  ]);
  assert.ok(
    rawRvStage && rawRvStage.exit_code !== 0,
    "unequal payloads with Bearer-shaped text must NOT collide",
  );
  assert.equal((rawRvStage.report as { status?: string }).status, "blocked_remote_verification");

  // P2-9: Integrated default-runtime typed 0.4.6 dry-run -> dataset-mutation-manifest (rejects legacy report on default 0.4.6, accepts real 0.4.6 typed report)
  const intRoot = path.join(root, "integrated-typed-manifest");
  fs.mkdirSync(intRoot, { recursive: true });
  const intContactId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  const intDoc = contactPayload(intContactId, new Date("2026-08-25T12:36:00.000Z"));
  const intRowsFile = path.join(intRoot, "contact.cleaned.jsonl");
  const intSchemaReport = path.join(intRoot, "schema.json");
  const intCleanupReport = path.join(intRoot, "cleanup.json");
  const intLegacyDryRun = path.join(intRoot, "legacy-dry-run.json");
  const intLegacyProgress = path.join(intRoot, "legacy-progress.jsonl");
  const intLegacyFailures = path.join(intRoot, "legacy-failures.jsonl");
  fs.writeFileSync(intRowsFile, `${JSON.stringify(intDoc)}\n`);
  fs.writeFileSync(
    intSchemaReport,
    JSON.stringify({
      status: "completed",
      input_path: intRowsFile,
      counts: { invalid_rows: 0, valid_rows: 1 },
      rows: [
        {
          index: 0,
          id: intContactId,
          version: "00.00.001",
          type: "contact",
          status: "valid",
          issues: [],
        },
      ],
    }),
  );
  fs.writeFileSync(
    intCleanupReport,
    JSON.stringify({
      status: "completed",
      rows_file: intRowsFile,
      cleaned_rows_file: intRowsFile,
      files: { cleaned_rows: intRowsFile },
    }),
  );
  fs.writeFileSync(
    intLegacyProgress,
    `${JSON.stringify({ id: intContactId, version: "00.00.001", status: "prepared" })}\n`,
  );
  fs.writeFileSync(intLegacyFailures, "");
  fs.writeFileSync(
    intLegacyDryRun,
    JSON.stringify({
      status: "completed",
      mode: "dry-run",
      commit: false,
      input_path: intRowsFile,
      files: { progress_jsonl: intLegacyProgress, failures_jsonl: intLegacyFailures },
    }),
  );

  const defaultApp = createFoundryApplication({ repoRoot: intRoot });
  const legacyBlocked = (await defaultApp.execute("dataset-mutation-manifest", {
    type: "contact",
    rowsFile: intRowsFile,
    schemaReport: intSchemaReport,
    cleanupReport: intCleanupReport,
    dryRunReport: intLegacyDryRun,
    requireCurationGate: false,
    targetUserId: USER_ID,
    outDir: path.join(intRoot, "manifest-legacy-rejected"),
  })) as { status: string; items: Array<{ blockers: Array<{ code: string }> }> };
  assert.equal(legacyBlocked.status, "blocked");
  assert.ok(legacyBlocked.items[0].blockers.some((b) => b.code === "dry_run_report_failed"));

  // Real installed CLI 0.4.6 offline contact validation via runTypedV4DryRunStage passes default manifest!
  const realDryOut = path.join(intRoot, "real-v4-dry-run");
  const realDryStage = runTypedV4DryRunStage({
    stage: "contact-dry-run",
    argv: [
      "dataset",
      "save-draft",
      "--type",
      "contact",
      "--input",
      intRowsFile,
      "--out-dir",
      realDryOut,
      "--dry-run",
    ],
    cli: {
      command: process.execPath,
      args: [installedCli.binPath],
      package_version: installedCli.packageVersion,
    },
    localPath: (p) => path.resolve(intRoot, String(p)),
    runJsonCli: (cliArgs) => {
      const r = spawnSync(process.execPath, [installedCli.binPath, ...cliArgs], {
        encoding: "utf8",
        shell: false,
      });
      return {
        exitCode: r.status ?? 1,
        report: JSON.parse(r.stdout || "{}") as Record<string, unknown>,
        stderr: r.stderr || "",
      };
    },
  });
  assert.ok(realDryStage && realDryStage.exit_code === 0 && realDryStage.report_file);
  const typedAccepted = (await defaultApp.execute("dataset-mutation-manifest", {
    type: "contact",
    rowsFile: intRowsFile,
    schemaReport: intSchemaReport,
    cleanupReport: intCleanupReport,
    dryRunReport: String(realDryStage.report_file),
    requireCurationGate: false,
    targetUserId: USER_ID,
    outDir: path.join(intRoot, "manifest-typed-accepted"),
  })) as { status: string };
  assert.equal(typedAccepted.status, "ready_for_remote_write", JSON.stringify(typedAccepted));
});

test("Round 15 trust boundaries: real 0.4.6 write ack, strict node/prefix/version/account/state/subdir/checks/counters/redaction/request allowlist", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-r15-trust-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const retainedCli = createQualifiedRetainedLegacyCliStub(path.join(root, "retained-cli"));
  const factOf = (role: string, filePath: string) => {
    const bytes = fs.readFileSync(filePath);
    return {
      role,
      path: path.relative(root, filePath),
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  };
  const envAuth = {
    FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
    FOUNDRY_VERIFIED_USER_ID: USER_ID,
    FOUNDRY_ACCOUNT_MODE: "ordinary",
  };
  const contactId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
  const cDoc = contactPayload(contactId, new Date("2026-08-25T12:36:00.000Z"));
  const cDigest = createHash("sha256").update(JSON.stringify(cDoc)).digest("hex");
  const cFile = path.join(root, "contact.json");
  const cReqFile = path.join(root, "contact-req.json");
  fs.writeFileSync(cFile, JSON.stringify(cDoc));
  fs.writeFileSync(
    cReqFile,
    JSON.stringify({
      id: contactId,
      version: "00.00.001",
      requestId: "req-r15-1",
      expectedActor: USER_ID,
      expectedEnvironment: TEST_ENV,
      content: cDoc,
    }),
  );
  const typedCommitSpec = createFoundryCommandSpec({
    executable: installedCli.binPath,
    argv: ["dataset", "contact", "create", "--input", "contact-req.json", "--json"],
    binding: { artifacts: [factOf("final_rows", cFile), factOf("typed_write_request", cReqFile)] },
  });
  const typedGetSpec = createFoundryCommandSpec({
    executable: installedCli.binPath,
    argv: ["dataset", "contact", "get", "--id", contactId, "--version", "00.00.001", "--json"],
    binding: { artifacts: [factOf("final_rows", cFile)] },
  });

  // P1-1: Reject forged context.subjects / dryRun / preview_completed / wrong requestId; accept real dataset_written envelope
  const realAck = {
    schemaVersion: 1,
    operation: "dataset contact create",
    status: "completed",
    outcome: "dataset_written",
    error: null,
    context: {
      environment: TEST_ENV,
      actor: { id: USER_ID, source: "online" },
      requestId: "req-r15-1",
      effectiveInput: {
        id: contactId,
        version: "00.00.001",
        action: "create",
        contentDigest: cDigest,
      },
      observation: { source: "remote", time: "2026-08-25T12:36:01.000Z" },
    },
    data: {
      subject: { type: "contact", id: contactId, version: "00.00.001" },
      contentDigest: cDigest,
      stage: "readback",
      acknowledged: true,
      acknowledgement: { received: true, ok: true },
      readback: {
        contentMatchesIntent: true,
        subject: { type: "contact", id: contactId, version: "00.00.001" },
      },
    },
  };
  assert.equal(
    verifyReadyScopeStageResult({
      stage: "commit",
      spec: typedCommitSpec,
      cwd: root,
      env: envAuth,
      resolveArtifactPath: (p) => path.resolve(root, p),
      stdout: JSON.stringify(realAck),
    }).ok,
    true,
  );
  for (const badAck of [
    {
      schemaVersion: 1,
      operation: "dataset contact create",
      status: "completed",
      error: null,
      context: {
        environment: TEST_ENV,
        subjects: [
          { type: "contact", id: contactId, version: "00.00.001", owner: USER_ID, stateCode: 0 },
        ],
      },
    },
    { ...realAck, outcome: "preview_completed", completeness: { dryRun: true } },
    { ...realAck, context: { ...realAck.context, requestId: "wrong-req" } },
    { ...realAck, data: { ...realAck.data, acknowledged: false } },
    {
      ...realAck,
      data: {
        ...realAck.data,
        readback: { ...realAck.data.readback, contentMatchesIntent: false },
      },
    },
  ]) {
    assert.equal(
      verifyReadyScopeStageResult({
        stage: "commit",
        spec: typedCommitSpec,
        cwd: root,
        env: envAuth,
        resolveArtifactPath: (p) => path.resolve(root, p),
        stdout: JSON.stringify(badAck),
      }).ok,
      false,
    );
  }

  // P1-2: Reject fake node binary, node preload flags (--import), and env wrappers for positive qualification & retained exemption
  const fakeNodeDir = path.join(root, "fake-node");
  fs.mkdirSync(fakeNodeDir, { recursive: true });
  const fakeNode = path.join(fakeNodeDir, "node");
  fs.writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.ok(
    detectRemovedV4BatchCommand([fakeNode, retainedCli, "dataset", "save-draft"], {
      repoRoot,
      cwd: root,
    }),
  );
  assert.ok(
    detectRemovedV4BatchCommand(
      [process.execPath, "--import", "evil.mjs", retainedCli, "dataset", "save-draft"],
      { repoRoot, cwd: root },
    ),
  );
  assert.ok(
    detectRemovedV4BatchCommand(
      ["env", "NODE_OPTIONS=--import=evil.mjs", retainedCli, "dataset", "save-draft"],
      { repoRoot, cwd: root },
    ),
  );
  for (const badExecArgv of [
    [fakeNode, installedCli.binPath, ...typedCommitSpec.argv],
    [process.execPath, "--import", "evil.mjs", installedCli.binPath, ...typedCommitSpec.argv],
    ["env", "FOO=1", installedCli.binPath, ...typedCommitSpec.argv],
  ]) {
    assert.equal(
      commandSpecArtifactsMatch(
        createFoundryCommandSpec({
          executable: badExecArgv[0],
          argv: badExecArgv.slice(1),
          binding: typedCommitSpec.binding,
        }),
        typedGetSpec,
        { cwd: root, repoRoot, env: envAuth, resolveArtifactPath: (p) => path.resolve(root, p) },
      ),
      false,
    );
  }

  // P1-3: TIANGONG_LCA_CLI_BIN=process.execPath is blocked in prefix+cliArgs guard and commit-handoff
  assert.equal(
    detectRemovedV4BatchCommandWithPrefix(
      [process.execPath],
      ["dataset", "verify-remote", "--input", "rows.jsonl"],
      { repoRoot, cwd: root },
    ),
    "unqualified_cli_runtime:dataset verify-remote",
  );

  // P1-4: unwrapStrictDatasetRow rejects top-level vs embedded UUID conflict & missing version; scope runner binds process_version
  const procId = "88888888-1111-4222-8333-444444444444";
  const spoofTopLevel = {
    id: "99999999-1111-4222-8333-444444444444",
    version: "00.00.001",
    processDataSet: {
      processInformation: { dataSetInformation: { "common:UUID": procId } },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.002" },
      },
    },
  };
  assert.equal(unwrapStrictDatasetRow(spoofTopLevel, "process").ok, false);
  const missingVer = {
    processDataSet: {
      processInformation: { dataSetInformation: { "common:UUID": procId } },
      administrativeInformation: { publicationAndOwnership: {} },
    },
  };
  const missingVerRes = unwrapStrictDatasetRow(missingVer, "process");
  assert.equal(missingVerRes.ok && missingVerRes.version === null, true);

  const scopeDir = path.join(root, "scope-ver");
  fs.mkdirSync(scopeDir, { recursive: true });
  const readyScopesFile = path.join(scopeDir, "ready-scopes.jsonl");
  const badVerScopeFile = path.join(scopeDir, "bad-ver-scope.jsonl");
  fs.writeFileSync(
    readyScopesFile,
    `${JSON.stringify({ process_id: procId, process_version: "00.00.001", state: "ready" })}\n`,
  );
  fs.writeFileSync(
    badVerScopeFile,
    `${JSON.stringify({ process_id: procId, process_version: "99.99.999", state: "ready" })}\n`,
  );
  const scopeRunner = createReadyProcessScopeRunner({
    asText: (v) => (v == null ? "" : String(v).trim()),
    ensureArray: <T,>(v: T | readonly T[] | null | undefined): T[] =>
      Array.isArray(v) ? [...v] : v == null ? [] : [v as T],
    fileExists: (p) => Boolean(p && fs.existsSync(p)),
    nowIso: () => "2026-08-25T00:00:00.000Z",
    readJson: (p) => JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>,
    readJsonLines: (p) =>
      fs
        .readFileSync(p, "utf8")
        .trim()
        .split(/\r?\n/u)
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    repoRelativeMaybe: (p) => (p ? path.relative(root, p) : null),
    repoRelativePath: (p) => path.relative(root, p),
    resolveArtifactPath: (p) => path.resolve(root, p),
    writeJson: (p, v) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(v));
    },
    writeJsonLines: (p, rows) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    },
    blockRow: (s) => ({ ...s }),
    buildBlockedScopeReport: () => ({ status: "ok" }),
  });
  const verMismatchRes = (await scopeRunner.run({
    processBundlesDir: scopeDir,
    libraryResolutionPath: path.join(scopeDir, "res.json"),
    resolution: {
      ready_scope_ids: [procId],
      files: { ready_scopes: path.relative(root, readyScopesFile) },
    },
    scopeFile: badVerScopeFile,
    outDir: path.join(scopeDir, "out"),
    parallel: 1,
    commit: true,
    dryRun: false,
    commandCwd: root,
    commandEnvironment: envAuth,
    cliPackage: installedCli.packageSpec,
  })) as { counts: { blocked_scopes_deferred: number } };
  assert.equal(verMismatchRes.counts.blocked_scopes_deferred, 1);

  // P1-5 & P1-6: Reject unverified account, account contradiction, non-draft state 100, wrong commit subdir, and unrelated historical 23505
  const pFile = path.join(root, "proc.jsonl");
  const pDoc = {
    processDataSet: {
      processInformation: { dataSetInformation: { "common:UUID": procId } },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  };
  fs.writeFileSync(pFile, `${JSON.stringify(pDoc)}\n`);
  const pFact = factOf("final_rows", pFile);
  const pCommit = (outDirArg: string) =>
    createFoundryCommandSpec({
      executable: retainedCli,
      argv: [
        "process",
        "save-draft",
        "--input",
        "proc.jsonl",
        "--out-dir",
        outDirArg,
        "--target-user-id",
        USER_ID,
        "--commit",
      ],
      binding: { artifacts: [pFact] },
    });
  const pVerify = (state = "0") =>
    createFoundryCommandSpec({
      executable: retainedCli,
      argv: [
        "dataset",
        "verify-remote",
        "--input",
        "proc.jsonl",
        "--out-dir",
        "out/verify",
        "--target-user-id",
        USER_ID,
        "--state-code",
        state,
        "--compare-root-payload",
      ],
      binding: { artifacts: [pFact] },
    });
  const goodPlan = {
    dataset_type: "process",
    target_user_id: USER_ID,
    verified_user_id: USER_ID,
    verified_project_ref: "qgzvkongdjqiiamzbbts",
    account_mode: "ordinary",
    expected_state_code: "0",
    files: {
      expected_commit_report_dir: "out/commit",
      expected_post_write_verify_dir: "out/verify",
    },
  };
  const envAuthRetained = { ...envAuth, TIANGONG_LCA_CLI_BIN: retainedCli };
  assert.equal(
    commandSpecArtifactsMatch(pCommit("out/commit/process-save-draft"), pVerify("0"), {
      cwd: root,
      repoRoot,
      env: envAuthRetained,
      handoffPlan: goodPlan,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }),
    true,
  );
  // Missing authoritative user rejected even when CLI flags match
  assert.equal(
    commandSpecArtifactsMatch(pCommit("out/commit/process-save-draft"), pVerify("0"), {
      cwd: root,
      repoRoot,
      env: {},
      handoffPlan: { dataset_type: "process", expected_state_code: "0" },
      resolveArtifactPath: (p) => path.resolve(root, p),
    }),
    false,
  );
  // Contradicting verified_user_id vs target_user_id rejected
  assert.equal(
    commandSpecArtifactsMatch(pCommit("out/commit/process-save-draft"), pVerify("0"), {
      cwd: root,
      repoRoot,
      env: envAuth,
      handoffPlan: { ...goodPlan, verified_user_id: "00000000-0000-4000-8000-000000000099" },
      resolveArtifactPath: (p) => path.resolve(root, p),
    }),
    false,
  );
  // Non-draft state 100 rejected
  assert.equal(
    commandSpecArtifactsMatch(pCommit("out/commit/process-save-draft"), pVerify("100"), {
      cwd: root,
      repoRoot,
      env: envAuth,
      handoffPlan: { ...goodPlan, expected_state_code: "100" },
      resolveArtifactPath: (p) => path.resolve(root, p),
    }),
    false,
  );
  // Wrong commit subdir rejected
  assert.equal(
    commandSpecArtifactsMatch(pCommit("out/commit/evil-subdir"), pVerify("0"), {
      cwd: root,
      repoRoot,
      env: envAuth,
      handoffPlan: goodPlan,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }),
    false,
  );

  // P1-6: Unrelated historical 23505 summary in sibling subdir cannot rescue failed process commit
  const histRoot = path.join(root, "hist-23505");
  fs.mkdirSync(histRoot, { recursive: true });
  const histRows = path.join(histRoot, "proc.jsonl");
  fs.writeFileSync(histRows, `${JSON.stringify(pDoc)}\n`);
  const histFact = {
    role: "final_rows",
    path: "proc.jsonl",
    bytes: fs.statSync(histRows).size,
    sha256: createHash("sha256").update(fs.readFileSync(histRows)).digest("hex"),
  };
  const unrelatedSummary = path.join(
    histRoot,
    "out",
    "commit",
    "contact-save-draft",
    "outputs",
    "dataset-save-draft",
    "summary.json",
  );
  fs.mkdirSync(path.dirname(unrelatedSummary), { recursive: true });
  fs.writeFileSync(
    unrelatedSummary,
    JSON.stringify({
      status: "completed_with_failures",
      counts: { selected: 1, failed: 1 },
      rows: [
        {
          id: procId,
          version: "00.00.001",
          status: "failed",
          error: {
            code: "23505",
            details: '{"code":"23505","message":"same id and version already exists"}',
          },
        },
      ],
    }),
  );
  const histPlanPath = path.join(histRoot, "handoff.json");
  fs.writeFileSync(
    histPlanPath,
    JSON.stringify({
      status: "ready_for_explicit_commit",
      dataset_type: "process",
      target_user_id: USER_ID,
      expected_state_code: "0",
      final_rows_artifact: histFact,
      commands: {
        commit: createFoundryCommandSpec({
          executable: retainedCli,
          argv: [
            "process",
            "save-draft",
            "--input",
            "proc.jsonl",
            "--out-dir",
            "out/commit/process-save-draft",
            "--target-user-id",
            USER_ID,
            "--commit",
          ],
          binding: { artifacts: [histFact] },
        }),
        post_write_verify: createFoundryCommandSpec({
          executable: retainedCli,
          argv: [
            "dataset",
            "verify-remote",
            "--input",
            "proc.jsonl",
            "--out-dir",
            "out/verify",
            "--target-user-id",
            USER_ID,
            "--state-code",
            "0",
            "--compare-root-payload",
          ],
          binding: { artifacts: [histFact] },
        }),
      },
      files: {
        expected_commit_report_dir: "out/commit",
        expected_post_write_verify_dir: "out/verify",
      },
    }),
  );
  const histRes = await createBatchPostWriteHandoffService({
    processExecutable: process.execPath,
    foundryEntryPath: path.join(repoRoot, "src/dev-cli.ts"),
    repoRoot: histRoot,
    environment: envAuth,
    resolveRepoPath: (v) => (typeof v === "string" ? path.resolve(histRoot, v) : null),
    repoRelative: (p) => (p ? path.relative(histRoot, p) : null),
    fileExists: (p) => Boolean(p && fs.existsSync(p)),
    readJson: (p) => JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>,
    findFiles: () => [unrelatedSummary],
    joinPath: (...parts) => path.join(...parts),
    basename: (p) => path.basename(p),
    asText: (v) => String(v ?? ""),
    integerOption: () => 1,
    assertReceiptBoundHandoffAccount: () => {},
    assertCommandSpecBindsArtifact: (v) => v as ReturnType<typeof createFoundryCommandSpec>,
    assertCommandSpecArtifactsCurrent: (v) => v,
    runStage: async ({ stage }) => ({ stage, exit_code: 1, spawned: true }),
    sleep: async () => {},
    traceHashNormalizationAllowed: () => false,
    acceptTraceHashOnlyRemoteVerificationMismatch: () => ({ accepted: false }),
  }).execute({
    handoffPlanPath: histPlanPath,
    ledgerDir: path.join(histRoot, "ledger"),
    outDir: path.join(histRoot, "out-run"),
    logDir: path.join(histRoot, "logs"),
    label: "hist",
  });
  assert.equal(histRes.status, "failed");

  // P1-7: Fresh verify report pointing to stale or redirected checks file rejected
  const freshDir = path.join(root, "fresh-checks", "outputs");
  fs.mkdirSync(freshDir, { recursive: true });
  const freshReportPath = path.join(freshDir, "remote-verification-report.json");
  const freshChecksPath = path.join(freshDir, "remote-verification.jsonl");
  const redirectedChecksPath = path.join(root, "elsewhere-checks.jsonl");
  const pSha = canonicalPayloadSha256(pDoc);
  const okCheckLine = `${JSON.stringify({
    role: "root",
    table: "processes",
    id: procId,
    version: "00.00.001",
    row_index: 0,
    path: "/processDataSet#readback",
    status: "ok",
    local_payload_sha256: pSha,
    remote_payload_sha256: pSha,
    remote_user_id: USER_ID,
    remote_state_code: 0,
  })}\n`;
  fs.writeFileSync(freshChecksPath, okCheckLine);
  fs.writeFileSync(redirectedChecksPath, okCheckLine);
  const verifyFreshSpec = createFoundryCommandSpec({
    executable: retainedCli,
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      "proc.jsonl",
      "--out-dir",
      "fresh-checks",
      "--target-user-id",
      USER_ID,
      "--state-code",
      "0",
      "--compare-root-payload",
    ],
    binding: { artifacts: [pFact] },
  });
  const preVerifySnap = snapshotVerifyReportBeforeRun(verifyFreshSpec, root);
  // Write a NEW verify report without touching stale freshChecksPath -> rejected!
  fs.writeFileSync(
    freshReportPath,
    JSON.stringify({
      status: "passed_remote_verification",
      input_path: pFile,
      compare_root_payload: true,
      target_user_id: USER_ID,
      state_code: 0,
      counts: { rows: 1, blockers: 0, root_readback_checks: 1, root_payload_mismatches: 0 },
      blockers: [],
      files: { checks: freshChecksPath },
    }),
  );
  assert.equal(
    verifyReadyScopeReadbackEvidence({
      spec: verifyFreshSpec,
      cwd: root,
      env: envAuth,
      resolveArtifactPath: (p) => path.resolve(root, p),
      stdout: "",
      preRunSnapshot: preVerifySnap,
    }).ok,
    false,
  );
  // Redirected files.checks rejected by both ready-readback & handoff freshness!
  const snapMap = snapshotHandoffReportPaths([freshReportPath, freshChecksPath], {
    fileExists: (p) => fs.existsSync(p),
  });
  fs.writeFileSync(
    freshReportPath,
    JSON.stringify({
      status: "passed_remote_verification",
      input_path: pFile,
      compare_root_payload: true,
      target_user_id: USER_ID,
      state_code: 0,
      counts: { rows: 1, blockers: 0, root_readback_checks: 1, root_payload_mismatches: 0 },
      blockers: [],
      files: { checks: redirectedChecksPath },
    }),
  );
  assert.equal(
    resolveFreshHandoffReportPath(
      [freshReportPath],
      snapMap,
      {
        fileExists: (p) => fs.existsSync(p),
        readJson: (p) => JSON.parse(fs.readFileSync(p, "utf8")),
        resolveRepoPath: (v) => (typeof v === "string" ? path.resolve(root, v) : null),
      },
      () => freshChecksPath,
    ),
    null,
  );

  // P1-8: Closeout rejects contradictory commit counters, non-draft state 100, outside-dir checks, and contradictory non-readback root check
  const coRoot = path.join(root, "closeout-r15");
  fs.mkdirSync(coRoot, { recursive: true });
  const coRows = path.join(coRoot, "proc.jsonl");
  fs.writeFileSync(coRows, `${JSON.stringify(pDoc)}\n`);
  const coFact = {
    role: "final_rows",
    path: "proc.jsonl",
    bytes: fs.statSync(coRows).size,
    sha256: createHash("sha256").update(fs.readFileSync(coRows)).digest("hex"),
  };
  const coFin = path.join(coRoot, "finalize.json");
  const coMan = path.join(coRoot, "manifest.json");
  const coPlan = path.join(coRoot, "handoff.json");
  const coCommit = path.join(coRoot, "commit.json");
  const coVerify = path.join(coRoot, "verify", "report.json");
  const coChecks = path.join(coRoot, "verify", "checks.jsonl");
  fs.mkdirSync(path.dirname(coVerify), { recursive: true });
  fs.writeFileSync(
    coFin,
    JSON.stringify({
      status: "ready_for_remote_write",
      profile: "generic",
      files: { final_rows: "proc.jsonl" },
    }),
  );
  fs.writeFileSync(
    coMan,
    JSON.stringify({
      status: "ready_for_remote_write",
      profile: "generic",
      rows_file: "proc.jsonl",
    }),
  );
  const writeCoPlan = (extra: Record<string, unknown> = {}) =>
    fs.writeFileSync(
      coPlan,
      JSON.stringify({
        status: "ready_for_explicit_commit",
        dataset_type: "process",
        profile: "generic",
        final_rows_file: "proc.jsonl",
        final_rows_artifact: coFact,
        finalize_report: "finalize.json",
        mutation_manifest: "manifest.json",
        target_user_id: USER_ID,
        verified_user_id: USER_ID,
        expected_state_code: "0",
        ...extra,
      }),
    );
  const writeCoCommit = (counts: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    fs.writeFileSync(
      coCommit,
      JSON.stringify({
        status: "completed",
        mode: "commit",
        commit: true,
        input_path: "proc.jsonl",
        counts,
        ...extra,
      }),
    );
  const writeCoVerify = (
    checks: unknown[],
    countsExtra: Record<string, unknown> = {},
    checksRel = "verify/checks.jsonl",
  ) => {
    fs.writeFileSync(coChecks, checks.map((c) => JSON.stringify(c)).join("\n") + "\n");
    fs.writeFileSync(
      coVerify,
      JSON.stringify({
        schema: TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
        status: "passed_remote_verification",
        environment: TEST_ENV,
        input_path: "proc.jsonl",
        input_sha256: pFact.sha256,
        compare_root_payload: true,
        target_user_id: USER_ID,
        state_code: 0,
        counts: {
          rows: 1,
          blockers: 0,
          root_readback_checks: 1,
          root_payload_mismatches: 0,
          checked: checks.length,
          ...countsExtra,
        },
        blockers: [],
        files: { checks: checksRel },
      }),
    );
  };
  const baseRootLookup = {
    role: "root",
    table: "processes",
    id: procId,
    version: "00.00.001",
    row_index: 0,
    path: "/processDataSet",
    status: "ok",
    exact_version: "00.00.001",
    latest_version: "00.00.001",
    remote_user_id: USER_ID,
    remote_state_code: 0,
  };
  const baseReadback = {
    role: "root",
    table: "processes",
    id: procId,
    version: "00.00.001",
    row_index: 0,
    path: "/processDataSet#readback",
    status: "ok",
    exact_version: "00.00.001",
    local_payload_sha256: pSha,
    remote_payload_sha256: pSha,
    remote_user_id: USER_ID,
    remote_state_code: 0,
  };
  const coApp = createFoundryApplication({ repoRoot: coRoot });
  const runCo = async (tag: string) => {
    const prev = {
      FOUNDRY_VERIFIED_USER_ID: process.env.FOUNDRY_VERIFIED_USER_ID,
      FOUNDRY_VERIFIED_PROJECT_REF: process.env.FOUNDRY_VERIFIED_PROJECT_REF,
      TIANGONG_LCA_API_BASE_URL: process.env.TIANGONG_LCA_API_BASE_URL,
      TIANGONG_LCA_CLI_BIN: process.env.TIANGONG_LCA_CLI_BIN,
    };
    process.env.FOUNDRY_VERIFIED_USER_ID = envAuth.FOUNDRY_VERIFIED_USER_ID;
    process.env.FOUNDRY_VERIFIED_PROJECT_REF = envAuth.FOUNDRY_VERIFIED_PROJECT_REF;
    process.env.TIANGONG_LCA_API_BASE_URL = TEST_ENV;
    delete process.env.TIANGONG_LCA_CLI_BIN;
    try {
      return (await coApp.execute("dataset-post-write-closeout", {
        handoffPlan: coPlan,
        commitReport: coCommit,
        postWriteVerifyReport: coVerify,
        outDir: path.join(coRoot, `out-${tag}`),
      })) as { status: string; blockers: Array<{ code: string }> };
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
  // Baseline valid closeout succeeds
  writeCoPlan();
  writeCoCommit({ selected: 1, executed: 1, success_count: 1, failed: 0, failure_count: 0 });
  writeCoVerify([baseRootLookup, baseReadback]);
  assert.equal((await runCo("ok")).status, "completed");
  // Contradictory executed=1, success_count=0, failed=0, failure_count=1 blocked
  writeCoCommit({ selected: 1, executed: 1, success_count: 0, failed: 0, failure_count: 1 });
  assert.equal((await runCo("bad-counts")).status, "blocked");
  // Contradictory non-readback root check (foreign owner) blocked
  writeCoCommit({ selected: 1, executed: 1, success_count: 1, failed: 0 });
  writeCoVerify([
    {
      ...baseReadback,
      path: "/processDataSet",
      remote_user_id: "00000000-0000-4000-8000-000000000099",
    },
    baseReadback,
  ]);
  assert.equal((await runCo("bad-root-lookup")).status, "blocked");
  // Checks file outside verify report dir blocked
  const outsideChecks = path.join(coRoot, "outside-checks.jsonl");
  fs.writeFileSync(outsideChecks, `${JSON.stringify(baseReadback)}\n`);
  writeCoVerify([baseReadback], {}, "outside-checks.jsonl");
  assert.equal((await runCo("outside-checks")).status, "blocked");
  // Non-draft state_code 100 blocked
  writeCoPlan({ expected_state_code: "100" });
  writeCoVerify([{ ...baseReadback, remote_state_code: 100 }]);
  assert.equal((await runCo("state-100")).status, "blocked");

  // P1-9: Redact secrets in CommandSpec display / stage command projections
  const leakToken = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.r15SecretSigValue";
  const secretExecutor = createReadyScopeCommandExecutor({
    resolveArtifactPath: (p) => path.resolve(root, p),
    repoRelativePath: (p) => path.relative(root, p),
    executeCommandSpec: async () => ({
      status: 1,
      stdout: "",
      stderr: "",
      signal: null,
      error: new Error(`Authorization: Bearer ${leakToken}`),
    }),
  });
  const badSpec = {
    ...typedCommitSpec,
    display: `tiangong-lca --authorization "Bearer ${leakToken}"`,
  };
  const leakedStage = await secretExecutor.run(badSpec, {
    cwd: root,
    environment: envAuth,
    logDir: path.join(root, "secret-logs"),
    token: "sec",
    stage: "commit",
  });
  assert.equal(JSON.stringify(leakedStage).includes(leakToken), false);
  const batchHelpers = createLibraryBatchRuntimeHelpers({
    getRuntime: () => ({
      nowIso: () => "2026-08-25T00:00:00.000Z",
      resolveRepoPath: (v) => (typeof v === "string" ? path.resolve(root, v) : null),
      repoRelativeMaybe: (p) => (p ? path.relative(root, p) : null),
      fileExists: (p) => Boolean(p && fs.existsSync(p)),
      directoryExists: (p) => Boolean(p && fs.existsSync(p)),
      readJson: (p) => JSON.parse(fs.readFileSync(p, "utf8")),
      readJsonLines: () => [],
      writeJson: () => {},
      writeJsonLines: () => {},
      asText: (v) => String(v ?? ""),
      booleanOption: Boolean,
      integerOption: () => null,
      normalizedList: () => [],
      shellQuote: (v) => v,
      datasetIdentity: () => ({}),
    }),
    repoRoot: root,
    foundryEntryPath: path.join(repoRoot, "src/dev-cli.ts"),
  });
  const stageCmdRes = await batchHelpers.runStage({
    stage: "secret-cmd",
    command: [process.execPath, "-e", `void "Bearer ${leakToken}"`],
    logDir: path.join(root, "secret-logs"),
  });
  assert.equal(String(stageCmdRes.command).includes(leakToken), false);

  // P2-11: Reject unsupported request field, stub expectedContent on save, and --output/--force flags
  const badFieldReq = path.join(root, "bad-field-req.json");
  fs.writeFileSync(
    badFieldReq,
    JSON.stringify({
      id: contactId,
      version: "00.00.001",
      requestId: "req-r15-bad",
      expectedActor: USER_ID,
      expectedEnvironment: TEST_ENV,
      content: cDoc,
      extraUnsupported: true,
    }),
  );
  assert.equal(
    commandSpecArtifactsMatch(
      createFoundryCommandSpec({
        executable: installedCli.binPath,
        argv: ["dataset", "contact", "create", "--input", "bad-field-req.json", "--json"],
        binding: {
          artifacts: [factOf("final_rows", cFile), factOf("typed_write_request", badFieldReq)],
        },
      }),
      typedGetSpec,
      { cwd: root, repoRoot, env: envAuth, resolveArtifactPath: (p) => path.resolve(root, p) },
    ),
    false,
  );
  const stubSaveReq = path.join(root, "stub-save-req.json");
  fs.writeFileSync(
    stubSaveReq,
    JSON.stringify({
      id: contactId,
      version: "00.00.001",
      requestId: "req-r15-save",
      expectedActor: USER_ID,
      expectedEnvironment: TEST_ENV,
      content: cDoc,
      expectedContent: { id: contactId, version: "00.00.001" },
    }),
  );
  assert.equal(
    commandSpecArtifactsMatch(
      createFoundryCommandSpec({
        executable: installedCli.binPath,
        argv: ["dataset", "contact", "save", "--input", "stub-save-req.json", "--json"],
        binding: {
          artifacts: [factOf("final_rows", cFile), factOf("typed_write_request", stubSaveReq)],
        },
      }),
      typedGetSpec,
      { cwd: root, repoRoot, env: envAuth, resolveArtifactPath: (p) => path.resolve(root, p) },
    ),
    false,
  );
  assert.equal(
    commandSpecArtifactsMatch(
      typedCommitSpec,
      createFoundryCommandSpec({
        executable: installedCli.binPath,
        argv: [
          "dataset",
          "contact",
          "get",
          "--id",
          contactId,
          "--version",
          "00.00.001",
          "--output",
          "out.json",
          "--json",
        ],
        binding: typedGetSpec.binding,
      }),
      { cwd: root, repoRoot, env: envAuth, resolveArtifactPath: (p) => path.resolve(root, p) },
    ),
    false,
  );
});

test("Round 16 trust boundaries: authorized retained binding, node operand PATH, handoff reconciliation, verified account guard, retained commit proof, pre-spawn freshness, closeout strictness, redaction, 23505 recovery, and finalize verified fallback", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foundry-r16-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const retainedA = createQualifiedRetainedLegacyCliStub(path.join(root, "retained-a"));
  const retainedB = createQualifiedRetainedLegacyCliStub(path.join(root, "retained-b"));
  const retainedASha = createHash("sha256").update(fs.readFileSync(retainedA)).digest("hex");
  const procId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
  const procDoc = {
    processDataSet: {
      processInformation: { dataSetInformation: { "common:UUID": procId } },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  };
  const rowsFile = path.join(root, "proc.jsonl");
  fs.writeFileSync(rowsFile, `${JSON.stringify(procDoc)}\n`);
  const rowsBytes = fs.readFileSync(rowsFile);
  const rowsSha = createHash("sha256").update(rowsBytes).digest("hex");
  const rowsFact = {
    role: "final_rows",
    path: "proc.jsonl",
    bytes: rowsBytes.byteLength,
    sha256: rowsSha,
  };
  const authEnv = {
    TIANGONG_LCA_CLI_BIN: retainedA,
    FOUNDRY_RETAINED_CLI_SHA256: retainedASha,
    FOUNDRY_VERIFIED_USER_ID: USER_ID,
    FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
    FOUNDRY_ACCOUNT_MODE: "ordinary",
    TIANGONG_LCA_API_BASE_URL: TEST_ENV,
  };

  // P1-1: Unbound retained stub & mismatched SHA256 fail closed; mixed commit/verify retained binaries fail closed
  assert.equal(
    detectRemovedV4BatchCommand([retainedA, "process", "save-draft", "--commit"], {
      repoRoot,
      cwd: root,
      env: {},
    }),
    "unqualified_cli_runtime:process save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommand([retainedA, "process", "save-draft", "--commit"], {
      repoRoot,
      cwd: root,
      env: { TIANGONG_LCA_CLI_BIN: retainedA, FOUNDRY_RETAINED_CLI_SHA256: "0".repeat(64) },
    }),
    "unqualified_cli_runtime:process save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommand([retainedA, "process", "save-draft", "--commit"], {
      repoRoot,
      cwd: root,
      env: authEnv,
    }),
    null,
  );
  const commitSpecA = createFoundryCommandSpec({
    executable: retainedA,
    argv: [
      "process",
      "save-draft",
      "--input",
      "proc.jsonl",
      "--out-dir",
      "out/commit/process-save-draft",
      "--target-user-id",
      USER_ID,
      "--commit",
    ],
    binding: { artifacts: [rowsFact] },
  });
  const verifySpecA = createFoundryCommandSpec({
    executable: retainedA,
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      "proc.jsonl",
      "--out-dir",
      "out/verify",
      "--target-user-id",
      USER_ID,
      "--state-code",
      "0",
      "--compare-root-payload",
    ],
    binding: { artifacts: [rowsFact] },
  });
  const verifySpecB = createFoundryCommandSpec({
    executable: retainedB,
    argv: verifySpecA.argv,
    binding: verifySpecA.binding,
  });
  const basePlan = {
    dataset_type: "process",
    target_user_id: USER_ID,
    verified_user_id: USER_ID,
    verified_project_ref: "qgzvkongdjqiiamzbbts",
    expected_state_code: "0",
    account_write_guard: {
      target_user_id: USER_ID,
      commit_account_binding: "target_user_id_cli_argument",
      verify_account_binding: "target_user_id_cli_argument",
    },
    files: {
      expected_commit_report_dir: "out/commit",
      expected_post_write_verify_dir: "out/verify",
    },
  };
  assert.equal(
    commandSpecArtifactsMatch(commitSpecA, verifySpecA, {
      cwd: root,
      repoRoot,
      env: authEnv,
      handoffPlan: basePlan,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }),
    true,
  );
  assert.equal(
    commandSpecArtifactsMatch(commitSpecA, verifySpecB, {
      cwd: root,
      repoRoot,
      env: authEnv,
      handoffPlan: basePlan,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }),
    false,
  );

  // P1-2: Node script operand does not fall through to PATH
  const fakePathDir = path.join(root, "fake-path");
  fs.mkdirSync(fakePathDir, { recursive: true });
  fs.symlinkSync(retainedA, path.join(fakePathDir, "tiangong-lca"));
  assert.equal(
    detectRemovedV4BatchCommand([process.execPath, "tiangong-lca", "process", "save-draft"], {
      repoRoot,
      cwd: root,
      env: { ...authEnv, PATH: fakePathDir },
    }),
    "unqualified_cli_runtime:process save-draft",
  );

  // P1-3: Commit handoff reconciles dataset_type, rows file, verified user, and upstream final_rows SHA
  const hFin = path.join(root, "h-finalize.json");
  const hMut = path.join(root, "h-mutation.json");
  fs.writeFileSync(
    hMut,
    JSON.stringify({
      status: "ready_for_remote_write",
      dataset_type: "process",
      profile: "generic",
      rows_file: rowsFile,
      target_user_id: USER_ID,
      counts: { write_candidates: 1 },
      files: {},
    }),
  );
  fs.writeFileSync(
    hFin,
    JSON.stringify({
      status: "ready_for_remote_write",
      dataset_type: "process",
      profile: "generic",
      target_user_id: USER_ID,
      final_rows_artifact: {
        path: "proc.jsonl",
        bytes: rowsBytes.byteLength,
        sha256: "0".repeat(64),
      },
      counts: { location_audit_blockers: 0, write_candidates: 1 },
      files: { final_rows: rowsFile, mutation_manifest: hMut },
    }),
  );
  const withEnv = async <T,>(
    overrides: Record<string, string | undefined>,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const prev = new Map<string, string | undefined>();
    for (const key of Object.keys(overrides)) {
      prev.set(key, process.env[key]);
      const next = overrides[key];
      if (next === undefined) delete process.env[key];
      else process.env[key] = next;
    }
    try {
      return await fn();
    } finally {
      for (const [key, val] of prev.entries()) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    }
  };
  const hApp = createFoundryApplication({ repoRoot: root });
  const hMismatch = (await withEnv(authEnv, () =>
    hApp.execute("dataset-commit-handoff-plan", {
      finalizeReport: hFin,
      type: "flow",
      targetUserId: "00000000-0000-4000-8000-000000000099",
      outDir: path.join(root, "h-out"),
    }),
  )) as { status: string; blockers: Array<{ code: string }> };
  assert.equal(hMismatch.status, "blocked");
  const hCodes = new Set(hMismatch.blockers.map((b) => b.code));
  assert.ok(hCodes.has("commit_handoff_dataset_type_mismatch"));
  assert.ok(hCodes.has("verified_account_target_user_mismatch"));
  assert.ok(hCodes.has("commit_handoff_rows_sha_mismatch"));

  // P1-4: Unverified FOUNDRY_TARGET_USER_ID without FOUNDRY_VERIFIED_* and conflicting account_write_guard rejected
  assert.equal(
    commandSpecArtifactsMatch(commitSpecA, verifySpecA, {
      cwd: root,
      repoRoot,
      env: { TIANGONG_LCA_CLI_BIN: retainedA, FOUNDRY_TARGET_USER_ID: USER_ID },
      handoffPlan: basePlan,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }),
    false,
  );
  assert.equal(
    commandSpecArtifactsMatch(commitSpecA, verifySpecA, {
      cwd: root,
      repoRoot,
      env: authEnv,
      handoffPlan: {
        ...basePlan,
        account_write_guard: { target_user_id: "00000000-0000-4000-8000-000000000099" },
      },
      resolveArtifactPath: (p) => path.resolve(root, p),
    }),
    false,
  );
  assert.throws(() =>
    assertReceiptBoundHandoffAccount(
      {
        target_user_id: USER_ID,
        verified_user_id: USER_ID,
        verified_project_ref: "qgzvkongdjqiiamzbbts",
        account_write_guard: { target_user_id: "00000000-0000-4000-8000-000000000099" },
      },
      authEnv,
    ),
  );

  // P1-5 & P1-6: Node-prefixed retained commit resolves candidates, requires fresh valid commit report, rejects missing --out-dir
  const nodeCommitSpec = createFoundryCommandSpec({
    executable: process.execPath,
    argv: [retainedA, ...commitSpecA.argv],
    binding: commitSpecA.binding,
  });
  const nodeCandidates = handoffCommitCandidatesForSpec(
    nodeCommitSpec,
    (v) => (typeof v === "string" ? path.resolve(root, v) : null),
    (...p) => path.join(...p),
    { cwd: root, repoRoot, env: authEnv },
  );
  assert.equal(
    nodeCandidates[0],
    path.join(root, "out/commit/process-save-draft/outputs/save-draft-rpc/summary.json"),
  );
  const preCommitSnap = snapshotStageOutputBeforeRun(
    "commit",
    nodeCommitSpec,
    root,
    authEnv,
    repoRoot,
  );
  // Missing report rejected
  assert.equal(
    verifyReadyScopeStageResult({
      stage: "commit",
      spec: nodeCommitSpec,
      cwd: root,
      env: authEnv,
      resolveArtifactPath: (p) => path.resolve(root, p),
      stdout: "{}",
      preRunSnapshot: preCommitSnap,
    }).ok,
    false,
  );
  // Fresh dry_run=true or failed row report rejected; fresh clean commit report accepted
  fs.mkdirSync(path.dirname(nodeCandidates[0]), { recursive: true });
  fs.writeFileSync(
    nodeCandidates[0],
    JSON.stringify({
      status: "completed",
      mode: "commit",
      commit: true,
      dry_run: true,
      input_path: rowsFile,
      counts: { selected: 1, executed: 1, failed: 0 },
    }),
  );
  assert.equal(
    verifyReadyScopeStageResult({
      stage: "commit",
      spec: nodeCommitSpec,
      cwd: root,
      env: authEnv,
      resolveArtifactPath: (p) => path.resolve(root, p),
      stdout: "{}",
      preRunSnapshot: preCommitSnap,
    }).ok,
    false,
  );
  fs.writeFileSync(
    nodeCandidates[0],
    JSON.stringify({
      status: "completed",
      mode: "commit",
      commit: true,
      input_path: rowsFile,
      input_sha256: rowsSha,
      target_user_id: USER_ID,
      state_code: 0,
      counts: { selected: 1, executed: 1, failed: 0 },
    }),
  );
  assert.equal(
    verifyReadyScopeStageResult({
      stage: "commit",
      spec: nodeCommitSpec,
      cwd: root,
      env: authEnv,
      resolveArtifactPath: (p) => path.resolve(root, p),
      stdout: "{}",
      preRunSnapshot: preCommitSnap,
    }).ok,
    true,
  );

  // P1-7: reportFileFromCliStage, attachDryRunReportFile, and runRemoteVerifyFinalizeStageBody block spawned=false & stale reports
  const staleDry = path.join(root, "dry/outputs/save-draft-rpc/summary.json");
  fs.mkdirSync(path.dirname(staleDry), { recursive: true });
  fs.writeFileSync(staleDry, JSON.stringify({ status: "prepared" }));
  const rtUtils = createFoundryRuntimeUtils({ parseScalar: (v) => v, repoRoot: root });
  assert.equal(
    rtUtils.reportFileFromCliStage(
      { spawned: false, report: { files: { summary_json: staleDry } } },
      ["files.summary_json"],
      staleDry,
    ),
    null,
  );
  const drySnap = snapshotSingleFile(staleDry);
  const staleDryStage = attachDryRunReportFile({
    stage: { stage: "process_save_draft_dry_run", exit_code: 0, report: {} },
    datasetType: "process",
    supportTypes: ["contact", "source"],
    dryRunOutDir: path.join(root, "dry"),
    prewriteGateReady: true,
    reportFileFromCliStage: rtUtils.reportFileFromCliStage,
    preRunSnap: drySnap,
  });
  assert.equal(staleDryStage.report_file, null);
  const rvBlockers: Array<Record<string, unknown>> = [];
  runRemoteVerifyFinalizeStageBody({
    deps: {
      runTiangongJsonStage: () => ({
        stage: "remote_verify_precommit",
        exit_code: 2,
        spawned: false,
        stderr: "blocked",
        report: { error_code: "cli_v4_legacy_batch_command_removed" },
      }),
      skippedPrewriteStage: rtUtils.skippedPrewriteStage,
      reportFileFromCliStage: rtUtils.reportFileFromCliStage,
      repoRelativeMaybe: rtUtils.repoRelativeMaybe,
      resolveRepoPath: rtUtils.resolveRepoPath,
    },
    remoteOutDir: path.join(root, "rv-stale"),
    remoteArgs: ["dataset", "verify-remote"],
    prewriteGateReady: true,
    prewriteGateBlockers: rvBlockers,
  });
  assert.ok(rvBlockers.some((b) => b.code === "cli_v4_legacy_batch_command_removed"));

  // P1-8 & P2-11: Closeout on default 0.4.6 rejects stripped legacy verify, dry_run/bad-rows commit, and accepts narrow 23505 recovery
  const coDir = path.join(root, "co-r16");
  const coVerifyDir = path.join(coDir, "verify");
  fs.mkdirSync(coVerifyDir, { recursive: true });
  const coFin = path.join(coDir, "fin.json");
  const coMut = path.join(coDir, "mut.json");
  const coPlan = path.join(coDir, "plan.json");
  const coCommit = path.join(coDir, "commit.json");
  const coVerify = path.join(coVerifyDir, "report.json");
  const coChecks = path.join(coVerifyDir, "checks.jsonl");
  const pPayloadSha = canonicalPayloadSha256(procDoc);
  fs.writeFileSync(
    coFin,
    JSON.stringify({
      status: "ready_for_remote_write",
      dataset_type: "process",
      profile: "generic",
      files: { final_rows: rowsFile, mutation_manifest: coMut },
    }),
  );
  fs.writeFileSync(
    coMut,
    JSON.stringify({
      status: "ready_for_remote_write",
      dataset_type: "process",
      profile: "generic",
      rows_file: rowsFile,
      files: {},
    }),
  );
  fs.writeFileSync(
    coPlan,
    JSON.stringify({
      status: "ready_for_explicit_commit",
      dataset_type: "process",
      profile: "generic",
      account_mode: "ordinary",
      target_user_id: USER_ID,
      verified_user_id: USER_ID,
      verified_project_ref: "qgzvkongdjqiiamzbbts",
      expected_state_code: "0",
      finalize_report: coFin,
      mutation_manifest: coMut,
      final_rows_file: rowsFile,
      final_rows_artifact: rowsFact,
      files: { final_rows: rowsFile },
    }),
  );
  const validChecks = [
    {
      role: "root",
      table: "processes",
      id: procId,
      version: "00.00.001",
      row_index: 0,
      path: "/processDataSet",
      status: "ok",
      exact_version: "00.00.001",
      latest_version: "00.00.001",
      remote_user_id: USER_ID,
      remote_state_code: 0,
    },
    {
      role: "root",
      table: "processes",
      id: procId,
      version: "00.00.001",
      row_index: 0,
      path: "/processDataSet#readback",
      status: "ok",
      exact_version: "00.00.001",
      local_payload_sha256: pPayloadSha,
      remote_payload_sha256: pPayloadSha,
      remote_user_id: USER_ID,
      remote_state_code: 0,
    },
  ];
  fs.writeFileSync(coChecks, validChecks.map((c) => JSON.stringify(c)).join("\n") + "\n");
  const defaultV4Env = {
    TIANGONG_LCA_CLI_BIN: undefined,
    FOUNDRY_VERIFIED_USER_ID: USER_ID,
    FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
    TIANGONG_LCA_API_BASE_URL: TEST_ENV,
  };
  const v4App = createFoundryApplication({ repoRoot: root });
  const runV4Closeout = (outSubdir: string) =>
    withEnv(defaultV4Env, () =>
      v4App.execute("dataset-post-write-closeout", {
        handoffPlan: coPlan,
        commitReport: coCommit,
        postWriteVerifyReport: coVerify,
        outDir: path.join(coDir, outSubdir),
      }),
    ) as Promise<{ status: string; blockers: Array<{ code: string }> }>;
  // Stripped legacy verify (no schema/env/input_sha256) MUST fail on default 0.4.6
  fs.writeFileSync(
    coCommit,
    JSON.stringify({
      status: "completed",
      mode: "commit",
      commit: true,
      input_path: rowsFile,
      counts: { selected: 1, executed: 1, failed: 0 },
    }),
  );
  fs.writeFileSync(
    coVerify,
    JSON.stringify({
      status: "passed_remote_verification",
      input_path: rowsFile,
      counts: {
        rows: 1,
        checked: 2,
        blockers: 0,
        root_readback_checks: 1,
        root_payload_mismatches: 0,
      },
      blockers: [],
      files: { checks: coChecks },
    }),
  );
  const strippedRes = await runV4Closeout("out-stripped");
  assert.equal(strippedRes.status, "blocked");
  assert.ok(strippedRes.blockers.some((b) => b.code === "post_write_verify_schema_required"));
  // Valid typed verify + dry_run:true commit rejected
  fs.writeFileSync(
    coVerify,
    JSON.stringify({
      schema: TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
      status: "passed_remote_verification",
      environment: TEST_ENV,
      input_path: rowsFile,
      input_sha256: rowsSha,
      compare_root_payload: true,
      target_user_id: USER_ID,
      state_code: 0,
      counts: {
        rows: 1,
        checked: 2,
        blockers: 0,
        root_readback_checks: 1,
        root_payload_mismatches: 0,
      },
      blockers: [],
      files: { checks: coChecks },
    }),
  );
  fs.writeFileSync(
    coCommit,
    JSON.stringify({
      status: "completed",
      mode: "commit",
      commit: true,
      dry_run: true,
      input_path: rowsFile,
      counts: { selected: 1, executed: 1, failed: 0 },
    }),
  );
  assert.equal((await runV4Closeout("out-dry")).status, "blocked");
  // P2-11: Narrow 23505 same-identity failure for intended root ACCEPTED when typed readback passes; wrong id or non-23505 REJECTED
  fs.writeFileSync(
    coCommit,
    JSON.stringify({
      status: "completed_process_save_draft_with_failures",
      mode: "commit",
      commit: true,
      input_path: rowsFile,
      input_sha256: rowsSha,
      target_user_id: USER_ID,
      state_code: 0,
      counts: { selected: 1, executed: 0, failed: 1 },
      rows: [
        {
          id: procId,
          version: "00.00.001",
          status: "failed",
          error: { code: "23505", message: "Dataset with the same id and version already exists" },
        },
      ],
    }),
  );
  const recoveredRes = await runV4Closeout("out-23505-ok");
  assert.equal(recoveredRes.status, "completed");
  fs.writeFileSync(
    coCommit,
    JSON.stringify({
      status: "completed_process_save_draft_with_failures",
      mode: "commit",
      commit: true,
      input_path: rowsFile,
      counts: { selected: 1, executed: 0, failed: 1 },
      rows: [
        {
          id: "00000000-0000-4000-8000-000000000099",
          version: "00.00.001",
          status: "failed",
          error: { code: "23505", message: "Dataset with the same id and version already exists" },
        },
      ],
    }),
  );
  assert.equal((await runV4Closeout("out-23505-wrong-id")).status, "blocked");

  // P1-9: CLI flag redaction across redactArgv, formatRedactedCommandDisplay, compactStageReport, guardV4LegacyBatchStage, redactDiagnosticValue
  const secretVal = "synthetic-cli-secret-xyz987";
  assert.equal(
    redactArgv(["--password", secretVal, `--access-token=${secretVal}`])
      .join(" ")
      .includes(secretVal),
    false,
  );
  assert.equal(
    formatRedactedCommandDisplay("cli", ["--token", secretVal]).includes(secretVal),
    false,
  );
  assert.equal(
    JSON.stringify(
      rtUtils.compactStageReport({
        stage: "s",
        command: `cli --token=${secretVal}`,
        args: ["--password", secretVal],
      }),
    ).includes(secretVal),
    false,
  );
  const guardedStage = await guardV4LegacyBatchStage(
    async () => ({ stage: "s", exit_code: 0 }),
    repoRoot,
    {},
  )({
    stage: "s",
    command: [installedCli.binPath, "dataset", "save-draft", "--token", secretVal],
    logDir: root,
  });
  assert.equal(JSON.stringify(guardedStage).includes(secretVal), false);
  const sanitizedSpec = redactDiagnosticValue({
    schema: "tiangong-foundry.command-spec.v1",
    executable: "cli",
    argv: ["--password", secretVal],
    display: `cli --password ${secretVal}`,
  });
  assert.equal(JSON.stringify(sanitizedSpec).includes(secretVal), false);

  // P2-10: Authorized ready-scope matcher rejects non-ready rows, conflicting duplicate versions, and blocked_scope_ids
  const readyJsonl = path.join(root, "ready-scopes.jsonl");
  fs.writeFileSync(
    readyJsonl,
    [
      { process_id: "s-ok", process_version: "00.00.001", state: "ready" },
      { process_id: "s-not-ready", process_version: "00.00.001", state: "blocked" },
      { process_id: "s-dup", process_version: "00.00.001", state: "ready" },
      { process_id: "s-dup", process_version: "00.00.002", state: "ready" },
      { process_id: "s-blocked-cp", process_version: "00.00.001", state: "ready" },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );
  const matcher = createAuthorizedReadyScopeMatcher({
    resolution: {
      ready_scope_ids: ["s-ok", "s-not-ready", "s-dup", "s-blocked-cp"],
      blocked_scope_ids: ["s-blocked-cp"],
      files: { ready_scopes: readyJsonl },
    },
    requireVersionBinding: true,
    asText: (v) => (v == null ? "" : String(v).trim()),
    ensureArray: (v) => (Array.isArray(v) ? v : []),
    resolveArtifactPath: (p) => path.resolve(root, p),
    fileExists: (p) => Boolean(p && fs.existsSync(p)),
    readJsonLines: (p) =>
      fs
        .readFileSync(p, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  });
  assert.equal(matcher("s-ok", "00.00.001"), true);
  assert.equal(matcher("s-not-ready", "00.00.001"), false);
  assert.equal(matcher("s-dup", "00.00.001"), false);
  assert.equal(matcher("s-blocked-cp", "00.00.001"), false);

  // P2-12: Production contact dry-run/commit validators reject actor.source=offline, missing observation/stage/acknowledgement
  const cId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  const cDigest = "a".repeat(64);
  const validDry = {
    schemaVersion: 1,
    operation: "dataset contact create",
    status: "completed",
    outcome: "preview_completed",
    error: null,
    artifacts: [],
    warnings: [],
    completeness: { dryRun: true },
    context: {
      environment: TEST_ENV,
      actor: { id: USER_ID, source: "online" },
      requestId: "req-16",
      observation: { source: "remote", time: "2026-08-25T12:36:00.000Z" },
      effectiveInput: { id: cId, version: "00.00.001", action: "create", contentDigest: cDigest },
    },
    data: { subject: { type: "contact", id: cId, version: "00.00.001" }, contentDigest: cDigest },
  };
  assert.doesNotThrow(() => validateDryRun(validDry, cId, USER_ID, TEST_ENV, "req-16", cDigest));
  assert.throws(() =>
    validateDryRun(
      { ...validDry, context: { ...validDry.context, actor: { id: USER_ID, source: "offline" } } },
      cId,
      USER_ID,
      TEST_ENV,
      "req-16",
      cDigest,
    ),
  );
  assert.throws(() =>
    validateDryRun(
      { ...validDry, context: { ...validDry.context, observation: undefined } },
      cId,
      USER_ID,
      TEST_ENV,
      "req-16",
      cDigest,
    ),
  );
  const validCommit = {
    ...validDry,
    outcome: "dataset_written",
    completeness: {},
    data: {
      subject: { type: "contact", id: cId, version: "00.00.001" },
      contentDigest: cDigest,
      stage: "readback",
      acknowledged: true,
      acknowledgement: { received: true },
      readback: {
        contentMatchesIntent: true,
        subject: { type: "contact", id: cId, version: "00.00.001" },
      },
    },
  };
  assert.doesNotThrow(() => validateCommit(validCommit, cId, USER_ID, TEST_ENV, "req-16", cDigest));
  assert.throws(() =>
    validateCommit(
      { ...validCommit, data: { ...validCommit.data, stage: "write" } },
      cId,
      USER_ID,
      TEST_ENV,
      "req-16",
      cDigest,
    ),
  );
  assert.throws(() =>
    validateCommit(
      { ...validCommit, data: { ...validCommit.data, acknowledgement: undefined } },
      cId,
      USER_ID,
      TEST_ENV,
      "req-16",
      cDigest,
    ),
  );

  // P2-13: Finalize falls back to FOUNDRY_VERIFIED_USER_ID when --target-user-id omitted and rejects conflicting user
  const finCaptured: { remoteArgs: string[]; handoffTarget: unknown } = {
    remoteArgs: [],
    handoffTarget: null,
  };
  const finBase = createPostAuthoringFinalizeCommands({
    ...rtUtils,
    repoRoot: root,
    executionEnvironment: { FOUNDRY_VERIFIED_USER_ID: USER_ID },
    applyCanonicalSupportRewrites: ({ rowsFile: rf }) => ({
      status: "completed",
      output_rows_file: rf,
      counts: { blockers: 0 },
      files: {},
    }),
    applyIdentityReferenceRewrites: ({ rowsFile: rf }) => ({
      status: "completed",
      output_rows_file: rf,
      counts: { flow_reference_rewrites: 0 },
      files: {},
    }),
    buildLibraryContactPayload: () => ({
      contactDataSet: { contactInformation: { dataSetInformation: {} } },
    }),
    contactGlobalReference: () => ({}),
    datasetIdentity: () => ({ id: procId, version: "00.00.001" }),
    datasetRowsFileStem: () => "processes",
    externalizeUnresolvedProcessFlowExchanges: ({ rowsFile: rf }) => ({
      status: "completed",
      output_rows_file: rf,
      counts: { externalized_exchanges: 0 },
      files: {},
    }),
    loadCanonicalSupportCache: () => ({
      index: { unitGroupById: new Map(), flowPropertyById: new Map() },
    }),
    processSourceReferenceRows: () => [],
    profileFullContextRequirement: () => null,
    repairTrueSourceClassification: () => {},
    repairTrueSourceDescription: () => {},
    repairTrueSourceIdentity: () => {},
    rewriteCanonicalSourceReferences: () => {},
    rewriteContactReferences: () => {},
    rewriteTrueSourceReferenceDescriptions: () => {},
    sourceReferenceRewritesFileForRowsFile: () => null,
    sourceSemanticSummary: () => ({ dataset_id: null, kind: "none" }),
    writeJsonLines: () => {},
    runDatasetCurationCleanup: ({ options }) => ({
      status: "completed",
      cleaned_rows_file: String(options?.rowsFile),
      files: {},
    }),
    runFinalizeAutoCurationQueue: () => ({ status: "not_required", files: {} }),
    runFinalizeIdentityPreflightStage: () => ({ status: "skipped", files: {} }),
    runTidasRowsValidation: () => ({ exit_code: 0, status: "passed", report_file: null }),
    runDatasetCurationGate: () => ({ status: "ready", files: {} }),
    runTiangongJsonStage: (stage, args) => {
      if (stage === "remote_verify_precommit") finCaptured.remoteArgs = args;
      const outIdx = args.indexOf("--out-dir");
      const outD = outIdx >= 0 ? args[outIdx + 1] : path.join(root, "fin-stage");
      const rf =
        stage === "remote_verify_precommit"
          ? path.join(outD, "outputs", "remote-verification-report.json")
          : stage === "location_audit"
            ? path.join(outD, "location-audit.json")
            : path.join(outD, "outputs", "save-draft-rpc", "summary.json");
      fs.mkdirSync(path.dirname(rf), { recursive: true });
      fs.writeFileSync(
        rf,
        JSON.stringify({
          status: stage === "remote_verify_precommit" ? "passed_remote_verification" : "passed",
          blockers: [],
        }),
      );
      return {
        stage,
        status: stage === "remote_verify_precommit" ? "passed_remote_verification" : "passed",
        exit_code: 0,
        report: { status: "passed", blockers: [], files: { report: rf, summary_json: rf } },
        report_file: rf,
      };
    },
    runDatasetMutationManifest: () => ({
      status: "ready_for_remote_write",
      counts: { blockers: 0 },
      files: {},
    }),
    runDatasetCommitHandoffPlan: (opts) => {
      finCaptured.handoffTarget = opts.targetUserId;
      return {
        status: "ready_for_explicit_commit",
        counts: { blockers: 0 },
        blockers: [],
        files: {},
      };
    },
  });
  finBase.runDatasetPostAuthoringFinalize({
    type: "process",
    rowsFile,
    outDir: path.join(root, "fin-ok"),
    verifyRemote: true,
    skipSourceContactRewrites: true,
  });
  assert.equal(finCaptured.handoffTarget, USER_ID);
  assert.equal(
    finCaptured.remoteArgs[finCaptured.remoteArgs.indexOf("--target-user-id") + 1],
    USER_ID,
  );
  assert.throws(() =>
    finBase.runDatasetPostAuthoringFinalize({
      type: "process",
      rowsFile,
      outDir: path.join(root, "fin-conflict"),
      targetUserId: "00000000-0000-4000-8000-000000000099",
      skipSourceContactRewrites: true,
    }),
  );
});

test("Round 17 trust boundaries: canonical tokens, ready-scope handoff authority, upstream final_rows reconciliation, commit/23505 closeout strictness, freshness/exit checks, typed ack flags, wiring/runtime sha, wrapper rows, ref-intent ledger, and secret/origin redaction", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-r17-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const factOf = (role: string, filePath: string) => {
    const bytes = fs.readFileSync(filePath);
    return {
      role,
      path: path.relative(root, filePath),
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  };
  const procId = "17171717-2222-4333-8444-555555555555";
  const procDoc = {
    processDataSet: {
      processInformation: { dataSetInformation: { "common:UUID": procId } },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  };
  const rowsFile = path.join(root, "process.cleaned.jsonl");
  fs.writeFileSync(rowsFile, `${JSON.stringify(procDoc)}\n`);
  const rowsFact = factOf("final_rows", rowsFile);
  const rowsSha = rowsFact.sha256;

  // P1-1: Canonical CLI tokens reject leading/trailing whitespace & control chars; bound request artifact rejects drifted/symlinked file before read
  assert.equal(isCanonicalCliToken("req.json"), true);
  assert.equal(isCanonicalCliToken("req.json "), false);
  assert.equal(isCanonicalCliToken(" req.json"), false);
  assert.equal(isCanonicalCliToken("req\n.json"), false);
  assert.equal(isCanonicalCliToken("req\u0000.json"), false);
  assert.equal(extractOptionValues(["--input", "req.json "], ["--input"]), null);
  assert.equal(extractOptionValues(["--input=req.json\t"], ["--input"]), null);
  assert.equal(
    parseStrictTypedFlags(
      ["--input", "req.json ", "--json"],
      TYPED_COMMIT_VALUE_FLAGS,
      TYPED_COMMIT_BOOL_FLAGS,
    ),
    null,
  );
  const reqFile = path.join(root, "create-req.json");
  const reqPayload = {
    id: procId,
    version: "00.00.001",
    content: procDoc,
    requestId: "r17-req-1",
    expectedActor: USER_ID,
    expectedEnvironment: TEST_ENV,
  };
  fs.writeFileSync(reqFile, JSON.stringify(reqPayload));
  const reqFact = factOf("typed_write_request", reqFile);
  const procDigest = createHash("sha256").update(JSON.stringify(procDoc)).digest("hex");
  const typedCommitSpec = createFoundryCommandSpec({
    executable: process.execPath,
    argv: [
      installedCli.binPath,
      "dataset",
      "process",
      "create",
      "--input",
      "create-req.json",
      "--json",
    ],
    binding: { artifacts: [rowsFact, reqFact] },
  });
  const typedVerifySpec = createFoundryCommandSpec({
    executable: process.execPath,
    argv: [
      installedCli.binPath,
      "dataset",
      "process",
      "get",
      "--id",
      procId,
      "--version",
      "00.00.001",
      "--json",
    ],
    binding: { artifacts: [rowsFact] },
  });
  const validTypedCommitOut = JSON.stringify({
    schemaVersion: 1,
    operation: "dataset process create",
    status: "completed",
    outcome: "dataset_written",
    error: null,
    context: {
      environment: TEST_ENV,
      actor: { id: USER_ID, source: "online" },
      requestId: "r17-req-1",
      observation: { source: "remote", time: "2026-12-24T00:00:00.000Z" },
      effectiveInput: {
        id: procId,
        version: "00.00.001",
        action: "create",
        contentDigest: procDigest,
      },
    },
    data: {
      subject: { type: "process", id: procId, version: "00.00.001" },
      contentDigest: procDigest,
      stage: "readback",
      acknowledged: true,
      acknowledgement: { received: true, ok: true },
      readback: {
        available: true,
        establishesRequestOutcome: true,
        contentMatchesIntent: true,
        subject: { type: "process", id: procId, version: "00.00.001" },
      },
    },
  });
  assert.equal(
    verifyReadyScopeStageResult({
      stage: "commit",
      spec: typedCommitSpec,
      cwd: root,
      env: {
        FOUNDRY_VERIFIED_USER_ID: USER_ID,
        FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
        TIANGONG_LCA_API_BASE_URL: TEST_ENV,
      },
      stdout: validTypedCommitOut,
      resolveArtifactPath: (p) => path.resolve(root, p),
      expectedScope: { datasetType: "process", id: procId, version: "00.00.001" },
    }).ok,
    true,
  );
  // Mutate bound request file after CommandSpec hashing -> pre-read bytes/SHA verification rejects it
  fs.writeFileSync(reqFile, `${JSON.stringify(reqPayload)} `);
  assert.equal(
    verifyReadyScopeStageResult({
      stage: "commit",
      spec: typedCommitSpec,
      cwd: root,
      env: {
        FOUNDRY_VERIFIED_USER_ID: USER_ID,
        FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
        TIANGONG_LCA_API_BASE_URL: TEST_ENV,
      },
      stdout: validTypedCommitOut,
      resolveArtifactPath: (p) => path.resolve(root, p),
      expectedScope: { datasetType: "process", id: procId, version: "00.00.001" },
    }).ok,
    false,
    "drifted bound request artifact must fail pre-read bytes/SHA check",
  );
  fs.writeFileSync(reqFile, JSON.stringify(reqPayload));

  // P1-8: Typed commit ack rejects negative/contradictory diagnostic, recovery, dispatched, acknowledgement, and readback fields
  for (const mutate of [
    (d: Record<string, unknown>) => {
      d.diagnostic = { code: "retry_needed" };
    },
    (d: Record<string, unknown>) => {
      d.recovery = { action: "readback_only" };
    },
    (d: Record<string, unknown>) => {
      d.dispatched = false;
    },
    (d: Record<string, unknown>) => {
      (d.acknowledgement as Record<string, unknown>).ok = false;
    },
    (d: Record<string, unknown>) => {
      (d.acknowledgement as Record<string, unknown>).accepted = false;
    },
    (d: Record<string, unknown>) => {
      (d.acknowledgement as Record<string, unknown>).confirmed = false;
    },
    (d: Record<string, unknown>) => {
      (d.readback as Record<string, unknown>).available = false;
    },
    (d: Record<string, unknown>) => {
      (d.readback as Record<string, unknown>).establishesRequestOutcome = false;
    },
    (d: Record<string, unknown>) => {
      (d.readback as Record<string, unknown>).ok = false;
    },
    (d: Record<string, unknown>) => {
      (d.readback as Record<string, unknown>).matches = false;
    },
  ]) {
    const parsed = JSON.parse(validTypedCommitOut) as { data: Record<string, unknown> };
    mutate(parsed.data);
    assert.equal(
      verifyReadyScopeStageResult({
        stage: "commit",
        spec: typedCommitSpec,
        cwd: root,
        env: {
          FOUNDRY_VERIFIED_USER_ID: USER_ID,
          FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
          TIANGONG_LCA_API_BASE_URL: TEST_ENV,
        },
        stdout: JSON.stringify(parsed),
        resolveArtifactPath: (p) => path.resolve(root, p),
        expectedScope: { datasetType: "process", id: procId, version: "00.00.001" },
      }).ok,
      false,
      "contradictory negative ack/readback/diagnostic/recovery field must fail commit verification",
    );
  }

  // P1-2: Production ready-scope commit requires approved handoff_plan binding finalize_report, mutation_manifest, final_rows_artifact, and rewritten_process_file lineage
  const finReportPath = path.join(root, "finalize-report.json");
  const manifestPath = path.join(root, "mutation-manifest.json");
  const handoffPath = path.join(root, "handoff-plan.json");
  const authorizedRwFile = path.join(root, "rewritten-process.jsonl");
  fs.writeFileSync(authorizedRwFile, `${JSON.stringify(procDoc)}\n`);
  const baseFinReport = {
    status: "ready_for_remote_write",
    dataset_type: "process",
    target_user_id: USER_ID,
    rows_file: path.relative(root, authorizedRwFile),
    final_rows_file: rowsFact.path,
    final_rows_artifact: {
      role: "final_rows",
      path: rowsFact.path,
      bytes: rowsFact.bytes,
      sha256: rowsSha,
    },
    commit_handoff: {
      status: "ready_for_explicit_commit",
      command: typedCommitSpec,
      post_write_verify_command: typedVerifySpec,
      blockers: [],
    },
    files: {
      mutation_manifest: path.relative(root, manifestPath),
      commit_handoff_plan: path.relative(root, handoffPath),
    },
  };
  const baseManifest = {
    status: "ready_for_remote_write",
    dataset_type: "process",
    target_user_id: USER_ID,
    rows_file: rowsFact.path,
    final_rows_artifact: { path: rowsFact.path, bytes: rowsFact.bytes, sha256: rowsSha },
  };
  const baseHandoff = {
    status: "ready_for_explicit_commit",
    dataset_type: "process",
    target_user_id: USER_ID,
    expected_state_code: 0,
    verified_project_ref: "qgzvkongdjqiiamzbbts",
    finalize_report: path.relative(root, finReportPath),
    mutation_manifest: path.relative(root, manifestPath),
    final_rows_file: rowsFact.path,
    final_rows_artifact: {
      role: "final_rows",
      path: rowsFact.path,
      bytes: rowsFact.bytes,
      sha256: rowsSha,
    },
    commands: {
      commit: typedCommitSpec,
      post_write_verify: typedVerifySpec,
    },
  };
  fs.writeFileSync(finReportPath, JSON.stringify(baseFinReport));
  fs.writeFileSync(manifestPath, JSON.stringify(baseManifest));
  fs.writeFileSync(handoffPath, JSON.stringify(baseHandoff));

  assert.equal(
    resolveVerifiedReadyScopeHandoffPlan({
      scopeHandoffPlanPath: path.relative(root, handoffPath),
      authorizedHandoffPlanPath: path.relative(root, handoffPath),
      authorizedRewrittenFile: path.relative(root, authorizedRwFile),
      commitSpec: typedCommitSpec,
      verifySpec: typedVerifySpec,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }).ok,
    true,
  );
  // Missing handoff_plan fails closed in production ready-scope commit
  assert.equal(
    resolveVerifiedReadyScopeHandoffPlan({
      commitSpec: typedCommitSpec,
      verifySpec: typedVerifySpec,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }).ok,
    false,
  );
  // Finalize report derived from a different rewritten file fails lineage check
  const otherRwFile = path.join(root, "other-rewritten.jsonl");
  fs.writeFileSync(otherRwFile, `${JSON.stringify(procDoc)}\n`);
  assert.equal(
    resolveVerifiedReadyScopeHandoffPlan({
      scopeHandoffPlanPath: path.relative(root, handoffPath),
      authorizedRewrittenFile: path.relative(root, otherRwFile),
      commitSpec: typedCommitSpec,
      verifySpec: typedVerifySpec,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }).ok,
    false,
  );
  // Upstream manifest final_rows_artifact SHA mismatch fails closed
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      ...baseManifest,
      final_rows_artifact: { path: rowsFact.path, bytes: rowsFact.bytes, sha256: "a".repeat(64) },
    }),
  );
  assert.equal(
    resolveVerifiedReadyScopeHandoffPlan({
      scopeHandoffPlanPath: path.relative(root, handoffPath),
      authorizedRewrittenFile: path.relative(root, authorizedRwFile),
      commitSpec: typedCommitSpec,
      verifySpec: typedVerifySpec,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }).ok,
    false,
  );
  fs.writeFileSync(manifestPath, JSON.stringify(baseManifest));

  // Production runner without custom executeCommandSpec rejects scope missing approved handoff_plan
  const readyScopesPath = path.join(root, "ready-scopes.jsonl");
  fs.writeFileSync(
    readyScopesPath,
    `${JSON.stringify({
      process_id: procId,
      process_version: "00.00.001",
      state: "ready",
      rewritten_process_file: path.relative(root, authorizedRwFile),
      commit_command: typedCommitSpec,
      verify_command: typedVerifySpec,
    })}\n`,
  );
  const prodRunner = createReadyProcessScopeRunner({
    asText: (v) => (v == null ? "" : String(v).trim()),
    ensureArray: (v) => (Array.isArray(v) ? [...v] : v ? [v] : []),
    fileExists: (p) => Boolean(p && fs.existsSync(p)),
    nowIso: () => "2026-12-24T00:00:00.000Z",
    readJson: (p) => JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>,
    readJsonLines: (p) =>
      fs
        .readFileSync(p, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    repoRelativeMaybe: (p) => (p ? path.relative(root, p) : null),
    repoRelativePath: (p) => path.relative(root, p),
    resolveArtifactPath: (p) => path.resolve(root, p),
    writeJson: (p, v) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(v, null, 2));
    },
    writeJsonLines: (p, rows) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(
        p,
        rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""),
      );
    },
    blockRow: (_s, id, code, message, next) => ({ id, code, message, next }),
    buildBlockedScopeReport: ({ blockedRows }) => ({ count: blockedRows.length }),
  });
  const runnerNoHandoff = await prodRunner.run({
    processBundlesDir: root,
    libraryResolutionPath: path.join(root, "res.json"),
    resolution: {
      ready_scope_ids: [procId],
      blocked_scope_ids: [],
      files: { ready_scopes: path.relative(root, readyScopesPath) },
    },
    scopeFile: readyScopesPath,
    outDir: path.join(root, "runner-no-handoff"),
    parallel: 1,
    commit: true,
    dryRun: false,
    commandCwd: root,
    commandEnvironment: {
      FOUNDRY_VERIFIED_USER_ID: USER_ID,
      FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
      TIANGONG_LCA_API_BASE_URL: TEST_ENV,
    },
    cliPackage: "@tiangong-lca/cli@0.4.6",
  });
  assert.equal(runnerNoHandoff.status, "failed");

  // P1-3: reconcileUpstreamFinalRowsArtifacts rejects missing or drifted upstream final_rows_artifact
  assert.equal(
    reconcileUpstreamFinalRowsArtifacts({
      upstreams: [baseFinReport, baseManifest],
      finalRowsFile: rowsFile,
      finalRowsArtifact: { bytes: rowsFact.bytes, sha256: rowsSha },
      asText: (v) => (v == null ? "" : String(v).trim()),
      resolveRepoPath: (v) => (typeof v === "string" && v ? path.resolve(root, v) : null),
    }).length,
    0,
  );
  assert.equal(
    reconcileUpstreamFinalRowsArtifacts({
      upstreams: [{ status: "ready_for_remote_write", rows_file: rowsFact.path }],
      finalRowsFile: rowsFile,
      finalRowsArtifact: { bytes: rowsFact.bytes, sha256: rowsSha },
      asText: (v) => (v == null ? "" : String(v).trim()),
      resolveRepoPath: (v) => (typeof v === "string" && v ? path.resolve(root, v) : null),
    })[0]?.code,
    "commit_handoff_rows_sha_mismatch",
  );
  assert.equal(
    reconcileUpstreamFinalRowsArtifacts({
      upstreams: [
        {
          status: "ready_for_remote_write",
          final_rows_artifact: {
            path: rowsFact.path,
            bytes: rowsFact.bytes,
            sha256: "b".repeat(64),
          },
        },
      ],
      finalRowsFile: rowsFile,
      finalRowsArtifact: { bytes: rowsFact.bytes, sha256: rowsSha },
      asText: (v) => (v == null ? "" : String(v).trim()),
      resolveRepoPath: (v) => (typeof v === "string" && v ? path.resolve(root, v) : null),
    })[0]?.code,
    "commit_handoff_rows_sha_mismatch",
  );

  // P1-4: validateCloseoutCommitReport enforces strict dry_run boolean, checks BOTH rows and results, strict 23505 identity/cardinality, and explicit per-row counts
  const commitReportPath = path.join(root, "commit-report.json");
  const commitDeps = {
    asText: (v: unknown) => (v == null ? "" : String(v).trim()),
    fileExists: (p: string) => fs.existsSync(p),
    readJsonLines: (p: string) =>
      fs
        .readFileSync(p, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    repoRelativeMaybe: (p: string | null | undefined) => (p ? path.relative(root, p) : null),
    repoRelativePath: (p: string) => path.relative(root, p),
    reportInputPath: (r: Record<string, unknown>) => r.input_path ?? r.rows_file ?? null,
    resolveRepoPath: (v: unknown) => (typeof v === "string" && v ? path.resolve(root, v) : null),
    sameResolvedPath: (a: string, b: string) => path.resolve(a) === path.resolve(b),
  };
  const intendedRoots = [
    {
      rowIndex: 0,
      datasetType: "process",
      table: "processes",
      id: procId,
      version: "00.00.001",
      payloadSha256: canonicalPayloadSha256(procDoc),
    },
  ];
  // dry_run: "true" rejected
  const dryRunStrBlockers: Record<string, unknown>[] = [];
  validateCloseoutCommitReport({
    commitReport: {
      input_path: rowsFact.path,
      status: "completed",
      mode: "commit",
      commit: true,
      dry_run: "true",
      counts: { executed: 1, failed: 0 },
    },
    commitReportPath,
    datasetType: "process",
    finalRowsFile: rowsFile,
    finalRowsSha256: rowsSha,
    expectedRows: 1,
    intendedRoots,
    blockers: dryRunStrBlockers,
    handoffPlan: baseHandoff,
    targetUserId: USER_ID,
    expectedStateCode: 0,
    deps: commitDeps,
  });
  assert.ok(dryRunStrBlockers.some((b) => b.code === "commit_report_commit_flag_false"));

  // Contradictory rows (clean) vs results (failing) rejected
  const contraBlockers: Record<string, unknown>[] = [];
  validateCloseoutCommitReport({
    commitReport: {
      input_path: rowsFact.path,
      status: "completed",
      mode: "commit",
      commit: true,
      dry_run: false,
      counts: { executed: 1, failed: 0 },
      rows: [{ id: procId, version: "00.00.001", status: "ok" }],
      results: [{ id: procId, version: "00.00.001", status: "failed" }],
    },
    commitReportPath,
    datasetType: "process",
    finalRowsFile: rowsFile,
    finalRowsSha256: rowsSha,
    expectedRows: 1,
    intendedRoots,
    blockers: contraBlockers,
    handoffPlan: baseHandoff,
    targetUserId: USER_ID,
    expectedStateCode: 0,
    deps: commitDeps,
  });
  assert.ok(contraBlockers.length > 0, "contradictory rows/results must block closeout");

  // 23505 failure without exact intended identity or excess cardinality rejected
  const bad23505Blockers: Record<string, unknown>[] = [];
  validateCloseoutCommitReport({
    commitReport: {
      input_path: rowsFact.path,
      status: "completed_with_failures",
      mode: "commit",
      commit: true,
      dry_run: false,
      counts: { executed: 0, failed: 1 },
      failures: [
        {
          id: "",
          version: "",
          code: "23505",
          message: "dataset with same id and version already exists",
        },
      ],
    },
    commitReportPath,
    datasetType: "process",
    finalRowsFile: rowsFile,
    finalRowsSha256: rowsSha,
    expectedRows: 1,
    intendedRoots,
    blockers: bad23505Blockers,
    handoffPlan: baseHandoff,
    targetUserId: USER_ID,
    expectedStateCode: 0,
    deps: commitDeps,
  });
  assert.ok(
    bad23505Blockers.length > 0,
    "identity-less 23505 failure must not qualify for recovery",
  );

  const dup23505Blockers: Record<string, unknown>[] = [];
  validateCloseoutCommitReport({
    commitReport: {
      input_path: rowsFact.path,
      status: "completed_with_failures",
      mode: "commit",
      commit: true,
      dry_run: false,
      counts: { executed: 0, failed: 2 },
      failures: [
        {
          id: procId,
          version: "00.00.001",
          code: "23505",
          message: "dataset with same id and version already exists",
        },
        {
          id: procId,
          version: "00.00.001",
          code: "23505",
          message: "dataset with same id and version already exists",
        },
      ],
    },
    commitReportPath,
    datasetType: "process",
    finalRowsFile: rowsFile,
    finalRowsSha256: rowsSha,
    expectedRows: 1,
    intendedRoots,
    blockers: dup23505Blockers,
    handoffPlan: baseHandoff,
    targetUserId: USER_ID,
    expectedStateCode: 0,
    deps: commitDeps,
  });
  assert.ok(
    dup23505Blockers.length > 0,
    "duplicate/excess 23505 failures must not qualify for recovery",
  );

  // executed === expectedRows without explicit per-row success counts rejected on 23505 recovery
  const ambiguousExecBlockers: Record<string, unknown>[] = [];
  validateCloseoutCommitReport({
    commitReport: {
      input_path: rowsFact.path,
      status: "completed_with_failures",
      mode: "commit",
      commit: true,
      dry_run: false,
      counts: { executed: 1, failed: 1 },
      failures: [
        {
          id: procId,
          version: "00.00.001",
          code: "23505",
          message: "dataset with same id and version already exists",
        },
      ],
    },
    commitReportPath,
    datasetType: "process",
    finalRowsFile: rowsFile,
    finalRowsSha256: rowsSha,
    expectedRows: 1,
    intendedRoots,
    blockers: ambiguousExecBlockers,
    handoffPlan: baseHandoff,
    targetUserId: USER_ID,
    expectedStateCode: 0,
    deps: commitDeps,
  });
  assert.ok(
    ambiguousExecBlockers.length > 0,
    "executed === expectedRows without explicit per-row list must fail 23505 recovery",
  );

  // Valid single-row 23505 recovery returns sameIdRecovery: true
  const ok23505Blockers: Record<string, unknown>[] = [];
  const ok23505Res = validateCloseoutCommitReport({
    commitReport: {
      input_path: rowsFact.path,
      status: "completed_with_failures",
      mode: "commit",
      commit: true,
      dry_run: false,
      counts: { executed: 0, failed: 1 },
      failures: [
        {
          id: procId,
          version: "00.00.001",
          code: "23505",
          message: "dataset with same id and version already exists",
        },
      ],
    },
    commitReportPath,
    datasetType: "process",
    finalRowsFile: rowsFile,
    finalRowsSha256: rowsSha,
    expectedRows: 1,
    intendedRoots,
    blockers: ok23505Blockers,
    handoffPlan: baseHandoff,
    targetUserId: USER_ID,
    expectedStateCode: 0,
    deps: commitDeps,
  });
  assert.equal(ok23505Blockers.length, 0);
  assert.equal(ok23505Res.sameIdRecovery, true);

  // P1-5: Closeout allows trace-hash-only accepted difference on clean commit but FORBIDS it on 23505 sameIdRecovery
  const traceProcDoc = {
    processDataSet: {
      processInformation: {
        dataSetInformation: {
          "common:UUID": procId,
          "common:other": {
            "tiangongfoundry:importTraceSummary": {
              "@status": "externalized_before_remote_write",
              traceHash: "1".repeat(64),
            },
          },
        },
      },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  };
  const traceRowsFile = path.join(root, "process-trace.cleaned.jsonl");
  fs.writeFileSync(traceRowsFile, `${JSON.stringify(traceProcDoc)}\n`);
  const traceRowsFact = factOf("final_rows", traceRowsFile);
  const traceRawSha = canonicalPayloadSha256(traceProcDoc);
  const traceNormalized = normalizeAllowedTraceHashDifference(traceProcDoc);
  const traceNormSha = traceNormalized.normalized_sha256;
  const traceRemovedPaths = traceNormalized.removed_paths;
  assert.ok(traceRemovedPaths.length > 0);
  const traceFinPath = path.join(root, "finalize-trace.json");
  const traceManifestPath = path.join(root, "manifest-trace.json");
  fs.writeFileSync(
    traceFinPath,
    JSON.stringify({
      status: "ready_for_remote_write",
      rows_file: traceRowsFact.path,
      final_rows_file: traceRowsFact.path,
      final_rows_artifact: {
        path: traceRowsFact.path,
        bytes: traceRowsFact.bytes,
        sha256: traceRowsFact.sha256,
      },
      files: { mutation_manifest: path.relative(root, traceManifestPath) },
    }),
  );
  fs.writeFileSync(
    traceManifestPath,
    JSON.stringify({
      status: "ready_for_remote_write",
      rows_file: traceRowsFact.path,
      final_rows_artifact: {
        path: traceRowsFact.path,
        bytes: traceRowsFact.bytes,
        sha256: traceRowsFact.sha256,
      },
    }),
  );
  const traceHandoffPath = path.join(root, "handoff-trace.json");
  fs.writeFileSync(
    traceHandoffPath,
    JSON.stringify({
      ...baseHandoff,
      finalize_report: path.relative(root, traceFinPath),
      mutation_manifest: path.relative(root, traceManifestPath),
      final_rows_file: traceRowsFact.path,
      final_rows_artifact: {
        path: traceRowsFact.path,
        bytes: traceRowsFact.bytes,
        sha256: traceRowsFact.sha256,
      },
    }),
  );
  const closeoutCleanCommitPath = path.join(root, "closeout-clean-commit.json");
  const closeout23505CommitPath = path.join(root, "closeout-23505-commit.json");
  const closeoutVerifyPath = path.join(root, "closeout-23505-verify.json");
  const closeoutChecksPath = path.join(root, "closeout-23505-checks.jsonl");
  fs.writeFileSync(
    closeoutCleanCommitPath,
    JSON.stringify({
      input_path: traceRowsFact.path,
      status: "completed",
      mode: "commit",
      commit: true,
      dry_run: false,
      counts: { executed: 1, failed: 0 },
    }),
  );
  fs.writeFileSync(
    closeout23505CommitPath,
    JSON.stringify({
      input_path: traceRowsFact.path,
      status: "completed_with_failures",
      mode: "commit",
      commit: true,
      dry_run: false,
      counts: { executed: 0, failed: 1 },
      failures: [
        {
          id: procId,
          version: "00.00.001",
          code: "23505",
          message: "dataset with same id and version already exists",
        },
      ],
    }),
  );
  fs.writeFileSync(
    closeoutChecksPath,
    [
      JSON.stringify({
        role: "root",
        path: traceRowsFact.path,
        row_index: 0,
        table: "processes",
        id: procId,
        version: "00.00.001",
        exact_version: "00.00.001",
        latest_version: "00.00.001",
        status: "ok",
        remote_user_id: USER_ID,
        remote_state_code: 0,
      }),
      JSON.stringify({
        role: "root",
        path: `${traceRowsFact.path}#readback`,
        row_index: 0,
        table: "processes",
        id: procId,
        version: "00.00.001",
        exact_version: "00.00.001",
        latest_version: "00.00.001",
        status: "ok",
        remote_user_id: USER_ID,
        remote_state_code: 0,
        local_payload_sha256: traceNormSha,
        remote_payload_sha256: traceNormSha,
        foundry_verification_mode: "accepted_normalized_payload",
        foundry_original_status: "payload_mismatch",
        foundry_original_local_payload_sha256: traceRawSha,
        foundry_original_remote_payload_sha256: "c".repeat(64),
        foundry_accepted_differences: [
          {
            accepted_difference: "tiangongfoundry_import_trace_summary_trace_hash_only",
            normalized_payload_sha256: traceNormSha,
            original_local_payload_sha256: traceRawSha,
            original_remote_payload_sha256: "c".repeat(64),
            local_removed_paths: traceRemovedPaths,
            remote_removed_paths: traceRemovedPaths,
          },
        ],
      }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    closeoutVerifyPath,
    JSON.stringify({
      schema: TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
      status: "passed_remote_verification",
      input_path: traceRowsFact.path,
      input_sha256: traceRowsFact.sha256,
      compare_root_payload: true,
      environment: TEST_ENV,
      target_user_id: USER_ID,
      state_code: 0,
      counts: {
        rows: 1,
        checked: 2,
        blockers: 0,
        root_readback_checks: 1,
        root_payload_mismatches: 0,
      },
      files: { checks: path.relative(root, closeoutChecksPath) },
    }),
  );
  const closeoutCmd = createPostWriteCloseoutCommands({
    executionEnvironment: {
      FOUNDRY_VERIFIED_USER_ID: USER_ID,
      FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
      TIANGONG_LCA_API_BASE_URL: TEST_ENV,
    },
    asText: (v) => (v == null ? "" : String(v).trim()),
    countJsonLinesFile: (p) => fs.readFileSync(p, "utf8").split("\n").filter(Boolean).length,
    countRowsFile: (p) => fs.readFileSync(p, "utf8").split("\n").filter(Boolean).length,
    datasetIdentity: () => ({ id: procId, version: "00.00.001" }),
    ensureArray: (v) => (Array.isArray(v) ? [...v] : v ? [v] : []),
    fileExists: (p) => fs.existsSync(p),
    fullContextProofCheck: () => ({ required: false, blockers: [] }),
    nowIso: () => "2026-12-24T00:00:00.000Z",
    readJsonArtifactOption: (v) => {
      if (typeof v !== "string" || !v) return null;
      const abs = path.resolve(root, v);
      return { path: abs, value: JSON.parse(fs.readFileSync(abs, "utf8")) };
    },
    readJsonLines: (p) =>
      fs
        .readFileSync(p, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    readRowsFile: (p) =>
      fs
        .readFileSync(p, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    repoRelativeMaybe: (p) => (p ? path.relative(root, p) : null),
    repoRelativePath: (p) => path.relative(root, p),
    reportInputPath: (r) => r.input_path ?? r.rows_file ?? null,
    resolveRepoPath: (v) => (typeof v === "string" && v ? path.resolve(root, v) : null),
    sameResolvedPath: (a, b) => path.resolve(a) === path.resolve(b),
    validateTraceQueueCoverageForRows: () => ({
      blockers: [],
      unresolvedEntries: [],
      sourceExchangeEntries: [],
      sourceReferenceRewrites: [],
    }),
    writeJson: (p, v) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(v, null, 2));
    },
  });
  const closeoutClean = closeoutCmd.runDatasetPostWriteCloseout({
    handoffPlan: path.relative(root, traceHandoffPath),
    commitReport: path.relative(root, closeoutCleanCommitPath),
    postWriteVerifyReport: path.relative(root, closeoutVerifyPath),
    outDir: path.join(root, "closeout-clean-out"),
  });
  assert.equal(
    closeoutClean.status,
    "completed",
    `clean commit should accept trace-hash-only diff: ${JSON.stringify(closeoutClean.blockers)}`,
  );
  const closeout23505 = closeoutCmd.runDatasetPostWriteCloseout({
    handoffPlan: path.relative(root, traceHandoffPath),
    commitReport: path.relative(root, closeout23505CommitPath),
    postWriteVerifyReport: path.relative(root, closeoutVerifyPath),
    outDir: path.join(root, "closeout-23505-out"),
  });
  assert.equal(closeout23505.status, "blocked");
  assert.ok(
    (closeout23505.blockers as Array<{ code?: string }>).some(
      (b) => b.code === "root_readback_payload_mismatch",
    ),
    `23505 recovered write must reject trace-hash-only payload normalization: ${JSON.stringify(closeout23505.blockers)}`,
  );

  // P1-6: Conflicting handoff verified_project_ref vs FOUNDRY_VERIFIED_PROJECT_REF fails even when TIANGONG_LCA_API_BASE_URL is unset
  const refConflictBlockers: Record<string, unknown>[] = [];
  validateCloseoutVerifyReportHeader({
    verifyReport: {
      schema: TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
      status: "passed_remote_verification",
      input_path: rowsFact.path,
      input_sha256: rowsSha,
      compare_root_payload: true,
      environment: TEST_ENV,
      target_user_id: USER_ID,
      state_code: 0,
    },
    verifyReportPath: closeoutVerifyPath,
    finalRowsSha256: rowsSha,
    handoffPlan: { ...baseHandoff, verified_project_ref: "qgzvkongdjqiiamzbbts" },
    targetUserId: USER_ID,
    expectedStateCode: 0,
    executionEnvironment: {
      FOUNDRY_VERIFIED_USER_ID: USER_ID,
      FOUNDRY_VERIFIED_PROJECT_REF: "otherprojectref00000",
    },
    blockers: refConflictBlockers,
    deps: {
      asText: (v) => (v == null ? "" : String(v).trim()),
      fileExists: (p) => fs.existsSync(p),
      repoRelativePath: (p) => path.relative(root, p),
      resolveRepoPath: (v) => (typeof v === "string" && v ? path.resolve(root, v) : null),
    },
  });
  assert.ok(
    refConflictBlockers.some((b) => b.code === "post_write_verify_environment_mismatch"),
    "conflicting verified_project_ref must fail even with unset TIANGONG_LCA_API_BASE_URL",
  );

  // P1-5 BAFU executeHandoff: when closeout fails after 23505 recovery, recovery stage is NOT marked confirmed_by_exact_readback and trace-hash normalization is never called
  const bafuOutDir = path.join(root, "bafu-23505");
  const bafuCommitBaseDir = path.join(bafuOutDir, "commit");
  const bafuCommitDir = path.join(bafuCommitBaseDir, "process-save-draft");
  const bafuVerifyDir = path.join(bafuOutDir, "post-write-verify");
  fs.mkdirSync(bafuCommitDir, { recursive: true });
  fs.mkdirSync(bafuVerifyDir, { recursive: true });
  const bafuRetainedCliBin = createQualifiedRetainedLegacyCliStub(root, "0.1.28");
  const bafuRetainedCliSha = createHash("sha256")
    .update(fs.readFileSync(bafuRetainedCliBin))
    .digest("hex");
  const bafuCommitSpec = createFoundryCommandSpec({
    executable: bafuRetainedCliBin,
    argv: [
      "process",
      "save-draft",
      "--input",
      rowsFact.path,
      "--out-dir",
      path.relative(root, bafuCommitDir),
      "--commit",
    ],
    binding: { artifacts: [rowsFact] },
  });
  const bafuVerifySpec = createFoundryCommandSpec({
    executable: bafuRetainedCliBin,
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      rowsFact.path,
      "--out-dir",
      path.relative(root, bafuVerifyDir),
      "--target-user-id",
      USER_ID,
      "--state-code",
      "0",
      "--compare-root-payload",
    ],
    binding: { artifacts: [rowsFact] },
  });
  const bafuHandoffPath = path.join(bafuOutDir, "handoff.json");
  fs.writeFileSync(
    bafuHandoffPath,
    JSON.stringify({
      ...baseHandoff,
      verified_user_id: USER_ID,
      account_mode: "ordinary",
      files: {
        expected_commit_report_dir: path.relative(root, bafuCommitBaseDir),
        expected_post_write_verify_dir: path.relative(root, bafuVerifyDir),
      },
      commands: { commit: bafuCommitSpec, post_write_verify: bafuVerifySpec },
    }),
  );
  let traceNormCalled = false;
  const bafuRes = executeHandoff(
    {
      handoffPlanPath: bafuHandoffPath,
      ledgerDir: path.join(bafuOutDir, "ledger"),
      outDir: bafuOutDir,
      logDir: path.join(bafuOutDir, "logs"),
      label: "process-23505",
    },
    {
      repoRoot: root,
      foundryEntryPath: path.join(repoRoot, "src/dev-cli.ts"),
      environment: {
        TIANGONG_LCA_CLI_BIN: bafuRetainedCliBin,
        FOUNDRY_RETAINED_CLI_SHA256: bafuRetainedCliSha,
        FOUNDRY_VERIFIED_USER_ID: USER_ID,
        FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
        TIANGONG_LCA_API_BASE_URL: TEST_ENV,
      },
      processExecutable: process.execPath,
      resolveRepoPath: (p) => (p ? path.resolve(root, String(p)) : null),
      repoRelative: (p) => (p ? path.relative(root, p) : ""),
      fileExists: (p) => Boolean(p && fs.existsSync(p)),
      readJson: (p) => JSON.parse(fs.readFileSync(p, "utf8")),
      textValue: (v) => (v == null ? "" : String(v).trim()),
      joinPath: (...parts) => path.join(...parts),
      basename: (p) => path.basename(p),
      listFilesRecursively: (dir) =>
        dir && fs.existsSync(dir) ? fs.readdirSync(dir).map((n) => path.join(dir, n)) : [],
      assertReceiptBoundHandoffAccount: () => {},
      assertCommandSpecBindsArtifact: (spec) => spec as typeof bafuCommitSpec,
      assertCommandSpecArtifactsCurrent: () => {},
      runCommandSpecStage: ({ commandSpec }) => {
        if (commandSpec.argv.includes("--commit")) {
          const rf = path.join(bafuCommitDir, "commit-report.json");
          fs.writeFileSync(
            rf,
            JSON.stringify({
              input_path: rowsFact.path,
              status: "completed_with_failures",
              mode: "commit",
              commit: true,
              dry_run: false,
              counts: { executed: 0, failed: 1 },
              failures: [
                {
                  id: procId,
                  version: "00.00.001",
                  code: "23505",
                  message: "dataset with same id and version already exists",
                },
              ],
            }),
          );
          return {
            result: { status: 1, stdout: JSON.stringify({ files: { report: rf } }), stderr: "" },
            stdoutLog: path.join(bafuOutDir, "logs", "commit.out"),
            stderrLog: path.join(bafuOutDir, "logs", "commit.err"),
          };
        }
        const vf = path.join(bafuVerifyDir, "remote-verification-report.json");
        fs.writeFileSync(
          vf,
          JSON.stringify({
            status: "failed_remote_verification",
            input_path: rowsFact.path,
            counts: { blockers: 1 },
            files: {},
          }),
        );
        return {
          result: { status: 1, stdout: JSON.stringify({ files: { report: vf } }), stderr: "" },
          stdoutLog: path.join(bafuOutDir, "logs", "verify.out"),
          stderrLog: path.join(bafuOutDir, "logs", "verify.err"),
        };
      },
      runArgvStage: () => ({
        result: { status: 1, stdout: "", stderr: "" },
        stdoutLog: path.join(bafuOutDir, "logs", "closeout.out"),
        stderrLog: path.join(bafuOutDir, "logs", "closeout.err"),
      }),
      projectCommandStage: ({ stage, result, reportPath }) => ({
        stage,
        exit_code: result.status ?? 1,
        report: reportPath,
      }),
      commandString: (argv) => argv.join(" "),
      retryAttempts: () => 0,
      retryDelayMs: () => 0,
      retryReason: () => null,
      sleep: () => {},
      traceHashNormalizationAllowed: () => {
        traceNormCalled = true;
        return true;
      },
      acceptTraceHashOnlyRemoteVerificationMismatch: () => {
        traceNormCalled = true;
        return { accepted: false };
      },
    },
  );
  assert.equal(traceNormCalled, false, "23505 recovery must disable trace-hash normalization");
  assert.notEqual(
    (bafuRes.stages as Array<{ stage?: string; status?: string }>).find(
      (s) => s.stage === "same_id_commit_recovery",
    )?.status,
    "confirmed_by_exact_readback",
    "recovery stage must not claim confirmed_by_exact_readback when readback/closeout fails",
  );

  // P1-7: Redirected out-of-dir / stale stage reports and nonzero exit codes rejected
  const stageDir = path.join(root, "stage-fresh");
  const outsideFile = path.join(root, "outside-report.json");
  const staleInside = path.join(stageDir, "outputs", "stale.json");
  fs.mkdirSync(path.dirname(staleInside), { recursive: true });
  fs.writeFileSync(outsideFile, JSON.stringify({ status: "passed" }));
  fs.writeFileSync(staleInside, JSON.stringify({ status: "passed" }));
  const preMap = snapshotDirectoryJsonFiles(stageDir);
  assert.equal(isFreshFileInsideDir(outsideFile, stageDir, preMap), false);
  assert.equal(isFreshFileInsideDir(staleInside, stageDir, preMap), false);
  const freshInside = path.join(stageDir, "outputs", "fresh.json");
  fs.writeFileSync(freshInside, JSON.stringify({ status: "passed" }));
  assert.equal(isFreshFileInsideDir(freshInside, stageDir, preMap), true);
  const dryAttached = attachDryRunReportFile({
    stage: {
      stage: "process_dry_run",
      status: "passed",
      exit_code: 0,
      report: { files: { report: outsideFile } },
    },
    datasetType: "process",
    supportTypes: ["contact", "source"],
    dryRunOutDir: stageDir,
    prewriteGateReady: true,
    reportFileFromCliStage: () => outsideFile,
    preRunSnapMap: preMap,
  });
  assert.equal(dryAttached.report_file, null, "dry-run must reject redirected outside report_file");

  const rvBlockers: Record<string, unknown>[] = [];
  const rvDir = path.join(root, "rv-nonzero");
  const rvStaleChecks = path.join(rvDir, "outputs", "checks.jsonl");
  fs.mkdirSync(path.dirname(rvStaleChecks), { recursive: true });
  fs.writeFileSync(rvStaleChecks, `${JSON.stringify({ role: "root", status: "ok" })}\n`);
  const rvRes = runRemoteVerifyFinalizeStageBody({
    deps: {
      reportFileFromCliStage: (s) => s.report_file ?? null,
      repoRelativeMaybe: (p) => (typeof p === "string" && p ? path.relative(root, p) : null),
      resolveRepoPath: (v) => (typeof v === "string" && v ? path.resolve(root, v) : null),
      skippedPrewriteStage: (stage, message) => ({ stage, status: "skipped", message }),
      runTiangongJsonStage: () => {
        const freshRv = path.join(rvDir, "outputs", "remote-verification-report.json");
        fs.writeFileSync(
          freshRv,
          JSON.stringify({
            status: "passed_remote_verification",
            files: { checks: rvStaleChecks },
          }),
        );
        return {
          stage: "remote_verify_precommit",
          status: "failed",
          exit_code: 1,
          report: { status: "passed_remote_verification", files: { checks: rvStaleChecks } },
          report_file: freshRv,
        };
      },
    },
    remoteOutDir: rvDir,
    remoteArgs: ["dataset", "verify-remote"],
    prewriteGateReady: true,
    prewriteGateBlockers: rvBlockers,
  });
  assert.equal(rvRes.reportFile, null, "nonzero remote-verify or stale checks must be rejected");
  assert.ok(rvBlockers.length > 0);

  // P2-9: createLibraryBatchStageServices wires process.env into guardV4LegacyBatchStage
  const prevEnvBin = process.env.TIANGONG_LCA_CLI_BIN;
  const prevEnvSha = process.env.FOUNDRY_RETAINED_CLI_SHA256;
  const prevEnvUser = process.env.FOUNDRY_VERIFIED_USER_ID;
  const prevEnvRef = process.env.FOUNDRY_VERIFIED_PROJECT_REF;
  const prevEnvApi = process.env.TIANGONG_LCA_API_BASE_URL;
  const prevEnvMode = process.env.FOUNDRY_ACCOUNT_MODE;
  const makeWiredServices = (calls: string[][]) => {
    const baseHelpers = createLibraryBatchRuntimeHelpers({
      repoRoot: root,
      foundryEntryPath: path.join(repoRoot, "src/dev-cli.ts"),
      getRuntime: () => ({
        nowIso: () => "2026-12-24T00:00:00.000Z",
        resolveRepoPath: (p) => (p ? path.resolve(root, String(p)) : null),
        repoRelativeMaybe: (p) => (p ? path.relative(root, p) : null),
        fileExists: (p) => Boolean(p && fs.existsSync(p)),
        directoryExists: (p) => Boolean(p && fs.existsSync(p) && fs.statSync(p).isDirectory()),
        readJson: (p) => JSON.parse(fs.readFileSync(p, "utf8")),
        readJsonLines: () => [],
        writeJson: () => {},
        writeJsonLines: () => {},
        asText: (v) => (v == null ? "" : String(v).trim()),
        booleanOption: (v) => Boolean(v),
        integerOption: (v, fallback) => (typeof v === "number" ? v : (fallback ?? 0)),
        normalizedList: (v) => (Array.isArray(v) ? v.map(String) : []),
        shellQuote: (v) => v,
        datasetIdentity: () => ({ id: procId, version: "00.00.001" }),
      }),
    });
    const wiredHelpers: typeof baseHelpers = {
      ...baseHelpers,
      runStage: async (input) => {
        calls.push(input.command);
        return {
          stage: input.stage,
          command: input.command.join(" "),
          exit_code: 1,
          signal: null,
          timed_out: false,
          timeout_ms: 0,
          started_at_utc: "2026-12-24T00:00:00.000Z",
          finished_at_utc: "2026-12-24T00:00:00.000Z",
          duration_ms: 0,
          spawned: true,
          json: null,
          stdout_log: "",
          stderr_log: "",
        };
      },
    };
    return createLibraryBatchStageServices({
      helpers: wiredHelpers,
      repoRoot: root,
      foundryEntryPath: path.join(repoRoot, "src/dev-cli.ts"),
      getStrategy: () => ({
        profile: "generic",
        commandName: "library-batch-import",
        enableBafuAutofill: false,
        enableFamilySignatures: false,
        commitFlowSupportInline: false,
        mintUnmatchedFpUgSupport: false,
        applyResolutionRewrites: false,
        supportIdentityTypes: ["contact", "source"],
        libraryContact: {},
        config: {},
      }),
      verifiedSupportIdentities: new Set(),
      assertCommandSpecBindsArtifact: (spec) => spec as typeof bafuCommitSpec,
      assertCommandSpecArtifactsCurrent: (spec) => spec as typeof bafuCommitSpec,
    });
  };
  try {
    process.env.FOUNDRY_VERIFIED_USER_ID = USER_ID;
    process.env.FOUNDRY_VERIFIED_PROJECT_REF = "qgzvkongdjqiiamzbbts";
    process.env.TIANGONG_LCA_API_BASE_URL = TEST_ENV;
    process.env.FOUNDRY_ACCOUNT_MODE = "ordinary";
    process.env.TIANGONG_LCA_CLI_BIN = bafuRetainedCliBin;
    process.env.FOUNDRY_RETAINED_CLI_SHA256 = bafuRetainedCliSha;
    const authCalls: string[][] = [];
    const authServices = makeWiredServices(authCalls);
    const authRes = await authServices.batchPostWriteHandoff.execute({
      label: "p2-9-auth",
      handoffPlanPath: bafuHandoffPath,
      outDir: path.join(root, "p2-9-auth-out"),
      logDir: path.join(root, "p2-9-auth-logs"),
      ledgerDir: path.join(root, "p2-9-ledger"),
    });
    assert.ok(
      authCalls.length > 0,
      `authorized retained 0.1.28 env via process.env must allow wired batchPostWriteHandoff stage: ${JSON.stringify(authRes.blockers)}`,
    );

    process.env.FOUNDRY_RETAINED_CLI_SHA256 = "0".repeat(64);
    const badShaCalls: string[][] = [];
    const badShaServices = makeWiredServices(badShaCalls);
    const badShaRes = await badShaServices.batchPostWriteHandoff.execute({
      label: "p2-9-bad-sha",
      handoffPlanPath: bafuHandoffPath,
      outDir: path.join(root, "p2-9-bad-sha-out"),
      logDir: path.join(root, "p2-9-bad-sha-logs"),
      ledgerDir: path.join(root, "p2-9-ledger"),
    });
    assert.equal(
      badShaCalls.length,
      0,
      "mismatched FOUNDRY_RETAINED_CLI_SHA256 must block before spawn",
    );
    assert.equal(badShaRes.status, "failed");

    delete process.env.TIANGONG_LCA_CLI_BIN;
    delete process.env.FOUNDRY_RETAINED_CLI_SHA256;
    const unauthCalls: string[][] = [];
    const unauthServices = makeWiredServices(unauthCalls);
    const unauthRes = await unauthServices.batchPostWriteHandoff.execute({
      label: "p2-9-unauth",
      handoffPlanPath: bafuHandoffPath,
      outDir: path.join(root, "p2-9-unauth-out"),
      logDir: path.join(root, "p2-9-unauth-logs"),
      ledgerDir: path.join(root, "p2-9-ledger"),
    });
    assert.equal(
      unauthCalls.length,
      0,
      "unset TIANGONG_LCA_CLI_BIN must block retained binary before spawn",
    );
    assert.equal(unauthRes.status, "failed");
  } finally {
    if (prevEnvBin === undefined) delete process.env.TIANGONG_LCA_CLI_BIN;
    else process.env.TIANGONG_LCA_CLI_BIN = prevEnvBin;
    if (prevEnvSha === undefined) delete process.env.FOUNDRY_RETAINED_CLI_SHA256;
    else process.env.FOUNDRY_RETAINED_CLI_SHA256 = prevEnvSha;
    if (prevEnvUser === undefined) delete process.env.FOUNDRY_VERIFIED_USER_ID;
    else process.env.FOUNDRY_VERIFIED_USER_ID = prevEnvUser;
    if (prevEnvRef === undefined) delete process.env.FOUNDRY_VERIFIED_PROJECT_REF;
    else process.env.FOUNDRY_VERIFIED_PROJECT_REF = prevEnvRef;
    if (prevEnvApi === undefined) delete process.env.TIANGONG_LCA_API_BASE_URL;
    else process.env.TIANGONG_LCA_API_BASE_URL = prevEnvApi;
    if (prevEnvMode === undefined) delete process.env.FOUNDRY_ACCOUNT_MODE;
    else process.env.FOUNDRY_ACCOUNT_MODE = prevEnvMode;
  }

  // P2-10: resolveTiangongLcaCliRuntimeCommand enforces FOUNDRY_RETAINED_CLI_SHA256 unconditionally
  const mismatchedShaRuntime = resolveTiangongLcaCliRuntimeCommand({
    TIANGONG_LCA_CLI_BIN: bafuRetainedCliBin,
    FOUNDRY_RETAINED_CLI_SHA256: "0".repeat(64),
  });
  assert.equal(mismatchedShaRuntime.package, null);
  assert.equal(mismatchedShaRuntime.package_version, null);
  const authorizedRuntime = resolveTiangongLcaCliRuntimeCommand({
    TIANGONG_LCA_CLI_BIN: bafuRetainedCliBin,
    FOUNDRY_RETAINED_CLI_SHA256: bafuRetainedCliSha,
  });
  assert.equal(authorizedRuntime.package_version, "0.1.28");

  // P2-11: unwrapStrictDatasetRow supports single-key canonical type wrappers when datasetType is empty
  const unwrappedProc = unwrapStrictDatasetRow({ process: procDoc }, "");
  assert.equal(unwrappedProc.ok, true);
  if (unwrappedProc.ok) {
    assert.deepEqual(unwrappedProc.payload, procDoc);
    assert.equal(unwrappedProc.id, procId);
    assert.equal(unwrappedProc.version, "00.00.001");
  }
  const contactDoc = {
    contactDataSet: {
      contactInformation: {
        dataSetInformation: { "common:UUID": "28282828-3333-4444-8555-666666666666" },
      },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  };
  const unwrappedContact = unwrapStrictDatasetRow({ contact: contactDoc }, "");
  assert.equal(unwrappedContact.ok, true);
  if (unwrappedContact.ok) assert.deepEqual(unwrappedContact.payload, contactDoc);
  assert.equal(unwrapStrictDatasetRow({ unknownWrapper: procDoc }, "").ok, false);
  assert.equal(unwrapStrictDatasetRow({ process: procDoc, contact: contactDoc }, "").ok, false);
  assert.equal(
    unwrapStrictDatasetRow({ process: procDoc, id: "00000000-0000-4000-8000-000000000000" }, "").ok,
    false,
  );

  // P2-12: Blocked finalize with referenceIntentFile skips executable handoff without throwing and writes import ledger
  const refIntentFile = path.join(root, "ref-intent.json");
  fs.writeFileSync(
    refIntentFile,
    JSON.stringify({ schema_version: "dataset-exact-reference-intent.v1", references: [] }),
  );
  let handoffInvoked = false;
  let ledgerWritten = false;
  const rtUtils17 = createFoundryRuntimeUtils({ parseScalar: (v) => v, repoRoot: root });
  const finRefBlocked = createPostAuthoringFinalizeCommands({
    ...rtUtils17,
    repoRoot: root,
    executionEnvironment: { FOUNDRY_VERIFIED_USER_ID: USER_ID },
    applyCanonicalSupportRewrites: ({ rowsFile: rf }) => ({
      status: "completed",
      output_rows_file: rf,
      counts: { blockers: 0 },
      files: {},
    }),
    applyIdentityReferenceRewrites: ({ rowsFile: rf }) => ({
      status: "completed",
      output_rows_file: rf,
      counts: { flow_reference_rewrites: 0 },
      files: {},
    }),
    buildLibraryContactPayload: () => ({
      contactDataSet: { contactInformation: { dataSetInformation: {} } },
    }),
    contactGlobalReference: () => ({}),
    datasetIdentity: () => ({ id: procId, version: "00.00.001" }),
    datasetRowsFileStem: () => "processes",
    externalizeUnresolvedProcessFlowExchanges: ({ rowsFile: rf }) => ({
      status: "completed",
      output_rows_file: rf,
      counts: { externalized_exchanges: 0 },
      files: {},
    }),
    loadCanonicalSupportCache: () => ({
      index: { unitGroupById: new Map(), flowPropertyById: new Map() },
    }),
    processSourceReferenceRows: () => [],
    profileFullContextRequirement: () => null,
    repairTrueSourceClassification: () => {},
    repairTrueSourceDescription: () => {},
    repairTrueSourceIdentity: () => {},
    rewriteCanonicalSourceReferences: () => {},
    rewriteContactReferences: () => {},
    rewriteTrueSourceReferenceDescriptions: () => {},
    sourceReferenceRewritesFileForRowsFile: () => null,
    sourceSemanticSummary: () => ({ dataset_id: null, kind: "none" }),
    writeJsonLines: () => {},
    runDatasetCurationCleanup: ({ options }) => ({
      status: "completed",
      cleaned_rows_file: String(options?.rowsFile),
      files: {},
    }),
    runFinalizeAutoCurationQueue: () => ({ status: "not_required", files: {} }),
    runFinalizeIdentityPreflightStage: () => ({ status: "skipped", files: {} }),
    runTidasRowsValidation: () => ({ exit_code: 0, status: "passed", report_file: null }),
    runDatasetCurationGate: () => ({ status: "ready", files: {} }),
    runTiangongJsonStage: (stage, args) => {
      if (stage === "remote_verify_precommit") {
        return {
          stage,
          status: "blocked",
          exit_code: 2,
          spawned: false,
          stderr: "reference_intent_unsupported_in_dev_cli_v4",
          report: { status: "blocked", error_code: "reference_intent_unsupported_in_dev_cli_v4" },
          report_file: null,
        };
      }
      const outIdx = args.indexOf("--out-dir");
      const outD = outIdx >= 0 ? args[outIdx + 1] : path.join(root, "fin17-stage");
      const rf = path.join(outD, "outputs", "save-draft-rpc", "summary.json");
      fs.mkdirSync(path.dirname(rf), { recursive: true });
      fs.writeFileSync(rf, JSON.stringify({ status: "passed", blockers: [] }));
      return {
        stage,
        status: "passed",
        exit_code: 0,
        report: { status: "passed", blockers: [], files: { report: rf, summary_json: rf } },
        report_file: rf,
      };
    },
    runDatasetMutationManifest: () => ({
      status: "blocked",
      counts: { blockers: 1 },
      blockers: [{ code: "reference_intent_unsupported_in_dev_cli_v4" }],
      files: {},
    }),
    runDatasetCommitHandoffPlan: () => {
      handoffInvoked = true;
      throw new Error("should not construct executable handoff on blocked reference intent");
    },
    writeFinalizeImportLedger: () => {
      ledgerWritten = true;
      return { status: "written", files: {}, counts: { entries_written: 1 } };
    },
  });
  const finRefRes = finRefBlocked.runDatasetPostAuthoringFinalize({
    type: "process",
    rowsFile,
    referenceIntentFile: refIntentFile,
    outDir: path.join(root, "fin-ref-blocked"),
    verifyRemote: true,
    skipSourceContactRewrites: true,
  });
  assert.notEqual(finRefRes.status, "ready_for_remote_write");
  assert.equal(handoffInvoked, false, "blocked reference-intent finalize must not invoke handoff");
  assert.equal(
    ledgerWritten,
    true,
    "blocked reference-intent finalize must still write import ledger",
  );

  // P2-13: Colon-delimited plaintext secrets redacted (including after non-sensitive prefixes); invalid origin/ref sanitized in diagnostics
  const redactedColon = redactCredentialText(
    "diagnostic: refresh_token=synthetic-assign-after-prefix-88&ok=1\nerror: access_token: synthetic-colon-token-123\npassword: synthetic-colon-pass-456\n--label --api-key synthetic-flag-secret-789",
  );
  assert.doesNotMatch(redactedColon, /synthetic-assign-after-prefix-88/u);
  assert.doesNotMatch(redactedColon, /synthetic-colon-token-123/u);
  assert.doesNotMatch(redactedColon, /synthetic-colon-pass-456/u);
  assert.doesNotMatch(redactedColon, /synthetic-flag-secret-789/u);
  const badOriginRes = resolveAuthoritativeExpectedOrigin({
    verifiedProjectRef: "bad ref secret-token-999",
    apiBaseUrl: "https://user:super-secret-pass@example.com/path?token=leak123",
  });
  assert.equal(badOriginRes.origin, null);
  assert.ok(badOriginRes.conflicts.length > 0);
  const joinedConflicts = JSON.stringify(badOriginRes.conflicts);
  assert.doesNotMatch(joinedConflicts, /secret-token-999/u);
  assert.doesNotMatch(joinedConflicts, /super-secret-pass/u);
  assert.doesNotMatch(joinedConflicts, /leak123/u);
  assert.match(joinedConflicts, /<invalid-(?:origin|project-ref)>/u);
});

test("Round 18 trust boundaries: upstream handoff reconciliation, strict PATH resolution, nonzero dry-run exit, canonical checks freshness, complete row bijection, non-dry-run proof, credential-bearing origins, contact ack parity, stdin sentinel, and project-ref grammar", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-r18-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const factOf = (role: string, filePath: string) => {
    const bytes = fs.readFileSync(filePath);
    return {
      role,
      path: path.relative(root, filePath),
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  };
  const idA = "18181818-1111-4111-8111-111111111111";
  const idB = "18181818-2222-4222-8222-222222222222";
  const procA = {
    processDataSet: {
      processInformation: { dataSetInformation: { "common:UUID": idA } },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  };
  const procB = {
    processDataSet: {
      processInformation: { dataSetInformation: { "common:UUID": idB } },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  };
  const rowsFile = path.join(root, "proc.jsonl");
  fs.writeFileSync(rowsFile, `${JSON.stringify(procA)}\n`);
  const rowsFact = factOf("final_rows", rowsFile);
  const reqFile = path.join(root, "req.json");
  fs.writeFileSync(
    reqFile,
    JSON.stringify({
      id: idA,
      version: "00.00.001",
      content: procA,
      requestId: "r18-req",
      expectedActor: USER_ID,
      expectedEnvironment: TEST_ENV,
    }),
  );
  const reqFact = factOf("typed_write_request", reqFile);
  const commitSpec = createFoundryCommandSpec({
    executable: process.execPath,
    argv: [installedCli.binPath, "dataset", "process", "create", "--input", "req.json", "--json"],
    binding: { artifacts: [rowsFact, reqFact] },
  });
  const verifySpec = createFoundryCommandSpec({
    executable: process.execPath,
    argv: [
      installedCli.binPath,
      "dataset",
      "process",
      "get",
      "--id",
      idA,
      "--version",
      "00.00.001",
      "--json",
    ],
    binding: { artifacts: [rowsFact] },
  });

  // P1-1: Ready-scope handoff rejects mismatched manifest target_user_id, blocked finalize commit_handoff, mutated nested argv with stale sha256, and missing rewritten_process_file lineage
  const finPath = path.join(root, "fin.json");
  const manPath = path.join(root, "man.json");
  const planPath = path.join(root, "plan.json");
  const baseFin = {
    status: "ready_for_remote_write",
    dataset_type: "process",
    target_user_id: USER_ID,
    rows_file: rowsFact.path,
    final_rows_file: rowsFact.path,
    final_rows_artifact: { path: rowsFact.path, bytes: rowsFact.bytes, sha256: rowsFact.sha256 },
    commit_handoff: {
      status: "ready_for_explicit_commit",
      command: commitSpec,
      post_write_verify_command: verifySpec,
      counts: { blockers: 0 },
      blockers: [],
    },
    files: { mutation_manifest: "man.json", commit_handoff_plan: "plan.json" },
  };
  const baseMan = {
    status: "ready_for_remote_write",
    dataset_type: "process",
    target_user_id: USER_ID,
    rows_file: rowsFact.path,
    final_rows_artifact: { path: rowsFact.path, bytes: rowsFact.bytes, sha256: rowsFact.sha256 },
  };
  const basePlan = {
    status: "ready_for_explicit_commit",
    dataset_type: "process",
    target_user_id: USER_ID,
    expected_state_code: 0,
    verified_project_ref: "qgzvkongdjqiiamzbbts",
    finalize_report: "fin.json",
    mutation_manifest: "man.json",
    final_rows_file: rowsFact.path,
    final_rows_artifact: { path: rowsFact.path, bytes: rowsFact.bytes, sha256: rowsFact.sha256 },
    commands: { commit: commitSpec, post_write_verify: verifySpec },
  };
  const writeP11 = (fin: unknown, man: unknown, plan: unknown) => {
    fs.writeFileSync(finPath, JSON.stringify(fin));
    fs.writeFileSync(manPath, JSON.stringify(man));
    fs.writeFileSync(planPath, JSON.stringify(plan));
  };
  writeP11(baseFin, baseMan, basePlan);
  assert.equal(
    resolveVerifiedReadyScopeHandoffPlan({
      scopeHandoffPlanPath: "plan.json",
      authorizedRewrittenFile: rowsFact.path,
      expectedDatasetType: "process",
      requireAuthorizedRewrittenFile: true,
      commitSpec,
      verifySpec,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }).ok,
    true,
  );
  // Missing authoritative rewritten_process_file fails in production mode
  assert.equal(
    resolveVerifiedReadyScopeHandoffPlan({
      scopeHandoffPlanPath: "plan.json",
      expectedDatasetType: "process",
      requireAuthorizedRewrittenFile: true,
      commitSpec,
      verifySpec,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }).ok,
    false,
  );
  // Mismatched manifest target_user_id rejected
  writeP11(
    baseFin,
    { ...baseMan, target_user_id: "00000000-0000-4000-8000-000000000099" },
    basePlan,
  );
  assert.equal(
    resolveVerifiedReadyScopeHandoffPlan({
      scopeHandoffPlanPath: "plan.json",
      authorizedRewrittenFile: rowsFact.path,
      expectedDatasetType: "process",
      requireAuthorizedRewrittenFile: true,
      commitSpec,
      verifySpec,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }).ok,
    false,
  );
  // Blocked finalize commit_handoff rejected
  writeP11(
    { ...baseFin, commit_handoff: { status: "blocked", counts: { blockers: 1 }, blockers: [{}] } },
    baseMan,
    basePlan,
  );
  assert.equal(
    resolveVerifiedReadyScopeHandoffPlan({
      scopeHandoffPlanPath: "plan.json",
      authorizedRewrittenFile: rowsFact.path,
      expectedDatasetType: "process",
      requireAuthorizedRewrittenFile: true,
      commitSpec,
      verifySpec,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }).ok,
    false,
  );
  // Altered nested commit argv with unchanged stored sha256 rejected
  writeP11(baseFin, baseMan, {
    ...basePlan,
    commands: {
      commit: { ...commitSpec, argv: [...commitSpec.argv, "--extra-tampered"] },
      post_write_verify: verifySpec,
    },
  });
  assert.equal(
    resolveVerifiedReadyScopeHandoffPlan({
      scopeHandoffPlanPath: "plan.json",
      authorizedRewrittenFile: rowsFact.path,
      expectedDatasetType: "process",
      requireAuthorizedRewrittenFile: true,
      commitSpec,
      verifySpec,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }).ok,
    false,
  );
  writeP11(baseFin, baseMan, basePlan);

  // P1-2: Empty or relative PATH components before authorized retained binary fail closed
  const retainedBin = createQualifiedRetainedLegacyCliStub(path.join(root, "ret"), "0.1.28");
  const retainedSha = createHash("sha256").update(fs.readFileSync(retainedBin)).digest("hex");
  const retainedDir = path.dirname(retainedBin);
  const emptyPathBlocked = detectRemovedV4BatchCommand(
    ["tiangong-lca.js", "process", "save-draft", "--commit"],
    {
      cwd: root,
      env: {
        PATH: `${path.delimiter}${retainedDir}`,
        TIANGONG_LCA_CLI_BIN: retainedBin,
        FOUNDRY_RETAINED_CLI_SHA256: retainedSha,
      },
    },
  );
  assert.ok(emptyPathBlocked, "leading empty PATH segment must not qualify retained bare binary");
  const cleanPathAllowed = detectRemovedV4BatchCommand(
    ["tiangong-lca.js", "process", "save-draft", "--commit"],
    {
      cwd: root,
      env: {
        PATH: retainedDir,
        TIANGONG_LCA_CLI_BIN: retainedBin,
        FOUNDRY_RETAINED_CLI_SHA256: retainedSha,
      },
    },
  );
  assert.equal(
    cleanPathAllowed,
    null,
    "clean absolute PATH with matching digest qualifies retained binary",
  );

  // P1-3: Nonzero dry-run exit ALWAYS blocks finalize even when a fresh report was emitted
  const rtUtils18 = createFoundryRuntimeUtils({ parseScalar: (v) => v, repoRoot: root });
  const finNonzeroDry = createPostAuthoringFinalizeCommands({
    ...rtUtils18,
    repoRoot: root,
    executionEnvironment: { FOUNDRY_VERIFIED_USER_ID: USER_ID },
    applyCanonicalSupportRewrites: ({ rowsFile: rf }) => ({
      status: "completed",
      output_rows_file: rf,
      counts: { blockers: 0 },
      files: {},
    }),
    applyIdentityReferenceRewrites: ({ rowsFile: rf }) => ({
      status: "completed",
      output_rows_file: rf,
      counts: { flow_reference_rewrites: 0 },
      files: {},
    }),
    buildLibraryContactPayload: () => ({
      contactDataSet: { contactInformation: { dataSetInformation: {} } },
    }),
    contactGlobalReference: () => ({}),
    datasetIdentity: () => ({ id: idA, version: "00.00.001" }),
    datasetRowsFileStem: () => "processes",
    externalizeUnresolvedProcessFlowExchanges: ({ rowsFile: rf }) => ({
      status: "completed",
      output_rows_file: rf,
      counts: { externalized_exchanges: 0 },
      files: {},
    }),
    loadCanonicalSupportCache: () => ({
      index: { unitGroupById: new Map(), flowPropertyById: new Map() },
    }),
    processSourceReferenceRows: () => [],
    profileFullContextRequirement: () => null,
    repairTrueSourceClassification: () => {},
    repairTrueSourceDescription: () => {},
    repairTrueSourceIdentity: () => {},
    rewriteCanonicalSourceReferences: () => {},
    rewriteContactReferences: () => {},
    rewriteTrueSourceReferenceDescriptions: () => {},
    sourceReferenceRewritesFileForRowsFile: () => null,
    sourceSemanticSummary: () => ({ dataset_id: null, kind: "none" }),
    writeJsonLines: () => {},
    runDatasetCurationCleanup: ({ options }) => ({
      status: "completed",
      cleaned_rows_file: String(options?.rowsFile),
      files: {},
    }),
    runFinalizeAutoCurationQueue: () => ({ status: "not_required", files: {} }),
    runFinalizeIdentityPreflightStage: () => ({ status: "skipped", files: {} }),
    runTidasRowsValidation: () => ({ exit_code: 0, status: "passed", report_file: null }),
    runDatasetCurationGate: () => ({ status: "ready", files: {} }),
    runTiangongJsonStage: (stage, args) => {
      const outIdx = args.indexOf("--out-dir");
      const outD = outIdx >= 0 ? args[outIdx + 1] : path.join(root, "fin18-stage");
      const rf = path.join(outD, "outputs", "save-draft-rpc", "summary.json");
      fs.mkdirSync(path.dirname(rf), { recursive: true });
      fs.writeFileSync(rf, JSON.stringify({ status: "completed", blockers: [] }));
      const isDryRun = stage.includes("dry_run");
      return {
        stage,
        status: isDryRun ? "failed" : "passed",
        exit_code: isDryRun ? 1 : 0,
        report: { status: "completed", blockers: [], files: { report: rf, summary_json: rf } },
        report_file: rf,
      };
    },
    runDatasetMutationManifest: () => ({
      status: "ready_for_remote_write",
      counts: { blockers: 0 },
      files: {},
    }),
    runDatasetCommitHandoffPlan: () => ({
      status: "blocked",
      counts: { blockers: 1 },
      blockers: [],
      files: {},
    }),
  });
  const finNonzeroRes = finNonzeroDry.runDatasetPostAuthoringFinalize({
    type: "process",
    rowsFile,
    outDir: path.join(root, "fin18-nonzero"),
    skipSourceContactRewrites: true,
  });
  assert.notEqual(finNonzeroRes.status, "ready_for_remote_write");
  assert.ok(
    (finNonzeroRes.blockers as Array<{ code?: string }>).some(
      (b) => b.code === "dry_run_stage_failed",
    ),
    "nonzero dry-run exit with fresh report must still block finalize",
  );

  // P1-4: Remote verify freshness resolves files.checks via repoRoot (not reportDir) and rejects non-json/stale files
  const rvDir18 = path.join(root, "rv18-out");
  fs.writeFileSync(path.join(root, "checks.jsonl"), '{"role":"root","status":"ok"}\n');
  const rvBlockers18: Record<string, unknown>[] = [];
  const rvRes18 = runRemoteVerifyFinalizeStageBody({
    deps: {
      reportFileFromCliStage: (s) => s.report_file ?? null,
      repoRelativeMaybe: (p) => (typeof p === "string" && p ? path.relative(root, p) : null),
      resolveRepoPath: (v) => (typeof v === "string" && v ? path.resolve(root, v) : null),
      skippedPrewriteStage: (stage, message) => ({ stage, status: "skipped", message }),
      runTiangongJsonStage: () => {
        const rep = path.join(rvDir18, "outputs", "remote-verification-report.json");
        fs.mkdirSync(path.dirname(rep), { recursive: true });
        // Fresh report-dir checks.jsonl exists, but files.checks="checks.jsonl" resolves via repoRoot to the stale root file
        fs.writeFileSync(
          path.join(rvDir18, "outputs", "checks.jsonl"),
          '{"role":"root","status":"ok"}\n',
        );
        fs.writeFileSync(
          rep,
          JSON.stringify({
            status: "passed_remote_verification",
            files: { checks: "checks.jsonl" },
          }),
        );
        return {
          stage: "remote_verify_precommit",
          status: "passed_remote_verification",
          exit_code: 0,
          report: { status: "passed_remote_verification", files: { checks: "checks.jsonl" } },
          report_file: rep,
        };
      },
    },
    remoteOutDir: rvDir18,
    remoteArgs: ["dataset", "verify-remote"],
    prewriteGateReady: true,
    prewriteGateBlockers: rvBlockers18,
  });
  assert.equal(
    rvRes18.reportFile,
    null,
    "repo-root stale checks.jsonl must not pass stage freshness",
  );
  assert.ok(rvBlockers18.some((b) => b.code === "remote_verify_report_stale_or_missing"));
  const nonJsonFile = path.join(rvDir18, "outputs", "stale.txt");
  fs.writeFileSync(nonJsonFile, "{}");
  assert.equal(isFreshFileInsideDir(nonJsonFile, rvDir18, new Map()), false);

  // P1-5 & P1-6: Complete 1:1 row bijection (clean + 23505 recovery), non-dry-run boolean proof, and strict ready-scope row checks
  const twoRowsFile = path.join(root, "two-proc.jsonl");
  fs.writeFileSync(twoRowsFile, `${JSON.stringify(procA)}\n${JSON.stringify(procB)}\n`);
  const twoIntended = [
    {
      rowIndex: 0,
      table: "processes",
      id: idA,
      version: "00.00.001",
      payloadSha256: canonicalPayloadSha256(procA),
    },
    {
      rowIndex: 1,
      table: "processes",
      id: idB,
      version: "00.00.001",
      payloadSha256: canonicalPayloadSha256(procB),
    },
  ];
  const commitDeps18 = {
    asText: (v: unknown) => (v == null ? "" : String(v).trim()),
    fileExists: (p: string) => fs.existsSync(p),
    readJsonLines: (p: string) =>
      fs
        .readFileSync(p, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    repoRelativeMaybe: (p: string | null | undefined) => (p ? path.relative(root, p) : null),
    repoRelativePath: (p: string) => path.relative(root, p),
    reportInputPath: (r: Record<string, unknown>) => r.input_path ?? r.rows_file ?? null,
    resolveRepoPath: (v: unknown) => (typeof v === "string" && v ? path.resolve(root, v) : null),
    sameResolvedPath: (a: string, b: string) => path.resolve(a) === path.resolve(b),
  };
  // P1-5: 23505 failure for A + success for A (B omitted!) MUST fail
  const dupRecBlockers: Record<string, unknown>[] = [];
  const dupRecRes = validateCloseoutCommitReport({
    commitReport: {
      input_path: path.relative(root, twoRowsFile),
      status: "completed_with_failures",
      mode: "commit",
      commit: true,
      dry_run: false,
      counts: { executed: 1, failed: 1 },
      rows: [
        {
          id: idA,
          version: "00.00.001",
          status: "failed",
          error: { code: "23505", message: "dataset with same id and version already exists" },
        },
        { id: idA, version: "00.00.001", status: "ok" },
      ],
    },
    commitReportPath: path.join(root, "dup-rec.json"),
    datasetType: "process",
    finalRowsFile: twoRowsFile,
    expectedRows: 2,
    intendedRoots: twoIntended,
    blockers: dupRecBlockers,
    handoffPlan: basePlan,
    targetUserId: USER_ID,
    expectedStateCode: 0,
    deps: commitDeps18,
  });
  assert.equal(dupRecRes.sameIdRecovery, false);
  assert.ok(dupRecBlockers.length > 0);
  // P1-5: Clean report with two successes for A (B omitted!) MUST fail
  const dupCleanBlockers: Record<string, unknown>[] = [];
  validateCloseoutCommitReport({
    commitReport: {
      input_path: path.relative(root, twoRowsFile),
      status: "completed",
      mode: "commit",
      commit: true,
      dry_run: false,
      counts: { executed: 2, failed: 0 },
      rows: [
        { id: idA, version: "00.00.001", status: "ok" },
        { id: idA, version: "00.00.001", status: "ok" },
      ],
    },
    commitReportPath: path.join(root, "dup-clean.json"),
    datasetType: "process",
    finalRowsFile: twoRowsFile,
    expectedRows: 2,
    intendedRoots: twoIntended,
    blockers: dupCleanBlockers,
    handoffPlan: basePlan,
    targetUserId: USER_ID,
    expectedStateCode: 0,
    deps: commitDeps18,
  });
  assert.ok(dupCleanBlockers.length > 0);
  // P1-6: Commit report omitting BOTH commit and dry_run MUST fail
  const noFlagBlockers: Record<string, unknown>[] = [];
  validateCloseoutCommitReport({
    commitReport: {
      input_path: path.relative(root, rowsFile),
      status: "completed",
      mode: "commit",
      counts: { executed: 1, failed: 0 },
    },
    commitReportPath: path.join(root, "no-flag.json"),
    datasetType: "process",
    finalRowsFile: rowsFile,
    expectedRows: 1,
    intendedRoots: [twoIntended[0]],
    blockers: noFlagBlockers,
    handoffPlan: basePlan,
    targetUserId: USER_ID,
    expectedStateCode: 0,
    deps: commitDeps18,
  });
  assert.ok(noFlagBlockers.some((b) => b.code === "commit_report_commit_flag_false"));

  // P1-7 & P2-8: Credential-bearing origin rejected & redacted; contact commit validator rejects negative ack/readback/dryRun flags
  assert.match(
    redactCredentialText("https://user:super-secret@example.com/path"),
    /^https:\/\/\[REDACTED\]:\[REDACTED\]@example\.com\/path$/u,
  );
  const cId = "18181818-3333-4333-8333-333333333333";
  const cDoc = contactPayload(cId, new Date("2026-08-25T12:36:00.000Z"));
  const cDigest = createHash("sha256").update(JSON.stringify(cDoc)).digest("hex");
  const baseContactCommit = {
    schemaVersion: 1,
    operation: "dataset contact create",
    status: "completed",
    outcome: "dataset_written",
    error: null,
    artifacts: [],
    warnings: [],
    completeness: {},
    context: {
      environment: TEST_ENV,
      actor: { id: USER_ID, source: "online" },
      requestId: "r18-c",
      observation: { source: "remote", time: "2026-08-25T12:36:00.000Z" },
      effectiveInput: { id: cId, version: "00.00.001", action: "create", contentDigest: cDigest },
    },
    data: {
      subject: { type: "contact", id: cId, version: "00.00.001" },
      contentDigest: cDigest,
      stage: "readback",
      acknowledged: true,
      acknowledgement: { received: true, ok: true },
      readback: {
        available: true,
        establishesRequestOutcome: true,
        contentMatchesIntent: true,
        subject: { type: "contact", id: cId, version: "00.00.001" },
      },
    },
  };
  assert.doesNotThrow(() =>
    validateCommit(baseContactCommit, cId, USER_ID, TEST_ENV, "r18-c", cDigest),
  );
  for (const mutate of [
    (d: Record<string, unknown>) => {
      d.dryRun = true;
    },
    (d: Record<string, unknown>) => {
      (d.acknowledgement as Record<string, unknown>).accepted = false;
    },
    (d: Record<string, unknown>) => {
      (d.acknowledgement as Record<string, unknown>).confirmed = false;
    },
    (d: Record<string, unknown>) => {
      (d.readback as Record<string, unknown>).ok = false;
    },
    (d: Record<string, unknown>) => {
      (d.readback as Record<string, unknown>).matches = false;
    },
  ]) {
    const clone = structuredClone(baseContactCommit);
    mutate(clone.data);
    assert.throws(() => validateCommit(clone, cId, USER_ID, TEST_ENV, "r18-c", cDigest));
  }
  assert.throws(() =>
    validateDryRun(
      {
        ...baseContactCommit,
        outcome: "preview_completed",
        completeness: { dryRun: true },
        context: {
          ...baseContactCommit.context,
          environment: "https://user:secret@qgzvkongdjqiiamzbbts.supabase.co",
        },
      },
      cId,
      USER_ID,
      TEST_ENV,
      "r18-c",
      cDigest,
    ),
  );

  // P1-7: Manifest remote-verify blocker does not echo credential-bearing URL into persisted blockers
  const badEnvBlockers = buildEvidenceScopeBlockers({
    repoRoot: root,
    rowsFile,
    rows: [procA],
    datasetType: "process",
    evidenceContract: "typed_v4",
    expectedEnvironment: TEST_ENV,
    schemaReportArtifact: { path: path.join(root, "s.json"), value: { input_path: rowsFile } },
    remoteVerifyArtifact: {
      path: path.join(root, "rv.json"),
      value: {
        schema: TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
        status: "passed_remote_verification",
        input_path: rowsFile,
        environment: "https://alice:my-secret-pw@example.com/p?token=tok123",
      },
    },
  });
  const badEnvText = JSON.stringify(badEnvBlockers);
  assert.doesNotMatch(badEnvText, /my-secret-pw/u);
  assert.doesNotMatch(badEnvText, /tok123/u);
  assert.match(badEnvText, /<invalid-origin>/u);

  // P2-9: Inline stdin sentinel --input=- rejected consistently
  assert.equal(extractOptionValues(["--input=-"], ["--input"]), null);
  assert.equal(
    parseStrictTypedFlags(
      ["--input=-", "--json"],
      TYPED_COMMIT_VALUE_FLAGS,
      TYPED_COMMIT_BOOL_FLAGS,
    ),
    null,
  );

  // P2-10: Project-ref grammar rejects malformed refs with dots or slashes
  const malformedRefRes = resolveAuthoritativeExpectedOrigin({
    verifiedProjectRef: "other.invalid/path",
  });
  assert.equal(malformedRefRes.origin, null);
  assert.equal(malformedRefRes.verifiedOrigin, null);
  assert.ok(malformedRefRes.conflicts.length > 0);
});

test("Round 19 trust boundaries: mandatory upstream approval, account mode, input-only lineage, symlink freshness, unified commit/recovery checks, single-buffer drift, strict stage parser, empty SHA fail-closed, repoRoot accepted-diff, shared typed ack, and redaction/ref hygiene", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foundry-r19-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installedCli = resolveInstalledTiangongLcaCliPackage();
  const idA = "11111111-1111-4111-8111-111111111191";
  const procA = {
    processDataSet: {
      processInformation: { dataSetInformation: { "common:UUID": idA } },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  };
  const factOf = (role: string, filePath: string) => {
    const bytes = fs.readFileSync(filePath);
    return {
      role,
      path: path.relative(root, filePath),
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  };
  const rwFile = path.join(root, "rewritten.jsonl");
  const otherInputFile = path.join(root, "unrelated-input.jsonl");
  const finalFile = path.join(root, "final.jsonl");
  const reqFile = path.join(root, "req.json");
  fs.writeFileSync(rwFile, `${JSON.stringify(procA)}\n`);
  fs.writeFileSync(otherInputFile, `${JSON.stringify(procA)}\n`);
  fs.writeFileSync(finalFile, `${JSON.stringify(procA)}\n`);
  fs.writeFileSync(
    reqFile,
    JSON.stringify({
      id: idA,
      version: "00.00.001",
      content: procA,
      requestId: "r19-req",
      expectedActor: USER_ID,
      expectedEnvironment: TEST_ENV,
    }),
  );
  const rowsFact = factOf("final_rows", finalFile);
  const reqFact = factOf("typed_write_request", reqFile);
  const commitSpec = createFoundryCommandSpec({
    executable: process.execPath,
    argv: [installedCli.binPath, "dataset", "process", "create", "--input", "req.json", "--json"],
    binding: { artifacts: [rowsFact, reqFact] },
  });
  const altCommitSpec = createFoundryCommandSpec({
    executable: process.execPath,
    argv: [installedCli.binPath, "dataset", "process", "save", "--input", "req.json", "--json"],
    binding: { artifacts: [rowsFact, reqFact] },
  });
  const verifySpec = createFoundryCommandSpec({
    executable: process.execPath,
    argv: [
      installedCli.binPath,
      "dataset",
      "process",
      "get",
      "--id",
      idA,
      "--version",
      "00.00.001",
      "--json",
    ],
    binding: { artifacts: [rowsFact] },
  });

  // P1-1 & P1-3: Missing upstream fields, conflicting finalize CommandSpec, and output-path-only lineage rejected
  const finPath = path.join(root, "fin.json");
  const manPath = path.join(root, "man.json");
  const planPath = path.join(root, "plan.json");
  const baseFin = {
    status: "ready_for_remote_write",
    dataset_type: "process",
    target_user_id: USER_ID,
    rows_file: "rewritten.jsonl",
    final_rows_file: "final.jsonl",
    final_rows_artifact: { path: rowsFact.path, bytes: rowsFact.bytes, sha256: rowsFact.sha256 },
    commit_handoff: {
      status: "ready_for_explicit_commit",
      command: commitSpec,
      post_write_verify_command: verifySpec,
      blockers: [],
    },
    files: { mutation_manifest: "man.json", commit_handoff_plan: "plan.json" },
  };
  const baseMan = {
    status: "ready_for_remote_write",
    dataset_type: "process",
    target_user_id: USER_ID,
    rows_file: "final.jsonl",
    final_rows_artifact: { path: rowsFact.path, bytes: rowsFact.bytes, sha256: rowsFact.sha256 },
  };
  const basePlan = {
    status: "ready_for_explicit_commit",
    dataset_type: "process",
    target_user_id: USER_ID,
    verified_user_id: USER_ID,
    verified_project_ref: "qgzvkongdjqiiamzbbts",
    account_mode: "ordinary",
    expected_state_code: 0,
    finalize_report: "fin.json",
    mutation_manifest: "man.json",
    final_rows_file: "final.jsonl",
    final_rows_artifact: { path: rowsFact.path, bytes: rowsFact.bytes, sha256: rowsFact.sha256 },
    commands: { commit: commitSpec, post_write_verify: verifySpec },
  };
  const checkAuth = (fin: unknown, man: unknown, plan: unknown, rw = "rewritten.jsonl") => {
    fs.writeFileSync(finPath, JSON.stringify(fin));
    fs.writeFileSync(manPath, JSON.stringify(man));
    fs.writeFileSync(planPath, JSON.stringify(plan));
    return resolveVerifiedReadyScopeHandoffPlan({
      scopeHandoffPlanPath: "plan.json",
      authorizedRewrittenFile: rw,
      expectedDatasetType: "process",
      requireAuthorizedRewrittenFile: true,
      commitSpec,
      verifySpec,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }).ok;
  };
  assert.equal(checkAuth(baseFin, baseMan, basePlan), true);
  assert.equal(checkAuth({ ...baseFin, dataset_type: undefined }, baseMan, basePlan), false);
  assert.equal(checkAuth(baseFin, { ...baseMan, dataset_type: undefined }, basePlan), false);
  assert.equal(checkAuth(baseFin, { ...baseMan, target_user_id: null }, basePlan), false);
  assert.equal(checkAuth({ ...baseFin, commit_handoff: undefined }, baseMan, basePlan), false);
  assert.equal(
    checkAuth(
      { ...baseFin, commit_handoff: { ...baseFin.commit_handoff, command: altCommitSpec } },
      baseMan,
      basePlan,
    ),
    false,
  );
  assert.equal(
    checkAuth({ ...baseFin, files: { mutation_manifest: "man.json" } }, baseMan, basePlan),
    false,
  );
  // Missing commit_handoff.blockers and nested commit_handoff.files.report without files.commit_handoff_plan rejected
  assert.equal(
    checkAuth(
      { ...baseFin, commit_handoff: { ...baseFin.commit_handoff, blockers: undefined } },
      baseMan,
      basePlan,
    ),
    false,
  );
  assert.equal(
    checkAuth(
      {
        ...baseFin,
        commit_handoff: { ...baseFin.commit_handoff, files: { report: "plan.json" } },
        files: { mutation_manifest: "man.json" },
      },
      baseMan,
      basePlan,
    ),
    false,
  );
  assert.equal(
    checkAuth({ ...baseFin, files: { commit_handoff_plan: "plan.json" } }, baseMan, basePlan),
    false,
  );
  // P1-3: Unrelated rows_file cannot pass just because final_rows_file matches authorizedRewrittenFile
  assert.equal(
    checkAuth(
      {
        ...baseFin,
        rows_file: "unrelated-input.jsonl",
        pre_cleanup_rows_file: "unrelated-input.jsonl",
      },
      baseMan,
      basePlan,
      "final.jsonl",
    ),
    false,
  );

  // P1-2: Ready-scope guard enforces receipt-bound account_mode via assertReceiptBoundHandoffAccount
  const r19Env = {
    FOUNDRY_VERIFIED_PROJECT_REF: "qgzvkongdjqiiamzbbts",
    FOUNDRY_VERIFIED_USER_ID: USER_ID,
    FOUNDRY_ACCOUNT_MODE: "ordinary",
  };
  assert.equal(
    commandSpecArtifactsMatch(commitSpec, verifySpec, {
      cwd: root,
      repoRoot,
      env: r19Env,
      handoffPlan: basePlan,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }),
    true,
  );
  assert.equal(
    commandSpecArtifactsMatch(commitSpec, verifySpec, {
      cwd: root,
      repoRoot,
      env: { ...r19Env, FOUNDRY_ACCOUNT_MODE: "production-test" },
      handoffPlan: basePlan,
      resolveArtifactPath: (p) => path.resolve(root, p),
    }),
    false,
  );

  // P1-4: Symlinked parent directory alias must NOT classify an unchanged file as fresh
  const freshDir = path.join(root, "fresh-out");
  const realSub = path.join(freshDir, "real");
  const linkSub = path.join(freshDir, "alias");
  fs.mkdirSync(realSub, { recursive: true });
  const staleRep = path.join(realSub, "report.json");
  fs.writeFileSync(staleRep, JSON.stringify({ ok: true }));
  fs.symlinkSync(realSub, linkSub);
  const preMap = snapshotDirectoryJsonFiles(freshDir);
  assert.equal(isFreshFileInsideDir(staleRep, freshDir, preMap), false);
  assert.equal(isFreshFileInsideDir(path.join(linkSub, "report.json"), freshDir, preMap), false);
  const aliasCand = path.join(linkSub, "report.json");
  const hSnap = snapshotHandoffReportPaths([staleRep], { fileExists: (p) => fs.existsSync(p) });
  assert.equal(
    resolveFreshHandoffReportPath([aliasCand], hSnap, {
      fileExists: (p) => fs.existsSync(p),
      repoRoot: root,
    }),
    null,
  );
  // Symlinked verify report file rejected in ready-scope readback even when snapshot marked nonexistent
  const symVerifyOut = path.join(root, "sym-verify");
  fs.mkdirSync(path.join(symVerifyOut, "outputs"), { recursive: true });
  const oldVerifyFile = path.join(root, "old-verify.json");
  fs.writeFileSync(
    oldVerifyFile,
    JSON.stringify({
      status: "passed_remote_verification",
      compare_root_payload: true,
      input_path: finalFile,
      input_sha256: rowsFact.sha256,
      counts: { rows: 1, blockers: 0, root_readback_checks: 1, root_payload_mismatches: 0 },
      blockers: [],
      checks: [
        {
          role: "root",
          table: "processes",
          id: idA,
          version: "00.00.001",
          row_index: 0,
          path: "/processDataSet#readback",
          status: "ok",
          local_payload_sha256: canonicalPayloadSha256(procA),
          remote_payload_sha256: canonicalPayloadSha256(procA),
          remote_user_id: USER_ID,
          remote_state_code: 0,
        },
      ],
    }),
  );
  const symVerifyReport = path.join(symVerifyOut, "outputs", "remote-verification-report.json");
  fs.symlinkSync(oldVerifyFile, symVerifyReport);
  const symRetBin = createQualifiedRetainedLegacyCliStub(path.join(root, "sym-ret"), "0.1.28");
  const ret19VerifySpec = createFoundryCommandSpec({
    executable: symRetBin,
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      "final.jsonl",
      "--out-dir",
      "sym-verify",
      "--target-user-id",
      USER_ID,
      "--state-code",
      "0",
      "--compare-root-payload",
    ],
    binding: { artifacts: [rowsFact] },
  });
  const symVerifySnap = snapshotVerifyReportBeforeRun(ret19VerifySpec, root);
  assert.equal(
    verifyReadyScopeReadbackEvidence({
      spec: ret19VerifySpec,
      cwd: root,
      env: r19Env,
      stdout: "",
      resolveArtifactPath: (p) => path.resolve(root, p),
      preRunSnapshot: symVerifySnap,
    }).ok,
    false,
  );

  // P1-5: Contract-specific commit booleans, table/alias checks, and mandatory recovery counts
  const commitDeps19 = {
    asText: (v: unknown) => (v == null ? "" : String(v).trim()),
    fileExists: (p: string) => fs.existsSync(p),
    readJsonLines: (p: string) =>
      fs
        .readFileSync(p, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    repoRelativeMaybe: (p: string | null | undefined) => (p ? path.relative(root, p) : null),
    repoRelativePath: (p: string) => path.relative(root, p),
    reportInputPath: (r: Record<string, unknown>) => r.input_path ?? r.rows_file ?? null,
    resolveRepoPath: (v: unknown) => (typeof v === "string" && v ? path.resolve(root, v) : null),
    sameResolvedPath: (a: string, b: string) => path.resolve(a) === path.resolve(b),
  };
  const procRoot = [
    {
      rowIndex: 0,
      table: "processes",
      id: idA,
      version: "00.00.001",
      payloadSha256: canonicalPayloadSha256(procA),
    },
  ];
  // Process with only dry_run: false rejected
  const procDryOnlyBlockers: Record<string, unknown>[] = [];
  validateCloseoutCommitReport({
    commitReport: {
      input_path: "final.jsonl",
      status: "completed",
      mode: "commit",
      dry_run: false,
      counts: { executed: 1, failed: 0 },
    },
    commitReportPath: path.join(root, "c1.json"),
    datasetType: "process",
    finalRowsFile: finalFile,
    expectedRows: 1,
    intendedRoots: procRoot,
    blockers: procDryOnlyBlockers,
    handoffPlan: basePlan,
    targetUserId: USER_ID,
    expectedStateCode: 0,
    deps: commitDeps19,
  });
  assert.ok(procDryOnlyBlockers.some((b) => b.code === "commit_report_commit_flag_false"));
  // Flow publish with only commit: true rejected
  const flowCommitOnlyBlockers: Record<string, unknown>[] = [];
  validateCloseoutCommitReport({
    commitReport: {
      input_path: "final.jsonl",
      status: "completed",
      mode: "commit",
      commit: true,
      counts: { success_count: 1, failed: 0 },
    },
    commitReportPath: path.join(root, "c2.json"),
    datasetType: "flow",
    finalRowsFile: finalFile,
    expectedRows: 1,
    intendedRoots: [{ ...procRoot[0], table: "flows" }],
    blockers: flowCommitOnlyBlockers,
    targetUserId: USER_ID,
    expectedStateCode: 0,
    deps: commitDeps19,
  });
  assert.ok(flowCommitOnlyBlockers.some((b) => b.code === "commit_report_commit_flag_false"));
  // 23505 recovery naming wrong table ("flows" for "processes") or omitting executed/success_count rejected
  const wrongTableRecBlockers: Record<string, unknown>[] = [];
  const wrongTableRec = validateCloseoutCommitReport({
    commitReport: {
      input_path: "final.jsonl",
      status: "completed_with_failures",
      mode: "commit",
      commit: true,
      counts: { executed: 0, failed: 1 },
      failures: [
        {
          table: "flows",
          id: idA,
          version: "00.00.001",
          code: "23505",
          message: "dataset with same id and version already exists",
        },
      ],
    },
    commitReportPath: path.join(root, "c3.json"),
    datasetType: "process",
    finalRowsFile: finalFile,
    expectedRows: 1,
    intendedRoots: procRoot,
    blockers: wrongTableRecBlockers,
    handoffPlan: basePlan,
    targetUserId: USER_ID,
    expectedStateCode: 0,
    deps: commitDeps19,
  });
  assert.equal(wrongTableRec.sameIdRecovery, false);
  assert.ok(wrongTableRecBlockers.length > 0);
  const noCountsRecBlockers: Record<string, unknown>[] = [];
  const noCountsRec = validateCloseoutCommitReport({
    commitReport: {
      input_path: "final.jsonl",
      status: "completed_with_failures",
      mode: "commit",
      commit: true,
      counts: { failed: 1 },
      failures: [
        {
          table: "processes",
          id: idA,
          version: "00.00.001",
          code: "23505",
          message: "dataset with same id and version already exists",
        },
      ],
    },
    commitReportPath: path.join(root, "c4.json"),
    datasetType: "process",
    finalRowsFile: finalFile,
    expectedRows: 1,
    intendedRoots: procRoot,
    blockers: noCountsRecBlockers,
    handoffPlan: basePlan,
    targetUserId: USER_ID,
    expectedStateCode: 0,
    deps: commitDeps19,
  });
  assert.equal(noCountsRec.sameIdRecovery, false);
  assert.ok(noCountsRecBlockers.length > 0);

  // P1-6: Remote verify rejects on-disk drift between initial read and report emission
  const driftInput = path.join(root, "drift-proc.jsonl");
  fs.writeFileSync(driftInput, `${JSON.stringify(procA)}\n`);
  const driftVerify = runTypedV4VerifyRemoteStage({
    stage: "remote_verify",
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      driftInput,
      "--out-dir",
      path.join(root, "drift-verify-out"),
      "--root-policy",
      "candidate",
      "--target-user-id",
      USER_ID,
      "--state-code",
      "0",
    ],
    cli: { command: installedCli.binPath, args: [], package_version: "0.4.6" },
    localPath: (v) => path.resolve(root, String(v)),
    expectedEnvironment: TEST_ENV,
    runJsonCli: () => {
      fs.writeFileSync(driftInput, `${JSON.stringify(procA)}\n# drifted\n`);
      return {
        exitCode: 1,
        stderr: "",
        report: {
          schemaVersion: 1,
          operation: "dataset process get",
          status: "failed",
          outcome: "not_found",
          context: {
            environment: TEST_ENV,
            effectiveInput: { type: "process", action: "get", id: idA, version: "00.00.001" },
          },
          completeness: { complete: true },
          error: { code: "NOT_FOUND" },
        },
      };
    },
  });
  assert.equal(driftVerify?.status, "blocked_remote_verification");
  assert.equal(driftVerify?.exit_code, 1);

  // P2-7: parseStrictCliStageArgs rejects stdin sentinels, trailing whitespace, and tabs
  for (const badArgv of [
    ["dataset", "verify-remote", "--input=-", "--out-dir", "out"],
    ["dataset", "verify-remote", "--input", "-", "--out-dir", "out"],
    ["dataset", "verify-remote", "--input", "file.jsonl ", "--out-dir", "out"],
    ["dataset", "verify-remote", "--input", "file\t.jsonl", "--out-dir", "out"],
  ]) {
    assert.throws(() =>
      parseStrictCliStageArgs(badArgv, {
        valueFlags: ["--input", "--out-dir"],
        booleanFlags: [],
      }),
    );
  }

  // P2-8: Empty or whitespace-only FOUNDRY_RETAINED_CLI_SHA256 fails closed
  const ret19 = createQualifiedRetainedLegacyCliStub(path.join(root, "ret19"), "0.1.28");
  for (const badSha of ["", "   ", "deadbeef"]) {
    assert.ok(
      detectRemovedV4BatchCommand([ret19, "process", "save-draft", "--commit"], {
        repoRoot,
        cwd: root,
        env: { TIANGONG_LCA_CLI_BIN: ret19, FOUNDRY_RETAINED_CLI_SHA256: badSha },
      }),
    );
  }

  // P2-9: Accepted-diff resolves repository-relative checks/input against repoRoot even when process CWD differs
  const relVerifyDir = path.join(root, "rel-verify", "outputs");
  fs.mkdirSync(relVerifyDir, { recursive: true });
  const relChecksPath = path.join(relVerifyDir, "remote-verification.jsonl");
  const relReportPath = path.join(relVerifyDir, "remote-verification-report.json");
  fs.writeFileSync(
    relChecksPath,
    `${JSON.stringify({ role: "root", status: "payload_mismatch" })}\n`,
  );
  fs.writeFileSync(
    relReportPath,
    JSON.stringify({
      status: "blocked_remote_verification",
      input_path: "final.jsonl",
      input_sha256: rowsFact.sha256,
      counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
      blockers: [{ code: "payload_mismatch", role: "root", table: "processes" }],
      files: { checks: path.relative(root, relChecksPath) },
    }),
  );
  const relRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    repoRoot: root,
    verifyReportPath: relReportPath,
    outDir: path.join(root, "rel-acc-out"),
    runCliGet: () => ({ ok: false, error: "probe-stop" }),
  });
  assert.notEqual(relRes.accepted ? "ok" : relRes.reason, "verify_report_input_missing");
  assert.notEqual(relRes.accepted ? "ok" : relRes.reason, "verify_checks_missing");

  // P2-10: Shared typed mutation ack validator enforces ack.data identity and strict true optional booleans
  const cDigest19 = createHash("sha256").update(JSON.stringify(procA)).digest("hex");
  const validTypedAck = {
    schemaVersion: 1,
    operation: "dataset process create",
    status: "completed",
    outcome: "dataset_written",
    error: null,
    completeness: { dryRun: false },
    context: {
      environment: TEST_ENV,
      requestId: "r19-req",
      actor: { id: USER_ID, source: "online" },
      observation: { source: "remote" },
      effectiveInput: { id: idA, version: "00.00.001", action: "create", contentDigest: cDigest19 },
    },
    data: {
      stage: "readback",
      dispatched: true,
      acknowledged: true,
      contentDigest: cDigest19,
      subject: { type: "process", id: idA, version: "00.00.001" },
      acknowledgement: {
        received: true,
        version: "00.00.001",
        data: { id: idA, version: "00.00.001" },
      },
      readback: {
        available: true,
        establishesRequestOutcome: true,
        contentMatchesIntent: true,
        subject: { type: "process", id: idA, version: "00.00.001" },
      },
    },
  };
  const exp19 = {
    cliType: "process",
    action: "create" as const,
    expectedId: idA,
    expectedVersion: "00.00.001",
    expectedUserId: USER_ID,
    expectedOrigin: TEST_ENV,
    expectedRequestId: "r19-req",
    expectedContentDigest: cDigest19,
  };
  assert.equal(validateTypedV4MutationEnvelope(validTypedAck, exp19).ok, true);
  assert.equal(
    validateTypedV4MutationEnvelope(
      {
        ...validTypedAck,
        data: {
          ...validTypedAck.data,
          acknowledgement: {
            received: true,
            data: { id: "00000000-0000-4000-8000-000000000099", version: "00.00.001" },
          },
        },
      },
      exp19,
    ).ok,
    false,
  );
  assert.equal(
    validateTypedV4MutationEnvelope(
      { ...validTypedAck, data: { ...validTypedAck.data, dispatched: "yes" } },
      exp19,
    ).ok,
    false,
  );

  // P2-11: Password-only URL userinfo, multi-token auth schemes, and strict ASCII project ref hygiene
  assert.equal(
    redactCredentialText("https://:FAKE@host.test/path"),
    "https://:[REDACTED]@host.test/path",
  );
  assert.equal(redactCredentialText("token: Bearer FAKE"), "token: [REDACTED]");
  assert.equal(redactCredentialText("--authorization Bearer FAKE"), "--authorization [REDACTED]");
  assert.deepEqual(redactArgv(["--authorization", "Bearer", "FAKE"]), [
    "--authorization",
    "[REDACTED]",
  ]);
  const redactedDiag = redactDiagnosticValue({
    executable: "tiangong-lca",
    argv: ["--authorization", "Bearer", "FAKE", "--json"],
  }) as { argv: string[] };
  assert.deepEqual(redactedDiag.argv, ["--authorization", "[REDACTED]", "--json"]);
  assert.equal(isValidSupabaseProjectRef("abc-123"), true);
  assert.equal(isValidSupabaseProjectRef("abc-"), false);
  assert.equal(isValidSupabaseProjectRef("\u212aabc"), false);
  assert.equal(isValidSupabaseProjectRef("\u017fabc"), false);
});
