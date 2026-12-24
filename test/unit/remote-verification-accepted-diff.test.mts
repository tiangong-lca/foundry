import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as acceptedDiffModule from "../../src/lib/remote-verification-accepted-diff.ts";
import { createFoundryApplication } from "../../src/dev-cli.ts";
import { readRemoteVerifyCheckRows } from "../../src/lib/import-curation/internal/workflow-remote-verify-contract.ts";
import { canonicalPayloadSha256 } from "../../src/lib/post-write-root-proof.ts";

const { acceptTraceHashOnlyRemoteVerificationMismatch, normalizeAllowedTraceHashDifference } =
  acceptedDiffModule;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function writeJsonLines(filePath: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map((row: unknown) => JSON.stringify(row)).join("\n") + "\n");
}

const LOCAL_TRACE_HASH = "a".repeat(64);
const REMOTE_TRACE_HASH = "b".repeat(64);

function flowPayload(traceHash: string) {
  return {
    flowDataSet: {
      flowInformation: {
        dataSetInformation: {
          "common:UUID": "8be4cf81-079c-5a30-a353-fdc219cce43b",
          "common:other": {
            "tiangongfoundry:importTraceSummary": {
              "@status": "externalized_before_remote_write",
              traceHash,
              note: "Original import trace was captured in Foundry.",
            },
          },
        },
      },
      administrativeInformation: {
        publicationAndOwnership: {
          "common:dataSetVersion": "00.00.001",
        },
      },
    },
  };
}

for (const wrapped of [false, true])
  test(`accepts only importTraceSummary traceHash root payload mismatches${wrapped ? " in canonical row wrappers" : ""}`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-accepted-diff-"));
    const inputPath = path.join(root, "flows.cleaned.jsonl");
    const verifyOut = path.join(root, "post-write-verify", "outputs");
    const reportPath = path.join(verifyOut, "remote-verification-report.json");
    const checksPath = path.join(verifyOut, "remote-verification.jsonl");
    const blockersPath = path.join(verifyOut, "blockers.jsonl");
    const local = flowPayload(LOCAL_TRACE_HASH);
    const remote = flowPayload(REMOTE_TRACE_HASH);

    writeJsonLines(inputPath, [
      wrapped
        ? { id: "8be4cf81-079c-5a30-a353-fdc219cce43b", version: "00.00.001", json: local }
        : local,
    ]);
    writeJsonLines(checksPath, [
      {
        role: "root",
        table: "flows",
        id: "8be4cf81-079c-5a30-a353-fdc219cce43b",
        version: "00.00.001",
        row_index: 0,
        status: "payload_mismatch",
        path: "/flowDataSet#readback",
        local_payload_sha256: canonicalPayloadSha256(local),
        remote_payload_sha256: canonicalPayloadSha256(remote),
        remote_user_id: "user-1",
        remote_state_code: 0,
      },
    ]);
    writeJsonLines(blockersPath, [
      {
        code: "payload_mismatch",
        role: "root",
        table: "flows",
        id: "8be4cf81-079c-5a30-a353-fdc219cce43b",
        version: "00.00.001",
        row_index: 0,
        path: "/flowDataSet#readback",
      },
    ]);
    writeJson(reportPath, {
      status: "blocked_remote_verification",
      input_path: inputPath,
      counts: {
        rows: 1,
        checked: 1,
        blockers: 1,
        root_readback_checks: 1,
        root_payload_mismatches: 1,
        by_status: { ok: 0, payload_mismatch: 1 },
      },
      blockers: [
        {
          code: "payload_mismatch",
          role: "root",
          table: "flows",
          id: "8be4cf81-079c-5a30-a353-fdc219cce43b",
          version: "00.00.001",
          row_index: 0,
          path: "/flowDataSet#readback",
        },
      ],
      files: { report: reportPath, checks: checksPath, blockers: blockersPath },
    });

    const result = acceptTraceHashOnlyRemoteVerificationMismatch({
      verifyReportPath: reportPath,
      outDir: root,
      repoRoot: root,
      runCliGet: () => ({ ok: true, payload: remote, command: "fake flow get" }),
    });

    assert.equal(result.accepted, true);
    const acceptedReport = JSON.parse(fs.readFileSync(result.verifyReportPath, "utf8"));
    assert.equal(acceptedReport.status, "passed_remote_verification");
    assert.equal(acceptedReport.counts.root_payload_mismatches, 0);
    assert.equal(acceptedReport.blockers.length, 0);
    assert.equal(
      acceptedReport.foundry_accepted_remote_verification.accepted_differences.length,
      1,
    );
    const acceptedChecks = fs
      .readFileSync(acceptedReport.files.checks, "utf8")
      .trim()
      .split(/\r?\n/u)
      .map((line) => JSON.parse(line));
    assert.equal(acceptedChecks[0].status, "ok");
    assert.equal(acceptedChecks[0].local_payload_sha256, acceptedChecks[0].remote_payload_sha256);
    assert.equal(acceptedChecks[0].foundry_verification_mode, "accepted_normalized_payload");
    const originalChecks = fs.readFileSync(checksPath, "utf8");
    fs.writeFileSync(
      checksPath,
      originalChecks.replace(canonicalPayloadSha256(remote), "0".repeat(64)),
    );
    const changedRead = acceptTraceHashOnlyRemoteVerificationMismatch({
      verifyReportPath: reportPath,
      outDir: path.join(root, "changed-read"),
      repoRoot: root,
      runCliGet: () => ({ ok: true, payload: remote, command: "fake flow get" }),
    });
    assert.equal(
      changedRead.accepted,
      false,
      "a different fresh payload cannot inherit the original owner/state observation",
    );
    assert.equal(changedRead.reason, "payload_mismatch_readback_hash_drift");
  });

test("rejects payload mismatches that still differ after traceHash normalization", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-accepted-diff-reject-"));
  const inputPath = path.join(root, "flows.cleaned.jsonl");
  const verifyOut = path.join(root, "post-write-verify", "outputs");
  const reportPath = path.join(verifyOut, "remote-verification-report.json");
  const checksPath = path.join(verifyOut, "remote-verification.jsonl");
  const blockersPath = path.join(verifyOut, "blockers.jsonl");
  const local = flowPayload(LOCAL_TRACE_HASH);
  const remote = flowPayload(REMOTE_TRACE_HASH);
  remote.flowDataSet.flowInformation.dataSetInformation["common:UUID"] = "different";

  writeJsonLines(inputPath, [local]);
  writeJsonLines(checksPath, [
    {
      role: "root",
      table: "flows",
      id: "8be4cf81-079c-5a30-a353-fdc219cce43b",
      version: "00.00.001",
      row_index: 0,
      status: "payload_mismatch",
      path: "/flowDataSet#readback",
      local_payload_sha256: "local-original",
      remote_payload_sha256: "remote-original",
    },
  ]);
  writeJsonLines(blockersPath, []);
  writeJson(reportPath, {
    status: "blocked_remote_verification",
    input_path: inputPath,
    counts: {
      rows: 1,
      checked: 1,
      blockers: 1,
      root_readback_checks: 1,
      root_payload_mismatches: 1,
      by_status: { ok: 0, payload_mismatch: 1 },
    },
    blockers: [
      {
        code: "payload_mismatch",
        role: "root",
        table: "flows",
        id: "8be4cf81-079c-5a30-a353-fdc219cce43b",
        version: "00.00.001",
        row_index: 0,
        path: "/flowDataSet#readback",
      },
    ],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });

  const result = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: root,
    repoRoot: root,
    runCliGet: () => ({ ok: true, payload: remote, command: "fake flow get" }),
  });

  assert.equal(result.accepted, false);
  assert.equal(result.reason, "payloads_still_differ_after_trace_hash_normalization");
});

test("rejects typed CLI 0.4.6 readback from wrong origin, owner, state, or unverified envelope", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-accepted-diff-v4-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const inputPath = path.join(root, "flows.cleaned.jsonl");
  const verifyOut = path.join(root, "post-write-verify", "outputs");
  const reportPath = path.join(verifyOut, "remote-verification-report.json");
  const checksPath = path.join(verifyOut, "remote-verification.jsonl");
  const blockersPath = path.join(verifyOut, "blockers.jsonl");
  const local = flowPayload(LOCAL_TRACE_HASH);
  const remote = flowPayload(REMOTE_TRACE_HASH);
  const id = "8be4cf81-079c-5a30-a353-fdc219cce43b";

  writeJsonLines(inputPath, [local]);
  writeJsonLines(checksPath, [
    {
      role: "root",
      table: "flows",
      id,
      version: "00.00.001",
      row_index: 0,
      status: "payload_mismatch",
      path: "/flowDataSet#readback",
      local_payload_sha256: canonicalPayloadSha256(local),
      remote_payload_sha256: canonicalPayloadSha256(remote),
      remote_user_id: "user-1",
      remote_state_code: 0,
    },
  ]);
  writeJsonLines(blockersPath, []);
  writeJson(reportPath, {
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: inputPath,
    counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
    blockers: [
      {
        code: "payload_mismatch",
        role: "root",
        table: "flows",
        id,
        version: "00.00.001",
        row_index: 0,
        path: "/flowDataSet#readback",
      },
    ],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });

  const cases = [
    {
      name: "wrong-origin",
      result: {
        ok: true,
        payload: remote,
        typed_v4: true,
        environment: "https://project-b.supabase.co",
        subject: { type: "flow", id, version: "00.00.001", owner: "user-1", stateCode: 0 },
      },
      reason: "remote_readback_environment_mismatch",
    },
    {
      name: "wrong-owner",
      result: {
        ok: true,
        payload: remote,
        typed_v4: true,
        environment: "https://project-a.supabase.co",
        subject: { type: "flow", id, version: "00.00.001", owner: "other-user", stateCode: 0 },
      },
      reason: "remote_readback_owner_mismatch",
    },
    {
      name: "wrong-state",
      result: {
        ok: true,
        payload: remote,
        typed_v4: true,
        environment: "https://project-a.supabase.co",
        subject: { type: "flow", id, version: "00.00.001", owner: "user-1", stateCode: 100 },
      },
      reason: "remote_readback_state_code_mismatch",
    },
    {
      name: "unverified-v4-envelope",
      result: {
        ok: true,
        payload: remote,
        parsed: { schemaVersion: 1 },
      },
      reason: "typed_readback_envelope_unverified",
    },
  ];
  for (const item of cases) {
    const res = acceptTraceHashOnlyRemoteVerificationMismatch({
      verifyReportPath: reportPath,
      outDir: path.join(root, item.name),
      repoRoot: root,
      runCliGet: () => item.result,
    });
    assert.equal(res.accepted, false, item.name);
    assert.equal(res.reason, item.reason, item.name);
  }

  // Handoff expectations contradicting report/check/readback must reject normalization
  const matchingReadback = {
    ok: true,
    payload: remote,
    typed_v4: true,
    environment: "https://project-a.supabase.co",
    subject: { type: "flow", id, version: "00.00.001", owner: "user-1", stateCode: 0 },
  };
  for (const [label, extra, expectedReason] of [
    [
      "handoff-env-mismatch",
      { expectedEnvironment: "https://project-b.supabase.co" },
      "remote_readback_environment_mismatch",
    ],
    ["handoff-user-mismatch", { expectedUserId: "user-2" }, "remote_readback_owner_mismatch"],
    ["handoff-state-mismatch", { expectedStateCode: 100 }, "remote_readback_state_code_mismatch"],
  ] as const) {
    const res = acceptTraceHashOnlyRemoteVerificationMismatch({
      verifyReportPath: reportPath,
      outDir: path.join(root, label),
      repoRoot: root,
      ...extra,
      runCliGet: () => matchingReadback,
    });
    assert.equal(res.accepted, false, label);
    assert.equal(res.reason, expectedReason, label);
  }

  // Tampered input_sha256 must be rejected
  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: inputPath,
    input_sha256: "0".repeat(64),
    counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
    blockers: [
      {
        code: "payload_mismatch",
        role: "root",
        table: "flows",
        id,
        version: "00.00.001",
        row_index: 0,
        path: "/flowDataSet#readback",
      },
    ],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const badShaRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "bad-sha"),
    repoRoot: root,
    runCliGet: () => matchingReadback,
  });
  assert.equal(badShaRes.accepted, false);
  assert.equal(badShaRes.reason, "verify_report_input_sha_mismatch");

  // Extra failing reference check omitted from summary blockers must NOT be promoted to passed
  const realInputSha = createHash("sha256").update(fs.readFileSync(inputPath)).digest("hex");
  const primaryBlocker = {
    code: "payload_mismatch",
    role: "root",
    table: "flows",
    id,
    version: "00.00.001",
    row_index: 0,
    path: "/flowDataSet#readback",
  };
  writeJsonLines(blockersPath, [primaryBlocker]);
  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: inputPath,
    input_sha256: realInputSha,
    compare_root_payload: true,
    counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
    blockers: [primaryBlocker],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  writeJsonLines(checksPath, [
    {
      role: "root",
      table: "flows",
      id,
      version: "00.00.001",
      row_index: 0,
      status: "payload_mismatch",
      path: "/flowDataSet#readback",
      local_payload_sha256: canonicalPayloadSha256(local),
      remote_payload_sha256: canonicalPayloadSha256(remote),
      remote_user_id: "user-1",
      remote_state_code: 0,
    },
    {
      role: "reference",
      table: "sources",
      id: "22222222-3333-4444-8555-666666666666",
      version: "00.00.001",
      row_index: 0,
      status: "missing_dataset",
      path: "/flowDataSet/source",
    },
  ]);
  const omittedRefRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "omitted-ref"),
    repoRoot: root,
    runCliGet: () => matchingReadback,
  });
  assert.equal(omittedRefRes.accepted, false);
  assert.equal(omittedRefRes.reason, "non_accepted_checks_remain");

  // String-valued remote_state_code, wrong reference exact_version, and legacy-shaped readback on typed report must reject
  for (const [label, extraChecks, readbackImpl, expectedReason] of [
    [
      "string-state-code-ref",
      [
        {
          role: "reference",
          table: "sources",
          id: "22222222-3333-4444-8555-666666666666",
          version: "00.00.001",
          exact_version: "00.00.001",
          row_index: 0,
          status: "ok",
          remote_state_code: "0",
          remote_user_id: "other-user",
        },
      ],
      () => matchingReadback,
      "remote_readback_state_code_mismatch",
    ],
    [
      "reference-exact-version-mismatch",
      [
        {
          role: "reference",
          table: "sources",
          id: "22222222-3333-4444-8555-666666666666",
          version: "00.00.001",
          exact_version: "00.00.002",
          latest_version: "00.00.002",
          row_index: 0,
          status: "ok",
          remote_state_code: 100,
          remote_user_id: null,
        },
      ],
      () => matchingReadback,
      "reference_verification_invalid",
    ],
    [
      "foreign-ref-missing-state",
      [
        {
          role: "reference",
          table: "sources",
          id: "22222222-3333-4444-8555-666666666666",
          version: "00.00.001",
          row_index: 0,
          status: "ok",
          remote_user_id: "other-user",
        },
      ],
      () => matchingReadback,
      "reference_verification_invalid",
    ],
    [
      "foreign-extra-root",
      [
        {
          role: "root",
          table: "flows",
          id: "99999999-9999-4999-8999-999999999999",
          version: "00.00.001",
          exact_version: "00.00.001",
          row_index: 0,
          status: "ok",
          remote_state_code: 0,
          remote_user_id: "other-user",
        },
      ],
      () => matchingReadback,
      "remote_readback_identity_mismatch",
    ],
    [
      "typed-report-legacy-readback",
      [],
      () => ({ ok: true, payload: remote }),
      "typed_readback_envelope_unverified",
    ],
  ] as const) {
    writeJsonLines(checksPath, [
      {
        role: "root",
        table: "flows",
        id,
        version: "00.00.001",
        exact_version: "00.00.001",
        row_index: 0,
        status: "payload_mismatch",
        path: "/flowDataSet#readback",
        local_payload_sha256: canonicalPayloadSha256(local),
        remote_payload_sha256: canonicalPayloadSha256(remote),
        remote_user_id: "user-1",
        remote_state_code: 0,
      },
      ...extraChecks,
    ]);
    const res = acceptTraceHashOnlyRemoteVerificationMismatch({
      verifyReportPath: reportPath,
      outDir: path.join(root, label),
      repoRoot: root,
      runCliGet: readbackImpl,
    });
    assert.equal(res.accepted, false, label);
    assert.equal(res.reason, expectedReason, label);
  }

  // Two input rows where row 1 only has a non-#readback stub (or no check at all) must reject
  const twoRowsPath = path.join(root, "two-flows.cleaned.jsonl");
  const secondFlow = flowPayload("second-hash");
  const secondId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
  secondFlow.flowDataSet.flowInformation.dataSetInformation["common:UUID"] = secondId;
  writeJsonLines(twoRowsPath, [local, secondFlow]);
  const twoRowsSha = createHash("sha256").update(fs.readFileSync(twoRowsPath)).digest("hex");
  writeJsonLines(checksPath, [
    {
      role: "root",
      table: "flows",
      id,
      version: "00.00.001",
      exact_version: "00.00.001",
      row_index: 0,
      status: "payload_mismatch",
      path: "/flowDataSet#readback",
      local_payload_sha256: canonicalPayloadSha256(local),
      remote_payload_sha256: canonicalPayloadSha256(remote),
      remote_user_id: "user-1",
      remote_state_code: 0,
    },
    {
      role: "root",
      table: "flows",
      id: secondId,
      version: "00.00.001",
      exact_version: "00.00.001",
      latest_version: "00.00.001",
      row_index: 1,
      status: "ok",
      remote_user_id: "user-1",
      remote_state_code: 0,
    },
  ]);
  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: twoRowsPath,
    input_sha256: twoRowsSha,
    compare_root_payload: true,
    counts: { rows: 2, blockers: 1, root_readback_checks: 2, root_payload_mismatches: 1 },
    blockers: [
      {
        code: "payload_mismatch",
        role: "root",
        table: "flows",
        id,
        version: "00.00.001",
        row_index: 0,
        path: "/flowDataSet#readback",
      },
    ],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const missingRootRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "missing-root"),
    repoRoot: root,
    runCliGet: () => matchingReadback,
  });
  assert.equal(missingRootRes.accepted, false);
  assert.equal(missingRootRes.reason, "incomplete_root_check_coverage");

  // Contradictory root_readback_checks or root_payload_mismatches counts must reject
  writeJsonLines(checksPath, [
    {
      role: "root",
      table: "flows",
      id,
      version: "00.00.001",
      exact_version: "00.00.001",
      row_index: 0,
      status: "payload_mismatch",
      path: "/flowDataSet#readback",
      local_payload_sha256: canonicalPayloadSha256(local),
      remote_payload_sha256: canonicalPayloadSha256(remote),
      remote_user_id: "user-1",
      remote_state_code: 0,
    },
    {
      role: "root",
      table: "flows",
      id: secondId,
      version: "00.00.001",
      exact_version: "00.00.001",
      row_index: 1,
      status: "ok",
      path: "/flowDataSet#readback",
      local_payload_sha256: canonicalPayloadSha256(secondFlow),
      remote_payload_sha256: canonicalPayloadSha256(secondFlow),
      remote_user_id: "user-1",
      remote_state_code: 0,
    },
  ]);
  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: twoRowsPath,
    input_sha256: twoRowsSha,
    compare_root_payload: true,
    counts: { rows: 2, blockers: 1, root_readback_checks: 99, root_payload_mismatches: 1 },
    blockers: [
      {
        code: "payload_mismatch",
        role: "root",
        table: "flows",
        id,
        version: "00.00.001",
        row_index: 0,
        path: "/flowDataSet#readback",
      },
    ],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const badCountsRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "bad-counts"),
    repoRoot: root,
    runCliGet: () => matchingReadback,
  });
  assert.equal(badCountsRes.accepted, false);
  assert.equal(badCountsRes.reason, "verify_report_counts_mismatch");

  // Unverified row 1 pre-stamped with foundry_verification_mode and all-zero hashes MUST reject
  writeJsonLines(checksPath, [
    {
      role: "root",
      table: "flows",
      id,
      version: "00.00.001",
      exact_version: "00.00.001",
      row_index: 0,
      status: "payload_mismatch",
      path: "/flowDataSet#readback",
      local_payload_sha256: canonicalPayloadSha256(local),
      remote_payload_sha256: canonicalPayloadSha256(remote),
      remote_user_id: "user-1",
      remote_state_code: 0,
    },
    {
      role: "root",
      table: "flows",
      id: secondId,
      version: "00.00.001",
      exact_version: "00.00.001",
      row_index: 1,
      status: "ok",
      path: "/flowDataSet#readback",
      foundry_verification_mode: "accepted_normalized_payload",
      local_payload_sha256: "0".repeat(64),
      remote_payload_sha256: "0".repeat(64),
      remote_user_id: "user-1",
      remote_state_code: 0,
    },
  ]);
  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: twoRowsPath,
    input_sha256: twoRowsSha,
    compare_root_payload: true,
    counts: { rows: 2, blockers: 1, root_readback_checks: 2, root_payload_mismatches: 1 },
    blockers: [
      {
        code: "payload_mismatch",
        role: "root",
        table: "flows",
        id,
        version: "00.00.001",
        row_index: 0,
        path: "/flowDataSet#readback",
      },
    ],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const forgedModeRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "forged-mode"),
    repoRoot: root,
    runCliGet: () => matchingReadback,
  });
  assert.equal(forgedModeRes.accepted, false);
  assert.equal(forgedModeRes.reason, "payload_mismatch_readback_hash_drift");

  // Stripped verification schema paired with typed fresh readback MUST reject
  writeJson(reportPath, {
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: inputPath,
    counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
    blockers: [
      {
        code: "payload_mismatch",
        role: "root",
        table: "flows",
        id,
        version: "00.00.001",
        row_index: 0,
        path: "/flowDataSet#readback",
      },
    ],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  writeJsonLines(checksPath, [
    {
      role: "root",
      table: "flows",
      id,
      version: "00.00.001",
      exact_version: "00.00.001",
      row_index: 0,
      status: "payload_mismatch",
      path: "/flowDataSet#readback",
      local_payload_sha256: canonicalPayloadSha256(local),
      remote_payload_sha256: canonicalPayloadSha256(remote),
      remote_user_id: "user-1",
      remote_state_code: 0,
    },
  ]);
  const strippedSchemaTypedReadback = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "stripped-schema-typed"),
    repoRoot: root,
    runCliGet: () => matchingReadback,
  });
  assert.equal(strippedSchemaTypedReadback.accepted, false);
  assert.equal(strippedSchemaTypedReadback.reason, "typed_verify_schema_required");

  // Inline checks conflicting with disk checks MUST reject
  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: inputPath,
    input_sha256: realInputSha,
    counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
    checks: [{ role: "reference", status: "missing_dataset" }],
    blockers: [
      {
        code: "payload_mismatch",
        role: "root",
        table: "flows",
        id,
        version: "00.00.001",
        row_index: 0,
        path: "/flowDataSet#readback",
      },
    ],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const inlineConflictRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "inline-conflict"),
    repoRoot: root,
    runCliGet: () => matchingReadback,
  });
  assert.equal(inlineConflictRes.accepted, false);
  assert.equal(inlineConflictRes.reason, "verify_checks_conflict");

  // Round 8 P1-5 & P2-2: typed accepted diff requires root lookup + latest_version freshness + complete refs,
  // reconciles declared files.blockers, and omits stale inline checks in emitted report
  const refSourceId = "22222222-3333-4444-8555-666666666666";
  const flowWithRef = (traceHash: string) => ({
    flowDataSet: {
      ...flowPayload(traceHash).flowDataSet,
      administrativeInformation: {
        dataEntryBy: {
          "common:referenceToDataSetFormat": {
            "@type": "source data set",
            "@refObjectId": refSourceId,
            "@version": "03.00.003",
          },
        },
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  });
  const localRef = flowWithRef("1".repeat(64));
  const remoteRef = flowWithRef("2".repeat(64));
  const refInputPath = path.join(root, "ref-flow.cleaned.jsonl");
  writeJsonLines(refInputPath, [localRef]);
  const refInputSha = createHash("sha256").update(fs.readFileSync(refInputPath)).digest("hex");
  const fullTypedChecks = [
    {
      role: "root",
      table: "flows",
      id,
      version: "00.00.001",
      path: "/flowDataSet",
      status: "ok",
      exact_version: "00.00.001",
      latest_version: "00.00.001",
      row_index: 0,
      remote_user_id: "user-1",
      remote_state_code: 0,
    },
    {
      role: "root",
      table: "flows",
      id,
      version: "00.00.001",
      path: "/flowDataSet#readback",
      status: "payload_mismatch",
      exact_version: "00.00.001",
      row_index: 0,
      local_payload_sha256: canonicalPayloadSha256(localRef),
      remote_payload_sha256: canonicalPayloadSha256(remoteRef),
      remote_user_id: "user-1",
      remote_state_code: 0,
    },
    {
      role: "reference",
      table: "sources",
      id: refSourceId,
      version: "03.00.003",
      path: "/flowDataSet/administrativeInformation/dataEntryBy/common:referenceToDataSetFormat",
      status: "ok",
      exact_version: "03.00.003",
      latest_version: "03.00.003",
      row_index: 0,
      remote_user_id: null,
      remote_state_code: 100,
    },
  ];
  const refReadback = {
    ok: true,
    payload: remoteRef,
    typed_v4: true,
    environment: "https://project-a.supabase.co",
    subject: { type: "flow", id, version: "00.00.001", owner: "user-1", stateCode: 0 },
  };
  writeJsonLines(checksPath, fullTypedChecks);
  writeJsonLines(blockersPath, [primaryBlocker]);
  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: refInputPath,
    input_sha256: refInputSha,
    compare_root_payload: true,
    counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
    checks: fullTypedChecks,
    blockers: [primaryBlocker],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const acceptedTyped = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "accepted-typed-inline"),
    repoRoot: root,
    runCliGet: () => refReadback,
  });
  assert.equal(acceptedTyped.accepted, true);
  const emittedReport = JSON.parse(fs.readFileSync(acceptedTyped.verifyReportPath, "utf8"));
  assert.equal("checks" in emittedReport, false, "must omit stale inline checks on rewrite");
  assert.deepEqual(emittedReport.counts.by_status, { ok: 3 });
  const reread = readRemoteVerifyCheckRows(root, emittedReport);
  assert.equal(reread.readable, true);
  assert.equal(reread.conflict, false);

  // Round 9 P1-5 & P1-6: missing original environment and older latest_version (< exact_version) must reject
  writeJsonLines(checksPath, fullTypedChecks);
  writeJsonLines(blockersPath, [primaryBlocker]);
  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    input_path: refInputPath,
    input_sha256: refInputSha,
    compare_root_payload: true,
    counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
    blockers: [primaryBlocker],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const missingOrigEnvRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "missing-orig-env"),
    repoRoot: root,
    expectedEnvironment: "https://project-a.supabase.co",
    runCliGet: () => refReadback,
  });
  assert.equal(missingOrigEnvRes.accepted, false);
  assert.equal(missingOrigEnvRes.reason, "remote_readback_environment_mismatch");

  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: refInputPath,
    input_sha256: refInputSha,
    compare_root_payload: true,
    counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
    blockers: [primaryBlocker],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  writeJsonLines(checksPath, [
    {
      ...fullTypedChecks[0],
      version: "00.00.002",
      exact_version: "00.00.002",
      latest_version: "00.00.001",
    },
    { ...fullTypedChecks[1], version: "00.00.002", exact_version: "00.00.002" },
    fullTypedChecks[2],
  ]);
  const v2Local = structuredClone(localRef);
  v2Local.flowDataSet.administrativeInformation.publicationAndOwnership["common:dataSetVersion"] =
    "00.00.002";
  const v2Remote = structuredClone(remoteRef);
  v2Remote.flowDataSet.administrativeInformation.publicationAndOwnership["common:dataSetVersion"] =
    "00.00.002";
  const v2InputPath = path.join(root, "ref-flow-v2.jsonl");
  writeJsonLines(v2InputPath, [v2Local]);
  const v2InputSha = createHash("sha256").update(fs.readFileSync(v2InputPath)).digest("hex");
  const v2Blocker = { ...primaryBlocker, version: "00.00.002" };
  writeJsonLines(blockersPath, [v2Blocker]);
  writeJsonLines(checksPath, [
    {
      ...fullTypedChecks[0],
      version: "00.00.002",
      exact_version: "00.00.002",
      latest_version: "00.00.001",
    },
    {
      ...fullTypedChecks[1],
      version: "00.00.002",
      exact_version: "00.00.002",
      local_payload_sha256: canonicalPayloadSha256(v2Local),
      remote_payload_sha256: canonicalPayloadSha256(v2Remote),
    },
    fullTypedChecks[2],
  ]);
  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: v2InputPath,
    input_sha256: v2InputSha,
    compare_root_payload: true,
    counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
    blockers: [v2Blocker],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const olderLatestRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "older-latest-typed"),
    repoRoot: root,
    runCliGet: () => ({
      ...refReadback,
      payload: v2Remote,
      subject: { ...refReadback.subject, version: "00.00.002" },
    }),
  });
  assert.equal(olderLatestRes.accepted, false);
  assert.equal(olderLatestRes.reason, "remote_readback_version_outdated");
  writeJsonLines(blockersPath, [primaryBlocker]);

  // Removing reference check from typed report must reject
  writeJsonLines(checksPath, fullTypedChecks.slice(0, 2));
  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: refInputPath,
    input_sha256: refInputSha,
    compare_root_payload: true,
    counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
    blockers: [primaryBlocker],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const missingRefRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "missing-ref-typed"),
    repoRoot: root,
    runCliGet: () => refReadback,
  });
  assert.equal(missingRefRes.accepted, false);
  assert.equal(missingRefRes.reason, "reference_verification_invalid");

  // Removing non-#readback root lookup check must reject
  writeJsonLines(checksPath, [fullTypedChecks[1], fullTypedChecks[2]]);
  const missingLookupRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "missing-lookup-typed"),
    repoRoot: root,
    runCliGet: () => refReadback,
  });
  assert.equal(missingLookupRes.accepted, false);
  assert.equal(missingLookupRes.reason, "incomplete_root_check_coverage");

  // Outdated root lookup (latest_version > version) must reject
  writeJsonLines(checksPath, [
    { ...fullTypedChecks[0], latest_version: "00.00.002" },
    fullTypedChecks[1],
    fullTypedChecks[2],
  ]);
  const staleRootRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "stale-root-typed"),
    repoRoot: root,
    runCliGet: () => refReadback,
  });
  assert.equal(staleRootRes.accepted, false);
  assert.equal(staleRootRes.reason, "remote_readback_version_outdated");

  // Declared empty or missing files.blockers on typed report must reject
  writeJsonLines(checksPath, fullTypedChecks);
  writeJsonLines(blockersPath, []);
  const emptyBlockersRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "empty-blockers-typed"),
    repoRoot: root,
    runCliGet: () => refReadback,
  });
  assert.equal(emptyBlockersRes.accepted, false);
  assert.equal(emptyBlockersRes.reason, "verify_report_counts_mismatch");

  fs.rmSync(blockersPath, { force: true });
  const missingBlockersRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "missing-blockers-typed"),
    repoRoot: root,
    runCliGet: () => refReadback,
  });
  assert.equal(missingBlockersRes.accepted, false);
  assert.equal(missingBlockersRes.reason, "verify_blockers_missing");

  // Failing role:"reference" sharing the accepted root's key/path MUST NOT be promoted to status:"ok"
  writeJsonLines(blockersPath, [primaryBlocker]);
  writeJsonLines(checksPath, [
    ...fullTypedChecks,
    {
      ...fullTypedChecks[1],
      role: "reference",
      status: "missing_dataset",
      latest_version: "00.00.001",
    },
  ]);
  const sharedKeyRefRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "shared-key-ref"),
    repoRoot: root,
    runCliGet: () => refReadback,
  });
  assert.equal(sharedKeyRefRes.accepted, false);
  assert.equal(sharedKeyRefRes.reason, "non_accepted_checks_remain");

  // Duplicate payload_mismatch blocker with root lookup path MUST NOT clear a failed root lookup check
  const lookupFailedBlocker = { ...primaryBlocker, path: "/flowDataSet" };
  writeJsonLines(blockersPath, [primaryBlocker, lookupFailedBlocker]);
  writeJsonLines(checksPath, [
    { ...fullTypedChecks[0], status: "version_outdated" },
    fullTypedChecks[1],
    fullTypedChecks[2],
  ]);
  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: refInputPath,
    input_sha256: refInputSha,
    compare_root_payload: true,
    counts: { rows: 1, blockers: 2, root_readback_checks: 1, root_payload_mismatches: 2 },
    blockers: [primaryBlocker, lookupFailedBlocker],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const dupLookupRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "dup-lookup-blocker"),
    repoRoot: root,
    runCliGet: () => refReadback,
  });
  assert.equal(dupLookupRes.accepted, false);
  assert.equal(dupLookupRes.reason, "payload_mismatch_check_missing");

  // Readback check with contradictory latest_version MUST reject
  writeJsonLines(blockersPath, [primaryBlocker]);
  writeJsonLines(checksPath, [
    fullTypedChecks[0],
    { ...fullTypedChecks[1], latest_version: "00.00.002" },
    fullTypedChecks[2],
  ]);
  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: refInputPath,
    input_sha256: refInputSha,
    compare_root_payload: true,
    counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
    blockers: [primaryBlocker],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const badReadbackLatestRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "bad-readback-latest"),
    repoRoot: root,
    runCliGet: () => refReadback,
  });
  assert.equal(badReadbackLatestRes.accepted, false);
  assert.equal(badReadbackLatestRes.reason, "remote_readback_version_outdated");

  // Null row_index MUST NOT coerce via Number(null) === 0
  const nullIndexBlocker = { ...primaryBlocker, row_index: null };
  writeJsonLines(blockersPath, [nullIndexBlocker]);
  writeJsonLines(checksPath, fullTypedChecks);
  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    environment: "https://project-a.supabase.co",
    input_path: refInputPath,
    input_sha256: refInputSha,
    counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
    blockers: [nullIndexBlocker],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const nullIdxRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "null-row-index"),
    repoRoot: root,
    runCliGet: () => refReadback,
  });
  assert.equal(nullIdxRes.accepted, false);
  assert.equal(nullIdxRes.reason, "payload_mismatch_row_index_missing");
});

test("trace-hash normalization restricts location/shape, rejects identical originals, redacts secrets, and closes out wrapped rows", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-accepted-diff-r12-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // P1-6: misplaced summary outside common:other, non-hex traceHash, wrong @status, or extra smuggled key must NOT strip
  const misplaced = {
    flowDataSet: {
      flowInformation: {
        dataSetInformation: {
          "common:UUID": "8be4cf81-079c-5a30-a353-fdc219cce43b",
          "tiangongfoundry:importTraceSummary": {
            "@status": "externalized_before_remote_write",
            traceHash: "a".repeat(64),
          },
        },
      },
    },
  };
  assert.deepEqual(normalizeAllowedTraceHashDifference(misplaced).removed_paths, []);

  for (const badSummary of [
    { "@status": "externalized_before_remote_write", traceHash: "not-hex-64" },
    { "@status": "externalized_before_remote_write", traceHash: { nested: "secret" } },
    { "@status": "other_status", traceHash: "a".repeat(64) },
    { "@status": "externalized_before_remote_write", traceHash: "a".repeat(64), smuggled: 1 },
  ]) {
    const doc = {
      flowDataSet: {
        flowInformation: {
          dataSetInformation: {
            "common:UUID": "8be4cf81-079c-5a30-a353-fdc219cce43b",
            "common:other": { "tiangongfoundry:importTraceSummary": badSummary },
          },
        },
      },
    };
    assert.deepEqual(normalizeAllowedTraceHashDifference(doc).removed_paths, []);
  }

  // Identical original payloads or mismatched removed_paths must be rejected
  const id = "8be4cf81-079c-5a30-a353-fdc219cce43b";
  const local = flowPayload(LOCAL_TRACE_HASH);
  const remote = flowPayload(REMOTE_TRACE_HASH);
  const inputPath = path.join(root, "wrapped-flows.jsonl");
  writeJsonLines(inputPath, [{ id, version: "00.00.001", json: local }]);
  const verifyOut = path.join(root, "post-write-verify", "outputs");
  const reportPath = path.join(verifyOut, "remote-verification-report.json");
  const checksPath = path.join(verifyOut, "remote-verification.jsonl");
  const blockersPath = path.join(verifyOut, "blockers.jsonl");
  const blocker = {
    code: "payload_mismatch",
    role: "root",
    table: "flows",
    id,
    version: "00.00.001",
    row_index: 0,
    path: "/flowDataSet#readback",
  };
  writeJsonLines(checksPath, [
    {
      role: "root",
      table: "flows",
      id,
      version: "00.00.001",
      row_index: 0,
      status: "payload_mismatch",
      path: "/flowDataSet#readback",
      local_payload_sha256: canonicalPayloadSha256(local),
      remote_payload_sha256: canonicalPayloadSha256(local),
      remote_user_id: "user-1",
      remote_state_code: 0,
    },
  ]);
  writeJsonLines(blockersPath, [blocker]);
  writeJson(reportPath, {
    status: "blocked_remote_verification",
    input_path: inputPath,
    counts: {
      rows: 1,
      checked: 1,
      blockers: 1,
      root_readback_checks: 1,
      root_payload_mismatches: 1,
      by_status: { ok: 0, payload_mismatch: 1 },
    },
    blockers: [blocker],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const identicalRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "identical"),
    repoRoot: root,
    runCliGet: () => ({ ok: true, payload: local, command: "fake flow get" }),
  });
  assert.equal(identicalRes.accepted, false);
  assert.equal(identicalRes.reason, "trace_hash_difference_not_present");

  // P2-10: non-array blockers or coerced string/null counts rejected
  writeJson(reportPath, {
    status: "blocked_remote_verification",
    input_path: inputPath,
    counts: { rows: "1", blockers: 1, root_payload_mismatches: 1 },
    blockers: [blocker],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const coercedCountRes = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "coerced-counts"),
    repoRoot: root,
    runCliGet: () => ({ ok: true, payload: remote, command: "fake flow get" }),
  });
  assert.equal(coercedCountRes.accepted, false);
  assert.equal(coercedCountRes.reason, "verify_report_counts_mismatch");

  // P2-9: wrapped row accepted-diff succeeds all the way through actual Dev-CLI dataset-post-write-closeout
  const wrappedBytes = fs.readFileSync(inputPath);
  const wrappedFact = {
    path: path.relative(root, inputPath),
    bytes: wrappedBytes.byteLength,
    sha256: createHash("sha256").update(wrappedBytes).digest("hex"),
  };
  writeJsonLines(checksPath, [
    {
      role: "root",
      table: "flows",
      id,
      version: "00.00.001",
      row_index: 0,
      status: "ok",
      path: "/flowDataSet",
      exact_version: "00.00.001",
      latest_version: "00.00.001",
      remote_user_id: "user-1",
      remote_state_code: 0,
    },
    {
      role: "root",
      table: "flows",
      id,
      version: "00.00.001",
      row_index: 0,
      status: "payload_mismatch",
      path: "/flowDataSet#readback",
      exact_version: "00.00.001",
      local_payload_sha256: canonicalPayloadSha256(local),
      remote_payload_sha256: canonicalPayloadSha256(remote),
      remote_user_id: "user-1",
      remote_state_code: 0,
    },
  ]);
  writeJson(reportPath, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    status: "blocked_remote_verification",
    environment: "https://fixture.supabase.co",
    target_user_id: "user-1",
    state_code: 0,
    compare_root_payload: true,
    input_path: inputPath,
    input_sha256: wrappedFact.sha256,
    counts: {
      rows: 1,
      checked: 2,
      blockers: 1,
      root_readback_checks: 1,
      root_payload_mismatches: 1,
      by_status: { ok: 1, payload_mismatch: 1 },
    },
    blockers: [blocker],
    files: { report: reportPath, checks: checksPath, blockers: blockersPath },
  });
  const acceptedWrapped = acceptTraceHashOnlyRemoteVerificationMismatch({
    verifyReportPath: reportPath,
    outDir: path.join(root, "wrapped-accept"),
    repoRoot: root,
    expectedEnvironment: "https://fixture.supabase.co",
    expectedUserId: "user-1",
    expectedStateCode: 0,
    runCliGet: () => ({
      ok: true,
      payload: remote,
      environment: "https://fixture.supabase.co",
      subject: { type: "flow", id, version: "00.00.001", owner: "user-1", stateCode: 0 },
      command: "fake flow get",
    }),
  });
  assert.equal(acceptedWrapped.accepted, true);
  const handoffPath = path.join(root, "handoff.json");
  const commitPath = path.join(root, "commit-report.json");
  const commitSuccessPath = path.join(root, "commit-success.json");
  const finalizePath = path.join(root, "finalize-report.json");
  const manifestPath = path.join(root, "mutation-manifest.json");
  writeJson(finalizePath, {
    status: "ready_for_remote_write",
    dataset_type: "flow",
    profile: "generic",
    files: { final_rows: inputPath, mutation_manifest: manifestPath },
  });
  writeJson(manifestPath, {
    status: "ready_for_remote_write",
    dataset_type: "flow",
    profile: "generic",
    rows_file: inputPath,
    files: { final_rows: inputPath },
  });
  writeJson(commitSuccessPath, [{ id, version: "00.00.001", status: "inserted" }]);
  writeJson(handoffPath, {
    status: "ready_for_explicit_commit",
    dataset_type: "flow",
    profile: "generic",
    account_mode: "ordinary",
    target_user_id: "user-1",
    verified_project_ref: "fixture",
    expected_state_code: "0",
    finalize_report: finalizePath,
    mutation_manifest: manifestPath,
    final_rows_file: inputPath,
    final_rows_artifact: wrappedFact,
    files: { final_rows: inputPath },
  });
  writeJson(commitPath, {
    status: "completed",
    mode: "commit",
    commit: true,
    dry_run: false,
    input_path: inputPath,
    counts: { selected: 1, executed: 1, success_count: 1, failed: 0 },
    files: { success_list: commitSuccessPath },
  });
  const app = createFoundryApplication({ repoRoot: root });
  const prevEnv = {
    FOUNDRY_VERIFIED_PROJECT_REF: process.env.FOUNDRY_VERIFIED_PROJECT_REF,
    TIANGONG_LCA_API_BASE_URL: process.env.TIANGONG_LCA_API_BASE_URL,
  };
  process.env.FOUNDRY_VERIFIED_PROJECT_REF = "fixture";
  process.env.TIANGONG_LCA_API_BASE_URL = "https://fixture.supabase.co";
  let closeout: Record<string, unknown>;
  try {
    closeout = (await app.execute("dataset-post-write-closeout", {
      handoffPlan: handoffPath,
      commitReport: commitPath,
      postWriteVerifyReport: acceptedWrapped.verifyReportPath,
      outDir: path.join(root, "wrapped-closeout"),
    })) as Record<string, unknown>;
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  assert.equal(closeout.status, "completed", JSON.stringify(closeout));

  // Wrapped row with outer/embedded identity mismatch fails closeout
  const badWrappedInput = path.join(root, "bad-wrapped-flows.jsonl");
  writeJsonLines(badWrappedInput, [
    { id: "00000000-0000-4000-8000-000000000000", version: "00.00.001", json: local },
  ]);
  const badHandoffPath = path.join(root, "bad-handoff.json");
  writeJson(badHandoffPath, {
    status: "ready_for_explicit_commit",
    dataset_type: "flow",
    profile: "generic",
    account_mode: "ordinary",
    target_user_id: "user-1",
    expected_state_code: "0",
    final_rows_file: badWrappedInput,
    files: { final_rows: badWrappedInput },
  });
  const badCommitPath = path.join(root, "bad-commit.json");
  writeJson(badCommitPath, {
    status: "completed",
    mode: "commit",
    commit: true,
    input_path: badWrappedInput,
    counts: { selected: 1, executed: 1, success_count: 1, failed: 0 },
  });
  const badCloseout = (await app.execute("dataset-post-write-closeout", {
    handoffPlan: badHandoffPath,
    commitReport: badCommitPath,
    postWriteVerifyReport: acceptedWrapped.verifyReportPath,
    outDir: path.join(root, "bad-wrapped-closeout"),
  })) as Record<string, unknown>;
  assert.equal(badCloseout.status, "blocked");
  assert.ok(
    (badCloseout.blockers as Array<{ code: string }>).some(
      (b) => b.code === "intended_root_identity_missing",
    ),
  );

  // Round 13 P2-9 & P2-10: status, compare_root_payload, malformed owner/state, wrapper dataset_id/flow_id/dataset_version, and closeout strict counters
  for (const [label, override, expectedReason] of [
    [
      "non-blocked-status",
      { status: "passed_remote_verification" },
      "verify_report_has_no_blocked_payload_mismatches",
    ],
    [
      "missing-compare-root-payload",
      {
        schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
        environment: "https://project-a.supabase.co",
        input_sha256: wrappedFact.sha256,
        compare_root_payload: false,
      },
      "verify_report_compare_root_payload_required",
    ],
    ["malformed-state-code", { state_code: "0" }, "remote_readback_state_code_mismatch"],
    ["blank-target-user", { target_user_id: "   " }, "remote_readback_owner_mismatch"],
    ["missing-counts", { counts: null }, "verify_report_counts_mismatch"],
  ] as const) {
    const strictReport = path.join(root, `strict-${label}.json`);
    writeJson(strictReport, {
      status: "blocked_remote_verification",
      input_path: inputPath,
      counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
      blockers: [blocker],
      files: { report: strictReport, checks: checksPath, blockers: blockersPath },
      ...override,
    });
    const r = acceptTraceHashOnlyRemoteVerificationMismatch({
      verifyReportPath: strictReport,
      outDir: path.join(root, `out-${label}`),
      repoRoot: root,
      runCliGet: () => ({
        ok: true,
        payload: remote,
        typed_v4: override.schema !== undefined,
        environment: "https://project-a.supabase.co",
        subject: { type: "flow", id, version: "00.00.001", owner: "user-1", stateCode: 0 },
      }),
    });
    assert.equal(r.accepted, false, label);
    assert.equal(r.reason, expectedReason, label);
  }

  for (const [label, wrappedRow] of [
    ["mismatched-dataset-id", { dataset_id: "00000000-0000-4000-8000-000000000000", json: local }],
    ["mismatched-flow-id", { flow_id: "00000000-0000-4000-8000-000000000000", json: local }],
    ["mismatched-dataset-version", { dataset_version: "99.00.001", json: local }],
  ] as const) {
    const badFile = path.join(root, `bad-${label}.jsonl`);
    writeJsonLines(badFile, [wrappedRow]);
    const badVerify = path.join(root, `bad-verify-${label}.json`);
    writeJson(badVerify, {
      status: "blocked_remote_verification",
      input_path: badFile,
      counts: { rows: 1, blockers: 1, root_readback_checks: 1, root_payload_mismatches: 1 },
      blockers: [blocker],
      files: { report: badVerify, checks: checksPath, blockers: blockersPath },
    });
    const accRes = acceptTraceHashOnlyRemoteVerificationMismatch({
      verifyReportPath: badVerify,
      outDir: path.join(root, `acc-${label}`),
      repoRoot: root,
      runCliGet: () => ({ ok: true, payload: remote }),
    });
    assert.equal(accRes.accepted, false, label);
    assert.equal(accRes.reason, "payload_mismatch_identity_mismatch", label);

    const badClose = (await app.execute("dataset-post-write-closeout", {
      handoffPlan: (() => {
        const p = path.join(root, `hp-${label}.json`);
        writeJson(p, {
          status: "ready_for_explicit_commit",
          dataset_type: "flow",
          profile: "generic",
          account_mode: "ordinary",
          target_user_id: "user-1",
          expected_state_code: "0",
          final_rows_file: badFile,
          files: { final_rows: badFile },
        });
        return p;
      })(),
      commitReport: badCommitPath,
      postWriteVerifyReport: acceptedWrapped.verifyReportPath,
      outDir: path.join(root, `close-${label}`),
    })) as Record<string, unknown>;
    assert.equal(badClose.status, "blocked", label);
    assert.ok(
      (badClose.blockers as Array<{ code: string }>).some(
        (b) => b.code === "intended_root_identity_missing",
      ),
      label,
    );
  }

  // Closeout rejects string-coerced counts and non-array blockers
  const stringCountCommit = path.join(root, "string-count-commit.json");
  writeJson(stringCountCommit, {
    status: "completed",
    mode: "commit",
    commit: true,
    input_path: inputPath,
    counts: { selected: "1", executed: 1, success_count: 1, failed: 0 },
    files: { success_list: commitSuccessPath },
  });
  const stringCountCloseout = (await app.execute("dataset-post-write-closeout", {
    handoffPlan: handoffPath,
    commitReport: stringCountCommit,
    postWriteVerifyReport: acceptedWrapped.verifyReportPath,
    outDir: path.join(root, "string-count-closeout"),
  })) as Record<string, unknown>;
  assert.equal(stringCountCloseout.status, "blocked");
  assert.ok(
    (stringCountCloseout.blockers as Array<{ code: string }>).some(
      (b) => b.code === "commit_report_selected_count_incomplete",
    ),
  );
});

test("foreign or RLS-hidden state-0 missing_dataset cannot be accepted by any caller", () => {
  assert.equal("acceptTrustedExternalReferenceMissingDataset" in acceptedDiffModule, false);

  const batchSource = fs.readFileSync(
    path.join(repoRoot, "src/commands/bafu-batch-import-run.ts"),
    "utf8",
  );
  const worldsteelSource = fs.readFileSync(
    path.join(repoRoot, "src/commands/worldsteel-batch-import-run.ts"),
    "utf8",
  );
  for (const source of [batchSource, worldsteelSource]) {
    assert.doesNotMatch(source, /acceptTrustedExternalReferenceMissingDataset/u);
    assert.doesNotMatch(source, /trustedExternalReferenceFlows/u);
    assert.doesNotMatch(source, /accepted_trusted_reference/u);
    assert.doesNotMatch(source, /3c4b0e5d-6500-4ada-9a2c-58e43ac96500/u);
  }
});
