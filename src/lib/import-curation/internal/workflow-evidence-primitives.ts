import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalPayloadSha256, unwrapStrictDatasetRow } from "../../post-write-root-proof.ts";
import { datasetIdentity, detectDatasetType, unwrapDatasetPayload } from "./dataset-payload.ts";
export { unwrapStrictDatasetRow };
import { asText, fileExists, readJsonOrJsonl, resolveRepoPath } from "./runtime-io.ts";

interface JsonRecord {
  [key: string]: unknown;
}

export interface ImmutableFileSnapshot {
  bytes: Buffer;
  text: string;
  byteLength: number;
  sha256: string;
}

export function readImmutableFileSnapshot(filePath: string): ImmutableFileSnapshot {
  if (!fs.lstatSync(filePath).isFile()) {
    throw new Error(`Expected regular file for digest-bound read: ${filePath}`);
  }
  const bytes = fs.readFileSync(filePath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, text: bytes.toString("utf8"), byteLength: bytes.byteLength, sha256 };
}

export function matchesImmutableFileSnapshot(
  filePath: string,
  snapshot: ImmutableFileSnapshot,
): boolean {
  try {
    const cur = readImmutableFileSnapshot(filePath);
    return cur.byteLength === snapshot.byteLength && cur.sha256 === snapshot.sha256;
  } catch {
    return false;
  }
}

export function evidenceEntries(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null) return [];
  return [value];
}

export function firstNonEmptyEvidenceValue(entry: unknown, keys: readonly string[]): string {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "";
  const record = entry as JsonRecord;
  for (const key of keys) {
    const value = asText(record[key]);
    if (value) return value;
  }
  return "";
}

export const evidenceSourceKeys = [
  "source",
  "source_id",
  "sourceId",
  "source_file",
  "sourceFile",
  "context_kind",
  "contextKind",
  "citation",
  "cited_source",
  "citedSource",
  "provenance",
];

export const evidenceTraceKeys = [
  "quote_or_trace",
  "quoteOrTrace",
  "quote",
  "trace",
  "source_trace",
  "sourceTrace",
  "source_path",
  "sourcePath",
  "source_field",
  "sourceField",
  "field_path",
  "fieldPath",
  "json_pointer",
  "jsonPointer",
  "path",
  "evidence_path",
  "evidencePath",
  "pointer",
  "note",
  "excerpt",
];

export function hasNonEmptyTraceEvidence(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.some((item) => hasNonEmptyTraceEvidence(item));
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return false;
}

export function hasStructuredTraceEvidence(value: unknown): boolean {
  return evidenceEntries(value)
    .filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry))
    .some(
      (entry) =>
        firstNonEmptyEvidenceValue(entry, evidenceSourceKeys) &&
        firstNonEmptyEvidenceValue(entry, evidenceTraceKeys),
    );
}

export const PRECEDING_VERSION_REF_RE =
  /(?:^|\/)(?:common:)?referenceToPrecedingDataSetVersion(?:\/\d+)?$/u;

const REF_TABLE_BY_TYPE: Array<readonly [string, string]> = [
  ["contact", "contacts"],
  ["compliance system", "sources"],
  ["compliancesystem", "sources"],
  ["flow property", "flowproperties"],
  ["flowproperty", "flowproperties"],
  ["flow data", "flows"],
  ["lcia method", "lciamethods"],
  ["lciamethod", "lciamethods"],
  ["life cycle model", "lifecyclemodels"],
  ["lifecycle model", "lifecyclemodels"],
  ["lifecyclemodel", "lifecyclemodels"],
  ["process", "processes"],
  ["source", "sources"],
  ["unit group", "unitgroups"],
  ["unitgroup", "unitgroups"],
];

const REF_TABLE_BY_PATH: Array<readonly [string, string]> = [
  ["flowproperties", "flowproperties"],
  ["flowproperty", "flowproperties"],
  ["flowdataset", "flows"],
  ["lciamethod", "lciamethods"],
  ["lifecyclemodel", "lifecyclemodels"],
  ["datasetformat", "sources"],
  ["compliancesystem", "sources"],
  ["datasource", "sources"],
  ["source", "sources"],
  ["processdataset", "processes"],
  ["unitgroup", "unitgroups"],
  ["commissioner", "contacts"],
  ["personorentity", "contacts"],
  ["ownership", "contacts"],
  ["contact", "contacts"],
];

export interface PayloadReferenceOccurrence {
  table: string | null;
  id: string;
  version: string;
  path: string;
  isPrecedingVersion: boolean;
}

function escapePointerSegment(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function isTraceSegmentPath(segments: readonly string[]): boolean {
  return (
    segments.includes("common:other") &&
    segments.some(
      (segment) =>
        segment.startsWith("tiangongfoundry:") && segment.toLowerCase().includes("trace"),
    )
  );
}

function isPrecedingSegments(segments: readonly string[]): boolean {
  if (segments.length === 0) return false;
  const last = segments[segments.length - 1];
  const candidate =
    /^\d+$/u.test(last) && segments.length >= 2 ? segments[segments.length - 2] : last;
  return (
    candidate === "referenceToPrecedingDataSetVersion" ||
    candidate === "common:referenceToPrecedingDataSetVersion"
  );
}

function inferRefTable(
  typeValue: unknown,
  segments: readonly string[],
  isPreceding: boolean,
  fallbackTable: string | null,
): string | null {
  const typeText = asText(typeValue).toLowerCase();
  if (typeText) {
    const byType = REF_TABLE_BY_TYPE.find(([token]) => typeText.includes(token));
    if (byType) return byType[1];
  }
  const compactPath = segments
    .join(".")
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, "");
  if (compactPath) {
    const byPath = REF_TABLE_BY_PATH.find(([token]) => compactPath.includes(token));
    if (byPath) return byPath[1];
  }
  return isPreceding ? fallbackTable : null;
}

export function collectPayloadReferenceOccurrences(
  value: unknown,
  fallbackTable: string | null = null,
): PayloadReferenceOccurrence[] {
  const refs: PayloadReferenceOccurrence[] = [];
  const visit = (node: unknown, segments: string[]): void => {
    if (isTraceSegmentPath(segments)) return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) visit(node[i], [...segments, String(i)]);
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as JsonRecord;
    const pointer = segments.length > 0 ? `/${segments.map(escapePointerSegment).join("/")}` : "/";
    const id = asText(
      record["@refObjectId"] ?? record.refObjectId ?? record.ref_object_id ?? record.ref_id,
    );
    if (id) {
      const version = asText(
        record["@version"] ?? record.version ?? record.refVersion ?? record.ref_version,
      );
      const isPrecedingVersion = isPrecedingSegments(segments);
      const table = inferRefTable(
        record["@type"] ?? record.type,
        segments,
        isPrecedingVersion,
        fallbackTable,
      );
      refs.push({ table, id, version, path: pointer, isPrecedingVersion });
    } else if (typeof record["@flowUUID"] === "string" && record["@flowUUID"].trim()) {
      const flowVersion = asText(record["@version"] ?? record.version);
      refs.push({
        table: "flows",
        id: record["@flowUUID"].trim(),
        version: flowVersion,
        path: pointer,
        isPrecedingVersion: false,
      });
    }
    for (const [key, child] of Object.entries(record)) {
      visit(child, [...segments, key]);
    }
  };
  visit(value, []);
  return refs;
}

const CANONICAL_REF_VERSION_RE = /^\d{2}\.\d{2}\.\d{3}$/u;

export function createReferenceCoverageTracker(
  expectedRefsByRow: readonly (readonly PayloadReferenceOccurrence[])[],
  options: { batchRootKeys?: ReadonlySet<string>; expectAbsent?: boolean } = {},
) {
  const freshByRow = new Map<number, Set<string>>();
  const precedingByRow = new Map<number, Set<string>>();
  const refKey = (table: string, id: string, version: string) =>
    `${table}\u0000${id}\u0000${version}`;

  return {
    precedingAllowedPaths(
      rowIndex: number,
      table: string,
      id: string,
      version: string,
    ): Set<string> {
      const refs = expectedRefsByRow[rowIndex] ?? [];
      return new Set(
        refs
          .filter(
            (r) =>
              r.isPrecedingVersion && r.table === table && r.id === id && r.version === version,
          )
          .map((r) => r.path),
      );
    },
    recordVerified(
      rowIndex: number,
      table: string,
      id: string,
      version: string,
      checkPath: string,
      isPrecedingOutdated: boolean,
    ): void {
      const key = refKey(table, id, version);
      if (isPrecedingOutdated) {
        const set = precedingByRow.get(rowIndex) ?? new Set<string>();
        set.add(`${key}\u0000${checkPath}`);
        precedingByRow.set(rowIndex, set);
      } else {
        const set = freshByRow.get(rowIndex) ?? new Set<string>();
        set.add(key);
        freshByRow.set(rowIndex, set);
      }
    },
    allCovered(): boolean {
      for (let idx = 0; idx < expectedRefsByRow.length; idx += 1) {
        for (const ref of expectedRefsByRow[idx]) {
          if (!ref.table || !ref.id || !CANONICAL_REF_VERSION_RE.test(ref.version)) return false;
          const key = refKey(ref.table, ref.id, ref.version);
          if (options.expectAbsent && options.batchRootKeys?.has(key)) continue;
          const fresh = freshByRow.get(idx)?.has(key) ?? false;
          const preceding =
            ref.isPrecedingVersion &&
            (precedingByRow.get(idx)?.has(`${key}\u0000${ref.path}`) ?? false);
          if (!fresh && !preceding) return false;
        }
      }
      return true;
    },
  };
}

const TYPED_DRY_RUN_TABLE_BY_TYPE: Record<string, string> = {
  contact: "contacts",
  source: "sources",
  unitgroup: "unitgroups",
  flowproperty: "flowproperties",
  flow: "flows",
  process: "processes",
  lifecyclemodel: "lifecyclemodels",
  model: "lifecyclemodels",
  lciamethod: "lciamethods",
};

const TYPED_SHA256_RE = /^[a-f0-9]{64}$/u;

export function strictNonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

type NormalizedRefFact = { path: string; bytes: number; sha256: string };

function normalizeReferenceRoster(repoRoot: string, value: unknown): NormalizedRefFact[] | null {
  if (!Array.isArray(value)) return null;
  const byPath = new Map<string, NormalizedRefFact>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const rec = entry as JsonRecord;
    const rawPath = asText(rec.path);
    const bytes = strictNonNegativeInt(rec.bytes);
    const sha256 = asText(rec.sha256);
    if (!rawPath || bytes === null || !TYPED_SHA256_RE.test(sha256)) return null;
    const resolved = resolveRepoPath(repoRoot, rawPath);
    if (!resolved) return null;
    const abs = path.resolve(resolved);
    const existing = byPath.get(abs);
    if (existing && (existing.bytes !== bytes || existing.sha256 !== sha256)) return null;
    byPath.set(abs, { path: abs, bytes, sha256 });
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function rostersEqual(
  left: readonly NormalizedRefFact[],
  right: readonly NormalizedRefFact[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (item, index) =>
        item.path === right[index].path &&
        item.bytes === right[index].bytes &&
        item.sha256 === right[index].sha256,
    )
  );
}

export function reconcileProcessDryRunReferenceFiles(input: {
  repoRoot: string;
  datasetType?: string | null;
  dryRunReport: JsonRecord | null | undefined;
  cleanupReport?: JsonRecord | null;
  qaReport?: JsonRecord | null;
  selectedReferenceFile?: string | null;
}): { ok: true } | { ok: false; message: string } {
  const dryRefValue = input.dryRunReport?.reference_files;
  const cleanupProcessRefs = asPrimitiveRecord(input.cleanupReport?.process_validation_references);
  const cleanupFilesRaw = cleanupProcessRefs.files;
  const qaFilesRaw = input.qaReport?.reference_evidence;
  const hasCleanupRefs = cleanupFilesRaw !== undefined;
  const hasQaRefs = qaFilesRaw !== undefined;
  const hasDryRefs = dryRefValue !== undefined;

  const cleanupRoster = hasCleanupRefs
    ? normalizeReferenceRoster(input.repoRoot, cleanupFilesRaw)
    : null;
  if (hasCleanupRefs && !cleanupRoster) {
    return {
      ok: false,
      message: "Cleanup process_validation_references.files metadata is malformed.",
    };
  }
  const qaRoster = hasQaRefs ? normalizeReferenceRoster(input.repoRoot, qaFilesRaw) : null;
  if (hasQaRefs && !qaRoster) {
    return { ok: false, message: "QA reference_evidence metadata is malformed." };
  }
  const dryRoster = hasDryRefs ? normalizeReferenceRoster(input.repoRoot, dryRefValue) : null;
  if (hasDryRefs && !dryRoster) {
    return { ok: false, message: "Dry-run reference_files digest roster is malformed." };
  }

  const requiresDryRoster =
    Boolean(cleanupRoster && cleanupRoster.length > 0) ||
    Boolean(qaRoster && qaRoster.length > 0) ||
    Boolean(input.datasetType === "process" && input.selectedReferenceFile);
  if (requiresDryRoster && !dryRoster) {
    return {
      ok: false,
      message:
        "Typed dry-run report must persist reference_files matching cleanup and QA evidence.",
    };
  }
  const hasNonEmptyDryRefs = Boolean(dryRoster && dryRoster.length > 0);
  if (hasNonEmptyDryRefs && input.cleanupReport && !cleanupRoster) {
    return {
      ok: false,
      message:
        "Cleanup report omitted process_validation_references.files required for Process dry-run.",
    };
  }
  if (
    hasNonEmptyDryRefs &&
    input.qaReport &&
    (input.datasetType === "process" ||
      input.qaReport.schema === "tiangong-foundry.process-qa.v1") &&
    !qaRoster
  ) {
    return {
      ok: false,
      message: "Process QA report omitted reference_evidence required for Process dry-run.",
    };
  }
  if (cleanupRoster && qaRoster && !rostersEqual(cleanupRoster, qaRoster)) {
    return {
      ok: false,
      message: "Cleanup process_validation_references and QA reference_evidence rosters disagree.",
    };
  }
  if (dryRoster) {
    if (cleanupRoster && !rostersEqual(dryRoster, cleanupRoster)) {
      return {
        ok: false,
        message: "Dry-run reference_files digest roster disagrees with cleanup reference evidence.",
      };
    }
    if (qaRoster && !rostersEqual(dryRoster, qaRoster)) {
      return {
        ok: false,
        message: "Dry-run reference_files digest roster disagrees with QA reference evidence.",
      };
    }
    for (const fact of dryRoster) {
      if (!fileExists(fact.path)) {
        return { ok: false, message: `Dry-run reference file is missing on disk: ${fact.path}` };
      }
      const bytes = fs.readFileSync(fact.path);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (bytes.byteLength !== fact.bytes || sha256 !== fact.sha256) {
        return {
          ok: false,
          message: `Dry-run reference file bytes drifted since validation: ${fact.path}`,
        };
      }
    }
    if (input.selectedReferenceFile && input.datasetType === "process") {
      if (!fileExists(input.selectedReferenceFile)) {
        return { ok: false, message: "Selected reference rows file is missing on disk." };
      }
      const absSelected = path.resolve(input.selectedReferenceFile);
      const match = dryRoster.find((f) => f.path === absSelected);
      if (!match) {
        return {
          ok: false,
          message: "Selected reference rows file is absent from dry-run reference_files roster.",
        };
      }
      const bytes = fs.readFileSync(absSelected);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (bytes.byteLength !== match.bytes || sha256 !== match.sha256) {
        return {
          ok: false,
          message: "Selected reference rows file disagrees with dry-run reference digest.",
        };
      }
    }
  }
  return { ok: true };
}

export function validateTypedDryRunProgressRows({
  progressRows,
  rows,
  datasetType,
  isFlowLayout = false,
}: {
  progressRows: readonly JsonRecord[];
  rows?: readonly unknown[] | null;
  datasetType?: string | null;
  isFlowLayout?: boolean;
}): boolean {
  const expectedOperation = isFlowLayout ? "validation_prepared" : "save_draft_prepared";
  const seenIndices = new Set<number>();
  const seenKeys = new Set<string>();
  for (const entry of progressRows) {
    const rawIdx = entry.row_index;
    const idx = typeof rawIdx === "number" && Number.isInteger(rawIdx) ? rawIdx : -1;
    const type = asText(entry.type);
    const id = asText(entry.id);
    const version = asText(entry.version);
    const table = asText(entry.table);
    const payloadSha = asText(entry.payload_sha256);
    const operation = asText(entry.operation);
    const expectedTable = TYPED_DRY_RUN_TABLE_BY_TYPE[type] ?? "";
    const operationOk = operation === expectedOperation;
    const key = `${type}:${id}@${version}`;
    if (
      entry.status !== "prepared" ||
      idx < 0 ||
      seenIndices.has(idx) ||
      !type ||
      !expectedTable ||
      table !== expectedTable ||
      !id ||
      !version ||
      !TYPED_SHA256_RE.test(payloadSha) ||
      !operationOk ||
      seenKeys.has(key)
    ) {
      return false;
    }
    if (rows) {
      if (idx >= rows.length) return false;
      const row = rows[idx];
      const detected =
        datasetType && datasetType !== "support" && datasetType !== "auto"
          ? datasetType
          : (detectDatasetType(row) ?? "");
      const identity = datasetIdentity(row, idx, detected);
      const expectedRowTable = TYPED_DRY_RUN_TABLE_BY_TYPE[detected] ?? "";
      const expectedSha = canonicalPayloadSha256(
        detected ? unwrapDatasetPayload(row, detected) : row,
      );
      if (
        !detected ||
        type !== detected ||
        table !== expectedRowTable ||
        id !== identity.id ||
        version !== identity.version ||
        payloadSha !== expectedSha
      ) {
        return false;
      }
    }
    seenIndices.add(idx);
    seenKeys.add(key);
  }
  return rows ? seenIndices.size === rows.length && progressRows.length === rows.length : true;
}

function asPrimitiveRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

export function readRemoteVerifyCheckRows(
  repoRoot: string,
  value: JsonRecord | null | undefined,
): { readable: boolean; conflict: boolean; rows: JsonRecord[] } {
  if (!value) return { readable: true, conflict: false, rows: [] };
  const hasInline = Array.isArray(value.checks);
  const inlineRows = hasInline ? (value.checks as unknown[]).map(asPrimitiveRecord) : [];
  const checksFile = asText(asPrimitiveRecord(value.files).checks);
  if (!checksFile) return { readable: true, conflict: false, rows: inlineRows };
  const resolved = resolveRepoPath(repoRoot, checksFile);
  if (!resolved || !fileExists(resolved)) return { readable: false, conflict: false, rows: [] };
  let diskRows: JsonRecord[];
  try {
    const parsed = readJsonOrJsonl(resolved);
    if (!Array.isArray(parsed)) return { readable: false, conflict: false, rows: [] };
    diskRows = parsed.map(asPrimitiveRecord);
  } catch {
    return { readable: false, conflict: false, rows: [] };
  }
  if (hasInline && JSON.stringify(inlineRows) !== JSON.stringify(diskRows)) {
    return { readable: true, conflict: true, rows: [] };
  }
  return { readable: true, conflict: false, rows: diskRows };
}

export function isEmptyDeclaredBlockersFile(repoRoot: string, blockersFile: string): boolean {
  const resolved = resolveRepoPath(repoRoot, blockersFile);
  if (!resolved || !fileExists(resolved)) return false;
  try {
    const parsed = readJsonOrJsonl(resolved);
    return Array.isArray(parsed) && parsed.length === 0;
  } catch {
    return false;
  }
}

export function compareCanonicalDatasetVersions(left: string, right: string): number | null {
  const a = /^(\d{2})\.(\d{2})\.(\d{3})$/u.exec(left);
  const b = /^(\d{2})\.(\d{2})\.(\d{3})$/u.exec(right);
  if (!a || !b) return null;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(a[i]) - Number(b[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function parseHttpOrigin(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function validateTypedDryRunEvidence(input: {
  repoRoot: string;
  finalRowsFile: string;
  expectedInputSha256?: string | null;
  rows: readonly unknown[] | null;
  datasetType: string | null;
  dryRunReport: JsonRecord | null | undefined;
  cleanupReport?: JsonRecord | null;
  qaReport?: JsonRecord | null;
  selectedReferenceFile?: string | null;
}): { ok: true } | { ok: false; message: string } {
  const { repoRoot, finalRowsFile, rows, datasetType, dryRunReport } = input;
  const rawCounts = dryRunReport?.counts;
  const counts =
    rawCounts && typeof rawCounts === "object" && !Array.isArray(rawCounts)
      ? (rawCounts as JsonRecord)
      : null;
  const selected = counts ? strictNonNegativeInt(counts.selected) : null;
  const preparedCount = counts ? strictNonNegativeInt(counts.prepared) : null;
  const failedCount = counts ? strictNonNegativeInt(counts.failed) : null;
  const executedCount = counts ? strictNonNegativeInt(counts.executed) : null;
  const filesObj = asPrimitiveRecord(dryRunReport?.files);
  const requestedType = asText(dryRunReport?.requested_type);
  const isFlowLayout = datasetType === "flow" || (!datasetType && requestedType === "flow");
  const hasFlowFiles = filesObj.success_list !== undefined || filesObj.remote_failed !== undefined;
  const hasProgressFiles =
    filesObj.progress_jsonl !== undefined || filesObj.failures_jsonl !== undefined;
  const supportTypes = new Set(["contact", "source", "unitgroup", "flowproperty"]);
  const requestedTypeAllowed =
    !requestedType ||
    requestedType === "auto" ||
    !datasetType ||
    datasetType === "auto" ||
    (datasetType === "support"
      ? requestedType === "support" || supportTypes.has(requestedType)
      : requestedType === datasetType ||
        (requestedType === "support" && supportTypes.has(datasetType)));
  const layoutConsistent =
    requestedTypeAllowed &&
    (isFlowLayout
      ? hasFlowFiles && !hasProgressFiles && (!requestedType || requestedType === "flow")
      : hasProgressFiles && !hasFlowFiles && requestedType !== "flow");
  const progressFile = layoutConsistent
    ? resolveRepoPath(
        repoRoot,
        String(isFlowLayout ? (filesObj.success_list ?? "") : (filesObj.progress_jsonl ?? "")),
      )
    : null;
  const failureFile = layoutConsistent
    ? resolveRepoPath(
        repoRoot,
        String(isFlowLayout ? (filesObj.remote_failed ?? "") : (filesObj.failures_jsonl ?? "")),
      )
    : null;
  const readList = (filePath: string | null): JsonRecord[] | null => {
    if (!filePath || !fileExists(filePath)) return null;
    try {
      const parsed = readJsonOrJsonl(filePath);
      return Array.isArray(parsed) ? (parsed as JsonRecord[]) : null;
    } catch {
      return null;
    }
  };
  const progressRows = readList(progressFile);
  const failureRows = readList(failureFile);
  const expectedSha =
    input.expectedInputSha256 ??
    (fileExists(finalRowsFile)
      ? createHash("sha256").update(fs.readFileSync(finalRowsFile)).digest("hex")
      : null);
  const inputShaOk =
    typeof dryRunReport?.input_sha256 === "string" &&
    (expectedSha === null || dryRunReport.input_sha256 === expectedSha);
  const countsMatchRows =
    selected !== null &&
    preparedCount !== null &&
    (!rows || (selected === rows.length && preparedCount === rows.length));
  const progressRowsValid = Boolean(
    progressRows &&
    validateTypedDryRunProgressRows({ progressRows, rows, datasetType, isFlowLayout }),
  );
  const refRosterCheck = reconcileProcessDryRunReferenceFiles({
    repoRoot,
    datasetType,
    dryRunReport,
    cleanupReport: input.cleanupReport,
    qaReport: input.qaReport,
    selectedReferenceFile: input.selectedReferenceFile,
  });
  if (
    dryRunReport?.schema !== "tiangong-foundry.typed-cli-v4-dry-run.v1" ||
    dryRunReport?.status !== "completed" ||
    dryRunReport?.mode !== "dry_run" ||
    dryRunReport?.dry_run !== true ||
    dryRunReport?.commit !== false ||
    !inputShaOk ||
    executedCount !== 0 ||
    failedCount !== 0 ||
    selected === null ||
    preparedCount !== selected ||
    !countsMatchRows ||
    !progressRows ||
    !failureRows ||
    failureRows.length !== 0 ||
    progressRows.length !== preparedCount ||
    !progressRowsValid ||
    !refRosterCheck.ok
  ) {
    return {
      ok: false,
      message: !refRosterCheck.ok
        ? refRosterCheck.message
        : "Typed CLI 0.4.6 dry-run report is stale, incomplete, duplicated, or failed.",
    };
  }
  return { ok: true };
}

export function isAllowedRemoteReferenceCheck(
  check: JsonRecord,
  options: {
    targetUserId?: string | null;
    requireTypedState?: boolean;
    status?: string;
    allowPrecedingOutdated?: boolean;
    precedingAllowedPaths?: ReadonlySet<string> | null;
  } = {},
): boolean {
  const version = asText(check.version) || "00.00.001";
  const requireTyped = Boolean(options.requireTypedState);
  const checkStatus = options.status ?? asText(check.status);
  if (requireTyped || check.exact_version !== undefined) {
    if (typeof check.exact_version !== "string" || check.exact_version.trim() !== version) {
      return false;
    }
  }
  if (requireTyped || check.latest_version !== undefined) {
    if (
      typeof check.latest_version !== "string" ||
      !CANONICAL_REF_VERSION_RE.test(check.latest_version.trim())
    ) {
      return false;
    }
    const order = compareCanonicalDatasetVersions(check.latest_version.trim(), version);
    if (order === null || order < 0) return false;
    if (requireTyped && checkStatus === "ok" && order > 0) {
      if (options.allowPrecedingOutdated === false) return false;
      const checkPath = asText(check.path);
      if (!PRECEDING_VERSION_REF_RE.test(checkPath)) return false;
      if (options.precedingAllowedPaths && !options.precedingAllowedPaths.has(checkPath)) {
        return false;
      }
    }
    if (checkStatus === "version_outdated" && order <= 0) return false;
  }
  const hasState = check.remote_state_code !== undefined && check.remote_state_code !== null;
  const targetUser = asText(options.targetUserId);
  const remoteUser = asText(check.remote_user_id);
  if (requireTyped || hasState) {
    if (typeof check.remote_state_code !== "number" || !Number.isInteger(check.remote_state_code)) {
      return false;
    }
    if (check.remote_state_code === 100 || check.remote_state_code === 200) return true;
    if (check.remote_state_code === 0) {
      return Boolean(targetUser && remoteUser && remoteUser === targetUser);
    }
    return false;
  }
  if (remoteUser && targetUser && remoteUser !== targetUser) return false;
  return true;
}
