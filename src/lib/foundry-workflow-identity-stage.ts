import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withBatchRunLock } from "./cli-support/batch.ts";
import { assertCliRuntimeMatches } from "./cli-support/runtime.ts";
import {
  captureFoundryInput,
  FoundryContextError,
  readFoundryInput,
  resolveFoundryOutput,
  type FoundryRuntimeContext,
} from "./foundry-runtime-context.ts";
import {
  assertQualifiedFoundryRuntime,
  type QualifiedFoundryRuntime,
} from "./foundry-runtime-qualification.ts";
import {
  assertVerifiedFoundryIdentity,
  verifyFoundryRuntimeIdentity,
  type FoundryAuthentication,
  type VerifiedFoundryIdentity,
} from "./foundry-runtime-identity.ts";
import { createFoundryAuthenticationEnvironment } from "./foundry-authentication-environment.ts";
import { runFoundryEdgeIdentityPreflight } from "./foundry-edge-identity-preflight.ts";
import { createFoundryIdentityOwners } from "./foundry-identity-owners.ts";
import { inspectOwnerExecutions } from "./foundry-owner-execution-store.ts";
import {
  currentFoundryInteractionState,
  currentFoundryQuestions,
  currentFoundryInvestigations,
} from "./foundry-interaction-input.ts";
import { readSelectedSemanticBytes } from "./foundry-semantic-input.ts";
import {
  assertSelectedFoundryIdentityStageInput,
  type FoundryIdentityStageTarget,
  type SelectedFoundryIdentityStageInput,
} from "./foundry-identity-stage-input.ts";
import { runFoundryTaskOperation, withFoundryTaskMetadata } from "./foundry-task-store.ts";
import { registerWorkflowStageFiles } from "./foundry-workflow-io.ts";
import {
  currentWorkflowState,
  readWorkflowArtifact,
  workflowObject,
} from "./foundry-workflow-state.ts";
import { resolveInstalledTiangongLcaCliPackage } from "./foundry-runtime-utils.ts";
import { datasetIdentity } from "./import-curation/internal/dataset-payload.ts";
import { readRows } from "./import-curation/internal/runtime-io.ts";
import { sha256Json, sha256Text, stableJson } from "./identity-preflight-proof.ts";
import {
  acceptRetainedIdentityStageTarget,
  identityStageTargetKey,
  readIdentityStageJsonLines,
  rejectIdentityStage,
  type PreparedIdentityStageTarget,
} from "./foundry-workflow-identity-stage-retained.ts";
import type { ArtifactEntry, JsonRecord } from "./foundry-task-types.ts";

const prepareCommand = "dataset-workflow-identity-stage-prepare";
const dispatchCommand = "dataset-workflow-identity-stage-dispatch";
const sensitiveCommands = new Set([
  "dataset-workflow-finalize",
  "dataset-workflow-authorization",
  "dataset-workflow-native-contract",
  "dataset-workflow-execution-prepare",
  "dataset-workflow-execution-result",
  "dataset-workflow-execution-consume",
  "dataset-workflow-execution-observation",
]);

function selectedBytes(selected: SelectedFoundryIdentityStageInput): Buffer {
  const content = readSelectedSemanticBytes(selected.descriptor);
  if (stableJson(JSON.parse(content.toString("utf8"))) !== stableJson(selected.value))
    rejectIdentityStage("descriptor-binding");
  return content;
}

function assertNativeUnprepared(context: FoundryRuntimeContext, entries: readonly ArtifactEntry[]) {
  // The existing native owner validates all consumed, legacy and UNKNOWN attempt state first.
  const execution = inspectOwnerExecutions(context, entries);
  if (
    execution.requests.length ||
    execution.consumed.size ||
    execution.pending.length ||
    entries.some((entry) => sensitiveCommands.has(entry.command)) ||
    fs.existsSync(resolveFoundryOutput(context, "authorization.json"))
  )
    rejectIdentityStage("native-owner-history-requires-original-recovery");
}

/** An explicit new read-only execution. Its local transactions only prepare or capture evidence. */
export async function runExplicitFoundryIdentityStage(
  context: FoundryRuntimeContext,
  qualified: QualifiedFoundryRuntime,
  entries: readonly ArtifactEntry[],
  selected: SelectedFoundryIdentityStageInput,
  authentication: FoundryAuthentication = { mode: "oauth" },
  options: { readonly signal?: AbortSignal } = {},
): Promise<JsonRecord> {
  options.signal?.throwIfAborted();
  assertQualifiedFoundryRuntime(context, qualified);
  assertSelectedFoundryIdentityStageInput(context, selected);
  selectedBytes(selected);
  const intent = selected.value;
  if (
    intent.task_id !== context.taskId ||
    intent.actor_id !== context.actorId ||
    !context.accountIntent
  )
    rejectIdentityStage("task-actor-account");
  // Same lock names and sorted order as native dispatch and runtime adoption.
  const scopes = [
    ...new Set([
      ...["flow", "process"].map((type) => sha256Json({ task: context.taskId, type })),
      sha256Json({ task: context.taskId, type: "explicit-identity-stage" }),
    ]),
  ].sort();
  const locked = (at: number): Promise<JsonRecord> =>
    at === scopes.length
      ? runLocked(context, qualified, entries, selected, authentication, options.signal)
      : withBatchRunLock(
          {
            runPath: resolveFoundryOutput(
              context,
              `owner-locks/${context.taskId}-${scopes[at]}.json`,
              "state",
            ),
            identity: { task: context.taskId, scope: scopes[at] },
            reason: "Foundry explicit read-only identity stage",
          },
          () => locked(at + 1),
        );
  return locked(0);
}

async function runLocked(
  context: FoundryRuntimeContext,
  qualified: QualifiedFoundryRuntime,
  prefix: readonly ArtifactEntry[],
  selected: SelectedFoundryIdentityStageInput,
  authentication: FoundryAuthentication,
  signal?: AbortSignal,
): Promise<JsonRecord> {
  const intent = selected.value;
  const intentSha256 = sha256Json(intent);
  const stageId = sha256Json({
    task: context.taskId,
    actor: context.actorId,
    intent_id: intent.intent_id,
  });
  const output = resolveFoundryOutput(context, `outputs/identity-stage/${stageId}`);
  const prepareFile = path.join(output, "prepared", "identity-stage-preparation.json");
  let rowsFile = "";
  let predecessorFile = "";
  let targets: Array<FoundryIdentityStageTarget & { source_file: string }> = [];
  const validateCurrent = (index: readonly ArtifactEntry[]) => {
    signal?.throwIfAborted();
    assertQualifiedFoundryRuntime(context, qualified);
    assertSelectedFoundryIdentityStageInput(context, selected);
    selectedBytes(selected);
    for (const fact of context.inputs) readFoundryInput(context, fact.path);
    if (
      index.length < prefix.length ||
      prefix.some((entry, at) => entry.record_sha256 !== index[at].record_sha256)
    )
      rejectIdentityStage("retained-index-prefix");
    assertNativeUnprepared(context, index);
    const interaction = currentFoundryInteractionState(context, index);
    if (interaction) {
      const questions = currentFoundryQuestions(interaction.state);
      const investigations = currentFoundryInvestigations(interaction.state);
      if (questions.length || investigations.length)
        throw new FoundryContextError(
          questions.length ? "interaction_decision_pending" : "interaction_investigation_pending",
          "Resolve the current question or investigation before identity preflight.",
        );
    }
    const state = currentWorkflowState(context, index),
      rows = state.rows;
    if (
      !rows ||
      rows.entry.sha256 !== intent.rows_report_sha256 ||
      (!state.assessment && !state.retainedAssessment)
    )
      rejectIdentityStage("current-rows-assessment");
    const predecessor = index.find(
      (entry) =>
        entry.command === "dataset-workflow-identity" &&
        path.basename(entry.path) === "foundry-identity.json" &&
        entry.sha256 === intent.predecessor_identity_sha256,
    );
    if (!predecessor) rejectIdentityStage("indexed-predecessor");
    const old = readWorkflowArtifact(context, predecessor);
    const predecessorAccount = workflowObject(old.value.account);
    if (
      old.value.status !== "blocked" ||
      old.value.rows_report !== rows.file ||
      old.value.explicit_new_stage === true ||
      predecessorAccount.project_ref !== context.accountIntent!.projectRef ||
      predecessorAccount.user_id !== context.accountIntent!.userId
    )
      rejectIdentityStage("blocked-original-predecessor");
    rowsFile = rows.file;
    predecessorFile = old.file;
    const roster = rows.value.sets
      .filter((set) => set.type === "flow" || set.type === "process")
      .flatMap((set) => {
        readFoundryInput(context, set.file);
        const values = readRows(set.file);
        if (values.length !== set.count) rejectIdentityStage("registered-row-count");
        return values.map((row) => {
          const identity = datasetIdentity(row, 0, set.type);
          return {
            dataset_type: set.type as "flow" | "process",
            dataset_id: identity.id,
            dataset_version: identity.version,
            source_row_sha256: sha256Json(row),
            source_file: set.file,
          };
        });
      });
    if (
      !roster.length ||
      new Set(roster.map(identityStageTargetKey)).size !== roster.length ||
      intent.targets.length !== roster.length ||
      new Set(intent.targets.map(identityStageTargetKey)).size !== intent.targets.length ||
      intent.targets.some(
        (target) =>
          !roster.some(
            (row) =>
              identityStageTargetKey(row) === identityStageTargetKey(target) &&
              row.source_row_sha256 === target.source_row_sha256,
          ),
      )
    )
      rejectIdentityStage("exact-current-flow-process-roster");
    targets = roster;
    for (const entry of index.filter(
      (item) =>
        item.command === prepareCommand &&
        path.basename(item.path) === "identity-stage-preparation.json",
    )) {
      const retained = readWorkflowArtifact(context, entry).value;
      if (retained.intent_id === intent.intent_id && retained.intent_sha256 !== intentSha256)
        rejectIdentityStage("intent-already-bound");
      if (
        retained.stage_id === stageId &&
        retained.qualification_sha256 !== qualified.qualification_sha256
      )
        rejectIdentityStage("intent-runtime-changed");
      if (retained.stage_id === stageId && retained.authentication_mode !== authentication.mode)
        rejectIdentityStage("intent-authentication-mode-changed");
      if (
        retained.stage_id !== stageId &&
        retained.rows_report_sha256 === intent.rows_report_sha256 &&
        retained.predecessor_identity_sha256 === intent.predecessor_identity_sha256
      )
        rejectIdentityStage("overlapping-retained-stage");
    }
    if (
      state.identity?.entry.sha256 !== intent.predecessor_identity_sha256 &&
      state.identity?.value.stage_id !== stageId
    )
      rejectIdentityStage("current-predecessor-changed");
  };
  const retainedStageFile = (file: string, command: string) =>
    withFoundryTaskMetadata(context, (_, index) => {
      validateCurrent(index);
      const entry = index.findLast(
        (item) => item.command === command && path.resolve(context.taskRoot!, item.path) === file,
      );
      return entry ? readWorkflowArtifact(context, entry).value : null;
    });
  const environment = createFoundryAuthenticationEnvironment(
    authentication,
    context.accountIntent!.sessionReference,
    process.env,
  );
  environment.FOUNDRY_VERIFIED_PROJECT_REF = context.accountIntent!.projectRef;
  environment.FOUNDRY_VERIFIED_USER_ID = context.accountIntent!.userId;
  fs.mkdirSync(output, { recursive: true, mode: 0o700 });
  try {
    const prepare =
      (await retainedStageFile(prepareFile, prepareCommand)) ??
      (await runFoundryTaskOperation(
        context,
        {
          command: prepareCommand,
          options: {
            stage_id: stageId,
            intent_sha256: intentSha256,
            rows_report_sha256: intent.rows_report_sha256,
            predecessor_identity_sha256: intent.predecessor_identity_sha256,
          },
          validateCurrent,
        },
        (operation) => {
          const identity = verifyFoundryRuntimeIdentity(
            context,
            authentication,
            process.env,
            qualified,
          );
          const cli = assertCliRuntimeMatches(qualified.cli.expectation);
          const installed = resolveInstalledTiangongLcaCliPackage();
          const root = path.dirname(prepareFile);
          operation.writeText(path.join(root, "selected-intent.json"), selectedBytes(selected));
          operation.writeJson(path.join(root, "identity-receipt.json"), identity.receipt);
          operation.writeJson(path.join(root, "roster.json"), targets);
          operation.writeJson(path.join(root, "runtime-cli-inventory.json"), {
            qualification: qualified,
            cli: {
              root: installed.packageRoot,
              bin: captureFoundryInput(installed.binPath),
              files: cli.files,
            },
            executable: captureFoundryInput(process.execPath),
          });
          const preparedTargets: PreparedIdentityStageTarget[] = [];
          for (const target of targets) {
            const type = target.dataset_type;
            // The published owner names outputs by ID. A separate version-bound parent prevents collisions.
            const outDir = path.join(root, "targets", sha256Json(target));
            const sourceIndex = path.join(outDir, "source-context.jsonl");
            const rowFile = path.join(outDir, "selected-row.jsonl");
            const row = readRows(target.source_file).find(
              (value) => sha256Json(value) === target.source_row_sha256,
            );
            if (!row) rejectIdentityStage("prepared-source-row");
            operation.writeText(rowFile, JSON.stringify(row) + "\n");
            operation.writeText(
              sourceIndex,
              JSON.stringify({ ...target, source_file: rowFile }) + "\n",
            );
            const owner = createFoundryIdentityOwners(context, qualified, type, {
              environment,
              cwd: root,
            });
            const built = workflowObject(
              owner.invoke(() =>
                owner.preflight.runDatasetIdentityPreflightRequestsBuild({
                  type,
                  rowsFile: rowFile,
                  sourceIndex,
                  outDir,
                }),
              ),
            );
            const indexFile = resolveFoundryOutput(
              context,
              path.resolve(
                context.assetRoot,
                String(workflowObject(built.files).identity_preflight_requests),
              ),
            );
            const audited = workflowObject(
              owner.invoke(() =>
                owner.preflight.runDatasetIdentityPreflightQueryAudit({
                  index: indexFile,
                  outDir: path.join(outDir, "query-audit"),
                }),
              ),
            );
            if (built.status !== "ready" || audited.status !== "passed")
              rejectIdentityStage(
                `request-query-audit:${JSON.stringify({ prepare: built.blockers, audit: audited.blockers })}`,
              );
            const indexRows = readIdentityStageJsonLines(indexFile);
            if (
              indexRows.length !== 1 ||
              identityStageTargetKey(indexRows[0]) !== identityStageTargetKey(target)
            )
              rejectIdentityStage("prepared-roster-count");
            const admittedRow = {
              ...indexRows[0],
              relevant_input_hashes: {
                registered_rows: captureFoundryInput(target.source_file).sha256,
                source_row: target.source_row_sha256,
              },
            };
            const admittedIndex = path.join(outDir, "admitted-identity-preflight-requests.jsonl");
            operation.writeText(admittedIndex, JSON.stringify(admittedRow) + "\n");
            preparedTargets.push({
              ...target,
              owner_source_file: rowFile,
              index: admittedIndex,
              row: admittedRow,
            });
          }
          registerWorkflowStageFiles(context, operation, root);
          const report = {
            schema: "tiangong-foundry.identity-stage-preparation.v1",
            stage_id: stageId,
            intent_id: intent.intent_id,
            descriptor_sha256: selected.descriptor.sha256,
            intent_sha256: intentSha256,
            task_id: context.taskId,
            actor_id: context.actorId,
            rows_report: rowsFile,
            rows_report_sha256: intent.rows_report_sha256,
            predecessor_identity: {
              path: predecessorFile,
              sha256: intent.predecessor_identity_sha256,
            },
            predecessor_identity_sha256: intent.predecessor_identity_sha256,
            qualification_sha256: qualified.qualification_sha256,
            authentication_mode: identity.mode,
            targets: preparedTargets,
            account: {
              project_ref: context.accountIntent!.projectRef,
              user_id: context.accountIntent!.userId,
            },
            prepared_at_utc: operation.nowIso(),
          };
          operation.writeJson(prepareFile, report);
          return report;
        },
      ));
    const preparedTargets = prepare.targets as PreparedIdentityStageTarget[];
    if (
      prepare.schema !== "tiangong-foundry.identity-stage-preparation.v1" ||
      prepare.stage_id !== stageId ||
      prepare.intent_sha256 !== intentSha256 ||
      prepare.qualification_sha256 !== qualified.qualification_sha256 ||
      !Array.isArray(preparedTargets) ||
      preparedTargets.length !== targets.length
    )
      rejectIdentityStage("retained-preparation");
    const usesEdge = qualified.cli.expectation.package_version === "0.4.6";
    const accepted: Array<{
      target: PreparedIdentityStageTarget;
      run: JsonRecord;
      runDir: string;
      row: JsonRecord;
    }> = [];
    const blockers: JsonRecord[] = [];
    let invocations: number | null = 0;
    let thisInvocation: number | null = 0;
    for (const target of preparedTargets) {
      signal?.throwIfAborted();
      const targetId = sha256Json({ stage_id: stageId, target });
      const targetRoot = path.join(output, "dispatch", targetId),
        claimFile = path.join(targetRoot, "dispatch.json");
      const authFile = path.join(targetRoot, "identity-receipt.json"),
        runDir = path.join(targetRoot, "run");
      let newlyClaimed = false;
      let identity: VerifiedFoundryIdentity | null = null;
      const claim =
        (await retainedStageFile(claimFile, dispatchCommand)) ??
        (await runFoundryTaskOperation(
          context,
          {
            command: dispatchCommand,
            options: { stage_id: stageId, target_id: targetId, intent_sha256: intentSha256 },
            validateCurrent(index) {
              validateCurrent(index);
              // Verify after expensive locked metadata; serialized receipts never extend permission.
              if (!fs.existsSync(claimFile))
                identity = verifyFoundryRuntimeIdentity(
                  context,
                  authentication,
                  process.env,
                  qualified,
                );
            },
          },
          (operation) => {
            if (fs.existsSync(claimFile)) {
              // An orphan file without its completed native receipt cannot prove dispatch admission.
              const orphaned = {
                schema: "tiangong-foundry.identity-stage-orphan-observation.v1",
                stage_id: stageId,
                target_id: targetId,
                target,
                claim: captureFoundryInput(claimFile),
                admission_status: "ORPHANED_CLAIM_UNPROVEN",
              };
              operation.writeJson(path.join(targetRoot, "orphaned-claim.json"), orphaned);
              return orphaned;
            }
            if (!identity) rejectIdentityStage("fresh-dispatch-identity");
            assertVerifiedFoundryIdentity(context, identity, qualified);
            operation.writeJson(authFile, identity.receipt);
            const value = {
              schema: "tiangong-foundry.identity-stage-dispatch.v1",
              stage_id: stageId,
              target_id: targetId,
              intent_id: intent.intent_id,
              target,
              auth_receipt: captureFoundryInput(authFile),
              qualification_sha256: qualified.qualification_sha256,
              authentication_mode: identity.mode,
              max_attempts: 1,
              dispatch_state: "CLAIMED_OUTCOME_UNPROVEN",
              claimed_at_utc: new Date().toISOString(),
            };
            operation.writeJson(claimFile, value);
            newlyClaimed = true;
            return value;
          },
        ));
      if (newlyClaimed) {
        signal?.throwIfAborted();
        const fresh = identity as VerifiedFoundryIdentity | null;
        if (!fresh) rejectIdentityStage("fresh-dispatch-identity");
        assertVerifiedFoundryIdentity(context, fresh, qualified);
        // Keep CLI startup independent of digest paths and the workspace's .env.
        const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-identity-stage-"));
        try {
          fs.chmodSync(temporary, 0o700);
          const owner = createFoundryIdentityOwners(context, qualified, target.dataset_type, {
            environment,
            cwd: temporary,
          });
          try {
            if (thisInvocation !== null) thisInvocation += 1;
            if (usesEdge)
              await runFoundryEdgeIdentityPreflight(
                context,
                qualified,
                authentication,
                target.dataset_type,
                target.index,
                runDir,
                {
                  dispatchSha256: sha256Json(claim),
                  sourceSha256: captureFoundryInput(target.owner_source_file).sha256,
                  claimedAt: String(claim.claimed_at_utc),
                  receipt: fresh.receipt,
                },
              );
            else
              owner.invoke(() =>
                owner.preflight.runDatasetIdentityPreflightRun({
                  index: target.index,
                  outDir: runDir,
                  authReceipt: authFile,
                  expectedProjectRef: context.accountIntent!.projectRef,
                  expectedUserId: context.accountIntent!.userId,
                  maxAttempts: 1,
                  timeoutMs: 60_000,
                  authReceiptMaxAgeMs: 60_000,
                }),
              );
          } catch {
            // Retained logs may prove the original result; no new invocation follows this claim.
          }
        } finally {
          fs.rmSync(temporary, { recursive: true, force: true });
        }
      }
      signal?.throwIfAborted();
      await withFoundryTaskMetadata(context, (_, index) => validateCurrent(index));
      try {
        const run = acceptRetainedIdentityStageTarget(
          context,
          qualified,
          target,
          claim,
          authFile,
          runDir,
          authentication.mode,
        );
        accepted.push({ target, ...run, runDir });
        if (invocations !== null) invocations += 1;
      } catch (error) {
        invocations = null;
        if (newlyClaimed) thisInvocation = null;
        blockers.push({
          code: "identity_stage_outcome_unproven",
          target,
          disposition: "UNKNOWN_DO_NOT_REPLAY",
          reason: error instanceof Error ? error.message : "missing-execution-evidence",
        });
        // A partial stage cannot evade this claim through another intent or launch later targets.
        break;
      }
    }
    const resultId = sha256Json({
      accepted: accepted.map(({ target, run }) => ({
        target: identityStageTargetKey(target),
        run: sha256Json(run),
      })),
      blockers,
    });
    const resultRoot = path.join(output, "results", resultId);
    const report = await runFoundryTaskOperation(
      context,
      {
        command: "dataset-workflow-identity",
        options: {
          stage_id: stageId,
          result_id: resultId,
          explicit_new_stage: true,
          intent_sha256: intentSha256,
        },
        validateCurrent,
      },
      (operation) => {
        // Partial raw outputs remain retained but unadopted. Only completed exact executions are indexed.
        const retainedDirectories: string[] = [];
        for (const { target, runDir } of accepted) {
          retainedDirectories.push(
            runDir,
            resolveFoundryOutput(
              context,
              path.resolve(context.assetRoot, String(target.row.output_dir)),
            ),
          );
        }
        registerWorkflowStageFiles(context, operation, retainedDirectories);
        const combined = path.join(resultRoot, "identity-preflight-requests.jsonl");
        operation.writeText(
          combined,
          accepted.map(({ row }) => JSON.stringify(row)).join("\n") + (accepted.length ? "\n" : ""),
        );
        const sets: JsonRecord[] = [];
        const grouped = new Map<string, typeof accepted>();
        for (const item of accepted) {
          const groupKey = JSON.stringify([item.target.dataset_type, item.target.source_file]);
          grouped.set(groupKey, [...(grouped.get(groupKey) ?? []), item]);
        }
        for (const [groupKey, items] of grouped) {
          const groupRoot = path.join(resultRoot, "sets", sha256Text(groupKey));
          const index = path.join(groupRoot, "identity-preflight-requests.jsonl");
          operation.writeText(index, items.map(({ row }) => JSON.stringify(row)).join("\n") + "\n");
          const summary = {
            schema: "tiangong-foundry.identity-stage-set.v1",
            remote_write_mode: "read-only",
            status: items.some(({ run }) => run.status === "completed_with_identity_findings")
              ? "completed_with_identity_findings"
              : "completed",
            type: items[0].target.dataset_type,
            rows: items[0].target.source_file,
            index,
            owner_runs: items.map(({ run }) =>
              path.resolve(context.assetRoot, String(workflowObject(run.files).report)),
            ),
          };
          const summaryFile = path.join(groupRoot, "identity-stage-set.json");
          operation.writeJson(summaryFile, summary);
          sets.push({
            type: summary.type,
            rows: summary.rows,
            index,
            report: summaryFile,
            status: summary.status,
          });
        }
        const report = {
          schema: "tiangong-foundry.identity-stage.v1",
          status: blockers.length ? "blocked" : "completed",
          mode: "explicit-new-read-only-stage",
          explicit_new_stage: true,
          new_cli_execution: usesEdge
            ? false
            : accepted.length
              ? true
              : invocations === null
                ? null
                : false,
          ...(usesEdge ? { execution_transport: "edge" } : {}),
          stage_id: stageId,
          intent_id: intent.intent_id,
          task_id: context.taskId,
          actor_id: context.actorId,
          rows_report: rowsFile,
          owner_base: context.assetRoot,
          predecessor_identity: prepare.predecessor_identity,
          account: prepare.account,
          qualification_sha256: qualified.qualification_sha256,
          authentication_mode: authentication.mode,
          checked_at_utc: operation.nowIso(),
          index: combined,
          counts: {
            admitted_targets: preparedTargets.length,
            accepted_targets: accepted.length,
            cli_invocations: usesEdge ? 0 : invocations,
            ...(usesEdge ? { edge_invocations: invocations } : {}),
            underlying_retrievals: null,
          },
          sets,
          blockers,
        };
        operation.writeJson(path.join(resultRoot, "foundry-identity.json"), report);
        return report;
      },
    );
    return {
      ...report,
      this_invocation: {
        cli_invocations: usesEdge ? 0 : thisInvocation,
        ...(usesEdge ? { edge_invocations: thisInvocation } : {}),
        underlying_retrievals: null,
      },
    };
  } finally {
    delete environment.TIANGONG_LCA_ACCESS_TOKEN;
  }
}
