import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createQualifiedRetainedLegacyCliStub } from "../fixtures/retained-cli-stub.ts";

import type { FoundryCommandSpec } from "../../src/lib/foundry-command-spec.ts";
import {
  createBatchPostWriteHandoffService,
  type BatchPostWriteHandoffAdapter,
  type BatchPostWriteHandoffJsonRecord,
} from "../../src/lib/batch-orchestration/post-write-handoff.ts";

type JsonRecord = BatchPostWriteHandoffJsonRecord;

type VerifyAttempt = {
  exitCode: number;
  report?: JsonRecord;
};

type HarnessOptions = {
  commitExitCode?: number;
  commitReportRelativePath?: string;
  commitReport?: JsonRecord | null;
  verifyAttempts?: VerifyAttempt[];
  closeoutExitCode?: number;
  closeoutReport?: JsonRecord | null;
};

const artifactSha = "0123456789abcdef".repeat(4);
const retainedCliRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-batch-handoff-cli-"));
const retainedCliBin = createQualifiedRetainedLegacyCliStub(retainedCliRoot);
test.after(() => fs.rmSync(retainedCliRoot, { recursive: true, force: true }));

function commandSpec(label: string, commitRelPath?: string): FoundryCommandSpec {
  const relCommit = commitRelPath ?? "process-save-draft/outputs/save-draft-rpc/summary.json";
  const argv =
    label === "save-draft"
      ? relCommit.startsWith("flow-publish-version/")
        ? [
            "flow",
            "publish-version",
            "--input-file",
            "rows/final.jsonl",
            "--out-dir",
            "out/commit/flow-publish-version",
            "--target-user-id",
            "user-bound-1",
            "--commit",
          ]
        : relCommit.startsWith("support-save-draft/")
          ? [
              "dataset",
              "save-draft",
              "--type",
              "auto",
              "--input",
              "rows/final.jsonl",
              "--out-dir",
              "out/commit/support-save-draft",
              "--target-user-id",
              "user-bound-1",
              "--commit",
            ]
          : [
              "process",
              "save-draft",
              "--input",
              "rows/final.jsonl",
              "--out-dir",
              "out/commit/process-save-draft",
              "--target-user-id",
              "user-bound-1",
              "--commit",
            ]
      : [
          "dataset",
          "verify-remote",
          "--input",
          "rows/final.jsonl",
          "--out-dir",
          "out/verify",
          "--target-user-id",
          "user-bound-1",
          "--state-code",
          "0",
          "--compare-root-payload",
        ];
  return {
    schema: "tiangong-foundry.command-spec.v1",
    executable: retainedCliBin,
    argv,
    display: `${retainedCliBin} ${argv.join(" ")}`,
    binding: {
      artifacts: [
        {
          role: "final_rows",
          path: "rows/final.jsonl",
          bytes: 37,
          sha256: artifactSha,
        },
      ],
    },
    sha256: label === "save-draft" ? "a".repeat(64) : "b".repeat(64),
  };
}

function createHarness(options: HarnessOptions = {}): {
  adapter: BatchPostWriteHandoffAdapter;
  events: string[];
  files: Map<string, JsonRecord>;
  handoffPlanPath: string;
  sleeps: number[];
} {
  const files = new Map<string, JsonRecord>();
  const events: string[] = [];
  const sleeps: number[] = [];
  const handoffPlanPath = "/repo/handoff/dataset-commit-handoff-plan.json";
  const commitRel =
    options.commitReportRelativePath ?? "process-save-draft/outputs/save-draft-rpc/summary.json";
  const commitReportPath = path.posix.join("/repo/out/commit", commitRel);
  const verifyReportPath = "/repo/out/verify/outputs/remote-verification-report.json";
  const datasetType = commitRel.startsWith("flow-publish-version/")
    ? "flow"
    : commitRel.startsWith("support-save-draft/")
      ? "support"
      : "process";
  files.set(handoffPlanPath, {
    status: "ready_for_explicit_commit",
    dataset_type: datasetType,
    target_user_id: "user-bound-1",
    verified_user_id: "user-bound-1",
    verified_project_ref: "proj-bound-1",
    account_mode: "ordinary",
    expected_state_code: "0",
    final_rows_artifact: {
      path: "rows/final.jsonl",
      bytes: 37,
      sha256: artifactSha,
    },
    commands: {
      commit: commandSpec("save-draft", commitRel),
      post_write_verify: commandSpec("verify-remote"),
    },
    files: {
      expected_commit_report_dir: "out/commit",
      expected_post_write_verify_dir: "out/verify",
    },
  });

  let verifyIndex = 0;
  const adapter: BatchPostWriteHandoffAdapter = {
    processExecutable: "/node",
    foundryEntryPath: "src/dev-cli.ts",
    repoRoot: "/repo",
    environment: {
      TIANGONG_LCA_CLI_BIN: retainedCliBin,
      FOUNDRY_VERIFIED_USER_ID: "user-bound-1",
      FOUNDRY_VERIFIED_PROJECT_REF: "proj-bound-1",
      FOUNDRY_ACCOUNT_MODE: "ordinary",
    },
    resolveRepoPath(value) {
      if (typeof value !== "string" || value.length === 0) return null;
      return value.startsWith("/") ? value : path.posix.join("/repo", value);
    },
    repoRelative(filePath) {
      return filePath?.replace(/^\/repo\//u, "") ?? null;
    },
    fileExists(filePath) {
      return Boolean(filePath && files.has(filePath));
    },
    readJson(filePath) {
      const value = files.get(filePath);
      assert.ok(value, filePath);
      return value;
    },
    findFiles(rootDir, predicate) {
      const resolved = typeof rootDir === "string" ? rootDir : null;
      if (!resolved) return [];
      const prefix = resolved.endsWith("/") ? resolved : `${resolved}/`;
      return [...files.keys()]
        .filter((filePath) => filePath.startsWith(prefix) && predicate(filePath))
        .sort();
    },
    joinPath: (...parts) => path.posix.join(...parts),
    basename: (filePath) => path.posix.basename(filePath),
    asText: (value) => (value == null ? "" : String(value).trim()),
    integerOption(value, fallback = null) {
      const parsed = Number(value);
      return Number.isInteger(parsed) ? parsed : fallback;
    },
    assertReceiptBoundHandoffAccount() {
      events.push("account");
    },
    assertCommandSpecBindsArtifact(value, artifact) {
      assert.deepEqual(artifact, {
        role: "final_rows",
        path: "rows/final.jsonl",
        bytes: 37,
        sha256: artifactSha,
      });
      return value as FoundryCommandSpec;
    },
    assertCommandSpecArtifactsCurrent(spec) {
      return spec;
    },
    async runStage({ stage, command }) {
      events.push(`${stage}:${command.join(" ")}`);
      if (stage.endsWith(".commit")) {
        if (options.commitReport !== null) {
          files.set(commitReportPath, options.commitReport ?? { status: "completed" });
        }
        return { stage, exit_code: options.commitExitCode ?? 0 };
      }
      if (stage.includes("post_write_verify")) {
        const attempt = options.verifyAttempts?.[verifyIndex] ?? {
          exitCode: 0,
          report: { status: "completed" },
        };
        verifyIndex += 1;
        if (attempt.report) files.set(verifyReportPath, attempt.report);
        else files.delete(verifyReportPath);
        return { stage, exit_code: attempt.exitCode };
      }
      const outDirIndex = command.indexOf("--out-dir");
      assert.ok(outDirIndex >= 0);
      const closeoutReportPath = path.posix.join(
        "/repo",
        command[outDirIndex + 1],
        "dataset-post-write-closeout-report.json",
      );
      if (options.closeoutReport !== null) {
        files.set(
          closeoutReportPath,
          options.closeoutReport ?? { status: "completed", blockers: [] },
        );
      }
      return { stage, exit_code: options.closeoutExitCode ?? 0 };
    },
    async sleep(delayMs) {
      sleeps.push(delayMs);
    },
    traceHashNormalizationAllowed: () => false,
    acceptTraceHashOnlyRemoteVerificationMismatch: () => ({ accepted: false }),
  };
  return { adapter, events, files, handoffPlanPath, sleeps };
}

const sameIdentityFailure = {
  rows: [
    {
      status: "failed",
      error: {
        code: "23505",
        message: "A dataset with the same id and version already exists",
      },
    },
  ],
};

for (const [label, reportPath] of [
  ["process", "process-save-draft/outputs/save-draft-rpc/summary.json"],
  ["support", "support-save-draft/outputs/dataset-save-draft/summary.json"],
  ["flow", "flow-publish-version/outputs/summary.json"],
] as const) {
  test(`batch post-write handoff accepts ${label} same-id/version commit conflicts only after verify`, async () => {
    const harness = createHarness({
      commitExitCode: 1,
      commitReportRelativePath: reportPath,
      commitReport: sameIdentityFailure,
    });
    const service = createBatchPostWriteHandoffService(harness.adapter);
    const result = await service.execute({
      handoffPlanPath: harness.handoffPlanPath,
      ledgerDir: "/repo/ledger",
      outDir: "/repo/handoff",
      logDir: "/repo/logs",
      label,
    });

    assert.equal(result.status, "completed");
    assert.equal(
      result.stages.some((stage) => stage.stage === `${label}.commit.accepted_existing_support`),
      true,
    );
    assert.equal(
      harness.events.some((event) => event.startsWith(`${label}.post_write_verify:`)),
      true,
    );
  });
}

test("batch post-write handoff retries a retryable readback before closeout", async () => {
  const harness = createHarness({
    verifyAttempts: [
      { exitCode: 1, report: { blockers: [{ code: "lookup_failed" }] } },
      { exitCode: 0, report: { status: "completed" } },
    ],
  });
  const result = await createBatchPostWriteHandoffService(harness.adapter).execute({
    handoffPlanPath: harness.handoffPlanPath,
    ledgerDir: "/repo/ledger",
    outDir: "/repo/handoff",
    logDir: "/repo/logs",
    label: "process",
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(harness.sleeps, [2_000]);
  assert.equal(result.stages[1]?.retry_reason, "lookup_failed");
  assert.equal(result.stages[1]?.retry_next_delay_ms, 2_000);
});

test("batch post-write handoff exhausts missing verify reports without closeout", async () => {
  const harness = createHarness({
    verifyAttempts: [{ exitCode: 1 }, { exitCode: 1 }, { exitCode: 1 }],
  });
  const result = await createBatchPostWriteHandoffService(harness.adapter).execute({
    handoffPlanPath: harness.handoffPlanPath,
    ledgerDir: "/repo/ledger",
    outDir: "/repo/handoff",
    logDir: "/repo/logs",
    label: "process",
  });

  assert.equal(result.status, "failed");
  assert.equal(result.commit_dispatched, true);
  assert.deepEqual(harness.sleeps, [2_000, 4_000]);
  assert.equal(result.blockers[0]?.code, "post_write_verify_command_failed");
  assert.equal(result.blockers[0]?.post_write_verify_attempts, 3);
  assert.equal(result.blockers[0]?.retry_reason, "verify_report_missing");
  assert.equal(
    harness.events.some((event) => event.includes(".closeout:")),
    false,
  );
});

test("batch post-write handoff rejects non-idempotent commit failures before verify", async () => {
  const harness = createHarness({
    commitExitCode: 1,
    commitReport: {
      rows: [{ status: "failed", error: { code: "permission_denied" } }],
    },
  });
  const result = await createBatchPostWriteHandoffService(harness.adapter).execute({
    handoffPlanPath: harness.handoffPlanPath,
    ledgerDir: "/repo/ledger",
    outDir: "/repo/handoff",
    logDir: "/repo/logs",
    label: "support",
  });

  assert.equal(result.status, "failed");
  assert.equal(result.commit_dispatched, true);
  assert.equal(result.blockers[0]?.code, "commit_handoff_command_failed");
  assert.equal(
    harness.events.some((event) => event.includes("post_write_verify")),
    false,
  );
});

test("batch post-write handoff marks pre-spawn commit artifact drift as commit_dispatched=false", async () => {
  const harness = createHarness();
  const result = await createBatchPostWriteHandoffService({
    ...harness.adapter,
    assertCommandSpecArtifactsCurrent: () => {
      throw new Error("final rows hash drift before spawn");
    },
  }).execute({
    handoffPlanPath: harness.handoffPlanPath,
    ledgerDir: "/repo/ledger",
    outDir: "/repo/handoff",
    logDir: "/repo/logs",
    label: "process",
  });

  assert.equal(result.status, "failed");
  assert.equal(result.commit_dispatched, false);
  assert.equal(result.blockers[0]?.code, "commit_handoff_artifact_binding_failed");
  assert.deepEqual(harness.events, ["account"]);
});

test("batch post-write handoff marks definite spawn failure (spawned=false) as commit_dispatched=false", async () => {
  const harness = createHarness();
  const result = await createBatchPostWriteHandoffService({
    ...harness.adapter,
    runStage: async ({ stage }) => ({
      stage,
      exit_code: 1,
      spawned: false,
    }),
  }).execute({
    handoffPlanPath: harness.handoffPlanPath,
    ledgerDir: "/repo/ledger",
    outDir: "/repo/handoff",
    logDir: "/repo/logs",
    label: "process",
  });

  assert.equal(result.status, "failed");
  assert.equal(result.commit_dispatched, false);
  assert.equal(result.blockers[0]?.code, "commit_handoff_command_failed");
});

test("batch post-write handoff stops immediately on verify spawned=false even with stale report on disk", async () => {
  const harness = createHarness();
  const staleVerifyReportPath = "/repo/out/verify/outputs/remote-verification-report.json";
  harness.files.set(staleVerifyReportPath, {
    status: "passed_remote_verification",
    blockers: [],
  });
  let acceptCalls = 0;
  let verifyCalls = 0;
  const result = await createBatchPostWriteHandoffService({
    ...harness.adapter,
    traceHashNormalizationAllowed: () => true,
    acceptTraceHashOnlyRemoteVerificationMismatch: () => {
      acceptCalls += 1;
      return {
        accepted: true,
        verifyReportPath: staleVerifyReportPath,
        acceptanceReportPath: "/repo/out/verify/accepted.json",
        evidence: [{}],
      };
    },
    async runStage(input) {
      if (input.stage.includes("post_write_verify")) {
        verifyCalls += 1;
        return {
          stage: input.stage,
          exit_code: 2,
          spawned: false,
          error_code: "cli_v4_legacy_batch_command_removed",
        };
      }
      return harness.adapter.runStage(input);
    },
  }).execute({
    handoffPlanPath: harness.handoffPlanPath,
    ledgerDir: "/repo/ledger",
    outDir: "/repo/handoff",
    logDir: "/repo/logs",
    label: "process",
  });

  assert.equal(result.status, "failed");
  assert.equal(result.commit_dispatched, true);
  assert.equal(verifyCalls, 1);
  assert.equal(acceptCalls, 0);
  assert.deepEqual(harness.sleeps, []);
  assert.equal(result.blockers[0]?.code, "post_write_verify_command_failed");
  assert.equal(result.blockers[0]?.post_write_verify_attempts, 1);
  assert.equal(result.blockers[0]?.post_write_verify_report, null);
  assert.equal(
    harness.events.some((event) => event.includes(".closeout:")),
    false,
  );
});

test("batch post-write handoff rejects textual mixed and incomplete conflict evidence", async () => {
  for (const commitReport of [
    {
      rows: [
        {
          status: "failed",
          error: {
            code: "permission_denied",
            message: "A dataset with the same id and version already exists",
          },
        },
      ],
    },
    {
      rows: [
        {
          status: "failed",
          error: { code: "23505", message: "same id and version already exists" },
        },
        { status: "failed", error: { code: "permission_denied", message: "mixed failure" } },
      ],
    },
    {
      counts: { failed: 2 },
      rows: [
        {
          status: "failed",
          error: { code: "23505", message: "same id and version already exists" },
        },
      ],
    },
  ]) {
    const harness = createHarness({ commitExitCode: 1, commitReport });
    const result = await createBatchPostWriteHandoffService(harness.adapter).execute({
      handoffPlanPath: harness.handoffPlanPath,
      ledgerDir: "/repo/ledger",
      outDir: "/repo/handoff",
      logDir: "/repo/logs",
      label: "process",
    });

    assert.equal(result.status, "failed");
    assert.equal(result.blockers[0]?.code, "commit_handoff_command_failed");
    assert.equal(
      harness.events.some((event) => event.includes("post_write_verify")),
      false,
    );
  }
});

test("batch post-write handoff forwards receipt-bound environment, user, and state expectations to trace-hash acceptance", async () => {
  const harness = createHarness({
    verifyAttempts: [{ exitCode: 1, report: { status: "blocked_remote_verification" } }],
  });
  const plan = harness.files.get(harness.handoffPlanPath)!;
  plan.verified_project_ref = "projref123";
  plan.verified_user_id = "user-bound-1";
  plan.expected_state_code = 0;
  harness.adapter.environment = {
    ...harness.adapter.environment,
    FOUNDRY_VERIFIED_PROJECT_REF: "projref123",
  };

  let received:
    | Parameters<BatchPostWriteHandoffAdapter["acceptTraceHashOnlyRemoteVerificationMismatch"]>[0]
    | null = null;
  const result = await createBatchPostWriteHandoffService({
    ...harness.adapter,
    traceHashNormalizationAllowed: () => true,
    acceptTraceHashOnlyRemoteVerificationMismatch: (input) => {
      received = input;
      return {
        accepted: true,
        verifyReportPath: "/repo/out/verify/outputs/accepted-report.json",
        acceptanceReportPath: "/repo/out/verify/outputs/acceptance.json",
        evidence: [{}],
      };
    },
  }).execute({
    handoffPlanPath: harness.handoffPlanPath,
    ledgerDir: "/repo/ledger",
    outDir: "/repo/handoff",
    logDir: "/repo/logs",
    label: "process",
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(received, {
    verifyReportPath: "/repo/out/verify/outputs/remote-verification-report.json",
    outDir: "/repo/handoff",
    repoRoot: "/repo",
    expectedEnvironment: "https://projref123.supabase.co",
    expectedUserId: "user-bound-1",
    expectedStateCode: 0,
  });
});
