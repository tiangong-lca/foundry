import {
  createBatchItemContract,
  type BatchAttemptedResumeItem,
  type BatchEvent,
  type BatchItemContract,
} from "@tiangong-lca/cli/batch";

import { runLockedCliBatch } from "./cli-bounded-batch-runner.ts";
import type { ScopeResumeContract } from "./scope-resume-contract.ts";

export class FoundryScopeMutationReadbackRequiredError extends Error {
  constructor(itemId: string, options?: ErrorOptions) {
    super(
      `Scope mutation ${itemId} has no exact verified readback and must not be replayed.`,
      options,
    );
    this.name = "FoundryScopeMutationReadbackRequiredError";
  }
}

export interface FoundryScopeBatchFamilyPolicy {
  familyGroupKey: string | null;
  optimizationRole: string;
}

export interface RunFoundryScopeBatchOptions<
  TScope extends Record<string, unknown>,
  TRawResult extends Record<string, unknown>,
  TResult extends Record<string, unknown>,
> {
  runPath: string;
  outDirIdentity: string;
  scopeFileIdentity: string;
  pauseFileIdentity: string | null;
  command: string;
  profile: string;
  targetUserId: string;
  stateCode: number;
  selectionOrder: string;
  stopAfterBlocked: number | null;
  maxConcurrency: number;
  items: readonly TScope[];
  getScopeKey: (scope: TScope) => string;
  getScopeResumeContract: (scope: TScope) => ScopeResumeContract;
  getFamilyPolicy: (scope: TScope) => FoundryScopeBatchFamilyPolicy;
  executeScope: (scope: TScope, inputIndex: number) => Promise<TRawResult>;
  recoverScopeMutation: (
    scope: TScope,
    error: unknown,
    source: "execution_error" | "resume_incomplete",
  ) => Promise<TRawResult | null> | TRawResult | null;
  recoverScopeFailure: (scope: TScope, error: unknown) => TRawResult;
  summarizeScope: (scope: TScope, result: TRawResult) => TResult;
  afterScope?: () => void;
  afterBatch?: () => void;
  beforeUnlock?: () => void;
  pauseRequested: () => boolean;
  resumeItems?: readonly BatchAttemptedResumeItem[];
  loadResumeItems?: () => readonly BatchAttemptedResumeItem[];
  prepareLockedBatch?: () => {
    items: readonly TScope[];
    resumeItems?: readonly BatchAttemptedResumeItem[];
  };
  onEvent?: (input: {
    event: BatchEvent;
    itemContract: BatchItemContract | null;
    scopeResumeContract: ScopeResumeContract | null;
  }) => void | Promise<void>;
}

export interface FoundryScopeBatchResult<TResult extends Record<string, unknown>> {
  results: TResult[];
  paused: boolean;
  stoppedAfterBlocked: boolean;
  unclaimedCount: number;
}

export async function runFoundryScopeBatch<
  TScope extends Record<string, unknown>,
  TRawResult extends Record<string, unknown>,
  TResult extends Record<string, unknown>,
>(
  options: RunFoundryScopeBatchOptions<TScope, TRawResult, TResult>,
): Promise<FoundryScopeBatchResult<TResult>> {
  let stoppedAfterBlocked = false;
  const itemContent = (scope: TScope) => ({
    scope_content_sha256: options.getScopeResumeContract(scope).content_sha256,
  });
  const itemPolicy = (scope: TScope) => {
    const family = options.getFamilyPolicy(scope);
    const resume = options.getScopeResumeContract(scope);
    return {
      scope_policy_sha256: resume.policy_sha256,
      scope_executable_sha256: resume.executable_sha256,
      scope_contract_sha256: resume.sha256,
      profile: options.profile,
      family_group_key: family.familyGroupKey,
      optimization_role: family.optimizationRole,
    };
  };
  let scopeContracts = new Map<string, ScopeResumeContract>();
  let itemContracts = new Map<string, BatchItemContract>();
  const indexItems = (items: readonly TScope[]) => {
    scopeContracts = new Map(
      items.map((s) => [options.getScopeKey(s), options.getScopeResumeContract(s)]),
    );
    itemContracts = new Map(
      items.map((s) => {
        const id = options.getScopeKey(s);
        return [
          id,
          createBatchItemContract({ item_id: id, content: itemContent(s), policy: itemPolicy(s) }),
        ];
      }),
    );
  };
  indexItems(options.items);
  const unresolved = (itemId: string, cause: unknown) => ({
    status: "unresolved" as const,
    error: new FoundryScopeMutationReadbackRequiredError(itemId, { cause }),
  });
  let results: TResult[] = [];
  const batch = await runLockedCliBatch({
    runPath: options.runPath,
    reason: `${options.profile}-scope-import`,
    identity: {
      schema: "tiangong-foundry.scope-batch.v1",
      command: options.command,
      profile: options.profile,
      out_dir: options.outDirIdentity,
      scope_file: options.scopeFileIdentity,
    },
    content: options.items.map((scope) => options.getScopeResumeContract(scope)),
    policy: {
      mode: "mutation",
      max_concurrency: options.maxConcurrency,
      target_user_id: options.targetUserId,
      state_code: options.stateCode,
      selection_order: options.selectionOrder,
      pause_file: options.pauseFileIdentity,
      stop_after_blocked: options.stopAfterBlocked,
    },
    items: options.items,
    getItemIdentity: options.getScopeKey,
    projectItemContent: itemContent,
    projectItemPolicy: itemPolicy,
    getExclusiveKey: ({ item: scope }) =>
      options.getFamilyPolicy(scope).familyGroupKey ?? `scope:${options.getScopeKey(scope)}`,
    mode: "mutation",
    maxConcurrency: options.maxConcurrency,
    prepareLockedRun: options.prepareLockedBatch
      ? () => {
          const prepared = options.prepareLockedBatch!();
          indexItems(prepared.items);
          return {
            items: prepared.items,
            content: prepared.items.map((scope) => options.getScopeResumeContract(scope)),
            resumeItems: prepared.resumeItems,
          };
        }
      : undefined,
    execute: async ({ item: scope, input_index: inputIndex }) => {
      try {
        const raw = await options.executeScope(scope, inputIndex);
        if (raw.commit_dispatched === true && raw.status !== "verified") {
          throw new FoundryScopeMutationReadbackRequiredError(options.getScopeKey(scope));
        }
        return options.summarizeScope(scope, raw);
      } finally {
        try {
          options.afterScope?.();
        } catch {
          // Best-effort callback; scheduling and ledgers remain authoritative.
        }
      }
    },
    afterRun: options.afterBatch,
    beforeUnlock: (completedBatch) => {
      results = completedBatch.results_completion_order.map((entry) =>
        entry.status === "failed"
          ? options.summarizeScope(entry.item, options.recoverScopeFailure(entry.item, entry.error))
          : entry.value,
      );
      options.beforeUnlock?.();
    },
    recoverMutation: async ({ item: scope, item_id: itemId, error, source }) => {
      try {
        const recovered = await options.recoverScopeMutation(scope, error, source);
        return recovered
          ? { status: "recovered", value: options.summarizeScope(scope, recovered) }
          : unresolved(itemId, error);
      } catch (cause) {
        return unresolved(itemId, cause);
      }
    },
    resumeItems: options.resumeItems,
    loadResumeItems: options.loadResumeItems,
    eventSink: (event) =>
      options.onEvent?.({
        event,
        itemContract: event.item_id ? (itemContracts.get(event.item_id) ?? null) : null,
        scopeResumeContract: event.item_id ? (scopeContracts.get(event.item_id) ?? null) : null,
      }),
    shouldPauseBeforeClaim: options.pauseRequested,
    shouldStop: ({ results_completion_order: completionResults }) => {
      if (options.stopAfterBlocked == null) return false;
      const blockedCount = completionResults.filter(
        (entry) => entry.status !== "failed" && entry.value.status === "blocked",
      ).length;
      stoppedAfterBlocked = blockedCount >= options.stopAfterBlocked;
      return stoppedAfterBlocked;
    },
  });
  return {
    results,
    paused: batch.status === "paused",
    stoppedAfterBlocked: stoppedAfterBlocked || batch.status === "stopped",
    unclaimedCount: batch.unclaimed_item_ids.length,
  };
}
