import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isTypedV4CliRuntime } from "../cli-compatibility-capabilities.ts";
import { projectFoundryValidationReferences } from "../foundry-validation-reference-context.ts";
import { datasetIdentity, detectDatasetType } from "../import-curation/internal/dataset-payload.ts";
import { readRows } from "../import-curation/internal/runtime-io.ts";
import { canonicalPayloadSha256 } from "../post-write-root-proof.ts";
import { redactCredentialText } from "./secret-redaction.ts";
import {
  assertQualifiedHandoffCommandSpecs,
  commandSpecArtifactsMatch,
  qualifyReadyScopeCommandSpec,
} from "./typed-cli-v4-handoff-guard.ts";
import {
  CANONICAL_VERSION_PATTERN,
  DATASET_TABLES,
  TYPED_CLI_V4_DRY_RUN_SCHEMA,
  WRITABLE_CLI_V4_TYPES,
  cliContentDigest,
  cliTypeForRemoteRead,
  cliTypeForValidation,
  detectRemovedV4BatchCommand,
  detectRemovedV4BatchCommandWithPrefix,
  explicitEmbeddedIdentity,
  extractOrigin,
  guardV4LegacyBatchStage,
  isTypedRecord,
  parseStrictCliStageArgs,
  validateTypedV4GetEnvelope,
  writeTypedJsonFile,
  writeTypedJsonLinesFile,
  type ParsedStrictCliArgs,
  type TypedCliJsonRecord,
  type TypedCliResolution,
  type TypedCliRunner,
  type ValidatedTypedV4Get,
} from "./typed-cli-v4-envelope.ts";

export {
  CANONICAL_VERSION_PATTERN,
  DATASET_TABLES,
  TYPED_CLI_V4_DRY_RUN_SCHEMA,
  WRITABLE_CLI_V4_TYPES,
  assertQualifiedHandoffCommandSpecs,
  cliContentDigest,
  cliTypeForRemoteRead,
  cliTypeForValidation,
  commandSpecArtifactsMatch,
  detectRemovedV4BatchCommand,
  detectRemovedV4BatchCommandWithPrefix,
  explicitEmbeddedIdentity,
  extractOrigin,
  guardV4LegacyBatchStage,
  isTypedRecord,
  parseStrictCliStageArgs,
  qualifyReadyScopeCommandSpec,
  validateTypedV4GetEnvelope,
  writeTypedJsonFile,
  writeTypedJsonLinesFile,
  type ParsedStrictCliArgs,
  type TypedCliJsonRecord,
  type TypedCliResolution,
  type TypedCliRunner,
  type ValidatedTypedV4Get,
};

function readRegularFileDigestBound(file: string): { bytes: Buffer; text: string; sha256: string } {
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new Error(`Expected a regular file for dry-run read: ${file}`);
  const bytes = fs.readFileSync(file);
  return {
    bytes,
    text: bytes.toString("utf8"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function loadDigestBoundReferenceRows(files: readonly string[]): {
  allReferences: unknown[];
  supportDocuments: unknown[];
  referenceFacts: Array<{ path: string; bytes: number; sha256: string }>;
} {
  const allReferences: unknown[] = [];
  const supportDocuments: unknown[] = [];
  const referenceFacts: Array<{ path: string; bytes: number; sha256: string }> = [];
  const seenKeys = new Map<string, string>();
  for (const file of [...new Set(files.map((item) => path.resolve(item)))].sort()) {
    const read = readRegularFileDigestBound(file);
    referenceFacts.push({
      path: file,
      bytes: read.bytes.byteLength,
      sha256: read.sha256,
    });
    const rows = readRows(file, () => read.text);
    for (const source of rows) {
      allReferences.push(source);
      const kind = detectDatasetType(source);
      if (kind !== "flow" && kind !== "unitgroup" && kind !== "flowproperty") continue;
      const supplied = datasetIdentity(source, 0, kind);
      const embedded = explicitEmbeddedIdentity(supplied.payload, kind);
      if (
        !embedded.id ||
        !embedded.version ||
        embedded.id !== supplied.id ||
        embedded.version !== supplied.version
      ) {
        throw new Error(`Reference row identity mismatch in ${file}.`);
      }
      const key = `${kind}/${embedded.id}/${embedded.version}`;
      const sha256 = canonicalPayloadSha256(supplied.payload);
      const prior = seenKeys.get(key);
      if (prior && prior !== sha256) {
        throw new Error(`Conflicting reference row bytes for ${key}.`);
      }
      if (!prior) {
        seenKeys.set(key, sha256);
        if (kind !== "flow") supportDocuments.push(supplied.payload);
      }
    }
  }
  return { allReferences, supportDocuments, referenceFacts };
}

function collectProcessReferenceDocuments(
  processRow: TypedCliJsonRecord | null,
  externalSupport: readonly unknown[],
): unknown[] {
  const combined: unknown[] = [...externalSupport];
  if (processRow && isTypedRecord(processRow.semantic_context)) {
    const ctx = processRow.semantic_context;
    for (const key of [
      "flow_documents",
      "support_documents",
      "reference_documents",
      "flowproperty_documents",
      "unitgroup_documents",
    ]) {
      const value = ctx[key];
      if (Array.isArray(value)) combined.push(...value);
    }
  }
  return [...new Map(combined.map((doc) => [canonicalPayloadSha256(doc), doc])).values()];
}

export function runTypedV4DryRunStage({
  stage,
  argv,
  cli,
  localPath,
  runJsonCli,
}: {
  stage: string;
  argv: string[];
  cli: TypedCliResolution | undefined;
  localPath: (value: unknown) => string;
  runJsonCli: TypedCliRunner;
}): TypedCliJsonRecord | null {
  if (!isTypedV4CliRuntime(cli?.package_version)) return null;
  const verb = argv.slice(0, 2).join(" ");
  if (
    ![
      "dataset save-draft",
      "flow publish-version",
      "process save-draft",
      "lifecyclemodel save-draft",
    ].includes(verb)
  ) {
    return null;
  }
  if (!argv.includes("--dry-run")) return null;
  if (argv.some((arg) => /^--(?:commit|execute)(?:=|$)/u.test(arg))) {
    throw new Error("Typed CLI 0.4.6 dry-run adapter refuses --commit or --execute.");
  }

  const parsed = parseStrictCliStageArgs(argv, {
    valueFlags: ["--input", "--input-file", "--out-dir", "--type", "--target-user-id"],
    booleanFlags: ["--dry-run", "--json", "--allow-account-local-support"],
    repeatableValueFlags: ["--reference-rows-file"],
  });
  const rawInput = parsed.values.get("--input") ?? parsed.values.get("--input-file");
  if (parsed.values.has("--input") && parsed.values.has("--input-file")) {
    throw new Error("Dry-run stage cannot combine --input and --input-file.");
  }
  const rawOutDir = parsed.values.get("--out-dir");
  if (!rawInput || !rawOutDir) {
    throw new Error("Dry-run stage requires --input/--input-file and --out-dir.");
  }
  const inputPath = localPath(rawInput);
  const outDir = localPath(rawOutDir);
  const requestedType =
    verb === "flow publish-version"
      ? "flow"
      : verb === "process save-draft"
        ? "process"
        : verb === "lifecyclemodel save-draft"
          ? "lifecyclemodel"
          : (parsed.values.get("--type") ?? "auto");
  const allowAccountLocalSupport = parsed.flags.has("--allow-account-local-support");
  const referenceFiles = (parsed.repeated.get("--reference-rows-file") ?? []).map((file) =>
    localPath(file),
  );
  const inputRead = readRegularFileDigestBound(inputPath);
  const inputSha256 = inputRead.sha256;
  const rows = readRows(inputPath, () => inputRead.text);
  const { allReferences, supportDocuments, referenceFacts } =
    loadDigestBoundReferenceRows(referenceFiles);
  const projectedRows =
    requestedType === "process" ? projectFoundryValidationReferences(rows, allReferences) : rows;
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-v4-dry-run-"));
  const prepared: TypedCliJsonRecord[] = [];
  const failures: TypedCliJsonRecord[] = [];
  const seenRowKeys = new Map<string, number>();
  const invokedTypes = new Set<string>();

  try {
    rows.forEach((row, index) => {
      const detected =
        requestedType === "auto" || requestedType === "support"
          ? (detectDatasetType(row) ?? "")
          : requestedType;
      const cliType = cliTypeForValidation(detected);
      if (!cliType) {
        failures.push({
          row_index: index,
          status: "failed",
          code: "unsupported_dataset_type",
          message: `Cannot map dataset type '${detected || "unknown"}' to CLI 0.4.6 validate.`,
        });
        return;
      }
      const outer = datasetIdentity(row, index, detected);
      const embedded = explicitEmbeddedIdentity(outer.payload, detected);
      if (
        !embedded.id ||
        !embedded.version ||
        embedded.id !== outer.id ||
        embedded.version !== outer.version
      ) {
        failures.push({
          row_index: index,
          id: outer.id,
          version: outer.version,
          type: detected,
          status: "failed",
          code: "row_identity_mismatch",
          message: `Outer row identity (${outer.id}@${outer.version}) disagrees with embedded payload (${embedded.id ?? "missing"}@${embedded.version ?? "missing"}).`,
        });
        return;
      }
      if (!CANONICAL_VERSION_PATTERN.test(embedded.version)) {
        failures.push({
          row_index: index,
          id: embedded.id,
          version: embedded.version,
          type: detected,
          table: DATASET_TABLES[detected] ?? null,
          status: "failed",
          code: "invalid_dataset_version",
          message: `Installed @tiangong-lca/cli@0.4.6 requires canonical NN.NN.NNN version; received '${embedded.version}'.`,
        });
        return;
      }
      const inner = { id: embedded.id, version: embedded.version, payload: outer.payload };
      const identityKey = `${detected}:${inner.id}@${inner.version}`;
      if (seenRowKeys.has(identityKey)) {
        failures.push({
          row_index: index,
          id: inner.id,
          version: inner.version,
          type: detected,
          table: DATASET_TABLES[detected] ?? null,
          status: "failed",
          code: "duplicate_row_identity",
          message: `Duplicate row identity ${identityKey} in dry-run batch.`,
        });
        return;
      }
      seenRowKeys.set(identityKey, index);

      if ((detected === "unitgroup" || detected === "flowproperty") && !allowAccountLocalSupport) {
        failures.push({
          row_index: index,
          id: inner.id,
          version: inner.version,
          type: detected,
          status: "failed",
          code: "reference_only_support_forbidden",
          message: `${detected} rows require --allow-account-local-support for account-local dry-run.`,
        });
        return;
      }
      if (!WRITABLE_CLI_V4_TYPES.has(cliType)) {
        failures.push({
          row_index: index,
          id: inner.id,
          version: inner.version,
          type: detected,
          table: DATASET_TABLES[detected] ?? null,
          status: "failed",
          code: "cli_v4_write_capability_unsupported",
          message: `Installed @tiangong-lca/cli@0.4.6 does not support write mutations for dataset type '${detected}'.`,
        });
        return;
      }

      const rowFile = path.join(temporary, `row-${index}.json`);
      const resultFile = path.join(temporary, `validation-${index}.json`);
      const processRow =
        detected === "process" && isTypedRecord(projectedRows[index]) ? projectedRows[index] : null;
      const inputDocument =
        processRow && isTypedRecord(inner.payload)
          ? {
              ...inner.payload,
              json: inner.payload,
              ...(processRow.semantic_context === undefined
                ? {}
                : { semantic_context: processRow.semantic_context }),
              ...(processRow.allocation_transformation === undefined
                ? {}
                : { allocation_transformation: processRow.allocation_transformation }),
            }
          : inner.payload;
      writeTypedJsonFile(rowFile, inputDocument);
      const cliArgs = [
        "dataset",
        cliType,
        "validate",
        "--input",
        rowFile,
        "--checks",
        "schema,business",
        "--output",
        resultFile,
        "--json",
      ];
      if (detected === "process") {
        const documents = collectProcessReferenceDocuments(processRow, supportDocuments);
        if (documents.length > 0) {
          const refFile = path.join(temporary, `references-${index}.json`);
          writeTypedJsonFile(refFile, { documents });
          cliArgs.push("--reference-documents", refFile);
        }
      }

      invokedTypes.add(cliType);
      const result = runJsonCli(
        cliArgs,
        `tiangong-lca dataset ${cliType} validate did not emit JSON.`,
        temporary,
      );
      const expectedPayloadHash = canonicalPayloadSha256(inner.payload);
      const expectedInputDigest = cliContentDigest(inputDocument);
      const data = isTypedRecord(result.report.data) ? result.report.data : null;
      const context = isTypedRecord(result.report.context) ? result.report.context : null;
      const effectiveInput =
        context && isTypedRecord(context.effectiveInput) ? context.effectiveInput : null;
      const preview = data && isTypedRecord(data.validation) ? data.validation : null;
      const artifacts = Array.isArray(result.report.artifacts) ? result.report.artifacts : [];
      const artifact = isTypedRecord(artifacts[0]) ? artifacts[0] : null;
      let complete: TypedCliJsonRecord | null = null;
      let artifactBytes = -1;
      if (fs.existsSync(resultFile) && fs.lstatSync(resultFile).isFile()) {
        const rawBytes = fs.readFileSync(resultFile);
        artifactBytes = rawBytes.byteLength;
        try {
          const parsedResult = JSON.parse(rawBytes.toString("utf8"));
          if (isTypedRecord(parsedResult)) complete = parsedResult;
        } catch {
          complete = null;
        }
      }
      const passed =
        result.exitCode === 0 &&
        result.report.schemaVersion === 1 &&
        result.report.operation === `dataset ${cliType} validate` &&
        result.report.status === "completed" &&
        result.report.outcome === "validation_passed" &&
        result.report.error === null &&
        artifact?.path === resultFile &&
        artifact?.purpose === "complete_result" &&
        artifact?.bytes === artifactBytes &&
        effectiveInput?.contentDigest === expectedInputDigest &&
        preview !== null &&
        complete !== null &&
        complete.status === "passed" &&
        complete.type === detected &&
        complete.id === inner.id &&
        complete.version === inner.version &&
        complete.payload_sha256 === expectedPayloadHash &&
        complete.issue_count === 0 &&
        Array.isArray(complete.issues) &&
        complete.issues.length === 0 &&
        JSON.stringify(complete.checks) === '["schema","business"]' &&
        preview.id === inner.id &&
        preview.version === inner.version &&
        preview.type === detected &&
        preview.payload_sha256 === expectedPayloadHash &&
        preview.status === "passed" &&
        preview.issue_count === 0;
      if (passed) {
        prepared.push({
          row_index: index,
          id: inner.id,
          version: inner.version,
          type: detected,
          table: DATASET_TABLES[detected] ?? null,
          payload_sha256: expectedPayloadHash,
          status: "prepared",
          operation: requestedType === "flow" ? "validation_prepared" : "save_draft_prepared",
        });
      } else {
        const rawIssues = Array.isArray(complete?.issues)
          ? complete.issues
          : Array.isArray(preview?.issues)
            ? preview.issues
            : [];
        const safeIssues = rawIssues.map((entry) => {
          if (!isTypedRecord(entry)) return { message: redactCredentialText(String(entry)) };
          return {
            ...(typeof entry.code === "string" ? { code: entry.code } : {}),
            ...(typeof entry.path === "string" ? { path: entry.path } : {}),
            ...(typeof entry.severity === "string" ? { severity: entry.severity } : {}),
            ...(typeof entry.message === "string"
              ? { message: redactCredentialText(entry.message) }
              : {}),
          };
        });
        const rawErr = isTypedRecord(result.report.error) ? result.report.error : null;
        const safeError = rawErr
          ? {
              ...(typeof rawErr.category === "string" ? { category: rawErr.category } : {}),
              ...(typeof rawErr.code === "string" ? { code: rawErr.code } : {}),
              ...(typeof rawErr.message === "string"
                ? { message: redactCredentialText(rawErr.message) }
                : {}),
            }
          : null;
        failures.push({
          row_index: index,
          id: inner.id,
          version: inner.version,
          type: detected,
          table: DATASET_TABLES[detected] ?? null,
          status: "failed",
          code: "cli_v4_validation_failed",
          issues: safeIssues,
          error: safeError,
        });
      }
    });
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }

  const failedIdentities = new Set(
    failures.map(
      (item) => `${String(item.type ?? "")}:${String(item.id ?? "")}@${String(item.version ?? "")}`,
    ),
  );
  const cleanPrepared = prepared.filter(
    (item) =>
      !failedIdentities.has(
        `${String(item.type ?? "")}:${String(item.id ?? "")}@${String(item.version ?? "")}`,
      ),
  );
  const targetUserId = parsed.values.get("--target-user-id") ?? null;
  const status = failures.length === 0 ? "completed" : "failed";
  const exitCode = failures.length === 0 ? 0 : 1;

  if (requestedType === "flow") {
    const reportPath = path.join(
      outDir,
      "flows_tidas_sdk_plus_classification_mcp_sync_report.json",
    );
    const successPath = path.join(outDir, "success-list.json");
    const failurePath = path.join(outDir, "remote-failed.jsonl");
    writeTypedJsonFile(successPath, cleanPrepared);
    writeTypedJsonLinesFile(failurePath, failures);
    const report: TypedCliJsonRecord = {
      schema: TYPED_CLI_V4_DRY_RUN_SCHEMA,
      schema_version: 1,
      status,
      mode: "dry_run",
      dry_run: true,
      commit: false,
      requested_type: "flow",
      input_path: inputPath,
      rows_file: inputPath,
      input_sha256: inputSha256,
      ...(targetUserId ? { target_user_id_override: targetUserId } : {}),
      counts: {
        selected: rows.length,
        prepared: cleanPrepared.length,
        executed: 0,
        failed: failures.length,
      },
      files: {
        report: reportPath,
        success_list: successPath,
        remote_failed: failurePath,
      },
    };
    writeTypedJsonFile(reportPath, report);
    return {
      stage,
      exit_code: exitCode,
      report,
      report_file: reportPath,
      status,
      command: cli!.command,
      args: [...cli!.args, "dataset", "flow", "validate"],
      stderr: "",
    };
  }

  const outputSubdir =
    requestedType === "process"
      ? "save-draft-rpc"
      : requestedType === "lifecyclemodel"
        ? "save-draft-bundle"
        : "dataset-save-draft";
  const stageDir = path.join(outDir, "outputs", outputSubdir);
  const progressPath = path.join(stageDir, "progress.jsonl");
  const failuresPath = path.join(stageDir, "failures.jsonl");
  const summaryPath = path.join(stageDir, "summary.json");
  writeTypedJsonLinesFile(progressPath, cleanPrepared);
  writeTypedJsonLinesFile(failuresPath, failures);
  const report: TypedCliJsonRecord = {
    schema: TYPED_CLI_V4_DRY_RUN_SCHEMA,
    schema_version: 1,
    status,
    mode: "dry_run",
    dry_run: true,
    commit: false,
    requested_type: requestedType,
    input_path: inputPath,
    rows_file: inputPath,
    input_sha256: inputSha256,
    ...(requestedType === "process" || referenceFacts.length > 0
      ? { reference_files: referenceFacts }
      : {}),
    counts: {
      selected: rows.length,
      prepared: cleanPrepared.length,
      executed: 0,
      failed: failures.length,
    },
    files: {
      progress_jsonl: progressPath,
      failures_jsonl: failuresPath,
      summary_json: summaryPath,
    },
  };
  writeTypedJsonFile(summaryPath, report);
  const reportedType = [...invokedTypes][0] ?? cliTypeForValidation(requestedType) ?? "contact";
  return {
    stage,
    exit_code: exitCode,
    report,
    report_file: summaryPath,
    status,
    command: cli!.command,
    args: [...cli!.args, "dataset", reportedType, "validate"],
    stderr: "",
  };
}
