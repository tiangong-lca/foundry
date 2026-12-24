import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { contactPayload } from "../../src/cases/production-contact-draft-reports.ts";
import { executeHandoff } from "../../src/lib/bafu-orchestration/process-handoff.ts";
import { createBatchPostWriteHandoffService } from "../../src/lib/batch-orchestration/post-write-handoff.ts";
import { TYPED_V4_CLI_PACKAGE_VERSION } from "../../src/lib/cli-compatibility-capabilities.ts";
import { createCliWrapperCommands } from "../../src/lib/finalize-owners/cli-wrappers.ts";
import { buildRemoteVerifyCliArgs } from "../../src/lib/finalize-owners/post-authoring-report-counts.ts";
import { runRemoteVerifyFinalizeStageBody } from "../../src/lib/finalize-owners/post-authoring-reports.ts";
import {
  TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
  runTypedV4VerifyRemoteStage,
} from "../../src/lib/finalize-owners/typed-cli-v4-remote-verify.ts";
import {
  TYPED_CLI_V4_DRY_RUN_SCHEMA,
  cliContentDigest,
  detectRemovedV4BatchCommand,
  guardV4LegacyBatchStage,
} from "../../src/lib/finalize-owners/typed-cli-v4-stage.ts";
import {
  createFoundryRuntimeUtils,
  resolveInstalledTiangongLcaCliPackage,
  resolveTiangongLcaCliRuntimeCommand,
} from "../../src/lib/foundry-runtime-utils.ts";
import {
  assertFoundryCommandSpecBindsArtifact,
  createFoundryCommandSpec,
} from "../../src/lib/foundry-command-spec.ts";
import { createFoundryFinalizeOwners } from "../../src/lib/foundry-finalize-owners.ts";
import {
  captureFoundryInput,
  createFoundryRuntimeContext,
} from "../../src/lib/foundry-runtime-context.ts";
import { qualifyFoundryRuntime } from "../../src/lib/foundry-runtime-qualification.ts";
import { sha256Json } from "../../src/lib/identity-preflight-proof.ts";
import { workflowFixture } from "../fixtures/foundry-public-workflow.ts";
import { buildEvidenceScopeBlockers } from "../../src/lib/import-curation/internal/workflow-evidence-scope.ts";
import { buildWriteCandidateItem } from "../../src/lib/import-curation/internal/workflow-reference-closure.ts";
import { createReadyScopeCommandExecutor } from "../../src/lib/library-orchestration/ready-scope-command.ts";
import { createReadyProcessScopeRunner } from "../../src/lib/library-orchestration/ready-process-scope-runner.ts";
import { createFoundryApplication } from "../../src/dev-cli.ts";
import { typedFinalizationProcessFixture } from "../fixtures/finalization-process.ts";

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

function flowDoc(id: string, version: string) {
  return {
    flowDataSet: {
      flowInformation: { dataSetInformation: { "common:UUID": id } },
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

function getNotFoundEnvelope(
  type: string,
  id: string,
  version: string,
  environment = TEST_ENV,
  completeness: Record<string, unknown> = {
    returned: 0,
    total: 0,
    hasMore: false,
    nextCursor: null,
    truncated: false,
  },
) {
  return {
    exitCode: 1,
    stderr: "",
    report: {
      schemaVersion: 1,
      operation: `dataset ${type} get`,
      status: "failed",
      outcome: "not_found_or_not_visible",
      error: { category: "not_found_or_not_visible", code: "DATASET_NOT_FOUND" },
      context: {
        environment,
        effectiveInput: { type, action: "get", id, version, limit: 1 },
      },
      completeness,
      data: {},
    },
  };
}

function listRefsEnvelope(
  type: string,
  references: Record<string, unknown>[],
  contentDigest: string,
  completenessOverrides: Record<string, unknown> = {},
  operation = `dataset ${type} list-references`,
) {
  return {
    exitCode: 0,
    stderr: "",
    report: {
      schemaVersion: 1,
      operation,
      status: "completed",
      outcome: "references_listed",
      error: null,
      data: {
        references,
        contentDigest,
      },
      completeness: {
        scope: "outgoing_references",
        total: references.length,
        returned: references.length,
        hasMore: false,
        nextCursor: null,
        truncated: false,
        ...completenessOverrides,
      },
    },
  };
}

test("offline CLI 0.4.6 probe confirms every Foundry typed CLI command exists and accepts --help", () => {
  assert.equal(installedCli.packageVersion, TYPED_V4_CLI_PACKAGE_VERSION);
  const coreJsonCommands: ReadonlyArray<readonly string[]> = [
    ["auth", "status"],
    ["auth", "identity-receipt"],
    ["dataset", "contact", "validate"],
    ["dataset", "contact", "list"],
    ["dataset", "contact", "get"],
    ["dataset", "contact", "versions"],
    ["dataset", "contact", "list-references"],
    ["dataset", "contact", "create"],
    ["dataset", "contact", "save"],
    ["dataset", "source", "validate"],
    ["dataset", "source", "get"],
    ["dataset", "source", "versions"],
    ["dataset", "source", "list-references"],
    ["dataset", "source", "create"],
    ["dataset", "source", "save"],
    ["dataset", "flowproperty", "validate"],
    ["dataset", "flowproperty", "get"],
    ["dataset", "unitgroup", "validate"],
    ["dataset", "unitgroup", "get"],
    ["dataset", "flow", "validate"],
    ["dataset", "flow", "list"],
    ["dataset", "flow", "get"],
    ["dataset", "flow", "versions"],
    ["dataset", "flow", "list-references"],
    ["dataset", "flow", "create"],
    ["dataset", "flow", "save"],
    ["dataset", "process", "validate"],
    ["dataset", "process", "list"],
    ["dataset", "process", "get"],
    ["dataset", "process", "versions"],
    ["dataset", "process", "list-references"],
    ["dataset", "process", "create"],
    ["dataset", "process", "save"],
    ["dataset", "model", "validate"],
    ["dataset", "model", "get"],
    ["dataset", "model", "versions"],
    ["dataset", "model", "list-references"],
    ["dataset", "model", "create"],
    ["dataset", "model", "save"],
  ];

  for (const command of coreJsonCommands) {
    const result = spawnSync(
      process.execPath,
      [installedCli.binPath, ...command, "--help", "--json"],
      { encoding: "utf8", shell: false },
    );
    assert.equal(
      result.status,
      0,
      `Expected CLI 0.4.6 help for '${command.join(" ")}' to succeed: ${result.stdout}${result.stderr}`,
    );
    const parsed = JSON.parse(result.stdout) as { command?: string; error?: unknown };
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.command, command.join(" "));
    if (command[0] === "dataset" && command[2] === "save") {
      assert.match(result.stdout, /expectedContent/u);
    }
  }
  // Offline auth status --json probe with isolated HOME verifies structured status envelope without live credentials.
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-cli-v4-auth-status-"));
  try {
    const authStatus = spawnSync(
      process.execPath,
      [installedCli.binPath, "auth", "status", "--json"],
      {
        encoding: "utf8",
        shell: false,
        env: { PATH: process.env.PATH ?? "", HOME: isolatedHome },
      },
    );
    const parsedAuth = JSON.parse(authStatus.stdout) as {
      schemaVersion?: number;
      operation?: string;
    };
    assert.equal(parsedAuth.schemaVersion, 1);
    assert.equal(parsedAuth.operation, "auth status");
  } finally {
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  }

  for (const retained of [
    ["dataset", "classification", "audit"],
    ["dataset", "classification", "apply"],
    ["dataset", "maintenance", "plan"],
  ]) {
    const result = spawnSync(process.execPath, [installedCli.binPath, ...retained, "--help"], {
      encoding: "utf8",
      shell: false,
    });
    assert.equal(
      result.status,
      0,
      `Expected CLI 0.4.6 retained tool '${retained.join(" ")}' help to succeed: ${result.stderr}`,
    );
  }
});

test("Dev-CLI dry-run adapter validates Contact, Process with Flow/FP/UG reference files, duplicate/mismatched identities, and blocks manifest", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-v4-dryrun-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = resolveTiangongLcaCliRuntimeCommand({});
  const wrappers = createCliWrapperCommands({
    executionCwd: root,
    repoRoot: root,
    appendOption: (args, flag, value) => {
      if (value !== undefined && value !== null) args.push(flag, String(value));
    },
    appendRepeatedOptions: () => {},
    resolveTiangongLcaCliCommand: () => cli,
    resolveTiangongLcaCliBin: () => cli.display,
  });

  const contactId = "11111111-2222-4333-8444-555555555555";
  const contactRowsFile = path.join(root, "support.jsonl");
  const contactOutDir = path.join(root, "dry-run-contact");
  const contact = contactPayload(contactId, new Date("2026-08-25T12:36:00.000Z"));
  fs.writeFileSync(contactRowsFile, `${JSON.stringify(contact)}\n`);

  const contactStage = wrappers.runDatasetFinalizeCliStage("support_save_draft_dry_run", [
    "dataset",
    "save-draft",
    "--type",
    "auto",
    "--input",
    contactRowsFile,
    "--out-dir",
    contactOutDir,
    "--dry-run",
    "--json",
  ]);
  assert.ok(contactStage);
  assert.equal(contactStage.exit_code, 0);
  assert.equal(contactStage.status, "completed");
  const contactSummaryPath = path.join(
    contactOutDir,
    "outputs",
    "dataset-save-draft",
    "summary.json",
  );
  const contactSummary = JSON.parse(fs.readFileSync(contactSummaryPath, "utf8")) as {
    schema: string;
    mode: string;
    commit: boolean;
    input_sha256: string;
    counts: { selected: number; prepared: number; executed: number; failed: number };
    files: { progress_jsonl: string; failures_jsonl: string };
  };
  assert.equal(contactSummary.schema, TYPED_CLI_V4_DRY_RUN_SCHEMA);
  assert.equal(contactSummary.mode, "dry_run");
  assert.equal(contactSummary.commit, false);
  assert.match(contactSummary.input_sha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(contactSummary.counts, { selected: 1, prepared: 1, executed: 0, failed: 0 });

  // Stale dry-run input_sha256 and duplicated progress.jsonl must block evidence scope
  const staleBlockers = buildEvidenceScopeBlockers({
    repoRoot: root,
    rowsFile: contactRowsFile,
    rows: [contact],
    datasetType: "contact",
    requireCurationGate: false,
    schemaReportArtifact: {
      path: path.join(root, "s.json"),
      value: { input_path: contactRowsFile },
    },
    dryRunReportArtifact: {
      path: contactSummaryPath,
      value: { ...contactSummary, input_sha256: "0".repeat(64) },
    },
  });
  assert.equal(
    staleBlockers.some((entry) => entry.code === "dry_run_report_failed"),
    true,
  );
  const dupProgressPath = path.join(root, "dup-progress.jsonl");
  const origProgressLine = fs.readFileSync(contactSummary.files.progress_jsonl, "utf8").trim();
  fs.writeFileSync(dupProgressPath, `${origProgressLine}\n${origProgressLine}\n`);
  const dupProgressBlockers = buildEvidenceScopeBlockers({
    repoRoot: root,
    rowsFile: contactRowsFile,
    rows: [contact, contact],
    datasetType: "contact",
    requireCurationGate: false,
    schemaReportArtifact: {
      path: path.join(root, "s.json"),
      value: { input_path: contactRowsFile },
    },
    dryRunReportArtifact: {
      path: contactSummaryPath,
      value: {
        ...contactSummary,
        counts: { selected: 2, prepared: 2, executed: 0, failed: 0 },
        files: { ...contactSummary.files, progress_jsonl: dupProgressPath },
      },
    },
  });
  assert.equal(
    dupProgressBlockers.some((entry) => entry.code === "dry_run_report_failed"),
    true,
  );

  // Non-canonical version ("01.01") and read-only CLI 0.4.6 types (unitgroup/flowproperty even with --allow-account-local-support) fail closed
  const shortVersionContact = structuredClone(contact) as Record<string, unknown>;
  (
    (
      (shortVersionContact.contactDataSet as Record<string, unknown>)
        .administrativeInformation as Record<string, unknown>
    ).publicationAndOwnership as Record<string, unknown>
  )["common:dataSetVersion"] = "01.01";
  const shortVersionFile = path.join(root, "short-version.jsonl");
  fs.writeFileSync(shortVersionFile, `${JSON.stringify(shortVersionContact)}\n`);
  const shortVersionStage = wrappers.runDatasetFinalizeCliStage("support_save_draft_dry_run", [
    "dataset",
    "save-draft",
    "--type",
    "auto",
    "--input",
    shortVersionFile,
    "--out-dir",
    path.join(root, "dry-run-short-version"),
    "--dry-run",
    "--json",
  ]);
  assert.equal(shortVersionStage?.exit_code, 1);
  const shortFail = JSON.parse(
    fs
      .readFileSync(
        path.join(root, "dry-run-short-version", "outputs", "dataset-save-draft", "failures.jsonl"),
        "utf8",
      )
      .trim(),
  ) as { code: string };
  assert.equal(shortFail.code, "invalid_dataset_version");

  const roSupportFixture = typedFinalizationProcessFixture();
  const roSupportFile = path.join(root, "readonly-support.jsonl");
  fs.writeFileSync(
    roSupportFile,
    `${JSON.stringify(roSupportFixture.group)}\n${JSON.stringify(roSupportFixture.property)}\n`,
  );
  const roSupportStage = wrappers.runDatasetFinalizeCliStage("support_save_draft_dry_run", [
    "dataset",
    "save-draft",
    "--type",
    "auto",
    "--input",
    roSupportFile,
    "--out-dir",
    path.join(root, "dry-run-ro-support"),
    "--allow-account-local-support",
    "--dry-run",
    "--json",
  ]);
  assert.equal(roSupportStage?.exit_code, 1);
  const roSupportFails = fs
    .readFileSync(
      path.join(root, "dry-run-ro-support", "outputs", "dataset-save-draft", "failures.jsonl"),
      "utf8",
    )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { code: string });
  assert.deepEqual(
    roSupportFails.map((entry) => entry.code),
    ["cli_v4_write_capability_unsupported", "cli_v4_write_capability_unsupported"],
  );

  // Process dry-run forwarding Flow + FlowProperty + UnitGroup reference documents
  const fixture = typedFinalizationProcessFixture();
  const annualProcess = structuredClone(fixture.process) as Record<string, unknown>;
  (
    (annualProcess.processDataSet as Record<string, unknown>).processInformation as Record<
      string,
      unknown
    >
  ).time = {
    ...((
      (annualProcess.processDataSet as Record<string, unknown>).processInformation as Record<
        string,
        unknown
      >
    ).time as Record<string, unknown>),
  };
  const processRowsFile = path.join(root, "process.jsonl");
  const refRowsFile = path.join(root, "references.json");
  const processOutDir = path.join(root, "dry-run-process");
  fs.writeFileSync(processRowsFile, `${JSON.stringify({ json: annualProcess })}\n`);
  fs.writeFileSync(refRowsFile, JSON.stringify([fixture.flow, fixture.property, fixture.group]));
  const processStage = wrappers.runDatasetFinalizeCliStage("process_save_draft_dry_run", [
    "process",
    "save-draft",
    "--input-file",
    processRowsFile,
    "--reference-rows-file",
    refRowsFile,
    "--out-dir",
    processOutDir,
    "--dry-run",
    "--json",
  ]);
  assert.ok(processStage);
  assert.equal(processStage.exit_code, 0);
  assert.equal(processStage.status, "completed");

  // Duplicate identity where 1 succeeds and 1 mismatches -> failed dry-run, manifest MUST block
  const dupRowsFile = path.join(root, "dup-contact.jsonl");
  const dupOutDir = path.join(root, "dry-run-dup");
  fs.writeFileSync(
    dupRowsFile,
    [
      JSON.stringify(contact),
      JSON.stringify({
        id: contactId,
        version: "00.00.001",
        json: contactPayload(
          "99999999-9999-4999-8999-999999999999",
          new Date("2026-08-25T12:36:00.000Z"),
        ),
      }),
    ].join("\n") + "\n",
  );
  const dupStage = wrappers.runDatasetFinalizeCliStage("support_save_draft_dry_run", [
    "dataset",
    "save-draft",
    "--type",
    "auto",
    "--input",
    dupRowsFile,
    "--out-dir",
    dupOutDir,
    "--dry-run",
    "--json",
  ]);
  assert.ok(dupStage);
  assert.equal(dupStage.exit_code, 1);
  assert.equal(dupStage.status, "failed");
  const dupSummaryPath = path.join(dupOutDir, "outputs", "dataset-save-draft", "summary.json");
  const dupSummary = JSON.parse(fs.readFileSync(dupSummaryPath, "utf8")) as Record<string, unknown>;
  const scopeBlockers = buildEvidenceScopeBlockers({
    repoRoot: root,
    rowsFile: dupRowsFile,
    requireCurationGate: false,
    schemaReportArtifact: { path: path.join(root, "s.json"), value: { input_path: dupRowsFile } },
    dryRunReportArtifact: { path: dupSummaryPath, value: dupSummary },
  });
  assert.equal(
    scopeBlockers.some((entry) => entry.code === "dry_run_report_failed"),
    true,
  );

  // Even if legacy artifacts somehow contain both success and failure for one key, closure blocks
  const candidate = buildWriteCandidateItem({
    repoRoot: root,
    datasetType: "contact",
    row: contact,
    identity: {
      type: "contact",
      table: "contacts",
      id: contactId,
      version: "00.00.001",
      payload: contact,
    },
    rowIndex: 0,
    schemaRow: { status: "valid" },
    curationEntity: null,
    curationGateProvided: false,
    dryRun: {
      datasetSaveDraft: {
        prepared: new Map([[`${contactId}@@00.00.001`, { operation: "save_draft_prepared" }]]),
        failures: new Map([[`${contactId}@@00.00.001`, { reasons: [{ code: "failed" }] }]]),
      },
    },
    remoteVerifyBlockers: new Set<string>(),
    targetUserId: USER_ID,
    cleanupStatus: null,
    patchApplyContext: null,
    sourceReferenceRewritesByKey: new Map(),
    identityReferenceRewritesByKey: new Map(),
    identityDecisionApplyContext: null,
  });
  assert.equal(
    candidate.blockers.some((entry) => entry.code === "dry_run_conflicting_evidence"),
    true,
  );

  // Strict arg parsing rejects unknown flags
  assert.throws(
    () =>
      wrappers.runDatasetFinalizeCliStage("support_save_draft_dry_run", [
        "dataset",
        "save-draft",
        "--type",
        "auto",
        "--input",
        contactRowsFile,
        "--out-dir",
        path.join(root, "bad-flag"),
        "--bogus-flag",
        "--dry-run",
        "--json",
      ]),
    /Unsupported option --bogus-flag/u,
  );
});

test("Dev-CLI verify-remote adapter enforces envelopes, account binding, versions, pagination, strict options, and real CLI model references", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-v4-verify-remote-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const contactId = "11111111-2222-4333-8444-555555555555";
  const sourceId = "a97a0155-0234-4b87-b4ce-a45da52f2a40";
  const payload = contactPayload(contactId, new Date("2026-08-25T12:36:00.000Z"));
  const contactDigest = cliContentDigest(payload);
  const rowsFile = path.join(root, "contact.jsonl");
  fs.writeFileSync(rowsFile, `${JSON.stringify(payload)}\n`);
  const fakeCli = {
    command: process.execPath,
    args: [installedCli.binPath],
    package_version: TYPED_V4_CLI_PACKAGE_VERSION,
  };

  // 1. Prewrite candidate: exact absent, latest absent, public source exact==latest, self-ref skipped
  const invoked: string[][] = [];
  const prewrite = runTypedV4VerifyRemoteStage({
    stage: "remote_verify_precommit",
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      rowsFile,
      "--out-dir",
      path.join(root, "prewrite"),
      "--root-policy",
      "candidate",
      "--target-user-id",
      USER_ID,
      "--json",
    ],
    cli: fakeCli,
    expectedEnvironment: TEST_ENV,
    localPath: (value) => path.resolve(root, String(value)),
    runJsonCli: (args) => {
      invoked.push(args);
      if (args[1] === "contact" && args[2] === "get") {
        return getNotFoundEnvelope("contact", contactId, args[args.indexOf("--version") + 1]);
      }
      if (args[1] === "contact" && args[2] === "list-references") {
        return listRefsEnvelope(
          "contact",
          [
            {
              type: "source",
              unresolvedType: false,
              id: sourceId,
              version: "03.00.003",
              path: "/contactDataSet/format",
              missing: [],
            },
            {
              type: "contact",
              unresolvedType: false,
              id: contactId,
              version: "00.00.001",
              path: "/contactDataSet/owner",
              missing: [],
            },
          ],
          contactDigest,
        );
      }
      if (args[1] === "source" && args[2] === "get") {
        const version = args[args.indexOf("--version") + 1];
        return getFoundEnvelope(
          "source",
          sourceId,
          version,
          "03.00.003",
          100,
          null,
          sourceDoc(sourceId, "03.00.003"),
        );
      }
      throw new Error(`Unexpected CLI args: ${args.join(" ")}`);
    },
  });
  assert.ok(prewrite);
  assert.equal(prewrite.exit_code, 0);
  assert.equal(prewrite.status, "passed_remote_verification");
  const prewriteReport = prewrite.report as Record<string, unknown>;
  assert.equal(prewriteReport.schema, TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA);
  assert.equal(prewriteReport.target_user_id, USER_ID);
  assert.equal(prewriteReport.environment, TEST_ENV);
  assert.ok(invoked.some((args) => args.includes("latest")));

  // 2. Account mismatch between remote verify (Account B) and manifest (Account A) blocks readiness
  const prewriteReportPath = path.join(
    root,
    "prewrite",
    "outputs",
    "remote-verification-report.json",
  );
  const crossAccountBlockers = buildEvidenceScopeBlockers({
    repoRoot: root,
    rowsFile,
    requireCurationGate: false,
    expectedTargetUserId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    schemaReportArtifact: { path: path.join(root, "s.json"), value: { input_path: rowsFile } },
    dryRunReportArtifact: { path: path.join(root, "d.json"), value: { input_path: rowsFile } },
    remoteVerifyArtifact: { path: prewriteReportPath, value: prewriteReport },
  });
  assert.equal(
    crossAccountBlockers.some((entry) => entry.code === "remote_verify_target_user_mismatch"),
    true,
  );
  const crossProjectBlockers = buildEvidenceScopeBlockers({
    repoRoot: root,
    rowsFile,
    requireCurationGate: false,
    expectedTargetUserId: USER_ID,
    expectedEnvironment: "https://other-project.supabase.co",
    schemaReportArtifact: { path: path.join(root, "s.json"), value: { input_path: rowsFile } },
    dryRunReportArtifact: { path: path.join(root, "d.json"), value: { input_path: rowsFile } },
    remoteVerifyArtifact: { path: prewriteReportPath, value: prewriteReport },
  });
  assert.equal(
    crossProjectBlockers.some((entry) => entry.code === "remote_verify_environment_mismatch"),
    true,
  );
  const missingEnvBlockers = buildEvidenceScopeBlockers({
    repoRoot: root,
    rowsFile,
    requireCurationGate: false,
    expectedTargetUserId: USER_ID,
    schemaReportArtifact: { path: path.join(root, "s.json"), value: { input_path: rowsFile } },
    dryRunReportArtifact: { path: path.join(root, "d.json"), value: { input_path: rowsFile } },
    remoteVerifyArtifact: {
      path: prewriteReportPath,
      value: { ...prewriteReport, environment: "not-a-valid-url" },
    },
  });
  assert.equal(
    missingEnvBlockers.some((entry) => entry.code === "remote_verify_environment_missing"),
    true,
  );
  assert.throws(
    () =>
      runTypedV4VerifyRemoteStage({
        stage: "remote_verify_bad_env",
        argv: [
          "dataset",
          "verify-remote",
          "--input",
          rowsFile,
          "--out-dir",
          path.join(root, "bad-env"),
          "--json",
        ],
        cli: fakeCli,
        expectedEnvironment: "not-a-valid-url",
        localPath: (value) => path.resolve(root, String(value)),
        runJsonCli: () => {
          throw new Error("must not invoke CLI with malformed expectedEnvironment");
        },
      }),
    /Invalid expectedEnvironment/u,
  );
  assert.throws(
    () =>
      buildRemoteVerifyCliArgs({
        deps: {
          appendOption: (args, flag, value) => {
            if (value) args.push(flag, String(value));
          },
          booleanOption: () => false,
        },
        cleanedRowsFile: rowsFile,
        remoteOutDir: path.join(root, "conflict"),
        options: {
          remoteTargetUserId: USER_ID,
          targetUserId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
        referenceIntentFile: null,
      }),
    /Conflicting --remote-target-user-id/u,
  );

  // 3. Incomplete not-found GET and wrong-operation / truncated / missing-digest list-references fail
  const incompleteNotFound = runTypedV4VerifyRemoteStage({
    stage: "remote_verify_incomplete_get",
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      rowsFile,
      "--out-dir",
      path.join(root, "incomplete-get"),
      "--root-policy",
      "candidate",
      "--json",
    ],
    cli: fakeCli,
    expectedEnvironment: TEST_ENV,
    localPath: (value) => path.resolve(root, String(value)),
    runJsonCli: (args) => {
      if (args[1] === "contact" && args[2] === "get") {
        return getNotFoundEnvelope(
          "contact",
          contactId,
          args[args.indexOf("--version") + 1],
          TEST_ENV,
          {
            returned: 0,
            total: null,
            hasMore: null,
            nextCursor: null,
            truncated: true,
          },
        );
      }
      return listRefsEnvelope("contact", [], contactDigest);
    },
  });
  assert.equal(incompleteNotFound?.exit_code, 1);

  const badRefPage = runTypedV4VerifyRemoteStage({
    stage: "remote_verify_bad_refs",
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      rowsFile,
      "--out-dir",
      path.join(root, "bad-refs"),
      "--root-policy",
      "candidate",
      "--json",
    ],
    cli: fakeCli,
    expectedEnvironment: TEST_ENV,
    localPath: (value) => path.resolve(root, String(value)),
    runJsonCli: (args) => {
      if (args[1] === "contact" && args[2] === "get") {
        return getNotFoundEnvelope("contact", contactId, args[args.indexOf("--version") + 1]);
      }
      return listRefsEnvelope(
        "contact",
        [],
        contactDigest,
        { total: 3, returned: 0, truncated: true },
        "dataset flow list-references",
      );
    },
  });
  assert.ok(badRefPage);
  assert.equal(badRefPage.exit_code, 1);
  assert.equal(
    ((badRefPage.report as { blockers: Array<{ code: string; role: string }> }).blockers[0] ?? {})
      .code,
    "reference_extraction_failed",
  );

  // 4. Non-exact @version: "latest" rejected; outdated dependency classified as version_outdated
  const latestRef = runTypedV4VerifyRemoteStage({
    stage: "remote_verify_latest_ref",
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      rowsFile,
      "--out-dir",
      path.join(root, "latest-ref"),
      "--root-policy",
      "candidate",
      "--json",
    ],
    cli: fakeCli,
    expectedEnvironment: TEST_ENV,
    localPath: (value) => path.resolve(root, String(value)),
    runJsonCli: (args) => {
      if (args[1] === "contact" && args[2] === "get") {
        return getNotFoundEnvelope("contact", contactId, args[args.indexOf("--version") + 1]);
      }
      return listRefsEnvelope(
        "contact",
        [
          {
            type: "source",
            unresolvedType: false,
            id: sourceId,
            version: "latest",
            path: "/contactDataSet/format",
            missing: [],
          },
        ],
        contactDigest,
      );
    },
  });
  assert.ok(latestRef);
  assert.equal(latestRef.exit_code, 1);
  assert.equal(
    ((latestRef.report as { blockers: Array<{ code: string }> }).blockers[0] ?? {}).code,
    "invalid_reference",
  );

  const outdatedRef = runTypedV4VerifyRemoteStage({
    stage: "remote_verify_outdated_ref",
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      rowsFile,
      "--out-dir",
      path.join(root, "outdated-ref"),
      "--root-policy",
      "candidate",
      "--json",
    ],
    cli: fakeCli,
    expectedEnvironment: TEST_ENV,
    localPath: (value) => path.resolve(root, String(value)),
    runJsonCli: (args) => {
      if (args[1] === "contact" && args[2] === "get") {
        return getNotFoundEnvelope("contact", contactId, args[args.indexOf("--version") + 1]);
      }
      if (args[1] === "contact" && args[2] === "list-references") {
        return listRefsEnvelope(
          "contact",
          [
            {
              type: "source",
              unresolvedType: false,
              id: sourceId,
              version: "03.00.003",
              path: "/contactDataSet/format",
              missing: [],
            },
          ],
          contactDigest,
        );
      }
      if (args[1] === "source" && args[2] === "get") {
        const version = args[args.indexOf("--version") + 1];
        const subjVer = version === "latest" ? "03.00.004" : "03.00.003";
        return getFoundEnvelope(
          "source",
          sourceId,
          version,
          subjVer,
          100,
          null,
          sourceDoc(sourceId, subjVer),
        );
      }
      throw new Error(`Unexpected args: ${args.join(" ")}`);
    },
  });
  assert.ok(outdatedRef);
  assert.equal(outdatedRef.exit_code, 1);
  assert.equal(
    ((outdatedRef.report as { blockers: Array<{ code: string }> }).blockers[0] ?? {}).code,
    "version_outdated",
  );

  // 5. Foreign draft ref blocked + finalize & manifest blockers wired
  const foreignDraftRef = runTypedV4VerifyRemoteStage({
    stage: "remote_verify_precommit",
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      rowsFile,
      "--out-dir",
      path.join(root, "foreign-draft-ref"),
      "--root-policy",
      "candidate",
      "--target-user-id",
      USER_ID,
      "--json",
    ],
    cli: fakeCli,
    expectedEnvironment: TEST_ENV,
    localPath: (value) => path.resolve(root, String(value)),
    runJsonCli: (args) => {
      if (args[1] === "contact" && args[2] === "get") {
        return getNotFoundEnvelope("contact", contactId, args[args.indexOf("--version") + 1]);
      }
      if (args[1] === "contact" && args[2] === "list-references") {
        return listRefsEnvelope(
          "contact",
          [
            {
              type: "source",
              unresolvedType: false,
              id: sourceId,
              version: "03.00.003",
              path: "/contactDataSet/format",
              missing: [],
            },
          ],
          contactDigest,
        );
      }
      return getFoundEnvelope(
        "source",
        sourceId,
        "03.00.003",
        "03.00.003",
        0,
        "other-user",
        sourceDoc(sourceId, "03.00.003"),
      );
    },
  });
  assert.ok(foreignDraftRef);
  assert.equal(foreignDraftRef.exit_code, 1);
  const prewriteBlockers: Record<string, unknown>[] = [];
  runRemoteVerifyFinalizeStageBody({
    deps: {
      runTiangongJsonStage: () => foreignDraftRef,
      skippedPrewriteStage: () => ({}),
      reportFileFromCliStage: () =>
        path.join(root, "foreign-draft-ref", "outputs", "remote-verification-report.json"),
      repoRelativeMaybe: (value) => (value ? String(value) : null),
      resolveRepoPath: (value) =>
        typeof value === "string" && value ? path.resolve(root, value) : null,
    },
    remoteOutDir: path.join(root, "foreign-draft-ref"),
    remoteArgs: [],
    prewriteGateReady: true,
    prewriteGateBlockers: prewriteBlockers,
  });
  assert.equal(prewriteBlockers[0]?.code, "typed_cli_precommit_verification_blocked");

  // 6. --reference-intent-file=foo (equals form!) fails closed; unknown root policy throws
  const intentEquals = runTypedV4VerifyRemoteStage({
    stage: "remote_verify_intent",
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      rowsFile,
      "--out-dir",
      path.join(root, "intent-equals"),
      `--reference-intent-file=${path.join(root, "intent.json")}`,
      "--json",
    ],
    cli: fakeCli,
    localPath: (value) => path.resolve(root, String(value)),
    runJsonCli: () => {
      throw new Error("must not invoke CLI for --reference-intent-file=");
    },
  });
  assert.ok(intentEquals);
  assert.equal(intentEquals.exit_code, 1);
  assert.equal(
    ((intentEquals.report as { blockers: Array<{ code: string }> }).blockers[0] ?? {}).code,
    "reference_intent_unsupported_in_dev_cli_v4",
  );
  assert.throws(
    () =>
      runTypedV4VerifyRemoteStage({
        stage: "remote_verify_bad_policy",
        argv: [
          "dataset",
          "verify-remote",
          "--input",
          rowsFile,
          "--out-dir",
          path.join(root, "bad-policy"),
          "--root-policy=bogus",
          "--json",
        ],
        cli: fakeCli,
        localPath: (value) => path.resolve(root, String(value)),
        runJsonCli: () => {
          throw new Error("unreachable");
        },
      }),
    /Unsupported --root-policy/u,
  );

  // 7. Postwrite compare-root-payload readback passes
  const postwrite = runTypedV4VerifyRemoteStage({
    stage: "postwrite_verify",
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      rowsFile,
      "--out-dir",
      path.join(root, "postwrite"),
      "--root-policy",
      "candidate",
      "--compare-root-payload",
      "--target-user-id",
      USER_ID,
      "--state-code",
      "0",
      "--json",
    ],
    cli: fakeCli,
    expectedEnvironment: TEST_ENV,
    localPath: (value) => path.resolve(root, String(value)),
    runJsonCli: (args) => {
      if (args[1] === "contact" && args[2] === "get") {
        const version = args[args.indexOf("--version") + 1];
        return getFoundEnvelope("contact", contactId, version, "00.00.001", 0, USER_ID, payload);
      }
      return listRefsEnvelope("contact", [], contactDigest);
    },
  });
  assert.equal(postwrite?.exit_code, 0);
  const checks = fs
    .readFileSync(path.join(root, "postwrite", "outputs", "remote-verification.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const readback = checks.find((check) => String(check.path).endsWith("#readback"));
  assert.ok(readback);
  assert.equal(readback.status, "ok");
  assert.equal(readback.local_payload_sha256, sha256Json(payload));
  assert.equal(readback.remote_payload_sha256, sha256Json(payload));

  // 8. Real offline CLI 0.4.6 list-references on model @flowUUID (versioned passes; unversioned rejected)
  const modelId = "33333333-4444-4555-8666-777777777777";
  const flowId = "44444444-5555-4666-8777-888888888888";
  const makeModel = (withVersion: boolean) => ({
    lifeCycleModelDataSet: {
      lifeCycleModelInformation: {
        dataSetInformation: { "common:UUID": modelId },
        technology: {
          processes: {
            processInstance: [
              {
                connections: {
                  outputExchange: [
                    { "@flowUUID": flowId, ...(withVersion ? { "@version": "00.00.001" } : {}) },
                  ],
                },
              },
            ],
          },
        },
      },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  });

  for (const withVersion of [true, false]) {
    const modelFile = path.join(root, `model-${withVersion ? "ver" : "nover"}.jsonl`);
    fs.writeFileSync(modelFile, `${JSON.stringify(makeModel(withVersion))}\n`);
    const modelRes = runTypedV4VerifyRemoteStage({
      stage: "remote_verify_model",
      argv: [
        "dataset",
        "verify-remote",
        "--input",
        modelFile,
        "--out-dir",
        path.join(root, `model-out-${withVersion ? "ver" : "nover"}`),
        "--root-policy",
        "candidate",
        "--json",
      ],
      cli: fakeCli,
      expectedEnvironment: TEST_ENV,
      localPath: (value) => path.resolve(root, String(value)),
      runJsonCli: (args) => {
        if (args[2] === "list-references") {
          const real = spawnSync(process.execPath, [installedCli.binPath, ...args], {
            encoding: "utf8",
            shell: false,
          });
          return {
            exitCode: real.status ?? 1,
            stderr: real.stderr ?? "",
            report: JSON.parse(real.stdout) as Record<string, unknown>,
          };
        }
        if (args[1] === "model" && args[2] === "get") {
          return getNotFoundEnvelope("model", modelId, args[args.indexOf("--version") + 1]);
        }
        if (args[1] === "flow" && args[2] === "get") {
          const version = args[args.indexOf("--version") + 1];
          return getFoundEnvelope(
            "flow",
            flowId,
            version,
            "00.00.001",
            100,
            null,
            flowDoc(flowId, "00.00.001"),
          );
        }
        throw new Error(`Unexpected model CLI args: ${args.join(" ")}`);
      },
    });
    assert.ok(modelRes);
    if (withVersion) {
      assert.equal(modelRes.exit_code, 0);
    } else {
      assert.equal(modelRes.exit_code, 1);
      assert.equal(
        ((modelRes.report as { blockers: Array<{ code: string }> }).blockers[0] ?? {}).code,
        "invalid_reference",
      );
    }
  }

  // 9. Contradictory exact-vs-latest, wrong content root wrapper, and missing embedded version fail closed
  const exactExistsLatestMissing = runTypedV4VerifyRemoteStage({
    stage: "remote_verify_contradictory_latest",
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      rowsFile,
      "--out-dir",
      path.join(root, "contradictory-latest"),
      "--root-policy",
      "candidate",
      "--json",
    ],
    cli: fakeCli,
    expectedEnvironment: TEST_ENV,
    localPath: (value) => path.resolve(root, String(value)),
    runJsonCli: (args) => {
      if (args[1] === "contact" && args[2] === "get") {
        const version = args[args.indexOf("--version") + 1];
        if (version === "latest") return getNotFoundEnvelope("contact", contactId, "latest");
        return getFoundEnvelope("contact", contactId, version, "00.00.001", 0, USER_ID, payload);
      }
      return listRefsEnvelope("contact", [], contactDigest);
    },
  });
  assert.equal(exactExistsLatestMissing?.exit_code, 1);

  const contradictorySameVersionOwner = runTypedV4VerifyRemoteStage({
    stage: "remote_verify_contradictory_owner",
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      rowsFile,
      "--out-dir",
      path.join(root, "contradictory-owner"),
      "--root-policy",
      "candidate",
      "--json",
    ],
    cli: fakeCli,
    expectedEnvironment: TEST_ENV,
    localPath: (value) => path.resolve(root, String(value)),
    runJsonCli: (args) => {
      if (args[1] === "contact" && args[2] === "get") {
        return getNotFoundEnvelope("contact", contactId, args[args.indexOf("--version") + 1]);
      }
      if (args[1] === "contact" && args[2] === "list-references") {
        return listRefsEnvelope(
          "contact",
          [
            {
              type: "source",
              unresolvedType: false,
              id: sourceId,
              version: "03.00.003",
              path: "/contactDataSet/format",
              missing: [],
            },
          ],
          contactDigest,
        );
      }
      const version = args[args.indexOf("--version") + 1];
      return getFoundEnvelope(
        "source",
        sourceId,
        version,
        "03.00.003",
        version === "latest" ? 0 : 100,
        version === "latest" ? "other-user" : null,
        sourceDoc(sourceId, "03.00.003"),
      );
    },
  });
  assert.equal(contradictorySameVersionOwner?.exit_code, 1);

  const wrongWrapperGet = runTypedV4VerifyRemoteStage({
    stage: "remote_verify_wrong_wrapper",
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      rowsFile,
      "--out-dir",
      path.join(root, "wrong-wrapper"),
      "--root-policy",
      "candidate",
      "--json",
    ],
    cli: fakeCli,
    expectedEnvironment: TEST_ENV,
    localPath: (value) => path.resolve(root, String(value)),
    runJsonCli: (args) => {
      if (args[1] === "contact" && args[2] === "get") {
        return getNotFoundEnvelope("contact", contactId, args[args.indexOf("--version") + 1]);
      }
      if (args[1] === "contact" && args[2] === "list-references") {
        return listRefsEnvelope(
          "contact",
          [
            {
              type: "source",
              unresolvedType: false,
              id: sourceId,
              version: "03.00.003",
              path: "/contactDataSet/format",
              missing: [],
            },
          ],
          contactDigest,
        );
      }
      const version = args[args.indexOf("--version") + 1];
      return getFoundEnvelope("source", sourceId, version, "03.00.003", 100, null, {
        unexpectedRoot: {},
      });
    },
  });
  assert.equal(wrongWrapperGet?.exit_code, 1);

  const missingEmbeddedVersionPayload = structuredClone(payload) as Record<string, unknown>;
  delete (
    (
      (missingEmbeddedVersionPayload.contactDataSet as Record<string, unknown>)
        .administrativeInformation as Record<string, unknown>
    ).publicationAndOwnership as Record<string, unknown>
  )["common:dataSetVersion"];
  const missingVersionFile = path.join(root, "missing-version.jsonl");
  fs.writeFileSync(missingVersionFile, `${JSON.stringify(missingEmbeddedVersionPayload)}\n`);
  const missingVersionRes = runTypedV4VerifyRemoteStage({
    stage: "remote_verify_missing_embedded_version",
    argv: [
      "dataset",
      "verify-remote",
      "--input",
      missingVersionFile,
      "--out-dir",
      path.join(root, "missing-embedded-version"),
      "--root-policy",
      "candidate",
      "--json",
    ],
    cli: fakeCli,
    expectedEnvironment: TEST_ENV,
    localPath: (value) => path.resolve(root, String(value)),
    runJsonCli: () => {
      throw new Error("must not query remote when embedded version is missing");
    },
  });
  assert.ok(missingVersionRes);
  assert.equal(missingVersionRes.exit_code, 1);
  assert.equal(
    ((missingVersionRes.report as { blockers: Array<{ code: string }> }).blockers[0] ?? {}).code,
    "row_identity_mismatch",
  );

  // 10. Reference GET with mismatched embedded UUID, latest < exact, or differing same-version payload fails closed
  for (const [label, sourceHandler] of [
    [
      "embedded-uuid-mismatch",
      (version: string) =>
        getFoundEnvelope(
          "source",
          sourceId,
          version,
          "03.00.003",
          100,
          null,
          sourceDoc("99999999-9999-4999-8999-999999999999", "03.00.003"),
        ),
    ],
    [
      "latest-older-than-exact",
      (version: string) => {
        const subjVer = version === "latest" ? "03.00.002" : "03.00.003";
        return getFoundEnvelope(
          "source",
          sourceId,
          version,
          subjVer,
          100,
          null,
          sourceDoc(sourceId, subjVer),
        );
      },
    ],
    [
      "same-version-payload-drift",
      (version: string) =>
        getFoundEnvelope(
          "source",
          sourceId,
          version,
          "03.00.003",
          100,
          null,
          sourceDoc(sourceId, "03.00.003", { marker: version }),
        ),
    ],
  ] as const) {
    const res = runTypedV4VerifyRemoteStage({
      stage: `remote_verify_${label}`,
      argv: [
        "dataset",
        "verify-remote",
        "--input",
        rowsFile,
        "--out-dir",
        path.join(root, label),
        "--root-policy",
        "candidate",
        "--json",
      ],
      cli: fakeCli,
      expectedEnvironment: TEST_ENV,
      localPath: (value) => path.resolve(root, String(value)),
      runJsonCli: (args) => {
        if (args[1] === "contact" && args[2] === "get") {
          return getNotFoundEnvelope("contact", contactId, args[args.indexOf("--version") + 1]);
        }
        if (args[1] === "contact" && args[2] === "list-references") {
          return listRefsEnvelope(
            "contact",
            [
              {
                type: "source",
                unresolvedType: false,
                id: sourceId,
                version: "03.00.003",
                path: "/contactDataSet/format",
                missing: [],
              },
            ],
            contactDigest,
          );
        }
        return sourceHandler(args[args.indexOf("--version") + 1]);
      },
    });
    assert.equal(res?.exit_code, 1, label);
  }
});

test("guardV4LegacyBatchStage and CommandSpec dispatchers catch all CLI 0.4.6 invocation forms pre-spawn", async (t) => {
  const pnpmBinDir = path.join(repoRoot, "node_modules", ".bin");
  const pnpmShim = path.join(pnpmBinDir, "tiangong-lca");
  const relativeBin = path.relative(repoRoot, installedCli.binPath);
  const pathEnv = {
    ...process.env,
    PATH: `${pnpmBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
  };

  assert.equal(
    detectRemovedV4BatchCommand([
      process.execPath,
      "--no-warnings",
      "--enable-source-maps",
      "--max-old-space-size=4096",
      "--dns-result-order=verbatim",
      installedCli.binPath,
      "dataset",
      "save-draft",
      "--commit",
    ]),
    "dataset save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommand(["tiangong-lca", "dataset", "save-draft", "--commit"], {
      repoRoot,
      env: pathEnv,
    }),
    "dataset save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommand(["pnpm", "exec", "tiangong-lca", "process", "save-draft"], {
      repoRoot,
    }),
    "process save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommand(["pnpm", "tiangong-lca", "dataset", "save-draft", "--commit"], {
      repoRoot,
    }),
    "dataset save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommand(
      ["pnpm", "--dir", "foundry", "exec", "tiangong-lca", "process", "save-draft"],
      { repoRoot },
    ),
    "process save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommand(
      [
        process.execPath,
        "/usr/local/lib/pnpm.cjs",
        "exec",
        "tiangong-lca",
        "flow",
        "publish-version",
      ],
      { repoRoot },
    ),
    "flow publish-version",
  );
  assert.equal(
    detectRemovedV4BatchCommand([process.execPath, relativeBin, "flow", "publish-version"], {
      repoRoot,
    }),
    "flow publish-version",
  );
  assert.equal(
    detectRemovedV4BatchCommand([pnpmShim, "--json", "--", "dataset", "verify-remote"], {
      repoRoot,
    }),
    "dataset verify-remote",
  );
  assert.equal(
    detectRemovedV4BatchCommand(
      [process.execPath, "/tmp/custom-stub-cli.mjs", "dataset", "save-draft"],
      {
        repoRoot,
      },
    ),
    "unqualified_cli_runtime:dataset save-draft",
  );

  // TIANGONG_LCA_CLI_BIN pointing to installed bin, .bin shim, or PATH-resolved tiangong-lca preserves package_version 0.4.6
  for (const overrideEnv of [
    { TIANGONG_LCA_CLI_BIN: installedCli.binPath },
    { TIANGONG_LCA_CLI_BIN: pnpmShim },
    { TIANGONG_LCA_CLI_BIN: "tiangong-lca", PATH: pathEnv.PATH },
  ]) {
    const resolved = resolveTiangongLcaCliRuntimeCommand(overrideEnv);
    assert.equal(resolved.package_version, TYPED_V4_CLI_PACKAGE_VERSION);
  }
  const resolvedCustomStub = resolveTiangongLcaCliRuntimeCommand({
    TIANGONG_LCA_CLI_BIN: "/tmp/nonexistent-custom-stub.cjs",
  });
  assert.equal(resolvedCustomStub.package_version, null);

  // Direct runTiangongJsonStage blocks removed CLI 0.4.6 batch verbs pre-spawn
  const runtimeUtils = createFoundryRuntimeUtils({ parseScalar: (value) => value, repoRoot });
  const directBlocked = runtimeUtils.runTiangongJsonStage("direct_legacy_commit", [
    "dataset",
    "save-draft",
    "--commit",
  ]);
  assert.equal(directBlocked.exit_code, 2);
  assert.equal(directBlocked.spawned, false);
  assert.equal(directBlocked.report?.error_code, "cli_v4_legacy_batch_command_removed");

  let spawned = 0;
  const guarded = guardV4LegacyBatchStage(
    async (input) => {
      spawned += 1;
      return { stage: input.stage, exit_code: 0, spawned: true };
    },
    repoRoot,
    pathEnv,
  );
  const blocked = await guarded({
    stage: "scope.commit",
    logDir: "/tmp/logs",
    command: ["pnpm", "exec", "tiangong-lca", "process", "save-draft", "--commit"],
  });
  assert.equal(spawned, 0);
  assert.equal(blocked.spawned, false);
  assert.equal(blocked.exit_code, 2);

  // ready-scope-command blocks removed CLI 0.4.6 verb before calling executeCommandSpec
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-v4-ready-scope-"));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const artifactFile = path.join(tmpRoot, "rows.jsonl");
  fs.writeFileSync(artifactFile, "{}\n");
  let readyExecCalls = 0;
  const executor = createReadyScopeCommandExecutor({
    resolveArtifactPath: (value) => path.resolve(tmpRoot, value),
    repoRelativePath: (value) => path.relative(tmpRoot, value),
    executeCommandSpec: async () => {
      readyExecCalls += 1;
      return { status: 0, stdout: "", stderr: "", signal: null };
    },
  });
  const spec = createFoundryCommandSpec({
    executable: process.execPath,
    argv: [installedCli.binPath, "dataset", "save-draft", "--commit"],
    binding: {
      artifacts: [
        {
          role: "final_rows",
          path: "rows.jsonl",
          bytes: 3,
          sha256: "a".repeat(64),
        },
      ],
    },
  });
  const readyResult = await executor.run(spec, {
    cwd: repoRoot,
    environment: pathEnv,
    logDir: tmpRoot,
    token: "s1",
    stage: "commit",
  });
  assert.equal(readyExecCalls, 0);
  assert.equal(readyResult.spawned, false);
  assert.equal(readyResult.exit_code, 2);

  // process-handoff blocks removed CLI 0.4.6 verb before spawning commit
  let processHandoffRuns = 0;
  const handoffPlanPath = path.join(tmpRoot, "handoff.json");
  fs.writeFileSync(
    handoffPlanPath,
    JSON.stringify({
      status: "ready_for_explicit_commit",
      final_rows_artifact: { path: "rows.jsonl", bytes: 3, sha256: "a".repeat(64) },
      commands: { commit: spec, post_write_verify: spec },
      files: { expected_commit_report_dir: "out/c", expected_post_write_verify_dir: "out/v" },
    }),
  );
  const processRes = executeHandoff(
    {
      handoffPlanPath,
      ledgerDir: tmpRoot,
      outDir: tmpRoot,
      logDir: tmpRoot,
      label: "process",
    },
    {
      processExecutable: process.execPath,
      foundryEntryPath: "src/dev-cli.ts",
      repoRoot,
      environment: pathEnv,
      resolveRepoPath: (v) => (typeof v === "string" ? path.resolve(tmpRoot, v) : null),
      repoRelative: (v) => String(v ?? ""),
      fileExists: (v) => Boolean(v && fs.existsSync(v)),
      readJson: (v) => JSON.parse(fs.readFileSync(v, "utf8")) as Record<string, unknown>,
      textValue: (v) => String(v ?? ""),
      joinPath: (...parts) => path.join(...parts),
      basename: (v) => path.basename(v),
      listFilesRecursively: () => [],
      assertReceiptBoundHandoffAccount: () => {},
      assertCommandSpecBindsArtifact: assertFoundryCommandSpecBindsArtifact,
      assertCommandSpecArtifactsCurrent: (v) => v,
      runCommandSpecStage: () => {
        processHandoffRuns += 1;
        throw new Error("must not spawn");
      },
      runArgvStage: () => {
        throw new Error("must not spawn");
      },
      projectCommandStage: () => ({}),
      commandString: (argv) => argv.join(" "),
      retryAttempts: () => 1,
      retryDelayMs: () => 0,
      retryReason: () => null,
      sleep: () => {},
      traceHashNormalizationAllowed: () => false,
      acceptTraceHashOnlyRemoteVerificationMismatch: () => ({ accepted: false }),
    },
  );
  assert.equal(processHandoffRuns, 0);
  assert.equal(processRes.status, "failed");
  assert.equal(processRes.commit_dispatched, false);
  assert.equal(processRes.blockers[0]?.code, "commit_handoff_artifact_binding_failed");

  // Direct dist/src/main.js, bare node scripts, nested pnpm exec node, and env wrappers are caught; non-executable pnpm args & legacy shims are not falsely flagged
  const installedMainJs = path.join(installedCli.packageRoot, "dist", "src", "main.js");
  assert.equal(
    detectRemovedV4BatchCommand([process.execPath, installedMainJs, "process", "save-draft"], {
      repoRoot,
    }),
    "unqualified_cli_runtime:process save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommand(
      ["pnpm", "exec", process.execPath, installedCli.binPath, "dataset", "verify-remote"],
      {
        repoRoot,
      },
    ),
    "dataset verify-remote",
  );
  assert.equal(
    detectRemovedV4BatchCommand(
      [
        "pnpm",
        "--dir",
        path.dirname(installedMainJs),
        "exec",
        "node",
        "main.js",
        "process",
        "save-draft",
      ],
      { repoRoot },
    ),
    "unqualified_cli_runtime:process save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommand(
      [
        "env",
        `PATH=${path.join(repoRoot, "node_modules", ".bin")}`,
        "tiangong-lca",
        "dataset",
        "save-draft",
      ],
      { repoRoot },
    ),
    "dataset save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommand(
      [
        "/usr/bin/env",
        "--",
        "LANG=C",
        process.execPath,
        installedCli.binPath,
        "dataset",
        "verify-remote",
      ],
      { repoRoot },
    ),
    "dataset verify-remote",
  );
  assert.equal(
    detectRemovedV4BatchCommand(
      ["pnpm", "exec", "env", "tiangong-lca", "dataset", "verify-remote"],
      {
        repoRoot,
        cwd: repoRoot,
        env: { PATH: "" },
      },
    ),
    "dataset verify-remote",
  );
  assert.equal(
    detectRemovedV4BatchCommand(
      ["/custom/legacy-cli", "--label", "pnpm", "dataset", "save-draft"],
      {
        repoRoot,
      },
    ),
    null,
  );
  assert.equal(
    detectRemovedV4BatchCommand([process.execPath, "main.js", "process", "save-draft"], {
      repoRoot,
      cwd: path.dirname(installedMainJs),
    }),
    "unqualified_cli_runtime:process save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommand([process.execPath, "tiangong-lca.js", "dataset", "save-draft"], {
      repoRoot,
      cwd: path.dirname(installedCli.binPath),
    }),
    "dataset save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommand(["tiangong-lca", "dataset", "save-draft"], {
      repoRoot: tmpRoot,
      cwd: repoRoot,
      env: { PATH: "node_modules/.bin" },
    }),
    "dataset save-draft",
  );
  const fakeLegacyRepo = path.join(tmpRoot, "legacy-0128-repo");
  fs.mkdirSync(path.join(fakeLegacyRepo, "node_modules", ".bin"), { recursive: true });
  const fakeLegacyBin = path.join(
    fakeLegacyRepo,
    "node_modules",
    "@tiangong-lca",
    "cli",
    "bin",
    "tiangong-lca.js",
  );
  fs.mkdirSync(path.dirname(fakeLegacyBin), { recursive: true });
  fs.writeFileSync(
    path.join(fakeLegacyRepo, "node_modules", "@tiangong-lca", "cli", "package.json"),
    JSON.stringify({ name: "@tiangong-lca/cli", version: "0.1.28", bin: "bin/tiangong-lca.js" }),
  );
  fs.writeFileSync(fakeLegacyBin, "#!/bin/sh\necho legacy\n", { mode: 0o755 });
  if (process.platform !== "win32") fs.chmodSync(fakeLegacyBin, 0o755);
  const fakeLegacyShim = path.join(fakeLegacyRepo, "node_modules", ".bin", "tiangong-lca");
  fs.symlinkSync("../@tiangong-lca/cli/bin/tiangong-lca.js", fakeLegacyShim);
  // Without authorized TIANGONG_LCA_CLI_BIN binding, arbitrary 0.1.28 packages on disk fail closed
  assert.equal(
    detectRemovedV4BatchCommand([fakeLegacyShim, "dataset", "save-draft"], {
      repoRoot: fakeLegacyRepo,
    }),
    "unqualified_cli_runtime:dataset save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommand(["./node_modules/.bin/tiangong-lca", "dataset", "save-draft"], {
      repoRoot,
      cwd: fakeLegacyRepo,
    }),
    "unqualified_cli_runtime:dataset save-draft",
  );
  assert.equal(
    detectRemovedV4BatchCommand(
      ["pnpm", "--dir", fakeLegacyRepo, "exec", "tiangong-lca", "dataset", "save-draft"],
      { repoRoot },
    ),
    "unqualified_cli_runtime:dataset save-draft",
  );
  // With explicit authorized TIANGONG_LCA_CLI_BIN binding, the exact qualified retained binary is allowed
  const retainedEnv = { TIANGONG_LCA_CLI_BIN: fakeLegacyShim };
  assert.equal(
    detectRemovedV4BatchCommand([fakeLegacyShim, "dataset", "save-draft"], {
      repoRoot: fakeLegacyRepo,
      env: retainedEnv,
    }),
    null,
  );
  assert.equal(
    detectRemovedV4BatchCommand(["./node_modules/.bin/tiangong-lca", "dataset", "save-draft"], {
      repoRoot,
      cwd: fakeLegacyRepo,
      env: retainedEnv,
    }),
    null,
  );
  assert.equal(
    detectRemovedV4BatchCommand(
      ["pnpm", "--dir", fakeLegacyRepo, "exec", "tiangong-lca", "dataset", "save-draft"],
      { repoRoot, env: retainedEnv },
    ),
    null,
  );

  // Relative TIANGONG_LCA_CLI_BIN=./node_modules/.bin/tiangong-lca canonicalizes to absolute installed bin
  const prevCwd = process.cwd();
  process.chdir(repoRoot);
  try {
    const relativeResolved = resolveTiangongLcaCliRuntimeCommand({
      TIANGONG_LCA_CLI_BIN: "./node_modules/.bin/tiangong-lca",
    });
    assert.equal(relativeResolved.package_version, TYPED_V4_CLI_PACKAGE_VERSION);
    assert.equal(path.isAbsolute(relativeResolved.bin_path), true);
    assert.equal(relativeResolved.args[0], installedCli.binPath);
  } finally {
    process.chdir(prevCwd);
  }

  // Mixed-runtime batch post-write handoff (synthetic commit + installed 0.4.6 verify) blocks BEFORE commit dispatch
  const syntheticCommitSpec = createFoundryCommandSpec({
    executable: "/custom/legacy-cli",
    argv: ["process", "save-draft", "--input", "rows.jsonl"],
    binding: {
      artifacts: [{ role: "final_rows", path: "rows.jsonl", bytes: 3, sha256: "a".repeat(64) }],
    },
  });
  const v4VerifySpec = createFoundryCommandSpec({
    executable: process.execPath,
    argv: [installedCli.binPath, "dataset", "verify-remote", "--input", "rows.jsonl"],
    binding: {
      artifacts: [{ role: "final_rows", path: "rows.jsonl", bytes: 3, sha256: "a".repeat(64) }],
    },
  });
  const mixedPlanPath = path.join(tmpRoot, "mixed-handoff.json");
  fs.writeFileSync(
    mixedPlanPath,
    JSON.stringify({
      status: "ready_for_explicit_commit",
      final_rows_artifact: { path: "rows.jsonl", bytes: 3, sha256: "a".repeat(64) },
      commands: { commit: syntheticCommitSpec, post_write_verify: v4VerifySpec },
      files: { expected_commit_report_dir: "out/c", expected_post_write_verify_dir: "out/v" },
    }),
  );
  let mixedCommitCalls = 0;
  const mixedBatchRes = await createBatchPostWriteHandoffService({
    processExecutable: process.execPath,
    foundryEntryPath: "src/dev-cli.ts",
    repoRoot,
    environment: pathEnv,
    resolveRepoPath: (v) => (typeof v === "string" ? path.resolve(tmpRoot, v) : null),
    repoRelative: (v) => String(v ?? ""),
    fileExists: (v) => Boolean(v && fs.existsSync(v)),
    readJson: (v) => JSON.parse(fs.readFileSync(v, "utf8")) as Record<string, unknown>,
    findFiles: () => [],
    joinPath: (...parts) => path.join(...parts),
    basename: (v) => path.basename(v),
    asText: (v) => String(v ?? ""),
    integerOption: (_v, fallback = null) => fallback ?? null,
    assertReceiptBoundHandoffAccount: () => {},
    assertCommandSpecBindsArtifact: assertFoundryCommandSpecBindsArtifact,
    assertCommandSpecArtifactsCurrent: (v) => v,
    runStage: async ({ stage }) => {
      mixedCommitCalls += 1;
      return { stage, exit_code: 0, spawned: true };
    },
    sleep: async () => {},
    traceHashNormalizationAllowed: () => false,
    acceptTraceHashOnlyRemoteVerificationMismatch: () => ({ accepted: false }),
  }).execute({
    handoffPlanPath: mixedPlanPath,
    ledgerDir: tmpRoot,
    outDir: tmpRoot,
    logDir: tmpRoot,
    label: "mixed",
  });
  assert.equal(mixedCommitCalls, 0);
  assert.equal(mixedBatchRes.commit_dispatched, false);
  assert.equal(mixedBatchRes.status, "failed");

  // dataset-commit-handoff-plan blocks on installed CLI 0.4.6 instead of emitting unusable legacy specs
  const planRowsPath = path.join(tmpRoot, "plan-rows.jsonl");
  const planRow = contactPayload(
    "55555555-6666-4777-8888-999999999999",
    new Date("2026-08-25T12:36:00.000Z"),
  );
  fs.writeFileSync(planRowsPath, `${JSON.stringify(planRow)}\n`);
  const planRowsBytes = fs.readFileSync(planRowsPath);
  const planRowsArtifact = {
    path: planRowsPath,
    bytes: planRowsBytes.byteLength,
    sha256: createHash("sha256").update(planRowsBytes).digest("hex"),
  };
  const planMutationPath = path.join(tmpRoot, "plan-mutation.json");
  fs.writeFileSync(
    planMutationPath,
    JSON.stringify({
      status: "ready_for_remote_write",
      dataset_type: "contact",
      profile: "generic",
      target_user_id: USER_ID,
      final_rows_artifact: planRowsArtifact,
      counts: { blockers: 0, write_candidates: 1 },
      files: {},
    }),
  );
  const planFinalizePath = path.join(tmpRoot, "plan-finalize.json");
  fs.writeFileSync(
    planFinalizePath,
    JSON.stringify({
      status: "ready_for_remote_write",
      dataset_type: "contact",
      profile: "generic",
      target_user_id: USER_ID,
      final_rows_artifact: planRowsArtifact,
      files: { final_rows: planRowsPath, mutation_manifest: planMutationPath },
      counts: { blockers: 0, location_audit_blockers: 0, write_candidates: 1 },
    }),
  );
  const app = createFoundryApplication({ repoRoot });
  const v4HandoffPlan = (await app.execute("dataset-commit-handoff-plan", {
    finalizeReport: planFinalizePath,
    outDir: path.join(tmpRoot, "v4-plan-out"),
    // Caller-supplied option must NOT bypass installed 0.4.6 guard
    allowExternalCommandSubstitution: true,
  })) as {
    status: string;
    commands: { commit: unknown; post_write_verify: unknown };
    blockers: Array<{ code: string }>;
  };
  assert.equal(v4HandoffPlan.status, "blocked");
  assert.equal(v4HandoffPlan.commands.commit, null);
  assert.equal(v4HandoffPlan.commands.post_write_verify, null);
  assert.equal(
    v4HandoffPlan.blockers.some((entry) => entry.code === "cli_v4_legacy_batch_command_removed"),
    true,
  );

  // Ready-process-scope-runner qualifies BOTH commit and verify BEFORE dispatching commit
  const scopeRowsSha = createHash("sha256").update(fs.readFileSync(artifactFile)).digest("hex");
  const readyScopeFile = path.join(tmpRoot, "ready-scopes.jsonl");
  const readyCommitSpec = createFoundryCommandSpec({
    executable: "/custom/legacy-cli",
    argv: ["process", "save-draft", "--input", "rows.jsonl"],
    binding: {
      artifacts: [{ role: "final_rows", path: "rows.jsonl", bytes: 3, sha256: scopeRowsSha }],
    },
  });
  const readyV4VerifySpec = createFoundryCommandSpec({
    executable: process.execPath,
    argv: [installedCli.binPath, "dataset", "verify-remote", "--input", "rows.jsonl"],
    binding: {
      artifacts: [{ role: "final_rows", path: "rows.jsonl", bytes: 3, sha256: scopeRowsSha }],
    },
  });
  fs.writeFileSync(
    readyScopeFile,
    `${JSON.stringify({
      process_id: "11111111-1111-4111-8111-111111111111",
      process_version: "00.00.001",
      state: "ready",
      commit_command: readyCommitSpec,
      verify_command: readyV4VerifySpec,
    })}\n`,
  );
  let readyCommitDispatched = 0;
  const readyRunner = createReadyProcessScopeRunner({
    asText: (v) => (v == null ? "" : String(v).trim()),
    ensureArray: <T,>(v: T | readonly T[] | null | undefined): T[] =>
      Array.isArray(v) ? ([...v] as T[]) : v == null ? [] : [v as T],
    fileExists: (v) => Boolean(v && fs.existsSync(v)),
    nowIso: () => "2026-08-25T12:36:00.000Z",
    readJson: (v) => JSON.parse(fs.readFileSync(v, "utf8")) as Record<string, unknown>,
    readJsonLines: (v) =>
      fs
        .readFileSync(v, "utf8")
        .split(/\r?\n/u)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    repoRelativeMaybe: (v) => (v ? path.relative(tmpRoot, v) : null),
    repoRelativePath: (v) => path.relative(tmpRoot, v),
    resolveArtifactPath: (v) => path.resolve(tmpRoot, v),
    writeJson: (v, data) => {
      fs.mkdirSync(path.dirname(v), { recursive: true });
      fs.writeFileSync(v, `${JSON.stringify(data, null, 2)}\n`);
    },
    writeJsonLines: (v, rows) => {
      fs.mkdirSync(path.dirname(v), { recursive: true });
      fs.writeFileSync(v, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    },
    blockRow: (input) => ({ ...input }),
    buildBlockedScopeReport: () => ({ status: "ok" }),
    executeCommandSpec: async () => {
      readyCommitDispatched += 1;
      return { status: 0, stdout: "", stderr: "", signal: null };
    },
  });
  const readyRunReport = (await readyRunner.run({
    processBundlesDir: tmpRoot,
    libraryResolutionPath: path.join(tmpRoot, "library-resolution.json"),
    resolution: { ready_scope_ids: ["11111111-1111-4111-8111-111111111111"] },
    scopeFile: readyScopeFile,
    outDir: path.join(tmpRoot, "ready-mixed-out"),
    parallel: 1,
    commit: true,
    dryRun: false,
    commandCwd: tmpRoot,
    commandEnvironment: pathEnv,
    cliPackage: `@tiangong-lca/cli@${TYPED_V4_CLI_PACKAGE_VERSION}`,
  })) as { status: string; counts: { command_failures: number } };
  assert.equal(readyCommitDispatched, 0);
  assert.equal(readyRunReport.status, "failed");
  assert.equal(readyRunReport.counts.command_failures, 1);

  // Ready-process-scope-runner rejects missing verify_command, mismatched artifacts, role-swapped final_rows, zero primary bindings, and --input mismatch pre-spawn
  const otherRowsFile = path.join(tmpRoot, "other-rows.jsonl");
  fs.writeFileSync(otherRowsFile, '{"other":true}\n');
  const otherSha = createHash("sha256").update(fs.readFileSync(otherRowsFile)).digest("hex");
  const otherBytes = fs.statSync(otherRowsFile).size;
  const mismatchedVerifySpec = createFoundryCommandSpec({
    executable: "/custom/legacy-cli",
    argv: ["dataset", "verify-remote", "--input", "other-rows.jsonl"],
    binding: {
      artifacts: [
        { role: "final_rows", path: "other-rows.jsonl", bytes: otherBytes, sha256: otherSha },
      ],
    },
  });
  const roleSwappedVerifySpec = createFoundryCommandSpec({
    executable: "/custom/legacy-cli",
    argv: ["dataset", "verify-remote", "--input", "other-rows.jsonl"],
    binding: {
      artifacts: [
        { role: "final_rows", path: "other-rows.jsonl", bytes: otherBytes, sha256: otherSha },
        { role: "reference", path: "rows.jsonl", bytes: 3, sha256: scopeRowsSha },
      ],
    },
  });
  const inputDriftVerifySpec = createFoundryCommandSpec({
    executable: "/custom/legacy-cli",
    argv: ["dataset", "verify-remote", "--input", "other-rows.jsonl"],
    binding: {
      artifacts: [{ role: "final_rows", path: "rows.jsonl", bytes: 3, sha256: scopeRowsSha }],
    },
  });
  const envDashDashVerifySpec = createFoundryCommandSpec({
    executable: "/usr/bin/env",
    argv: [
      "--",
      "LANG=C",
      process.execPath,
      installedCli.binPath,
      "dataset",
      "verify-remote",
      "--input",
      "rows.jsonl",
    ],
    binding: {
      artifacts: [{ role: "final_rows", path: "rows.jsonl", bytes: 3, sha256: scopeRowsSha }],
    },
  });
  const pnpmEnvVerifySpec = createFoundryCommandSpec({
    executable: "pnpm",
    argv: [
      "--dir",
      repoRoot,
      "exec",
      "env",
      "tiangong-lca",
      "dataset",
      "verify-remote",
      "--input",
      "rows.jsonl",
    ],
    binding: {
      artifacts: [{ role: "final_rows", path: "rows.jsonl", bytes: 3, sha256: scopeRowsSha }],
    },
  });
  for (const [label, rowObj] of [
    [
      "missing-verify",
      {
        process_id: "11111111-1111-4111-8111-111111111111",
        process_version: "00.00.001",
        state: "ready",
        commit_command: readyCommitSpec,
      },
    ],
    [
      "mismatched-artifacts",
      {
        process_id: "11111111-1111-4111-8111-111111111111",
        process_version: "00.00.001",
        state: "ready",
        commit_command: readyCommitSpec,
        verify_command: mismatchedVerifySpec,
      },
    ],
    [
      "role-swapped-final-rows",
      {
        process_id: "11111111-1111-4111-8111-111111111111",
        process_version: "00.00.001",
        state: "ready",
        commit_command: readyCommitSpec,
        verify_command: roleSwappedVerifySpec,
      },
    ],
    [
      "input-arg-drift",
      {
        process_id: "11111111-1111-4111-8111-111111111111",
        process_version: "00.00.001",
        state: "ready",
        commit_command: readyCommitSpec,
        verify_command: inputDriftVerifySpec,
      },
    ],
    [
      "env-dash-dash-verify",
      {
        process_id: "11111111-1111-4111-8111-111111111111",
        process_version: "00.00.001",
        state: "ready",
        commit_command: readyCommitSpec,
        verify_command: envDashDashVerifySpec,
      },
    ],
    [
      "pnpm-exec-env-verify",
      {
        process_id: "11111111-1111-4111-8111-111111111111",
        process_version: "00.00.001",
        state: "ready",
        commit_command: readyCommitSpec,
        verify_command: pnpmEnvVerifySpec,
      },
    ],
  ] as const) {
    const sf = path.join(tmpRoot, `${label}.jsonl`);
    fs.writeFileSync(sf, `${JSON.stringify(rowObj)}\n`);
    readyCommitDispatched = 0;
    const rep = (await readyRunner.run({
      processBundlesDir: tmpRoot,
      libraryResolutionPath: path.join(tmpRoot, "library-resolution.json"),
      resolution: { ready_scope_ids: ["11111111-1111-4111-8111-111111111111"] },
      scopeFile: sf,
      outDir: path.join(tmpRoot, `out-${label}`),
      parallel: 1,
      commit: true,
      dryRun: false,
      commandCwd: tmpRoot,
      commandEnvironment: label === "pnpm-exec-env-verify" ? { PATH: "" } : pathEnv,
      cliPackage: `@tiangong-lca/cli@${TYPED_V4_CLI_PACKAGE_VERSION}`,
    })) as { status: string; counts: { command_failures: number } };
    assert.equal(readyCommitDispatched, 0, label);
    assert.equal(rep.status, "failed", label);
    assert.equal(rep.counts.command_failures, 1, label);
  }

  // Nested pnpm exec node <installed-bin> verify-remote in mixed-runtime batch handoff blocks BEFORE commit dispatch
  const nestedPnpmVerifySpec = createFoundryCommandSpec({
    executable: "pnpm",
    argv: [
      "exec",
      process.execPath,
      installedCli.binPath,
      "dataset",
      "verify-remote",
      "--input",
      "rows.jsonl",
    ],
    binding: {
      artifacts: [{ role: "final_rows", path: "rows.jsonl", bytes: 3, sha256: "a".repeat(64) }],
    },
  });
  const nestedMixedPlanPath = path.join(tmpRoot, "nested-mixed-handoff.json");
  fs.writeFileSync(
    nestedMixedPlanPath,
    JSON.stringify({
      status: "ready_for_explicit_commit",
      final_rows_artifact: { path: "rows.jsonl", bytes: 3, sha256: "a".repeat(64) },
      commands: { commit: syntheticCommitSpec, post_write_verify: nestedPnpmVerifySpec },
      files: { expected_commit_report_dir: "out/c", expected_post_write_verify_dir: "out/v" },
    }),
  );
  let nestedMixedCommits = 0;
  const nestedMixedRes = await createBatchPostWriteHandoffService({
    processExecutable: process.execPath,
    foundryEntryPath: "src/dev-cli.ts",
    repoRoot,
    environment: pathEnv,
    resolveRepoPath: (v) => (typeof v === "string" ? path.resolve(tmpRoot, v) : null),
    repoRelative: (v) => String(v ?? ""),
    fileExists: (v) => Boolean(v && fs.existsSync(v)),
    readJson: (v) => JSON.parse(fs.readFileSync(v, "utf8")) as Record<string, unknown>,
    findFiles: () => [],
    joinPath: (...parts) => path.join(...parts),
    basename: (v) => path.basename(v),
    asText: (v) => String(v ?? ""),
    integerOption: (_v, fallback = null) => fallback ?? null,
    assertReceiptBoundHandoffAccount: () => {},
    assertCommandSpecBindsArtifact: assertFoundryCommandSpecBindsArtifact,
    assertCommandSpecArtifactsCurrent: (v) => v,
    runStage: async ({ stage }) => {
      nestedMixedCommits += 1;
      return { stage, exit_code: 0, spawned: true };
    },
    sleep: async () => {},
    traceHashNormalizationAllowed: () => false,
    acceptTraceHashOnlyRemoteVerificationMismatch: () => ({ accepted: false }),
  }).execute({
    handoffPlanPath: nestedMixedPlanPath,
    ledgerDir: tmpRoot,
    outDir: tmpRoot,
    logDir: tmpRoot,
    label: "nested-mixed",
  });
  assert.equal(nestedMixedCommits, 0);
  assert.equal(nestedMixedRes.commit_dispatched, false);
  assert.equal(nestedMixedRes.status, "failed");

  // cli-wrappers rejects FOUNDRY_VERIFIED_PROJECT_REF vs TIANGONG_LCA_API_BASE_URL conflict before spawning remote GET on typed 0.4.6, but delegates to legacy/stub runtime when package_version is null
  const conflictWrappers = createCliWrapperCommands({
    repoRoot,
    executionCwd: tmpRoot,
    executionEnvironment: {
      ...process.env,
      FOUNDRY_VERIFIED_PROJECT_REF: "project-b",
      TIANGONG_LCA_API_BASE_URL: "https://project-a.supabase.co/functions/v1",
    },
    appendOption: () => {},
    appendRepeatedOptions: () => {},
    resolveTiangongLcaCliCommand: () => resolveTiangongLcaCliRuntimeCommand({}),
    resolveTiangongLcaCliBin: () => installedCli.binPath,
  });
  assert.throws(
    () =>
      conflictWrappers.runDatasetFinalizeCliStage("remote_verify_precommit", [
        "dataset",
        "verify-remote",
        "--input",
        planRowsPath,
        "--out-dir",
        path.join(tmpRoot, "conflict-verify"),
        "--json",
      ]),
    /conflicts with receipt-verified FOUNDRY_VERIFIED_PROJECT_REF/u,
  );
  const legacyConflictWrappers = createCliWrapperCommands({
    repoRoot,
    executionCwd: tmpRoot,
    executionEnvironment: {
      ...process.env,
      FOUNDRY_VERIFIED_PROJECT_REF: "project-b",
      TIANGONG_LCA_API_BASE_URL: "https://project-a.supabase.co/functions/v1",
    },
    appendOption: () => {},
    appendRepeatedOptions: () => {},
    resolveTiangongLcaCliCommand: () => ({
      command: "/legacy/stub",
      args: [],
      display: "/legacy/stub",
      package: null,
      package_version: null,
    }),
    resolveTiangongLcaCliBin: () => "/legacy/stub",
  });
  assert.equal(
    legacyConflictWrappers.runDatasetFinalizeCliStage("remote_verify_precommit", [
      "dataset",
      "verify-remote",
      "--input",
      planRowsPath,
      "--out-dir",
      path.join(tmpRoot, "legacy-conflict-verify"),
      "--json",
    ]),
    null,
  );

  // Public Edge authorization exercises real createFoundryFinalizeOwners(datasetType: "contact") wiring through handoff plan construction without manual override
  const authSource = fs.readFileSync(
    path.join(repoRoot, "src/lib/foundry-workflow-authorization.ts"),
    "utf8",
  );
  assert.match(
    authSource,
    /createFoundryFinalizeOwners\(context, qualified, temporary, \{[^}]*datasetType: request\.datasetType/su,
  );
  const wf = workflowFixture(t);
  const realContext = createFoundryRuntimeContext({
    moduleUrl: new URL("../../src/runtime-entry.ts", import.meta.url).href,
    workspace: wf.workspace,
    cacheBase: path.join(wf.root, "cache"),
    taskId: "edge-auth-probe",
    actorId: "actor-1",
    inputs: [captureFoundryInput(planRowsPath)],
  });
  const realQualified = qualifyFoundryRuntime(realContext, wf.runtimeSelection);
  const realEdgeOwners = createFoundryFinalizeOwners(
    realContext,
    realQualified,
    path.join(tmpRoot, "edge-tmp"),
    {
      environment: {},
      tidasExecutable: realQualified.tidas.executable_path,
      datasetType: "contact",
    },
  );
  const realEdgePlan = realEdgeOwners.handoff.runDatasetCommitHandoffPlan({
    finalizeReport: planFinalizePath,
    outDir: path.join(tmpRoot, "real-edge-handoff-out"),
    targetUserId: USER_ID,
  }) as { status: string; commands: { commit: unknown } };
  assert.equal(realEdgePlan.status, "ready_for_explicit_commit");
  assert.notEqual(realEdgePlan.commands.commit, null);

  // Non-Edge datasetType through the same real owner still blocks legacy batch specs pre-spawn
  const realNonEdgeOwners = createFoundryFinalizeOwners(
    realContext,
    realQualified,
    path.join(tmpRoot, "non-edge-tmp"),
    {
      environment: {},
      tidasExecutable: realQualified.tidas.executable_path,
      datasetType: "lciamethod",
    },
  );
  const realNonEdgePlan = realNonEdgeOwners.handoff.runDatasetCommitHandoffPlan({
    finalizeReport: planFinalizePath,
    outDir: path.join(tmpRoot, "real-non-edge-handoff-out"),
    targetUserId: USER_ID,
  }) as { status: string; commands: { commit: unknown }; blockers: Array<{ code: string }> };
  assert.equal(realNonEdgePlan.status, "blocked");
  assert.equal(realNonEdgePlan.commands.commit, null);
  assert.equal(
    realNonEdgePlan.blockers.some((entry) => entry.code === "cli_v4_legacy_batch_command_removed"),
    true,
  );
});
