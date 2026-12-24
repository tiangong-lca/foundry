import type { FoundryArtifactFact, FoundryCommandSpec } from "../foundry-command-spec.ts";
import {
  handoffCommitCandidates,
  handoffCommitCandidatesForSpec,
  handoffVerifyTargets,
  resolveFreshHandoffReportPath,
  snapshotHandoffReportPaths,
} from "../finalize-owners/handoff-report-freshness.ts";
import {
  formatRedactedCommandDisplay,
  redactCredentialText,
} from "../finalize-owners/secret-redaction.ts";
import { summarizeSameIdentityCommitFailures } from "../same-identity-commit-recovery.ts";
import { assertQualifiedHandoffCommandSpecs } from "../finalize-owners/typed-cli-v4-stage.ts";
import { closeoutCommand } from "./process-handoff-closeout.ts";

export type JsonRecord = Record<string, unknown>;

export interface ProcessHandoffCommandResult {
  status: number | null;
  signal?: string | null;
  error?: Error;
  stdout?: string | Uint8Array | null;
  stderr?: string | Uint8Array | null;
}

export interface ProcessHandoffCommandSpecStageInput {
  stage: string;
  commandSpec: FoundryCommandSpec;
  cwd: string;
  logDir: string;
}

export interface ProcessHandoffArgvStageInput {
  stage: string;
  argv: string[];
  logDir: string;
}

export interface ProcessHandoffStageRunResult {
  result: ProcessHandoffCommandResult;
  stdoutLog: string;
  stderrLog: string;
}

export interface ProcessHandoffStageProjectionInput {
  stage: string;
  command: unknown;
  result: ProcessHandoffCommandResult;
  stdoutLog: string;
  stderrLog: string;
  reportPath: string | null;
}

export type ProcessHandoffAcceptedDiffResult =
  | { accepted: false; reason?: string; [key: string]: unknown }
  | {
      accepted: true;
      verifyReportPath: string;
      acceptanceReportPath: string;
      evidence: JsonRecord[];
    };

export interface ProcessHandoffAcceptedDiffInput {
  verifyReportPath: string;
  outDir: string;
  repoRoot: string;
  expectedEnvironment?: string | null;
  expectedUserId?: string | null;
  expectedStateCode?: number | null;
}

export interface ProcessHandoffAdapter {
  processExecutable: string;
  foundryEntryPath: string;
  repoRoot: string;
  environment: NodeJS.ProcessEnv;
  resolveRepoPath: (value: unknown) => string | null;
  repoRelative: (filePath: string | null | undefined) => string;
  fileExists: (filePath: string | null | undefined) => boolean;
  readJson: (filePath: string) => JsonRecord;
  textValue: (value: unknown) => string;
  joinPath: (...parts: string[]) => string;
  basename: (filePath: string) => string;
  listFilesRecursively: (rootDir: string | null) => string[];
  assertReceiptBoundHandoffAccount: (
    handoffPlan: JsonRecord,
    environment: NodeJS.ProcessEnv,
  ) => void;
  assertCommandSpecBindsArtifact: (
    value: unknown,
    requiredArtifact: FoundryArtifactFact,
  ) => FoundryCommandSpec;
  assertCommandSpecArtifactsCurrent: (commandSpec: FoundryCommandSpec) => void;
  runCommandSpecStage: (input: ProcessHandoffCommandSpecStageInput) => ProcessHandoffStageRunResult;
  runArgvStage: (input: ProcessHandoffArgvStageInput) => ProcessHandoffStageRunResult;
  projectCommandStage: (input: ProcessHandoffStageProjectionInput) => JsonRecord;
  commandString: (argv: string[]) => string;
  retryAttempts: () => number;
  retryDelayMs: (attemptIndex: number) => number;
  retryReason: (verifyReportPath: string | null) => string | null;
  sleep: (delayMs: number) => void;
  traceHashNormalizationAllowed: (handoffPlan: JsonRecord) => boolean;
  acceptTraceHashOnlyRemoteVerificationMismatch: (
    input: ProcessHandoffAcceptedDiffInput,
  ) => ProcessHandoffAcceptedDiffResult;
}

export interface ProcessHandoffInput {
  handoffPlanPath: string;
  ledgerDir: string;
  outDir: string;
  logDir: string;
  label: string;
}

export interface ProcessHandoffResult extends JsonRecord {
  status: string;
  blockers: JsonRecord[];
  stages: JsonRecord[];
  handoffPlan: JsonRecord;
  commit_dispatched?: boolean;
  closeoutReport?: JsonRecord | null;
  commitReportPath?: string;
  verifyReportPath?: string;
  closeoutReportPath?: string;
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function jsonRecord(value: unknown): JsonRecord {
  return isJsonRecord(value) ? value : {};
}

function firstExistingPath(candidates: string[], adapter: ProcessHandoffAdapter): string | null {
  return (
    candidates
      .map(adapter.resolveRepoPath)
      .find((filePath): filePath is string => Boolean(filePath && adapter.fileExists(filePath))) ??
    null
  );
}

export function commitReportForHandoffPlan(
  handoffPlan: JsonRecord,
  adapter: ProcessHandoffAdapter,
): string | null {
  return firstExistingPath(
    handoffCommitCandidates(handoffPlan, adapter.resolveRepoPath, adapter.joinPath),
    adapter,
  );
}

export function verifyReportForHandoffPlan(
  handoffPlan: JsonRecord,
  adapter: ProcessHandoffAdapter,
): string | null {
  const { report } = handoffVerifyTargets(handoffPlan, adapter.resolveRepoPath, adapter.joinPath);
  return report ? firstExistingPath([report], adapter) : null;
}

export function executeHandoff(
  { handoffPlanPath, ledgerDir, outDir, logDir, label }: ProcessHandoffInput,
  adapter: ProcessHandoffAdapter,
): ProcessHandoffResult {
  const handoffPlan = adapter.readJson(handoffPlanPath);
  const blockers: JsonRecord[] = [];
  const stages: JsonRecord[] = [];
  if (handoffPlan.status !== "ready_for_explicit_commit") {
    blockers.push({
      code: "handoff_plan_not_ready",
      message: `Handoff plan status is ${handoffPlan.status || "missing"}.`,
      handoff_plan: adapter.repoRelative(handoffPlanPath),
    });
    return { status: "blocked", blockers, stages, handoffPlan };
  }
  try {
    adapter.assertReceiptBoundHandoffAccount(handoffPlan, adapter.environment);
  } catch (error) {
    blockers.push({
      code: "handoff_account_evidence_mismatch",
      message: String(error instanceof Error ? error.message : error),
      handoff_plan: adapter.repoRelative(handoffPlanPath),
    });
    return { status: "blocked", blockers, stages, handoffPlan };
  }

  let commitSpec: FoundryCommandSpec;
  let verifySpec: FoundryCommandSpec;
  try {
    const commands = jsonRecord(handoffPlan.commands);
    const finalRowsArtifact = jsonRecord(handoffPlan.final_rows_artifact);
    const requiredFinalRowsArtifact: FoundryArtifactFact = {
      role: "final_rows",
      path: adapter.textValue(finalRowsArtifact.path),
      bytes: Number(finalRowsArtifact.bytes),
      sha256: adapter.textValue(finalRowsArtifact.sha256),
    };
    commitSpec = adapter.assertCommandSpecBindsArtifact(commands.commit, requiredFinalRowsArtifact);
    verifySpec = adapter.assertCommandSpecBindsArtifact(
      commands.post_write_verify,
      requiredFinalRowsArtifact,
    );
  } catch (error) {
    blockers.push({
      code: "handoff_command_spec_invalid",
      message: `Handoff plan must include valid authoritative commit and post_write_verify CommandSpecs: ${String(error instanceof Error ? error.message : error)}`,
      handoff_plan: adapter.repoRelative(handoffPlanPath),
    });
    return { status: "blocked", blockers, stages, handoffPlan };
  }

  try {
    adapter.assertCommandSpecArtifactsCurrent(commitSpec);
    adapter.assertCommandSpecArtifactsCurrent(verifySpec);
    assertQualifiedHandoffCommandSpecs(commitSpec, verifySpec, {
      repoRoot: adapter.repoRoot,
      env: adapter.environment,
      resolveArtifactPath: adapter.resolveRepoPath,
      handoffPlan,
    });
  } catch (error) {
    blockers.push({
      code: "commit_handoff_artifact_binding_failed",
      message: `Handoff CommandSpec qualification failed before spawn: ${String(error instanceof Error ? error.message : error)}`,
      handoff_plan: adapter.repoRelative(handoffPlanPath),
    });
    return { status: "failed", commit_dispatched: false, blockers, stages, handoffPlan };
  }
  const commitCandidates = handoffCommitCandidatesForSpec(
    commitSpec,
    adapter.resolveRepoPath,
    adapter.joinPath,
    { repoRoot: adapter.repoRoot, cwd: adapter.repoRoot, env: adapter.environment },
  );
  const verifyTargets = handoffVerifyTargets(
    handoffPlan,
    adapter.resolveRepoPath,
    adapter.joinPath,
  );
  if (commitCandidates.length === 0 || !verifyTargets.report) {
    blockers.push({
      code: "commit_handoff_report_route_unresolved",
      message: "Handoff lacks resolvable commit or post-write verify report targets before spawn.",
      handoff_plan: adapter.repoRelative(handoffPlanPath),
    });
    return { status: "failed", commit_dispatched: false, blockers, stages, handoffPlan };
  }
  const commitPreSnap = snapshotHandoffReportPaths(commitCandidates, adapter);
  let commitStage: ProcessHandoffStageRunResult;
  try {
    commitStage = adapter.runCommandSpecStage({
      stage: `${label}.commit`,
      commandSpec: commitSpec,
      cwd: adapter.repoRoot,
      logDir,
    });
  } catch (error) {
    blockers.push({
      code: "commit_handoff_dispatch_outcome_unknown",
      message: `Commit handoff execution threw after dispatch; do not replay without independent readback: ${String(error instanceof Error ? error.message : error)}`,
      handoff_plan: adapter.repoRelative(handoffPlanPath),
    });
    return { status: "failed", commit_dispatched: true, blockers, stages, handoffPlan };
  }
  const commitReportPath = resolveFreshHandoffReportPath(commitCandidates, commitPreSnap, adapter);
  stages.push(
    adapter.projectCommandStage({
      stage: `${label}.commit`,
      command: formatRedactedCommandDisplay(commitSpec.executable, commitSpec.argv),
      result: commitStage.result,
      stdoutLog: commitStage.stdoutLog,
      stderrLog: commitStage.stderrLog,
      reportPath: commitReportPath,
    }),
  );
  let recoveryStage: JsonRecord | null = null;
  if (commitStage.result.status !== 0 || !commitReportPath) {
    let recovery = null;
    try {
      recovery = commitReportPath
        ? summarizeSameIdentityCommitFailures([adapter.readJson(commitReportPath)])
        : null;
    } catch {
      recovery = null;
    }
    if (!recovery?.accepted) {
      blockers.push({
        code: "commit_handoff_command_failed",
        message: "CLI commit handoff failed or did not emit strict same-id/version evidence.",
        handoff_plan: adapter.repoRelative(handoffPlanPath),
        exit_code: commitStage.result.status ?? 1,
        commit_report: adapter.repoRelative(commitReportPath),
      });
      return { status: "failed", blockers, stages, handoffPlan };
    }
    recoveryStage = {
      stage: `${label}.commit.readback_recovery_pending`,
      status: "pending_exact_readback",
      commit_report: adapter.repoRelative(commitReportPath),
      same_identity_conflicts: recovery.alreadyExists,
      message:
        "Commit returned explicit 23505 same-id/version evidence; the mutation is not replayed and remains unaccepted until exact post-write readback succeeds.",
    };
    stages.push(recoveryStage);
  }
  if (!commitReportPath) {
    blockers.push({
      code: "commit_handoff_report_missing",
      message: "Commit recovery cannot continue without an exact commit report.",
      handoff_plan: adapter.repoRelative(handoffPlanPath),
    });
    return { status: "failed", blockers, stages, handoffPlan };
  }

  let verifyReportPath: string | null = null;
  let verifyAccepted = false;
  let verifyExitCode = 1;
  let verifyAttempts = 0;
  let verifyRetryReason: string | null = null;
  const maxVerifyAttempts = adapter.retryAttempts();
  for (let attempt = 1; attempt <= maxVerifyAttempts; attempt += 1) {
    const verifyStageName =
      attempt === 1 ? `${label}.post_write_verify` : `${label}.post_write_verify.retry_${attempt}`;
    const verifyPreSnap = snapshotHandoffReportPaths(verifyTargets.watch, adapter);
    let verifyStage: ProcessHandoffStageRunResult;
    try {
      assertQualifiedHandoffCommandSpecs(commitSpec, verifySpec, {
        repoRoot: adapter.repoRoot,
        env: adapter.environment,
        resolveArtifactPath: adapter.resolveRepoPath,
        handoffPlan,
      });
      verifyStage = adapter.runCommandSpecStage({
        stage: verifyStageName,
        commandSpec: verifySpec,
        cwd: adapter.repoRoot,
        logDir,
      });
    } catch (error) {
      blockers.push({
        code: "post_write_verify_artifact_binding_failed",
        message: `Verify CommandSpec artifact binding failed before spawn: ${String(error instanceof Error ? error.message : error)}`,
        handoff_plan: adapter.repoRelative(handoffPlanPath),
      });
      return { status: "failed", blockers, stages, handoffPlan };
    }
    verifyReportPath = verifyTargets.report
      ? resolveFreshHandoffReportPath(
          [verifyTargets.report],
          verifyPreSnap,
          adapter,
          () => verifyTargets.checks,
        )
      : null;
    verifyExitCode = verifyStage.result.status ?? 1;
    verifyAttempts = attempt;
    const stageReport = adapter.projectCommandStage({
      stage: verifyStageName,
      command: formatRedactedCommandDisplay(verifySpec.executable, verifySpec.argv),
      result: verifyStage.result,
      stdoutLog: verifyStage.stdoutLog,
      stderrLog: verifyStage.stderrLog,
      reportPath: verifyReportPath,
    });
    stageReport.attempt = attempt;
    stageReport.max_attempts = maxVerifyAttempts;
    stages.push(stageReport);
    verifyAccepted = verifyStage.result.status === 0 && Boolean(verifyReportPath);
    if (
      verifyStage.result.status !== 0 &&
      verifyReportPath &&
      !recoveryStage &&
      adapter.traceHashNormalizationAllowed(handoffPlan)
    ) {
      const ref = adapter.textValue(handoffPlan.verified_project_ref);
      const rawState = handoffPlan.expected_state_code ?? handoffPlan.state_code;
      const parsedState =
        typeof rawState === "number"
          ? rawState
          : typeof rawState === "string" && /^\d+$/u.test(rawState.trim())
            ? Number(rawState.trim())
            : Number.NaN;
      const acceptedVerify = adapter.acceptTraceHashOnlyRemoteVerificationMismatch({
        verifyReportPath,
        outDir,
        repoRoot: adapter.repoRoot,
        expectedEnvironment: ref ? `https://${ref}.supabase.co` : null,
        expectedUserId:
          adapter.textValue(handoffPlan.verified_user_id ?? handoffPlan.target_user_id) || null,
        expectedStateCode: Number.isInteger(parsedState) ? parsedState : null,
      });
      if (acceptedVerify.accepted) {
        verifyReportPath = acceptedVerify.verifyReportPath;
        verifyAccepted = true;
        stages.push({
          stage: `${label}.post_write_verify.accepted_diff`,
          status: "accepted",
          report: adapter.repoRelative(acceptedVerify.acceptanceReportPath),
          accepted_differences: acceptedVerify.evidence.length,
        });
      }
    }
    if (verifyAccepted) break;
    verifyRetryReason = adapter.retryReason(verifyReportPath);
    if (!verifyRetryReason || attempt >= maxVerifyAttempts) break;
    const retryDelayMs = adapter.retryDelayMs(attempt - 1);
    stageReport.retry_reason = verifyRetryReason;
    stageReport.retry_next_delay_ms = retryDelayMs;
    adapter.sleep(retryDelayMs);
  }
  if (!verifyAccepted || !verifyReportPath) {
    blockers.push({
      code: "post_write_verify_command_failed",
      message:
        "CLI post-write verification failed or did not emit the expected remote verification report.",
      handoff_plan: adapter.repoRelative(handoffPlanPath),
      exit_code: verifyExitCode,
      post_write_verify_report: adapter.repoRelative(verifyReportPath),
      post_write_verify_attempts: verifyAttempts,
      retry_reason: verifyRetryReason,
    });
    return { status: "failed", blockers, stages, handoffPlan };
  }

  const closeoutDir = adapter.joinPath(outDir, "closeout");
  const closeoutArgv = closeoutCommand(
    {
      handoffPlanPath,
      commitReportPath,
      verifyReportPath,
      outDir: closeoutDir,
      ledgerDir,
    },
    adapter,
  );
  const closeoutStage = adapter.runArgvStage({
    stage: `${label}.closeout`,
    argv: closeoutArgv,
    logDir,
  });
  const closeoutReportPath = adapter.joinPath(
    closeoutDir,
    "dataset-post-write-closeout-report.json",
  );
  stages.push(
    adapter.projectCommandStage({
      stage: `${label}.closeout`,
      command: redactCredentialText(adapter.commandString(closeoutArgv)),
      result: closeoutStage.result,
      stdoutLog: closeoutStage.stdoutLog,
      stderrLog: closeoutStage.stderrLog,
      reportPath: closeoutReportPath,
    }),
  );
  const closeoutReport = adapter.fileExists(closeoutReportPath)
    ? adapter.readJson(closeoutReportPath)
    : null;
  if (closeoutStage.result.status !== 0 || closeoutReport?.status !== "completed") {
    blockers.push({
      code: "post_write_closeout_failed",
      message: `Post-write closeout status is ${closeoutReport?.status || "missing"}.`,
      handoff_plan: adapter.repoRelative(handoffPlanPath),
      closeout_report: adapter.repoRelative(closeoutReportPath),
      closeout_blockers: closeoutReport?.blockers ?? [],
    });
    return { status: "failed", blockers, stages, handoffPlan, closeoutReport };
  }
  if (recoveryStage) {
    recoveryStage.status = "confirmed_by_exact_readback";
    recoveryStage.post_write_verify_report = adapter.repoRelative(verifyReportPath);
  }
  return {
    status: "completed",
    blockers,
    stages,
    handoffPlan,
    closeoutReport,
    commitReportPath,
    verifyReportPath,
    closeoutReportPath,
  };
}
