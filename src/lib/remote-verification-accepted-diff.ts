import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  isRetainedLegacyCliRuntime,
  isTypedV4CliRuntime,
} from "./cli-compatibility-capabilities.ts";
import { validateTypedV4GetEnvelope } from "./finalize-owners/typed-cli-v4-stage.ts";
import { resolveTiangongLcaCliRuntimeCommand } from "./foundry-runtime-utils.ts";
import { canonicalJsonString, canonicalPayloadSha256 } from "./post-write-root-proof.ts";
import {
  ACCEPTED_VERIFY_CHECK_KEYS,
  ACCEPTED_VERIFY_FILE_KEYS,
  ACCEPTED_VERIFY_REPORT_KEYS,
  containsSecretMaterial,
  pickAllowlistedRecord,
  writePrivateRedactedLog,
} from "./finalize-owners/secret-redaction.ts";
import {
  asText,
  fileExists,
  readJson,
  readRows,
  repoRelativePath,
  resolveRepoPath,
  writeJson,
} from "./import-curation/internal/runtime-io.ts";
import { unwrapStrictDatasetRow } from "./import-curation/internal/workflow-evidence-primitives.ts";
import { readJsonLines } from "./import-curation/internal/workflow-patch-collect.ts";
import {
  TYPED_V4_REMOTE_VERIFY_SCHEMA,
  parseHttpOrigin,
  readRemoteVerifyCheckRows,
  strictNonNegativeInt,
  validateAcceptedVerifyChecks,
} from "./import-curation/internal/workflow-remote-verify-contract.ts";

type JsonRecord = Record<string, unknown>;

interface RootPayloadMismatch extends JsonRecord {
  code: "payload_mismatch";
  role: "root";
  table: string;
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
const asJsonRecord = (value: unknown): JsonRecord => (isJsonRecord(value) ? value : {});
const isSupportedRootPayloadMismatch = (v: JsonRecord): v is RootPayloadMismatch =>
  v.code === "payload_mismatch" &&
  v.role === "root" &&
  typeof v.table === "string" &&
  supportedRootTables.has(v.table);

type CliGetSubject = {
  type: string;
  id: string;
  version: string;
  owner: string | null;
  stateCode: number;
};

type CliGetResult = {
  ok: boolean;
  payload?: JsonRecord | null;
  command?: string | null;
  executable?: string;
  cli_package?: string | null;
  exit_code?: number;
  stdout_log?: string | null;
  stderr_log?: string | null;
  parsed?: JsonRecord | null;
  environment?: string | null;
  subject?: CliGetSubject | null;
  typed_v4?: boolean;
  error?: string | null;
};

type CliGet = (options: {
  table: string;
  id: string;
  version: string;
  outDir: string;
  repoRoot: string;
  expectedEnvironment?: string | null;
}) => CliGetResult;

type AcceptedDiffResult =
  | { accepted: false; reason: string; [key: string]: unknown }
  | {
      accepted: true;
      verifyReportPath: string;
      acceptanceReportPath: string;
      evidence: JsonRecord[];
    };

const supportedRootTables = new Map<string, { command: string; payloadKeys: string[] }>([
  ["flows", { command: "flow", payloadKeys: ["flow", "payload"] }],
  ["processes", { command: "process", payloadKeys: ["process", "payload"] }],
]);
const nowIso = () => new Date().toISOString();
const repoRelative = (repoRoot: string, filePath: string | null | undefined) =>
  filePath ? repoRelativePath(repoRoot, filePath) : null;
const fail = (reason: string, extra?: JsonRecord): AcceptedDiffResult => ({
  accepted: false,
  reason,
  ...extra,
});
function writeJsonLines(filePath: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""),
  );
}

function datasetIdentity(rowValue: unknown, table: string): { id: string; version: string } {
  const row = asJsonRecord(rowValue);
  const type = table === "processes" ? "process" : table === "flows" ? "flow" : null;
  const root = asJsonRecord(type ? (row[`${type}DataSet`] ?? row) : row);
  const infoContainer = asJsonRecord(root[`${type}Information`]);
  const info = asJsonRecord(
    infoContainer.dataSetInformation ?? infoContainer["common:dataSetInformation"],
  );
  const admin = asJsonRecord(root.administrativeInformation);
  const pub = asJsonRecord(
    admin.publicationAndOwnership ?? admin["common:publicationAndOwnership"],
  );
  return {
    id:
      asText(info["common:UUID"]) || asText(info.UUID) || asText(row.dataset_id) || asText(row.id),
    version:
      asText(pub["common:dataSetVersion"]) ||
      asText(pub.dataSetVersion) ||
      asText(row.dataset_version) ||
      asText(row.version) ||
      "00.00.001",
  };
}

function parseJsonStdout(stdout: unknown): JsonRecord | null {
  const text = String(stdout || "").trim();
  if (!text) return null;
  const candidates = [text];
  const [start, end] = [text.indexOf("{"), text.lastIndexOf("}")];
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1));
  for (const s of candidates) {
    try {
      return JSON.parse(s);
    } catch {}
  }
  return null;
}

const TRACE_HASH_HEX_RE = /^[a-f0-9]{64}$/iu;
const TRACE_SUMMARY_ALLOWED_KEYS = new Set([
  "@sourceExtension",
  "@status",
  "traceHash",
  "note",
  "@xmlns:tiangongfoundry",
]);
const TRACE_DATASET_ROOT_KEYS = new Set([
  "flowDataSet",
  "processDataSet",
  "contactDataSet",
  "sourceDataSet",
  "unitGroupDataSet",
  "flowPropertyDataSet",
  "lifeCycleModelDataSet",
]);

function stripTraceHashFromImportTraceSummary(
  value: unknown,
  pathParts: string[] = [],
  removed: string[] = [],
  insideDatasetRoot = false,
): unknown {
  if (Array.isArray(value)) {
    return value.map((entry, index) =>
      stripTraceHashFromImportTraceSummary(
        entry,
        [...pathParts, String(index)],
        removed,
        insideDatasetRoot,
      ),
    );
  }
  if (!isJsonRecord(value)) return value;
  const output: JsonRecord = Object.create(null);
  const parentIsCommonOther = pathParts.at(-1) === "common:other";
  for (const [key, child] of Object.entries(value)) {
    if (insideDatasetRoot && parentIsCommonOther && key === "tiangongfoundry:importTraceSummary") {
      output[key] = stripTraceHashValue(child, [...pathParts, key], removed);
    } else {
      const nextInsideRoot =
        insideDatasetRoot || (pathParts.length === 0 && TRACE_DATASET_ROOT_KEYS.has(key));
      output[key] = stripTraceHashFromImportTraceSummary(
        child,
        [...pathParts, key],
        removed,
        nextInsideRoot,
      );
    }
  }
  return output;
}

function stripTraceHashValue(value: unknown, pathParts: string[], removed: string[]): unknown {
  if (Array.isArray(value)) {
    return value.map((entry, index) =>
      stripTraceHashValue(entry, [...pathParts, String(index)], removed),
    );
  }
  if (!isJsonRecord(value)) return value;
  const keys = Object.keys(value);
  const validShape =
    value["@status"] === "externalized_before_remote_write" &&
    typeof value.traceHash === "string" &&
    TRACE_HASH_HEX_RE.test(value.traceHash) &&
    keys.every((k) => TRACE_SUMMARY_ALLOWED_KEYS.has(k));
  if (!validShape) return value;
  const output: JsonRecord = Object.create(null);
  for (const [key, child] of Object.entries(value)) {
    if (key === "traceHash") {
      removed.push(`/${[...pathParts, key].join("/")}`);
      continue;
    }
    output[key] = child;
  }
  return output;
}

export function normalizeAllowedTraceHashDifference(payload: unknown): {
  normalized: unknown;
  removed_paths: string[];
  normalized_sha256: string;
} {
  const removed_paths: string[] = [];
  const normalized = stripTraceHashFromImportTraceSummary(payload, [], removed_paths);
  return {
    normalized,
    removed_paths,
    normalized_sha256: canonicalPayloadSha256(normalized),
  };
}

function extractPayloadFromGet(table: string, json: JsonRecord | null): JsonRecord | null {
  const config = supportedRootTables.get(table);
  if (!config || !isJsonRecord(json)) return null;
  const keyed = config.payloadKeys.find((k) => isJsonRecord(json[k]));
  if (keyed) return json[keyed] as JsonRecord;
  return (table === "flows" && json.flowDataSet) || (table === "processes" && json.processDataSet)
    ? json
    : null;
}

function defaultCliGet({
  table,
  id,
  version,
  outDir,
  repoRoot,
  expectedEnvironment = null,
}: {
  table: string;
  id: string;
  version: string;
  outDir: string;
  repoRoot: string;
  expectedEnvironment?: string | null;
}): CliGetResult {
  const config = supportedRootTables.get(table);
  if (!config) {
    return {
      ok: false,
      error: `Unsupported root payload table for accepted remote verification diff: ${table}.`,
    };
  }
  fs.mkdirSync(outDir, { recursive: true });
  const stdoutLog = path.join(outDir, `${table}-${id}-${version}.stdout.log`);
  const stderrLog = path.join(outDir, `${table}-${id}-${version}.stderr.log`);
  const cli = resolveTiangongLcaCliRuntimeCommand(process.env, repoRoot);
  const isV4 = isTypedV4CliRuntime(cli.package_version);
  const isLegacy = isRetainedLegacyCliRuntime(cli.package_version);
  if (!isV4 && !isLegacy) {
    return {
      ok: false,
      error: "Unqualified TIANGONG_LCA_CLI_BIN cannot perform accepted-diff remote readback.",
    };
  }
  const cliArgs = isV4
    ? ["dataset", config.command, "get", "--id", id, "--version", version, "--json"]
    : [config.command, "get", "--id", id, "--version", version, "--json"];
  const spawnArgs = [...cli.args, ...cliArgs];
  const result = spawnSync(cli.command, spawnArgs, {
    cwd: repoRoot,
    env: process.env,
    encoding: "utf8",
  });
  const outLog = writePrivateRedactedLog(stdoutLog, result.stdout || "");
  writePrivateRedactedLog(stderrLog, result.stderr || "");
  const parsed = outLog.detected ? null : parseJsonStdout(result.stdout);
  const base = {
    command: [cli.display, ...cliArgs].join(" "),
    executable: cli.command,
    cli_package: cli.package,
    exit_code: result.status ?? 1,
    stdout_log: repoRelative(repoRoot, stdoutLog),
    stderr_log: repoRelative(repoRoot, stderrLog),
    parsed,
  };
  if (isV4) {
    const validated = parsed
      ? validateTypedV4GetEnvelope(
          { exitCode: result.status ?? 1, report: parsed },
          {
            cliType: config.command,
            expectedId: id,
            expectedVersion: version,
            allowLatest: false,
            expectedOrigin: expectedEnvironment,
          },
        )
      : { kind: "invalid" as const, code: "remote_lookup_failed" };
    const content =
      validated.kind === "found" &&
      ((table === "flows" && validated.content.flowDataSet) ||
        (table === "processes" && validated.content.processDataSet))
        ? validated.content
        : null;
    return {
      ...base,
      ok: validated.kind === "found" && Boolean(content),
      payload: content,
      environment: validated.kind === "found" ? validated.environment : null,
      subject: validated.kind === "found" ? validated.subject : null,
      typed_v4: true,
      error:
        validated.kind === "found" && content
          ? null
          : "Typed CLI 0.4.6 get did not return a verified root dataset envelope.",
    };
  }
  const payload = extractPayloadFromGet(table, parsed);
  return {
    ...base,
    ok: result.status === 0 && Boolean(payload),
    payload,
    error:
      result.status === 0 && !payload ? "CLI get did not return a supported root payload." : null,
  };
}

function rewriteCounts(
  counts: JsonRecord | undefined,
  acceptedCount: number,
  acceptedChecks: readonly JsonRecord[],
): JsonRecord {
  const byStatus: Record<string, number> = {};
  for (const c of acceptedChecks)
    byStatus[String(c.status ?? "unknown")] = (byStatus[String(c.status ?? "unknown")] ?? 0) + 1;
  const prevBlockers = strictNonNegativeInt(counts?.blockers) ?? acceptedCount;
  const prevMismatches = strictNonNegativeInt(counts?.root_payload_mismatches) ?? acceptedCount;
  return {
    ...(counts ?? {}),
    blockers: Math.max(0, prevBlockers - acceptedCount),
    root_payload_mismatches: Math.max(0, prevMismatches - acceptedCount),
    by_status: byStatus,
  };
}

export function acceptTraceHashOnlyRemoteVerificationMismatch({
  verifyReportPath,
  outDir,
  repoRoot,
  expectedEnvironment = null,
  expectedUserId = null,
  expectedStateCode = null,
  runCliGet = defaultCliGet,
}: {
  verifyReportPath: string;
  outDir: string;
  repoRoot: string;
  expectedEnvironment?: string | null;
  expectedUserId?: string | null;
  expectedStateCode?: number | null;
  runCliGet?: CliGet;
}): AcceptedDiffResult {
  if (!fileExists(verifyReportPath)) {
    return { accepted: false, reason: "verify_report_missing" };
  }
  const verifyReport = asJsonRecord(readJson(verifyReportPath));
  if (containsSecretMaterial(JSON.stringify(verifyReport))) {
    return fail("verify_report_contains_secret_material");
  }
  if (
    verifyReport.status !== "blocked_remote_verification" ||
    !Array.isArray(verifyReport.blockers)
  ) {
    return { accepted: false, reason: "verify_report_has_no_blocked_payload_mismatches" };
  }
  const blockers = verifyReport.blockers.map(asJsonRecord);
  if (blockers.length === 0) return fail("verify_report_has_no_blocked_payload_mismatches");
  const rootPayloadMismatches = blockers.filter(isSupportedRootPayloadMismatch);
  if (rootPayloadMismatches.length !== blockers.length) {
    return fail("verify_report_has_non_accepted_blockers");
  }

  const inputPath = resolveRepoPath(repoRoot, asText(verifyReport.input_path)) ?? "";
  if (!inputPath || !fileExists(inputPath)) return fail("verify_report_input_missing");
  const inputSha256 = crypto.createHash("sha256").update(fs.readFileSync(inputPath)).digest("hex");
  const defaultRuntimeEnforcesTyped =
    runCliGet === defaultCliGet &&
    !isRetainedLegacyCliRuntime(
      resolveTiangongLcaCliRuntimeCommand(process.env, repoRoot).package_version,
    );
  const isTypedVerifyReport =
    verifyReport.schema === TYPED_V4_REMOTE_VERIFY_SCHEMA || defaultRuntimeEnforcesTyped;
  if (
    (verifyReport.input_sha256 !== undefined || isTypedVerifyReport) &&
    verifyReport.input_sha256 !== inputSha256
  ) {
    return { accepted: false, reason: "verify_report_input_sha_mismatch" };
  }
  const verifyFiles = asJsonRecord(verifyReport.files);
  const checksPath = resolveRepoPath(repoRoot, asText(verifyFiles.checks)) ?? "";
  if (!checksPath || !fileExists(checksPath)) return fail("verify_checks_missing");
  const rows = readRows(inputPath);
  const counts = isJsonRecord(verifyReport.counts) ? verifyReport.counts : null;
  if (
    !counts ||
    (isTypedVerifyReport &&
      (strictNonNegativeInt(counts.blockers) !== blockers.length ||
        strictNonNegativeInt(counts.rows) !== rows.length ||
        strictNonNegativeInt(counts.root_readback_checks) !== rows.length ||
        strictNonNegativeInt(counts.root_payload_mismatches) !== rootPayloadMismatches.length)) ||
    (!isTypedVerifyReport &&
      ((counts.blockers !== undefined &&
        strictNonNegativeInt(counts.blockers) !== blockers.length) ||
        (counts.rows !== undefined && strictNonNegativeInt(counts.rows) !== rows.length) ||
        (counts.root_payload_mismatches !== undefined &&
          strictNonNegativeInt(counts.root_payload_mismatches) !== rootPayloadMismatches.length)))
  ) {
    return { accepted: false, reason: "verify_report_counts_mismatch" };
  }
  if (typeof verifyFiles.blockers === "string" && verifyFiles.blockers.trim()) {
    const blockersFilePath = resolveRepoPath(repoRoot, verifyFiles.blockers.trim()) ?? "";
    if (!blockersFilePath || !fileExists(blockersFilePath)) {
      if (isTypedVerifyReport) return { accepted: false, reason: "verify_blockers_missing" };
    } else {
      const diskBlockers = readJsonLines(blockersFilePath).map(asJsonRecord);
      if (diskBlockers.length > 0 && !diskBlockers.every(isSupportedRootPayloadMismatch)) {
        return { accepted: false, reason: "verify_report_has_non_accepted_blockers" };
      }
      if (
        (isTypedVerifyReport || diskBlockers.length > 0) &&
        (diskBlockers.length !== blockers.length ||
          canonicalJsonString(diskBlockers) !== canonicalJsonString(blockers))
      ) {
        return fail("verify_report_counts_mismatch");
      }
    }
  }
  const checksRead = readRemoteVerifyCheckRows(repoRoot, verifyReport);
  if (!checksRead.readable || checksRead.conflict) {
    return {
      accepted: false,
      reason: checksRead.conflict ? "verify_checks_conflict" : "verify_checks_missing",
    };
  }
  const checks = checksRead.rows;
  if (containsSecretMaterial(JSON.stringify(checks))) {
    return fail("verify_report_contains_secret_material");
  }
  const acceptedDir = path.join(outDir, "accepted-post-write-verify");
  const outputsDir = path.join(acceptedDir, "outputs");
  const remoteDir = path.join(acceptedDir, "remote-readback");
  const acceptedByCheckIndex = new Map<number, JsonRecord>();
  const acceptedRowHashes = new Map<number, string>();
  const evidence: JsonRecord[] = [];
  let effectiveRequiredOwner: string | null = null;
  let effectiveRequiredStateCode: number | null = null;
  let anyTypedReadback = false;
  const reportOrigin = parseHttpOrigin(verifyReport.environment);
  const handoffOrigin = parseHttpOrigin(expectedEnvironment);
  if (
    (expectedEnvironment && !handoffOrigin) ||
    (isTypedVerifyReport && !reportOrigin) ||
    (handoffOrigin && reportOrigin && handoffOrigin !== reportOrigin)
  ) {
    return { accepted: false, reason: "remote_readback_environment_mismatch" };
  }
  const expectedOrigin = handoffOrigin ?? reportOrigin;
  if (
    verifyReport.target_user_id !== undefined &&
    verifyReport.target_user_id !== null &&
    (typeof verifyReport.target_user_id !== "string" || !verifyReport.target_user_id.trim())
  ) {
    return { accepted: false, reason: "remote_readback_owner_mismatch" };
  }
  const reportTargetUser =
    typeof verifyReport.target_user_id === "string" && verifyReport.target_user_id.trim()
      ? verifyReport.target_user_id.trim()
      : null;
  const handoffTargetUser =
    typeof expectedUserId === "string" && expectedUserId.trim() ? expectedUserId.trim() : null;
  if (handoffTargetUser && reportTargetUser && handoffTargetUser !== reportTargetUser) {
    return { accepted: false, reason: "remote_readback_owner_mismatch" };
  }
  if (
    verifyReport.state_code !== undefined &&
    verifyReport.state_code !== null &&
    (typeof verifyReport.state_code !== "number" || !Number.isInteger(verifyReport.state_code))
  ) {
    return { accepted: false, reason: "remote_readback_state_code_mismatch" };
  }
  const reportStateCode =
    typeof verifyReport.state_code === "number" && Number.isInteger(verifyReport.state_code)
      ? verifyReport.state_code
      : null;
  if (
    typeof expectedStateCode === "number" &&
    reportStateCode !== null &&
    expectedStateCode !== reportStateCode
  ) {
    return { accepted: false, reason: "remote_readback_state_code_mismatch" };
  }

  for (const blocker of rootPayloadMismatches) {
    const rawRowIndex = blocker.row_index;
    const rowIndex =
      typeof rawRowIndex === "number" && Number.isInteger(rawRowIndex) ? rawRowIndex : -1;
    if (rowIndex < 0 || rowIndex >= rows.length) {
      return { accepted: false, reason: "payload_mismatch_row_index_missing", blocker };
    }
    const strictRow = unwrapStrictDatasetRow(
      rows[rowIndex],
      blocker.table === "flows" ? "flow" : "process",
    );
    if (!strictRow.ok) {
      return { accepted: false, reason: "payload_mismatch_identity_mismatch", blocker };
    }
    const localPayload = strictRow.payload;
    const localIdentity = datasetIdentity(localPayload, blocker.table);
    const blockerVersion = String(blocker.version || "00.00.001");
    if (
      localIdentity.id !== blocker.id ||
      String(localIdentity.version || "00.00.001") !== blockerVersion
    ) {
      return {
        accepted: false,
        reason: "payload_mismatch_identity_mismatch",
        blocker,
        localIdentity,
      };
    }

    const remote = runCliGet({
      table: blocker.table,
      id: localIdentity.id,
      version: blockerVersion,
      outDir: remoteDir,
      repoRoot,
      expectedEnvironment: expectedOrigin,
    });
    if (!remote?.ok || !remote.payload) {
      return { accepted: false, reason: "remote_readback_failed", blocker, remote };
    }
    const isTypedReadback = Boolean(
      isTypedVerifyReport || remote.typed_v4 || remote.parsed?.schemaVersion === 1,
    );
    if (isTypedReadback) anyTypedReadback = true;
    if (isTypedReadback && (!remote.subject || !remote.environment)) {
      return { accepted: false, reason: "typed_readback_envelope_unverified", blocker };
    }
    if (expectedOrigin && remote.environment) {
      const actualOriginNorm = parseHttpOrigin(remote.environment);
      if (!actualOriginNorm || expectedOrigin !== actualOriginNorm) {
        return { accepted: false, reason: "remote_readback_environment_mismatch", blocker };
      }
    }

    const localNormalized = normalizeAllowedTraceHashDifference(localPayload);
    const remoteNormalized = normalizeAllowedTraceHashDifference(remote.payload);
    if (
      localNormalized.removed_paths.length === 0 ||
      remoteNormalized.removed_paths.length === 0 ||
      JSON.stringify([...localNormalized.removed_paths].sort()) !==
        JSON.stringify([...remoteNormalized.removed_paths].sort()) ||
      canonicalPayloadSha256(localPayload) === canonicalPayloadSha256(remote.payload)
    ) {
      return fail("trace_hash_difference_not_present", { blocker });
    }
    if (
      canonicalJsonString(localNormalized.normalized) !==
      canonicalJsonString(remoteNormalized.normalized)
    ) {
      return fail("payloads_still_differ_after_trace_hash_normalization", {
        blocker,
        local_removed_paths: localNormalized.removed_paths,
        remote_removed_paths: remoteNormalized.removed_paths,
      });
    }

    const blockerPath = typeof blocker.path === "string" ? blocker.path : null;
    if (blockerPath !== null && !blockerPath.endsWith("#readback")) {
      return { accepted: false, reason: "payload_mismatch_check_missing", blocker };
    }
    const matchingCheckEntries = checks
      .map((candidate, index) => ({ candidate, index }))
      .filter(
        ({ candidate }) =>
          candidate?.role === "root" &&
          candidate?.table === blocker.table &&
          candidate?.id === blocker.id &&
          String(candidate?.version || "00.00.001") === String(blocker.version || "00.00.001") &&
          typeof candidate?.row_index === "number" &&
          Number.isInteger(candidate.row_index) &&
          candidate.row_index === rowIndex &&
          String(candidate?.path ?? "").endsWith("#readback") &&
          (blockerPath === null || candidate?.path === blockerPath),
      );
    if (matchingCheckEntries.length !== 1) {
      return {
        accepted: false,
        reason:
          matchingCheckEntries.length === 0
            ? "payload_mismatch_check_missing"
            : "duplicate_payload_mismatch_check",
        blocker,
      };
    }
    const { candidate: check, index: checkIndex } = matchingCheckEntries[0];
    if (acceptedByCheckIndex.has(checkIndex)) {
      return { accepted: false, reason: "duplicate_payload_mismatch_blocker", blocker };
    }
    if (check.status !== "payload_mismatch") {
      return { accepted: false, reason: "payload_mismatch_check_missing", blocker };
    }
    if (
      check.local_payload_sha256 !== canonicalPayloadSha256(localPayload) ||
      check.remote_payload_sha256 !== canonicalPayloadSha256(remote.payload)
    )
      return fail("payload_mismatch_readback_hash_drift", { blocker });
    const checkOwner = asText(check.remote_user_id) || null;
    const checkStateCode =
      typeof check.remote_state_code === "number" && Number.isInteger(check.remote_state_code)
        ? check.remote_state_code
        : null;
    const requiredOwner = handoffTargetUser ?? reportTargetUser ?? checkOwner;
    if (requiredOwner) effectiveRequiredOwner = requiredOwner;
    if (requiredOwner && checkOwner && checkOwner !== requiredOwner)
      return fail("remote_readback_owner_mismatch", { blocker });
    const requiredStateCode = expectedStateCode ?? reportStateCode ?? checkStateCode;
    if (requiredStateCode !== null) effectiveRequiredStateCode = requiredStateCode;
    if (
      requiredStateCode !== null &&
      checkStateCode !== null &&
      checkStateCode !== requiredStateCode
    )
      return fail("remote_readback_state_code_mismatch", { blocker });
    if (remote.subject) {
      if (remote.subject.id !== localIdentity.id || remote.subject.version !== blockerVersion)
        return fail("remote_readback_identity_mismatch", { blocker });
      if (requiredOwner && remote.subject.owner !== requiredOwner)
        return fail("remote_readback_owner_mismatch", { blocker });
      if (requiredStateCode !== null && remote.subject.stateCode !== requiredStateCode)
        return fail("remote_readback_state_code_mismatch", { blocker });
    }

    const accepted = {
      table: blocker.table,
      id: blocker.id,
      version: blocker.version || "00.00.001",
      row_index: rowIndex,
      accepted_difference: "tiangongfoundry_import_trace_summary_trace_hash_only",
      local_removed_paths: localNormalized.removed_paths,
      remote_removed_paths: remoteNormalized.removed_paths,
      normalized_payload_sha256: localNormalized.normalized_sha256,
      original_local_payload_sha256: check.local_payload_sha256 ?? null,
      original_remote_payload_sha256: check.remote_payload_sha256 ?? null,
      remote_readback_command: remote.command ?? null,
      remote_readback_stdout_log: remote.stdout_log ?? null,
      remote_readback_stderr_log: remote.stderr_log ?? null,
    };
    acceptedByCheckIndex.set(checkIndex, accepted);
    acceptedRowHashes.set(rowIndex, localNormalized.normalized_sha256);
    evidence.push(accepted);
  }

  const enforceTyped = isTypedVerifyReport || anyTypedReadback;
  if (enforceTyped) {
    if (verifyReport.schema !== TYPED_V4_REMOTE_VERIFY_SCHEMA)
      return fail("typed_verify_schema_required");
    if (!reportOrigin) return fail("remote_readback_environment_mismatch");
    if (verifyReport.input_sha256 !== inputSha256) return fail("verify_report_input_sha_mismatch");
    if (verifyReport.compare_root_payload !== true)
      return fail("verify_report_compare_root_payload_required");
    if (counts.checked !== undefined && strictNonNegativeInt(counts.checked) !== checks.length)
      return fail("verify_report_counts_mismatch");
  }

  const acceptedChecks = checks.map((check, checkIndex) => {
    const baseCheck = pickAllowlistedRecord(check, ACCEPTED_VERIFY_CHECK_KEYS);
    const accepted = acceptedByCheckIndex.get(checkIndex);
    if (
      !accepted ||
      check?.role !== "root" ||
      check.status !== "payload_mismatch" ||
      !String(check.path ?? "").endsWith("#readback")
    ) {
      return baseCheck;
    }
    return {
      ...baseCheck,
      status: "ok",
      local_payload_sha256: accepted.normalized_payload_sha256,
      remote_payload_sha256: accepted.normalized_payload_sha256,
      foundry_verification_mode: "accepted_normalized_payload",
      foundry_original_status: check.status ?? null,
      foundry_original_local_payload_sha256: accepted.original_local_payload_sha256,
      foundry_original_remote_payload_sha256: accepted.original_remote_payload_sha256,
      foundry_accepted_differences: [accepted],
    };
  });
  const remainingBadChecks = acceptedChecks.filter((check) => check?.status !== "ok");
  if (remainingBadChecks.length > 0)
    return fail("non_accepted_checks_remain", { count: remainingBadChecks.length });
  const checkValidation = validateAcceptedVerifyChecks({
    acceptedChecks,
    acceptedRowHashes,
    rows,
    counts,
    isTypedVerifyReport: enforceTyped,
    effectiveRequiredOwner,
    effectiveRequiredStateCode,
    resolveRowInfo: (row, table) => {
      const strict = unwrapStrictDatasetRow(row, table === "flows" ? "flow" : "process");
      if (!strict.ok) return { id: null, version: null, sha256: "" };
      const id = datasetIdentity(strict.payload, table);
      return { id: id.id, version: id.version, sha256: canonicalPayloadSha256(strict.payload) };
    },
  });
  if (!checkValidation.ok)
    return fail(
      checkValidation.reason,
      checkValidation.check ? { check: checkValidation.check } : {},
    );

  const acceptedChecksPath = path.join(outputsDir, "remote-verification.jsonl");
  const acceptedBlockersPath = path.join(outputsDir, "blockers.jsonl");
  const acceptedReportPath = path.join(outputsDir, "remote-verification-report.json");
  const acceptanceReportPath = path.join(
    acceptedDir,
    "foundry-accepted-remote-verification-diff.json",
  );
  const ts = nowIso();
  const origRel = repoRelative(repoRoot, verifyReportPath);
  const acceptedReport = {
    ...pickAllowlistedRecord(verifyReport, ACCEPTED_VERIFY_REPORT_KEYS),
    generated_at_utc: ts,
    status: "passed_remote_verification",
    counts: rewriteCounts(asJsonRecord(verifyReport.counts), evidence.length, acceptedChecks),
    blockers: [],
    files: {
      ...pickAllowlistedRecord(verifyFiles, ACCEPTED_VERIFY_FILE_KEYS),
      report: acceptedReportPath,
      checks: acceptedChecksPath,
      blockers: acceptedBlockersPath,
      foundry_original_report: verifyReportPath,
      foundry_acceptance_report: acceptanceReportPath,
    },
    foundry_accepted_remote_verification: {
      status: "accepted_normalized_payload",
      policy:
        "tiangongfoundry:importTraceSummary.traceHash may differ after remote persistence canonicalizes import-only trace summaries; all other root payload content must match exactly.",
      original_report: origRel,
      accepted_at_utc: ts,
      accepted_differences: evidence,
    },
  };
  const acceptanceReport = {
    schema_version: 1,
    generated_at_utc: ts,
    status: "accepted",
    original_report: origRel,
    accepted_report: repoRelative(repoRoot, acceptedReportPath),
    accepted_checks: repoRelative(repoRoot, acceptedChecksPath),
    accepted_differences: evidence,
  };
  writeJsonLines(acceptedChecksPath, acceptedChecks);
  writeJsonLines(acceptedBlockersPath, []);
  writeJson(acceptedReportPath, acceptedReport);
  writeJson(acceptanceReportPath, acceptanceReport);
  return { accepted: true, verifyReportPath: acceptedReportPath, acceptanceReportPath, evidence };
}
