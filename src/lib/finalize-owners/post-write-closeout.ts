import path from "node:path";
import { createFileArtifactFact, type FoundryArtifactFact } from "../foundry-command-spec.ts";
import {
  strictNonNegativeInt,
  unwrapStrictDatasetRow,
} from "../import-curation/internal/workflow-evidence-primitives.ts";
import { normalizeAllowedTraceHashDifference } from "../remote-verification-accepted-diff.ts";
import { canonicalPayloadSha256, validateUniqueRootReadbacks } from "../post-write-root-proof.ts";
import type { IntendedRoot, RootReadbackCheck } from "../post-write-root-proof.ts";
import { validateReferenceIntentReadback } from "./reference-intent-closeout.ts";
import {
  createPostWriteCloseoutValidators,
  isJsonRecord,
  type JsonRecord,
  type PostWriteCloseoutFactoryDependencies,
  type PostWriteCloseoutOptions,
  type ReportValue,
  rootTypeAndTable,
} from "./post-write-closeout-helpers.ts";

export type {
  PostWriteCloseoutFactoryDependencies,
  PostWriteCloseoutOptions,
} from "./post-write-closeout-helpers.ts";

export function createPostWriteCloseoutCommands(deps: PostWriteCloseoutFactoryDependencies) {
  const {
    executionEnvironment = process.env,
    asText,
    countRowsFile,
    fileExists,
    fullContextProofCheck,
    readJsonArtifactOption,
    readJsonLines,
    readRowsFile,
    repoRelativeMaybe,
    repoRelativePath,
    reportInputPath,
    resolveRepoPath,
    sameResolvedPath,
    writeCloseoutImportLedger,
    writeJson,
  } = deps;
  const {
    validateCommitReportForCloseout,
    validateCloseoutVerifyHeader,
    validateCloseoutVerifyChecks,
    validateTraceQueuesForCloseout,
    buildPostWriteCloseoutReportPayload,
  } = createPostWriteCloseoutValidators(deps);

  function validatePostWriteVerifyForCloseout({
    verifyReport,
    handoffPlan,
    verifyReportPath,
    finalRowsFile,
    finalRowsSha256,
    expectedRows,
    targetUserId,
    expectedStateCode,
    intendedRoots,
    intendedPayloads = [],
    allowTraceHashOnlyNormalization,
    blockers,
  }: {
    verifyReport: ReportValue;
    handoffPlan?: ReportValue;
    verifyReportPath: string;
    finalRowsFile: string;
    finalRowsSha256?: string | null;
    expectedRows: number;
    targetUserId: string;
    expectedStateCode: number | null;
    intendedRoots: IntendedRoot[];
    intendedPayloads?: JsonRecord[];
    allowTraceHashOnlyNormalization: boolean;
    blockers: JsonRecord[];
  }): {
    referenceArtifacts?: FoundryArtifactFact[];
    checksFile: string | null;
    readbackChecks: RootReadbackCheck[];
    uniqueReadbackCount: number;
  } {
    let referenceArtifacts: FoundryArtifactFact[] = [];
    try {
      referenceArtifacts = validateReferenceIntentReadback({
        handoff: handoffPlan ?? {},
        report: verifyReport,
        rowsFile: finalRowsFile,
        datasetType: asText(handoffPlan?.dataset_type),
        targetUserId,
        resolveFile: resolveRepoPath,
        relativePath: repoRelativePath,
      });
    } catch {
      blockers.push({
        code: "reference_intent_evidence_invalid",
        message:
          "Post-write verification must retain the same current consumer, intent, precommit and review evidence as its handoff.",
      });
    }
    const inputPath = resolveRepoPath(reportInputPath(verifyReport));
    const counts = isJsonRecord(verifyReport.counts) ? verifyReport.counts : null;
    const rawBlockersValid =
      verifyReport.blockers === undefined || Array.isArray(verifyReport.blockers);
    const blockerArrayLen = Array.isArray(verifyReport.blockers) ? verifyReport.blockers.length : 0;
    const blockerCount =
      counts && counts.blockers !== undefined
        ? strictNonNegativeInt(counts.blockers)
        : rawBlockersValid
          ? blockerArrayLen
          : null;
    const rootReadbackCount =
      counts && counts.root_readback_checks !== undefined
        ? strictNonNegativeInt(counts.root_readback_checks)
        : null;
    const rootPayloadMismatches =
      counts && counts.root_payload_mismatches !== undefined
        ? strictNonNegativeInt(counts.root_payload_mismatches)
        : null;

    if (!inputPath || !sameResolvedPath(inputPath, finalRowsFile)) {
      blockers.push({
        code: "post_write_verify_input_mismatch",
        message: "Post-write verification input must match the handoff final rows file.",
        post_write_verify_report: repoRelativePath(verifyReportPath),
        expected_input: repoRelativeMaybe(finalRowsFile),
        actual_input: inputPath ? repoRelativeMaybe(inputPath) : null,
      });
    }
    if (verifyReport.status !== "passed_remote_verification") {
      blockers.push({
        code: "post_write_verify_not_passed",
        message: `Post-write verification status is ${verifyReport.status ?? "missing"}.`,
        post_write_verify_report: repoRelativePath(verifyReportPath),
      });
    }
    if (!rawBlockersValid || blockerCount !== 0 || blockerArrayLen > 0) {
      blockers.push({
        code: "post_write_verify_blockers_present",
        message: `Post-write verification contains ${blockerCount ?? "invalid"} blockers.`,
        post_write_verify_report: repoRelativePath(verifyReportPath),
      });
    }
    if (rootReadbackCount !== expectedRows || expectedRows <= 0) {
      blockers.push({
        code: "post_write_verify_root_readback_incomplete",
        message: `Post-write verification has ${rootReadbackCount ?? "invalid"} root readback checks; expected exactly ${expectedRows}.`,
        post_write_verify_report: repoRelativePath(verifyReportPath),
      });
    }
    if (rootPayloadMismatches !== 0) {
      blockers.push({
        code: "post_write_verify_payload_mismatch",
        message: `Post-write verification root payload mismatches: ${rootPayloadMismatches ?? "missing"}.`,
        post_write_verify_report: repoRelativePath(verifyReportPath),
      });
    }

    const { isTypedVerify } = validateCloseoutVerifyHeader({
      verifyReport,
      handoffPlan,
      verifyReportPath,
      finalRowsSha256,
      targetUserId,
      expectedStateCode,
      executionEnvironment,
      blockers,
    });

    const checksFile = resolveRepoPath(verifyReport.files?.checks);
    if (!checksFile || !fileExists(checksFile)) {
      blockers.push({
        code: "post_write_verify_checks_missing",
        message:
          "Post-write closeout requires the remote-verification.jsonl checks file to prove --compare-root-payload hashes.",
        post_write_verify_report: repoRelativePath(verifyReportPath),
        checks_file: verifyReport.files?.checks ?? null,
      });
      return { checksFile: null, readbackChecks: [], uniqueReadbackCount: 0 };
    }
    if (!sameResolvedPath(path.dirname(checksFile), path.dirname(verifyReportPath))) {
      blockers.push({
        code: "post_write_verify_checks_outside_report_dir",
        message:
          "Post-write verify checks file must reside in the same directory as the verify report.",
        post_write_verify_report: repoRelativePath(verifyReportPath),
        checks_file: repoRelativePath(checksFile),
      });
      return { checksFile: null, readbackChecks: [], uniqueReadbackCount: 0 };
    }

    const checks = readJsonLines(checksFile) as RootReadbackCheck[];
    if (
      Array.isArray(verifyReport.checks) &&
      JSON.stringify(verifyReport.checks) !== JSON.stringify(checks)
    ) {
      blockers.push({
        code: "post_write_verify_checks_conflict",
        message: "Inline verify report checks disagree with remote-verification.jsonl.",
        checks_file: repoRelativePath(checksFile),
      });
    }
    validateCloseoutVerifyChecks({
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
    });
    const readbackChecks = checks.filter(
      (check) => check?.role === "root" && String(check?.path ?? "").endsWith("#readback"),
    );
    if (readbackChecks.length !== expectedRows) {
      blockers.push({
        code: "post_write_verify_readback_check_rows_missing",
        message: `Post-write check file contains ${readbackChecks.length} root readback checks; expected exactly ${expectedRows}.`,
        checks_file: repoRelativePath(checksFile),
      });
    }

    for (const check of readbackChecks) {
      const localHash = asText(check.local_payload_sha256);
      const remoteHash = asText(check.remote_payload_sha256);
      if (check.status !== "ok") {
        blockers.push({
          code: "post_write_verify_readback_check_not_ok",
          message: `Readback check for ${check.table}:${check.id}@${check.version} is ${check.status ?? "missing"}.`,
          checks_file: repoRelativePath(checksFile),
          row_index: check.row_index ?? null,
        });
      }
      if (!localHash || !remoteHash || localHash !== remoteHash) {
        blockers.push({
          code: "post_write_verify_compare_root_payload_not_proven",
          message:
            "Readback check is missing equal local/remote payload hashes, so --compare-root-payload was not proven.",
          checks_file: repoRelativePath(checksFile),
          row_index: check.row_index ?? null,
          table: check.table ?? null,
          id: check.id ?? null,
        });
      }
      if (targetUserId && check.remote_user_id !== targetUserId) {
        blockers.push({
          code: "post_write_verify_owner_not_proven",
          message: `Readback owner ${check.remote_user_id ?? "missing"} does not match ${targetUserId}.`,
          checks_file: repoRelativePath(checksFile),
          row_index: check.row_index ?? null,
        });
      }
      if (
        expectedStateCode !== null &&
        (typeof check.remote_state_code !== "number" ||
          check.remote_state_code !== expectedStateCode)
      ) {
        blockers.push({
          code: "post_write_verify_state_code_not_proven",
          message: `Readback state_code ${check.remote_state_code ?? "missing"} does not match ${expectedStateCode}.`,
          checks_file: repoRelativePath(checksFile),
          row_index: check.row_index ?? null,
        });
      }
    }
    const uniqueProof = validateUniqueRootReadbacks({
      intended: intendedRoots,
      checks: readbackChecks,
      targetUserId,
      expectedStateCode: expectedStateCode as number,
      allowTraceHashOnlyNormalization,
    });
    blockers.push(...uniqueProof.blockers);

    return {
      checksFile,
      readbackChecks,
      uniqueReadbackCount: uniqueProof.uniqueReadbackCount,
      ...(referenceArtifacts.length ? { referenceArtifacts } : {}),
    };
  }

  function validateHandoffFinalRowsArtifact({
    handoffPlan,
    finalRowsFile,
    blockers,
  }: {
    handoffPlan: ReportValue;
    finalRowsFile: string;
    blockers: JsonRecord[];
  }): FoundryArtifactFact | null {
    const artifact = handoffPlan.final_rows_artifact;
    if (
      !artifact ||
      !isJsonRecord(artifact) ||
      typeof artifact.path !== "string" ||
      !Number.isSafeInteger(artifact.bytes) ||
      Number(artifact.bytes) < 0 ||
      typeof artifact.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(artifact.sha256)
    ) {
      blockers.push({
        code: "handoff_final_rows_artifact_missing_or_invalid",
        message: "Post-write closeout requires handoff final_rows_artifact path/bytes/SHA-256.",
      });
      return null;
    }
    const artifactPath = resolveRepoPath(artifact.path);
    if (!artifactPath || !sameResolvedPath(artifactPath, finalRowsFile)) {
      blockers.push({
        code: "handoff_final_rows_artifact_path_mismatch",
        message: "Handoff final_rows_artifact path must resolve to the exact final rows file.",
        expected_rows: repoRelativeMaybe(finalRowsFile),
        artifact_path: artifact.path,
      });
      return null;
    }
    const current = createFileArtifactFact({
      role: "final_rows",
      path: artifact.path,
      filePath: finalRowsFile,
    });
    if (current.bytes !== artifact.bytes) {
      blockers.push({
        code: "handoff_final_rows_artifact_bytes_drift",
        message: "Final rows byte length changed after commit handoff.",
        expected_bytes: artifact.bytes,
        actual_bytes: current.bytes,
      });
    }
    if (current.sha256 !== artifact.sha256) {
      blockers.push({
        code: "handoff_final_rows_artifact_sha256_drift",
        message: "Final rows bytes changed after commit handoff.",
        expected_sha256: artifact.sha256,
        actual_sha256: current.sha256,
      });
    }
    return current;
  }

  function runDatasetPostWriteCloseout(options: PostWriteCloseoutOptions): JsonRecord {
    if (options.help) {
      return {
        schema_version: 1,
        status: "help",
        command: "dataset-post-write-closeout",
        usage: [
          "node src/dev-cli.ts dataset-post-write-closeout --handoff-plan <dataset-commit-handoff-plan.json> --commit-report <summary-or-sync-report.json> --post-write-verify-report <remote-verification-report.json> --out-dir <closeout-dir> --ledger-dir <task-import-ledger-dir>",
        ],
        purpose:
          "Close an explicit remote write only after Foundry handoff, CLI commit report, and post-write verify-root-payload evidence prove the exact same final rows were written and read back.",
        remote_write_mode: "read-only",
      };
    }

    const handoffArtifact = readJsonArtifactOption(
      options.handoffPlan || options.plan || options.input,
    );
    const commitArtifact = readJsonArtifactOption(
      options.commitReport || options.commit || options.writeReport,
    );
    const verifyArtifact = readJsonArtifactOption(
      options.postWriteVerifyReport || options.verifyReport || options.remoteVerifyReport,
    );
    if (!handoffArtifact) {
      throw new Error(
        "--handoff-plan is required and must point to dataset-commit-handoff-plan.json.",
      );
    }
    if (!commitArtifact) {
      throw new Error("--commit-report is required and must point to the CLI commit report JSON.");
    }
    if (!verifyArtifact) {
      throw new Error(
        "--post-write-verify-report is required and must point to remote-verification-report.json.",
      );
    }

    const handoffPlan = handoffArtifact.value;
    const datasetType = String(options.type || handoffPlan.dataset_type || "")
      .trim()
      .toLowerCase();
    if (
      !["support", "contact", "source", "process", "flow", "lifecyclemodel"].includes(datasetType)
    ) {
      throw new Error(
        `Unsupported dataset type for post-write closeout: ${datasetType || "(missing)"}.`,
      );
    }
    const outDir = resolveRepoPath(
      options.outDir || path.join(path.dirname(handoffArtifact.path), "post-write-closeout"),
    )!;
    const handoffRowsFile = resolveRepoPath(handoffPlan.final_rows_file);
    const optionRowsFile = options.rowsFile ? resolveRepoPath(options.rowsFile) : null;
    const finalRowsFile = handoffRowsFile ?? optionRowsFile;
    const finalizeArtifact = readJsonArtifactOption(
      options.finalizeReport || handoffPlan.finalize_report,
    );
    const mutationArtifact = readJsonArtifactOption(
      options.mutationManifest || handoffPlan.mutation_manifest,
    );
    const finalizeReport = finalizeArtifact?.value ?? null;
    const mutationManifest = mutationArtifact?.value ?? null;
    const handoffVerifiedUserId = asText(handoffPlan.verified_user_id);
    const handoffUserId = asText(handoffPlan.target_user_id);
    const optionUserId = asText(options.targetUserId);
    const envVerifiedUserId = asText(executionEnvironment.FOUNDRY_VERIFIED_USER_ID);
    const envTargetUserId = asText(executionEnvironment.FOUNDRY_TARGET_USER_ID);
    const handoffProjectRef = asText(handoffPlan.verified_project_ref);
    const envProjectRef = asText(executionEnvironment.FOUNDRY_VERIFIED_PROJECT_REF);
    const userSources = [
      handoffVerifiedUserId,
      handoffUserId,
      optionUserId,
      envVerifiedUserId,
      envTargetUserId,
    ].filter(Boolean);
    const projectSources = [handoffProjectRef, envProjectRef].filter(Boolean);
    const targetUserId = handoffUserId || optionUserId || handoffVerifiedUserId;
    const handoffStateText = asText(handoffPlan.expected_state_code);
    const optionStateText = asText(options.stateCode);
    const expectedStateCodeText = handoffStateText || optionStateText;
    const expectedStateCode =
      expectedStateCodeText === "" || !/^\d+$/u.test(expectedStateCodeText)
        ? null
        : Number(expectedStateCodeText);
    const blockers: JsonRecord[] = [];
    if (
      (handoffRowsFile && optionRowsFile && !sameResolvedPath(handoffRowsFile, optionRowsFile)) ||
      new Set(userSources).size > 1 ||
      new Set(projectSources).size > 1 ||
      (handoffStateText && optionStateText && handoffStateText !== optionStateText)
    ) {
      blockers.push({
        code: "post_write_closeout_handoff_option_mismatch",
        message:
          "Caller closeout options or verified environment disagree with the authoritative handoff plan.",
      });
    }
    const handoffAccountMode = asText(handoffPlan.account_mode).toLowerCase() || "ordinary";
    const environmentAccountMode = asText(executionEnvironment.FOUNDRY_ACCOUNT_MODE).toLowerCase();
    if (environmentAccountMode && environmentAccountMode !== handoffAccountMode) {
      blockers.push({
        code: "handoff_account_mode_mismatch",
        message: "Post-write closeout account mode must match the receipt-bound handoff mode.",
      });
    }
    const productionTestAccount =
      handoffAccountMode === "production-test" ||
      environmentAccountMode === "production-test" ||
      ["1", "true"].includes(String(options.productionCase || ""));

    if (handoffPlan.status !== "ready_for_explicit_commit") {
      blockers.push({
        code: "handoff_plan_not_ready",
        message: `Handoff plan status is ${handoffPlan.status ?? "missing"}.`,
        handoff_plan: repoRelativePath(handoffArtifact.path),
      });
    }
    if (!finalRowsFile || !fileExists(finalRowsFile)) {
      blockers.push({
        code: "final_rows_missing",
        message: "Post-write closeout requires the exact final rows file from handoff.",
        final_rows_file: handoffPlan.final_rows_file ?? null,
      });
    }
    const finalRowsArtifact =
      finalRowsFile && fileExists(finalRowsFile)
        ? validateHandoffFinalRowsArtifact({ handoffPlan, finalRowsFile, blockers })
        : null;
    if (!targetUserId) {
      blockers.push({
        code: "target_user_id_missing",
        message: "Post-write closeout requires target_user_id from handoff or options.",
      });
    }
    if (expectedStateCodeText === "" || expectedStateCode === null) {
      blockers.push({
        code: "state_code_missing",
        message: "Post-write closeout requires expected_state_code from handoff or options.",
      });
    } else if (expectedStateCode !== 0) {
      blockers.push({
        code: "post_write_closeout_state_code_not_draft",
        message: `Post-write closeout only accepts draft writes (expected_state_code=0); received ${expectedStateCode}.`,
      });
    }
    if (!finalizeArtifact) {
      blockers.push({
        code: "finalize_report_missing",
        message:
          "Post-write closeout requires the finalize report referenced by the handoff so AI/context prewrite gates remain attached to the committed import.",
        finalize_report: handoffPlan.finalize_report ?? null,
      });
    }
    if (!mutationArtifact) {
      blockers.push({
        code: "mutation_manifest_missing",
        message:
          "Post-write closeout requires the mutation manifest referenced by the handoff so exact-scope AI/context evidence remains attached to the committed import.",
        mutation_manifest: handoffPlan.mutation_manifest ?? null,
      });
    }
    if (finalizeReport && finalizeReport.status !== "ready_for_remote_write") {
      blockers.push({
        code: "finalize_report_not_ready",
        message: `Finalize report status is ${finalizeReport.status ?? "missing"}.`,
        finalize_report: repoRelativeMaybe(finalizeArtifact?.path),
      });
    }
    if (mutationManifest && mutationManifest.status !== "ready_for_remote_write") {
      blockers.push({
        code: "mutation_manifest_not_ready",
        message: `Mutation manifest status is ${mutationManifest.status ?? "missing"}.`,
        mutation_manifest: repoRelativeMaybe(mutationArtifact?.path),
      });
    }
    if (finalizeReport && finalRowsFile) {
      const finalizeRowsFile = resolveRepoPath(
        finalizeReport.files?.final_rows ||
          finalizeReport.final_rows_file ||
          finalizeReport.rows_file,
      );
      if (!finalizeRowsFile || !sameResolvedPath(finalizeRowsFile, finalRowsFile)) {
        blockers.push({
          code: "finalize_report_rows_mismatch",
          message: "Finalize report final rows must match the handoff final rows file.",
          finalize_report: repoRelativeMaybe(finalizeArtifact?.path),
          expected_rows: repoRelativeMaybe(finalRowsFile),
          actual_rows: finalizeRowsFile ? repoRelativeMaybe(finalizeRowsFile) : null,
        });
      }
    }
    if (mutationManifest && finalRowsFile) {
      const mutationRowsFile = resolveRepoPath(
        mutationManifest.rows_file ||
          mutationManifest.files?.final_rows ||
          mutationManifest.files?.rows_file,
      );
      if (!mutationRowsFile || !sameResolvedPath(mutationRowsFile, finalRowsFile)) {
        blockers.push({
          code: "mutation_manifest_rows_mismatch",
          message: "Mutation manifest rows_file must match the handoff final rows file.",
          mutation_manifest: repoRelativeMaybe(mutationArtifact?.path),
          expected_rows: repoRelativeMaybe(finalRowsFile),
          actual_rows: mutationRowsFile ? repoRelativeMaybe(mutationRowsFile) : null,
        });
      }
    }
    const closeoutProfile = asText(
      handoffPlan.profile ?? finalizeReport?.profile ?? mutationManifest?.profile,
    );
    const postWriteFullContextCheck = fullContextProofCheck({
      profileId: closeoutProfile,
      datasetType,
      mutationArtifact,
      codePrefix: "post_write_closeout",
    });
    blockers.push(...postWriteFullContextCheck.blockers);

    const expectedRows =
      finalRowsFile && fileExists(finalRowsFile) ? countRowsFile(finalRowsFile) : 0;
    const intendedRoots: IntendedRoot[] = [];
    const intendedPayloads: JsonRecord[] = [];
    if (finalRowsFile && fileExists(finalRowsFile)) {
      readRowsFile(finalRowsFile).forEach((rawRow, rowIndex) => {
        const strict = unwrapStrictDatasetRow(rawRow, datasetType);
        if (!strict.ok || !strict.id || !strict.version) {
          blockers.push({
            code: "intended_root_identity_missing",
            message: `Final row ${rowIndex} lacks strict canonical embedded dataset identity.`,
            row_index: rowIndex,
          });
          return;
        }
        const row = strict.payload;
        const rootType = rootTypeAndTable(row, datasetType);
        if (!rootType.table) {
          blockers.push({
            code: "intended_root_identity_missing",
            message: `Final row ${rowIndex} does not expose one supported root identity.`,
            row_index: rowIndex,
          });
          return;
        }
        const acceptedNormalization = normalizeAllowedTraceHashDifference(row);
        intendedPayloads.push(row);
        intendedRoots.push({
          rowIndex,
          table: rootType.table,
          id: strict.id,
          version: strict.version,
          payloadSha256: canonicalPayloadSha256(row),
          acceptedNormalizedPayloadSha256:
            acceptedNormalization.removed_paths.length > 0
              ? acceptedNormalization.normalized_sha256
              : null,
          acceptedNormalizedRemovedPaths: acceptedNormalization.removed_paths,
        });
      });
    }
    if (expectedRows <= 0) {
      blockers.push({
        code: "final_rows_empty",
        message: "Post-write closeout requires at least one final row.",
        final_rows_file: repoRelativeMaybe(finalRowsFile),
      });
    }

    let rootProof: {
      checksFile: string | null;
      readbackChecks: RootReadbackCheck[];
      uniqueReadbackCount: number;
    } = { checksFile: null, readbackChecks: [], uniqueReadbackCount: 0 };
    let sameIdRecovery = false;
    if (finalRowsFile && fileExists(finalRowsFile)) {
      sameIdRecovery = validateCommitReportForCloseout({
        commitReport: commitArtifact.value,
        commitReportPath: commitArtifact.path,
        datasetType,
        finalRowsFile,
        finalRowsSha256: finalRowsArtifact?.sha256 ?? null,
        expectedRows,
        intendedRoots,
        blockers,
        handoffPlan,
        targetUserId,
        expectedStateCode,
      }).sameIdRecovery;
      rootProof = validatePostWriteVerifyForCloseout({
        verifyReport: verifyArtifact.value,
        handoffPlan,
        verifyReportPath: verifyArtifact.path,
        finalRowsFile,
        finalRowsSha256: finalRowsArtifact?.sha256 ?? null,
        expectedRows,
        targetUserId,
        expectedStateCode,
        intendedRoots,
        intendedPayloads,
        allowTraceHashOnlyNormalization: !productionTestAccount && !sameIdRecovery,
        blockers,
      });
    }

    const traceQueues = validateTraceQueuesForCloseout({
      handoffPlan,
      finalizeReport,
      mutationManifest,
      datasetType,
      finalRowsFile,
      blockers,
    });

    const reportPath = path.join(outDir, "dataset-post-write-closeout-report.json");
    const report = buildPostWriteCloseoutReportPayload({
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
      productionTestAccount: productionTestAccount || sameIdRecovery,
      expectedRows,
      uniqueReadbackCount: rootProof.uniqueReadbackCount,
      traceQueues,
      postWriteFullContextRequired: postWriteFullContextCheck.required,
      reportPath,
    });
    const importLedger = writeCloseoutImportLedger
      ? writeCloseoutImportLedger({
          report,
          reportPath,
          ledgerDir: resolveRepoPath(
            options.ledgerDir || options.importLedgerDir || path.join(outDir, "import-ledger"),
          ),
        })
      : { status: "skipped", files: {}, counts: { entries_written: 0 } };
    const finalReport = {
      ...report,
      counts: {
        ...report.counts,
        import_ledger_entries: importLedger.counts?.entries_written ?? 0,
      },
      files: {
        ...report.files,
        import_ledger: importLedger.files ?? {},
      },
    };
    writeJson(reportPath, finalReport);
    return finalReport;
  }

  return {
    runDatasetPostWriteCloseout,
    validatePostWriteVerifyForCloseout,
    validateCommitReportForCloseout,
  };
}
