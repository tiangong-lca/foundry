import fs from "node:fs";
import path from "node:path";

import { sha256BatchBytes } from "@tiangong-lca/cli/batch";
import type {
  ExecuteFoundryCommandSpecOptions,
  FoundryCommandSpec,
  FoundryCommandSpecSpawnResult,
} from "@tiangong-lca/cli/command-spec";

import { createAuthorizedReadyScopeLookup } from "../finalize-owners/handoff-report-freshness.ts";
import { redactCredentialText } from "../finalize-owners/secret-redaction.ts";
import type { BlockedScopeReportInput, LibraryDecisionApply } from "./decision-apply.ts";
import type { JsonRecord } from "./entity-projection.ts";
import { createReadyScopeCommandExecutor } from "./ready-scope-command.ts";
import { scheduleReadyScopes, type ReadyScopeScheduleItem } from "./ready-scope-scheduler.ts";

interface SelectedScope extends ReadyScopeScheduleItem {
  bundle_dir: unknown;
  rewritten_process_file: unknown;
  handoff_plan: string | null;
  commit_command: unknown;
  verify_command: unknown;
}
type SelectedScopeResult = { checkpoint: JsonRecord; blocked: JsonRecord | null };

interface ReadyProcessScopeRunnerDependencies {
  asText: (value: unknown) => string;
  ensureArray: <T>(value: T | readonly T[] | null | undefined) => T[];
  fileExists: (filePath: string | null | undefined) => boolean;
  nowIso: () => string;
  readJson: (filePath: string) => JsonRecord;
  readJsonLines: (filePath: string) => JsonRecord[];
  repoRelativeMaybe: (filePath: string | null | undefined) => string | null;
  repoRelativePath: (filePath: string) => string;
  resolveArtifactPath: (artifactPath: string) => string | null;
  writeJson: (filePath: string, value: unknown) => void;
  writeJsonLines: (filePath: string, rows: readonly unknown[]) => void;
  blockRow: LibraryDecisionApply["blockRow"];
  buildBlockedScopeReport: (input: BlockedScopeReportInput) => JsonRecord;
  executeCommandSpec?: (
    value: FoundryCommandSpec,
    options: ExecuteFoundryCommandSpecOptions,
  ) => Promise<FoundryCommandSpecSpawnResult>;
}

export interface ReadyProcessScopeRunInput {
  processBundlesDir: string;
  libraryResolutionPath: string;
  resolution: JsonRecord;
  scopeFile: string | null;
  outDir: string;
  parallel: number;
  commit: boolean;
  dryRun: boolean;
  commandCwd: string;
  commandEnvironment: NodeJS.ProcessEnv;
  cliPackage: string;
}

function jsonRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}
export function createReadyProcessScopeRunner(deps: ReadyProcessScopeRunnerDependencies) {
  const { asText, repoRelativeMaybe, repoRelativePath } = deps;
  const commandExecutor = createReadyScopeCommandExecutor(deps);
  function scopeRowsFromFile(scopeFile: string | null): JsonRecord[] {
    if (!scopeFile || !deps.fileExists(scopeFile)) return [];
    if (scopeFile.toLowerCase().endsWith(".jsonl")) return deps.readJsonLines(scopeFile);
    const value: unknown = deps.readJson(scopeFile);
    if (Array.isArray(value)) return value;
    const rec = jsonRecord(value);
    const list = Array.isArray(rec.rows) ? rec.rows : Array.isArray(rec.scopes) ? rec.scopes : null;
    return list ? list.map(jsonRecord) : [rec];
  }

  function commandValueFromScope(scope: JsonRecord, key: string): unknown {
    return (
      scope[key] ||
      jsonRecord(scope.checkpoint)[key] ||
      jsonRecord(scope.handoff)[key] ||
      jsonRecord(scope.commit_handoff)[key] ||
      null
    );
  }

  async function run({
    processBundlesDir,
    libraryResolutionPath,
    resolution,
    scopeFile,
    outDir,
    parallel,
    commit,
    dryRun,
    commandCwd,
    commandEnvironment,
    cliPackage,
  }: ReadyProcessScopeRunInput): Promise<JsonRecord> {
    const scopeRows = scopeRowsFromFile(scopeFile);
    const lookupAuthorizedScope = createAuthorizedReadyScopeLookup({
      ...deps,
      resolution,
      requireVersionBinding: commit && !deps.executeCommandSpec,
    });
    const selectedScopes: SelectedScope[] = scopeRows.map((scope, inputIndex) => {
      const commitCommand = commandValueFromScope(scope, "commit_command");
      const verifyCommand = commandValueFromScope(scope, "verify_command");
      const handoffPlan =
        asText(
          scope.handoff_plan || scope.commit_handoff_plan || commandValueFromScope(scope, "plan"),
        ) || null;
      return {
        process_id: asText(scope.process_id || scope.id),
        process_version:
          asText(scope.process_version || scope.version) || (commit ? "" : "00.00.001"),
        state: asText(scope.state || scope.closure_status || jsonRecord(scope.checkpoint).state),
        bundle_dir: scope.bundle_dir,
        rewritten_process_file:
          scope.rewritten_process_file || jsonRecord(scope.checkpoint).rewritten_process_file,
        handoff_plan: handoffPlan,
        commit_command: commitCommand,
        verify_command: verifyCommand,
        input_index: inputIndex,
        content_sha256: sha256BatchBytes(JSON.stringify(scope)),
        commit_spec_sha256: asText(jsonRecord(commitCommand).sha256) || null,
        verify_spec_sha256: asText(jsonRecord(verifyCommand).sha256) || null,
      };
    });
    const logDir = path.join(outDir, "logs");
    async function executeScope(scope: SelectedScope): Promise<SelectedScopeResult> {
      const authorized = lookupAuthorizedScope(scope.process_id, scope.process_version);
      const isReady = Boolean(authorized) && (!scope.state || scope.state === "ready");
      if (!isReady) {
        const blocked = deps.blockRow(
          scope,
          { dataset_type: "process", id: scope.process_id, version: scope.process_version },
          "scope_not_ready",
          "Only dependency-closed ready scopes can enter dry-run/write/verify queues.",
          "Resolve this scope in dataset-library-decisions-apply and rerun with the ready scope file.",
        );
        return {
          checkpoint: {
            schema_version: 1,
            process_id: scope.process_id,
            process_version: scope.process_version,
            state: "blocked_deferred",
            reason: "scope_not_ready",
          },
          blocked,
        };
      }
      const commandStages: JsonRecord[] = [];
      let state = dryRun ? "dry_run_planned" : "commit_handoff_planned";
      if (commit && (scope.commit_command || scope.verify_command)) {
        const token = `${scope.process_id}-${scope.process_version}`.replace(
          /[^A-Za-z0-9_.-]+/gu,
          "-",
        );
        const base = {
          cwd: commandCwd,
          logDir,
          token,
          environment: commandEnvironment,
          expectedScope: {
            datasetType: "process",
            id: scope.process_id,
            version: scope.process_version,
          },
          scopeHandoffPlanPath: scope.handoff_plan,
          authorizedHandoffPlanPath: authorized?.handoffPlanPath ?? null,
          authorizedRewrittenFile: authorized?.rewrittenProcessFile ?? null,
        };
        const pairQ = commandExecutor.qualifyPair(scope.commit_command, scope.verify_command, base);
        if (!pairQ.ok) {
          commandStages.push(...pairQ.results);
          state = "commit_failed";
        } else {
          const commitStage = await commandExecutor.run(scope.commit_command, {
            ...base,
            stage: "commit",
          });
          commandStages.push(commitStage);
          if (commitStage.exit_code === 0) {
            const verifyStage = await commandExecutor.run(scope.verify_command, {
              ...base,
              stage: "verify",
            });
            commandStages.push(verifyStage);
            state = verifyStage.exit_code === 0 ? "verified" : "verify_failed";
          } else state = "commit_failed";
        }
      }
      return {
        checkpoint: {
          schema_version: 1,
          process_id: scope.process_id,
          process_version: scope.process_version,
          state,
          scope_lock: `process:${scope.process_id}:${scope.process_version}`,
          parallel,
          bundle_dir: scope.bundle_dir,
          rewritten_process_file: scope.rewritten_process_file,
          remote_write_mode: commit ? "commit_handoff_required" : "read-only",
          command_stages: commandStages,
        },
        blocked: null,
      };
    }
    fs.mkdirSync(outDir, { recursive: true });
    const batch = await scheduleReadyScopes<SelectedScope, SelectedScopeResult>({
      runPath: outDir,
      scopeFile: repoRelativeMaybe(scopeFile),
      libraryResolution: repoRelativePath(libraryResolutionPath),
      cliPackage,
      commit,
      parallel,
      items: selectedScopes,
      execute: executeScope,
    });
    const scopeResults = batch.results_input_order.map((entry) =>
      entry.status === "failed"
        ? {
            checkpoint: {
              schema_version: 1,
              process_id: entry.item.process_id,
              process_version: entry.item.process_version,
              state: "commit_failed",
              reason: "scope_execution_exception",
              command_stages: [
                { stage: "commit", exit_code: 1, error: redactCredentialText(String(entry.error)) },
              ],
            },
            blocked: null,
          }
        : entry.value,
    );
    const checkpoints = scopeResults.map((result) => result.checkpoint);
    const blocked = scopeResults.map((r) => r.blocked).filter((r): r is JsonRecord => Boolean(r));
    const checkpointPath = path.join(outDir, "scope-checkpoints.jsonl");
    const blockedPath = path.join(outDir, "blocked-scope-ledger.jsonl");
    const blockedReportPath = path.join(outDir, "blocked-scope-report.json");
    const reportPath = path.join(outDir, "dataset-process-scope-run-report.json");
    deps.writeJsonLines(checkpointPath, checkpoints);
    deps.writeJsonLines(blockedPath, blocked);
    const blockedReport = deps.buildBlockedScopeReport({
      command: "dataset-process-scope-run",
      blockedRows: blocked,
      blockedLedgerPath: blockedPath,
      reportPath: blockedReportPath,
    });
    deps.writeJson(blockedReportPath, blockedReport);
    const countState = (states: readonly string[]) =>
      checkpoints.filter((row) => states.includes(asText(row.state))).length;
    const commandFailures = checkpoints.filter((row) =>
      ["commit_failed", "verify_failed"].includes(asText(row.state)),
    );
    const report = {
      schema_version: 1,
      generated_at_utc: deps.nowIso(),
      status:
        commandFailures.length > 0
          ? "failed"
          : blocked.length > 0
            ? "completed_with_deferred_scopes"
            : "completed",
      command: "dataset-process-scope-run",
      process_bundles_dir: repoRelativePath(processBundlesDir),
      library_resolution: repoRelativePath(libraryResolutionPath),
      scope_file: repoRelativeMaybe(scopeFile),
      mode: commit ? "commit" : "dry-run",
      parallel,
      counts: {
        selected_scopes: selectedScopes.length,
        ready_scopes_planned: countState(["dry_run_planned", "commit_handoff_planned"]),
        committed: countState(["committed"]),
        verified: countState(["verified"]),
        command_failures: commandFailures.length,
        blocked_scopes_deferred: blocked.length,
      },
      files: {
        report: repoRelativePath(reportPath),
        scope_checkpoints: repoRelativePath(checkpointPath),
        blocked_scope_ledger: repoRelativePath(blockedPath),
        blocked_scope_report: repoRelativePath(blockedReportPath),
      },
      policy: {
        ready_only_commit: true,
        blocked_scopes_do_not_enter_write_queue: true,
        process_scope_locking: true,
        commit_mode_requires_existing_finalize_mutation_handoff_verify_chain:
          "This command executes scope-provided artifact-bound commit/verify CommandSpecs only after the existing finalize/mutation-manifest/commit-handoff/post-write-verify chain has produced them. Without CommandSpecs, it creates scope-locked commit_handoff_planned checkpoints.",
      },
      blockers: commandFailures.map((row) => ({
        code: row.state,
        message: "Scope handoff command failed; inspect command stage logs.",
        process_id: row.process_id,
        process_version: row.process_version,
        command_stages: row.command_stages,
      })),
    };
    deps.writeJson(reportPath, report);
    return report;
  }

  return { run };
}
