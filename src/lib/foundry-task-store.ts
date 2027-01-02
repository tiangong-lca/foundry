import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { withBatchRunLock } from "./cli-support/batch.ts";
import {
  captureFoundryInput,
  resolveFoundryInputPath,
  resolveFoundryOutput,
  writeFoundryArtifact,
  assertFoundryWorkspaceWrite,
  type FoundryRuntimeContext,
  type FoundryInputFact,
} from "./foundry-runtime-context.ts";
import { sha256Json } from "./identity-preflight-proof.ts";
import {
  fail,
  object,
  exact,
  timestamp,
  bytes,
  digest,
  taskPath,
  relative,
  readTaskBytes,
  readTaskJson,
  reference,
  facts,
  sameFact,
  maxIndexBytes,
  parseArtifactIndexEntry,
  buildOperationPlan,
  buildOperationReceipt,
} from "./foundry-task-io.ts";
import {
  requiredTask,
  createTask,
  loadTask,
  bindAccountIntent,
} from "./foundry-task-registration.ts";
import {
  WorkflowChildFailure,
  workflowFailureCommand,
  workflowFailureFile,
  readWorkflowChildFailure,
  serializeWorkflowFailureResult,
} from "./foundry-workflow-child-failure.ts";
import type {
  JsonRecord,
  FileReference,
  ArtifactFact,
  ArtifactEntry,
  LoadedTask,
  FoundryTaskOptions,
  FoundryTaskOperation,
  OperationPlan,
  OperationReceipt,
} from "./foundry-task-types.ts";
export type {
  FoundryTaskOptions,
  FoundryTaskOperation,
  FoundryTaskJob,
} from "./foundry-task-types.ts";

/**
 * The synchronous verified snapshot of one task: registered job, bound account intent, hash-chained
 * artifact index and re-verified frozen sources. It is the same verification the locked metadata
 * transaction performs, exposed for read-only projections that cannot await; callers that read a
 * *foreign* task synchronously must re-check the snapshot's stability themselves.
 */
export function readVerifiedTaskSnapshot(
  context: FoundryRuntimeContext,
  options: { verifyCommands?: readonly string[] } = {},
): { readonly task: LoadedTask; readonly index: readonly ArtifactEntry[] } {
  requiredTask(context);
  const task = loadTask(context, {});
  bindAccountIntent(context);
  const index = readFoundryTaskArtifactIndex(context);
  const extra = index
    .filter((entry) => options.verifyCommands?.includes(entry.command))
    .map((entry) => ({
      path: taskPath(context, entry.path),
      bytes: entry.bytes,
      sha256: entry.sha256,
    }));
  verifyInputs(context, task, index, [...context.inputs, ...extra]);
  return { task, index };
}

export async function withFoundryTaskMetadata<T>(
  context: FoundryRuntimeContext,
  inspect: (task: LoadedTask, index: readonly ArtifactEntry[]) => T,
  options: { verifyCommands?: readonly string[] } = {},
): Promise<T> {
  requiredTask(context);
  const inspectCurrent = () => {
    const snapshot = readVerifiedTaskSnapshot(context, options);
    return inspect(snapshot.task, snapshot.index);
  };
  if (context.workspaceAccess === "read") return inspectCurrent();
  const runPath = resolveFoundryOutput(context, `task-locks/${context.taskId}.json`, "state");
  return withBatchRunLock(
    {
      runPath,
      identity: {
        schema: "foundry-task-store-lock.v1",
        workspace_id: context.workspaceId,
        task_id: context.taskId,
      },
      reason: "Foundry task metadata verification",
    },
    inspectCurrent,
  );
}

function selectedInput(context: FoundryRuntimeContext, file: string): FoundryInputFact {
  const resolved = resolveFoundryInputPath(context, file);
  return context.inputs.find((fact) => fact.path === resolved)!;
}

function producerLookup(context: FoundryRuntimeContext, index: readonly ArtifactEntry[]) {
  const key = (fact: FoundryInputFact) => JSON.stringify([fact.path, fact.sha256, fact.bytes]);
  const byFact = new Map<string, ArtifactEntry[]>();
  for (const entry of index) {
    const id = key({
      path: taskPath(context, entry.path),
      sha256: entry.sha256,
      bytes: entry.bytes,
    });
    const candidates = byFact.get(id) ?? [];
    candidates.push(entry);
    byFact.set(id, candidates);
  }
  return (fact: FoundryInputFact, before = Number.POSITIVE_INFINITY) =>
    (byFact.get(key(fact)) ?? []).filter((entry) => entry.sequence < before);
}

/** Prove a selected derived input descends from a selected approved input in the same verified index. */
export async function assertFoundryTaskInputLineage(
  context: FoundryRuntimeContext,
  ancestorFile: string,
  derivedFile: string,
): Promise<Readonly<{ ancestor: FoundryInputFact; derived: FoundryInputFact }>> {
  const ancestor = selectedInput(context, ancestorFile);
  const derived = selectedInput(context, derivedFile);
  if (sameFact(ancestor, derived))
    fail("task_lineage_not_derived", "A derived authorization requires a distinct indexed output.");
  return withFoundryTaskMetadata(context, (task, index) => {
    const findProducers = producerLookup(context, index);
    const first = findProducers(derived);
    if (!first.length) fail("task_lineage_invalid", "Derived input has no indexed producer.");
    const pending = [...first];
    const visited = new Set<string>();
    while (pending.length) {
      const entry = pending.pop()!;
      if (visited.has(entry.record_sha256)) continue;
      visited.add(entry.record_sha256);
      const receiptBytes = readTaskBytes(context, entry.receipt.path);
      if (digest(receiptBytes) !== entry.receipt.sha256)
        fail("task_lineage_invalid", "Derived input producer receipt changed.");
      const receipt = object(JSON.parse(receiptBytes.toString("utf8")));
      exact(receipt, ["schema", "mode", "status", "plan", "job_sha256", "outputs", "result"]);
      const outputs = facts(receipt.outputs);
      if (
        receipt.schema !== "tiangong-foundry.operation-receipt.v1" ||
        receipt.mode !== "deterministic-local" ||
        receipt.status !== "completed" ||
        receipt.job_sha256 !== task.jobSha256 ||
        !outputs.some(
          (output) =>
            output.path === entry.path &&
            output.bytes === entry.bytes &&
            output.sha256 === entry.sha256,
        )
      )
        fail("task_lineage_invalid", "Derived input has no valid same-task producer receipt.");
      const planRef = reference(receipt.plan);
      const planBytes = readTaskBytes(context, planRef.path);
      if (digest(planBytes) !== planRef.sha256)
        fail("task_lineage_invalid", "Derived input producer plan changed.");
      const plan = object(JSON.parse(planBytes.toString("utf8")));
      exact(plan, [
        "schema",
        "operation_id",
        "job_sha256",
        "command",
        "options_sha256",
        "input_scope_sha256",
        "inputs",
        "created_at_utc",
      ]);
      const parents = facts(plan.inputs);
      const computedOperation = sha256Json({
        job: task.jobSha256,
        command: plan.command,
        input_scope: sha256Json(parents),
        options: plan.options_sha256,
      });
      if (
        plan.schema !== "tiangong-foundry.operation-plan.v1" ||
        plan.operation_id !== entry.operation_id ||
        computedOperation !== entry.operation_id ||
        plan.job_sha256 !== task.jobSha256 ||
        plan.command !== entry.command ||
        plan.input_scope_sha256 !== entry.input_scope_sha256 ||
        sha256Json(parents) !== entry.input_scope_sha256 ||
        !timestamp(plan.created_at_utc)
      )
        fail("task_lineage_invalid", "Derived input producer binding changed.");
      for (const parent of parents) {
        if (sameFact(parent, ancestor)) return Object.freeze({ ancestor, derived });
        pending.push(...findProducers(parent, entry.sequence));
      }
    }
    return fail(
      "task_lineage_scope_mismatch",
      "Derived input is valid task output but does not descend from the approved input scope.",
    );
  });
}

export function readFoundryTaskArtifactIndex(context: FoundryRuntimeContext): ArtifactEntry[] {
  const content = readTaskBytes(context, "artifact-index.jsonl", maxIndexBytes).toString("utf8");
  if (content && !content.endsWith("\n"))
    fail(
      "task_index_incomplete",
      "Artifact index is truncated; do not infer missing entries as permission.",
    );
  let previous: string | null = null;
  return content
    .split("\n")
    .filter(Boolean)
    .map((line, index) => {
      const parsed = parseArtifactIndexEntry(context, line, index + 1, previous);
      previous = parsed.record_sha256;
      return parsed;
    });
}

function verifyRecordedArtifact(context: FoundryRuntimeContext, fact: ArtifactFact): void {
  const actual = captureFoundryInput(taskPath(context, fact.path));
  if (actual.bytes !== fact.bytes || actual.sha256 !== fact.sha256)
    fail(
      "task_artifact_changed",
      "Recorded artifact bytes no longer match their producer evidence.",
    );
}

function verifyInputs(
  context: FoundryRuntimeContext,
  task: Pick<LoadedTask, "jobSha256" | "sources">,
  index: ArtifactEntry[],
  inputs: readonly FoundryInputFact[] = context.inputs,
): void {
  for (const source of task.sources) {
    try {
      if (sameFact(captureFoundryInput(source.path), source)) continue;
    } catch {
      /* No unavailable source becomes fresh scope. */
    }
    fail(
      "task_source_changed",
      "Original source is missing or changed; restore its frozen snapshot or create an explicit revision.",
    );
  }
  const verified = new Set<string>();
  const producers = producerLookup(context, index);
  const findProducer = (fact: FoundryInputFact, before = Number.POSITIVE_INFINITY) =>
    producers(fact, before)[0];
  for (const fact of inputs) {
    if (!task.sources.some((source) => sameFact(source, fact))) {
      const first = findProducer(fact);
      if (!first)
        fail(
          "task_input_unrecognized",
          "Input is neither frozen source nor an indexed derived artifact; a new scope requires explicit revision.",
        );
      const pending = [first];
      while (pending.length) {
        const entry = pending.pop()!;
        if (verified.has(entry.record_sha256)) continue;
        const receiptBytes = readTaskBytes(context, entry.receipt.path);
        if (digest(receiptBytes) !== entry.receipt.sha256)
          fail("task_lineage_invalid", "Derived input producer receipt changed.");
        const receipt = object(JSON.parse(receiptBytes.toString("utf8")));
        exact(receipt, ["schema", "mode", "status", "plan", "job_sha256", "outputs", "result"]);
        if (
          receipt.schema !== "tiangong-foundry.operation-receipt.v1" ||
          receipt.mode !== "deterministic-local" ||
          receipt.status !== "completed" ||
          receipt.job_sha256 !== task.jobSha256
        )
          fail("task_lineage_invalid", "Derived input has no completed producer in the same task.");
        const outputs = facts(receipt.outputs);
        if (
          !outputs.some(
            (output) =>
              output.path === entry.path &&
              output.bytes === entry.bytes &&
              output.sha256 === entry.sha256,
          )
        )
          fail("task_lineage_invalid", "Derived input is outside its producer output scope.");
        const planRef = reference(receipt.plan);
        const planBytes = readTaskBytes(context, planRef.path);
        if (digest(planBytes) !== planRef.sha256)
          fail("task_lineage_invalid", "Producer input plan changed.");
        const plan = object(JSON.parse(planBytes.toString("utf8")));
        exact(plan, [
          "schema",
          "operation_id",
          "job_sha256",
          "command",
          "options_sha256",
          "input_scope_sha256",
          "inputs",
          "created_at_utc",
        ]);
        const parents = facts(plan.inputs);
        const computedOperation = sha256Json({
          job: task.jobSha256,
          command: plan.command,
          input_scope: sha256Json(parents),
          options: plan.options_sha256,
        });
        if (
          plan.schema !== "tiangong-foundry.operation-plan.v1" ||
          plan.operation_id !== entry.operation_id ||
          computedOperation !== entry.operation_id ||
          plan.job_sha256 !== task.jobSha256 ||
          plan.command !== entry.command ||
          plan.input_scope_sha256 !== entry.input_scope_sha256 ||
          sha256Json(parents) !== entry.input_scope_sha256 ||
          !timestamp(plan.created_at_utc)
        )
          fail("task_lineage_invalid", "Producer binding does not match the artifact index.");
        for (const parent of parents) {
          if (task.sources.some((source) => sameFact(source, parent))) continue;
          const earlier = findProducer(parent, entry.sequence);
          if (!earlier)
            fail("task_lineage_invalid", "Producer input has no earlier source-bound artifact.");
          pending.push(earlier);
        }
        verified.add(entry.record_sha256);
      }
    }
    if (!sameFact(captureFoundryInput(fact.path), fact))
      fail("input_changed", "Current operation input changed after selection.");
  }
}

/** Reuse the producer/source verifier for every indexed artifact without selecting a new runtime. */
export function verifyFoundryTaskArtifactLineage(
  context: FoundryRuntimeContext,
  task: Pick<LoadedTask, "jobSha256" | "sources">,
  index: ArtifactEntry[],
): void {
  verifyInputs(
    context,
    task,
    index,
    index.map((entry) => ({
      path: taskPath(context, entry.path),
      bytes: entry.bytes,
      sha256: entry.sha256,
    })),
  );
}

function replaceIndex(
  context: FoundryRuntimeContext,
  entries: ArtifactEntry[],
  before: Buffer,
): void {
  const target = taskPath(context, "artifact-index.jsonl");
  const content = Buffer.from(
    entries.map((entry) => JSON.stringify(entry)).join("\n") + (entries.length ? "\n" : ""),
  );
  if (content.length > maxIndexBytes)
    fail("task_index_limit", "Artifact index exceeds the bounded metadata store.");
  const temp = taskPath(context, `.artifact-index-${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (!readTaskBytes(context, target, maxIndexBytes).equals(before))
      fail("task_index_conflict", "Artifact index changed outside the task lock.");
    fs.renameSync(temp, target);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

/** Short local preparation transaction. Remote mutation/batch execution must not use this replay path. */
export async function runFoundryTaskOperation(
  context: FoundryRuntimeContext,
  input: {
    command:
      | "dataset-curation-cleanup"
      | "dataset-tidas-import"
      | "dataset-context-pack"
      | "dataset-workflow-rows"
      | "dataset-workflow-assessment"
      | "dataset-workflow-identity"
      | "dataset-workflow-identity-stage-prepare"
      | "dataset-workflow-identity-stage-dispatch"
      | "dataset-workflow-finalize"
      | "dataset-workflow-authorization"
      | "dataset-workflow-native-contract"
      | "dataset-workflow-repair-preflight"
      | "dataset-workflow-reference-input"
      | "dataset-workflow-quality-review"
      | "dataset-workflow-execution-prepare"
      | "dataset-workflow-execution-result"
      | "dataset-workflow-execution-consume"
      | "dataset-workflow-execution-observation"
      | "dataset-workflow-reference-verify"
      | "dataset-workflow-interaction"
      | "dataset-semantic-apply";
    options: JsonRecord;
    task?: FoundryTaskOptions;
    validateCurrent?: (index: readonly ArtifactEntry[]) => void;
  },
  operation: (transaction: FoundryTaskOperation) => JsonRecord,
): Promise<JsonRecord> {
  assertFoundryWorkspaceWrite(context);
  requiredTask(context);
  const lockPath = resolveFoundryOutput(context, `task-locks/${context.taskId}.json`, "state");
  return withBatchRunLock(
    {
      runPath: lockPath,
      identity: {
        schema: "foundry-task-store-lock.v1",
        workspace_id: context.workspaceId,
        task_id: context.taskId,
      },
      reason: "Foundry local task preparation",
    },
    () => {
      requiredTask(context);
      const task = fs.existsSync(taskPath(context, "foundry-job.json"))
        ? loadTask(context, input.task ?? {})
        : createTask(context, input.task ?? {});
      bindAccountIntent(context);
      const indexBefore = readTaskBytes(context, "artifact-index.jsonl", maxIndexBytes);
      const index = readFoundryTaskArtifactIndex(context);
      verifyInputs(context, task, index);
      input.validateCurrent?.(
        Object.freeze(
          index.map((entry) =>
            Object.freeze({ ...entry, receipt: Object.freeze({ ...entry.receipt }) }),
          ),
        ),
      );
      const inputScopeSha256 = sha256Json(context.inputs);
      const optionsSha256 = sha256Json(input.options);
      const operationId = sha256Json({
        job: task.jobSha256,
        command: input.command,
        input_scope: inputScopeSha256,
        options: optionsSha256,
      });
      const planPath = `checkpoints/${operationId}.plan.json`;
      const receiptPath = `checkpoints/${operationId}.json`;
      let plan: OperationPlan;
      if (fs.existsSync(taskPath(context, planPath))) {
        const old = readTaskJson(context, planPath);
        exact(old, [
          "schema",
          "operation_id",
          "job_sha256",
          "command",
          "options_sha256",
          "input_scope_sha256",
          "inputs",
          "created_at_utc",
        ]);
        if (
          old.schema !== "tiangong-foundry.operation-plan.v1" ||
          old.operation_id !== operationId ||
          old.job_sha256 !== task.jobSha256 ||
          old.command !== input.command ||
          old.options_sha256 !== optionsSha256 ||
          old.input_scope_sha256 !== inputScopeSha256 ||
          sha256Json(old.inputs) !== inputScopeSha256 ||
          !timestamp(old.created_at_utc)
        )
          fail("task_operation_changed", "Existing operation plan does not match current inputs.");
        plan = buildOperationPlan({
          operationId,
          jobSha256: task.jobSha256,
          command: input.command,
          optionsSha256,
          inputScopeSha256,
          inputs: facts(old.inputs),
          createdAtUtc: old.created_at_utc,
        });
      } else {
        plan = {
          schema: "tiangong-foundry.operation-plan.v1",
          operation_id: operationId,
          job_sha256: task.jobSha256,
          command: input.command,
          options_sha256: optionsSha256,
          input_scope_sha256: inputScopeSha256,
          inputs: context.inputs.map((fact) => ({ ...fact })),
          created_at_utc: new Date().toISOString(),
        };
        writeFoundryArtifact(context, planPath, bytes(plan));
      }
      const planRef = { path: planPath, sha256: digest(readTaskBytes(context, planPath)) };
      let receipt: OperationReceipt;
      let result: JsonRecord;
      let childFailure: WorkflowChildFailure | undefined;
      if (fs.existsSync(taskPath(context, receiptPath))) {
        const old = readTaskJson(context, receiptPath);
        exact(old, ["schema", "mode", "status", "plan", "job_sha256", "outputs", "result"]);
        if (old.status === "failed") {
          const retained = readWorkflowChildFailure(
            context,
            index.filter((entry) => entry.operation_id === operationId),
          );
          if (!retained)
            fail(
              "workflow_failure_receipt_invalid",
              "Failed local operation has no indexed original diagnostic receipt; do not rerun it.",
            );
          const failure = new WorkflowChildFailure(retained.failure);
          failure.retainedArtifact = {
            path: taskPath(context, retained.entry.path),
            bytes: retained.entry.bytes,
            sha256: retained.entry.sha256,
          };
          throw failure;
        }
        if (
          old.schema !== "tiangong-foundry.operation-receipt.v1" ||
          old.mode !== "deterministic-local" ||
          old.status !== "completed" ||
          old.job_sha256 !== task.jobSha256 ||
          sha256Json(old.plan) !== sha256Json(planRef)
        )
          fail("task_receipt_invalid", "Operation receipt does not match this local preparation.");
        const outputs = facts(old.outputs);
        for (const fact of outputs) verifyRecordedArtifact(context, fact);
        const resultRef = reference(old.result);
        const data = readTaskBytes(context, resultRef.path);
        if (
          digest(data) !== resultRef.sha256 ||
          !outputs.some((fact) => fact.path === resultRef.path && fact.sha256 === resultRef.sha256)
        )
          fail("task_receipt_invalid", "Cached result is not a current operation artifact.");
        result = object(JSON.parse(data.toString("utf8")));
        receipt = buildOperationReceipt({
          plan: reference(old.plan),
          jobSha256: task.jobSha256,
          outputs,
          result: resultRef,
        });
      } else {
        const outputs = new Map<string, ArtifactFact>();
        const jsonObjects = new Map<string, FileReference>();
        let active = true;
        const write = (file: string, content: string | Buffer) => {
          if (!active)
            fail("task_operation_closed", "Operation writers cannot escape the task transaction.");
          loadTask(context, input.task ?? {});
          const relativePath = relative(context, file);
          const consumedMarker =
            input.command === "dataset-workflow-execution-consume" &&
            /^attempts\/owner-v1\/[0-9a-f]{64}\/consumed\.json$/u.test(relativePath);
          if (!/^(?:outputs|evidence)\//u.test(relativePath) && !consumedMarker)
            fail(
              "task_output_role_invalid",
              "Command output cannot overwrite task control records.",
            );
          writeFoundryArtifact(context, file, content);
          const fact = captureFoundryInput(taskPath(context, file));
          outputs.set(relativePath, { path: relativePath, bytes: fact.bytes, sha256: fact.sha256 });
        };
        try {
          result = operation({
            job: task.job,
            operationId,
            inputScopeSha256,
            nowIso: () => plan.created_at_utc,
            writeText(file, content) {
              write(
                file,
                typeof content === "string"
                  ? content
                  : Buffer.from(content.buffer, content.byteOffset, content.byteLength),
              );
            },
            writeJson(file, value) {
              const data = bytes(value);
              write(file, data);
              jsonObjects.set(digest(data), {
                path: relative(context, file),
                sha256: digest(data),
              });
            },
            registerExistingFiles(files) {
              if (!active)
                fail(
                  "task_operation_closed",
                  "Operation writers cannot escape the task transaction.",
                );
              if (!files.length) return;
              const roster = [...files];
              const verifyCurrent = () => {
                assertFoundryWorkspaceWrite(context);
                const current = loadTask(context, input.task ?? {});
                if (current.jobSha256 !== task.jobSha256)
                  fail(
                    "task_operation_changed",
                    "Task registration changed during output capture.",
                  );
                verifyInputs(context, task, index);
              };
              const capture = (file: string) => {
                assertFoundryWorkspaceWrite(context);
                const relativePath = relative(context, file);
                if (!/^(?:outputs|evidence)\//u.test(relativePath))
                  fail(
                    "task_output_role_invalid",
                    "Existing outputs cannot register task control records.",
                  );
                return { relativePath, fact: captureFoundryInput(taskPath(context, file)) };
              };
              // This read-only capture executes no owner command and writes no file bytes.
              // Fresh writer/runtime/input bookends precede a second guarded read of every output.
              verifyCurrent();
              const captured = roster.map(capture);
              verifyCurrent();
              const rechecked = roster.map(capture);
              for (const [position, current] of rechecked.entries()) {
                const previous = captured[position];
                if (
                  current.relativePath !== previous.relativePath ||
                  !sameFact(current.fact, previous.fact)
                )
                  fail("task_artifact_changed", "Existing output changed during capture.");
              }
              verifyCurrent();
              for (const { relativePath, fact } of rechecked)
                outputs.set(relativePath, {
                  path: relativePath,
                  bytes: fact.bytes,
                  sha256: fact.sha256,
                });
            },
          });
          const resultRef = jsonObjects.get(digest(bytes(result)));
          if (!resultRef)
            fail(
              "task_result_not_recorded",
              "Local operation must write its exact returned report as an artifact.",
            );
          assertFoundryWorkspaceWrite(context);
          const currentTask = loadTask(context, input.task ?? {});
          if (currentTask.jobSha256 !== task.jobSha256)
            fail("task_operation_changed", "Task registration changed before receipt publication.");
          verifyInputs(context, task, index);
          receipt = {
            schema: "tiangong-foundry.operation-receipt.v1",
            mode: "deterministic-local",
            status: "completed",
            plan: planRef,
            job_sha256: task.jobSha256,
            outputs: [...outputs.values()],
            result: resultRef,
          };
          writeFoundryArtifact(context, receiptPath, bytes(receipt));
        } catch (error) {
          if (!(error instanceof WorkflowChildFailure)) throw error;
          // Retain diagnostic evidence only after the same fresh publication checks as success.
          assertFoundryWorkspaceWrite(context);
          const currentTask = loadTask(context, input.task ?? {});
          if (currentTask.jobSha256 !== task.jobSha256)
            fail("task_operation_changed", "Task registration changed before receipt publication.");
          verifyInputs(context, task, index);
          childFailure = error;
          // Partial stage outputs are never indexed as completed business producers.
          const failurePath = `evidence/failures/${operationId}/${workflowFailureFile}`;
          result = {
            schema: "tiangong-foundry.workflow-operation-failure.v1",
            status: "failed",
            task_id: context.taskId,
            operation_id: operationId,
            command: input.command,
            input_scope_sha256: inputScopeSha256,
            failure: error.evidence,
          };
          const content = serializeWorkflowFailureResult(result);
          writeFoundryArtifact(context, failurePath, content);
          receipt = {
            schema: "tiangong-foundry.operation-receipt.v1",
            mode: "deterministic-local",
            status: "failed",
            plan: planRef,
            job_sha256: task.jobSha256,
            outputs: [{ path: failurePath, bytes: content.length, sha256: digest(content) }],
            result: { path: failurePath, sha256: digest(content) },
          };
          writeFoundryArtifact(context, receiptPath, bytes(receipt));
        } finally {
          active = false;
        }
      }
      const receiptRef = { path: receiptPath, sha256: digest(readTaskBytes(context, receiptPath)) };
      const next = [...index];
      for (const fact of receipt.outputs) {
        if (
          next.some(
            (entry) =>
              entry.operation_id === operationId &&
              entry.path === fact.path &&
              entry.sha256 === fact.sha256,
          )
        )
          continue;
        const entry = {
          schema: "tiangong-foundry.artifact-index.v2" as const,
          sequence: next.length + 1,
          previous_sha256: next.at(-1)?.record_sha256 ?? null,
          operation_id: operationId,
          command: receipt.status === "failed" ? workflowFailureCommand : input.command,
          input_scope_sha256: inputScopeSha256,
          receipt: receiptRef,
          ...fact,
        };
        next.push({ ...entry, record_sha256: sha256Json(entry) });
      }
      if (next.length !== index.length) replaceIndex(context, next, indexBefore);
      if (childFailure) {
        const fact = receipt.outputs[0];
        childFailure.retainedArtifact = {
          path: taskPath(context, fact.path),
          bytes: fact.bytes,
          sha256: fact.sha256,
        };
        throw childFailure;
      }
      return result;
    },
  );
}
