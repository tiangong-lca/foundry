import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseFoundryCommandSpec, type FoundryCommandSpec } from "@tiangong-lca/cli/command-spec";
import { strictNonNegativeInt } from "../import-curation/internal/workflow-evidence-primitives.ts";
import { DATASET_TABLES, isTypedRecord, type TypedCliJsonRecord } from "./typed-cli-v4-envelope.ts";

const SHA256_HEX_RE = /^[a-f0-9]{64}$/iu;

export const ALLOWED_COMMIT_ROW_SUCCESS_STATUSES = new Set([
  "ok",
  "succeeded",
  "success",
  "completed",
  "committed",
  "created",
  "updated",
  "saved",
  "synced",
  "passed",
]);

export function isCommitRowEntryFailed(entry: unknown): boolean {
  if (!isTypedRecord(entry)) return true;
  if (entry.ok === false) return true;
  const status = String(entry.status ?? "")
    .trim()
    .toLowerCase();
  if (!status) return entry.ok !== true;
  return !ALLOWED_COMMIT_ROW_SUCCESS_STATUSES.has(status);
}

const COMMIT_ID_ALIAS_KEYS = [
  "dataset_id",
  "id",
  "process_id",
  "flow_id",
  "contact_id",
  "source_id",
  "unitgroup_id",
  "flowproperty_id",
  "lifecyclemodel_id",
  "model_id",
] as const;

const COMMIT_VERSION_ALIAS_KEYS = [
  "dataset_version",
  "version",
  "process_version",
  "flow_version",
  "contact_version",
  "source_version",
  "unitgroup_version",
  "flowproperty_version",
  "lifecyclemodel_version",
  "model_version",
] as const;

export function isFlowPublishCommitContract(input: {
  datasetType?: string | null;
  handoffPlan?: Record<string, unknown> | null;
  isFlow?: boolean;
}): boolean {
  if (input.isFlow !== undefined) return input.isFlow;
  const cmds = isTypedRecord(input.handoffPlan?.commands) ? input.handoffPlan.commands : null;
  const commitCmd = isTypedRecord(cmds?.commit) ? cmds.commit : null;
  const argv = Array.isArray(commitCmd?.argv)
    ? commitCmd.argv.filter((t): t is string => typeof t === "string")
    : [];
  if (argv.length > 0) {
    const pos = extractPositionalVerbTokens(argv, 4);
    if (pos.includes("publish-version")) return true;
    if (pos.includes("save-draft")) return false;
  }
  return (
    String(input.datasetType ?? "")
      .trim()
      .toLowerCase() === "flow"
  );
}

export function hasStrictNonDryRunCommitProof(
  report: Record<string, unknown>,
  isFlowPublish: boolean,
): boolean {
  const explicit = isFlowPublish ? report.dry_run === false : report.commit === true;
  return (
    explicit &&
    (!Object.hasOwn(report, "commit") || report.commit === true) &&
    (!Object.hasOwn(report, "dry_run") || report.dry_run === false)
  );
}

export function extractStrictCommitRowIdentity(
  entry: TypedCliJsonRecord,
  intendedByKey: ReadonlyMap<string, { table?: string; id: string; version: string }>,
): string | null {
  const ids: string[] = [];
  for (const key of COMMIT_ID_ALIAS_KEYS) {
    if (!Object.hasOwn(entry, key) || entry[key] === undefined || entry[key] === null) continue;
    if (typeof entry[key] !== "string" || !entry[key].trim()) return null;
    ids.push(entry[key].trim());
  }
  const versions: string[] = [];
  for (const key of COMMIT_VERSION_ALIAS_KEYS) {
    if (!Object.hasOwn(entry, key) || entry[key] === undefined || entry[key] === null) continue;
    if (typeof entry[key] !== "string" || !entry[key].trim()) return null;
    versions.push(entry[key].trim());
  }
  if (ids.length === 0 || versions.length === 0) return null;
  if (new Set(ids).size !== 1 || new Set(versions).size !== 1) return null;
  const key = `${ids[0]}@@${versions[0]}`;
  const expected = intendedByKey.get(key);
  if (!expected) return null;

  if (Object.hasOwn(entry, "table") && entry.table !== undefined && entry.table !== null) {
    if (typeof entry.table !== "string" || !entry.table.trim()) return null;
    const rawTable = entry.table.trim().toLowerCase();
    if (expected.table && rawTable !== expected.table) return null;
  }
  const mappedTables: string[] = [];
  for (const typeKey of ["dataset_type", "type"] as const) {
    if (!Object.hasOwn(entry, typeKey) || entry[typeKey] === undefined || entry[typeKey] === null) {
      continue;
    }
    if (typeof entry[typeKey] !== "string" || !entry[typeKey].trim()) return null;
    const mapped = DATASET_TABLES[entry[typeKey].trim().toLowerCase()] ?? "";
    if (!mapped) return null;
    mappedTables.push(mapped);
  }
  if (new Set(mappedTables).size > 1) return null;
  if (mappedTables.length > 0 && expected.table && mappedTables[0] !== expected.table) return null;
  return key;
}

export function validateCommitRowListBijection(input: {
  list: readonly unknown[];
  expectedRows: number;
  intendedRoots?: ReadonlyArray<{ table?: string; id: string; version: string }>;
}):
  | {
      ok: true;
      succeededKeys: Set<string>;
      failedEntries: TypedCliJsonRecord[];
      failedKeys: Set<string>;
      hasIdentities: boolean;
    }
  | { ok: false; error: string } {
  const { list, expectedRows, intendedRoots = [] } = input;
  if (list.length !== expectedRows) {
    return { ok: false, error: `Commit row list length ${list.length} !== ${expectedRows}.` };
  }
  const checkIdentities = expectedRows > 0 && intendedRoots.length === expectedRows;
  const intendedByKey = new Map(intendedRoots.map((r) => [`${r.id}@@${r.version}`, r]));
  const seenKeys = new Set<string>();
  const succeededKeys = new Set<string>();
  const failedKeys = new Set<string>();
  const failedEntries: TypedCliJsonRecord[] = [];
  for (const entry of list) {
    if (!isTypedRecord(entry)) {
      return { ok: false, error: "Commit report rows/results contain a non-object entry." };
    }
    const failed = isCommitRowEntryFailed(entry);
    if (failed) failedEntries.push(entry);
    if (checkIdentities) {
      const key = extractStrictCommitRowIdentity(entry, intendedByKey);
      if (!key || seenKeys.has(key)) {
        return {
          ok: false,
          error:
            "Commit report rows/results do not form a strict table/type/identity 1:1 bijection with intended identities.",
        };
      }
      seenKeys.add(key);
      if (failed) failedKeys.add(key);
      else succeededKeys.add(key);
    }
  }
  if (checkIdentities && seenKeys.size !== expectedRows) {
    return {
      ok: false,
      error: "Commit report rows/results omit one or more intended dataset identities.",
    };
  }
  return { ok: true, succeededKeys, failedEntries, failedKeys, hasIdentities: checkIdentities };
}

export type BoundArtifactFact = { role: string; path: string; bytes: number; sha256: string };

export function hasFlag(argv: readonly string[], flags: readonly string[]): boolean {
  const set = new Set(flags);
  return argv.some((token) => set.has(token) || set.has(token.split("=", 1)[0]));
}

export function extractPositionalVerbTokens(argv: readonly string[], max = 3): string[] {
  const tokens: string[] = [];
  for (const token of argv) {
    if (token.startsWith("-")) continue;
    tokens.push(token);
    if (tokens.length >= max) break;
  }
  return tokens;
}

export function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parsePlanArtifactFact(
  value: unknown,
  expectedRole: string,
): BoundArtifactFact | null {
  if (!isTypedRecord(value)) return null;
  const role = asNonEmptyString(value.role);
  const artifactPath = asNonEmptyString(value.path);
  const bytes = strictNonNegativeInt(value.bytes);
  const sha256 = asNonEmptyString(value.sha256);
  if (
    role !== expectedRole ||
    !artifactPath ||
    bytes === null ||
    !sha256 ||
    !SHA256_HEX_RE.test(sha256)
  ) {
    return null;
  }
  return { role, path: artifactPath, bytes, sha256 };
}

export type AuthorizedReadyScopeRecord = {
  processId: string;
  processVersion: string;
  rewrittenProcessFile: string | null;
  handoffPlanPath: string | null;
};

export function createAuthorizedReadyScopeLookup(input: {
  resolution: Record<string, unknown>;
  requireVersionBinding: boolean;
  asText: (value: unknown) => string;
  ensureArray: <T>(value: T | readonly T[] | null | undefined) => T[];
  resolveArtifactPath: (artifactPath: string) => string | null;
  fileExists: (filePath: string | null | undefined) => boolean;
  readJsonLines: (filePath: string) => Record<string, unknown>[];
}): (processId: string, processVersion: string) => AuthorizedReadyScopeRecord | null {
  const { resolution, asText, ensureArray, resolveArtifactPath, fileExists, readJsonLines } = input;
  const readyIds = new Set(ensureArray(resolution.ready_scope_ids).map(asText).filter(Boolean));
  const blockedIds = new Set(ensureArray(resolution.blocked_scope_ids).map(asText).filter(Boolean));
  const files =
    resolution.files && typeof resolution.files === "object" && !Array.isArray(resolution.files)
      ? (resolution.files as Record<string, unknown>)
      : {};
  const readyDecl = asText(files.ready_scopes);
  const cpDecl = asText(files.scope_checkpoints);
  const contradicted = new Set<string>();
  const metaByKey = new Map<
    string,
    { rewrittenProcessFile: string | null; handoffPlanPath: string | null }
  >();
  const recordMeta = (key: string, row: Record<string, unknown>) => {
    const rw = asText(row.rewritten_process_file) || null;
    const hp = asText(row.handoff_plan || row.commit_handoff_plan) || null;
    const prev = metaByKey.get(key);
    if (!prev) {
      metaByKey.set(key, { rewrittenProcessFile: rw, handoffPlanPath: hp });
      return;
    }
    if (prev.rewrittenProcessFile && rw && prev.rewrittenProcessFile !== rw) contradicted.add(key);
    if (prev.handoffPlanPath && hp && prev.handoffPlanPath !== hp) contradicted.add(key);
    metaByKey.set(key, {
      rewrittenProcessFile: prev.rewrittenProcessFile ?? rw,
      handoffPlanPath: prev.handoffPlanPath ?? hp,
    });
  };
  const loadKeys = (decl: string, isCheckpoints: boolean): Set<string> | null => {
    const resolved = resolveArtifactPath(decl);
    if (!resolved || !fileExists(resolved)) return null;
    try {
      const keys = new Set<string>();
      const versionById = new Map<string, string>();
      for (const row of readJsonLines(resolved)) {
        const id = asText(row.process_id || row.id);
        const ver = asText(row.process_version || row.version);
        const state = asText(row.state || row.closure_status);
        if (!id || !ver) continue;
        const key = `${id}@@${ver}`;
        const priorVer = versionById.get(id);
        if (priorVer && priorVer !== ver) {
          contradicted.add(id);
          continue;
        }
        versionById.set(id, ver);
        if (isCheckpoints) {
          if (state === "ready") {
            keys.add(key);
            recordMeta(key, row);
          } else {
            contradicted.add(key);
          }
        } else if (state && state !== "ready") {
          contradicted.add(key);
          contradicted.add(id);
        } else {
          keys.add(key);
          recordMeta(key, row);
        }
      }
      return keys;
    } catch {
      return null;
    }
  };
  const readyKeys = readyDecl ? loadKeys(readyDecl, false) : null;
  const cpKeys = cpDecl ? loadKeys(cpDecl, true) : null;
  if ((readyDecl && !readyKeys) || (cpDecl && !cpKeys)) return () => null;
  if (!readyKeys && !cpKeys) {
    if (input.requireVersionBinding) return () => null;
    return (id, ver) =>
      id && ver && readyIds.has(id) && !blockedIds.has(id)
        ? { processId: id, processVersion: ver, rewrittenProcessFile: null, handoffPlanPath: null }
        : null;
  }
  return (id, ver) => {
    if (!id || !ver || !readyIds.has(id) || blockedIds.has(id)) return null;
    const key = `${id}@@${ver}`;
    if (contradicted.has(id) || contradicted.has(key)) return null;
    if (readyKeys && !readyKeys.has(key)) return null;
    if (cpKeys && !cpKeys.has(key)) return null;
    const meta = metaByKey.get(key);
    return {
      processId: id,
      processVersion: ver,
      rewrittenProcessFile: meta?.rewrittenProcessFile ?? null,
      handoffPlanPath: meta?.handoffPlanPath ?? null,
    };
  };
}

export function createAuthorizedReadyScopeMatcher(
  input: Parameters<typeof createAuthorizedReadyScopeLookup>[0],
): (processId: string, processVersion: string) => boolean {
  const lookup = createAuthorizedReadyScopeLookup(input);
  return (id, ver) => lookup(id, ver) !== null;
}

export function reconcileUpstreamFinalRowsArtifacts(input: {
  upstreams: ReadonlyArray<Record<string, unknown> | null | undefined>;
  finalRowsFile: string | null;
  finalRowsArtifact: { bytes: number; sha256: string } | null;
  asText: (value: unknown) => string;
  resolveRepoPath: (value: unknown) => string | null;
}): Record<string, unknown>[] {
  const blockers: Record<string, unknown>[] = [];
  if (!input.finalRowsFile || !input.finalRowsArtifact) return blockers;
  for (const upstream of input.upstreams) {
    if (!upstream || upstream.status !== "ready_for_remote_write") continue;
    const upArt = isTypedRecord(upstream.final_rows_artifact) ? upstream.final_rows_artifact : null;
    const upPath = input.resolveRepoPath(upArt?.path);
    const upSha = input.asText(upArt?.sha256);
    const upBytes = upArt?.bytes;
    if (
      !upArt ||
      !upPath ||
      path.resolve(upPath) !== path.resolve(input.finalRowsFile) ||
      upBytes !== input.finalRowsArtifact.bytes ||
      upSha !== input.finalRowsArtifact.sha256
    ) {
      blockers.push({
        code: "commit_handoff_rows_sha_mismatch",
        message:
          "Upstream finalize/mutation manifest must bind matching final_rows_artifact path, bytes, and SHA-256.",
      });
    }
  }
  return blockers;
}

function readJsonObject(filePath: string): TypedCliJsonRecord | null {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return isTypedRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseArtifactFact(value: unknown): { path: string; bytes: number; sha256: string } | null {
  if (!isTypedRecord(value)) return null;
  const p = typeof value.path === "string" ? value.path.trim() : "";
  const bytes =
    typeof value.bytes === "number" && Number.isSafeInteger(value.bytes) && value.bytes >= 0
      ? value.bytes
      : null;
  const sha = typeof value.sha256 === "string" ? value.sha256.trim().toLowerCase() : "";
  if (!p || bytes === null || !SHA256_HEX_RE.test(sha)) return null;
  return { path: p, bytes, sha256: sha };
}

function realPathOrResolve(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

export function resolveVerifiedReadyScopeHandoffPlan(input: {
  scopeHandoffPlanPath?: string | null;
  authorizedHandoffPlanPath?: string | null;
  authorizedRewrittenFile?: string | null;
  expectedDatasetType?: string | null;
  requireAuthorizedRewrittenFile?: boolean;
  commitSpec: FoundryCommandSpec;
  verifySpec: FoundryCommandSpec;
  resolveArtifactPath: (artifactPath: string) => string | null;
}): { ok: true; handoffPlan: TypedCliJsonRecord } | { ok: false; error: string } {
  const { resolveArtifactPath } = input;
  const scopeAbs = input.scopeHandoffPlanPath
    ? resolveArtifactPath(input.scopeHandoffPlanPath)
    : null;
  const authAbs = input.authorizedHandoffPlanPath
    ? resolveArtifactPath(input.authorizedHandoffPlanPath)
    : null;
  if (scopeAbs && authAbs && realPathOrResolve(scopeAbs) !== realPathOrResolve(authAbs)) {
    return {
      ok: false,
      error: "Scope handoff_plan conflicts with authoritative ready-scope handoff_plan.",
    };
  }
  const planPath = authAbs ?? scopeAbs;
  if (!planPath) {
    return {
      ok: false,
      error:
        "Production ready-scope commit requires an approved handoff_plan binding final rows, upstream finalize/manifest SHA, account, and both CommandSpec hashes.",
    };
  }
  const handoffPlan = readJsonObject(planPath);
  if (!handoffPlan || handoffPlan.status !== "ready_for_explicit_commit") {
    return {
      ok: false,
      error: "Scope handoff_plan is unreadable or not ready_for_explicit_commit.",
    };
  }

  const planRowsArt = parseArtifactFact(handoffPlan.final_rows_artifact);
  const specRowsArt = input.commitSpec.binding.artifacts.find((a) => a.role === "final_rows");
  if (!planRowsArt || !specRowsArt) {
    return {
      ok: false,
      error: "Scope handoff_plan or CommandSpec lacks final_rows_artifact binding.",
    };
  }
  const planRowsAbs = resolveArtifactPath(planRowsArt.path);
  const specRowsAbs = resolveArtifactPath(specRowsArt.path);
  if (
    !planRowsAbs ||
    !specRowsAbs ||
    realPathOrResolve(planRowsAbs) !== realPathOrResolve(specRowsAbs) ||
    !fs.existsSync(planRowsAbs) ||
    !fs.statSync(planRowsAbs).isFile()
  ) {
    return {
      ok: false,
      error: "Scope handoff_plan final_rows path does not match bound rows file.",
    };
  }
  const diskBytes = fs.readFileSync(planRowsAbs);
  const diskSha = createHash("sha256").update(diskBytes).digest("hex");
  if (
    diskBytes.byteLength !== planRowsArt.bytes ||
    diskSha !== planRowsArt.sha256 ||
    specRowsArt.bytes !== planRowsArt.bytes ||
    specRowsArt.sha256.toLowerCase() !== planRowsArt.sha256
  ) {
    return {
      ok: false,
      error: "Scope final_rows bytes drifted from approved handoff_plan digest.",
    };
  }

  const cmds = isTypedRecord(handoffPlan.commands) ? handoffPlan.commands : null;
  let parsedPlanCommit: FoundryCommandSpec;
  let parsedPlanVerify: FoundryCommandSpec;
  try {
    parsedPlanCommit = parseFoundryCommandSpec(cmds?.commit);
    parsedPlanVerify = parseFoundryCommandSpec(cmds?.post_write_verify);
  } catch {
    return {
      ok: false,
      error:
        "Scope handoff_plan embedded commit/post_write_verify CommandSpecs failed integrity parsing.",
    };
  }
  if (
    parsedPlanCommit.sha256 !== input.commitSpec.sha256 ||
    parsedPlanVerify.sha256 !== input.verifySpec.sha256
  ) {
    return {
      ok: false,
      error:
        "Scope commit/verify CommandSpec SHA-256 disagrees with approved handoff_plan commands.",
    };
  }

  const finalizePath =
    typeof handoffPlan.finalize_report === "string"
      ? resolveArtifactPath(handoffPlan.finalize_report)
      : null;
  const manifestPath =
    typeof handoffPlan.mutation_manifest === "string"
      ? resolveArtifactPath(handoffPlan.mutation_manifest)
      : null;
  const finalizeDoc = finalizePath ? readJsonObject(finalizePath) : null;
  const manifestDoc = manifestPath ? readJsonObject(manifestPath) : null;
  if (
    !finalizeDoc ||
    finalizeDoc.status !== "ready_for_remote_write" ||
    !manifestDoc ||
    manifestDoc.status !== "ready_for_remote_write"
  ) {
    return {
      ok: false,
      error:
        "Scope handoff_plan lacks ready_for_remote_write finalize_report and mutation_manifest.",
    };
  }
  const planType = asNonEmptyString(handoffPlan.dataset_type);
  const finType = asNonEmptyString(finalizeDoc.dataset_type);
  const manType = asNonEmptyString(manifestDoc.dataset_type);
  const expectedType = asNonEmptyString(input.expectedDatasetType) ?? planType;
  if (
    !planType ||
    !finType ||
    !manType ||
    (expectedType && planType !== expectedType) ||
    finType !== planType ||
    manType !== planType
  ) {
    return {
      ok: false,
      error:
        "Upstream finalize/mutation manifest dataset_type is missing or disagrees with handoff_plan.",
    };
  }
  const planUser = asNonEmptyString(handoffPlan.target_user_id);
  const finUser = asNonEmptyString(finalizeDoc.target_user_id);
  const manUser = asNonEmptyString(manifestDoc.target_user_id);
  if (
    !planUser ||
    !manUser ||
    manUser !== planUser ||
    (finalizeDoc.target_user_id !== undefined && finUser !== planUser)
  ) {
    return {
      ok: false,
      error:
        "Upstream finalize/mutation manifest target_user_id is missing or disagrees with handoff_plan.",
    };
  }
  const finHandoff = isTypedRecord(finalizeDoc.commit_handoff) ? finalizeDoc.commit_handoff : null;
  const finCounts = isTypedRecord(finalizeDoc.counts) ? finalizeDoc.counts : null;
  if (!finHandoff) {
    return {
      ok: false,
      error: "Finalize report lacks required commit_handoff approval metadata.",
    };
  }
  const finHandoffCounts = isTypedRecord(finHandoff.counts) ? finHandoff.counts : null;
  if (
    finHandoff.status !== "ready_for_explicit_commit" ||
    (finHandoffCounts?.blockers !== undefined && finHandoffCounts.blockers !== 0) ||
    (finCounts?.commit_handoff_blockers !== undefined && finCounts.commit_handoff_blockers !== 0) ||
    !Array.isArray(finHandoff.blockers) ||
    finHandoff.blockers.length > 0
  ) {
    return {
      ok: false,
      error: "Finalize report records a blocked or non-ready commit_handoff state.",
    };
  }
  const finHandoffCmds = isTypedRecord(finHandoff.commands) ? finHandoff.commands : null;
  const finCommitCandidates = [finHandoff.command, finHandoffCmds?.commit].filter(
    (v) => v !== undefined && v !== null,
  );
  const finVerifyCandidates = [
    finHandoff.post_write_verify_command,
    finHandoffCmds?.post_write_verify,
  ].filter((v) => v !== undefined && v !== null);
  if (finCommitCandidates.length === 0 || finVerifyCandidates.length === 0) {
    return {
      ok: false,
      error: "Finalize report commit_handoff must record approved commit and verify CommandSpecs.",
    };
  }
  for (const rawSpec of finCommitCandidates) {
    try {
      if (parseFoundryCommandSpec(rawSpec).sha256 !== input.commitSpec.sha256) {
        return {
          ok: false,
          error:
            "Finalize report commit_handoff commit CommandSpec disagrees with scope commitSpec.",
        };
      }
    } catch {
      return {
        ok: false,
        error: "Finalize report commit_handoff commit CommandSpec failed integrity parsing.",
      };
    }
  }
  for (const rawSpec of finVerifyCandidates) {
    try {
      if (parseFoundryCommandSpec(rawSpec).sha256 !== input.verifySpec.sha256) {
        return {
          ok: false,
          error:
            "Finalize report commit_handoff verify CommandSpec disagrees with scope verifySpec.",
        };
      }
    } catch {
      return {
        ok: false,
        error: "Finalize report commit_handoff verify CommandSpec failed integrity parsing.",
      };
    }
  }
  const finFiles = isTypedRecord(finalizeDoc.files) ? finalizeDoc.files : null;
  const finHandoffFiles = isTypedRecord(finHandoff.files) ? finHandoff.files : null;
  const requiredPlanPath = asNonEmptyString(finFiles?.commit_handoff_plan);
  if (!requiredPlanPath) {
    return {
      ok: false,
      error: "Finalize report lacks required files.commit_handoff_plan path.",
    };
  }
  const declaredPlanPaths = [requiredPlanPath, asNonEmptyString(finHandoffFiles?.report)].filter(
    (p): p is string => Boolean(p),
  );
  for (const declaredPlanPath of declaredPlanPaths) {
    const resolvedDeclaredPlan = resolveArtifactPath(declaredPlanPath);
    if (
      !resolvedDeclaredPlan ||
      realPathOrResolve(resolvedDeclaredPlan) !== realPathOrResolve(planPath)
    ) {
      return {
        ok: false,
        error:
          "Scope handoff_plan path disagrees with finalize_report declared commit_handoff_plan.",
      };
    }
  }
  const rawFinManifest = asNonEmptyString(finFiles?.mutation_manifest);
  const finDeclaredManifest = rawFinManifest ? resolveArtifactPath(rawFinManifest) : null;
  if (
    !finDeclaredManifest ||
    !manifestPath ||
    realPathOrResolve(finDeclaredManifest) !== realPathOrResolve(manifestPath)
  ) {
    return {
      ok: false,
      error:
        "Scope handoff_plan mutation_manifest is missing from or disagrees with finalize_report.files.mutation_manifest.",
    };
  }
  const canonicalPlanRows = realPathOrResolve(planRowsAbs);
  const declaredFinalRowPaths = [
    { label: "finalize.final_rows_file", raw: finalizeDoc.final_rows_file, required: true },
    { label: "finalize.files.final_rows", raw: finFiles?.final_rows, required: false },
    { label: "manifest.rows_file", raw: manifestDoc.rows_file, required: true },
    { label: "handoff_plan.final_rows_file", raw: handoffPlan.final_rows_file, required: false },
  ];
  for (const item of declaredFinalRowPaths) {
    if (!item.required && (item.raw === undefined || item.raw === null)) continue;
    const text = asNonEmptyString(item.raw);
    const resolved = text ? resolveArtifactPath(text) : null;
    if (!resolved || realPathOrResolve(resolved) !== canonicalPlanRows) {
      return {
        ok: false,
        error: `Declared ${item.label} is missing or disagrees with handoff_plan final_rows_artifact.`,
      };
    }
  }
  for (const upstream of [finalizeDoc, manifestDoc]) {
    const upArt = parseArtifactFact(upstream.final_rows_artifact);
    const upAbs = upArt ? resolveArtifactPath(upArt.path) : null;
    if (
      !upArt ||
      !upAbs ||
      realPathOrResolve(upAbs) !== canonicalPlanRows ||
      upArt.bytes !== planRowsArt.bytes ||
      upArt.sha256 !== planRowsArt.sha256
    ) {
      return {
        ok: false,
        error:
          "Upstream finalize/mutation manifest final_rows_artifact disagrees with handoff_plan.",
      };
    }
  }

  if (input.requireAuthorizedRewrittenFile && !input.authorizedRewrittenFile) {
    return {
      ok: false,
      error: "Production ready-scope commit requires authoritative rewritten_process_file lineage.",
    };
  }
  if (input.authorizedRewrittenFile) {
    const authRwAbs = resolveArtifactPath(input.authorizedRewrittenFile);
    if (!authRwAbs || !fs.existsSync(authRwAbs)) {
      return { ok: false, error: "Authorized rewritten_process_file is missing." };
    }
    const finInputRaw = asNonEmptyString(finalizeDoc.rows_file);
    const finInputAbs = finInputRaw ? resolveArtifactPath(finInputRaw) : null;
    if (!finInputAbs || realPathOrResolve(finInputAbs) !== realPathOrResolve(authRwAbs)) {
      return {
        ok: false,
        error:
          "Finalize report rows_file input does not match the authorized rewritten_process_file.",
      };
    }
  }

  return { ok: true, handoffPlan };
}

export function reconcileFinalizeRowsArtifact(input: {
  cleanedRowsFile: string | null | undefined;
  mutationManifestArtifact: unknown;
  createArtifactFact: (filePath: string) => { path: string; bytes: number; sha256: string };
}): {
  fact: { path: string; bytes: number; sha256: string } | null;
  driftBlocker: Record<string, unknown> | null;
} {
  const { cleanedRowsFile, mutationManifestArtifact, createArtifactFact } = input;
  const manifestFact = parseArtifactFact(mutationManifestArtifact);
  if (
    !cleanedRowsFile ||
    !fs.existsSync(cleanedRowsFile) ||
    !fs.statSync(cleanedRowsFile).isFile()
  ) {
    return {
      fact: null,
      driftBlocker: manifestFact
        ? {
            code: "final_rows_artifact_drift",
            stage: "finalize",
            message: "Cleaned final rows file disappeared after mutation manifest validation.",
          }
        : null,
    };
  }
  const current = createArtifactFact(cleanedRowsFile);
  if (
    manifestFact &&
    (current.bytes !== manifestFact.bytes || current.sha256.toLowerCase() !== manifestFact.sha256)
  ) {
    return {
      fact: current,
      driftBlocker: {
        code: "final_rows_artifact_drift",
        stage: "finalize",
        message:
          "Cleaned final rows bytes drifted between mutation manifest and finalize emission.",
      },
    };
  }
  return { fact: current, driftBlocker: null };
}
