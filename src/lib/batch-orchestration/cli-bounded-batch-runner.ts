import {
  createBatchContract,
  runBoundedBatch,
  withBatchRunLock,
  type BatchJsonValue,
  type BatchResumeItem,
  type BatchRunResult,
  type RunBoundedBatchOptions,
} from "@tiangong-lca/cli/batch";

export class BatchRunCallbackError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BatchRunCallbackError";
  }
}

function isEexistError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "EEXIST");
}

export interface LockedCliBatchPreparation<TInput, TOutput> {
  items: readonly TInput[];
  content?: BatchJsonValue;
  resumeItems?: readonly BatchResumeItem<TOutput>[];
}

export type RunLockedCliBatchOptions<
  TInput,
  TOutput,
  TIdentity extends BatchJsonValue,
  TExclusiveKey extends string = string,
> = Omit<
  RunBoundedBatchOptions<TInput, TOutput, TIdentity, TExclusiveKey>,
  "contract" | "resume"
> & {
  runPath: string;
  reason: string;
  identity: TIdentity;
  content: BatchJsonValue;
  policy: BatchJsonValue;
  resumeItems?: readonly BatchResumeItem<TOutput>[];
  loadResumeItems?: () => readonly BatchResumeItem<TOutput>[];
  prepareLockedRun?: () => LockedCliBatchPreparation<TInput, TOutput>;
  afterRun?: () => void;
  beforeUnlock?: (result: BatchRunResult<TInput, TOutput, TIdentity>) => void;
};

export async function runLockedCliBatch<
  TInput,
  TOutput,
  TIdentity extends BatchJsonValue,
  TExclusiveKey extends string = string,
>(
  options: RunLockedCliBatchOptions<TInput, TOutput, TIdentity, TExclusiveKey>,
): Promise<BatchRunResult<TInput, TOutput, TIdentity>> {
  const {
    runPath,
    reason,
    identity,
    content,
    policy,
    items,
    resumeItems,
    loadResumeItems,
    prepareLockedRun,
    afterRun,
    beforeUnlock,
    ...batchOptions
  } = options;
  return withBatchRunLock({ runPath, identity, reason }, async () => {
    try {
      const prepared = prepareLockedRun ? prepareLockedRun() : undefined;
      const resolvedItems = prepared ? prepared.items : items;
      const resolvedContent = prepared?.content !== undefined ? prepared.content : content;
      const contract = createBatchContract({ identity, content: resolvedContent, policy });
      const resolvedResumeItems =
        prepared?.resumeItems ?? (loadResumeItems ? loadResumeItems() : resumeItems);
      const result = await runBoundedBatch<TInput, TOutput, TIdentity, TExclusiveKey>({
        ...batchOptions,
        items: resolvedItems,
        contract,
        resume: resolvedResumeItems ? { contract, items: resolvedResumeItems } : undefined,
      });
      beforeUnlock?.(result);
      try {
        afterRun?.();
      } catch {
        // Best-effort post-batch hook; scheduling and ledgers remain authoritative.
      }
      return result;
    } catch (error) {
      // CLI withStateFileLock retries on EEXIST; wrap callback-originated EEXIST so a failed
      // ledger or compaction step can never replay the protected batch callback.
      if (isEexistError(error)) {
        throw new BatchRunCallbackError("Batch run callback failed with EEXIST.", { cause: error });
      }
      throw error;
    }
  });
}
