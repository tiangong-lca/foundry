import type {
  BatchAttemptedResumeItem,
  BatchEvent,
  BatchItemContract,
} from "@tiangong-lca/cli/batch";
import {
  computeStateIntegrity,
  hashLedgerRows,
  reduceAttemptState,
  ScopeAttemptLedgerCorruptError,
  type LedgerDigestRef,
  type LedgerJsonRecord,
  type ReduceAttemptStateOptions,
} from "./scope-attempt-ledger-reducer.ts";
import type { ScopeResumeContract } from "./scope-resume-contract.ts";

export { ScopeAttemptLedgerCorruptError };

export interface ScopeAttemptLedgerAdapter {
  nowIso: () => string;
  readJsonLines: (filePath: string) => LedgerJsonRecord[];
  appendJsonLine: (filePath: string, row: LedgerJsonRecord) => void;
  writeJsonLines: (filePath: string, rows: readonly LedgerJsonRecord[]) => void;
}

export interface ScopeAttemptLedgerPaths {
  state: string;
  events: string;
}

export interface ScopeAttemptEventInput {
  event: BatchEvent;
  itemContract: BatchItemContract | null;
  scopeResumeContract?: ScopeResumeContract | null;
}

export function createScopeAttemptLedgerService({
  paths,
  adapter,
  policy = {},
}: {
  paths: ScopeAttemptLedgerPaths;
  adapter: ScopeAttemptLedgerAdapter;
  policy?: ReduceAttemptStateOptions;
}) {
  const snapshot = () => {
    const events = adapter.readJsonLines(paths.events);
    return {
      states: reduceAttemptState(adapter.readJsonLines(paths.state), events, policy),
      events,
    };
  };

  function buildStateRows(
    states: ReturnType<typeof reduceAttemptState>,
    generatedAt: string,
    compactedPrefix?: LedgerDigestRef,
  ): LedgerJsonRecord[] {
    const stateIntegrity = computeStateIntegrity(states);
    const meta = {
      schema_version: 2,
      generated_at_utc: generatedAt,
      state_integrity: stateIntegrity,
      ...(compactedPrefix ? { compacted_prefix: compactedPrefix } : {}),
    };
    if (states.size === 0) {
      return [{ ...meta, state: "compacted_empty" }];
    }
    return [...states.values()]
      .sort((left, right) => left.itemContract.item_id.localeCompare(right.itemContract.item_id))
      .map((state) => ({
        ...meta,
        state: "attempted",
        item_contract: state.itemContract,
        attempts: state.attempts,
        scope_resume_contract: state.scopeResumeContract,
        attempt_started_at_utc: state.startedAtUtc,
      }));
  }

  return Object.freeze({
    loadResumeItems(selectedIds: ReadonlySet<string>): BatchAttemptedResumeItem[] {
      return [...snapshot().states.values()]
        .filter((state) => selectedIds.has(state.itemContract.item_id))
        .map((state) => ({ ...state.itemContract, state: "attempted", attempts: state.attempts }));
    },
    getAttemptStartedAt(itemId: string): string | null {
      return snapshot().states.get(itemId)?.startedAtUtc ?? null;
    },
    record(input: ScopeAttemptEventInput): void {
      adapter.appendJsonLine(paths.events, {
        schema_version: 1,
        generated_at_utc: adapter.nowIso(),
        ...input.event,
        item_contract: input.itemContract,
        scope_resume_contract: input.scopeResumeContract ?? null,
      });
    },
    compact(): void {
      const { states, events } = snapshot();
      const generatedAt = adapter.nowIso();
      const finalRows = buildStateRows(states, generatedAt);
      if (events.length === 0) {
        adapter.writeJsonLines(paths.state, finalRows);
        return;
      }
      const compactedPrefix = { count: events.length, sha256: hashLedgerRows(events) };
      adapter.writeJsonLines(paths.state, buildStateRows(states, generatedAt, compactedPrefix));
      adapter.writeJsonLines(paths.events, []);
      adapter.writeJsonLines(paths.state, finalRows);
    },
  });
}
