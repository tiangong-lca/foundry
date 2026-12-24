import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FoundryCommandSpec } from "@tiangong-lca/cli/command-spec";
import { detectDatasetType } from "../import-curation/internal/dataset-payload.ts";
import { readRows } from "../import-curation/internal/runtime-io.ts";
import {
  isEmptyDeclaredBlockersFile,
  parseHttpOrigin,
  unwrapStrictDatasetRow,
} from "../import-curation/internal/workflow-evidence-primitives.ts";
import { canonicalPayloadSha256, type IntendedRoot } from "../post-write-root-proof.ts";
import {
  DATASET_TABLES,
  EXPECTED_ROOT_KEY_BY_CLI_TYPE,
  cliContentDigest,
  isCanonicalCliToken,
  isTypedRecord,
  resolveAuthoritativeExpectedOrigin,
  validateTypedV4MutationEnvelope,
} from "./typed-cli-v4-envelope.ts";
import {
  handoffCommitCandidatesForSpec,
  isSingleFileFresh,
  validateStrictCommitReportBasics,
  type VerifyReportSnapshot,
} from "./handoff-report-freshness.ts";
import { resolveEffectiveCommandCwd } from "./typed-cli-v4-guard.ts";
import { safeRealpath } from "./typed-cli-v4-bin-locate.ts";

export { isCanonicalCliToken };

export const TYPED_WRITABLE_CLI_TYPES = new Set(["contact", "source", "flow", "process", "model"]);

export const TYPED_COMMIT_VALUE_FLAGS = new Set(["--input"]);
export const TYPED_COMMIT_BOOL_FLAGS = new Set(["--json"]);
export const TYPED_GET_VALUE_FLAGS = new Set(["--id", "--version"]);
export const TYPED_GET_BOOL_FLAGS = new Set(["--json"]);

const TYPED_CREATE_REQUEST_KEYS = new Set([
  "id",
  "version",
  "content",
  "requestId",
  "expectedActor",
  "expectedEnvironment",
]);
const TYPED_SAVE_REQUEST_KEYS = new Set([...TYPED_CREATE_REQUEST_KEYS, "expectedContent"]);

export function cliTypeToDetectedType(cliType: string): string {
  return cliType === "model" ? "lifecyclemodel" : cliType;
}

export function extractOptionValues(
  argv: readonly string[],
  flags: readonly string[],
): string[] | null {
  const flagSet = new Set(flags);
  const values: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (flagSet.has(token)) {
      const next = argv[i + 1];
      if (!next || next.startsWith("-") || !isCanonicalCliToken(next)) return null;
      values.push(next);
      i += 1;
      continue;
    }
    const eq = token.indexOf("=");
    if (eq > 0 && flagSet.has(token.slice(0, eq))) {
      const value = token.slice(eq + 1);
      if (!value || value.startsWith("-") || !isCanonicalCliToken(value)) return null;
      values.push(value);
    }
  }
  return values;
}

export function parseStrictTypedFlags(
  tailArgv: readonly string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): { values: Map<string, string[]>; bools: Set<string> } | null {
  const values = new Map<string, string[]>();
  const bools = new Set<string>();
  for (let i = 0; i < tailArgv.length; i += 1) {
    const token = tailArgv[i];
    if (!token.startsWith("-")) return null;
    if (boolFlags.has(token)) {
      bools.add(token);
      continue;
    }
    if (valueFlags.has(token)) {
      const next = tailArgv[i + 1];
      if (!next || next.startsWith("-") || !isCanonicalCliToken(next)) return null;
      const list = values.get(token) ?? [];
      list.push(next);
      values.set(token, list);
      i += 1;
      continue;
    }
    const eq = token.indexOf("=");
    if (eq > 0 && valueFlags.has(token.slice(0, eq))) {
      const flag = token.slice(0, eq);
      const val = token.slice(eq + 1);
      if (!val || val.startsWith("-") || !isCanonicalCliToken(val)) return null;
      const list = values.get(flag) ?? [];
      list.push(val);
      values.set(flag, list);
      continue;
    }
    return null;
  }
  return { values, bools };
}

export function loadValidatedTypedRequest(input: {
  requestPath: string;
  expectedArtifact?: { bytes: number; sha256: string } | null;
  action: string;
  cliType: string;
  expectedRow: { id: string; version: string; payloadSha256: string };
  expectedUser: string | null;
  expectedOrigin: string | null;
  requireAuthoritativeOriginAndActor: boolean;
}):
  | { ok: true; actor: string; environment: string; requestId: string; contentDigest: string }
  | { ok: false } {
  if (!fs.existsSync(input.requestPath) || !fs.statSync(input.requestPath).isFile()) {
    return { ok: false };
  }
  let parsed: unknown;
  try {
    const rawBytes = fs.readFileSync(input.requestPath);
    if (input.expectedArtifact) {
      const actualSha = createHash("sha256").update(rawBytes).digest("hex");
      if (
        rawBytes.byteLength !== input.expectedArtifact.bytes ||
        actualSha !== input.expectedArtifact.sha256
      ) {
        return { ok: false };
      }
    }
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch {
    return { ok: false };
  }
  if (!isTypedRecord(parsed)) return { ok: false };
  const allowedKeys = input.action === "save" ? TYPED_SAVE_REQUEST_KEYS : TYPED_CREATE_REQUEST_KEYS;
  if (Object.keys(parsed).some((key) => !allowedKeys.has(key))) return { ok: false };
  const id = typeof parsed.id === "string" ? parsed.id.trim() : "";
  const version = typeof parsed.version === "string" ? parsed.version.trim() : "";
  const requestId = typeof parsed.requestId === "string" ? parsed.requestId.trim() : "";
  const actor = typeof parsed.expectedActor === "string" ? parsed.expectedActor.trim() : "";
  const envOrigin = parseHttpOrigin(parsed.expectedEnvironment);
  const expectedRootKey = EXPECTED_ROOT_KEY_BY_CLI_TYPE[input.cliType] ?? "";
  const detectedExpected = cliTypeToDetectedType(input.cliType);
  if (
    id !== input.expectedRow.id ||
    version !== input.expectedRow.version ||
    !requestId ||
    !actor ||
    !envOrigin ||
    !expectedRootKey ||
    !isTypedRecord(parsed.content) ||
    !isTypedRecord(parsed.content[expectedRootKey]) ||
    canonicalPayloadSha256(parsed.content) !== input.expectedRow.payloadSha256
  ) {
    return { ok: false };
  }
  const strictContent = unwrapStrictDatasetRow(parsed.content, detectedExpected);
  if (
    !strictContent.ok ||
    strictContent.id !== input.expectedRow.id ||
    strictContent.version !== input.expectedRow.version
  ) {
    return { ok: false };
  }
  if (input.requireAuthoritativeOriginAndActor && (!input.expectedUser || !input.expectedOrigin)) {
    return { ok: false };
  }
  if (input.expectedUser && actor !== input.expectedUser) return { ok: false };
  if (input.expectedOrigin && envOrigin !== input.expectedOrigin) return { ok: false };
  if (input.action === "save") {
    if (
      !isTypedRecord(parsed.expectedContent) ||
      !isTypedRecord(parsed.expectedContent[expectedRootKey])
    ) {
      return { ok: false };
    }
    const strictBefore = unwrapStrictDatasetRow(parsed.expectedContent, detectedExpected);
    if (
      !strictBefore.ok ||
      strictBefore.id !== input.expectedRow.id ||
      strictBefore.version !== input.expectedRow.version
    ) {
      return { ok: false };
    }
  }
  return {
    ok: true,
    actor,
    environment: envOrigin,
    requestId,
    contentDigest: cliContentDigest(parsed.content),
  };
}

export function resolvePrimaryArtifactFile(
  spec: FoundryCommandSpec,
  resolveArtifactPath: (artifactPath: string) => string | null,
): { filePath: string; expectedSha256: string } | null {
  const primary =
    spec.binding.artifacts.find((a) => a.role === "final_rows") ??
    spec.binding.artifacts.find((a) => a.role === "scope_rows");
  if (!primary) return null;
  const resolved = resolveArtifactPath(primary.path);
  return resolved ? { filePath: path.resolve(resolved), expectedSha256: primary.sha256 } : null;
}

export function loadIntendedRootsFromFile(
  filePath: string,
  expectedSha256: string,
  expectedDatasetType = "",
): { ok: true; inputSha256: string; intended: IntendedRoot[] } | { ok: false; error: string } {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return { ok: false, error: "Bound rows artifact is missing for verify readback proof." };
  }
  const raw = fs.readFileSync(filePath);
  const inputSha256 = createHash("sha256").update(raw).digest("hex");
  if (inputSha256 !== expectedSha256) {
    return { ok: false, error: "Bound rows artifact SHA-256 drifted during verify readback." };
  }
  let rows: unknown[];
  try {
    rows = readRows(filePath, () => raw.toString("utf8"));
  } catch {
    return { ok: false, error: "Bound rows artifact could not be parsed as TIDAS rows." };
  }
  if (rows.length === 0) return { ok: false, error: "Bound rows artifact is empty." };
  const intended: IntendedRoot[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const strict = unwrapStrictDatasetRow(rows[i], expectedDatasetType);
    const detected = strict.ok ? (detectDatasetType(strict.payload) ?? "") : "";
    const table = DATASET_TABLES[detected] ?? "";
    if (!strict.ok || !strict.id || !strict.version || !table) {
      return { ok: false, error: `Bound row ${i} lacks strict canonical dataset identity.` };
    }
    intended.push({
      rowIndex: i,
      table,
      id: strict.id,
      version: strict.version,
      payloadSha256: canonicalPayloadSha256(strict.payload),
    });
  }
  return { ok: true, inputSha256, intended };
}

export function verifyReadyScopeCommitStageResult(input: {
  spec: FoundryCommandSpec;
  cwd: string;
  env: NodeJS.ProcessEnv;
  resolveArtifactPath: (artifactPath: string) => string | null;
  stdout: string;
  preRunSnapshot?: VerifyReportSnapshot | null;
  allowUnrecognizedScopeCommands?: boolean;
  expectedScope?: { datasetType: string; id: string; version?: string | null } | null;
  expectedStateCode?: number | null;
}): { ok: true } | { ok: false; error: string } {
  const dsIdx = input.spec.argv.indexOf("dataset");
  const cliType = dsIdx >= 0 ? (input.spec.argv[dsIdx + 1] ?? "") : "";
  const action = dsIdx >= 0 ? (input.spec.argv[dsIdx + 2] ?? "") : "";
  const isTypedCommit =
    TYPED_WRITABLE_CLI_TYPES.has(cliType) && (action === "create" || action === "save");
  const expectedDatasetType = isTypedCommit
    ? cliTypeToDetectedType(cliType)
    : input.expectedScope?.datasetType
      ? cliTypeToDetectedType(input.expectedScope.datasetType)
      : "";
  if (!isTypedCommit) {
    const trimmed = input.stdout.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const out = JSON.parse(trimmed);
        if (isTypedRecord(out)) {
          const outCounts = isTypedRecord(out.counts) ? out.counts : null;
          if (
            out.ok === false ||
            out.status === "failed" ||
            out.status === "blocked" ||
            (typeof outCounts?.failed === "number" && outCounts.failed > 0) ||
            (typeof outCounts?.failure_count === "number" && outCounts.failure_count > 0)
          ) {
            return { ok: false, error: "Commit stage stdout reported failure." };
          }
        }
      } catch {
        // non-JSON stdout checked via fresh commit report below
      }
    }
    const candidates = handoffCommitCandidatesForSpec(
      input.spec,
      (v) => (typeof v === "string" && v.trim() ? path.resolve(input.cwd, v) : null),
      (...parts) => path.join(...parts),
      { cwd: input.cwd, repoRoot: input.cwd, env: input.env },
    );
    if (candidates.length === 0) {
      return input.allowUnrecognizedScopeCommands
        ? { ok: true }
        : { ok: false, error: "Retained commit command lacks a resolvable commit report target." };
    }
    const primary = resolvePrimaryArtifactFile(input.spec, input.resolveArtifactPath);
    if (!primary) return { ok: false, error: "Retained commit lacks bound final_rows artifact." };
    const loaded = loadIntendedRootsFromFile(
      primary.filePath,
      primary.expectedSha256,
      expectedDatasetType,
    );
    if (!loaded.ok) return loaded;
    const preSnaps = new Map(
      (input.preRunSnapshot?.commitCandidates ?? []).map((s) => [s.filePath, s]),
    );
    const freshPath = candidates.find((c) => isSingleFileFresh(c, preSnaps.get(c) ?? null));
    if (!freshPath) {
      return { ok: false, error: "Retained commit did not emit a fresh commit report." };
    }
    let commitReport: unknown;
    try {
      commitReport = JSON.parse(fs.readFileSync(freshPath, "utf8"));
    } catch {
      return { ok: false, error: "Retained commit report is not valid JSON." };
    }
    if (!isTypedRecord(commitReport)) {
      return { ok: false, error: "Retained commit report must be a JSON object." };
    }
    const verifiedU = (input.env.FOUNDRY_VERIFIED_USER_ID ?? "").trim();
    return validateStrictCommitReportBasics({
      report: commitReport,
      expectedInputPath: primary.filePath,
      expectedInputSha256: loaded.inputSha256,
      expectedRows: loaded.intended.length,
      intendedRoots: loaded.intended,
      expectedUserId: verifiedU || null,
      expectedStateCode: input.expectedStateCode ?? 0,
      isFlow: input.spec.argv.includes("publish-version"),
      cwd: input.cwd,
      resolvePath: (v) =>
        typeof v === "string" && v.trim()
          ? (input.resolveArtifactPath(v) ?? path.resolve(input.cwd, v))
          : null,
      isEmptyFailureFile: (p) => isEmptyDeclaredBlockersFile(path.dirname(p), p),
    });
  }

  const primary = resolvePrimaryArtifactFile(input.spec, input.resolveArtifactPath);
  if (!primary) return { ok: false, error: "Typed commit lacks bound final_rows artifact." };
  const loaded = loadIntendedRootsFromFile(
    primary.filePath,
    primary.expectedSha256,
    expectedDatasetType,
  );
  if (!loaded.ok || loaded.intended.length !== 1) {
    return { ok: false, error: "Typed commit requires one canonical bound row." };
  }
  const row = loaded.intended[0];
  const effectiveCwd =
    resolveEffectiveCommandCwd([input.spec.executable, ...input.spec.argv], input.cwd) ?? input.cwd;
  const reqArtifacts = input.spec.binding.artifacts.filter((a) => a.role === "typed_write_request");
  const commitFlags = parseStrictTypedFlags(
    input.spec.argv.slice(dsIdx + 3),
    TYPED_COMMIT_VALUE_FLAGS,
    TYPED_COMMIT_BOOL_FLAGS,
  );
  const inputPaths = commitFlags?.values.get("--input") ?? [];
  const boundReqArtifact = reqArtifacts.length === 1 ? reqArtifacts[0] : null;
  const boundReqAbs =
    boundReqArtifact &&
    isCanonicalCliToken(boundReqArtifact.path) &&
    !boundReqArtifact.path.startsWith("-") &&
    path.basename(boundReqArtifact.path) !== "-"
      ? input.resolveArtifactPath(boundReqArtifact.path)
      : null;
  const verifiedU = (input.env.FOUNDRY_VERIFIED_USER_ID ?? "").trim();
  const targetU = (input.env.FOUNDRY_TARGET_USER_ID ?? "").trim();
  const originRes = resolveAuthoritativeExpectedOrigin({
    verifiedProjectRef: input.env.FOUNDRY_VERIFIED_PROJECT_REF,
    apiBaseUrl: input.env.TIANGONG_LCA_API_BASE_URL,
  });
  const cliInputAbs = inputPaths.length === 1 ? path.resolve(effectiveCwd, inputPaths[0]) : null;
  const cliInputReal = cliInputAbs ? safeRealpath(cliInputAbs) : null;
  const boundReqReal = boundReqAbs ? safeRealpath(boundReqAbs) : null;
  if (
    !commitFlags ||
    !commitFlags.bools.has("--json") ||
    inputPaths.length !== 1 ||
    !boundReqArtifact ||
    !boundReqAbs ||
    !cliInputAbs ||
    !cliInputReal ||
    !boundReqReal ||
    cliInputAbs !== path.resolve(boundReqAbs) ||
    cliInputReal !== boundReqReal ||
    !verifiedU ||
    !originRes.verifiedOrigin ||
    (targetU && targetU !== verifiedU) ||
    originRes.conflicts.length > 0
  ) {
    return {
      ok: false,
      error:
        "Typed commit command lacks strict flags, bound request artifact, or verified session.",
    };
  }
  const reqCheck = loadValidatedTypedRequest({
    requestPath: boundReqReal,
    expectedArtifact: { bytes: boundReqArtifact.bytes, sha256: boundReqArtifact.sha256 },
    action,
    cliType,
    expectedRow: { id: row.id, version: row.version, payloadSha256: row.payloadSha256 },
    expectedUser: verifiedU,
    expectedOrigin: originRes.origin,
    requireAuthoritativeOriginAndActor: true,
  });
  if (!reqCheck.ok) {
    return { ok: false, error: "Typed commit bound request failed contract validation." };
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(input.stdout.trim());
  } catch {
    parsed = null;
  }
  const validation = validateTypedV4MutationEnvelope(parsed, {
    cliType,
    action,
    expectedId: row.id,
    expectedVersion: row.version,
    expectedUserId: reqCheck.actor,
    expectedOrigin: reqCheck.environment,
    expectedRequestId: reqCheck.requestId,
    expectedContentDigest: reqCheck.contentDigest,
  });
  if (!validation.ok) {
    return {
      ok: false,
      error:
        "Typed commit acknowledgement envelope failed exact dataset_written, actor, requestId, digest, or readback proof.",
    };
  }
  return { ok: true };
}
