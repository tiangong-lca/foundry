import type { FoundryArtifactFact, FoundryCommandSpec } from "../foundry-command-spec.ts";
import {
  handoffCommitCandidates,
  handoffCommitCandidatesForSpec,
  handoffVerifyTargets,
  resolveFreshHandoffReportPath,
  snapshotHandoffReportPaths,
} from "../finalize-owners/handoff-report-freshness.ts";
import { assertQualifiedHandoffCommandSpecs } from "../finalize-owners/typed-cli-v4-stage.ts";
import {
  summarizeSameIdentityCommitFailures,
  type SameIdentityCommitFailureSummary,
} from "../same-identity-commit-recovery.ts";

export interface BatchPostWriteHandoffJsonRecord {
  [key: string]: unknown;
}

export interface BatchPostWriteHandoffStageResult extends BatchPostWriteHandoffJsonRecord {
  stage: string;
  exit_code: number;
  spawned?: boolean;
}

export type BatchPostWriteAcceptedDiffResult =
  | { accepted: false; [key: string]: unknown }
  | {
      accepted: true;
      verifyReportPath: string;
      acceptanceReportPath: string;
      evidence: BatchPostWriteHandoffJsonRecord[];
    };

export interface BatchPostWriteHandoffAdapter {
  processExecutable: string;
  foundryEntryPath: string;
  repoRoot: string;
  environment: NodeJS.ProcessEnv;
  resolveRepoPath: (value: unknown) => string | null;
  repoRelative: (filePath: string | null | undefined) => string | null;
  fileExists: (filePath: string | null | undefined) => boolean;
  readJson: (filePath: string) => BatchPostWriteHandoffJsonRecord;
  findFiles: (rootDir: unknown, predicate: (filePath: string) => boolean) => string[];
  joinPath: (...parts: string[]) => string;
  basename: (filePath: string) => string;
  asText: (value: unknown) => string;
  integerOption: (value: unknown, fallback?: number | null) => number | null;
  assertReceiptBoundHandoffAccount: (
    handoffPlan: BatchPostWriteHandoffJsonRecord,
    environment: NodeJS.ProcessEnv,
  ) => void;
  assertCommandSpecBindsArtifact: (
    value: unknown,
    requiredArtifact: FoundryArtifactFact,
  ) => FoundryCommandSpec;
  assertCommandSpecArtifactsCurrent: (commandSpec: FoundryCommandSpec) => FoundryCommandSpec;
  runStage: (input: {
    stage: string;
    command: string[];
    logDir: string;
  }) => Promise<BatchPostWriteHandoffStageResult>;
  sleep: (delayMs: number) => Promise<void>;
  traceHashNormalizationAllowed: (handoffPlan: BatchPostWriteHandoffJsonRecord) => boolean;
  acceptTraceHashOnlyRemoteVerificationMismatch: (input: {
    verifyReportPath: string;
    outDir: string;
    repoRoot: string;
    expectedEnvironment?: string | null;
    expectedUserId?: string | null;
    expectedStateCode?: number | null;
  }) => BatchPostWriteAcceptedDiffResult;
}

export interface BatchPostWriteHandoffInput {
  handoffPlanPath: string;
  ledgerDir: string;
  outDir: string;
  logDir: string;
  label: string;
}

export interface BatchPostWriteHandoffResult extends BatchPostWriteHandoffJsonRecord {
  status: string;
  blockers: BatchPostWriteHandoffJsonRecord[];
  stages: BatchPostWriteHandoffJsonRecord[];
  commit_dispatched?: boolean;
  handoffPlan?: BatchPostWriteHandoffJsonRecord;
  closeoutReport?: BatchPostWriteHandoffJsonRecord | null;
  commitReportPath?: string | null;
  verifyReportPath?: string | null;
  closeoutReportPath?: string | null;
}

export type BatchPostWriteCommitFailureSummary = SameIdentityCommitFailureSummary;

export interface BatchPostWriteHandoffService {
  execute: (input: BatchPostWriteHandoffInput) => Promise<BatchPostWriteHandoffResult>;
  commitFailuresAllAlreadyExist: (
    handoffPlan: BatchPostWriteHandoffJsonRecord,
  ) => BatchPostWriteCommitFailureSummary;
  postWriteVerifyRetryReason: (verifyReportPath: string | null) => string | null;
}

const isJsonRecord = (value: unknown): value is BatchPostWriteHandoffJsonRecord =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const jsonRecord = (value: unknown): BatchPostWriteHandoffJsonRecord =>
  isJsonRecord(value) ? value : {};

const postWriteVerifyRetryableCodes = [
  "lookup_failed",
  "remote_lookup_failed",
  "readback_failed",
  "remote_readback_failed",
  "remote_readback_missing",
  "root_readback_incomplete",
  "post_write_verify_root_readback_incomplete",
  "verify_report_missing",
] as const;

function collectReportCodes(
  value: unknown,
  adapter: BatchPostWriteHandoffAdapter,
  codes: Set<string> = new Set(),
  depth = 0,
): Set<string> {
  if (value == null || depth > 6) return codes;
  if (Array.isArray(value)) {
    for (const entry of value) collectReportCodes(entry, adapter, codes, depth + 1);
    return codes;
  }
  if (!isJsonRecord(value)) return codes;
  for (const key of ["code", "failure_code", "status_code", "readback_status"]) {
    const text = adapter.asText(value[key]);
    if (text) codes.add(text);
  }
  for (const key of ["blockers", "findings", "checks", "results", "rows", "items"]) {
    collectReportCodes(value[key], adapter, codes, depth + 1);
  }
  return codes;
}

export function createBatchPostWriteHandoffService(
  adapter: BatchPostWriteHandoffAdapter,
): BatchPostWriteHandoffService {
  function retryAttempts(): number {
    const parsed = adapter.integerOption(adapter.environment.BAFU_POST_WRITE_VERIFY_ATTEMPTS, 3);
    return Math.max(1, Math.min(8, parsed || 3));
  }

  function retryDelayMs(attemptIndex: number): number {
    const base = adapter.integerOption(
      adapter.environment.BAFU_POST_WRITE_VERIFY_RETRY_DELAY_MS,
      2_000,
    );
    return Math.max(0, Math.min(60_000, (base || 2_000) * 2 ** attemptIndex));
  }

  function postWriteVerifyRetryReason(verifyReportPath: string | null): string | null {
    if (!verifyReportPath || !adapter.fileExists(verifyReportPath)) {
      return "verify_report_missing";
    }
    const report = adapter.readJson(verifyReportPath);
    const codes = collectReportCodes(report, adapter);
    for (const code of codes) {
      if (
        postWriteVerifyRetryableCodes.includes(
          code as (typeof postWriteVerifyRetryableCodes)[number],
        )
      ) {
        return code;
      }
    }
    const counts = jsonRecord(report.counts);
    const byStatus = jsonRecord(counts.by_status || counts.statuses);
    for (const code of postWriteVerifyRetryableCodes) {
      if (Number(byStatus[code] ?? 0) > 0) return code;
    }
    return null;
  }

  function commitFailuresAllAlreadyExist(
    handoffPlan: BatchPostWriteHandoffJsonRecord,
  ): BatchPostWriteCommitFailureSummary {
    const candidates = handoffCommitCandidates(
      handoffPlan,
      adapter.resolveRepoPath,
      adapter.joinPath,
    ).filter((p) => adapter.fileExists(p));
    if (candidates.length === 0) return { accepted: false, alreadyExists: 0, otherFailures: 0 };
    const reports: BatchPostWriteHandoffJsonRecord[] = [];
    for (const summaryPath of candidates) {
      try {
        reports.push(adapter.readJson(summaryPath));
      } catch {
        continue;
      }
    }
    return summarizeSameIdentityCommitFailures(reports);
  }

  async function runCommandSpecStage(
    stage: string,
    commandSpec: FoundryCommandSpec,
    logDir: string,
  ): Promise<BatchPostWriteHandoffStageResult> {
    const spec = adapter.assertCommandSpecArtifactsCurrent(commandSpec);
    return adapter.runStage({
      stage,
      logDir,
      command: [spec.executable, ...spec.argv],
    });
  }

  async function execute({
    handoffPlanPath,
    ledgerDir,
    outDir,
    logDir,
    label,
  }: BatchPostWriteHandoffInput): Promise<BatchPostWriteHandoffResult> {
    if (!adapter.fileExists(handoffPlanPath)) {
      return {
        status: "blocked",
        blockers: [{ code: "handoff_plan_missing", message: `${label} handoff plan is missing.` }],
        stages: [],
      };
    }
    const handoffPlan = adapter.readJson(handoffPlanPath);
    const blockers: BatchPostWriteHandoffJsonRecord[] = [];
    const stages: BatchPostWriteHandoffJsonRecord[] = [];
    if (handoffPlan.status !== "ready_for_explicit_commit") {
      return {
        status: "blocked",
        blockers: [
          {
            code: "handoff_plan_not_ready",
            message: `${label} handoff plan status is ${handoffPlan.status || "missing"}.`,
            handoff_plan: adapter.repoRelative(handoffPlanPath),
          },
        ],
        stages,
        handoffPlan,
      };
    }
    try {
      adapter.assertReceiptBoundHandoffAccount(handoffPlan, adapter.environment);
    } catch (error) {
      return {
        status: "blocked",
        blockers: [
          {
            code: "handoff_account_evidence_mismatch",
            message: String(error instanceof Error ? error.message : error),
            handoff_plan: adapter.repoRelative(handoffPlanPath),
          },
        ],
        stages,
        handoffPlan,
      };
    }

    let commitSpec: FoundryCommandSpec;
    let verifySpec: FoundryCommandSpec;
    try {
      const commands = jsonRecord(handoffPlan.commands);
      const artifact = jsonRecord(handoffPlan.final_rows_artifact);
      const requiredFinalRowsArtifact: FoundryArtifactFact = {
        role: "final_rows",
        path: adapter.asText(artifact.path),
        bytes: Number(artifact.bytes),
        sha256: adapter.asText(artifact.sha256),
      };
      commitSpec = adapter.assertCommandSpecBindsArtifact(
        commands.commit,
        requiredFinalRowsArtifact,
      );
      verifySpec = adapter.assertCommandSpecBindsArtifact(
        commands.post_write_verify,
        requiredFinalRowsArtifact,
      );
    } catch (error) {
      return {
        status: "blocked",
        blockers: [
          {
            code: "handoff_command_spec_invalid",
            message: `${label} handoff plan must include valid authoritative commit and post_write_verify CommandSpecs: ${String(error instanceof Error ? error.message : error)}`,
            handoff_plan: adapter.repoRelative(handoffPlanPath),
          },
        ],
        stages,
        handoffPlan,
      };
    }

    let checkedCommitSpec: FoundryCommandSpec;
    try {
      checkedCommitSpec = adapter.assertCommandSpecArtifactsCurrent(commitSpec);
      adapter.assertCommandSpecArtifactsCurrent(verifySpec);
      assertQualifiedHandoffCommandSpecs(checkedCommitSpec, verifySpec, {
        repoRoot: adapter.repoRoot,
        env: adapter.environment,
        resolveArtifactPath: adapter.resolveRepoPath,
        handoffPlan,
      });
    } catch (error) {
      blockers.push({
        code: "commit_handoff_artifact_binding_failed",
        message: `${label} handoff CommandSpec qualification failed before spawn: ${String(error instanceof Error ? error.message : error)}`,
        handoff_plan: adapter.repoRelative(handoffPlanPath),
      });
      return { status: "failed", blockers, stages, handoffPlan, commit_dispatched: false };
    }
    const commitCandidates = handoffCommitCandidatesForSpec(
      checkedCommitSpec,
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
        message: `${label} handoff lacks resolvable commit or post-write verify report targets before spawn.`,
        handoff_plan: adapter.repoRelative(handoffPlanPath),
      });
      return { status: "failed", blockers, stages, handoffPlan, commit_dispatched: false };
    }
    const commitPreSnap = snapshotHandoffReportPaths(commitCandidates, adapter);
    const commitStage = await adapter.runStage({
      stage: `${label}.commit`,
      logDir,
      command: [checkedCommitSpec.executable, ...checkedCommitSpec.argv],
    });
    const commitDispatched = commitStage.spawned !== false;
    const commitReportPath = commitDispatched
      ? resolveFreshHandoffReportPath(commitCandidates, commitPreSnap, adapter)
      : null;
    stages.push({ ...commitStage, report: adapter.repoRelative(commitReportPath) });
    let sameIdRecoveryStage: BatchPostWriteHandoffJsonRecord | null = null;
    if (!commitDispatched || commitStage.exit_code !== 0 || !commitReportPath) {
      let idempotent: BatchPostWriteCommitFailureSummary | null = null;
      if (commitDispatched && commitReportPath) {
        try {
          idempotent = summarizeSameIdentityCommitFailures([adapter.readJson(commitReportPath)]);
        } catch {
          idempotent = null;
        }
      }
      if (!idempotent?.accepted) {
        blockers.push({
          code: "commit_handoff_command_failed",
          message: commitDispatched
            ? `${label} commit handoff failed or did not emit the expected commit report.`
            : `${label} commit handoff failed to spawn.`,
          handoff_plan: adapter.repoRelative(handoffPlanPath),
          exit_code: commitStage.exit_code,
          commit_report: adapter.repoRelative(commitReportPath),
        });
        return {
          status: "failed",
          blockers,
          stages,
          handoffPlan,
          commit_dispatched: commitDispatched,
        };
      }
      const recoveryRecord: BatchPostWriteHandoffJsonRecord = {
        stage: `${label}.commit.accepted_existing_support`,
        status: "pending_exact_readback",
        report: adapter.repoRelative(commitReportPath),
        reused_existing_rows: idempotent.alreadyExists,
        message: `${label} commit reused ${idempotent.alreadyExists} support row(s) that already exist with the same id and version; references resolve to the present datasets and are confirmed by post-write verification.`,
      };
      sameIdRecoveryStage = recoveryRecord;
      stages.push(recoveryRecord);
    }

    let verifyReportPath: string | null = null;
    let verifyAccepted = false;
    let verifyExitCode = 1;
    let verifyAttempts = 0;
    let verifyRetryReason: string | null = null;
    const maxVerifyAttempts = retryAttempts();
    for (let attempt = 1; attempt <= maxVerifyAttempts; attempt += 1) {
      const verifyStageName = `${label}.post_write_verify${attempt === 1 ? "" : `.retry_${attempt}`}`;
      const verifyPreSnap = snapshotHandoffReportPaths(verifyTargets.watch, adapter);
      let verifyStage: BatchPostWriteHandoffStageResult;
      try {
        verifyStage = await runCommandSpecStage(verifyStageName, verifySpec, logDir);
      } catch (error) {
        blockers.push({
          code: "post_write_verify_artifact_binding_failed",
          message: `${label} verify CommandSpec artifact binding failed before spawn: ${String(error instanceof Error ? error.message : error)}`,
          handoff_plan: adapter.repoRelative(handoffPlanPath),
        });
        return { status: "failed", blockers, stages, handoffPlan, commit_dispatched: true };
      }
      const verifySpawned = verifyStage.spawned !== false;
      verifyReportPath =
        verifySpawned && verifyTargets.report
          ? resolveFreshHandoffReportPath(
              [verifyTargets.report],
              verifyPreSnap,
              adapter,
              () => verifyTargets.checks,
            )
          : null;
      verifyExitCode = verifyStage.exit_code;
      verifyAttempts = attempt;
      const stageRecord: BatchPostWriteHandoffStageResult = {
        ...verifyStage,
        report: adapter.repoRelative(verifyReportPath),
        attempt,
        max_attempts: maxVerifyAttempts,
      };
      stages.push(stageRecord);
      if (!verifySpawned) break;
      verifyAccepted = verifyStage.exit_code === 0 && Boolean(verifyReportPath);
      if (
        verifyStage.exit_code !== 0 &&
        verifyReportPath &&
        !sameIdRecoveryStage &&
        adapter.traceHashNormalizationAllowed(handoffPlan)
      ) {
        const ref = adapter.asText(handoffPlan.verified_project_ref);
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
            adapter.asText(handoffPlan.verified_user_id ?? handoffPlan.target_user_id) || null,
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
      verifyRetryReason = postWriteVerifyRetryReason(verifyReportPath);
      if (!verifyRetryReason || attempt >= maxVerifyAttempts) break;
      const delayMs = retryDelayMs(attempt - 1);
      stageRecord.retry_reason = verifyRetryReason;
      stageRecord.retry_next_delay_ms = delayMs;
      await adapter.sleep(delayMs);
    }
    if (!verifyAccepted || !verifyReportPath) {
      blockers.push({
        code: "post_write_verify_command_failed",
        message: `${label} post-write verification failed or did not emit the expected remote verification report.`,
        handoff_plan: adapter.repoRelative(handoffPlanPath),
        exit_code: verifyExitCode,
        post_write_verify_report: adapter.repoRelative(verifyReportPath),
        post_write_verify_attempts: verifyAttempts,
        retry_reason: verifyRetryReason,
      });
      return { status: "failed", blockers, stages, handoffPlan, commit_dispatched: true };
    }

    const closeoutDir = adapter.joinPath(outDir, "closeout");
    const closeoutArgv = [
      adapter.processExecutable,
      adapter.foundryEntryPath,
      "dataset-post-write-closeout",
      "--handoff-plan",
      adapter.repoRelative(handoffPlanPath) || "",
      "--commit-report",
      adapter.repoRelative(commitReportPath) || "",
      "--post-write-verify-report",
      adapter.repoRelative(verifyReportPath) || "",
      "--out-dir",
      adapter.repoRelative(closeoutDir) || "",
      "--ledger-dir",
      adapter.repoRelative(ledgerDir) || "",
    ];
    const closeoutStage = await adapter.runStage({
      stage: `${label}.closeout`,
      command: closeoutArgv,
      logDir,
    });
    const closeoutReportPath = adapter.joinPath(
      closeoutDir,
      "dataset-post-write-closeout-report.json",
    );
    const closeoutReport = adapter.fileExists(closeoutReportPath)
      ? adapter.readJson(closeoutReportPath)
      : null;
    stages.push({ ...closeoutStage, report: adapter.repoRelative(closeoutReportPath) });
    if (closeoutStage.exit_code !== 0 || closeoutReport?.status !== "completed") {
      blockers.push({
        code: "post_write_closeout_failed",
        message: `${label} post-write closeout status is ${closeoutReport?.status || "missing"}.`,
        handoff_plan: adapter.repoRelative(handoffPlanPath),
        closeout_report: adapter.repoRelative(closeoutReportPath),
        closeout_blockers: closeoutReport?.blockers ?? [],
      });
      return {
        status: "failed",
        blockers,
        stages,
        handoffPlan,
        closeoutReport,
        commit_dispatched: true,
      };
    }
    if (sameIdRecoveryStage) sameIdRecoveryStage.status = "accepted";

    return {
      status: "completed",
      blockers,
      stages,
      commit_dispatched: true,
      handoffPlan,
      closeoutReport,
      commitReportPath,
      verifyReportPath,
      closeoutReportPath,
    };
  }

  return { execute, commitFailuresAllAlreadyExist, postWriteVerifyRetryReason };
}
