import { isPersistenceError } from "./attempt-ledger-io.ts";
import { scopeResumeMismatchReason, type ScopeResumeContract } from "./scope-resume-contract.ts";

type JsonRecord = Record<string, unknown>;

export interface ScopeMutationRecoveryPaths {
  okScopes: string;
  okProcesses: string;
  scopeCheckpoints: string;
  resumeContractsByScopeKey: ReadonlyMap<string, ScopeResumeContract>;
}

export interface ScopeMutationRecoveryAdapter {
  nowIso: () => string;
  asText: (value: unknown) => string;
  readJson: (filePath: string) => JsonRecord;
  readJsonLines: (filePath: string) => JsonRecord[];
  fileExists: (filePath: string | null) => boolean;
  resolveRepoPath: (value: unknown) => string | null;
  repoRelative: (filePath: string | null) => string;
  appendJsonLine: (filePath: string, row: JsonRecord) => void;
  getAttemptStartedAt?: (scopeKey: string) => string | null;
  getBaselineRowCounts?: (scopeKey: string) => { okScopes: number; okProcesses: number } | null;
}

function record(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function identity(row: JsonRecord): string | null {
  const id = row.process_id ?? row.dataset_id ?? row.id;
  const version = row.process_version ?? row.dataset_version ?? row.version ?? "00.00.001";
  return id ? `${id}@${version}` : null;
}

const ISO_UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u;

function parseStrictUtcMs(value: unknown): number | null {
  if (typeof value !== "string" || !ISO_UTC_MS.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function rowNotPredating(
  row: JsonRecord,
  attemptStartedAtUtc: string | null,
  requireBoundary: boolean,
): boolean {
  if (attemptStartedAtUtc === null) return !requireBoundary;
  const startMs = parseStrictUtcMs(attemptStartedAtUtc);
  const rowMs = parseStrictUtcMs(row.generated_at_utc);
  return startMs !== null && rowMs !== null && rowMs >= startMs;
}

export function createScopeMutationRecoveryService({
  paths,
  adapter,
}: {
  paths: ScopeMutationRecoveryPaths;
  adapter: ScopeMutationRecoveryAdapter;
}) {
  function recover(scope: JsonRecord, source: string, error?: unknown): JsonRecord | null {
    if (isPersistenceError(error)) return null;
    const processId = adapter.asText(scope.process_id ?? scope.id);
    const processVersion = adapter.asText(scope.process_version ?? scope.version) || "00.00.001";
    const key = `${processId}@${processVersion}`;
    const expected = paths.resumeContractsByScopeKey.get(key);
    if (!expected) return null;
    const requireBoundary = typeof adapter.getAttemptStartedAt === "function";
    const attemptStartedAt = adapter.getAttemptStartedAt?.(key) ?? null;
    const baseline =
      source === "execution_error" ? (adapter.getBaselineRowCounts?.(key) ?? null) : null;
    const okScopeRows = adapter.readJsonLines(paths.okScopes);
    const exactScope = okScopeRows
      .slice(baseline?.okScopes ?? 0)
      .findLast(
        (row) =>
          row.status === "verified" &&
          identity(row) === key &&
          scopeResumeMismatchReason(row.resume_contract, expected) === null &&
          rowNotPredating(row, attemptStartedAt, requireBoundary),
      );
    if (exactScope) {
      return {
        status: "verified",
        recovery: { source, disposition: "exact_verified_scope_ledger" },
        stages: [],
      };
    }
    const okProcessRows = adapter.readJsonLines(paths.okProcesses);
    const processRow = okProcessRows
      .slice(baseline?.okProcesses ?? 0)
      .findLast(
        (row) =>
          row.status === "verified" &&
          identity(row) === key &&
          scopeResumeMismatchReason(row.resume_contract, expected) === null &&
          rowNotPredating(row, attemptStartedAt, requireBoundary),
      );
    if (!processRow) return null;
    const files = record(processRow.files);
    const closeoutPath = adapter.resolveRepoPath(
      files.process_closeout_report ?? files.closeout_report,
    );
    if (!adapter.fileExists(closeoutPath)) return null;
    const closeout = adapter.readJson(closeoutPath!);
    if (closeout.status !== "completed") return null;
    const now = adapter.nowIso();
    adapter.appendJsonLine(paths.okScopes, {
      schema_version: 1,
      generated_at_utc: now,
      process_id: processId,
      process_version: processVersion,
      status: "verified",
      report: processRow.report ?? null,
      rows: { flows: null, processes: 1 },
      resume_contract: expected,
      recovery: {
        source,
        disposition: "verified_process_closeout_readback",
        closeout_report: adapter.repoRelative(closeoutPath),
      },
    });
    adapter.appendJsonLine(paths.scopeCheckpoints, {
      schema_version: 1,
      generated_at_utc: now,
      process_id: processId,
      process_version: processVersion,
      state: "verified_recovered_readback",
      resume_contract: expected,
      closeout_report: adapter.repoRelative(closeoutPath),
    });
    return {
      status: "verified",
      recovery: { source, disposition: "verified_process_closeout_readback" },
      stages: [
        {
          stage: "scope.readback_recovery",
          status: "completed",
          report: adapter.repoRelative(closeoutPath),
        },
      ],
    };
  }

  return Object.freeze({ recover });
}
