import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  createBatchContract,
  createBatchItemContract,
  parseBatchItemContract,
  type BatchEvent,
  type BatchJsonValue,
} from "./cli-support/batch.ts";
import { parseFoundryCommandSpec, commandSpecOptionValue } from "./cli-support/command-spec.ts";
import { createScopeAttemptLedgerService } from "./batch-orchestration/scope-attempt-ledger.ts";
import {
  captureFoundryInput,
  FoundryContextError,
  readFoundryInput,
  resolveFoundryOutput,
  type FoundryRuntimeContext,
} from "./foundry-runtime-context.ts";
import {
  currentWorkflowState,
  readWorkflowArtifact,
  workflowObject,
} from "./foundry-workflow-state.ts";
import { runFoundryTaskOperation } from "./foundry-task-store.ts";
import { sha256Json } from "./identity-preflight-proof.ts";
import type { ArtifactEntry } from "./foundry-task-types.ts";
import { assertFoundryInteractionWriteReady } from "./foundry-workflow-object-scope.ts";
import { isEdgeSupportPlan } from "./foundry-edge-support-plan.ts";

function assertOwnerInteractionReady(
  context: FoundryRuntimeContext,
  entries: readonly ArtifactEntry[],
  repairScope: boolean,
): void {
  if (repairScope) return;
  const state = currentWorkflowState(context, entries);
  if (!state.assessmentComplete)
    throw new FoundryContextError(
      "execution_assessment_incomplete",
      "Owner execution requires complete current assessment coverage.",
    );
  assertFoundryInteractionWriteReady(context, entries);
}

export type OwnerExecutionRequest = ReturnType<typeof buildRequest>;

/**
 * The finalization and mutation evidence a sealed owner scope must retain. Only the registered repair
 * scope — the repair kind whose handoff declares `repair_scope: true` — has neither; any other sealed
 * scope that lost one is refused rather than prepared.
 */
export function ownerExecutionScopeFiles(
  assetRoot: string,
  authorizationValue: Record<string, unknown>,
  handoff: Record<string, unknown>,
) {
  const repairScope =
    authorizationValue.input_kind === "repair_rows" && handoff.repair_scope === true;
  const file = (value: unknown, label: string): string | null => {
    if (typeof value === "string" && value) return path.resolve(assetRoot, value);
    if (repairScope) return null;
    throw new FoundryContextError(
      "execution_request_invalid",
      `A sealed owner scope must retain its ${label}.`,
    );
  };
  return Object.freeze({
    finalize_file: file(handoff.finalize_report, "finalization report"),
    mutation_file: file(handoff.mutation_manifest, "mutation manifest"),
  });
}

function buildRequest(
  context: FoundryRuntimeContext,
  authorization: ReturnType<typeof readWorkflowArtifact>,
) {
  const value = authorization.value,
    input = workflowObject(value.input),
    capsule = workflowObject(value.capsule),
    handoff = workflowObject(value.handoff);
  if (
    value.status !== "sealed" ||
    typeof value.dataset_type !== "string" ||
    typeof input.path !== "string" ||
    !context.accountIntent
  )
    throw new FoundryContextError(
      "execution_request_invalid",
      "Select a sealed current owner scope.",
    );
  readFoundryInput(context, input.path);
  const commands = workflowObject(handoff.commands);
  const commit = isEdgeSupportPlan(commands.commit)
    ? commands.commit
    : parseFoundryCommandSpec(commands.commit);
  const verify = isEdgeSupportPlan(commit)
    ? null
    : parseFoundryCommandSpec(commands.post_write_verify);
  const capsuleFile = resolveFoundryOutput(context, String(capsule.capsule_file));
  const capsuleFact = captureFoundryInput(capsuleFile);
  if (capsuleFact.sha256 !== capsule.capsule_sha256)
    throw new FoundryContextError(
      "execution_capsule_changed",
      "The sealed capsule changed before request preparation.",
    );
  const scopeId = sha256Json({ task: context.taskId, type: value.dataset_type });
  if ((handoff.account_mode ?? "ordinary") !== (context.accountIntent.accountMode ?? "ordinary"))
    throw new FoundryContextError(
      "execution_account_mode_mismatch",
      "Sealed handoff must preserve the registered account verification mode.",
    );
  const content = {
    authorization: authorization.entry.sha256,
    input: captureFoundryInput(input.path),
    capsule: capsuleFact,
    commit,
    verify,
  };
  const policy = {
    task_id: context.taskId!,
    actor_id: context.actorId!,
    project_ref: context.accountIntent.projectRef,
    user_id: context.accountIntent.userId,
    state_code: 0,
    dataset_type: value.dataset_type,
    account_mode: String(handoff.account_mode ?? "ordinary"),
    ...(value.input_kind === "repair_rows" && handoff.repair_scope === true
      ? { repair_scope: true as const }
      : {}),
  };
  const projection = JSON.parse(JSON.stringify(content)) as BatchJsonValue;
  const contract = createBatchContract({
    identity: { task: context.taskId!, scope: scopeId },
    content: projection,
    policy,
  });
  const itemContract = createBatchItemContract({ item_id: scopeId, content: projection, policy });
  return {
    schema: "tiangong-foundry.owner-execution-request.v1" as const,
    scope_id: scopeId,
    content,
    policy,
    contract,
    item_contract: itemContract,
    handoff_file: path.resolve(context.assetRoot, String(workflowObject(handoff.files).report)),
    ...ownerExecutionScopeFiles(context.assetRoot, value, handoff),
  };
}

export async function prepareFoundryOwnerExecution(
  context: FoundryRuntimeContext,
  entries: readonly ArtifactEntry[],
) {
  const state = currentWorkflowState(context, entries),
    approval = state.authorization;
  if (!approval || approval.value.status !== "sealed")
    throw new FoundryContextError(
      "execution_approval_required",
      "A current sealed approval is required.",
    );
  const request = buildRequest(context, approval);
  assertOwnerInteractionReady(context, entries, request.policy.repair_scope === true);
  return runFoundryTaskOperation(
    context,
    {
      command: "dataset-workflow-execution-prepare",
      options: { authorization: approval.entry.sha256 },
      validateCurrent(index) {
        const latest = currentWorkflowState(context, index);
        if (latest.authorization?.entry.sha256 !== approval.entry.sha256)
          throw new FoundryContextError(
            "execution_approval_changed",
            "Approval changed before execution preparation.",
          );
        assertOwnerInteractionReady(context, index, request.policy.repair_scope === true);
      },
    },
    (operation) => {
      operation.writeJson(
        `outputs/execution-requests/${request.scope_id}/${approval.entry.sha256}/owner-execution-request.json`,
        request,
      );
      return request;
    },
  );
}

function parseStoredInputFact(value: unknown) {
  const fact = workflowObject(value);
  if (
    typeof fact.path !== "string" ||
    typeof fact.bytes !== "number" ||
    !Number.isSafeInteger(fact.bytes) ||
    fact.bytes < 0 ||
    typeof fact.sha256 !== "string"
  ) {
    throw new FoundryContextError(
      "execution_request_invalid",
      "Execution request input fact is invalid.",
    );
  }
  return { path: fact.path, bytes: fact.bytes, sha256: fact.sha256 };
}

function parseOwnerExecutionRequest(
  context: FoundryRuntimeContext,
  rawValue: Record<string, unknown>,
): OwnerExecutionRequest {
  const rawPolicy = workflowObject(rawValue.policy);
  const rawContent = workflowObject(rawValue.content);
  if (
    rawValue.schema !== "tiangong-foundry.owner-execution-request.v1" ||
    typeof rawPolicy.task_id !== "string" ||
    typeof rawPolicy.actor_id !== "string" ||
    rawPolicy.task_id !== context.taskId ||
    rawPolicy.actor_id !== context.actorId ||
    typeof rawValue.scope_id !== "string" ||
    typeof rawValue.handoff_file !== "string" ||
    typeof rawContent.authorization !== "string" ||
    typeof rawPolicy.dataset_type !== "string" ||
    typeof rawPolicy.project_ref !== "string" ||
    typeof rawPolicy.user_id !== "string" ||
    typeof rawPolicy.account_mode !== "string" ||
    typeof rawPolicy.state_code !== "number" ||
    (rawValue.finalize_file !== null && typeof rawValue.finalize_file !== "string") ||
    (rawValue.mutation_file !== null && typeof rawValue.mutation_file !== "string")
  )
    throw new FoundryContextError(
      "execution_request_invalid",
      "Execution request does not belong to this task.",
    );
  const inputFact = parseStoredInputFact(rawContent.input);
  const capsuleFact = parseStoredInputFact(rawContent.capsule);
  const commit = isEdgeSupportPlan(rawContent.commit)
    ? rawContent.commit
    : parseFoundryCommandSpec(rawContent.commit);
  const verify = isEdgeSupportPlan(commit) ? null : parseFoundryCommandSpec(rawContent.verify);
  if (isEdgeSupportPlan(commit)) {
    if (
      rawContent.verify !== null ||
      commit.dataset_type !== rawPolicy.dataset_type ||
      commit.user_id !== rawPolicy.user_id ||
      commit.project_ref !== rawPolicy.project_ref ||
      sha256Json(commit.input) !== sha256Json(inputFact)
    )
      throw new FoundryContextError(
        "execution_request_invalid",
        "The Edge draft request differs from the sealed scope.",
      );
  }
  const parsedItemContract = parseBatchItemContract(rawValue.item_contract);
  const policy = {
    task_id: rawPolicy.task_id,
    actor_id: rawPolicy.actor_id,
    project_ref: rawPolicy.project_ref,
    user_id: rawPolicy.user_id,
    state_code: rawPolicy.state_code,
    dataset_type: rawPolicy.dataset_type,
    account_mode: rawPolicy.account_mode,
    ...(rawPolicy.repair_scope === true ? { repair_scope: true as const } : {}),
  };
  const requestContent = {
    authorization: rawContent.authorization,
    input: inputFact,
    capsule: capsuleFact,
    commit,
    verify,
  };
  const content = JSON.parse(JSON.stringify(requestContent)) as BatchJsonValue;
  const expectedContract = createBatchContract({
    identity: { task: policy.task_id, scope: rawValue.scope_id },
    content,
    policy,
  });
  const expectedItemContract = createBatchItemContract({
    item_id: rawValue.scope_id,
    content,
    policy,
  });
  if (
    rawValue.scope_id !== sha256Json({ task: context.taskId, type: policy.dataset_type }) ||
    policy.project_ref !== context.accountIntent?.projectRef ||
    policy.user_id !== context.accountIntent?.userId ||
    policy.account_mode !== (context.accountIntent?.accountMode ?? "ordinary") ||
    policy.state_code !== 0 ||
    sha256Json(rawValue.contract) !== sha256Json(expectedContract) ||
    sha256Json(rawValue.item_contract) !== sha256Json(expectedItemContract)
  )
    throw new FoundryContextError(
      "execution_request_invalid",
      "Owner request scope, account or batch projection changed.",
    );
  return {
    schema: "tiangong-foundry.owner-execution-request.v1",
    scope_id: rawValue.scope_id,
    content: requestContent,
    policy,
    contract: expectedContract,
    item_contract: parsedItemContract,
    handoff_file: rawValue.handoff_file,
    finalize_file: rawValue.finalize_file,
    mutation_file: rawValue.mutation_file,
  };
}

export function readOwnerExecutionRequests(
  context: FoundryRuntimeContext,
  entries: readonly ArtifactEntry[],
) {
  return entries
    .filter(
      (entry) =>
        entry.command === "dataset-workflow-execution-prepare" &&
        path.basename(entry.path) === "owner-execution-request.json",
    )
    .map((entry) => {
      const artifact = readWorkflowArtifact(context, entry);
      const request = parseOwnerExecutionRequest(context, artifact.value);
      return { ...artifact, request };
    });
}

export function ownerAttemptStore(
  context: FoundryRuntimeContext,
  scopeId: string,
  request: { path: string; sha256: string },
) {
  if (!/^[0-9a-f]{64}$/u.test(scopeId))
    throw new FoundryContextError("execution_scope_invalid", "Execution scope id is invalid.");
  const root = resolveFoundryOutput(context, `attempts/owner-v1/${scopeId}`);
  const events = path.join(root, `events-${randomUUID()}.jsonl`),
    state = path.join(root, "state.jsonl");
  const read = (file: string): Record<string, unknown>[] => {
    resolveFoundryOutput(context, file);
    if (!fs.existsSync(file)) return [];
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024 * 1024)
      throw new FoundryContextError(
        "execution_attempt_invalid",
        "Attempt events are not a bounded regular file.",
      );
    const text = fs.readFileSync(file, "utf8");
    if (text && !text.endsWith("\n"))
      throw new FoundryContextError(
        "execution_attempt_invalid",
        "Attempt events are incomplete; mutation replay is forbidden.",
      );
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const item = workflowObject(JSON.parse(line));
        if (item.schema_version !== 1 || !item.request)
          throw new FoundryContextError(
            "execution_attempt_invalid",
            "Unknown attempt evidence cannot permit a mutation.",
          );
        if (item.item_contract) parseBatchItemContract(item.item_contract);
        return item;
      });
  };
  const ledger = createScopeAttemptLedgerService({
    paths: { state, events },
    adapter: {
      nowIso: () => new Date().toISOString(),
      readJsonLines: read,
      appendJsonLine(file, value) {
        resolveFoundryOutput(context, file);
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        const fd = fs.openSync(
          file,
          fs.constants.O_WRONLY |
            fs.constants.O_APPEND |
            fs.constants.O_CREAT |
            fs.constants.O_NOFOLLOW,
          0o600,
        );
        try {
          fs.writeFileSync(fd, JSON.stringify({ ...value, request }) + "\n");
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      },
      writeJsonLines() {
        throw new FoundryContextError(
          "execution_compaction_forbidden",
          "Attempt history remains append-only.",
        );
      },
    },
  });
  return {
    ledger,
    readEvents: () => read(events),
    record: (event: BatchEvent, itemContract: OwnerExecutionRequest["item_contract"]) =>
      ledger.record({ event, itemContract }),
  };
}

export async function markOwnerAttemptConsumed(
  context: FoundryRuntimeContext,
  artifact: ReturnType<typeof readOwnerExecutionRequests>[number],
) {
  const value = {
    schema: "tiangong-foundry.owner-attempt-consumed.v1",
    scope_id: artifact.request.scope_id,
    request: { path: artifact.file, sha256: artifact.entry.sha256 },
    item_contract: artifact.request.item_contract,
    attempts: 1,
  };
  return runFoundryTaskOperation(
    context,
    {
      command: "dataset-workflow-execution-consume",
      options: { request: artifact.entry.sha256 },
      validateCurrent(index) {
        const current = readOwnerExecutionRequests(context, index);
        if (!current.some((item) => item.entry.sha256 === artifact.entry.sha256))
          throw new FoundryContextError(
            "execution_request_changed",
            "The owner request changed before its attempt was consumed.",
          );
        assertOwnerInteractionReady(context, index, artifact.request.policy.repair_scope === true);
        if (
          artifact.request.policy.repair_scope !== true &&
          currentWorkflowState(context, index).authorization?.entry.sha256 !==
            artifact.request.content.authorization
        )
          throw new FoundryContextError(
            "execution_approval_changed",
            "Approval changed before the owner attempt was consumed.",
          );
      },
    },
    (operation) => {
      operation.writeJson(`attempts/owner-v1/${artifact.request.scope_id}/consumed.json`, value);
      return value;
    },
  );
}

export function inspectOwnerExecutions(
  context: FoundryRuntimeContext,
  entries: readonly ArtifactEntry[],
) {
  const requests = readOwnerExecutionRequests(context, entries),
    bySha = new Map(requests.map((item) => [item.entry.sha256, item]));
  const consumed = new Map<string, (typeof requests)[number]>();
  const consume = (value: Record<string, unknown>) => {
    const ref = workflowObject(value.request),
      item = typeof ref.sha256 === "string" ? bySha.get(ref.sha256) : undefined;
    if (
      !item ||
      ref.path !== item.file ||
      (value.scope_id !== undefined && value.scope_id !== item.request.scope_id)
    )
      throw new FoundryContextError(
        "execution_attempt_invalid",
        "Consumed attempt does not bind a registered owner request.",
      );
    const contract = parseBatchItemContract(value.item_contract);
    if (sha256Json(contract) !== sha256Json(item.request.item_contract))
      throw new FoundryContextError("execution_attempt_invalid", "Consumed item contract changed.");
    const prior = consumed.get(item.request.scope_id);
    if (prior && prior.entry.sha256 !== item.entry.sha256)
      throw new FoundryContextError(
        "execution_attempt_invalid",
        "One scope has conflicting consumed requests.",
      );
    consumed.set(item.request.scope_id, item);
  };
  for (const entry of entries.filter(
    (entry) =>
      entry.command === "dataset-workflow-execution-consume" &&
      path.basename(entry.path) === "consumed.json",
  ))
    consume(readWorkflowArtifact(context, entry).value);
  const root = resolveFoundryOutput(context, "attempts");
  if (fs.existsSync(root)) {
    for (const name of fs.readdirSync(root))
      if (name !== "owner-v1")
        throw new FoundryContextError(
          "execution_legacy_attempts",
          "Existing unknown attempts require their original readback recovery.",
        );
    const ownerRoot = resolveFoundryOutput(context, path.join(root, "owner-v1"));
    if (fs.existsSync(ownerRoot))
      for (const scope of fs.readdirSync(ownerRoot)) {
        if (!/^[0-9a-f]{64}$/u.test(scope))
          throw new FoundryContextError(
            "execution_attempt_invalid",
            "Unknown execution scope directory.",
          );
        const directory = resolveFoundryOutput(context, path.join(ownerRoot, scope));
        for (const name of fs.readdirSync(directory)) {
          const file = resolveFoundryOutput(context, path.join(directory, name)),
            stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024 * 1024)
            throw new FoundryContextError(
              "execution_attempt_invalid",
              "Attempt state is not a bounded regular file.",
            );
          const bytes = fs.readFileSync(file, "utf8");
          if (name === "consumed.json") {
            const value = workflowObject(JSON.parse(bytes));
            if (value.schema !== "tiangong-foundry.owner-attempt-consumed.v1")
              throw new FoundryContextError(
                "execution_attempt_invalid",
                "Unknown consumed marker.",
              );
            consume(value);
          } else if (/^events-[0-9a-f-]+\.jsonl$/u.test(name)) {
            if (bytes && !bytes.endsWith("\n"))
              throw new FoundryContextError(
                "execution_attempt_invalid",
                "Incomplete attempt history cannot allow replay.",
              );
            for (const line of bytes.split("\n").filter(Boolean)) {
              const event = workflowObject(JSON.parse(line));
              if (event.schema_version !== 1 || !event.request)
                throw new FoundryContextError(
                  "execution_attempt_invalid",
                  "Unknown attempt event.",
                );
              if (
                ["attempt_started", "attempt_failed", "attempt_succeeded"].includes(
                  String(event.type),
                )
              )
                consume(event);
            }
          } else
            throw new FoundryContextError("execution_attempt_invalid", "Unknown attempt file.");
        }
      }
  }
  const results = entries
    .filter(
      (entry) =>
        entry.command === "dataset-workflow-execution-result" &&
        path.basename(entry.path) === "owner-execution-result.json",
    )
    .map((entry) => readWorkflowArtifact(context, entry));
  const verified = new Map<string, (typeof results)[number]>();
  for (const result of results)
    if (result.value.status === "verified" || result.value.status === "recovered") {
      const item = bySha.get(String(result.value.request_sha256));
      if (!item || consumed.get(item.request.scope_id)?.entry.sha256 !== item.entry.sha256)
        throw new FoundryContextError(
          "execution_result_invalid",
          "Execution result has no matching consumed request.",
        );
      const proof = workflowObject(result.value.readback);
      if (
        proof.status !== "verified" ||
        proof.request_scope !== item.request.scope_id ||
        !Array.isArray(proof.blockers) ||
        proof.blockers.length
      )
        throw new FoundryContextError(
          "execution_result_invalid",
          "Execution result has no verified readback.",
        );
      const edge = isEdgeSupportPlan(item.request.content.commit)
        ? item.request.content.commit
        : null;
      if (edge && proof.edge_plan_sha256 !== edge.sha256)
        throw new FoundryContextError(
          "execution_result_invalid",
          "Readback must bind the original Edge draft plan.",
        );
      const native =
        !edge &&
        commandSpecOptionValue(item.request.content.commit, "--execution-contract") !== null;
      const referenceSpec = edge ? null : parseFoundryCommandSpec(item.request.content.verify);
      const referenceSelected =
        Boolean(edge?.reference_intent) ||
        (referenceSpec !== null &&
          commandSpecOptionValue(referenceSpec, "--reference-intent-file") !== null);
      const referenceFacts = referenceSelected ? proof.reference_evidence : [];
      const expectedReferenceFacts =
        edge?.reference_intent && edge.reference_evidence
          ? [edge.reference_evidence, ...edge.reference_intent]
          : (referenceSpec?.binding.artifacts.filter((fact) =>
              ["reference_intent", "reference_precommit", "reference_review"].includes(fact.role),
            ) ?? []);
      if (
        !Array.isArray(referenceFacts) ||
        (referenceSelected &&
          (expectedReferenceFacts.length < 3 ||
            referenceFacts.length !== expectedReferenceFacts.length ||
            !expectedReferenceFacts.every((bound) =>
              referenceFacts.some((raw) => {
                const fact = workflowObject(raw);
                return (
                  typeof fact.path === "string" &&
                  path.resolve(context.assetRoot, bound.path) === path.resolve(fact.path) &&
                  bound.sha256 === fact.sha256 &&
                  bound.bytes === fact.bytes
                );
              }),
            )))
      )
        throw new FoundryContextError(
          "execution_result_invalid",
          "Reference-intent completion requires every bound reference evidence fact.",
        );
      for (const raw of [
        ...referenceFacts,
        proof.input,
        proof.report,
        proof.checks,
        ...(native ? [proof.commit_report] : []),
      ]) {
        const fact = workflowObject(raw);
        if (typeof fact.path !== "string")
          throw new FoundryContextError(
            "execution_result_invalid",
            "Readback content fact is missing.",
          );
        if (item.request.policy.repair_scope === true && raw === proof.input) {
          if (
            fact.path !== item.request.content.input.path ||
            fact.sha256 !== item.request.content.input.sha256 ||
            fact.bytes !== item.request.content.input.bytes
          )
            throw new FoundryContextError(
              "execution_result_invalid",
              "Repair readback input must equal the registered source candidate.",
            );
          readFoundryInput(context, fact.path);
        } else resolveFoundryOutput(context, fact.path);
        const current = captureFoundryInput(fact.path);
        if (current.sha256 !== fact.sha256 || current.bytes !== fact.bytes)
          throw new FoundryContextError(
            "execution_result_changed",
            "Recorded execution readback evidence changed.",
          );
      }
      verified.set(item.request.scope_id, result);
    }
  return {
    requests,
    consumed,
    verified,
    pending: [...consumed.values()].filter((item) => !verified.has(item.request.scope_id)),
  };
}

export function completedOwnerScopes(
  context: FoundryRuntimeContext,
  entries: readonly ArtifactEntry[],
) {
  const execution = inspectOwnerExecutions(context, entries),
    state = currentWorkflowState(context, entries);
  const completed = new Map<string, Record<string, unknown>>();
  for (const raw of Array.isArray(state.finalization?.value.sets)
    ? state.finalization.value.sets
    : []) {
    const scope = workflowObject(raw),
      type = String(scope.type),
      id = sha256Json({ task: context.taskId, type });
    const done = execution.verified.get(id),
      requested = execution.consumed.get(id);
    if (!done || !requested || typeof scope.final_rows !== "string") continue;
    const input = captureFoundryInput(scope.final_rows);
    if (
      input.sha256 !== requested.request.content.input.sha256 ||
      input.bytes !== requested.request.content.input.bytes
    )
      throw new FoundryContextError(
        "execution_completed_scope_changed",
        "A completed scope cannot acquire different rows through a new finalization.",
      );
    completed.set(type, scope);
  }
  const progressSha256 = sha256Json(
    [...execution.verified.entries()].map(([id, value]) => [id, value.entry.sha256]).sort(),
  );
  return { ...execution, completed, progressSha256 };
}
