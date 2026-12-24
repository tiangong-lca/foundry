import {
  collectPayloadReferenceOccurrences,
  compareCanonicalDatasetVersions,
  createReferenceCoverageTracker,
  isAllowedRemoteReferenceCheck,
  strictNonNegativeInt,
} from "../import-curation/internal/workflow-evidence-primitives.ts";
import type { FoundryArtifactFact } from "../foundry-command-spec.ts";
import type { IntendedRoot, RootReadbackCheck } from "../post-write-root-proof.ts";
import type { TraceQueueCoverageValidator } from "../trace-coverage.ts";
import {
  validateCloseoutCommitReport,
  validateCloseoutVerifyReportHeader,
} from "./post-write-commit-report.ts";

export type JsonRecord = Record<string, unknown>;

export type CountRecord = JsonRecord;

export type FileRecord = Record<string, unknown> & {
  checks?: unknown;
  final_rows?: unknown;
  rows_file?: unknown;
  unresolved_traces?: unknown;
  source_exchange_completeness_traces?: unknown;
  source_reference_rewrites?: unknown;
  trace_queues?: FileRecord;
};

export type ReportValue = JsonRecord & {
  status?: unknown;
  mode?: unknown;
  commit?: unknown;
  counts?: CountRecord;
  blockers?: unknown;
  files?: FileRecord;
  dataset_type?: unknown;
  final_rows_file?: unknown;
  final_rows_artifact?: unknown;
  finalize_report?: unknown;
  mutation_manifest?: unknown;
  target_user_id?: unknown;
  expected_state_code?: unknown;
  account_mode?: unknown;
  profile?: unknown;
  rows_file?: unknown;
};

export type JsonArtifact = {
  path: string;
  value: ReportValue;
};

export type FullContextResult = {
  required: boolean;
  blockers: JsonRecord[];
};

export type TraceQueueResult = {
  counts: {
    unresolved_trace_entries: number;
    source_exchange_completeness_entries: number;
    source_reference_rewrites: number;
  };
  files: {
    unresolved_traces: unknown;
    source_exchange_completeness_traces: unknown;
    source_reference_rewrites: unknown;
  };
};

export type ImportLedgerResult = {
  status: string;
  files: JsonRecord;
  counts: CountRecord;
};

export type PostWriteCloseoutOptions = Record<string, unknown> & {
  help?: unknown;
  handoffPlan?: unknown;
  plan?: unknown;
  input?: unknown;
  commitReport?: unknown;
  commit?: unknown;
  writeReport?: unknown;
  postWriteVerifyReport?: unknown;
  verifyReport?: unknown;
  remoteVerifyReport?: unknown;
  type?: unknown;
  outDir?: unknown;
  rowsFile?: unknown;
  finalizeReport?: unknown;
  mutationManifest?: unknown;
  targetUserId?: unknown;
  stateCode?: unknown;
  productionCase?: unknown;
  ledgerDir?: unknown;
  importLedgerDir?: unknown;
};

export type PostWriteCloseoutFactoryDependencies = {
  executionEnvironment?: NodeJS.ProcessEnv;
  asText: (value: unknown) => string;
  countJsonLinesFile: (filePath: string) => number;
  countRowsFile: (filePath: string) => number;
  datasetIdentity: (row: JsonRecord, type: string) => { id: string | null; version: string | null };
  ensureArray: <T>(value: T | T[] | null | undefined) => T[];
  fileExists: (filePath: string) => boolean;
  fullContextProofCheck: (input: JsonRecord) => FullContextResult;
  nowIso: () => string;
  readJsonArtifactOption: (value: unknown) => JsonArtifact | null;
  readJsonLines: (filePath: string) => JsonRecord[];
  readRowsFile: (filePath: string) => JsonRecord[];
  repoRelativeMaybe: (filePath: string | null | undefined) => string | null;
  repoRelativePath: (filePath: string) => string;
  reportInputPath: (report: ReportValue) => unknown;
  resolveRepoPath: (value: unknown) => string | null;
  sameResolvedPath: (left: string, right: string) => boolean;
  validateTraceQueueCoverageForRows: TraceQueueCoverageValidator;
  writeCloseoutImportLedger?: (input: {
    report: JsonRecord;
    reportPath: string;
    ledgerDir: string | null;
  }) => ImportLedgerResult;
  writeJson: (filePath: string, value: unknown) => unknown;
};

export function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function rootTypeAndTable(
  row: JsonRecord,
  fallbackType: string,
): { type: string; table: string } {
  if (row?.contactDataSet) return { type: "contact", table: "contacts" };
  if (row?.sourceDataSet) return { type: "source", table: "sources" };
  if (row?.flowPropertyDataSet) return { type: "flowproperty", table: "flowproperties" };
  if (row?.unitGroupDataSet) return { type: "unitgroup", table: "unitgroups" };
  if (row?.flowDataSet) return { type: "flow", table: "flows" };
  if (row?.processDataSet) return { type: "process", table: "processes" };
  if (row?.lifeCycleModelDataSet || row?.lifecycleModelDataSet) {
    return { type: "lifecyclemodel", table: "lifecyclemodels" };
  }
  const table =
    fallbackType === "process"
      ? "processes"
      : fallbackType === "flow"
        ? "flows"
        : fallbackType === "contact"
          ? "contacts"
          : fallbackType === "source"
            ? "sources"
            : fallbackType === "lifecyclemodel"
              ? "lifecyclemodels"
              : "";
  return { type: fallbackType, table };
}

export function createPostWriteCloseoutValidators(deps: PostWriteCloseoutFactoryDependencies) {
  const {
    asText,
    countJsonLinesFile,
    fileExists,
    nowIso,
    repoRelativeMaybe,
    repoRelativePath,
    reportInputPath,
    resolveRepoPath,
    sameResolvedPath,
    validateTraceQueueCoverageForRows,
  } = deps;

  function validateCommitReportForCloseout({
    commitReport,
    commitReportPath,
    datasetType,
    finalRowsFile,
    finalRowsSha256,
    expectedRows,
    intendedRoots,
    blockers,
    handoffPlan,
    targetUserId,
    expectedStateCode,
  }: {
    commitReport: ReportValue;
    commitReportPath: string;
    datasetType: string;
    finalRowsFile: string;
    finalRowsSha256?: string | null;
    expectedRows: number;
    intendedRoots?: readonly IntendedRoot[];
    blockers: JsonRecord[];
    handoffPlan?: ReportValue;
    targetUserId?: string;
    expectedStateCode?: number | null;
  }): { sameIdRecovery: boolean } {
    return validateCloseoutCommitReport({
      commitReport,
      commitReportPath,
      datasetType,
      finalRowsFile,
      finalRowsSha256,
      expectedRows,
      intendedRoots,
      blockers,
      handoffPlan,
      targetUserId,
      expectedStateCode,
      deps: {
        asText,
        fileExists,
        readJsonLines: deps.readJsonLines,
        repoRelativeMaybe,
        repoRelativePath,
        reportInputPath,
        resolveRepoPath,
        sameResolvedPath,
      },
    });
  }

  function validateCloseoutVerifyHeader(input: {
    verifyReport: ReportValue;
    handoffPlan?: ReportValue;
    verifyReportPath: string;
    finalRowsSha256?: string | null;
    targetUserId: string;
    expectedStateCode: number | null;
    executionEnvironment: NodeJS.ProcessEnv;
    blockers: JsonRecord[];
  }): { isTypedVerify: boolean } {
    return validateCloseoutVerifyReportHeader({
      ...input,
      deps: { asText, fileExists, repoRelativePath, resolveRepoPath },
    });
  }

  function validateCloseoutVerifyChecks({
    checks,
    checksFile,
    verifyReportPath,
    counts,
    expectedRows,
    intendedRoots,
    intendedPayloads,
    targetUserId,
    expectedStateCode,
    isTypedVerify,
    blockers,
  }: {
    checks: readonly (RootReadbackCheck & {
      exact_version?: unknown;
      latest_version?: unknown;
    })[];
    checksFile: string;
    verifyReportPath: string;
    counts: CountRecord | null;
    expectedRows: number;
    intendedRoots: readonly IntendedRoot[];
    intendedPayloads: readonly JsonRecord[];
    targetUserId: string;
    expectedStateCode: number | null;
    isTypedVerify: boolean;
    blockers: JsonRecord[];
  }): void {
    const pushVerifyBlocker = (code: string, message: string, rowIndex: unknown = null) =>
      blockers.push({
        code,
        message,
        checks_file: repoRelativePath(checksFile),
        ...(rowIndex !== null ? { row_index: rowIndex } : {}),
      });
    if (counts?.rows !== undefined && strictNonNegativeInt(counts.rows) !== expectedRows) {
      blockers.push({
        code: "post_write_verify_row_count_mismatch",
        message: `Post-write verification counts.rows must equal ${expectedRows}.`,
        post_write_verify_report: repoRelativePath(verifyReportPath),
      });
    }
    if (counts?.checked !== undefined && strictNonNegativeInt(counts.checked) !== checks.length) {
      blockers.push({
        code: "post_write_verify_checked_count_mismatch",
        message: `Post-write verification counts.checked must equal ${checks.length}.`,
        post_write_verify_report: repoRelativePath(verifyReportPath),
      });
    }
    const intendedByIdx = new Map(intendedRoots.map((r) => [r.rowIndex, r]));
    const refTracker =
      isTypedVerify && intendedPayloads.length === intendedRoots.length
        ? createReferenceCoverageTracker(
            intendedRoots.map((r, i) =>
              collectPayloadReferenceOccurrences(intendedPayloads[i], r.table || null),
            ),
          )
        : null;
    const rootLookupRows = new Set<number>();
    for (const check of checks) {
      if (check?.status !== "ok") {
        pushVerifyBlocker(
          "post_write_verify_check_not_ok",
          `Post-write verification check (${String(check?.role ?? "unknown")}) is ${String(check?.status ?? "missing")}.`,
          check?.row_index ?? null,
        );
        continue;
      }
      if (check.role === "root") {
        const isReadback = String(check.path ?? "").endsWith("#readback");
        const idx = check.row_index !== undefined ? strictNonNegativeInt(check.row_index) : null;
        const matched =
          idx !== null
            ? (intendedByIdx.get(idx) ?? null)
            : (intendedRoots.find(
                (r) =>
                  r.table === asText(check.table) &&
                  r.id === asText(check.id) &&
                  r.version === asText(check.version),
              ) ?? null);
        if (isReadback) {
          if (matched) {
            if (
              (isTypedVerify || check.exact_version !== undefined) &&
              asText(check.exact_version) !== matched.version
            ) {
              pushVerifyBlocker(
                "post_write_verify_root_lookup_invalid",
                "Root readback check exact_version mismatch.",
                check.row_index ?? null,
              );
            }
            if (check.latest_version !== undefined && check.latest_version !== null) {
              const delta = compareCanonicalDatasetVersions(
                matched.version,
                asText(check.latest_version),
              );
              if (delta === null || (isTypedVerify ? delta !== 0 : delta < 0)) {
                pushVerifyBlocker(
                  "post_write_verify_root_lookup_invalid",
                  "Root readback check latest_version is missing or outdated.",
                  check.row_index ?? null,
                );
              }
            }
          }
          continue;
        }
        if (
          !matched ||
          matched.table !== asText(check.table) ||
          matched.id !== asText(check.id) ||
          matched.version !== asText(check.version) ||
          rootLookupRows.has(matched.rowIndex)
        ) {
          pushVerifyBlocker(
            "post_write_verify_root_lookup_invalid",
            "Non-readback root check is unexpected, duplicated, or mismatched.",
            check.row_index ?? null,
          );
          continue;
        }
        rootLookupRows.add(matched.rowIndex);
        if (
          (isTypedVerify || check.remote_user_id !== undefined) &&
          (!targetUserId || asText(check.remote_user_id) !== targetUserId)
        ) {
          pushVerifyBlocker(
            "post_write_verify_owner_not_proven",
            "Root lookup check owner disagrees with handoff target_user_id.",
            check.row_index ?? null,
          );
        }
        if (
          (isTypedVerify || check.remote_state_code !== undefined) &&
          (typeof check.remote_state_code !== "number" ||
            expectedStateCode === null ||
            check.remote_state_code !== expectedStateCode)
        ) {
          pushVerifyBlocker(
            "post_write_verify_state_code_not_proven",
            "Root lookup check state_code disagrees with handoff expected_state_code.",
            check.row_index ?? null,
          );
        }
        if (
          (isTypedVerify || check.exact_version !== undefined) &&
          asText(check.exact_version) !== matched.version
        ) {
          pushVerifyBlocker(
            "post_write_verify_root_lookup_invalid",
            "Root lookup check exact_version mismatch.",
            check.row_index ?? null,
          );
        }
        if (isTypedVerify || check.latest_version !== undefined) {
          const delta = compareCanonicalDatasetVersions(
            matched.version,
            asText(check.latest_version),
          );
          if (delta === null || (isTypedVerify ? delta !== 0 : delta < 0)) {
            pushVerifyBlocker(
              "post_write_verify_root_lookup_invalid",
              "Root lookup check latest_version is missing or outdated.",
              check.row_index ?? null,
            );
          }
        }
      } else if (check.role === "reference") {
        if (!isTypedVerify) continue;
        const idx = strictNonNegativeInt(check.row_index);
        const precedingAllowed =
          refTracker && idx !== null && idx < intendedRoots.length
            ? refTracker.precedingAllowedPaths(
                idx,
                asText(check.table),
                asText(check.id),
                asText(check.version),
              )
            : null;
        if (
          idx === null ||
          idx >= intendedRoots.length ||
          !isAllowedRemoteReferenceCheck(check, {
            targetUserId,
            requireTypedState: true,
            precedingAllowedPaths: precedingAllowed,
          })
        ) {
          pushVerifyBlocker(
            "post_write_verify_reference_invalid",
            "Post-write verification reference check failed typed state/version proof.",
            check.row_index ?? null,
          );
          continue;
        }
        const order = compareCanonicalDatasetVersions(
          asText(check.latest_version),
          asText(check.version),
        );
        if (refTracker && order !== null && order >= 0) {
          refTracker.recordVerified(
            idx,
            asText(check.table),
            asText(check.id),
            asText(check.version),
            asText(check.path),
            order > 0,
          );
        }
      } else if (isTypedVerify) {
        pushVerifyBlocker(
          "post_write_verify_check_role_invalid",
          `Unexpected check role '${String(check?.role ?? "missing")}' in typed verify report.`,
          check?.row_index ?? null,
        );
      }
    }
    if (isTypedVerify && rootLookupRows.size !== expectedRows) {
      pushVerifyBlocker(
        "post_write_verify_root_lookup_incomplete",
        `Typed verify checks contain ${rootLookupRows.size} root lookups; expected ${expectedRows}.`,
      );
    }
    if (refTracker && !refTracker.allCovered()) {
      pushVerifyBlocker(
        "post_write_verify_reference_incomplete",
        "Typed verify checks do not cover all dataset references in final rows.",
      );
    }
  }

  function validateTraceQueuesForCloseout({
    handoffPlan,
    finalizeReport,
    mutationManifest,
    datasetType,
    finalRowsFile,
    blockers,
  }: {
    handoffPlan: ReportValue;
    finalizeReport: ReportValue | null;
    mutationManifest: ReportValue | null;
    datasetType: string;
    finalRowsFile: string | null;
    blockers: JsonRecord[];
  }): TraceQueueResult {
    const counts = {
      unresolved_trace_entries:
        Number(
          handoffPlan.counts?.unresolved_trace_entries ??
            mutationManifest?.counts?.unresolved_trace_entries ??
            finalizeReport?.counts?.unresolved_trace_entries ??
            0,
        ) || 0,
      source_exchange_completeness_entries:
        Number(
          handoffPlan.counts?.source_exchange_completeness_entries ??
            mutationManifest?.counts?.source_exchange_completeness_entries ??
            finalizeReport?.counts?.source_exchange_completeness_entries ??
            0,
        ) || 0,
      source_reference_rewrites:
        Number(
          handoffPlan.counts?.source_reference_rewrites ??
            mutationManifest?.counts?.source_reference_rewrites ??
            finalizeReport?.counts?.source_reference_rewrites ??
            0,
        ) || 0,
    };
    const traceQueues = {
      unresolved_traces:
        handoffPlan.files?.trace_queues?.unresolved_traces ??
        mutationManifest?.files?.unresolved_traces ??
        finalizeReport?.files?.unresolved_traces ??
        null,
      source_exchange_completeness_traces:
        handoffPlan.files?.trace_queues?.source_exchange_completeness_traces ??
        mutationManifest?.files?.source_exchange_completeness_traces ??
        finalizeReport?.files?.source_exchange_completeness_traces ??
        null,
      source_reference_rewrites:
        handoffPlan.files?.trace_queues?.source_reference_rewrites ??
        mutationManifest?.files?.source_reference_rewrites ??
        finalizeReport?.files?.source_reference_rewrites ??
        null,
    };

    for (const [key, queuePath] of Object.entries(traceQueues)) {
      const expectedCount =
        key === "unresolved_traces"
          ? counts.unresolved_trace_entries
          : key === "source_exchange_completeness_traces"
            ? counts.source_exchange_completeness_entries
            : counts.source_reference_rewrites;
      const resolved = resolveRepoPath(queuePath);
      if (!resolved) {
        if (expectedCount > 0) {
          blockers.push({
            code: "trace_queue_missing",
            message: `${key} has ${expectedCount} entries but no queue file is recorded.`,
            trace_queue: key,
          });
        }
        continue;
      }
      if (!fileExists(resolved)) {
        blockers.push({
          code: "trace_queue_file_missing",
          message: `${key} is recorded but the queue file is not readable.`,
          trace_queue: key,
          file: queuePath,
        });
        continue;
      }
      const actualCount = countJsonLinesFile(resolved);
      if (actualCount < expectedCount) {
        blockers.push({
          code: "trace_queue_count_incomplete",
          message: `${key} has ${actualCount} JSONL rows; expected at least ${expectedCount}.`,
          trace_queue: key,
          file: repoRelativePath(resolved),
        });
      }
    }

    if (finalRowsFile && fileExists(finalRowsFile)) {
      validateTraceQueueCoverageForRows({
        datasetType,
        finalRowsFile,
        traceQueues,
        counts,
        blockers,
      });
    }

    return {
      counts,
      files: {
        unresolved_traces: traceQueues.unresolved_traces,
        source_exchange_completeness_traces: traceQueues.source_exchange_completeness_traces,
        source_reference_rewrites: traceQueues.source_reference_rewrites,
      },
    };
  }

  function buildPostWriteCloseoutReportPayload({
    blockers,
    datasetType,
    handoffArtifact,
    handoffPlan,
    finalizeArtifact,
    finalizeReport,
    mutationArtifact,
    mutationManifest,
    commitArtifact,
    verifyArtifact,
    finalRowsFile,
    finalRowsArtifact,
    targetUserId,
    expectedStateCode,
    productionTestAccount,
    expectedRows,
    uniqueReadbackCount,
    traceQueues,
    postWriteFullContextRequired,
    reportPath,
  }: {
    blockers: JsonRecord[];
    datasetType: string;
    handoffArtifact: JsonArtifact;
    handoffPlan: ReportValue;
    finalizeArtifact: JsonArtifact | null;
    finalizeReport: ReportValue | null;
    mutationArtifact: JsonArtifact | null;
    mutationManifest: ReportValue | null;
    commitArtifact: JsonArtifact;
    verifyArtifact: JsonArtifact;
    finalRowsFile: string | null;
    finalRowsArtifact: FoundryArtifactFact | null;
    targetUserId: string;
    expectedStateCode: number | null;
    productionTestAccount: boolean;
    expectedRows: number;
    uniqueReadbackCount: number;
    traceQueues: TraceQueueResult;
    postWriteFullContextRequired: boolean;
    reportPath: string;
  }) {
    return {
      schema_version: 1,
      generated_at_utc: nowIso(),
      status: blockers.length === 0 ? "completed" : "blocked",
      dataset_type: datasetType,
      profile: handoffPlan.profile ?? finalizeReport?.profile ?? mutationManifest?.profile ?? null,
      remote_write_mode: "read-only",
      handoff_plan: repoRelativePath(handoffArtifact.path),
      finalize_report: finalizeArtifact ? repoRelativePath(finalizeArtifact.path) : null,
      mutation_manifest: mutationArtifact ? repoRelativePath(mutationArtifact.path) : null,
      commit_report: repoRelativePath(commitArtifact.path),
      post_write_verify_report: repoRelativePath(verifyArtifact.path),
      final_rows_file: repoRelativeMaybe(finalRowsFile),
      final_rows_artifact: finalRowsArtifact
        ? {
            path: finalRowsArtifact.path,
            bytes: finalRowsArtifact.bytes,
            sha256: finalRowsArtifact.sha256,
          }
        : null,
      target_user_id: targetUserId || null,
      expected_state_code: expectedStateCode,
      policy: {
        ai_full_context_semantic_completion_required_before_entry: true,
        commit_boundary:
          "This closeout is read-only. It accepts only an already executed explicit CLI commit plus post-write root payload readback evidence.",
        compare_root_payload_required: true,
        accepted_trace_hash_only_normalization: !productionTestAccount,
        closeout_completion:
          "completed means Foundry handoff was ready, CLI commit completed without row failures, post-write verify proved owner, state_code, and local/remote payload hash equality for the same final rows, and profile-required full schema/YAML/context AI proof remained attached.",
      },
      counts: {
        blockers: blockers.length,
        final_rows: expectedRows,
        commit_rows:
          Number(
            commitArtifact.value.counts?.executed ??
              commitArtifact.value.counts?.success_count ??
              0,
          ) || 0,
        post_write_verify_blockers:
          Number(
            verifyArtifact.value.counts?.blockers ??
              (Array.isArray(verifyArtifact.value.blockers)
                ? verifyArtifact.value.blockers.length
                : 0),
          ) || 0,
        root_readback_checks: Number(verifyArtifact.value.counts?.root_readback_checks ?? 0) || 0,
        unique_root_readback_checks: uniqueReadbackCount,
        root_payload_mismatches: Number(verifyArtifact.value.counts?.root_payload_mismatches ?? -1),
        unresolved_trace_entries: traceQueues.counts.unresolved_trace_entries,
        source_exchange_completeness_entries:
          traceQueues.counts.source_exchange_completeness_entries,
        source_reference_rewrites: traceQueues.counts.source_reference_rewrites,
        ai_patch_evidence_entries:
          Number(mutationManifest?.counts?.ai_patch_evidence_entries ?? 0) || 0,
        ai_classification_decision_entries:
          Number(mutationManifest?.counts?.ai_classification_decision_entries ?? 0) || 0,
        ai_location_decision_entries:
          Number(mutationManifest?.counts?.ai_location_decision_entries ?? 0) || 0,
        ai_identity_decision_entries:
          Number(mutationManifest?.counts?.ai_identity_decision_entries ?? 0) || 0,
        source_contact_rewrite_semantic_evidence_entries:
          Number(mutationManifest?.counts?.source_contact_rewrite_semantic_evidence_entries ?? 0) ||
          0,
        ai_semantic_evidence_entries:
          (Number(mutationManifest?.counts?.ai_patch_evidence_entries ?? 0) || 0) +
          (Number(mutationManifest?.counts?.ai_classification_decision_entries ?? 0) || 0) +
          (Number(mutationManifest?.counts?.ai_location_decision_entries ?? 0) || 0) +
          (Number(mutationManifest?.counts?.ai_identity_decision_entries ?? 0) || 0) +
          (Number(
            mutationManifest?.counts?.source_contact_rewrite_semantic_evidence_entries ?? 0,
          ) || 0),
        full_context_ai_completion_required: postWriteFullContextRequired,
      },
      blockers,
      files: {
        report: repoRelativePath(reportPath),
        trace_queues: traceQueues.files,
        remote_verification_checks: verifyArtifact.value.files?.checks
          ? repoRelativeMaybe(resolveRepoPath(verifyArtifact.value.files.checks))
          : null,
      },
    };
  }

  return {
    validateCommitReportForCloseout,
    validateCloseoutVerifyHeader,
    validateCloseoutVerifyChecks,
    validateTraceQueuesForCloseout,
    buildPostWriteCloseoutReportPayload,
  };
}
