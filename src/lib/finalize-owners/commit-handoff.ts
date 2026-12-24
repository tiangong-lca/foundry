import path from "node:path";
import fs from "node:fs";
import {
  assertReferenceIntentSelection,
  readHandoffReferenceEvidence,
} from "./handoff-reference-intent.ts";
import { reconcileCommitHandoffInputs } from "./post-write-commit-report.ts";
import { reconcileUpstreamFinalRowsArtifacts } from "./ready-scope-authority.ts";
import process from "node:process";
import { createFileArtifactFact, createFoundryCommandSpec } from "../foundry-command-spec.ts";
import type { TraceQueueCoverageValidator } from "../trace-coverage.ts";
import {
  taskAuthorizationAllows,
  taskAuthorizationMatches,
  taskAuthorizationWaivesQa,
} from "../task-authorization.ts";
import { datasetIdentity, detectDatasetType } from "../import-curation/internal/dataset-payload.ts";
import { readRows } from "../import-curation/internal/runtime-io.ts";
import { flowPrewriteIdentityBlockers } from "../import-curation/internal/workflow-identity-preflight.ts";
import {
  assertExecutionContractSelection,
  readNativeDraftHandoff,
  reserveNativeHandoffDirectory,
  nativeDraftCommitArguments,
} from "./native-draft-handoff.ts";
import { detectRemovedV4BatchCommandWithPrefix } from "./typed-cli-v4-stage.ts";

type JsonRecord = Record<string, unknown>;

type CountRecord = Record<string, unknown> & {
  location_audit_blockers?: unknown;
  write_candidates?: unknown;
  unresolved_trace_entries?: unknown;
  source_exchange_completeness_entries?: unknown;
  source_reference_rewrites?: unknown;
};

type FileRecord = Record<string, unknown> & {
  final_rows?: unknown;
  mutation_manifest?: unknown;
  unresolved_traces?: unknown;
  source_exchange_completeness_traces?: unknown;
  source_reference_rewrites?: unknown;
};

type HandoffArtifactValue = JsonRecord & {
  status?: unknown;
  dataset_type?: unknown;
  profile?: unknown;
  target_user_id?: unknown;
  final_rows_file?: unknown;
  counts?: CountRecord;
  files?: FileRecord;
};

type JsonArtifact = {
  path: string;
  value: HandoffArtifactValue;
};

type FullContextCheck = {
  required: boolean;
  blockers: JsonRecord[];
};

type CliCommand = {
  command: string;
  args: string[];
};

type CommitCommandDependencies = {
  appendOption?: (args: string[], option: string, value: unknown) => unknown;
  resolveTiangongLcaCliBin?: () => string;
  resolveTiangongLcaCliCommand?: () => CliCommand;
  targetUserId?: string | null;
  allowAccountLocalSupportAndElementary?: boolean;
};

export type CommitHandoffOptions = Record<string, unknown> & {
  help?: unknown;
  finalizeReport?: unknown;
  report?: unknown;
  input?: unknown;
  type?: unknown;
  outDir?: unknown;
  rowsFile?: unknown;
  finalRowsFile?: unknown;
  mutationManifest?: unknown;
  targetUserId?: unknown;
  accountMode?: unknown;
  stateCode?: unknown;
  expectedStateCode?: unknown;
  rootPolicy?: unknown;
  remoteRootPolicy?: unknown;
};

export type CommitHandoffFactoryDependencies = {
  executionEnvironment?: NodeJS.ProcessEnv;
  allowExternalCommandSubstitution?: boolean;
  appendOption: (args: string[], option: string, value: unknown) => unknown;
  asText: (value: unknown) => string;
  countJsonLinesFile: (filePath: string) => number;
  fileExists: (filePath: string) => boolean;
  fullContextProofCheck: (input: JsonRecord) => FullContextCheck;
  nowIso: () => string;
  profileFor?: (
    repoRoot: string,
    profileId: string,
    overrides: JsonRecord,
  ) => { authorization?: unknown; rulesSha256?: string } | null;
  readJsonArtifactOption: (value: unknown) => JsonArtifact | null;
  repoRelativePath: (filePath: string) => string;
  repoRoot: string;
  resolveRepoPath: (value: unknown) => string | null;
  resolveTiangongLcaCliCommand?: () => CliCommand;
  resolveTiangongLcaCliBin: () => string;
  shellQuote: (value: unknown) => string;
  validateTraceQueueCoverageForRows: TraceQueueCoverageValidator;
  writeJson: (filePath: string, value: unknown) => unknown;
};

function commitCommandForDatasetType(
  datasetType: string,
  rowsFile: string,
  outDir: string,
  {
    appendOption,
    resolveTiangongLcaCliBin,
    resolveTiangongLcaCliCommand,
    targetUserId = null,
    allowAccountLocalSupportAndElementary = false,
  }: CommitCommandDependencies = {},
): string[] {
  const cliPrefix = () => {
    if (resolveTiangongLcaCliCommand) {
      const cli = resolveTiangongLcaCliCommand();
      return [cli.command, ...cli.args];
    }
    return [resolveTiangongLcaCliBin!()];
  };
  if (["unitgroup", "flowproperty"].includes(datasetType)) {
    if (!allowAccountLocalSupportAndElementary) {
      throw new Error(
        `${datasetType} rows are reference-only for Foundry imports and cannot be committed through dataset save-draft.`,
      );
    }
    return [
      ...cliPrefix(),
      "dataset",
      "save-draft",
      "--type",
      datasetType,
      "--input",
      rowsFile,
      "--out-dir",
      path.join(outDir, "commit", `${datasetType}-save-draft`),
      "--allow-account-local-support",
      "--commit",
      "--json",
    ];
  }
  if (["support", "contact", "source"].includes(datasetType)) {
    const args = [
      ...cliPrefix(),
      "dataset",
      "save-draft",
      "--type",
      datasetType === "support" ? "auto" : datasetType,
      "--input",
      rowsFile,
      "--out-dir",
      path.join(outDir, "commit", `${datasetType}-save-draft`),
      "--commit",
      "--json",
    ];
    if (datasetType === "support" && allowAccountLocalSupportAndElementary) {
      args.push("--allow-account-local-support");
    }
    return args;
  }
  const commitDir = (name: string) => path.join(outDir, "commit", name);
  const spec =
    datasetType === "flow"
      ? { cmd: ["flow", "publish-version"], flag: "--input-file", dir: "flow-publish-version" }
      : datasetType === "lifecyclemodel"
        ? {
            cmd: ["lifecyclemodel", "save-draft"],
            flag: "--input",
            dir: "lifecyclemodel-save-draft",
          }
        : { cmd: ["process", "save-draft"], flag: "--input", dir: "process-save-draft" };
  const args = [
    ...cliPrefix(),
    ...spec.cmd,
    spec.flag,
    rowsFile,
    "--out-dir",
    commitDir(spec.dir),
    "--commit",
    "--json",
  ];
  if (datasetType !== "lifecyclemodel") appendOption!(args, "--target-user-id", targetUserId);
  return args;
}

export function createCommitHandoffCommands({
  executionEnvironment = process.env,
  allowExternalCommandSubstitution = false,
  appendOption,
  asText,
  countJsonLinesFile,
  fileExists,
  fullContextProofCheck,
  nowIso,
  profileFor,
  readJsonArtifactOption,
  repoRelativePath,
  repoRoot,
  resolveRepoPath,
  resolveTiangongLcaCliCommand,
  resolveTiangongLcaCliBin,
  shellQuote: _shellQuote,
  validateTraceQueueCoverageForRows,
  writeJson,
}: CommitHandoffFactoryDependencies) {
  function validateTraceQueuesForCommitHandoff({
    datasetType,
    finalRowsFile,
    traceFiles,
    counts,
    blockers,
  }: {
    datasetType: string;
    finalRowsFile: string | null;
    traceFiles: Record<string, unknown>;
    counts: CountRecord;
    blockers: JsonRecord[];
  }): void {
    for (const [key, expectedCount] of [
      ["unresolved_traces", Number(counts.unresolved_trace_entries ?? 0) || 0],
      [
        "source_exchange_completeness_traces",
        Number(counts.source_exchange_completeness_entries ?? 0) || 0,
      ],
      ["source_reference_rewrites", Number(counts.source_reference_rewrites ?? 0) || 0],
    ] as const) {
      const queuePath = traceFiles?.[key];
      const resolved = resolveRepoPath(queuePath);
      if (!resolved) {
        if (expectedCount > 0) {
          blockers.push({
            code: "commit_handoff_trace_queue_missing",
            message: `${key} has ${expectedCount} entries but no queue file is recorded before commit handoff.`,
            trace_queue: key,
          });
        }
        continue;
      }
      if (!fileExists(resolved)) {
        blockers.push({
          code: "commit_handoff_trace_queue_file_missing",
          message: `${key} is recorded but the queue file is not readable before commit handoff.`,
          trace_queue: key,
          file: queuePath,
        });
        continue;
      }
      const actualCount = countJsonLinesFile(resolved);
      if (actualCount < expectedCount) {
        blockers.push({
          code: "commit_handoff_trace_queue_count_incomplete",
          message: `${key} has ${actualCount} JSONL rows; expected at least ${expectedCount} before commit handoff.`,
          trace_queue: key,
          file: repoRelativePath(resolved),
        });
      }
    }

    if (finalRowsFile && fileExists(finalRowsFile)) {
      validateTraceQueueCoverageForRows({
        datasetType,
        finalRowsFile,
        traceQueues: traceFiles,
        counts,
        blockers,
      });
    }
  }

  function runDatasetCommitHandoffPlan(options: CommitHandoffOptions): JsonRecord {
    assertExecutionContractSelection(options);
    assertReferenceIntentSelection(options);
    if (options.help) {
      return {
        schema_version: 1,
        status: "help",
        command: "dataset-commit-handoff-plan",
        usage: [
          "node src/dev-cli.ts dataset-commit-handoff-plan --finalize-report <dataset-post-authoring-finalize-report.json> --out-dir <handoff-dir>",
          "node src/dev-cli.ts dataset-commit-handoff-plan --finalize-report <dataset-post-authoring-finalize-report.json> --state-code <expected-state-code> --out-dir <handoff-dir>",
          "node src/dev-cli.ts dataset-commit-handoff-plan --finalize-report <report.json> --execution-contract-file <native-insert-contract.json> --out-dir <new-handoff-dir>",
        ],
        purpose:
          "Build a read-only explicit commit handoff plan from a ready post-authoring finalize report. It never writes the database.",
        remote_write_mode: "read-only",
      };
    }

    const finalizeArtifact = readJsonArtifactOption(
      options.finalizeReport || options.report || options.input,
    );
    if (!finalizeArtifact) {
      throw new Error(
        "--finalize-report is required and must point to dataset-post-authoring-finalize-report.json.",
      );
    }
    const finalizeReport = finalizeArtifact.value;
    const finalizeDir = path.dirname(finalizeArtifact.path);
    const outDir = resolveRepoPath(options.outDir || path.join(finalizeDir, "commit-handoff"))!;
    const mutationArtifact = readJsonArtifactOption(
      options.mutationManifest || finalizeReport.files?.mutation_manifest,
    );
    const reconciled = reconcileCommitHandoffInputs({
      options,
      finalizeReport,
      mutationReport: mutationArtifact?.value ?? null,
      executionEnvironment,
      asText,
      resolveRepoPath,
    });
    const datasetType = reconciled.datasetType;
    if (
      !["contact", "source", "support", "process", "flow", "lifecyclemodel"].includes(datasetType)
    ) {
      throw new Error(
        `Unsupported dataset type for commit handoff: ${datasetType || "(missing)"}.`,
      );
    }
    const finalRowsFile = reconciled.finalRowsFile;
    const targetUserId = reconciled.targetUserId;
    const verifiedProjectRef = reconciled.verifiedProjectRef;
    const verifiedUserId = asText(executionEnvironment.FOUNDRY_VERIFIED_USER_ID);
    const accountMode =
      asText(options.accountMode || executionEnvironment.FOUNDRY_ACCOUNT_MODE).toLowerCase() ||
      "ordinary";
    const explicitStateCode = asText(options.stateCode ?? options.expectedStateCode);
    const stateCode = explicitStateCode || "0";
    const stateCodeSource = explicitStateCode ? "explicit_option" : "default_draft_write_state";
    const contractFile =
      typeof options.executionContractFile === "string"
        ? resolveRepoPath(options.executionContractFile)
        : null;
    if (contractFile && fileExists(outDir))
      throw new Error("--execution-contract-file requires a fresh handoff output directory.");
    const native =
      contractFile && finalRowsFile
        ? readNativeDraftHandoff({
            contractFile,
            rowsFile: finalRowsFile,
            datasetType,
            targetUserId,
            verifiedProjectRef,
            stateCode,
            relativePath: repoRelativePath,
          })
        : null;
    const reference = readHandoffReferenceEvidence({
      finalize: finalizeReport,
      options,
      rowsFile: finalRowsFile,
      datasetType,
      targetUserId,
      projectRef: verifiedProjectRef,
      resolveFile: resolveRepoPath,
      relativePath: repoRelativePath,
    });
    if (reference && fs.existsSync(outDir))
      throw new Error("--reference-intent-file requires a fresh handoff output directory.");
    const commitSupportsTargetUserId = !native && ["flow", "process"].includes(datasetType);
    const blockers: JsonRecord[] = [...reconciled.blockers];

    if (finalizeReport.status !== "ready_for_remote_write") {
      blockers.push({
        code: "finalize_report_not_ready",
        message: `Finalize report status is ${finalizeReport.status ?? "missing"}.`,
        report: repoRelativePath(finalizeArtifact.path),
      });
    }
    const locationAuditBlockers = Number(finalizeReport.counts?.location_audit_blockers ?? 0);
    if (!Number.isFinite(locationAuditBlockers) || locationAuditBlockers !== 0) {
      blockers.push({
        code: "location_audit_blockers_present",
        message: `Finalize report still records ${
          Number.isFinite(locationAuditBlockers) ? locationAuditBlockers : "unknown"
        } location audit blockers; all rows must satisfy tidas_locations_category.json before commit handoff.`,
        report: repoRelativePath(finalizeArtifact.path),
      });
    }
    if (!mutationArtifact) {
      blockers.push({
        code: "mutation_manifest_required",
        message:
          "Commit handoff requires the dataset-mutation-manifest referenced by finalize report.",
      });
    } else if (mutationArtifact.value?.status !== "ready_for_remote_write") {
      blockers.push({
        code: "mutation_manifest_not_ready",
        message: `Mutation manifest status is ${mutationArtifact.value?.status ?? "missing"}.`,
        report: repoRelativePath(mutationArtifact.path),
      });
    }
    if (!finalRowsFile || !fileExists(finalRowsFile)) {
      blockers.push({
        code: "final_rows_missing",
        message: "Commit handoff requires readable final rows from the finalize report.",
        rows_file: finalizeReport.files?.final_rows ?? finalizeReport.final_rows_file ?? null,
      });
    }
    if (!targetUserId) {
      blockers.push({
        code: "target_user_id_required",
        message:
          "Commit handoff requires explicit target_user_id evidence from mutation manifest or options.",
      });
    }
    if (stateCode !== "0") {
      blockers.push({
        code: "expected_state_code_not_draft",
        message: `Commit handoff only authorizes draft writes (expected_state_code=0); received ${stateCode}.`,
      });
    }
    if (!["ordinary", "production-test"].includes(accountMode)) {
      blockers.push({
        code: "account_mode_invalid",
        message: `Unsupported receipt-bound account mode: ${accountMode}.`,
      });
    }
    const handoffFullContextCheck = fullContextProofCheck({
      profileId: finalizeReport.profile ?? mutationArtifact?.value?.profile,
      datasetType,
      mutationArtifact,
      codePrefix: "commit_handoff",
    });
    blockers.push(...handoffFullContextCheck.blockers);

    const handoffProfileId = asText(
      finalizeReport.profile ?? mutationArtifact?.value?.profile ?? "generic",
    )
      .trim()
      .toLowerCase();
    const handoffProfile =
      typeof profileFor === "function"
        ? profileFor(repoRoot, handoffProfileId, { ...options, rowsFile: finalRowsFile })
        : null;
    const authorization = handoffProfile?.authorization;
    if (
      mutationArtifact?.value.profile &&
      asText(mutationArtifact.value.profile).trim().toLowerCase() !== handoffProfileId
    ) {
      blockers.push({
        code: "task_profile_mismatch",
        message: "Finalize and mutation reports must name the same task profile.",
      });
    }
    const requiredQaWaivers = mutationArtifact?.value.required_qa_waiver_codes;
    if (
      requiredQaWaivers !== undefined &&
      (!Array.isArray(requiredQaWaivers) ||
        requiredQaWaivers.length === 0 ||
        !requiredQaWaivers.every(
          (code) =>
            typeof code === "string" && taskAuthorizationWaivesQa(authorization, datasetType, code),
        ))
    ) {
      blockers.push({
        code: "task_authorization_qa_waiver_required",
        message:
          "Mutation-manifest QA exceptions require current task authorization for the exact final rows.",
      });
    }
    if (
      (handoffProfileId !== "generic" ||
        mutationArtifact?.value.profile_rules_sha256 !== undefined) &&
      (!handoffProfile?.rulesSha256 ||
        mutationArtifact?.value.profile_rules_sha256 !== handoffProfile.rulesSha256)
    ) {
      blockers.push({
        code: "task_profile_rules_evidence_required",
        message:
          "Rebuild the mutation manifest against the current profile rules; a legacy ready report cannot carry historical task exceptions.",
      });
    }
    if (
      taskAuthorizationMatches(authorization, options.taskAuthorizationBinding) &&
      (authorization.binding.user_id !== targetUserId ||
        (verifiedProjectRef && authorization.binding.project_ref !== verifiedProjectRef))
    ) {
      blockers.push({
        code: "task_authorization_account_mismatch",
        message:
          "Task authorization must match the handoff target account and current verified project.",
      });
    }
    const requiredSupportActions = new Set<"flowproperty_write" | "unitgroup_write">();
    if (finalRowsFile && fileExists(finalRowsFile)) {
      for (const [index, row] of readRows(finalRowsFile).entries()) {
        const actualType = detectDatasetType(row, datasetType) ?? datasetType;
        if (actualType === "flowproperty" || actualType === "unitgroup") {
          const action = actualType === "flowproperty" ? "flowproperty_write" : "unitgroup_write";
          requiredSupportActions.add(action);
          if (!taskAuthorizationAllows(authorization, action)) {
            blockers.push({
              code: "task_authorization_action_required",
              action,
              row_index: index,
              message:
                "This account-local support row requires current task authorization for its exact action.",
            });
          }
        }
        if (actualType === "flow") {
          blockers.push(
            ...flowPrewriteIdentityBlockers(
              datasetIdentity(row, index, actualType).payload,
              actualType,
              taskAuthorizationAllows(handoffProfile?.authorization, "elementary_flow_write"),
            ),
          );
        }
      }
    }
    if (
      requiredSupportActions.size > 0 &&
      !taskAuthorizationAllows(authorization, "canonical_support_local_mint")
    ) {
      blockers.push({
        code: "task_authorization_action_required",
        action: "canonical_support_local_mint",
        message:
          "The canonical-gap support route requires current task mint authorization in addition to each support write action.",
      });
    }
    const allowAccountLocalSupportAndElementary =
      requiredSupportActions.size > 0 &&
      [...requiredSupportActions].every((action) =>
        taskAuthorizationAllows(handoffProfile?.authorization, action),
      );
    const legacyCommitArgs =
      finalRowsFile && !native
        ? commitCommandForDatasetType(datasetType, finalRowsFile, outDir, {
            appendOption,
            resolveTiangongLcaCliCommand,
            resolveTiangongLcaCliBin,
            targetUserId,
            allowAccountLocalSupportAndElementary,
          })
        : [];
    const cliPrefix = resolveTiangongLcaCliCommand
      ? (() => {
          const cli = resolveTiangongLcaCliCommand();
          return [cli.command, ...cli.args];
        })()
      : [resolveTiangongLcaCliBin()];
    const commitArgs =
      native && finalRowsFile && contractFile
        ? nativeDraftCommitArguments(cliPrefix, datasetType, finalRowsFile, outDir, contractFile)
        : legacyCommitArgs;
    const verifyArgs: string[] = finalRowsFile
      ? [
          ...cliPrefix,
          "dataset",
          "verify-remote",
          "--input",
          finalRowsFile,
          "--out-dir",
          path.join(outDir, "post-write-verify"),
          "--root-policy",
          String(options.rootPolicy || options.remoteRootPolicy || "candidate"),
          "--compare-root-payload",
          "--json",
        ]
      : [];
    if (targetUserId) {
      verifyArgs.push("--target-user-id", targetUserId);
    }
    if (stateCode) {
      verifyArgs.push("--state-code", stateCode);
    }
    const finalRowsArtifact =
      finalRowsFile && fileExists(finalRowsFile)
        ? createFileArtifactFact({
            role: "final_rows",
            path: repoRelativePath(finalRowsFile),
            filePath: finalRowsFile,
          })
        : null;
    blockers.push(
      ...reconcileUpstreamFinalRowsArtifacts({
        upstreams: [finalizeReport, mutationArtifact?.value],
        finalRowsFile,
        finalRowsArtifact,
        asText,
        resolveRepoPath,
      }),
    );
    if (reference) {
      verifyArgs.push("--reference-intent-file", reference.intentFile);
      if (reference.rows_sha256 !== finalRowsArtifact?.sha256)
        throw new Error("--reference-intent-file consumer bytes changed during handoff.");
    }
    const requestedAuthorization = options.taskAuthorization;
    if (native && native.rows_sha256 !== finalRowsArtifact?.sha256)
      throw new Error("--execution-contract-file final rows changed during handoff admission.");
    if (
      taskAuthorizationMatches(requestedAuthorization, options.taskAuthorizationBinding) &&
      requestedAuthorization.binding.input_scope_sha256 !== finalRowsArtifact?.sha256
    ) {
      blockers.push({
        code: "task_authorization_input_mismatch",
        message:
          "Task authorization must bind the exact current final-row bytes before emitting a write command.",
      });
    }

    const traceFiles = {
      unresolved_traces:
        finalizeReport.files?.unresolved_traces ??
        mutationArtifact?.value?.files?.unresolved_traces ??
        null,
      source_exchange_completeness_traces:
        finalizeReport.files?.source_exchange_completeness_traces ??
        mutationArtifact?.value?.files?.source_exchange_completeness_traces ??
        null,
      source_reference_rewrites:
        finalizeReport.files?.source_reference_rewrites ??
        mutationArtifact?.value?.files?.source_reference_rewrites ??
        null,
    };
    validateTraceQueuesForCommitHandoff({
      datasetType,
      finalRowsFile,
      traceFiles,
      counts: {
        unresolved_trace_entries:
          mutationArtifact?.value?.counts?.unresolved_trace_entries ??
          finalizeReport.counts?.unresolved_trace_entries ??
          0,
        source_exchange_completeness_entries:
          mutationArtifact?.value?.counts?.source_exchange_completeness_entries ??
          finalizeReport.counts?.source_exchange_completeness_entries ??
          0,
        source_reference_rewrites:
          mutationArtifact?.value?.counts?.source_reference_rewrites ??
          finalizeReport.counts?.source_reference_rewrites ??
          0,
      },
      blockers,
    });
    const removedCommands = allowExternalCommandSubstitution
      ? []
      : [
          ...new Set(
            [commitArgs, verifyArgs]
              .filter((a) => a.length > 0)
              .map((a) =>
                detectRemovedV4BatchCommandWithPrefix(cliPrefix, a.slice(cliPrefix.length), {
                  repoRoot,
                  cwd: repoRoot,
                  env: executionEnvironment,
                }),
              )
              .filter((v): v is string => Boolean(v)),
          ),
        ];
    if (removedCommands.length > 0) {
      blockers.push({
        code: "cli_v4_legacy_batch_command_removed",
        removed_commands: removedCommands,
        message: `Installed @tiangong-lca/cli@0.4.6 removed legacy batch handoff command(s): ${removedCommands.join(", ")}.`,
      });
    }
    const readyForExplicitCommit = blockers.length === 0;
    const boundArtifacts = finalRowsArtifact
      ? [finalRowsArtifact, ...(native ? [native.artifact] : []), ...(reference?.artifacts ?? [])]
      : [];
    const report = {
      schema_version: 1,
      generated_at_utc: nowIso(),
      status: blockers.length === 0 ? "ready_for_explicit_commit" : "blocked",
      dataset_type: datasetType,
      profile: finalizeReport.profile ?? mutationArtifact?.value?.profile ?? null,
      remote_write_mode: "read-only",
      finalize_report: repoRelativePath(finalizeArtifact.path),
      mutation_manifest: mutationArtifact ? repoRelativePath(mutationArtifact.path) : null,
      final_rows_file: finalRowsFile ? repoRelativePath(finalRowsFile) : null,
      final_rows_artifact: finalRowsArtifact
        ? {
            path: finalRowsArtifact.path,
            bytes: finalRowsArtifact.bytes,
            sha256: finalRowsArtifact.sha256,
          }
        : null,
      target_user_id: targetUserId || null,
      verified_project_ref: verifiedProjectRef || null,
      verified_user_id: verifiedUserId || null,
      account_mode: accountMode,
      expected_state_code: stateCode || null,
      expected_state_code_source: stateCodeSource,
      ...(native ? { execution_contract: native.metadata } : {}),
      ...(reference ? { reference_intent: reference.metadata } : {}),
      account_write_guard: {
        target_user_id_required: true,
        target_user_id: targetUserId || null,
        commit_command_supports_target_user_id: commitSupportsTargetUserId,
        commit_account_binding: native
          ? "native_execution_contract"
          : commitSupportsTargetUserId
            ? "target_user_id_cli_argument"
            : "current_cli_auth_session",
        verify_account_binding: "target_user_id_cli_argument",
        execution_precondition: native
          ? "Run only the exact native execution contract under its matching owner/project session; the CLI owns persistent attempt and readback-only recovery."
          : commitSupportsTargetUserId
            ? "Run the commit command with the target-user-id argument emitted in this plan."
            : "Run the commit command only in a CLI session authenticated as the recorded target_user_id; this published CLI commit command does not accept --target-user-id.",
      },
      policy: {
        commit_boundary:
          "This plan does not write the database. An approved runner must execute the authoritative commit CommandSpec, then the post_write_verify CommandSpec, without a shell.",
        post_write_verify_required: true,
        compare_root_payload_required: true,
        trace_queue_policy:
          "Foundry common:other trace queue files must be retained with commit/readback evidence for later database-side curation.",
      },
      counts: {
        blockers: blockers.length,
        write_candidates:
          mutationArtifact?.value?.counts?.write_candidates ??
          finalizeReport.counts?.write_candidates ??
          0,
        unresolved_trace_entries:
          mutationArtifact?.value?.counts?.unresolved_trace_entries ??
          finalizeReport.counts?.unresolved_trace_entries ??
          0,
        source_exchange_completeness_entries:
          mutationArtifact?.value?.counts?.source_exchange_completeness_entries ??
          finalizeReport.counts?.source_exchange_completeness_entries ??
          0,
        source_reference_rewrites:
          mutationArtifact?.value?.counts?.source_reference_rewrites ??
          finalizeReport.counts?.source_reference_rewrites ??
          0,
      },
      blockers,
      commands: {
        commit:
          readyForExplicitCommit && finalRowsArtifact
            ? createFoundryCommandSpec({
                executable: commitArgs[0],
                argv: commitArgs.slice(1),
                binding: { artifacts: boundArtifacts },
              })
            : null,
        post_write_verify:
          readyForExplicitCommit && finalRowsArtifact
            ? createFoundryCommandSpec({
                executable: verifyArgs[0],
                argv: verifyArgs.slice(1),
                binding: { artifacts: boundArtifacts },
              })
            : null,
      },
      files: {
        trace_queues: traceFiles,
        expected_commit_report_dir: repoRelativePath(path.join(outDir, "commit")),
        expected_post_write_verify_dir: repoRelativePath(path.join(outDir, "post-write-verify")),
      },
    };
    const reportPath = path.join(outDir, "dataset-commit-handoff-plan.json");
    if (native || reference) reserveNativeHandoffDirectory(outDir);
    writeJson(reportPath, report);
    return {
      ...report,
      files: {
        ...report.files,
        report: repoRelativePath(reportPath),
      },
    };
  }

  return {
    runDatasetCommitHandoffPlan,
  };
}
