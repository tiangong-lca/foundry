import { createHash } from "node:crypto";
import {
  parseBatchItemContract,
  sha256BatchJson,
  type BatchItemContract,
} from "@tiangong-lca/cli/batch";
import { SCOPE_RESUME_CONTRACT_SCHEMA, type ScopeResumeContract } from "./scope-resume-contract.ts";

export type LedgerJsonRecord = Record<string, unknown>;
export type LedgerDigestRef = { count: number; sha256: string };
export type AttemptPhase = "persisted" | "running" | "failed" | "recovering";
export type RecoverySource = "execution_error" | "resume_incomplete";

export interface AttemptState {
  itemContract: BatchItemContract;
  attempts: number;
  scopeResumeContract: ScopeResumeContract | null;
  phase: AttemptPhase;
  recoverySource: RecoverySource | null;
  startedAtUtc: string | null;
}

export interface ReduceAttemptStateOptions {
  requireScopeResumeContract?: boolean;
  singleAttemptMutation?: boolean;
}

export class ScopeAttemptLedgerCorruptError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ScopeAttemptLedgerCorruptError";
  }
}

const KNOWN_EVENTS = new Set([
  "attempt_started",
  "attempt_failed",
  "attempt_succeeded",
  "recovery_started",
  "recovery_failed",
  "recovery_succeeded",
  "item_resumed",
  "batch_started",
  "batch_paused",
  "batch_stopped",
  "batch_completed",
  "item_claimed",
  "item_completed",
  "item_identity_drift",
  "item_projection_drift",
  "item_resource_acquired",
  "item_resource_drift",
  "item_resource_queued",
  "item_resource_released",
  "item_resume_rejected",
  "retry_scheduled",
]);

const HEX_64 = /^[0-9a-f]{64}$/u;

const isRecord = (value: unknown): value is LedgerJsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isHex64 = (value: unknown): value is string =>
  typeof value === "string" && HEX_64.test(value);

const sameContract = (left: BatchItemContract, right: BatchItemContract): boolean =>
  left.item_id === right.item_id &&
  left.content_sha256 === right.content_sha256 &&
  left.policy_sha256 === right.policy_sha256;

const sameResumeContract = (
  left: ScopeResumeContract | null,
  right: ScopeResumeContract | null,
): boolean => {
  if (left === null || right === null) return left === right;
  return (
    left.schema === right.schema &&
    left.identity_key === right.identity_key &&
    left.content_sha256 === right.content_sha256 &&
    left.policy_sha256 === right.policy_sha256 &&
    left.executable_sha256 === right.executable_sha256 &&
    left.sha256 === right.sha256
  );
};

export function hashLedgerRows(rows: readonly LedgerJsonRecord[]): string {
  return createHash("sha256")
    .update(rows.map((row) => JSON.stringify(row)).join("\n"))
    .digest("hex");
}

export function computeStateIntegrity(states: ReadonlyMap<string, AttemptState>): LedgerDigestRef {
  const canonical = [...states.values()]
    .sort((left, right) => left.itemContract.item_id.localeCompare(right.itemContract.item_id))
    .map((state) => ({
      item_contract: state.itemContract,
      attempts: state.attempts,
      scope_resume_contract: state.scopeResumeContract,
      attempt_started_at_utc: state.startedAtUtc,
    }));
  return { count: canonical.length, sha256: hashLedgerRows(canonical) };
}

function corrupt(message: string, cause?: unknown): never {
  throw new ScopeAttemptLedgerCorruptError(message, cause ? { cause } : undefined);
}

function requireContract(value: unknown, expectedId: string | null, label: string) {
  let contract: BatchItemContract;
  try {
    contract = parseBatchItemContract(value);
  } catch (error) {
    return corrupt(`Corrupt attempt ledger ${label}: invalid contract.`, error);
  }
  if (expectedId !== null && contract.item_id !== expectedId) {
    corrupt(`Corrupt attempt ledger ${label}: contract item_id mismatch.`);
  }
  return contract;
}

function requireAttempts(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    corrupt(`Corrupt attempt ledger ${label}: invalid attempts.`);
  }
  return value;
}

function requireRecoverySource(value: unknown, label: string): RecoverySource {
  if (value !== "execution_error" && value !== "resume_incomplete") {
    corrupt(`Corrupt attempt ledger ${label}: invalid recovery source.`);
  }
  return value;
}

function parseOptionalTimestamp(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim()) {
    corrupt(`Corrupt attempt ledger ${label}: invalid timestamp.`);
  }
  return value;
}

function parseResumeContract(
  value: unknown,
  expectedId: string,
  required: boolean,
): ScopeResumeContract | null {
  if (value === undefined || value === null) {
    if (required) corrupt(`Missing required scope_resume_contract for ${expectedId}.`);
    return null;
  }
  if (
    !isRecord(value) ||
    value.schema !== SCOPE_RESUME_CONTRACT_SCHEMA ||
    value.identity_key !== expectedId ||
    !isHex64(value.content_sha256) ||
    !isHex64(value.policy_sha256) ||
    !isHex64(value.executable_sha256) ||
    !isHex64(value.sha256)
  ) {
    corrupt(`Corrupt attempt ledger scope_resume_contract for ${expectedId}.`);
  }
  const authority = {
    schema: SCOPE_RESUME_CONTRACT_SCHEMA,
    identity_key: expectedId,
    content_sha256: value.content_sha256,
    policy_sha256: value.policy_sha256,
    executable_sha256: value.executable_sha256,
  };
  if (sha256BatchJson(authority) !== value.sha256) {
    corrupt(`Corrupt attempt ledger scope_resume_contract digest for ${expectedId}.`);
  }
  return { ...authority, sha256: value.sha256 };
}

function extractUniformDigestRef(
  rows: readonly LedgerJsonRecord[],
  field: "state_integrity" | "compacted_prefix",
  required: boolean,
): LedgerDigestRef | null {
  let first: LedgerDigestRef | null = null;
  let sawMissing = false;
  for (const row of rows) {
    const raw = isRecord(row) ? row[field] : undefined;
    if (raw === undefined) {
      if (required || first) corrupt(`Corrupt attempt ledger state: inconsistent ${field}.`);
      sawMissing = true;
      continue;
    }
    if (sawMissing) corrupt(`Corrupt attempt ledger state: inconsistent ${field}.`);
    if (
      !isRecord(raw) ||
      typeof raw.count !== "number" ||
      !Number.isSafeInteger(raw.count) ||
      raw.count < (field === "compacted_prefix" ? 1 : 0) ||
      !isHex64(raw.sha256)
    ) {
      corrupt(`Corrupt attempt ledger state: invalid ${field}.`);
    }
    if (!first) first = { count: raw.count, sha256: raw.sha256 };
    else if (first.count !== raw.count || first.sha256 !== raw.sha256) {
      corrupt(`Corrupt attempt ledger state: conflicting ${field}.`);
    }
  }
  return first;
}

function isLegacyV1ActiveState(rows: readonly LedgerJsonRecord[]): boolean {
  return (
    rows.length > 0 &&
    rows.every(
      (row) =>
        isRecord(row) &&
        row.schema_version === 1 &&
        row.state === "attempted" &&
        row.state_integrity === undefined &&
        row.compacted_prefix === undefined,
    )
  );
}

function assertMatchingActive(
  existing: AttemptState | undefined,
  contract: BatchItemContract,
  resumeContract: ScopeResumeContract | null,
  attempt: number,
  label: string,
): AttemptState {
  if (
    !existing ||
    !sameContract(existing.itemContract, contract) ||
    !sameResumeContract(existing.scopeResumeContract, resumeContract) ||
    existing.attempts !== attempt
  ) {
    corrupt(`Corrupt ${label} for ${contract.item_id}: orphaned or mismatched attempt.`);
  }
  return existing;
}

export function reduceAttemptState(
  stateRows: readonly LedgerJsonRecord[],
  eventRows: readonly LedgerJsonRecord[],
  options: ReduceAttemptStateOptions = {},
): Map<string, AttemptState> {
  const requireResume = options.requireScopeResumeContract === true;
  const singleAttempt = options.singleAttemptMutation === true;
  const states = new Map<string, AttemptState>();
  const legacyV1 = isLegacyV1ActiveState(stateRows);
  const integrity =
    stateRows.length > 0 && !legacyV1
      ? extractUniformDigestRef(stateRows, "state_integrity", true)
      : null;
  const prefix =
    stateRows.length > 0 && !legacyV1
      ? extractUniformDigestRef(stateRows, "compacted_prefix", false)
      : null;
  const emptyMarker =
    !legacyV1 &&
    stateRows.length === 1 &&
    isRecord(stateRows[0]) &&
    stateRows[0].schema_version === 2 &&
    stateRows[0].state === "compacted_empty";
  if (!emptyMarker) {
    for (const row of stateRows) {
      if (!isRecord(row) || row.state !== "attempted") corrupt("Corrupt attempt ledger state row.");
      if (!legacyV1 && row.schema_version !== 2) {
        corrupt("Corrupt attempt ledger state row: unsupported schema_version.");
      }
      const itemContract = requireContract(row.item_contract, null, "state row");
      if (states.has(itemContract.item_id)) {
        corrupt(`Duplicate attempt ledger state row for ${itemContract.item_id}.`);
      }
      const attempts = requireAttempts(row.attempts, "state row");
      if (singleAttempt && attempts !== 1) {
        corrupt(
          `Corrupt attempt ledger state row for ${itemContract.item_id}: attempts must be 1.`,
        );
      }
      states.set(itemContract.item_id, {
        itemContract,
        attempts,
        scopeResumeContract: parseResumeContract(
          row.scope_resume_contract,
          itemContract.item_id,
          requireResume,
        ),
        phase: "persisted",
        recoverySource: null,
        startedAtUtc: parseOptionalTimestamp(row.attempt_started_at_utc, "state row"),
      });
    }
  }
  if (integrity) {
    const computed = computeStateIntegrity(states);
    if (computed.count !== integrity.count || computed.sha256 !== integrity.sha256) {
      corrupt("Corrupt attempt ledger state: state_integrity mismatch (possible row truncation).");
    }
  }
  let skip = 0;
  if (prefix && eventRows.length > 0) {
    if (
      eventRows.length < prefix.count ||
      hashLedgerRows(eventRows.slice(0, prefix.count)) !== prefix.sha256
    ) {
      corrupt("Corrupt attempt ledger events: compacted_prefix mismatch.");
    }
    skip = prefix.count;
  }
  for (const row of eventRows.slice(skip)) {
    if (!isRecord(row) || typeof row.type !== "string" || !KNOWN_EVENTS.has(row.type)) {
      corrupt("Corrupt attempt ledger event row: unknown or missing type.");
    }
    const { type } = row;
    if (type === "batch_started") {
      // A new batch invocation normalizes interrupted in-flight/recovering states to persisted.
      for (const state of states.values()) {
        state.phase = "persisted";
        state.recoverySource = null;
      }
      continue;
    }
    const itemId = typeof row.item_id === "string" ? row.item_id : "";
    if (type === "attempt_started") {
      if (!itemId) corrupt("Corrupt attempt_started: missing item_id.");
      const itemContract = requireContract(row.item_contract, itemId, "attempt_started event");
      const attempt = requireAttempts(row.attempt, "attempt_started event");
      const scopeResumeContract = parseResumeContract(
        row.scope_resume_contract,
        itemId,
        requireResume,
      );
      const existing = states.get(itemId);
      if (existing) {
        if (
          singleAttempt ||
          existing.phase !== "failed" ||
          !sameContract(existing.itemContract, itemContract) ||
          !sameResumeContract(existing.scopeResumeContract, scopeResumeContract) ||
          attempt !== existing.attempts + 1
        ) {
          corrupt(`Conflicting or illegal attempt_started for ${itemId}.`);
        }
      } else if (singleAttempt && attempt !== 1) {
        corrupt(`Corrupt attempt_started for ${itemId}: initial mutation attempt must be 1.`);
      }
      states.set(itemId, {
        itemContract,
        attempts: attempt,
        scopeResumeContract,
        phase: "running",
        recoverySource: null,
        startedAtUtc: parseOptionalTimestamp(row.generated_at_utc, "attempt_started event"),
      });
    } else if (type === "attempt_failed") {
      if (!itemId) corrupt("Corrupt attempt_failed: missing item_id.");
      const contract = requireContract(row.item_contract, itemId, "attempt_failed event");
      const attempt = requireAttempts(row.attempt, "attempt_failed event");
      const resumeContract = parseResumeContract(row.scope_resume_contract, itemId, requireResume);
      const active = assertMatchingActive(
        states.get(itemId),
        contract,
        resumeContract,
        attempt,
        type,
      );
      if (active.phase !== "running") {
        corrupt(`Corrupt attempt_failed for ${itemId}: attempt is not running.`);
      }
      active.phase = "failed";
      active.recoverySource = null;
    } else if (type === "attempt_succeeded") {
      if (!itemId) corrupt("Corrupt attempt_succeeded: missing item_id.");
      const contract = requireContract(row.item_contract, itemId, "attempt_succeeded event");
      const attempt = requireAttempts(row.attempt, "attempt_succeeded event");
      const resumeContract = parseResumeContract(row.scope_resume_contract, itemId, requireResume);
      const active = assertMatchingActive(
        states.get(itemId),
        contract,
        resumeContract,
        attempt,
        type,
      );
      if (active.phase !== "running") {
        corrupt(`Corrupt attempt_succeeded for ${itemId}: cannot succeed after failure/recovery.`);
      }
      states.delete(itemId);
    } else if (type === "recovery_started") {
      if (!itemId) corrupt("Corrupt recovery_started: missing item_id.");
      const contract = requireContract(row.item_contract, itemId, "recovery_started event");
      const attempt = requireAttempts(row.attempt, "recovery_started event");
      const resumeContract = parseResumeContract(row.scope_resume_contract, itemId, requireResume);
      const source = requireRecoverySource(row.source, "recovery_started event");
      const active = assertMatchingActive(
        states.get(itemId),
        contract,
        resumeContract,
        attempt,
        type,
      );
      if (source === "execution_error" && active.phase !== "failed") {
        corrupt(
          `Corrupt recovery_started for ${itemId}: execution_error requires failed phase, got ${active.phase}.`,
        );
      }
      if (source === "resume_incomplete" && active.phase !== "persisted") {
        corrupt(
          `Corrupt recovery_started for ${itemId}: resume_incomplete requires persisted phase, got ${active.phase}.`,
        );
      }
      active.phase = "recovering";
      active.recoverySource = source;
    } else if (type === "recovery_failed") {
      if (!itemId) corrupt("Corrupt recovery_failed: missing item_id.");
      const contract = requireContract(row.item_contract, itemId, "recovery_failed event");
      const attempt = requireAttempts(row.attempt, "recovery_failed event");
      const resumeContract = parseResumeContract(row.scope_resume_contract, itemId, requireResume);
      const source = requireRecoverySource(row.source, "recovery_failed event");
      const active = assertMatchingActive(
        states.get(itemId),
        contract,
        resumeContract,
        attempt,
        type,
      );
      if (active.phase !== "recovering" || active.recoverySource !== source) {
        corrupt(
          `Corrupt recovery_failed for ${itemId}: requires active recovery matching source ${source}.`,
        );
      }
      active.phase = "failed";
      active.recoverySource = null;
    } else if (type === "recovery_succeeded") {
      if (!itemId) corrupt("Corrupt recovery_succeeded: missing item_id.");
      const contract = requireContract(row.item_contract, itemId, "recovery_succeeded event");
      const attempt = requireAttempts(row.attempt, "recovery_succeeded event");
      const resumeContract = parseResumeContract(row.scope_resume_contract, itemId, requireResume);
      const source = requireRecoverySource(row.source, "recovery_succeeded event");
      const active = assertMatchingActive(
        states.get(itemId),
        contract,
        resumeContract,
        attempt,
        type,
      );
      if (active.phase !== "recovering" || active.recoverySource !== source) {
        corrupt(
          `Corrupt recovery_succeeded for ${itemId}: requires active recovery matching source ${source}.`,
        );
      }
      states.delete(itemId);
    } else if (type === "item_resumed") {
      if (!itemId) corrupt("Corrupt item_resumed: missing item_id.");
      const contract = requireContract(row.item_contract, itemId, "item_resumed event");
      const resumeContract = parseResumeContract(row.scope_resume_contract, itemId, requireResume);
      const status = row.status;
      if (status !== "succeeded" && status !== "recovered" && status !== "failed") {
        corrupt(`Corrupt item_resumed for ${itemId}: missing or unsupported status.`);
      }
      const existing = states.get(itemId);
      if (
        existing &&
        (!sameContract(existing.itemContract, contract) ||
          !sameResumeContract(existing.scopeResumeContract, resumeContract))
      ) {
        corrupt(`Corrupt item_resumed for ${itemId}: contract drift.`);
      }
      if (singleAttempt || existing) {
        corrupt(
          `Corrupt item_resumed for ${itemId}: completed-resume event forbidden for attempted mutation.`,
        );
      }
    }
  }
  return states;
}
