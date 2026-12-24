import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FoundryCommandSpec } from "@tiangong-lca/cli/command-spec";
import {
  hasStrictNonDryRunCommitProof,
  validateCommitRowListBijection,
} from "./ready-scope-authority.ts";
import { safeRealpath } from "./typed-cli-v4-bin-locate.ts";
import {
  locateInstalledTiangongLcaCliBinary,
  resolveCommandTarget,
  resolveEffectiveCommandCwd,
  type LocatedInstalledCli,
} from "./typed-cli-v4-guard.ts";

export type SingleFileSnap = {
  filePath: string;
  existed: boolean;
  mtimeMs: number;
  ctimeMs: number;
  sha256: string | null;
};

export type VerifyReportSnapshot = {
  startedAtMs: number;
  reportPath: string | null;
  existed: boolean;
  mtimeMs: number;
  ctimeMs: number;
  sha256: string | null;
  checks?: SingleFileSnap | null;
  commitCandidates?: SingleFileSnap[] | null;
};

export function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const lst = fs.lstatSync(filePath);
    return !lst.isSymbolicLink() && lst.isFile();
  } catch {
    return false;
  }
}

export function resolveSymlinkFreeContainedFile(
  candidate: string,
  allowedDir: string,
): string | null {
  const absCandidate = path.resolve(candidate);
  const absDir = path.resolve(allowedDir);
  const rel = path.relative(absDir, absCandidate);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  let cur = absDir;
  const segments = rel.split(path.sep);
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]);
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) return null;
      if (i === segments.length - 1 && !lst.isFile()) return null;
    } catch {
      return null;
    }
  }
  const realDir = safeRealpath(absDir);
  const realCandidate = safeRealpath(absCandidate);
  if (!realDir || !realCandidate) return null;
  const realRel = path.relative(realDir, realCandidate);
  if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel) || realRel !== rel) {
    return null;
  }
  return realCandidate;
}

export function snapshotSingleFile(filePath: string): SingleFileSnap {
  if (!isRegularNonSymlinkFile(filePath)) {
    return { filePath, existed: false, mtimeMs: 0, ctimeMs: 0, sha256: null };
  }
  const stat = fs.statSync(filePath);
  const sha256 = createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  return { filePath, existed: true, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, sha256 };
}

export function isSingleFileFresh(filePath: string, snap: SingleFileSnap | null): boolean {
  if (!isRegularNonSymlinkFile(filePath)) return false;
  if (!snap || !snap.existed) return true;
  const canonicalFile = safeRealpath(filePath) ?? path.resolve(filePath);
  const canonicalSnap = safeRealpath(snap.filePath) ?? path.resolve(snap.filePath);
  if (canonicalFile !== canonicalSnap) return true;
  const stat = fs.statSync(filePath);
  const sha256 = createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  return stat.mtimeMs > snap.mtimeMs || stat.ctimeMs > snap.ctimeMs || sha256 !== snap.sha256;
}

export function snapshotDirectoryJsonFiles(rootDir: string): Map<string, SingleFileSnap> {
  const snaps = new Map<string, SingleFileSnap>();
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const abs = path.resolve(full);
        const snap = snapshotSingleFile(abs);
        snaps.set(abs, snap);
        const real = safeRealpath(abs);
        if (real && real !== abs) snaps.set(real, snap);
      }
    }
  };
  walk(path.resolve(rootDir));
  return snaps;
}

export function isFreshFileInsideDir(
  candidate: string,
  allowedDir: string,
  preSnapMap: ReadonlyMap<string, SingleFileSnap>,
): boolean {
  const absCandidate = path.resolve(candidate);
  if (!/\.(?:json|jsonl)$/iu.test(absCandidate)) return false;
  const realCandidate = resolveSymlinkFreeContainedFile(absCandidate, allowedDir);
  if (!realCandidate) return false;
  const prior = preSnapMap.get(absCandidate) ?? preSnapMap.get(realCandidate) ?? null;
  return prior ? isSingleFileFresh(realCandidate, prior) : true;
}

export function areRemoteVerifyArtifactsFresh(input: {
  candidate: string | null;
  remoteOutDir: string;
  fallbackChecks: string;
  preSnapMap: ReadonlyMap<string, SingleFileSnap>;
  resolveRepoPath: (value: unknown) => string | null;
}): boolean {
  const { candidate, remoteOutDir, fallbackChecks, preSnapMap, resolveRepoPath } = input;
  if (!candidate || !isFreshFileInsideDir(candidate, remoteOutDir, preSnapMap)) return false;
  const checksToVerify: string[] = [];
  if (preSnapMap.has(path.resolve(fallbackChecks)) || fs.existsSync(fallbackChecks)) {
    checksToVerify.push(fallbackChecks);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as {
      files?: { checks?: unknown };
    };
    const rawChecks = parsed.files?.checks;
    if (rawChecks !== undefined && rawChecks !== null) {
      const resolved =
        typeof rawChecks === "string" && rawChecks.trim()
          ? resolveRepoPath(rawChecks.trim())
          : null;
      if (!resolved) return false;
      checksToVerify.push(resolved);
    }
  } catch {
    return false;
  }
  return checksToVerify.every((c) => isFreshFileInsideDir(c, remoteOutDir, preSnapMap));
}

export function snapshotVerifyReportBeforeRun(
  spec: FoundryCommandSpec,
  cwd: string,
): VerifyReportSnapshot {
  const startedAtMs = Date.now();
  const effectiveCwd = resolveEffectiveCommandCwd([spec.executable, ...spec.argv], cwd) ?? cwd;
  const outDirs: string[] = [];
  for (let i = 0; i < spec.argv.length; i += 1) {
    const t = spec.argv[i];
    if (t === "--out-dir") {
      const next = spec.argv[i + 1];
      if (!next || next.startsWith("-")) {
        outDirs.length = 0;
        break;
      }
      outDirs.push(next);
      i += 1;
    } else if (t.startsWith("--out-dir=")) {
      const val = t.slice("--out-dir=".length);
      if (!val) {
        outDirs.length = 0;
        break;
      }
      outDirs.push(val);
    }
  }
  if (outDirs.length !== 1) {
    return {
      startedAtMs,
      reportPath: null,
      existed: false,
      mtimeMs: 0,
      ctimeMs: 0,
      sha256: null,
      checks: null,
    };
  }
  const reportPath = path.resolve(
    effectiveCwd,
    outDirs[0],
    "outputs",
    "remote-verification-report.json",
  );
  const checksPath = path.resolve(effectiveCwd, outDirs[0], "outputs", "remote-verification.jsonl");
  const rep = snapshotSingleFile(reportPath);
  return {
    startedAtMs,
    reportPath,
    existed: rep.existed,
    mtimeMs: rep.mtimeMs,
    ctimeMs: rep.ctimeMs,
    sha256: rep.sha256,
    checks: snapshotSingleFile(checksPath),
  };
}

export function snapshotStageOutputBeforeRun(
  stage: string,
  spec: FoundryCommandSpec,
  cwd: string,
  env?: NodeJS.ProcessEnv,
  repoRoot?: string,
): VerifyReportSnapshot | null {
  if (stage === "verify") return snapshotVerifyReportBeforeRun(spec, cwd);
  if (stage !== "commit") return null;
  const candidates = handoffCommitCandidatesForSpec(
    spec,
    (v) => (typeof v === "string" && v.trim() ? path.resolve(cwd, v) : null),
    (...parts) => path.join(...parts),
    { cwd, repoRoot: repoRoot ?? cwd, env },
  );
  return {
    startedAtMs: Date.now(),
    reportPath: null,
    existed: false,
    mtimeMs: 0,
    ctimeMs: 0,
    sha256: null,
    commitCandidates: candidates.map(snapshotSingleFile),
  };
}

export type HandoffReportSnapshotEntry = {
  existed: boolean;
  onDisk: boolean;
  mtimeMs: number;
  ctimeMs: number;
  sha256: string | null;
  virtualRef: unknown;
  virtualJson: string | null;
};

export type HandoffFileAccessor = {
  fileExists: (filePath: string) => boolean;
  readJson?: (filePath: string) => unknown;
  resolveRepoPath?: (value: unknown) => string | null;
  repoRoot?: string;
};

function isSymlinkFreeHandoffPath(target: string, candDir: string, repoRoot?: string): boolean {
  if (!isRegularNonSymlinkFile(target)) return false;
  if (repoRoot) {
    const absRoot = path.resolve(repoRoot);
    const absTarget = path.resolve(target);
    const rel = path.relative(absRoot, absTarget);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return resolveSymlinkFreeContainedFile(absTarget, absRoot) !== null;
    }
  }
  if (resolveSymlinkFreeContainedFile(target, candDir) === null) return false;
  for (const dir of [candDir, path.dirname(candDir)]) {
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function makeHandoffSnap(
  overrides: Partial<HandoffReportSnapshotEntry> = {},
): HandoffReportSnapshotEntry {
  return {
    existed: false,
    onDisk: false,
    mtimeMs: 0,
    ctimeMs: 0,
    sha256: null,
    virtualRef: null,
    virtualJson: null,
    ...overrides,
  };
}

function snapshotSinglePath(
  filePath: string,
  accessor: HandoffFileAccessor,
): HandoffReportSnapshotEntry {
  if (isRegularNonSymlinkFile(filePath)) {
    const stat = fs.statSync(filePath);
    const sha256 = createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
    return makeHandoffSnap({
      existed: true,
      onDisk: true,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      sha256,
    });
  }
  if (accessor.fileExists(filePath) && !fs.existsSync(filePath)) {
    let virtualRef: unknown = null;
    let virtualJson: string | null = null;
    try {
      virtualRef = accessor.readJson?.(filePath) ?? null;
      virtualJson = virtualRef !== null ? JSON.stringify(virtualRef) : null;
    } catch {
      virtualRef = null;
      virtualJson = null;
    }
    return makeHandoffSnap({ existed: true, virtualRef, virtualJson });
  }
  return makeHandoffSnap();
}

function isPathFreshAfterRun(
  filePath: string,
  prev: HandoffReportSnapshotEntry | undefined,
  accessor: HandoffFileAccessor,
): boolean {
  const existsOnDisk = fs.existsSync(filePath);
  if (!accessor.fileExists(filePath) && !existsOnDisk) return false;
  if (existsOnDisk && !isRegularNonSymlinkFile(filePath)) return false;
  if (!prev || !prev.existed) return true;
  if (prev.onDisk && existsOnDisk) {
    const stat = fs.statSync(filePath);
    const sha256 = createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
    return stat.mtimeMs > prev.mtimeMs || stat.ctimeMs > prev.ctimeMs || sha256 !== prev.sha256;
  }
  if (accessor.fileExists(filePath) && !existsOnDisk) {
    try {
      const cur = accessor.readJson?.(filePath) ?? null;
      if (cur !== null && cur !== prev.virtualRef) return true;
      return cur !== null && JSON.stringify(cur) !== prev.virtualJson;
    } catch {
      return false;
    }
  }
  return false;
}

export function snapshotHandoffReportPaths(
  candidates: readonly string[],
  accessor: HandoffFileAccessor,
): Map<string, HandoffReportSnapshotEntry> {
  const map = new Map<string, HandoffReportSnapshotEntry>();
  for (const candidate of candidates) {
    if (!candidate) continue;
    const entry = snapshotSinglePath(candidate, accessor);
    map.set(candidate, entry);
    const real = safeRealpath(candidate);
    if (real && real !== candidate) map.set(real, entry);
  }
  return map;
}

function readCandidateRecord(
  filePath: string,
  accessor: HandoffFileAccessor,
): Record<string, unknown> | null {
  try {
    const val = accessor.readJson
      ? accessor.readJson(filePath)
      : isRegularNonSymlinkFile(filePath)
        ? JSON.parse(fs.readFileSync(filePath, "utf8"))
        : null;
    return val && typeof val === "object" && !Array.isArray(val)
      ? (val as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function resolveFreshHandoffReportPath(
  candidates: readonly string[],
  snapshot: ReadonlyMap<string, HandoffReportSnapshotEntry>,
  accessor: HandoffFileAccessor,
  companionCheckPath?: (reportPath: string) => string | null,
): string | null {
  const lookupSnap = (target: string) => {
    const direct = snapshot.get(target);
    if (direct) return direct;
    const real = safeRealpath(target);
    return real ? snapshot.get(real) : undefined;
  };
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!isPathFreshAfterRun(candidate, lookupSnap(candidate), accessor)) continue;
    const candDir = path.dirname(path.resolve(candidate));
    if (
      fs.existsSync(candidate) &&
      !isSymlinkFreeHandoffPath(candidate, candDir, accessor.repoRoot)
    ) {
      continue;
    }
    if (companionCheckPath) {
      const companion = companionCheckPath(candidate);
      const compSnap = companion ? lookupSnap(companion) : undefined;
      if (
        companion &&
        fs.existsSync(companion) &&
        !isSymlinkFreeHandoffPath(companion, candDir, accessor.repoRoot)
      ) {
        continue;
      }
      if (companion && compSnap?.existed && !isPathFreshAfterRun(companion, compSnap, accessor)) {
        continue;
      }
      const report = readCandidateRecord(candidate, accessor);
      const files =
        report?.files && typeof report.files === "object" && !Array.isArray(report.files)
          ? (report.files as Record<string, unknown>)
          : null;
      const resolveFile = (raw: string): string | null =>
        accessor.resolveRepoPath
          ? accessor.resolveRepoPath(raw)
          : path.resolve(path.dirname(candidate), raw);
      if (files && typeof files.checks === "string" && files.checks.trim()) {
        const resolvedChecks = resolveFile(files.checks.trim());
        const checksReal = resolvedChecks ? safeRealpath(resolvedChecks) : null;
        const compReal = companion ? safeRealpath(companion) : null;
        if (
          !companion ||
          !resolvedChecks ||
          (checksReal && compReal
            ? checksReal !== compReal
            : path.resolve(resolvedChecks) !== path.resolve(companion)) ||
          (fs.existsSync(resolvedChecks) &&
            !isSymlinkFreeHandoffPath(resolvedChecks, candDir, accessor.repoRoot)) ||
          !isPathFreshAfterRun(companion, compSnap, accessor)
        ) {
          continue;
        }
      }
      if (files && typeof files.blockers === "string" && files.blockers.trim()) {
        const resolvedBlockers = resolveFile(files.blockers.trim());
        if (
          !resolvedBlockers ||
          path.resolve(path.dirname(resolvedBlockers)) !== candDir ||
          (fs.existsSync(resolvedBlockers) &&
            !isSymlinkFreeHandoffPath(resolvedBlockers, candDir, accessor.repoRoot))
        ) {
          continue;
        }
      }
    }
    return candidate;
  }
  return null;
}

export const COMMIT_REPORT_SUBPATHS: ReadonlyArray<readonly string[]> = [
  ["process-save-draft", "outputs", "save-draft-rpc", "summary.json"],
  ["support-save-draft", "outputs", "dataset-save-draft", "summary.json"],
  ["contact-save-draft", "outputs", "dataset-save-draft", "summary.json"],
  ["source-save-draft", "outputs", "dataset-save-draft", "summary.json"],
  ["unitgroup-save-draft", "outputs", "dataset-save-draft", "summary.json"],
  ["flowproperty-save-draft", "outputs", "dataset-save-draft", "summary.json"],
  ["flow-save-draft", "outputs", "dataset-save-draft", "summary.json"],
  ["flow-publish-version", "outputs", "summary.json"],
  ["flow-publish-version", "outputs", "sync_report.json"],
  ["lifecyclemodel-save-draft", "outputs", "save-draft-bundle", "summary.json"],
  ["outputs", "save-draft-rpc", "summary.json"],
  ["outputs", "dataset-save-draft", "summary.json"],
  ["outputs", "save-draft-bundle", "summary.json"],
  ["outputs", "summary.json"],
  ["outputs", "sync_report.json"],
];

export function expectedCommitSubdirs(
  datasetType: string | null,
  commitVerb2: string,
): readonly string[] {
  if (commitVerb2 === "flow publish-version") return ["flow-publish-version"];
  if (commitVerb2 === "process save-draft") return ["process-save-draft"];
  if (commitVerb2 === "lifecyclemodel save-draft") return ["lifecyclemodel-save-draft"];
  if (commitVerb2 === "dataset save-draft") {
    return datasetType
      ? [`${datasetType}-save-draft`]
      : [
          "process-save-draft",
          "flow-save-draft",
          "support-save-draft",
          "contact-save-draft",
          "source-save-draft",
          "unitgroup-save-draft",
          "flowproperty-save-draft",
          "lifecyclemodel-save-draft",
        ];
  }
  return [];
}

function extractCommitOutDir(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--out-dir") return argv[i + 1] ?? null;
    if (token.startsWith("--out-dir=")) return token.slice("--out-dir=".length) || null;
  }
  return null;
}

function extractCommitVerb2(argv: readonly string[]): string {
  const pos: string[] = [];
  for (const token of argv) {
    if (token.startsWith("-")) continue;
    pos.push(token);
    if (pos.length === 2) break;
  }
  return pos.join(" ");
}

export function handoffCommitCandidatesForSpec(
  commitSpec: FoundryCommandSpec,
  resolveRepoPath: (value: unknown) => string | null,
  joinPath: (...parts: string[]) => string,
  options: {
    installedCli?: LocatedInstalledCli | null;
    repoRoot?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): string[] {
  const effectiveRepo = options.repoRoot ?? options.cwd ?? process.cwd();
  const installedCli =
    options.installedCli !== undefined
      ? options.installedCli
      : locateInstalledTiangongLcaCliBinary(effectiveRepo);
  const target = resolveCommandTarget([commitSpec.executable, ...commitSpec.argv], {
    installedCli,
    repoRoot: effectiveRepo,
    cwd: options.cwd ?? effectiveRepo,
    env: options.env,
    strictExecution: true,
  });
  const verbArgv =
    target.kind === "retained" || target.kind === "v4" ? target.verbArgv : commitSpec.argv;
  const rawOutDir = extractCommitOutDir(verbArgv);
  const outDir = rawOutDir
    ? (resolveRepoPath(rawOutDir) ??
      (target.kind === "retained" || target.kind === "v4"
        ? path.resolve(target.cwd, rawOutDir)
        : null))
    : null;
  if (!outDir) return [];
  const verb2 = extractCommitVerb2(verbArgv);
  if (verb2 === "process save-draft") {
    return [joinPath(outDir, "outputs", "save-draft-rpc", "summary.json")];
  }
  if (verb2 === "flow publish-version") {
    return [
      joinPath(outDir, "outputs", "summary.json"),
      joinPath(outDir, "outputs", "sync_report.json"),
    ];
  }
  if (verb2 === "lifecyclemodel save-draft") {
    return [joinPath(outDir, "outputs", "save-draft-bundle", "summary.json")];
  }
  if (verb2 === "dataset save-draft") {
    return [joinPath(outDir, "outputs", "dataset-save-draft", "summary.json")];
  }
  return [];
}

import {
  createAuthorizedReadyScopeLookup,
  createAuthorizedReadyScopeMatcher,
  type AuthorizedReadyScopeRecord,
} from "./ready-scope-authority.ts";

export {
  createAuthorizedReadyScopeLookup,
  createAuthorizedReadyScopeMatcher,
  type AuthorizedReadyScopeRecord,
};

export function validateStrictCommitReportBasics(input: {
  report: Record<string, unknown>;
  expectedInputPath: string;
  expectedInputSha256: string | null;
  expectedRows: number;
  intendedRoots?: ReadonlyArray<{ table?: string; id: string; version: string }>;
  expectedUserId: string | null;
  expectedStateCode: number | null;
  isFlow: boolean;
  cwd: string;
  resolvePath: (value: unknown) => string | null;
  isEmptyFailureFile: (filePath: string) => boolean;
}): { ok: true } | { ok: false; error: string } {
  const { report, expectedInputPath, expectedInputSha256, expectedRows, expectedUserId, isFlow } =
    input;
  const rawInput =
    typeof report.input_path === "string"
      ? report.input_path
      : typeof report.rows_file === "string"
        ? report.rows_file
        : "";
  const resolvedInput = rawInput
    ? (input.resolvePath(rawInput) ?? path.resolve(input.cwd, rawInput))
    : null;
  if (!resolvedInput || path.resolve(resolvedInput) !== path.resolve(expectedInputPath)) {
    return { ok: false, error: "Commit report input path does not match bound rows." };
  }
  if (
    expectedInputSha256 &&
    report.input_sha256 !== undefined &&
    report.input_sha256 !== expectedInputSha256
  ) {
    return { ok: false, error: "Commit report input_sha256 does not match bound rows." };
  }
  if (report.mode !== "commit") {
    return { ok: false, error: "Commit report mode must be 'commit'." };
  }
  if (!hasStrictNonDryRunCommitProof(report, isFlow)) {
    return { ok: false, error: "Commit report lacks explicit non-dry-run commit proof." };
  }
  if (
    report.target_user_id !== undefined &&
    (!expectedUserId ||
      typeof report.target_user_id !== "string" ||
      report.target_user_id.trim() !== expectedUserId)
  ) {
    return { ok: false, error: "Commit report target_user_id disagrees with verified user." };
  }
  if (
    report.state_code !== undefined &&
    (typeof report.state_code !== "number" ||
      input.expectedStateCode === null ||
      report.state_code !== input.expectedStateCode)
  ) {
    return { ok: false, error: "Commit report state_code disagrees with expected draft state." };
  }
  const status = typeof report.status === "string" ? report.status.trim() : "";
  const statusOk =
    ["completed", "committed", "succeeded", "synced", "passed"].includes(status) ||
    (/^completed_(?:process|flow|support|contact|source|dataset|lifecyclemodel)_[a-z_]+$/u.test(
      status,
    ) &&
      !/with_failures|failure|failed|blocked|partial|prepared/u.test(status));
  if (!statusOk)
    return { ok: false, error: `Commit report status '${status || "missing"}' is not completed.` };
  const counts =
    report.counts && typeof report.counts === "object" && !Array.isArray(report.counts)
      ? (report.counts as Record<string, unknown>)
      : null;
  const nonNegInt = (v: unknown) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
  if (!counts) return { ok: false, error: "Commit report lacks counts object." };
  if (
    (counts.failed !== undefined && nonNegInt(counts.failed) !== 0) ||
    (counts.failure_count !== undefined && nonNegInt(counts.failure_count) !== 0) ||
    (counts.blockers !== undefined && nonNegInt(counts.blockers) !== 0)
  ) {
    return { ok: false, error: "Commit report contains non-zero failed or blocker counts." };
  }
  if (
    (report.failures !== undefined &&
      (!Array.isArray(report.failures) || report.failures.length > 0)) ||
    (report.blockers !== undefined &&
      (!Array.isArray(report.blockers) || report.blockers.length > 0))
  ) {
    return { ok: false, error: "Commit report contains non-empty failures or blockers." };
  }
  for (const listKey of ["rows", "results"] as const) {
    const list = report[listKey];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      return { ok: false, error: `Commit report ${listKey} must be an array.` };
    }
    const bij = validateCommitRowListBijection({
      list,
      expectedRows,
      intendedRoots: input.intendedRoots,
    });
    if (!bij.ok) return bij;
    if (bij.failedEntries.length > 0) {
      return { ok: false, error: "Commit report rows/results contain a failed entry." };
    }
  }
  const files =
    report.files && typeof report.files === "object" && !Array.isArray(report.files)
      ? (report.files as Record<string, unknown>)
      : null;
  for (const key of ["failures_jsonl", "remote_failed"] as const) {
    const raw = typeof files?.[key] === "string" ? files[key].trim() : "";
    if (!raw) continue;
    const resolved = input.resolvePath(raw) ?? path.resolve(input.cwd, raw);
    if (!resolved || !input.isEmptyFailureFile(resolved)) {
      return { ok: false, error: `Commit report failure file '${key}' is missing or non-empty.` };
    }
  }
  const hasExec = counts.executed !== undefined;
  const hasSucc = counts.success_count !== undefined;
  const rowCountsOk =
    expectedRows > 0 &&
    (isFlow
      ? hasSucc &&
        nonNegInt(counts.success_count) === expectedRows &&
        (!hasExec || nonNegInt(counts.executed) === expectedRows)
      : (hasExec || hasSucc) &&
        (!hasExec || nonNegInt(counts.executed) === expectedRows) &&
        (!hasSucc || nonNegInt(counts.success_count) === expectedRows));
  if (!rowCountsOk) {
    return {
      ok: false,
      error: `Commit report counts do not prove ${expectedRows} committed rows.`,
    };
  }
  if (
    (counts.selected !== undefined && nonNegInt(counts.selected) !== expectedRows) ||
    (counts.total_rows !== undefined && nonNegInt(counts.total_rows) !== expectedRows)
  ) {
    return { ok: false, error: "Commit report selected/total_rows does not match bound rows." };
  }
  return { ok: true };
}

export function handoffCommitCandidates(
  handoffPlan: Record<string, unknown>,
  resolveRepoPath: (value: unknown) => string | null,
  joinPath: (...parts: string[]) => string,
): string[] {
  const files =
    handoffPlan.files && typeof handoffPlan.files === "object" && !Array.isArray(handoffPlan.files)
      ? (handoffPlan.files as Record<string, unknown>)
      : {};
  const expectedDir = resolveRepoPath(files.expected_commit_report_dir);
  return expectedDir ? COMMIT_REPORT_SUBPATHS.map((parts) => joinPath(expectedDir, ...parts)) : [];
}

export function handoffVerifyTargets(
  handoffPlan: Record<string, unknown>,
  resolveRepoPath: (value: unknown) => string | null,
  joinPath: (...parts: string[]) => string,
): { report: string | null; checks: string | null; watch: string[] } {
  const files =
    handoffPlan.files && typeof handoffPlan.files === "object" && !Array.isArray(handoffPlan.files)
      ? (handoffPlan.files as Record<string, unknown>)
      : {};
  const expectedDir = resolveRepoPath(files.expected_post_write_verify_dir);
  if (!expectedDir) return { report: null, checks: null, watch: [] };
  const report = joinPath(expectedDir, "outputs", "remote-verification-report.json");
  const checks = joinPath(expectedDir, "outputs", "remote-verification.jsonl");
  return { report, checks, watch: [report, checks] };
}
