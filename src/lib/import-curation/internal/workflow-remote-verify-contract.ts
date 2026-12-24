import { createHash } from "node:crypto";
import fs from "node:fs";
import { canonicalPayloadSha256 } from "../../post-write-root-proof.ts";
import { datasetIdentity, detectDatasetType, unwrapDatasetPayload } from "./dataset-payload.ts";
import { asText, fileExists } from "./runtime-io.ts";
import {
  collectPayloadReferenceOccurrences,
  compareCanonicalDatasetVersions as compareVersions,
  createReferenceCoverageTracker,
  isAllowedRemoteReferenceCheck,
  isEmptyDeclaredBlockersFile,
  parseHttpOrigin,
  readRemoteVerifyCheckRows,
  strictNonNegativeInt,
} from "./workflow-evidence-primitives.ts";
export {
  isAllowedRemoteReferenceCheck,
  parseHttpOrigin,
  readRemoteVerifyCheckRows,
  strictNonNegativeInt,
};

type JsonRecord = Record<string, unknown>;

export const TYPED_V4_REMOTE_VERIFY_SCHEMA =
  "tiangong-foundry.typed-cli-v4-remote-verify.v1" as const;

const CANONICAL_VERSION_RE = /^\d{2}\.\d{2}\.\d{3}$/u;

const TABLE_BY_TYPE: Record<string, string> = {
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

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

const EDGE_SUPPORT_PRECOMMIT_SCHEMA = "tiangong-foundry.edge-support-precommit.v1" as const;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;

function isAllowedRemoteRootCheck(
  check: JsonRecord,
  options: {
    targetUserId: string | null;
    rootPolicy: string | null;
    compareRootPayload: boolean;
    requireTyped: boolean;
    expectedPayloadSha256?: string | null;
  },
): boolean {
  const rawVersion = asText(check.version);
  if (options.requireTyped && !CANONICAL_VERSION_RE.test(rawVersion)) return false;
  const version = rawVersion || "00.00.001";
  const isReadback = asText(check.path).endsWith("#readback");
  const expectAbsent =
    !isReadback && options.rootPolicy === "candidate" && !options.compareRootPayload;
  const hasExact = check.exact_version !== undefined && check.exact_version !== null;
  const hasState = check.remote_state_code !== undefined && check.remote_state_code !== null;
  const hasUser = check.remote_user_id !== undefined && check.remote_user_id !== null;
  if (expectAbsent) {
    if (hasExact || hasState || hasUser) return false;
    const latestValid =
      check.latest_version === null ||
      (typeof check.latest_version === "string" &&
        CANONICAL_VERSION_RE.test(check.latest_version.trim()));
    if (
      options.requireTyped &&
      (!Object.hasOwn(check, "exact_version") ||
        check.exact_version !== null ||
        !Object.hasOwn(check, "latest_version") ||
        !latestValid ||
        !asText(check.path))
    ) {
      return false;
    }
  }
  if (
    hasExact &&
    (typeof check.exact_version !== "string" || check.exact_version.trim() !== version)
  ) {
    return false;
  }
  const hasLatest = check.latest_version !== undefined && check.latest_version !== null;
  if (isReadback && options.requireTyped && hasLatest) {
    if (
      typeof check.latest_version !== "string" ||
      compareVersions(version, check.latest_version.trim()) !== 0
    ) {
      return false;
    }
  }
  if (!isReadback && !expectAbsent && options.requireTyped && !hasLatest) return false;
  if (!isReadback && hasLatest) {
    if (
      typeof check.latest_version !== "string" ||
      !CANONICAL_VERSION_RE.test(check.latest_version.trim())
    ) {
      return false;
    }
    const delta = compareVersions(version, check.latest_version.trim());
    if (delta === null) return false;
    if (expectAbsent && delta <= 0) return false;
    if (!expectAbsent && (options.requireTyped ? delta !== 0 : delta < 0)) return false;
  }
  if (hasState) {
    // Mutable root writes in mutation manifests always target owner drafts (state_code === 0).
    if (check.remote_state_code !== 0) return false;
    if (!options.targetUserId || asText(check.remote_user_id) !== options.targetUserId) {
      return false;
    }
  } else if (
    hasUser &&
    options.targetUserId &&
    asText(check.remote_user_id) !== options.targetUserId
  ) {
    return false;
  }
  if (isReadback) {
    const localSha = asText(check.local_payload_sha256);
    const remoteSha = asText(check.remote_payload_sha256);
    if (!SHA256_HEX_RE.test(localSha) || localSha !== remoteSha) return false;
    if (options.expectedPayloadSha256 && localSha !== options.expectedPayloadSha256) return false;
    if (options.requireTyped && (!hasExact || !hasState)) return false;
  } else if (
    options.requireTyped &&
    (options.rootPolicy === "existing" || options.compareRootPayload)
  ) {
    if (!hasExact || !hasState) return false;
  }
  return true;
}

export function collectRemoteVerifyIntegrityBlockers({
  repoRoot,
  finalRowsFile,
  expectedInputSha256 = null,
  rows,
  datasetType,
  remoteVerifyArtifact,
  expectedTargetUserId,
  expectedEnvironment,
  requireTypedV4Evidence = false,
  evidenceContract,
  expectedRootPolicy = null,
  expectedCompareRootPayload = null,
  validateEdgeSupportPrecommit,
  makeBlocker,
}: {
  repoRoot: string;
  finalRowsFile: string;
  expectedInputSha256?: string | null;
  rows?: unknown[] | null;
  datasetType?: string | null;
  remoteVerifyArtifact: { path?: string; value?: JsonRecord };
  expectedTargetUserId?: string | null;
  expectedEnvironment?: string | null;
  requireTypedV4Evidence?: boolean;
  evidenceContract?: "typed_v4" | "edge_support" | "legacy";
  expectedRootPolicy?: "candidate" | "existing" | null;
  expectedCompareRootPayload?: boolean | null;
  validateEdgeSupportPrecommit?: (input: {
    rowsFile: string;
    rows: readonly unknown[];
    report: JsonRecord;
    reportPath: string;
  }) => void;
  makeBlocker: (input: {
    code: string;
    stage: string;
    message: string;
    expected?: unknown;
    actual?: unknown;
    artifact?: string | null;
  }) => JsonRecord;
}): JsonRecord[] {
  const blockers: JsonRecord[] = [];
  const value = asRecord(remoteVerifyArtifact.value);
  const contract = evidenceContract ?? (requireTypedV4Evidence ? "typed_v4" : "legacy");
  const isEdgeSchema = value.schema === EDGE_SUPPORT_PRECOMMIT_SCHEMA;

  if (contract === "edge_support") {
    const rawBlockers = Array.isArray(value.blockers) ? value.blockers : null;
    const counts =
      value.counts && typeof value.counts === "object" && !Array.isArray(value.counts)
        ? (value.counts as JsonRecord)
        : null;
    const checks = Array.isArray(value.checks) ? value.checks.map(asRecord) : null;
    const planSha = asText(value.edge_plan_sha256);
    const checksValid = Boolean(
      checks?.every(
        (c) =>
          asText(c.status) === "ok" &&
          (asText(c.role) !== "reference" ||
            c.remote_state_code === 100 ||
            c.remote_state_code === 200 ||
            (c.remote_state_code === 0 &&
              Boolean(expectedTargetUserId) &&
              asText(c.remote_user_id) === expectedTargetUserId)),
      ),
    );
    let planError: string | null = null;
    if (validateEdgeSupportPrecommit && rows && remoteVerifyArtifact.path) {
      try {
        validateEdgeSupportPrecommit({
          rowsFile: finalRowsFile,
          rows,
          report: value,
          reportPath: remoteVerifyArtifact.path,
        });
      } catch (error) {
        planError = error instanceof Error ? error.message : String(error);
      }
    }
    if (
      !isEdgeSchema ||
      value.status !== "passed_remote_verification" ||
      !SHA256_HEX_RE.test(planSha) ||
      !rawBlockers ||
      rawBlockers.length > 0 ||
      !counts ||
      strictNonNegativeInt(counts.blockers) !== 0 ||
      (rows && strictNonNegativeInt(counts.rows) !== rows.length) ||
      !checksValid ||
      planError
    ) {
      blockers.push(
        makeBlocker({
          code: "remote_verify_failed",
          stage: "remote_verify",
          message:
            planError ??
            "Edge support precommit verification report failed strict contract verification.",
          expected: EDGE_SUPPORT_PRECOMMIT_SCHEMA,
          actual: value.schema ?? null,
          artifact: remoteVerifyArtifact.path,
        }),
      );
    }
    return blockers;
  }

  if (isEdgeSchema) {
    blockers.push(
      makeBlocker({
        code: "remote_verify_failed",
        stage: "remote_verify",
        message:
          "Edge support precommit schema is not permitted outside trusted public Edge support finalization.",
        expected: TYPED_V4_REMOTE_VERIFY_SCHEMA,
        actual: value.schema ?? null,
        artifact: remoteVerifyArtifact.path,
      }),
    );
    return blockers;
  }

  const isTypedSchema = value.schema === TYPED_V4_REMOTE_VERIFY_SCHEMA;
  const enforceTyped = isTypedSchema || contract === "typed_v4";

  if (contract === "typed_v4" && !isTypedSchema) {
    blockers.push(
      makeBlocker({
        code: "remote_verify_failed",
        stage: "remote_verify",
        message: "Typed CLI 0.4.6 remote verification schema discriminator is required.",
        expected: TYPED_V4_REMOTE_VERIFY_SCHEMA,
        actual: value.schema ?? null,
        artifact: remoteVerifyArtifact.path,
      }),
    );
  }

  const blockersArrayValid = Array.isArray(value.blockers);
  const rawBlockers = blockersArrayValid ? (value.blockers as unknown[]).map(asRecord) : [];
  const hasScopedRowBlocker =
    rawBlockers.length > 0 &&
    rawBlockers.every((entry) => Boolean(asText(entry.root_id) || asText(entry.id)));
  const countsObj =
    value.counts && typeof value.counts === "object" && !Array.isArray(value.counts)
      ? (value.counts as JsonRecord)
      : null;
  const counts = countsObj ?? {};
  const countsBlockers = countsObj ? strictNonNegativeInt(countsObj.blockers) : null;
  const countsRootMismatches = countsObj
    ? strictNonNegativeInt(countsObj.root_payload_mismatches)
    : null;
  const countsDisagree =
    counts.blockers !== undefined &&
    (countsBlockers === null || countsBlockers !== rawBlockers.length);
  const rootMismatchesNonZero =
    counts.root_payload_mismatches !== undefined &&
    (countsRootMismatches === null || countsRootMismatches !== 0);
  const legacyBlockedWithoutRowScope =
    !enforceTyped &&
    ((value.status !== undefined &&
      value.status !== "passed_remote_verification" &&
      !hasScopedRowBlocker) ||
      (value.blockers !== undefined && !blockersArrayValid) ||
      countsDisagree ||
      rootMismatchesNonZero);
  const typedFailed =
    enforceTyped &&
    (value.status !== "passed_remote_verification" ||
      !blockersArrayValid ||
      rawBlockers.length > 0 ||
      !countsObj ||
      countsBlockers !== 0 ||
      (counts.root_payload_mismatches !== undefined && countsRootMismatches !== 0));
  if (typedFailed || legacyBlockedWithoutRowScope) {
    blockers.push(
      makeBlocker({
        code: "remote_verify_failed",
        stage: "remote_verify",
        message: "Remote verification report did not pass cleanly and blocks write readiness.",
        expected: "passed_remote_verification",
        actual: value.status ?? null,
        artifact: remoteVerifyArtifact.path,
      }),
    );
  }

  const shouldCheckEnv = enforceTyped || value.environment !== undefined;
  if (shouldCheckEnv) {
    const expectedOrigin = expectedEnvironment ? parseHttpOrigin(expectedEnvironment) : null;
    const remoteOrigin = parseHttpOrigin(value.environment);
    if (!remoteOrigin) {
      blockers.push(
        makeBlocker({
          code: "remote_verify_environment_missing",
          stage: "remote_verify",
          message: "Remote verification report must bind a valid HTTP(S) environment origin.",
          expected: expectedEnvironment
            ? (expectedOrigin ?? "<invalid-origin>")
            : "https://<project-ref>.supabase.co",
          actual:
            value.environment === undefined || value.environment === null
              ? null
              : "<invalid-origin>",
          artifact: remoteVerifyArtifact.path,
        }),
      );
    } else if (expectedEnvironment) {
      if (!expectedOrigin || remoteOrigin !== expectedOrigin) {
        blockers.push(
          makeBlocker({
            code: "remote_verify_environment_mismatch",
            stage: "remote_verify",
            message: "Remote verification environment does not match the target project.",
            expected: expectedOrigin ?? "<invalid-origin>",
            actual: remoteOrigin,
            artifact: remoteVerifyArtifact.path,
          }),
        );
      }
    }
  }

  const remoteTarget = asText(value.target_user_id) || null;
  const manifestTarget = asText(expectedTargetUserId) || null;
  if (
    (enforceTyped || value.target_user_id !== undefined) &&
    (remoteTarget || manifestTarget) &&
    remoteTarget !== manifestTarget
  ) {
    blockers.push(
      makeBlocker({
        code: "remote_verify_target_user_mismatch",
        stage: "remote_verify",
        message:
          "Remote verification target_user_id does not match the mutation manifest target account.",
        expected: manifestTarget,
        actual: remoteTarget,
        artifact: remoteVerifyArtifact.path,
      }),
    );
  }

  const expectedInputSha =
    expectedInputSha256 ??
    (fileExists(finalRowsFile)
      ? createHash("sha256").update(fs.readFileSync(finalRowsFile)).digest("hex")
      : null);
  if ((enforceTyped || value.input_sha256 !== undefined) && expectedInputSha !== null) {
    if (value.input_sha256 !== expectedInputSha) {
      blockers.push(
        makeBlocker({
          code: "remote_verify_input_sha_mismatch",
          stage: "remote_verify",
          message: "Remote verification input_sha256 does not match the current rows file.",
          expected: expectedInputSha,
          actual: value.input_sha256 ?? null,
          artifact: remoteVerifyArtifact.path,
        }),
      );
    }
  }

  const blockersFile = asText(asRecord(value.files).blockers);
  if (enforceTyped && blockersFile && !isEmptyDeclaredBlockersFile(repoRoot, blockersFile)) {
    blockers.push(
      makeBlocker({
        code: "remote_verify_failed",
        stage: "remote_verify",
        message: "Declared remote verification blockers file is missing, unreadable, or non-empty.",
        expected: "empty blockers file",
        actual: blockersFile,
        artifact: remoteVerifyArtifact.path,
      }),
    );
    return blockers;
  }
  const checksRead = readRemoteVerifyCheckRows(repoRoot, value);
  const hasChecksFile = Boolean(asText(asRecord(value.files).checks));
  if (
    !checksRead.readable ||
    checksRead.conflict ||
    (enforceTyped && !hasChecksFile && !Array.isArray(value.checks))
  ) {
    blockers.push(
      makeBlocker({
        code: "remote_verify_failed",
        stage: "remote_verify",
        message: checksRead.conflict
          ? "Inline remote verification checks conflict with the persisted checks file."
          : "Remote verification checks artifact is missing or unreadable.",
        expected: "consistent readable checks",
        actual: asRecord(value.files).checks ?? null,
        artifact: remoteVerifyArtifact.path,
      }),
    );
    return blockers;
  }

  const rootPolicy = asText(value.root_policy) || null;
  const compareRootPayload = Boolean(value.compare_root_payload);
  const compareModeInvalid =
    (enforceTyped && typeof value.compare_root_payload !== "boolean") ||
    (expectedCompareRootPayload !== null && compareRootPayload !== expectedCompareRootPayload);
  const reportStateInvalid =
    value.state_code !== undefined && value.state_code !== null && value.state_code !== 0;
  const rootPolicyInvalid =
    (enforceTyped && rootPolicy !== "candidate" && rootPolicy !== "existing") ||
    (expectedRootPolicy !== null && rootPolicy !== null && rootPolicy !== expectedRootPolicy) ||
    (enforceTyped && expectedRootPolicy !== null && rootPolicy !== expectedRootPolicy);
  const expectedRowFacts =
    rows?.map((row, index) => {
      const detected =
        datasetType && datasetType !== "support" && datasetType !== "auto"
          ? datasetType
          : (detectDatasetType(row) ?? "");
      const id = datasetIdentity(row, index, detected);
      const table = TABLE_BY_TYPE[detected] ?? "";
      const payload = detected ? unwrapDatasetPayload(row, detected) : row;
      const references = enforceTyped
        ? collectPayloadReferenceOccurrences(payload, table || null)
        : [];
      return {
        detected,
        table,
        id: id.id,
        version: id.version || "00.00.001",
        payloadSha256: canonicalPayloadSha256(payload),
        references,
      };
    }) ?? null;
  const batchRootKeys = new Set(
    (expectedRowFacts ?? []).map((f) => `${f.table}\u0000${f.id}\u0000${f.version}`),
  );
  const refTracker =
    enforceTyped && expectedRowFacts
      ? createReferenceCoverageTracker(
          expectedRowFacts.map((f) => f.references),
          { batchRootKeys, expectAbsent: rootPolicy === "candidate" && !compareRootPayload },
        )
      : null;
  const rootLookupByIndex = new Set<number>();
  const rootReadbackByIndex = new Set<number>();
  let badCheckFound = reportStateInvalid || rootPolicyInvalid || compareModeInvalid;
  for (const check of checksRead.rows) {
    if (badCheckFound) break;
    const role = asText(check.role);
    const status = asText(check.status);
    if (role === "root") {
      const isReadback = asText(check.path).endsWith("#readback");
      const rawIdx = check.row_index;
      const idx = typeof rawIdx === "number" && Number.isInteger(rawIdx) ? rawIdx : -1;
      let expectedPayloadSha256: string | null = null;
      if (enforceTyped && expectedRowFacts) {
        if (idx < 0 || idx >= expectedRowFacts.length) {
          badCheckFound = true;
          break;
        }
        const fact = expectedRowFacts[idx];
        if (
          !fact.table ||
          !fact.id ||
          asText(check.table) !== fact.table ||
          asText(check.id) !== fact.id ||
          asText(check.version) !== fact.version
        ) {
          badCheckFound = true;
          break;
        }
        expectedPayloadSha256 = fact.payloadSha256;
        const seen = isReadback ? rootReadbackByIndex : rootLookupByIndex;
        if (seen.has(idx)) {
          badCheckFound = true;
          break;
        }
        seen.add(idx);
      }
      if (
        status !== "ok" ||
        !isAllowedRemoteRootCheck(check, {
          targetUserId: manifestTarget ?? remoteTarget,
          rootPolicy,
          compareRootPayload,
          requireTyped: enforceTyped,
          expectedPayloadSha256,
        })
      ) {
        badCheckFound = true;
        break;
      }
    } else if (role === "reference") {
      if (status === "ok" || (!enforceTyped && status === "version_outdated")) {
        const rawIdx = check.row_index;
        const idx = typeof rawIdx === "number" && Number.isInteger(rawIdx) ? rawIdx : -1;
        let precedingAllowedPaths: Set<string> | null = null;
        if (refTracker && expectedRowFacts) {
          if (idx < 0 || idx >= expectedRowFacts.length) {
            badCheckFound = true;
            break;
          }
          precedingAllowedPaths = refTracker.precedingAllowedPaths(
            idx,
            asText(check.table),
            asText(check.id),
            asText(check.version),
          );
        }
        if (
          !isAllowedRemoteReferenceCheck(check, {
            targetUserId: manifestTarget ?? remoteTarget,
            requireTypedState: enforceTyped,
            status,
            precedingAllowedPaths,
          })
        ) {
          badCheckFound = true;
          break;
        }
        if (refTracker && status === "ok") {
          const order = compareVersions(asText(check.latest_version), asText(check.version));
          if (order !== null && order >= 0) {
            refTracker.recordVerified(
              idx,
              asText(check.table),
              asText(check.id),
              asText(check.version),
              asText(check.path),
              order > 0,
            );
          }
        }
      } else {
        badCheckFound = true;
        break;
      }
    } else if (enforceTyped) {
      badCheckFound = true;
      break;
    }
  }

  if (!badCheckFound && enforceTyped && expectedRowFacts) {
    const expectedReadbacks = compareRootPayload ? expectedRowFacts.length : 0;
    const cChecked =
      counts.checked === undefined ? checksRead.rows.length : strictNonNegativeInt(counts.checked);
    const cReadbacks =
      counts.root_readback_checks === undefined
        ? rootReadbackByIndex.size
        : strictNonNegativeInt(counts.root_readback_checks);
    if (
      strictNonNegativeInt(counts.rows) !== expectedRowFacts.length ||
      cChecked !== checksRead.rows.length ||
      rootLookupByIndex.size !== expectedRowFacts.length ||
      rootReadbackByIndex.size !== expectedReadbacks ||
      cReadbacks !== rootReadbackByIndex.size ||
      (refTracker && !refTracker.allCovered())
    ) {
      badCheckFound = true;
    }
  }

  if (badCheckFound) {
    blockers.push(
      makeBlocker({
        code: "remote_verify_failed",
        stage: "remote_verify",
        message:
          "Remote verification checks contain an unauthorized owner/state, failed check, or incomplete root coverage.",
        expected: "all checks valid and authorized",
        actual: "invalid_or_unauthorized_check",
        artifact: remoteVerifyArtifact.path,
      }),
    );
  }

  return blockers;
}

export function validateAcceptedVerifyChecks({
  acceptedChecks,
  acceptedRowHashes,
  rows,
  counts,
  isTypedVerifyReport,
  effectiveRequiredOwner,
  effectiveRequiredStateCode,
  resolveRowInfo,
}: {
  acceptedChecks: readonly JsonRecord[];
  acceptedRowHashes: ReadonlyMap<number, string>;
  rows: readonly unknown[];
  counts: JsonRecord;
  isTypedVerifyReport: boolean;
  effectiveRequiredOwner: string | null;
  effectiveRequiredStateCode: number | null;
  resolveRowInfo: (
    row: unknown,
    table: string,
  ) => { id: string | null; version: string | null; sha256: string };
}): { ok: true } | { ok: false; reason: string; check?: JsonRecord } {
  const refTracker = isTypedVerifyReport
    ? createReferenceCoverageTracker(
        rows.map((row) => {
          const detected = detectDatasetType(row) ?? "";
          const table = TABLE_BY_TYPE[detected] ?? null;
          return collectPayloadReferenceOccurrences(
            detected ? unwrapDatasetPayload(row, detected) : row,
            table,
          );
        }),
      )
    : null;
  const rootLookupByRow = new Set<number>();
  const readbackByRow = new Set<number>();
  for (const check of acceptedChecks) {
    const state = check.remote_state_code;
    const hasState = state !== undefined && state !== null;
    if (hasState && (typeof state !== "number" || !Number.isInteger(state))) {
      return { ok: false, reason: "remote_readback_state_code_mismatch", check };
    }
    if (check?.role === "root") {
      const rawIdx = check.row_index;
      const idx = typeof rawIdx === "number" && Number.isInteger(rawIdx) ? rawIdx : -1;
      if (idx < 0 || idx >= rows.length) {
        return { ok: false, reason: "incomplete_root_check_coverage", check };
      }
      const rowInfo = resolveRowInfo(rows[idx], String(check.table ?? ""));
      const version = String(check.version || "00.00.001");
      if (rowInfo.id !== check.id || String(rowInfo.version || "00.00.001") !== version) {
        return { ok: false, reason: "remote_readback_identity_mismatch", check };
      }
      if (
        (isTypedVerifyReport || check.exact_version !== undefined) &&
        (typeof check.exact_version !== "string" || check.exact_version.trim() !== version)
      ) {
        return { ok: false, reason: "remote_readback_identity_mismatch", check };
      }
      if (isTypedVerifyReport && !hasState) {
        return { ok: false, reason: "remote_readback_state_code_mismatch", check };
      }
      if (hasState && effectiveRequiredStateCode !== null && state !== effectiveRequiredStateCode) {
        return { ok: false, reason: "remote_readback_state_code_mismatch", check };
      }
      const foreignRoot =
        effectiveRequiredOwner &&
        ((state === 0 && check.remote_user_id !== effectiveRequiredOwner) ||
          (typeof check.remote_user_id === "string" &&
            check.remote_user_id !== effectiveRequiredOwner &&
            state !== 100 &&
            state !== 200));
      if (foreignRoot) return { ok: false, reason: "remote_readback_owner_mismatch", check };
      if (String(check.path ?? "").endsWith("#readback")) {
        if (readbackByRow.has(idx)) {
          return { ok: false, reason: "duplicate_payload_mismatch_check", check };
        }
        const localSha = String(check.local_payload_sha256 ?? "");
        const remoteSha = String(check.remote_payload_sha256 ?? "");
        const expectedSha = acceptedRowHashes.get(idx) ?? rowInfo.sha256;
        if (!SHA256_HEX_RE.test(localSha) || localSha !== remoteSha || localSha !== expectedSha) {
          return { ok: false, reason: "payload_mismatch_readback_hash_drift", check };
        }
        if (
          isTypedVerifyReport &&
          check.latest_version !== undefined &&
          check.latest_version !== null &&
          (typeof check.latest_version !== "string" ||
            compareVersions(version, check.latest_version.trim()) !== 0)
        ) {
          return { ok: false, reason: "remote_readback_version_outdated", check };
        }
        readbackByRow.add(idx);
      } else {
        if (isTypedVerifyReport && rootLookupByRow.has(idx)) {
          return { ok: false, reason: "duplicate_root_lookup_check", check };
        }
        if (isTypedVerifyReport || check.latest_version !== undefined) {
          const latest =
            typeof check.latest_version === "string" ? check.latest_version.trim() : "";
          const delta = CANONICAL_VERSION_RE.test(latest) ? compareVersions(version, latest) : null;
          if (delta === null || (isTypedVerifyReport ? delta !== 0 : delta < 0)) {
            return { ok: false, reason: "remote_readback_version_outdated", check };
          }
        }
        rootLookupByRow.add(idx);
      }
    } else if (check?.role === "reference") {
      const rawIdx = check.row_index;
      const idx = typeof rawIdx === "number" && Number.isInteger(rawIdx) ? rawIdx : -1;
      let precedingAllowedPaths: Set<string> | null = null;
      if (refTracker) {
        if (idx < 0 || idx >= rows.length) {
          return { ok: false, reason: "reference_verification_invalid", check };
        }
        precedingAllowedPaths = refTracker.precedingAllowedPaths(
          idx,
          asText(check.table),
          asText(check.id),
          asText(check.version),
        );
      }
      if (
        !isAllowedRemoteReferenceCheck(check, {
          targetUserId: effectiveRequiredOwner,
          requireTypedState: isTypedVerifyReport,
          status: asText(check.status),
          precedingAllowedPaths,
        })
      ) {
        return { ok: false, reason: "reference_verification_invalid", check };
      }
      if (refTracker && asText(check.status) === "ok") {
        const order = compareVersions(asText(check.latest_version), asText(check.version));
        if (order !== null && order >= 0) {
          refTracker.recordVerified(
            idx,
            asText(check.table),
            asText(check.id),
            asText(check.version),
            asText(check.path),
            order > 0,
          );
        }
      }
    } else if (isTypedVerifyReport) {
      return { ok: false, reason: "reference_verification_invalid", check };
    }
  }
  if (readbackByRow.size !== rows.length) {
    return { ok: false, reason: "incomplete_root_check_coverage" };
  }
  if (
    counts.root_readback_checks !== undefined &&
    strictNonNegativeInt(counts.root_readback_checks) !== readbackByRow.size
  ) {
    return { ok: false, reason: "verify_report_counts_mismatch" };
  }
  if (isTypedVerifyReport && rootLookupByRow.size !== rows.length) {
    return { ok: false, reason: "incomplete_root_check_coverage" };
  }
  if (refTracker && !refTracker.allCovered()) {
    return { ok: false, reason: "reference_verification_invalid" };
  }
  return { ok: true };
}
