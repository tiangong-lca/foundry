import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isTypedV4CliRuntime } from "../cli-compatibility-capabilities.ts";
import { datasetIdentity, detectDatasetType } from "../import-curation/internal/dataset-payload.ts";
import { readRows } from "../import-curation/internal/runtime-io.ts";
import {
  matchesImmutableFileSnapshot,
  readImmutableFileSnapshot,
} from "../import-curation/internal/workflow-evidence-primitives.ts";
import { canonicalPayloadSha256 } from "../post-write-root-proof.ts";
import {
  CANONICAL_VERSION_PATTERN,
  DATASET_TABLES,
  cliContentDigest,
  cliTypeForRemoteRead,
  cliTypeForValidation,
  explicitEmbeddedIdentity,
  extractOrigin,
  isTypedRecord,
  parseStrictCliStageArgs,
  validateTypedV4GetEnvelope,
  writeTypedJsonFile,
  writeTypedJsonLinesFile,
  type TypedCliJsonRecord,
  type TypedCliResolution,
  type TypedCliRunner,
} from "./typed-cli-v4-envelope.ts";

export const TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA =
  "tiangong-foundry.typed-cli-v4-remote-verify.v1" as const;

const PRECEDING_VERSION_REF_PATTERN = /(?:^|[./:])referenceToPrecedingDataSetVersion(?:\/\d+)?$/u;

function parseVersionParts(version: string): [number, number, number] | null {
  const match = /^(\d{2})\.(\d{2})\.(\d{3})$/u.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareDatasetVersions(left: string, right: string): number | null {
  const a = parseVersionParts(left);
  const b = parseVersionParts(right);
  if (!a || !b) return null;
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function missedRefEntry(code: string, latestVersion: string | null = null) {
  return {
    found: false,
    visible: false,
    exactVersion: null,
    latestVersion,
    code,
    owner: null,
    stateCode: null,
  };
}

function hasFlowUuidAtPointer(root: unknown, pointer: string): boolean {
  if (!pointer.startsWith("/")) return false;
  const parts = pointer
    .slice(1)
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
  let current: unknown = root;
  for (const part of parts) {
    if (Array.isArray(current)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return false;
      current = current[idx];
    } else if (isTypedRecord(current) && Object.hasOwn(current, part)) {
      current = current[part];
    } else {
      return false;
    }
  }
  return isTypedRecord(current) && typeof current["@flowUUID"] === "string";
}

function isVisibleSubject(
  subject: { owner: string | null; stateCode: number },
  targetUserId: string | null,
): boolean {
  return (
    subject.stateCode === 100 ||
    subject.stateCode === 200 ||
    (subject.stateCode === 0 && Boolean(targetUserId) && subject.owner === targetUserId)
  );
}

export function runTypedV4VerifyRemoteStage({
  stage,
  argv,
  cli,
  localPath,
  runJsonCli,
  expectedEnvironment,
}: {
  stage: string;
  argv: string[];
  cli: TypedCliResolution | undefined;
  localPath: (value: unknown) => string;
  runJsonCli: TypedCliRunner;
  expectedEnvironment?: string | null;
}): TypedCliJsonRecord | null {
  if (!isTypedV4CliRuntime(cli?.package_version)) return null;
  if (argv[0] !== "dataset" || argv[1] !== "verify-remote") return null;

  const parsed = parseStrictCliStageArgs(argv, {
    valueFlags: [
      "--input",
      "--out-dir",
      "--root-policy",
      "--target-user-id",
      "--state-code",
      "--reference-intent-file",
    ],
    booleanFlags: ["--compare-root-payload", "--json"],
  });
  const rawInput = parsed.values.get("--input");
  const rawOutDir = parsed.values.get("--out-dir");
  if (!rawInput || !rawOutDir) {
    throw new Error("verify-remote stage requires --input and --out-dir.");
  }
  const inputPath = localPath(rawInput);
  const outDir = localPath(rawOutDir);
  const rootPolicy = parsed.values.get("--root-policy") ?? "candidate";
  if (rootPolicy !== "candidate" && rootPolicy !== "existing") {
    throw new Error(`Unsupported --root-policy '${rootPolicy}' in typed CLI 0.4.6 verify-remote.`);
  }
  const compareRootPayload = parsed.flags.has("--compare-root-payload");
  const targetUserId = parsed.values.get("--target-user-id") ?? null;
  const rawStateCode = parsed.values.get("--state-code") ?? null;
  const expectedStateCode = rawStateCode === null ? null : Number(rawStateCode);
  if (expectedStateCode !== null && !Number.isInteger(expectedStateCode)) {
    throw new Error("--state-code must be an integer.");
  }
  const referenceIntentFile = parsed.values.get("--reference-intent-file") ?? null;
  const inputSnap = readImmutableFileSnapshot(inputPath);
  const inputSha256 = inputSnap.sha256;

  let boundOrigin: string | null = null;
  if (
    expectedEnvironment !== undefined &&
    expectedEnvironment !== null &&
    String(expectedEnvironment).trim() !== ""
  ) {
    const parsedOrigin = extractOrigin(expectedEnvironment);
    if (!parsedOrigin) {
      throw new Error(`Invalid expectedEnvironment origin: ${expectedEnvironment}`);
    }
    boundOrigin = parsedOrigin;
  }
  const checksPath = path.join(outDir, "outputs", "remote-verification.jsonl");
  const reportPath = path.join(outDir, "outputs", "remote-verification-report.json");
  const emitReport = (
    rowsCount: number,
    checks: TypedCliJsonRecord[],
    blockers: TypedCliJsonRecord[],
    rootReadbackChecks: number,
    rootPayloadMismatches: number,
  ): TypedCliJsonRecord => {
    const finalBlockers =
      blockers.length === 0 && !matchesImmutableFileSnapshot(inputPath, inputSnap)
        ? [
            {
              role: "root",
              code: "input_rows_artifact_drift",
              message: "Input rows file drifted on disk during typed remote verification.",
            },
          ]
        : blockers;
    writeTypedJsonLinesFile(checksPath, checks);
    const status =
      finalBlockers.length === 0 ? "passed_remote_verification" : "blocked_remote_verification";
    const report: TypedCliJsonRecord = {
      schema: TYPED_CLI_V4_REMOTE_VERIFY_SCHEMA,
      schema_version: 1,
      status,
      root_policy: rootPolicy,
      compare_root_payload: compareRootPayload,
      target_user_id: targetUserId,
      state_code: expectedStateCode,
      environment: boundOrigin,
      input_path: inputPath,
      input_sha256: inputSha256,
      counts: {
        rows: rowsCount,
        blockers: finalBlockers.length,
        root_readback_checks: rootReadbackChecks,
        root_payload_mismatches: rootPayloadMismatches,
      },
      blockers: finalBlockers,
      files: {
        report: reportPath,
        checks: checksPath,
      },
    };
    writeTypedJsonFile(reportPath, report);
    return {
      stage,
      exit_code: finalBlockers.length === 0 ? 0 : 1,
      report,
      report_file: reportPath,
      status,
      command: cli!.command,
      args: [...cli!.args, "dataset", "get"],
      stderr: "",
    };
  };

  const rows = readRows(inputPath, () => inputSnap.text);
  if (referenceIntentFile) {
    return emitReport(
      rows.length,
      [],
      [
        {
          role: "root",
          code: "reference_intent_unsupported_in_dev_cli_v4",
          message:
            "Explicit --reference-intent-file verification on CLI 0.4.6 requires the public task workflow.",
        },
      ],
      0,
      0,
    );
  }

  const batchRootKeys = new Set<string>();
  const parsedRows = rows.map((row, index) => {
    const detected = detectDatasetType(row) ?? "";
    const cliType = cliTypeForRemoteRead(detected);
    const outer = datasetIdentity(row, index, detected || "process");
    const embedded = detected
      ? explicitEmbeddedIdentity(outer.payload, detected)
      : { id: null, version: null };
    const inner = detected ? datasetIdentity(outer.payload, index, detected) : outer;
    if (
      cliType &&
      embedded.id &&
      embedded.version &&
      CANONICAL_VERSION_PATTERN.test(embedded.version) &&
      embedded.id === outer.id &&
      embedded.version === outer.version
    ) {
      batchRootKeys.add(`${cliType}:${embedded.id}@${embedded.version}`);
    }
    return { index, detected, cliType, outer, embedded, inner };
  });

  const checks: TypedCliJsonRecord[] = [];
  const blockers: TypedCliJsonRecord[] = [];
  type LatestLookup = {
    ok: boolean;
    version: string | null;
    owner: string | null;
    stateCode: number | null;
    payloadSha256: string | null;
  };
  const latestCache = new Map<string, LatestLookup>();
  const refCache = new Map<
    string,
    {
      found: boolean;
      visible: boolean;
      exactVersion: string | null;
      latestVersion: string | null;
      code: string;
      owner: string | null;
      stateCode: number | null;
    }
  >();
  let rootReadbackChecks = 0;
  let rootPayloadMismatches = 0;
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-v4-verify-remote-"));

  const isContradictoryLatest = (
    exactSubject: { version: string; owner: string | null; stateCode: number },
    exactContent: TypedCliJsonRecord,
    latest: LatestLookup,
  ): boolean => {
    if (!latest.ok || latest.version === null) return true;
    const order = compareDatasetVersions(latest.version, exactSubject.version);
    if (order === null || order < 0) return true;
    if (order === 0) {
      return (
        latest.owner !== exactSubject.owner ||
        latest.stateCode !== exactSubject.stateCode ||
        latest.payloadSha256 !== canonicalPayloadSha256(exactContent)
      );
    }
    return false;
  };

  const lookupLatestVersion = (cliType: string, id: string): LatestLookup => {
    const cacheKey = `${cliType}:${id}`;
    const cached = latestCache.get(cacheKey);
    if (cached) return cached;
    const latestRes = validateTypedV4GetEnvelope(
      runJsonCli(
        ["dataset", cliType, "get", "--id", id, "--version", "latest", "--json"],
        `tiangong-lca dataset ${cliType} get --version latest did not emit JSON.`,
      ),
      {
        cliType,
        expectedId: id,
        expectedVersion: "latest",
        allowLatest: true,
        expectedOrigin: boundOrigin,
      },
    );
    let outcome: LatestLookup;
    if (latestRes.kind === "invalid") {
      outcome = { ok: false, version: null, owner: null, stateCode: null, payloadSha256: null };
    } else if (latestRes.kind === "not_found") {
      if (!boundOrigin) boundOrigin = latestRes.environment;
      outcome = { ok: true, version: null, owner: null, stateCode: null, payloadSha256: null };
    } else {
      if (!boundOrigin) boundOrigin = latestRes.environment;
      outcome = isVisibleSubject(latestRes.subject, targetUserId)
        ? {
            ok: true,
            version: latestRes.subject.version,
            owner: latestRes.subject.owner,
            stateCode: latestRes.subject.stateCode,
            payloadSha256: canonicalPayloadSha256(latestRes.content),
          }
        : { ok: false, version: null, owner: null, stateCode: null, payloadSha256: null };
    }
    latestCache.set(cacheKey, outcome);
    return outcome;
  };

  try {
    for (const item of parsedRows) {
      const { index, detected, cliType, outer, embedded, inner } = item;
      const table = DATASET_TABLES[detected] ?? null;
      if (!cliType || !table) {
        blockers.push({
          row_index: index,
          role: "root",
          id: outer.id || null,
          version: outer.version || null,
          code:
            cliTypeForValidation(detected) !== null
              ? "remote_capability_unsupported"
              : "unsupported_dataset_type",
          message: `Cannot remotely verify dataset type '${detected || "unknown"}' via CLI 0.4.6.`,
        });
        continue;
      }
      if (
        !embedded.id ||
        !embedded.version ||
        !CANONICAL_VERSION_PATTERN.test(embedded.version) ||
        embedded.id !== outer.id ||
        embedded.version !== outer.version
      ) {
        blockers.push({
          row_index: index,
          role: "root",
          table,
          id: outer.id || embedded.id || null,
          version: outer.version || embedded.version || null,
          code: "row_identity_mismatch",
          message: `Outer row identity (${outer.id}@${outer.version}) is missing, non-canonical, or disagrees with embedded payload (${embedded.id}@${embedded.version}).`,
        });
        continue;
      }

      const exactRes = validateTypedV4GetEnvelope(
        runJsonCli(
          ["dataset", cliType, "get", "--id", inner.id, "--version", inner.version, "--json"],
          `tiangong-lca dataset ${cliType} get did not emit JSON.`,
        ),
        {
          cliType,
          expectedId: inner.id,
          expectedVersion: inner.version,
          allowLatest: false,
          expectedOrigin: boundOrigin,
        },
      );
      if (exactRes.kind !== "invalid" && !boundOrigin) boundOrigin = exactRes.environment;

      const expectAbsent = rootPolicy === "candidate" && !compareRootPayload;
      let latestVersion: string | null = null;
      let latestLookupFailed = false;
      if (exactRes.kind !== "invalid") {
        const latest = lookupLatestVersion(cliType, inner.id);
        const contradictoryLatest =
          exactRes.kind === "found" &&
          isContradictoryLatest(exactRes.subject, exactRes.content, latest);
        if (!latest.ok || contradictoryLatest) latestLookupFailed = true;
        else latestVersion = latest.version;
      }

      const versionDelta =
        latestVersion !== null ? compareDatasetVersions(inner.version, latestVersion) : null;
      const rootConstraintIssues: string[] = [];
      if (exactRes.kind === "found") {
        if (targetUserId && exactRes.subject.owner !== targetUserId) {
          rootConstraintIssues.push("root_owner_mismatch");
        }
        if (expectedStateCode !== null && exactRes.subject.stateCode !== expectedStateCode) {
          rootConstraintIssues.push("root_state_code_mismatch");
        }
      }

      let rootStatus: string;
      if (exactRes.kind === "invalid" || latestLookupFailed) {
        rootStatus = "remote_lookup_failed";
      } else if (expectAbsent) {
        if (exactRes.kind === "found") rootStatus = "root_already_exists";
        else if (latestVersion === null || (versionDelta !== null && versionDelta > 0))
          rootStatus = "ok";
        else rootStatus = "version_outdated";
      } else if (exactRes.kind === "not_found") {
        rootStatus = "missing_dataset";
      } else if (rootConstraintIssues.length > 0) {
        rootStatus = rootConstraintIssues[0];
      } else if (versionDelta !== null && versionDelta < 0) {
        rootStatus = "version_outdated";
      } else {
        rootStatus = "ok";
      }

      checks.push({
        row_index: index,
        role: "root",
        table,
        id: inner.id,
        version: inner.version,
        path: `/${detected}DataSet`,
        status: rootStatus,
        exact_version: exactRes.kind === "found" ? exactRes.subject.version : null,
        latest_version: latestVersion,
        ...(exactRes.kind === "found"
          ? {
              remote_user_id: exactRes.subject.owner,
              remote_state_code: exactRes.subject.stateCode,
            }
          : {}),
      });
      if (rootStatus !== "ok") {
        blockers.push({
          row_index: index,
          role: "root",
          table,
          id: inner.id,
          version: inner.version,
          code: rootStatus,
          message: `Root verification failed (${rootStatus}) for ${table}:${inner.id}@${inner.version}.`,
        });
      }

      if (compareRootPayload) {
        rootReadbackChecks += 1;
        const localSha = canonicalPayloadSha256(inner.payload);
        const remoteSha =
          exactRes.kind === "found" ? canonicalPayloadSha256(exactRes.content) : null;
        const payloadMatches = Boolean(
          exactRes.kind === "found" && remoteSha && remoteSha === localSha,
        );
        if (!payloadMatches) rootPayloadMismatches += 1;
        const readbackStatus =
          exactRes.kind !== "found"
            ? exactRes.kind === "not_found"
              ? "remote_readback_missing"
              : "remote_lookup_failed"
            : !payloadMatches
              ? "payload_mismatch"
              : rootConstraintIssues.length > 0
                ? rootConstraintIssues[0]
                : "ok";
        const readbackPath = `/${detected}DataSet#readback`;
        checks.push({
          row_index: index,
          role: "root",
          table,
          id: inner.id,
          version: inner.version,
          path: readbackPath,
          status: readbackStatus,
          exact_version: exactRes.kind === "found" ? exactRes.subject.version : null,
          remote_user_id: exactRes.kind === "found" ? exactRes.subject.owner : null,
          remote_state_code: exactRes.kind === "found" ? exactRes.subject.stateCode : null,
          local_payload_sha256: localSha,
          remote_payload_sha256: remoteSha,
        });
        if (readbackStatus !== "ok") {
          blockers.push({
            row_index: index,
            role: "root",
            table,
            id: inner.id,
            version: inner.version,
            path: readbackPath,
            code: readbackStatus,
            message: `Post-write readback failed (${readbackStatus}) for ${table}:${inner.id}@${inner.version}.`,
          });
        }
      }

      const rowFile = path.join(temporary, `verify-${index}.json`);
      writeTypedJsonFile(rowFile, inner.payload);
      const expectedRefDigest = cliContentDigest(inner.payload);
      const seenCursors = new Set<string>();
      let cursor: string | null = null;
      let expectedTotal: number | null = null;
      const references: TypedCliJsonRecord[] = [];
      let extractionFailed = false;
      do {
        const refArgs = [
          "dataset",
          cliType,
          "list-references",
          "--input",
          rowFile,
          "--limit",
          "100",
          "--json",
          ...(cursor ? ["--cursor", cursor] : []),
        ];
        const refRes = runJsonCli(
          refArgs,
          `tiangong-lca dataset ${cliType} list-references did not emit JSON.`,
          temporary,
        );
        const refData = isTypedRecord(refRes.report.data) ? refRes.report.data : null;
        const completeness = isTypedRecord(refRes.report.completeness)
          ? refRes.report.completeness
          : null;
        const pageRefs = refData && Array.isArray(refData.references) ? refData.references : null;
        const total =
          completeness &&
          typeof completeness.total === "number" &&
          Number.isInteger(completeness.total)
            ? completeness.total
            : null;
        if (
          refRes.exitCode !== 0 ||
          refRes.report.schemaVersion !== 1 ||
          refRes.report.operation !== `dataset ${cliType} list-references` ||
          refRes.report.status !== "completed" ||
          refRes.report.outcome !== "references_listed" ||
          refRes.report.error !== null ||
          !pageRefs ||
          !completeness ||
          refData?.contentDigest !== expectedRefDigest ||
          completeness.scope !== "outgoing_references" ||
          completeness.truncated !== false ||
          completeness.returned !== pageRefs.length ||
          total === null ||
          total < 0 ||
          (expectedTotal !== null && total !== expectedTotal) ||
          pageRefs.some((entry) => !isTypedRecord(entry))
        ) {
          extractionFailed = true;
          break;
        }
        expectedTotal = total;
        for (const entry of pageRefs) {
          if (isTypedRecord(entry)) references.push(entry);
        }
        if (completeness.hasMore === true) {
          const next =
            typeof completeness.nextCursor === "string" && completeness.nextCursor.trim()
              ? completeness.nextCursor.trim()
              : null;
          if (!next || seenCursors.has(next) || pageRefs.length === 0) {
            extractionFailed = true;
            break;
          }
          seenCursors.add(next);
          cursor = next;
        } else if (completeness.hasMore === false && completeness.nextCursor === null) {
          cursor = null;
        } else {
          extractionFailed = true;
          break;
        }
      } while (cursor);
      if (!extractionFailed && (expectedTotal === null || references.length !== expectedTotal)) {
        extractionFailed = true;
      }

      if (extractionFailed) {
        blockers.push({
          row_index: index,
          role: "root",
          table,
          id: inner.id,
          version: inner.version,
          code: "reference_extraction_failed",
          message: `Failed to list complete outgoing references for ${table}:${inner.id}@${inner.version}.`,
        });
        continue;
      }

      for (const ref of references) {
        const refPath = typeof ref.path === "string" ? ref.path : "$";
        const pointerSegments = refPath
          .replace(/^\//u, "")
          .split("/")
          .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
        if (
          pointerSegments.includes("common:other") &&
          pointerSegments.some(
            (segment) =>
              segment.startsWith("tiangongfoundry:") && segment.toLowerCase().includes("trace"),
          )
        ) {
          continue;
        }
        const refId = typeof ref.id === "string" ? ref.id.trim() : "";
        const refVersion = typeof ref.version === "string" ? ref.version.trim() : "";
        const refMissing = Array.isArray(ref.missing) ? ref.missing : [];
        const isModelFlowConnection =
          detected === "lifecyclemodel" &&
          ref.type === null &&
          ref.declaredType === null &&
          ref.unresolvedType === false &&
          refMissing.length === 1 &&
          refMissing[0] === "type" &&
          hasFlowUuidAtPointer(inner.payload, refPath);
        const rawRefType = isModelFlowConnection
          ? "flow"
          : typeof ref.type === "string"
            ? ref.type
            : null;
        const validRefType = rawRefType ? cliTypeForValidation(rawRefType) : null;
        const readableRefType = rawRefType ? cliTypeForRemoteRead(rawRefType) : null;

        if (
          ref.unresolvedType === true ||
          (!isModelFlowConnection && refMissing.length > 0) ||
          !validRefType ||
          !refId ||
          !CANONICAL_VERSION_PATTERN.test(refVersion)
        ) {
          checks.push({
            row_index: index,
            role: "reference",
            table: validRefType ? (DATASET_TABLES[validRefType] ?? `${validRefType}s`) : null,
            id: refId || null,
            version: refVersion || null,
            path: refPath,
            status: "invalid_reference",
            exact_version: null,
          });
          blockers.push({
            row_index: index,
            role: "reference",
            root_id: inner.id,
            root_version: inner.version,
            root_table: table,
            path: refPath,
            code: "invalid_reference",
            message: `Outgoing reference at ${refPath} is incomplete, non-canonical, or has an unsupported type.`,
          });
          continue;
        }
        const refTable = DATASET_TABLES[validRefType] ?? `${validRefType}s`;
        if (!readableRefType) {
          checks.push({
            row_index: index,
            role: "reference",
            table: refTable,
            id: refId,
            version: refVersion,
            path: refPath,
            status: "remote_capability_unsupported",
            exact_version: null,
          });
          blockers.push({
            row_index: index,
            role: "reference",
            root_id: inner.id,
            root_version: inner.version,
            root_table: table,
            table: refTable,
            id: refId,
            version: refVersion,
            path: refPath,
            code: "remote_capability_unsupported",
            message: `CLI 0.4.6 does not support remote lookup for reference type '${validRefType}'.`,
          });
          continue;
        }

        const refKey = `${readableRefType}:${refId}@${refVersion}`;
        if (expectAbsent && batchRootKeys.has(refKey)) continue;
        let cached = refCache.get(refKey);
        if (!cached) {
          const lookup = validateTypedV4GetEnvelope(
            runJsonCli(
              ["dataset", readableRefType, "get", "--id", refId, "--version", refVersion, "--json"],
              `tiangong-lca dataset ${readableRefType} get did not emit JSON.`,
            ),
            {
              cliType: readableRefType,
              expectedId: refId,
              expectedVersion: refVersion,
              allowLatest: false,
              expectedOrigin: boundOrigin,
            },
          );
          if (lookup.kind === "found") {
            if (!boundOrigin) boundOrigin = lookup.environment;
            const visible = isVisibleSubject(lookup.subject, targetUserId);
            const latest: LatestLookup = visible
              ? lookupLatestVersion(readableRefType, refId)
              : { ok: true, version: null, owner: null, stateCode: null, payloadSha256: null };
            const contradictoryRefLatest =
              visible && isContradictoryLatest(lookup.subject, lookup.content, latest);
            const outdated =
              visible &&
              latest.ok &&
              !contradictoryRefLatest &&
              latest.version !== null &&
              (compareDatasetVersions(latest.version, refVersion) ?? 0) > 0;
            cached = {
              found: true,
              visible,
              exactVersion: lookup.subject.version,
              latestVersion: latest.ok && !contradictoryRefLatest ? latest.version : null,
              code: !visible
                ? "state_code_mismatch"
                : !latest.ok || contradictoryRefLatest
                  ? "remote_lookup_failed"
                  : outdated
                    ? "version_outdated"
                    : "ok",
              owner: lookup.subject.owner,
              stateCode: lookup.subject.stateCode,
            };
          } else if (lookup.kind === "not_found") {
            if (!boundOrigin) boundOrigin = lookup.environment;
            const latest = lookupLatestVersion(readableRefType, refId);
            cached = missedRefEntry(
              !latest.ok
                ? "remote_lookup_failed"
                : latest.version !== null
                  ? "missing_version"
                  : "missing_dataset",
              latest.ok ? latest.version : null,
            );
          } else {
            cached = missedRefEntry(lookup.code);
          }
          refCache.set(refKey, cached);
        }

        const effectiveStatus =
          cached.code === "version_outdated" &&
          cached.found &&
          cached.visible &&
          PRECEDING_VERSION_REF_PATTERN.test(refPath)
            ? "ok"
            : cached.code;
        checks.push({
          row_index: index,
          role: "reference",
          table: refTable,
          id: refId,
          version: refVersion,
          path: refPath,
          status: effectiveStatus,
          exact_version: cached.exactVersion,
          latest_version: cached.latestVersion,
          remote_user_id: cached.owner,
          remote_state_code: cached.stateCode,
        });
        if (effectiveStatus !== "ok") {
          blockers.push({
            row_index: index,
            role: "reference",
            root_id: inner.id,
            root_version: inner.version,
            root_table: table,
            table: refTable,
            id: refId,
            version: refVersion,
            path: refPath,
            code: effectiveStatus,
            message: `Referenced dataset ${refTable}:${refId}@${refVersion} failed remote verification (${effectiveStatus}).`,
          });
        }
      }
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }

  return emitReport(rows.length, checks, blockers, rootReadbackChecks, rootPayloadMismatches);
}
