import path from "node:path";
import { isRetainedLegacyCliRuntime } from "../cli-compatibility-capabilities.ts";
import { resolveTiangongLcaCliRuntimeCommand } from "../foundry-runtime-utils.ts";
import {
  isEmptyDeclaredBlockersFile,
  parseHttpOrigin,
  strictNonNegativeInt,
} from "../import-curation/internal/workflow-evidence-primitives.ts";
import { TYPED_V4_REMOTE_VERIFY_SCHEMA } from "../import-curation/internal/workflow-remote-verify-contract.ts";
import type { IntendedRoot } from "../post-write-root-proof.ts";
import { summarizeSameIdentityCommitFailures } from "../same-identity-commit-recovery.ts";
import { validateNativeDraftCloseout } from "./native-draft-closeout.ts";
import {
  extractStrictCommitRowIdentity,
  hasStrictNonDryRunCommitProof,
  isCommitRowEntryFailed,
  isFlowPublishCommitContract,
  validateCommitRowListBijection,
} from "./ready-scope-authority.ts";
import {
  isValidSupabaseProjectRef,
  resolveAuthoritativeExpectedOrigin,
} from "./typed-cli-v4-envelope.ts";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAllowedCommitStatus(value: string): boolean {
  return (
    ["completed", "committed", "succeeded", "synced", "passed"].includes(value) ||
    (/^completed_(?:process|flow|support|contact|source|dataset|lifecyclemodel)_[a-z_]+$/u.test(
      value,
    ) &&
      !/with_failures|failure|failed|blocked|partial|prepared/u.test(value))
  );
}

function isAllowedRecoveryStatus(value: string): boolean {
  return (
    isAllowedCommitStatus(value) ||
    /^completed(?:_[a-z_]+)?_with_failures$/u.test(value) ||
    value === "failed" ||
    value === "partial"
  );
}

function isSameIdentity23505Error(value: unknown): boolean {
  const rec = isRecord(value) ? value : {};
  const code = String(rec.code ?? rec.status_code ?? "")
    .trim()
    .toLowerCase();
  const message = `${String(rec.message ?? "")} ${String(rec.details ?? "")}`
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
  return code === "23505" && message.includes("same id and version already exists");
}

function sameKeySet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((k) => right.has(k));
}

export function reconcileCommitHandoffInputs(input: {
  options: Record<string, unknown>;
  finalizeReport: Record<string, unknown>;
  mutationReport: Record<string, unknown> | null;
  executionEnvironment: NodeJS.ProcessEnv;
  asText: (value: unknown) => string;
  resolveRepoPath: (value: unknown) => string | null;
}): {
  datasetType: string;
  finalRowsFile: string | null;
  targetUserId: string;
  verifiedProjectRef: string;
  blockers: Record<string, unknown>[];
} {
  const { options, finalizeReport, mutationReport, executionEnvironment, asText, resolveRepoPath } =
    input;
  const blockers: Record<string, unknown>[] = [];
  const types = [
    asText(options.type).toLowerCase(),
    asText(finalizeReport.dataset_type).toLowerCase(),
    asText(mutationReport?.dataset_type).toLowerCase(),
  ].filter(Boolean);
  if (new Set(types).size > 1) {
    blockers.push({
      code: "commit_handoff_dataset_type_mismatch",
      message: "Commit handoff dataset type disagrees with finalize or mutation manifest.",
    });
  }
  const datasetType = types[0] ?? "";
  const finFiles =
    finalizeReport.files && typeof finalizeReport.files === "object"
      ? (finalizeReport.files as Record<string, unknown>)
      : {};
  const mutFiles =
    mutationReport?.files && typeof mutationReport.files === "object"
      ? (mutationReport.files as Record<string, unknown>)
      : {};
  const rowPaths = [
    resolveRepoPath(options.rowsFile || options.finalRowsFile),
    resolveRepoPath(finFiles.final_rows || finalizeReport.final_rows_file),
    resolveRepoPath(mutationReport?.rows_file || mutFiles.final_rows || mutFiles.rows_file),
  ]
    .filter((p): p is string => Boolean(p))
    .map((p) => path.resolve(p));
  if (new Set(rowPaths).size > 1) {
    blockers.push({
      code: "commit_handoff_rows_mismatch",
      message: "Commit handoff rows file disagrees with finalize or mutation manifest final rows.",
    });
  }
  const finalRowsFile = rowPaths[0] ?? null;
  const users = [
    asText(options.targetUserId),
    asText(mutationReport?.target_user_id),
    asText(finalizeReport.target_user_id),
    asText(executionEnvironment.FOUNDRY_TARGET_USER_ID),
    asText(executionEnvironment.FOUNDRY_VERIFIED_USER_ID),
  ].filter(Boolean);
  if (new Set(users).size > 1) {
    blockers.push({
      code: "verified_account_target_user_mismatch",
      message:
        "Commit handoff target_user_id disagrees across options, finalize, mutation manifest, or verified session.",
    });
  }
  const rawVerifiedProjectRef = asText(executionEnvironment.FOUNDRY_VERIFIED_PROJECT_REF);
  const verifiedProjectRef = isValidSupabaseProjectRef(rawVerifiedProjectRef)
    ? rawVerifiedProjectRef
    : "";
  if (rawVerifiedProjectRef && !verifiedProjectRef) {
    blockers.push({
      code: "invalid_verified_project_ref",
      message: "FOUNDRY_VERIFIED_PROJECT_REF is not a valid ASCII Supabase project ref.",
      actual: "<invalid-project-ref>",
    });
  }
  return {
    datasetType,
    finalRowsFile,
    targetUserId: users[0] ?? "",
    verifiedProjectRef,
    blockers,
  };
}

export function validateCloseoutCommitReport({
  commitReport,
  commitReportPath,
  datasetType,
  finalRowsFile,
  finalRowsSha256,
  expectedRows,
  intendedRoots = [],
  blockers,
  handoffPlan,
  targetUserId,
  expectedStateCode,
  deps,
}: {
  commitReport: JsonRecord & {
    status?: unknown;
    mode?: unknown;
    commit?: unknown;
    dry_run?: unknown;
    input_sha256?: unknown;
    target_user_id?: unknown;
    state_code?: unknown;
    counts?: JsonRecord;
    failures?: unknown;
    blockers?: unknown;
    rows?: unknown;
    results?: unknown;
    files?: Record<string, unknown>;
  };
  commitReportPath: string;
  datasetType: string;
  finalRowsFile: string;
  finalRowsSha256?: string | null;
  expectedRows: number;
  intendedRoots?: readonly IntendedRoot[];
  blockers: JsonRecord[];
  handoffPlan?: JsonRecord;
  targetUserId?: string;
  expectedStateCode?: number | null;
  deps: {
    asText: (value: unknown) => string;
    fileExists: (filePath: string) => boolean;
    readJsonLines: (filePath: string) => JsonRecord[];
    repoRelativeMaybe: (filePath: string | null | undefined) => string | null;
    repoRelativePath: (filePath: string) => string;
    reportInputPath: (report: JsonRecord) => unknown;
    resolveRepoPath: (value: unknown) => string | null;
    sameResolvedPath: (left: string, right: string) => boolean;
  };
}): { sameIdRecovery: boolean } {
  const {
    asText,
    fileExists,
    readJsonLines,
    repoRelativeMaybe,
    repoRelativePath,
    reportInputPath,
    resolveRepoPath,
    sameResolvedPath,
  } = deps;
  const expectedUser = targetUserId ?? asText(handoffPlan?.target_user_id);
  const expectedState =
    expectedStateCode !== undefined
      ? expectedStateCode
      : typeof handoffPlan?.expected_state_code === "number"
        ? handoffPlan.expected_state_code
        : null;

  try {
    if (
      validateNativeDraftCloseout({
        handoff: handoffPlan ?? {},
        report: commitReport,
        rowsFile: finalRowsFile,
        datasetType,
        targetUserId: expectedUser,
        stateCode: asText(expectedStateCode ?? handoffPlan?.expected_state_code),
        expectedRows,
        resolveFile: resolveRepoPath,
        relativePath: repoRelativePath,
      })
    ) {
      return { sameIdRecovery: false };
    }
  } catch {
    blockers.push({
      code: "native_execution_evidence_invalid",
      message:
        "Native contract, bound artifacts, command or exact completion evidence is missing, changed or inconsistent; mutation replay is forbidden.",
    });
    return { sameIdRecovery: false };
  }

  const inputPath = resolveRepoPath(reportInputPath(commitReport));
  const status = asText(commitReport.status);
  const mode = asText(commitReport.mode);
  const counts = isRecord(commitReport.counts) ? commitReport.counts : null;
  const failedVal = counts?.failed === undefined ? 0 : strictNonNegativeInt(counts.failed);
  const failureCountVal =
    counts?.failure_count === undefined ? 0 : strictNonNegativeInt(counts.failure_count);
  const countsBlockersVal =
    counts?.blockers === undefined ? 0 : strictNonNegativeInt(counts.blockers);
  const hasExecuted = counts?.executed !== undefined;
  const hasSuccess = counts?.success_count !== undefined;
  const executedVal = hasExecuted ? strictNonNegativeInt(counts.executed) : null;
  const successVal = hasSuccess ? strictNonNegativeInt(counts.success_count) : null;
  const selectedVal = counts?.selected === undefined ? null : strictNonNegativeInt(counts.selected);
  const totalRowsVal =
    counts?.total_rows === undefined ? null : strictNonNegativeInt(counts.total_rows);

  if (!inputPath || !sameResolvedPath(inputPath, finalRowsFile)) {
    blockers.push({
      code: "commit_report_input_mismatch",
      message: "Commit report input must match the handoff final rows file.",
      commit_report: repoRelativePath(commitReportPath),
      expected_input: repoRelativeMaybe(finalRowsFile),
      actual_input: inputPath ? repoRelativeMaybe(inputPath) : null,
    });
  }
  if (
    finalRowsSha256 &&
    commitReport.input_sha256 !== undefined &&
    commitReport.input_sha256 !== finalRowsSha256
  ) {
    blockers.push({
      code: "commit_report_input_sha_mismatch",
      message: "Commit report input_sha256 disagrees with the bound final rows artifact.",
      commit_report: repoRelativePath(commitReportPath),
    });
  }
  if (mode !== "commit") {
    blockers.push({
      code: "commit_report_not_commit_mode",
      message: `Commit report mode is ${mode || "missing"}; expected commit.`,
      commit_report: repoRelativePath(commitReportPath),
    });
  }
  const isFlowPublish = isFlowPublishCommitContract({ datasetType, handoffPlan });
  if (!hasStrictNonDryRunCommitProof(commitReport, isFlowPublish)) {
    blockers.push({
      code: "commit_report_commit_flag_false",
      message: "Commit report indicates dry-run or lacks explicit non-dry-run commit proof.",
      commit_report: repoRelativePath(commitReportPath),
    });
  }
  if (
    commitReport.target_user_id !== undefined &&
    (typeof commitReport.target_user_id !== "string" ||
      !expectedUser ||
      commitReport.target_user_id.trim() !== expectedUser)
  ) {
    blockers.push({
      code: "commit_report_owner_mismatch",
      message: "Commit report target_user_id disagrees with handoff target_user_id.",
      commit_report: repoRelativePath(commitReportPath),
    });
  }
  if (
    commitReport.state_code !== undefined &&
    (typeof commitReport.state_code !== "number" ||
      expectedState === null ||
      commitReport.state_code !== expectedState)
  ) {
    blockers.push({
      code: "commit_report_state_code_mismatch",
      message: "Commit report state_code disagrees with handoff expected_state_code.",
      commit_report: repoRelativePath(commitReportPath),
    });
  }

  const blockersInvalid =
    countsBlockersVal !== 0 ||
    (commitReport.blockers !== undefined &&
      (!Array.isArray(commitReport.blockers) || commitReport.blockers.length > 0));
  const rowsTypeInvalid =
    (commitReport.rows !== undefined && !Array.isArray(commitReport.rows)) ||
    (commitReport.results !== undefined && !Array.isArray(commitReport.results));
  const suppliedRowLists = [
    Array.isArray(commitReport.rows) ? commitReport.rows : null,
    Array.isArray(commitReport.results) ? commitReport.results : null,
  ].filter((list): list is unknown[] => list !== null);
  const rowBijections = suppliedRowLists.map((list) =>
    validateCommitRowListBijection({ list, expectedRows, intendedRoots }),
  );
  const rowBijectionsValid =
    rowBijections.every((b) => b.ok) &&
    (rowBijections.length < 2 ||
      (rowBijections[0].ok &&
        rowBijections[1].ok &&
        sameKeySet(rowBijections[0].succeededKeys, rowBijections[1].succeededKeys) &&
        sameKeySet(rowBijections[0].failedKeys, rowBijections[1].failedKeys)));
  const anyFailedRow =
    !rowBijectionsValid || suppliedRowLists.some((list) => list.some(isCommitRowEntryFailed));
  const inlineFailuresBad =
    commitReport.failures !== undefined &&
    (!Array.isArray(commitReport.failures) || commitReport.failures.length > 0);

  const declaredFailureFiles = [
    asText(commitReport.files?.failures_jsonl),
    asText(commitReport.files?.remote_failed),
  ].filter(Boolean);
  const declaredFailureFilesEmpty = declaredFailureFiles.every((decl) => {
    const resolved = resolveRepoPath(decl);
    return (
      Boolean(resolved) &&
      fileExists(resolved!) &&
      isEmptyDeclaredBlockersFile(path.dirname(resolved!), resolved!)
    );
  });

  const cleanFailures =
    Boolean(counts) &&
    !blockersInvalid &&
    !rowsTypeInvalid &&
    rowBijectionsValid &&
    failedVal === 0 &&
    failureCountVal === 0 &&
    !anyFailedRow &&
    !inlineFailuresBad &&
    declaredFailureFilesEmpty;

  const cleanRowCounts =
    expectedRows > 0 &&
    rowBijectionsValid &&
    suppliedRowLists.every((list) => list.length === expectedRows) &&
    (isFlowPublish
      ? hasSuccess && successVal === expectedRows && (!hasExecuted || executedVal === expectedRows)
      : (hasExecuted || hasSuccess) &&
        (!hasExecuted || executedVal === expectedRows) &&
        (!hasSuccess || successVal === expectedRows));

  // Narrow 23505 same-identity recovery disposition: permitted ONLY when every failure across
  // every supplied list/file is an explicit 23505 "same id and version already exists" conflict
  // carrying an exact intended (id, version) with strict 1:1 bijection against intendedRoots.
  const sameIdRecovery = (() => {
    if (
      cleanFailures ||
      !counts ||
      blockersInvalid ||
      rowsTypeInvalid ||
      !rowBijectionsValid ||
      expectedRows <= 0 ||
      intendedRoots.length !== expectedRows
    ) {
      return false;
    }
    if (!isAllowedRecoveryStatus(status)) return false;
    if (failedVal === null || failureCountVal === null) return false;
    if (
      counts.failed !== undefined &&
      counts.failure_count !== undefined &&
      failedVal !== failureCountVal
    ) {
      return false;
    }
    const declaredFailed = Math.max(failedVal, failureCountVal);
    if (declaredFailed <= 0 || declaredFailed > expectedRows) return false;
    const summary = summarizeSameIdentityCommitFailures([commitReport]);
    if (!summary.accepted || summary.otherFailures !== 0) return false;
    if (summary.alreadyExists !== declaredFailed) return false;

    const intendedByKey = new Map(intendedRoots.map((r) => [`${r.id}@@${r.version}`, r]));
    const extractConflictKeySet = (entries: readonly unknown[]): Set<string> | null => {
      const keys = new Set<string>();
      for (const entry of entries) {
        if (!isRecord(entry) || !isSameIdentity23505Error(entry.error ?? entry)) return null;
        const key = extractStrictCommitRowIdentity(entry, intendedByKey);
        if (!key || keys.has(key)) return null;
        keys.add(key);
      }
      return keys;
    };
    let canonicalConflictKeys: Set<string> | null = null;
    const checkSet = (keys: Set<string> | null): boolean => {
      if (!keys || keys.size !== summary.alreadyExists) return false;
      if (!canonicalConflictKeys) {
        canonicalConflictKeys = keys;
        return true;
      }
      return sameKeySet(keys, canonicalConflictKeys);
    };

    const expectedSucceeded = expectedRows - summary.alreadyExists;
    for (const bij of rowBijections) {
      if (!bij.ok) return false;
      if (bij.succeededKeys.size !== expectedSucceeded) return false;
      if (!checkSet(extractConflictKeySet(bij.failedEntries))) return false;
    }
    if (Array.isArray(commitReport.failures)) {
      if (!checkSet(extractConflictKeySet(commitReport.failures))) return false;
    }
    for (const decl of declaredFailureFiles) {
      const resolved = resolveRepoPath(decl);
      if (!resolved || !fileExists(resolved)) return false;
      let lines: JsonRecord[];
      try {
        lines = readJsonLines(resolved);
      } catch {
        return false;
      }
      if (!checkSet(extractConflictKeySet(lines))) return false;
    }
    if (!canonicalConflictKeys) return false;

    if (hasSuccess) {
      if (successVal === null || successVal !== expectedSucceeded) return false;
      if (hasExecuted && executedVal !== expectedSucceeded && executedVal !== expectedRows) {
        return false;
      }
      return true;
    }
    if (hasExecuted) {
      if (executedVal === null) return false;
      if (executedVal === expectedSucceeded) return true;
      return (
        executedVal === expectedRows &&
        rowBijections.length > 0 &&
        rowBijections.every((bij) => bij.ok && bij.succeededKeys.size === expectedSucceeded)
      );
    }
    return false;
  })();

  if (!sameIdRecovery) {
    if (!isAllowedCommitStatus(status)) {
      blockers.push({
        code: "commit_report_status_not_completed",
        message: `Commit report status is ${status || "missing"}; expected a completed commit without failures.`,
        commit_report: repoRelativePath(commitReportPath),
      });
    }
    if (!cleanFailures) {
      blockers.push({
        code: "commit_report_failures_present",
        message:
          "Commit report contains failed rows, non-empty failure artifacts, or invalid failure counts.",
        commit_report: repoRelativePath(commitReportPath),
      });
    }
    if (!cleanRowCounts) {
      blockers.push({
        code: "commit_report_row_count_incomplete",
        message: `Commit report row counts do not consistently prove exactly ${expectedRows} committed rows.`,
        commit_report: repoRelativePath(commitReportPath),
      });
    }
  }
  if (
    (counts?.selected !== undefined && selectedVal !== expectedRows) ||
    (counts?.total_rows !== undefined && totalRowsVal !== expectedRows)
  ) {
    blockers.push({
      code: "commit_report_selected_count_incomplete",
      message: `Commit report selected/total_rows counts do not equal ${expectedRows}.`,
      commit_report: repoRelativePath(commitReportPath),
    });
  }
  return { sameIdRecovery };
}

export function validateCloseoutVerifyReportHeader({
  verifyReport,
  handoffPlan,
  verifyReportPath,
  finalRowsSha256,
  targetUserId,
  expectedStateCode,
  executionEnvironment,
  blockers,
  deps,
}: {
  verifyReport: JsonRecord & { files?: Record<string, unknown> };
  handoffPlan?: JsonRecord;
  verifyReportPath: string;
  finalRowsSha256?: string | null;
  targetUserId: string;
  expectedStateCode: number | null;
  executionEnvironment: NodeJS.ProcessEnv;
  blockers: JsonRecord[];
  deps: {
    asText: (value: unknown) => string;
    fileExists: (filePath: string) => boolean;
    repoRelativePath: (filePath: string) => string;
    resolveRepoPath: (value: unknown) => string | null;
  };
}): { isTypedVerify: boolean } {
  const { asText, fileExists, repoRelativePath, resolveRepoPath } = deps;
  let requireTypedVerify = true;
  try {
    const cliVer = resolveTiangongLcaCliRuntimeCommand(executionEnvironment).package_version;
    requireTypedVerify = !isRetainedLegacyCliRuntime(cliVer);
  } catch {
    requireTypedVerify = true;
  }
  const isTypedVerify = requireTypedVerify || verifyReport.schema === TYPED_V4_REMOTE_VERIFY_SCHEMA;
  if (requireTypedVerify && verifyReport.schema !== TYPED_V4_REMOTE_VERIFY_SCHEMA) {
    blockers.push({
      code: "post_write_verify_schema_required",
      message: `Post-write verification on installed CLI 0.4.6 requires schema ${TYPED_V4_REMOTE_VERIFY_SCHEMA}.`,
      post_write_verify_report: repoRelativePath(verifyReportPath),
    });
  }
  if (
    verifyReport.compare_root_payload === false ||
    (isTypedVerify && verifyReport.compare_root_payload !== true)
  ) {
    blockers.push({
      code: "post_write_verify_compare_root_payload_not_proven",
      message: "Post-write verification must prove compare_root_payload=true.",
      post_write_verify_report: repoRelativePath(verifyReportPath),
    });
  }
  const effectiveFinalRowsSha =
    finalRowsSha256 ??
    (isRecord(handoffPlan?.final_rows_artifact) &&
    typeof handoffPlan.final_rows_artifact.sha256 === "string"
      ? handoffPlan.final_rows_artifact.sha256
      : null);
  if (
    effectiveFinalRowsSha &&
    (verifyReport.input_sha256 !== undefined || isTypedVerify) &&
    verifyReport.input_sha256 !== effectiveFinalRowsSha
  ) {
    blockers.push({
      code: "post_write_verify_input_sha_mismatch",
      message: "Post-write verification input_sha256 does not match the current final rows.",
      post_write_verify_report: repoRelativePath(verifyReportPath),
    });
  }
  const handoffRef = asText(handoffPlan?.verified_project_ref);
  const envRef = asText(executionEnvironment.FOUNDRY_VERIFIED_PROJECT_REF);
  const projectRefsConflict = Boolean(handoffRef && envRef && handoffRef !== envRef);
  const originRes = resolveAuthoritativeExpectedOrigin({
    verifiedProjectRef: handoffRef || envRef,
    apiBaseUrl: executionEnvironment.TIANGONG_LCA_API_BASE_URL,
  });
  const reportOrigin = parseHttpOrigin(verifyReport.environment);
  if (
    projectRefsConflict ||
    originRes.conflicts.length > 0 ||
    (verifyReport.environment !== undefined && !reportOrigin) ||
    (originRes.origin && reportOrigin && originRes.origin !== reportOrigin) ||
    (isTypedVerify && !reportOrigin)
  ) {
    blockers.push({
      code: "post_write_verify_environment_mismatch",
      message: "Post-write verification project origin disagrees with the authoritative target.",
      post_write_verify_report: repoRelativePath(verifyReportPath),
    });
  }
  if (
    verifyReport.target_user_id !== undefined &&
    (typeof verifyReport.target_user_id !== "string" ||
      !targetUserId ||
      verifyReport.target_user_id.trim() !== targetUserId)
  ) {
    blockers.push({
      code: "post_write_verify_owner_not_proven",
      message: "Post-write verification target_user_id disagrees with handoff target_user_id.",
      post_write_verify_report: repoRelativePath(verifyReportPath),
    });
  }
  if (
    verifyReport.state_code !== undefined &&
    (typeof verifyReport.state_code !== "number" ||
      expectedStateCode === null ||
      verifyReport.state_code !== expectedStateCode)
  ) {
    blockers.push({
      code: "post_write_verify_state_code_not_proven",
      message: "Post-write verification state_code disagrees with handoff expected_state_code.",
      post_write_verify_report: repoRelativePath(verifyReportPath),
    });
  }
  const declaredBlockers = asText(verifyReport.files?.blockers);
  if (declaredBlockers) {
    const resolvedBlockers = resolveRepoPath(declaredBlockers);
    if (
      !resolvedBlockers ||
      !fileExists(resolvedBlockers) ||
      !isEmptyDeclaredBlockersFile(path.dirname(resolvedBlockers), resolvedBlockers)
    ) {
      blockers.push({
        code: "post_write_verify_blockers_present",
        message: "Post-write verification blockers file is missing or non-empty.",
        post_write_verify_report: repoRelativePath(verifyReportPath),
      });
    }
  }
  return { isTypedVerify };
}
