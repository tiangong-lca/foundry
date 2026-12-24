import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  FAILURE_SCHEMA,
  MAX_CHILD_OUTPUT_BYTES,
  fail,
  isRecord,
  readRegularFile,
  token,
  type ArtifactFact,
  type JsonRecord,
} from "./production-contact-draft-runtime.ts";

const SAFE_CLI_DIAGNOSTIC_CODES = new Set([
  "WRITE_READBACK_PENDING",
  "WRITE_READBACK_MISMATCH",
  "WRITE_DISPATCH_FAILED",
  "WRITE_SERVICE_REJECTED",
  "JOURNAL_UPDATE_UNAVAILABLE",
]);

export function safeChildDiagnosticCode(stdout: string): string | null {
  if (!stdout.trim() || Buffer.byteLength(stdout, "utf8") > MAX_CHILD_OUTPUT_BYTES) return null;
  try {
    const value = JSON.parse(stdout);
    const diag =
      isRecord(value) && isRecord(value.data) && isRecord(value.data.diagnostic)
        ? value.data.diagnostic
        : null;
    const code = diag ? token(diag.code) : null;
    return code && SAFE_CLI_DIAGNOSTIC_CODES.has(code) ? code : null;
  } catch {
    return null;
  }
}

export function writePrivateFile(filePath: string, text: string, mode = 0o600): void {
  const descriptor = openSync(filePath, "wx", mode);
  try {
    writeFileSync(descriptor, text, { encoding: "utf8" });
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  if (process.platform !== "win32") chmodSync(filePath, mode);
}

export function writePrivateJson(filePath: string, value: unknown, mode = 0o600): void {
  writePrivateFile(filePath, `${JSON.stringify(value, null, 2)}\n`, mode);
}

export function fileFactFromBytes(
  filePath: string,
  relativeTo: string,
  bytes: Buffer,
): ArtifactFact {
  return {
    path: path.relative(relativeTo, filePath).replaceAll("\\", "/"),
    bytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function fileFact(filePath: string, relativeTo: string): ArtifactFact {
  return fileFactFromBytes(filePath, relativeTo, readRegularFile(filePath));
}

export function readDiskJsonArtifact(
  reportPath: string,
  stage: string,
): { value: JsonRecord; fact: ArtifactFact; bytes: Buffer } {
  if (!existsSync(reportPath)) {
    return fail(`CLI disk report is missing at ${stage}.`, "CASE_DISK_REPORT_MISSING");
  }
  const bytes = readRegularFile(reportPath);
  let diskReport: unknown;
  try {
    diskReport = JSON.parse(bytes.toString("utf8"));
  } catch {
    return fail(`CLI disk report is invalid at ${stage}.`, "CASE_DISK_REPORT_INVALID");
  }
  if (!isRecord(diskReport)) {
    return fail(`CLI disk report is invalid at ${stage}.`, "CASE_DISK_REPORT_INVALID");
  }
  return {
    value: diskReport,
    fact: fileFactFromBytes(reportPath, path.dirname(path.dirname(reportPath)), bytes),
    bytes,
  };
}

export function artifactInventory(root: string): ArtifactFact[] {
  const facts: ArtifactFact[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(entryPath);
      else if (
        entry.isFile() &&
        !["case-manifest.json", "case-failure.json"].includes(entry.name)
      ) {
        facts.push(fileFact(entryPath, root));
      }
    }
  };
  visit(root);
  return facts.sort((left, right) =>
    Buffer.compare(Buffer.from(left.path, "utf8"), Buffer.from(right.path, "utf8")),
  );
}

export function writeFailure(
  outDir: string,
  input: {
    stage: string;
    code: string;
    diagnosticCode?: string | null;
    childDiagnosticCode?: string | null;
    mutationDispatchCount: number;
    contactId: string | null;
    runtimeCleanupErrorCode: string | null;
    redactionErrorCode: string | null;
    secretMaterialDetected: boolean;
  },
): void {
  if (!existsSync(outDir) || existsSync(path.join(outDir, "case-failure.json"))) return;
  writePrivateJson(path.join(outDir, "case-failure.json"), {
    schema: FAILURE_SCHEMA,
    status: "failed",
    stage: input.stage,
    error_code: input.code,
    ...(input.diagnosticCode && input.diagnosticCode !== input.code
      ? { diagnostic_code: input.diagnosticCode }
      : {}),
    ...(input.childDiagnosticCode ? { child_diagnostic_code: input.childDiagnosticCode } : {}),
    mutation_dispatch_count: input.mutationDispatchCount,
    contact_id: input.contactId,
    runtime_cleanup_error_code: input.runtimeCleanupErrorCode,
    redaction_error_code: input.redactionErrorCode,
    secret_material_detected: input.secretMaterialDetected,
    automatic_retry_performed: false,
  });
}

export const SAFE_CLI_ERROR_CODES = new Set([
  "UNKNOWN_COMMAND",
  "CAPABILITY_UNSUPPORTED",
  "ARGUMENTS_INVALID",
  "IDENTITY_INVALID",
  "IDENTITY_MISMATCH",
  "IDENTITY_BINDING_MISMATCH",
  "DATASET_NOT_FOUND",
  "CREATE_CONFLICT",
  "SAVE_CONFLICT",
  "REQUEST_CONFLICT",
  "VALIDATION_REQUIRED",
  "REFERENCE_CHECK_FAILED",
  "WRITE_OUTCOME_UNKNOWN",
  "DATASET_WRITE_FAILED",
  "SUPABASE_OAUTH_LOGIN_REQUIRED",
  "AUTH_ACCOUNT_MISMATCH",
  "AUTH_IDENTITY_FAILED",
  "AUTH_SESSION_EXPIRED",
  "AUTH_PROJECT_MISMATCH",
]);

import {
  containsSecretMaterial,
  redactCredentialText,
} from "../lib/finalize-owners/secret-redaction.ts";
export { containsSecretMaterial, redactCredentialText };

export function hasSecretInTree(root: string, secrets: string[]): boolean {
  if (!existsSync(root)) return false;
  const visit = (directory: string): boolean => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (visit(entryPath)) return true;
      } else if (
        entry.isFile() &&
        containsSecretMaterial(readFileSync(entryPath, "utf8"), secrets)
      ) {
        return true;
      }
    }
    return false;
  };
  return visit(root);
}

export function redactSecretsInTree(root: string, secrets: string[]): string[] {
  if (!existsSync(root)) return [];
  const changedPaths: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(entryPath);
      else if (entry.isFile()) {
        const text = readFileSync(entryPath).toString("utf8");
        const redacted = redactCredentialText(text, secrets);
        if (redacted !== text) {
          if (process.platform !== "win32") chmodSync(entryPath, 0o600);
          const fd = openSync(entryPath, "w", 0o600);
          try {
            writeFileSync(fd, redacted, { encoding: "utf8" });
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
          if (process.platform !== "win32") chmodSync(entryPath, 0o600);
          changedPaths.push(entryPath);
        }
      }
    }
  };
  visit(root);
  return changedPaths.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

export function cliContentDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function parseSingleJsonLine(stdout: string, stage: string): JsonRecord {
  if (Buffer.byteLength(stdout, "utf8") > MAX_CHILD_OUTPUT_BYTES) {
    return fail(`CLI output exceeded the limit at ${stage}.`, "CASE_CHILD_OUTPUT_TOO_LARGE");
  }
  const lines = stdout.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  if (lines.length !== 1 || !lines[0]) {
    return fail(`CLI did not emit one JSON line at ${stage}.`, "CASE_CHILD_STDOUT_INVALID");
  }
  try {
    const value = JSON.parse(lines[0]);
    if (!isRecord(value)) throw new Error("not an object");
    return value;
  } catch {
    return fail(`CLI emitted invalid JSON at ${stage}.`, "CASE_CHILD_STDOUT_INVALID");
  }
}

function extractSafeErrorCode(stream: string): string | null {
  if (!stream.trim()) return null;
  if (Buffer.byteLength(stream, "utf8") > MAX_CHILD_OUTPUT_BYTES) {
    return "CASE_CHILD_OUTPUT_TOO_LARGE";
  }
  try {
    const value = JSON.parse(stream);
    const code = isRecord(value) && isRecord(value.error) ? token(value.error.code) : null;
    return code && SAFE_CLI_ERROR_CODES.has(code) ? code : null;
  } catch {
    return null;
  }
}

export function safeChildCode(stdout: string, stderr = ""): string {
  return extractSafeErrorCode(stdout) ?? extractSafeErrorCode(stderr) ?? "CASE_CHILD_FAILED";
}

export function signalExitCode(signal: NodeJS.Signals): number {
  const signalNumber = osConstants.signals[signal];
  return typeof signalNumber === "number" ? 128 + signalNumber : 1;
}

export function renderProductionContactDraftHelp(): string {
  return `Usage:
  pnpm case:production:contact-draft -- --env-file <ignored-.env> --expected-project-ref <ref> --expected-user-id <uuid> --out-dir <new-private-dir>

This explicit case runs offline validation, bounded production reads, one owner-draft contact write,
and an exact owner/state/payload readback. It is POSIX-only, requires an owner-private env file plus
a repository-local git-ignored output without symlink parents, is not part of ordinary CI, and never retries a write.`;
}

export function isDirectEntryModule(importMetaUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  let invokedPath = path.resolve(argv1);
  let modulePath = fileURLToPath(importMetaUrl);
  try {
    invokedPath = realpathSync(invokedPath);
  } catch {
    // A missing invoked path cannot be the loaded module.
  }
  try {
    modulePath = realpathSync(modulePath);
  } catch {
    // Keep the canonical URL path when a test virtualizes the module.
  }
  return pathToFileURL(invokedPath).href === pathToFileURL(modulePath).href;
}

export type OwnershipContactRef = {
  id: string;
  version: string;
};

export function contactPayload(
  id: string,
  now: Date,
  ownershipContact: OwnershipContactRef = { id, version: "00.00.001" },
): JsonRecord {
  const name = `TianGong LCA production TDD contact ${id.slice(0, 8)}`;
  const localized = { "@xml:lang": "en", "#text": name };
  const dataSetFormatReference = {
    "@type": "source data set",
    "@refObjectId": "a97a0155-0234-4b87-b4ce-a45da52f2a40",
    "@version": "03.00.003",
    "@uri": "../sources/a97a0155-0234-4b87-b4ce-a45da52f2a40_03.00.003.xml",
    "common:shortDescription": { "@xml:lang": "en", "#text": "ILCD format" },
  };
  const ownerLabel =
    ownershipContact.id === id
      ? localized
      : {
          "@xml:lang": "en",
          "#text": `Verified ownership contact ${ownershipContact.id.slice(0, 8)}`,
        };
  const ownershipReference = {
    "@type": "contact data set",
    "@refObjectId": ownershipContact.id,
    "@version": ownershipContact.version,
    "@uri": `../contacts/${ownershipContact.id}_${ownershipContact.version}.xml`,
    "common:shortDescription": ownerLabel,
  };
  return {
    contactDataSet: {
      "@version": "1.1",
      "@xmlns": "http://lca.jrc.it/ILCD/Contact",
      "@xmlns:common": "http://lca.jrc.it/ILCD/Common",
      "@xmlns:xsi": "http://www.w3.org/2001/XMLSchema-instance",
      "@xsi:schemaLocation": "http://lca.jrc.it/ILCD/Contact ../../schemas/ILCD_ContactDataSet.xsd",
      contactInformation: {
        dataSetInformation: {
          "common:UUID": id,
          "common:shortName": localized,
          "common:name": localized,
          classificationInformation: {
            "common:classification": {
              "common:class": [
                { "@level": "0", "@classId": "2", "#text": "Organisations" },
                { "@level": "1", "@classId": "2.4", "#text": "Other organisations" },
              ],
            },
          },
          centralContactPoint: localized,
          contactDescriptionOrComment: {
            "@xml:lang": "en",
            "#text":
              "Isolated, unreviewed and unpublished production-account draft created by the Foundry TDD case.",
          },
        },
      },
      administrativeInformation: {
        dataEntryBy: {
          "common:timeStamp": now.toISOString(),
          "common:referenceToDataSetFormat": dataSetFormatReference,
        },
        publicationAndOwnership: {
          "common:dataSetVersion": "00.00.001",
          "common:permanentDataSetURI": `https://lcdn.tiangong.earth/datasetdetail/contact.xhtml?uuid=${id}&version=00.00.001`,
          "common:referenceToOwnershipOfDataSet": ownershipReference,
        },
      },
    },
  };
}
