import fs from "node:fs";
import path from "node:path";
import type { FoundryCommandSpec } from "@tiangong-lca/cli/command-spec";
import { detectDatasetType } from "../import-curation/internal/dataset-payload.ts";
import { readRows } from "../import-curation/internal/runtime-io.ts";
import {
  compareCanonicalDatasetVersions,
  isEmptyDeclaredBlockersFile,
  parseHttpOrigin,
  readRemoteVerifyCheckRows,
  strictNonNegativeInt,
  unwrapStrictDatasetRow,
} from "../import-curation/internal/workflow-evidence-primitives.ts";
import { canonicalPayloadSha256, validateUniqueRootReadbacks } from "../post-write-root-proof.ts";
import {
  DATASET_TABLES,
  isTypedRecord,
  resolveAuthoritativeExpectedOrigin,
  validateTypedV4GetEnvelope,
  type TypedCliJsonRecord,
} from "./typed-cli-v4-envelope.ts";
import {
  isSingleFileFresh,
  resolveSymlinkFreeContainedFile,
  snapshotStageOutputBeforeRun,
  snapshotVerifyReportBeforeRun,
  type VerifyReportSnapshot,
} from "./handoff-report-freshness.ts";
import { resolveEffectiveCommandCwd } from "./typed-cli-v4-guard.ts";
import { safeRealpath } from "./typed-cli-v4-bin-locate.ts";
import {
  TYPED_COMMIT_BOOL_FLAGS,
  TYPED_COMMIT_VALUE_FLAGS,
  TYPED_GET_BOOL_FLAGS,
  TYPED_GET_VALUE_FLAGS,
  TYPED_WRITABLE_CLI_TYPES,
  cliTypeToDetectedType,
  extractOptionValues,
  isCanonicalCliToken,
  loadIntendedRootsFromFile,
  loadValidatedTypedRequest,
  parseStrictTypedFlags,
  resolvePrimaryArtifactFile,
  verifyReadyScopeCommitStageResult,
} from "./typed-cli-v4-ready-commit.ts";

export {
  TYPED_WRITABLE_CLI_TYPES,
  snapshotStageOutputBeforeRun,
  snapshotVerifyReportBeforeRun,
  type VerifyReportSnapshot,
};

export type ExpectedScopeIdentity = {
  datasetType: string;
  id: string;
  version?: string | null;
};

export function validateTypedV4CommitAndGetPair(input: {
  cliType: string;
  commitAction: string;
  commitVerbArgv: readonly string[];
  verifyVerbArgv: readonly string[];
  commitCwd: string;
  rowsFile: string;
  boundRequestArtifact: { path: string; bytes: number; sha256: string } | null;
  resolveArtifactPath: (artifactPath: string) => string | null;
  expectedUser: string | null;
  expectedOrigin: string | null;
  requireAuthoritativeOriginAndActor?: boolean;
}): boolean {
  if (!TYPED_WRITABLE_CLI_TYPES.has(input.cliType)) return false;
  if (input.commitAction !== "create" && input.commitAction !== "save") return false;
  if (!input.boundRequestArtifact) return false;
  const commitFlags = parseStrictTypedFlags(
    input.commitVerbArgv.slice(3),
    TYPED_COMMIT_VALUE_FLAGS,
    TYPED_COMMIT_BOOL_FLAGS,
  );
  const verifyFlags = parseStrictTypedFlags(
    input.verifyVerbArgv.slice(3),
    TYPED_GET_VALUE_FLAGS,
    TYPED_GET_BOOL_FLAGS,
  );
  if (!commitFlags || !verifyFlags) return false;
  if (!commitFlags.bools.has("--json") || !verifyFlags.bools.has("--json")) return false;
  const commitInputs = commitFlags.values.get("--input") ?? [];
  const verifyIds = verifyFlags.values.get("--id") ?? [];
  const verifyVersions = verifyFlags.values.get("--version") ?? [];
  if (commitInputs.length !== 1 || verifyIds.length !== 1 || verifyVersions.length !== 1) {
    return false;
  }
  if (
    !isCanonicalCliToken(input.boundRequestArtifact.path) ||
    input.boundRequestArtifact.path.startsWith("-") ||
    path.basename(input.boundRequestArtifact.path) === "-"
  ) {
    return false;
  }
  const boundReqAbs = input.resolveArtifactPath(input.boundRequestArtifact.path);
  const cliInputAbs = path.resolve(input.commitCwd, commitInputs[0]);
  const cliInputReal = safeRealpath(cliInputAbs);
  const boundReqReal = boundReqAbs ? safeRealpath(boundReqAbs) : null;
  if (
    !boundReqAbs ||
    !cliInputReal ||
    !boundReqReal ||
    cliInputAbs !== path.resolve(boundReqAbs) ||
    cliInputReal !== boundReqReal
  ) {
    return false;
  }
  if (!fs.existsSync(input.rowsFile) || !fs.statSync(input.rowsFile).isFile()) return false;
  const rows = readRows(input.rowsFile);
  if (rows.length !== 1) return false;
  const detectedExpected = cliTypeToDetectedType(input.cliType);
  const strict = unwrapStrictDatasetRow(rows[0], detectedExpected);
  if (!strict.ok || !strict.id || !strict.version) return false;
  if (detectDatasetType(strict.payload) !== detectedExpected) return false;
  if (strict.id !== verifyIds[0] || strict.version !== verifyVersions[0]) return false;
  const reqCheck = loadValidatedTypedRequest({
    requestPath: boundReqReal,
    expectedArtifact: {
      bytes: input.boundRequestArtifact.bytes,
      sha256: input.boundRequestArtifact.sha256,
    },
    action: input.commitAction,
    cliType: input.cliType,
    expectedRow: {
      id: strict.id,
      version: strict.version,
      payloadSha256: canonicalPayloadSha256(strict.payload),
    },
    expectedUser: input.expectedUser,
    expectedOrigin: input.expectedOrigin,
    requireAuthoritativeOriginAndActor: Boolean(input.requireAuthoritativeOriginAndActor),
  });
  return reqCheck.ok;
}

export function validateBoundRowsMatchScope(
  rowsFile: string,
  expectedScope: ExpectedScopeIdentity,
): boolean {
  if (!fs.existsSync(rowsFile) || !fs.statSync(rowsFile).isFile()) return false;
  const rows = readRows(rowsFile);
  if (rows.length === 0) return false;
  const expectedType = cliTypeToDetectedType(expectedScope.datasetType);
  let sawScope = false;
  for (const row of rows) {
    const strict = unwrapStrictDatasetRow(row, expectedType);
    if (!strict.ok || !strict.id || !strict.version) return false;
    if (detectDatasetType(strict.payload) !== expectedType) return false;
    if (strict.id !== expectedScope.id) return false;
    if (expectedScope.version && strict.version !== expectedScope.version) return false;
    sawScope = true;
  }
  return sawScope;
}

export function verifyReadyScopeReadbackEvidence(input: {
  spec: FoundryCommandSpec;
  cwd: string;
  env: NodeJS.ProcessEnv;
  resolveArtifactPath: (artifactPath: string) => string | null;
  stdout: string;
  preRunSnapshot?: VerifyReportSnapshot | null;
  allowUnrecognizedScopeCommands?: boolean;
  expectedScope?: ExpectedScopeIdentity | null;
  expectedStateCode?: number | null;
}): { ok: true } | { ok: false; error: string } {
  const { spec, cwd, env, resolveArtifactPath, stdout } = input;
  const effectiveCwd = resolveEffectiveCommandCwd([spec.executable, ...spec.argv], cwd) ?? cwd;
  const outDirs = extractOptionValues(spec.argv, ["--out-dir"]);
  const hasFinalRows = spec.binding.artifacts.some((a) => a.role === "final_rows");
  const isVerifyRemote = spec.argv.includes("verify-remote");
  const dsIdx = spec.argv.indexOf("dataset");
  const isTypedGet = dsIdx >= 0 && spec.argv[dsIdx + 2] === "get";

  let parsedStdout: TypedCliJsonRecord | null = null;
  const trimmed = stdout.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const value = JSON.parse(trimmed);
      if (isTypedRecord(value)) parsedStdout = value;
    } catch {
      parsedStdout = null;
    }
  }

  if (
    input.allowUnrecognizedScopeCommands &&
    !hasFinalRows &&
    !isVerifyRemote &&
    !isTypedGet &&
    (!outDirs || outDirs.length === 0)
  ) {
    if (
      parsedStdout &&
      (parsedStdout.ok === false ||
        parsedStdout.status === "failed" ||
        parsedStdout.status === "blocked_remote_verification" ||
        (Array.isArray(parsedStdout.blockers) && parsedStdout.blockers.length > 0))
    ) {
      return { ok: false, error: "Verify stage stdout reported failure or blockers." };
    }
    return { ok: true };
  }

  const primary = resolvePrimaryArtifactFile(spec, resolveArtifactPath);
  if (!primary) {
    return { ok: false, error: "Verify command lacks a resolvable primary bound rows artifact." };
  }
  const expectedDatasetType = isTypedGet
    ? cliTypeToDetectedType(spec.argv[dsIdx + 1] ?? "")
    : input.expectedScope?.datasetType
      ? cliTypeToDetectedType(input.expectedScope.datasetType)
      : "";
  const loaded = loadIntendedRootsFromFile(
    primary.filePath,
    primary.expectedSha256,
    expectedDatasetType,
  );
  if (!loaded.ok) return loaded;
  if (input.expectedScope && !validateBoundRowsMatchScope(primary.filePath, input.expectedScope)) {
    return { ok: false, error: "Bound rows artifact does not match the authorized ready scope." };
  }

  if (isTypedGet) {
    const cliType = spec.argv[dsIdx + 1] ?? "";
    const parsedGetFlags = parseStrictTypedFlags(
      spec.argv.slice(dsIdx + 3),
      TYPED_GET_VALUE_FLAGS,
      TYPED_GET_BOOL_FLAGS,
    );
    const idArgs = parsedGetFlags?.values.get("--id") ?? null;
    const verArgs = parsedGetFlags?.values.get("--version") ?? null;
    if (
      !parsedGetFlags ||
      !parsedGetFlags.bools.has("--json") ||
      loaded.intended.length !== 1 ||
      !parsedStdout ||
      !idArgs ||
      idArgs.length !== 1 ||
      !verArgs ||
      verArgs.length !== 1
    ) {
      return {
        ok: false,
        error: "Typed get verify requires strict flags, one bound row, and valid JSON stdout.",
      };
    }
    const row = loaded.intended[0];
    if (
      DATASET_TABLES[cliTypeToDetectedType(cliType)] !== row.table ||
      idArgs[0] !== row.id ||
      verArgs[0] !== row.version
    ) {
      return {
        ok: false,
        error: "Typed get verify arguments do not match the bound row identity.",
      };
    }
    const originRes = resolveAuthoritativeExpectedOrigin({
      verifiedProjectRef: env.FOUNDRY_VERIFIED_PROJECT_REF,
      apiBaseUrl: env.TIANGONG_LCA_API_BASE_URL,
    });
    const verifiedU = (env.FOUNDRY_VERIFIED_USER_ID ?? "").trim();
    const targetU = (env.FOUNDRY_TARGET_USER_ID ?? "").trim();
    if (!verifiedU || !originRes.verifiedOrigin || originRes.conflicts.length > 0) {
      return {
        ok: false,
        error: "Typed get verify requires receipt-verified project origin and verified user id.",
      };
    }
    if (targetU && targetU !== verifiedU) {
      return { ok: false, error: "Conflicting verified/target user id in verify environment." };
    }
    const expectedUser = verifiedU;
    const validated = validateTypedV4GetEnvelope(
      { exitCode: 0, report: parsedStdout },
      {
        cliType,
        expectedId: row.id,
        expectedVersion: row.version,
        expectedOrigin: originRes.origin,
      },
    );
    if (
      validated.kind !== "found" ||
      validated.subject.owner !== expectedUser ||
      validated.subject.stateCode !== 0 ||
      canonicalPayloadSha256(validated.content) !== row.payloadSha256
    ) {
      return {
        ok: false,
        error: "Typed get verify did not prove exact owner, draft state, and payload hash.",
      };
    }
    return { ok: true };
  }

  let report: TypedCliJsonRecord | null = null;
  let canonicalReportDir: string | null = null;
  let canonicalOutDir: string | null = null;
  let canonicalChecksPath: string | null = null;
  const snap = input.preRunSnapshot ?? null;
  if (outDirs && outDirs.length === 1) {
    canonicalOutDir = path.resolve(effectiveCwd, outDirs[0]);
    const reportPath = path.join(canonicalOutDir, "outputs", "remote-verification-report.json");
    canonicalReportDir = path.dirname(reportPath);
    canonicalChecksPath = path.join(canonicalReportDir, "remote-verification.jsonl");
    let outDirIsSymlink = false;
    try {
      outDirIsSymlink = fs.lstatSync(canonicalOutDir).isSymbolicLink();
    } catch {
      outDirIsSymlink = true;
    }
    if (outDirIsSymlink || !resolveSymlinkFreeContainedFile(reportPath, canonicalOutDir)) {
      return {
        ok: false,
        error:
          "Post-write verify did not emit an independent non-symlink remote verification report.",
      };
    }
    const reportSnap = snap?.reportPath
      ? {
          filePath: snap.reportPath,
          existed: snap.existed,
          mtimeMs: snap.mtimeMs,
          ctimeMs: snap.ctimeMs,
          sha256: snap.sha256,
        }
      : null;
    if (!isSingleFileFresh(reportPath, reportSnap)) {
      return { ok: false, error: "Post-write verify report is stale (unchanged from before run)." };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(reportPath, "utf8"));
      if (isTypedRecord(parsed)) report = parsed;
    } catch {
      report = null;
    }
  } else {
    report = parsedStdout;
  }

  if (!report) {
    return {
      ok: false,
      error: "Post-write verify did not emit an independent remote verification report.",
    };
  }

  const reportInput = typeof report.input_path === "string" ? report.input_path : "";
  if (!reportInput || path.resolve(effectiveCwd, reportInput) !== primary.filePath) {
    return { ok: false, error: "Post-write verify report input_path does not match bound rows." };
  }
  if (report.input_sha256 !== undefined && report.input_sha256 !== loaded.inputSha256) {
    return { ok: false, error: "Post-write verify report input_sha256 does not match bound rows." };
  }
  const blockers = Array.isArray(report.blockers) ? report.blockers : null;
  const reportFiles = isTypedRecord(report.files) ? report.files : null;
  const declaredBlockersFile =
    typeof reportFiles?.blockers === "string" && reportFiles.blockers.trim()
      ? reportFiles.blockers.trim()
      : null;
  if (
    canonicalReportDir &&
    canonicalOutDir &&
    declaredBlockersFile &&
    (path.dirname(path.resolve(effectiveCwd, declaredBlockersFile)) !== canonicalReportDir ||
      !resolveSymlinkFreeContainedFile(
        path.resolve(effectiveCwd, declaredBlockersFile),
        canonicalOutDir,
      ))
  ) {
    return {
      ok: false,
      error: "Post-write verify blockers file is symlinked or outside the verify output dir.",
    };
  }
  const declaredChecksFile =
    typeof reportFiles?.checks === "string" && reportFiles.checks.trim()
      ? reportFiles.checks.trim()
      : null;
  if (canonicalChecksPath && canonicalOutDir && declaredChecksFile) {
    const resolvedChecks = path.resolve(effectiveCwd, declaredChecksFile);
    if (
      resolvedChecks !== canonicalChecksPath ||
      !resolveSymlinkFreeContainedFile(canonicalChecksPath, canonicalOutDir)
    ) {
      return {
        ok: false,
        error: "Post-write verify files.checks is symlinked or does not match canonical checks.",
      };
    }
    if (!isSingleFileFresh(canonicalChecksPath, snap?.checks ?? null)) {
      return {
        ok: false,
        error: "Post-write verify checks artifact is missing or stale (unchanged from before run).",
      };
    }
  }
  const counts = isTypedRecord(report.counts) ? report.counts : null;
  if (
    report.status !== "passed_remote_verification" ||
    report.compare_root_payload !== true ||
    !blockers ||
    blockers.length > 0 ||
    (declaredBlockersFile !== null &&
      !isEmptyDeclaredBlockersFile(effectiveCwd, declaredBlockersFile)) ||
    !counts ||
    strictNonNegativeInt(counts.blockers) !== 0 ||
    strictNonNegativeInt(counts.rows) !== loaded.intended.length ||
    strictNonNegativeInt(counts.root_readback_checks) !== loaded.intended.length ||
    strictNonNegativeInt(counts.root_payload_mismatches) !== 0
  ) {
    return { ok: false, error: "Post-write verify report failed status, mode, or count proof." };
  }

  const originRes = resolveAuthoritativeExpectedOrigin({
    verifiedProjectRef: env.FOUNDRY_VERIFIED_PROJECT_REF,
    apiBaseUrl: env.TIANGONG_LCA_API_BASE_URL,
  });
  if (originRes.conflicts.length > 0) {
    return { ok: false, error: "Conflicting authoritative project origin in verify environment." };
  }
  const reportOrigin = parseHttpOrigin(report.environment);
  if (
    (report.environment !== undefined && !reportOrigin) ||
    (originRes.origin && reportOrigin && originRes.origin !== reportOrigin) ||
    (originRes.origin &&
      report.schema === "tiangong-foundry.typed-cli-v4-remote-verify.v1" &&
      !reportOrigin)
  ) {
    return {
      ok: false,
      error: "Post-write verify report environment disagrees with target project.",
    };
  }

  const checksRead = readRemoteVerifyCheckRows(effectiveCwd, report);
  if (
    !checksRead.readable ||
    checksRead.conflict ||
    checksRead.rows.length === 0 ||
    checksRead.rows.some((c) => c.status !== "ok")
  ) {
    return {
      ok: false,
      error: "Post-write verify checks are missing, conflicting, or contain non-ok entries.",
    };
  }

  const userArgs = extractOptionValues(spec.argv, ["--target-user-id"]);
  const stateArgs = extractOptionValues(spec.argv, ["--state-code"]);
  if (userArgs === null || userArgs.length > 1 || stateArgs === null || stateArgs.length > 1) {
    return {
      ok: false,
      error: "Post-write verify has ambiguous or malformed account/state flags.",
    };
  }
  const verifiedEnvUser = (env.FOUNDRY_VERIFIED_USER_ID ?? "").trim();
  const targetEnvUser = (env.FOUNDRY_TARGET_USER_ID ?? "").trim();
  const argUser = (userArgs[0] ?? "").trim();
  const userSet = new Set([verifiedEnvUser, targetEnvUser, argUser].filter(Boolean));
  if (!verifiedEnvUser || !originRes.verifiedOrigin || userSet.size > 1) {
    return {
      ok: false,
      error: "Post-write verify requires consistent receipt-verified project and user identity.",
    };
  }
  const targetUserId = verifiedEnvUser;
  const requiredState = input.expectedStateCode ?? 0;
  const stateRaw = stateArgs[0] ?? "";
  const expectedStateCode = /^\d+$/u.test(stateRaw) ? Number(stateRaw) : Number.NaN;
  if (
    !targetUserId ||
    !Number.isInteger(expectedStateCode) ||
    expectedStateCode !== requiredState
  ) {
    return {
      ok: false,
      error: `Post-write verify requires exact target user id and state code ${requiredState}.`,
    };
  }
  if (
    (report.target_user_id !== undefined &&
      (typeof report.target_user_id !== "string" ||
        report.target_user_id.trim() !== targetUserId)) ||
    (report.state_code !== undefined && report.state_code !== expectedStateCode) ||
    (counts.checked !== undefined &&
      strictNonNegativeInt(counts.checked) !== checksRead.rows.length)
  ) {
    return {
      ok: false,
      error: "Post-write verify report target, state, or checked count mismatch.",
    };
  }
  const intendedByIdx = new Map(loaded.intended.map((r) => [r.rowIndex, r]));
  const seenLookups = new Set<number>();
  for (const check of checksRead.rows) {
    if (check.role !== "root") continue;
    const isRb = String(check.path ?? "").endsWith("#readback");
    const idx = check.row_index !== undefined ? strictNonNegativeInt(check.row_index) : null;
    const matched =
      idx !== null
        ? (intendedByIdx.get(idx) ?? null)
        : (loaded.intended.find(
            (r) => r.table === check.table && r.id === check.id && r.version === check.version,
          ) ?? null);
    if (
      !matched ||
      matched.table !== check.table ||
      matched.id !== check.id ||
      matched.version !== check.version
    ) {
      return {
        ok: false,
        error: "Post-write verify contains unexpected or mismatched root check.",
      };
    }
    if (
      check.exact_version !== undefined &&
      (typeof check.exact_version !== "string" || check.exact_version.trim() !== matched.version)
    ) {
      return { ok: false, error: "Post-write verify root check exact_version mismatch." };
    }
    if (check.latest_version !== undefined && check.latest_version !== null) {
      const delta = compareCanonicalDatasetVersions(
        matched.version,
        typeof check.latest_version === "string" ? check.latest_version.trim() : "",
      );
      if (delta === null || delta < 0) {
        return { ok: false, error: "Post-write verify root check latest_version is outdated." };
      }
    }
    if (!isRb) {
      if (seenLookups.has(matched.rowIndex)) {
        return { ok: false, error: "Post-write verify contains duplicate root lookup check." };
      }
      seenLookups.add(matched.rowIndex);
      if (
        (check.remote_user_id !== undefined && check.remote_user_id !== targetUserId) ||
        (check.remote_state_code !== undefined && check.remote_state_code !== expectedStateCode)
      ) {
        return { ok: false, error: "Post-write verify root lookup owner or state mismatch." };
      }
    }
  }
  const proof = validateUniqueRootReadbacks({
    intended: loaded.intended,
    checks: checksRead.rows,
    targetUserId,
    expectedStateCode,
    allowTraceHashOnlyNormalization: false,
  });
  if (proof.blockers.length > 0 || proof.uniqueReadbackCount !== loaded.intended.length) {
    return {
      ok: false,
      error: `Post-write verify failed exact committed-root proof (${proof.blockers[0]?.code ?? "incomplete"}).`,
    };
  }
  return { ok: true };
}

export function verifyReadyScopeStageResult(input: {
  stage: string;
  spec: FoundryCommandSpec;
  cwd: string;
  env: NodeJS.ProcessEnv;
  resolveArtifactPath: (artifactPath: string) => string | null;
  stdout: string;
  preRunSnapshot?: VerifyReportSnapshot | null;
  allowUnrecognizedScopeCommands?: boolean;
  expectedScope?: ExpectedScopeIdentity | null;
  expectedStateCode?: number | null;
}): { ok: true } | { ok: false; error: string } {
  if (input.stage === "verify") return verifyReadyScopeReadbackEvidence(input);
  if (input.stage !== "commit") return { ok: true };
  return verifyReadyScopeCommitStageResult(input);
}
