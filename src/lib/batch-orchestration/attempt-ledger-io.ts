import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  ScopeAttemptLedgerCorruptError,
  type ScopeAttemptLedgerAdapter,
} from "./scope-attempt-ledger.ts";

type JsonRecord = Record<string, unknown>;

const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const DIR_FLAG = fs.constants.O_DIRECTORY ?? 0;

export class ScopeLedgerPersistenceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ScopeLedgerPersistenceError";
  }
}

export function isPersistenceError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (current instanceof ScopeLedgerPersistenceError) return true;
    current =
      typeof current === "object" && "cause" in current
        ? (current as { cause?: unknown }).cause
        : null;
  }
  return false;
}

function isErrno(error: unknown, codes: readonly string[]): boolean {
  return Boolean(
    error && typeof error === "object" && "code" in error && codes.includes(String(error.code)),
  );
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameFileIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function isInsideDir(rootReal: string, targetReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function lstatDirOrMissing(dirPath: string): fs.BigIntStats | null {
  try {
    const stat = fs.lstatSync(dirPath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ScopeAttemptLedgerCorruptError(
        `Attempt ledger directory must be a regular non-symlink directory: ${dirPath}`,
      );
    }
    return stat;
  } catch (error) {
    if (isErrno(error, ["ENOENT"])) return null;
    throw error;
  }
}

function lstatRegularOrMissing(filePath: string): fs.BigIntStats | null {
  try {
    const stat = fs.lstatSync(filePath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new ScopeAttemptLedgerCorruptError(
        `Attempt ledger file must be a regular non-symlink file: ${filePath}`,
      );
    }
    return stat;
  } catch (error) {
    if (isErrno(error, ["ENOENT"])) return null;
    throw error;
  }
}

export function assertSafeLedgerDirectory(
  dirPath: string,
  rootDir?: string,
): fs.BigIntStats | null {
  const resolvedDir = path.resolve(dirPath);
  if (!rootDir) return lstatDirOrMissing(resolvedDir);
  const resolvedRoot = path.resolve(rootDir);
  const rel = path.relative(resolvedRoot, resolvedDir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ScopeAttemptLedgerCorruptError(
      `Attempt ledger directory escapes root ${resolvedRoot}: ${resolvedDir}`,
    );
  }
  const rootStat = lstatDirOrMissing(resolvedRoot);
  if (!rootStat) return null;
  let current = resolvedRoot;
  let leafStat: fs.BigIntStats | null = rootStat;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    leafStat = lstatDirOrMissing(current);
    if (!leafStat) return null;
  }
  if (!isInsideDir(fs.realpathSync(resolvedRoot), fs.realpathSync(resolvedDir))) {
    throw new ScopeAttemptLedgerCorruptError(
      `Attempt ledger directory resolves outside root ${resolvedRoot}: ${resolvedDir}`,
    );
  }
  return leafStat;
}

function verifyDirIdentity(dirPath: string, expected: fs.BigIntStats): void {
  const current = lstatDirOrMissing(dirPath);
  if (!current || !sameFileIdentity(current, expected)) {
    throw new ScopeAttemptLedgerCorruptError(`Attempt ledger directory substituted: ${dirPath}`);
  }
}

function fsyncDirectory(dirPath: string, expected?: fs.BigIntStats): void {
  if (process.platform === "win32") return;
  let fd: number | null = null;
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY | DIR_FLAG | NO_FOLLOW);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isDirectory() || (expected && !sameFileIdentity(opened, expected))) {
      throw new ScopeAttemptLedgerCorruptError(
        `Attempt ledger directory changed before barrier fsync: ${dirPath}`,
      );
    }
    try {
      fs.fsyncSync(fd);
    } catch (error) {
      throw new ScopeLedgerPersistenceError(`Directory durability barrier failed: ${dirPath}`, {
        cause: error,
      });
    }
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function createMissingDirsDurably(targetDir: string): void {
  const missing: string[] = [];
  let cursor = path.resolve(targetDir);
  while (true) {
    try {
      const stat = fs.statSync(cursor);
      if (!stat.isDirectory()) {
        throw new ScopeAttemptLedgerCorruptError(`Ancestor is not a directory: ${cursor}`);
      }
      break;
    } catch (error) {
      if (!isErrno(error, ["ENOENT"])) throw error;
    }
    missing.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  missing.reverse();
  for (const nextDir of missing) {
    const parentReal = fs.realpathSync(path.dirname(nextDir));
    try {
      fs.mkdirSync(nextDir);
      fsyncDirectory(parentReal);
    } catch (error) {
      if (!isErrno(error, ["EEXIST"])) throw error;
    }
  }
}

export function ensureDurableDirectory(dirPath: string, rootDir?: string): fs.BigIntStats {
  const resolvedDir = path.resolve(dirPath);
  const existing = assertSafeLedgerDirectory(resolvedDir, rootDir);
  if (existing) {
    if (process.platform !== "win32") {
      const fd = fs.openSync(resolvedDir, fs.constants.O_RDONLY | DIR_FLAG | NO_FOLLOW);
      try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!opened.isDirectory() || !sameFileIdentity(opened, existing)) {
          throw new ScopeAttemptLedgerCorruptError(
            `Attempt ledger directory changed while opening: ${resolvedDir}`,
          );
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    return existing;
  }
  if (!rootDir) {
    lstatDirOrMissing(resolvedDir);
    createMissingDirsDurably(resolvedDir);
    const created = assertSafeLedgerDirectory(resolvedDir);
    if (!created) {
      throw new ScopeAttemptLedgerCorruptError(
        `Attempt ledger directory unavailable after creation: ${resolvedDir}`,
      );
    }
    return created;
  }
  const resolvedRoot = path.resolve(rootDir);
  const rel = path.relative(resolvedRoot, resolvedDir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ScopeAttemptLedgerCorruptError(
      `Attempt ledger directory escapes root ${resolvedRoot}: ${resolvedDir}`,
    );
  }
  if (!lstatDirOrMissing(resolvedRoot)) createMissingDirsDurably(resolvedRoot);
  let current = resolvedRoot;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    const parent = current;
    const parentStat = lstatDirOrMissing(parent);
    if (!parentStat) {
      throw new ScopeAttemptLedgerCorruptError(`Missing parent directory for ${current}`);
    }
    current = path.join(current, segment);
    if (!lstatDirOrMissing(current)) {
      try {
        fs.mkdirSync(current);
        fsyncDirectory(parent, parentStat);
      } catch (error) {
        if (!isErrno(error, ["EEXIST"])) throw error;
      }
    }
  }
  const created = assertSafeLedgerDirectory(resolvedDir, rootDir);
  if (!created) {
    throw new ScopeAttemptLedgerCorruptError(
      `Attempt ledger directory unavailable after creation: ${resolvedDir}`,
    );
  }
  return created;
}

function assertNotProtectedTarget(
  filePath: string,
  targetStat: fs.BigIntStats | null,
  protectedPaths?: ReadonlySet<string>,
): void {
  if (!protectedPaths || protectedPaths.size === 0) return;
  const resolvedTarget = path.resolve(filePath);
  for (const rawProtected of protectedPaths) {
    const resolvedProtected = path.resolve(rawProtected);
    if (resolvedTarget === resolvedProtected) {
      throw new ScopeAttemptLedgerCorruptError(
        `Sibling output path must not target protected ledger file: ${filePath}`,
      );
    }
    if (targetStat) {
      const protectedStat = lstatRegularOrMissing(resolvedProtected);
      if (protectedStat && sameFileIdentity(targetStat, protectedStat)) {
        throw new ScopeAttemptLedgerCorruptError(
          `Sibling output file aliases protected ledger file: ${filePath}`,
        );
      }
    }
  }
}

export function readStrictJsonLines(
  filePath: string,
  options: { rootDir?: string; requireNonEmpty?: boolean } = {},
): { rows: JsonRecord[]; fileStat: fs.BigIntStats | null; dirStat: fs.BigIntStats | null } {
  const dir = path.dirname(filePath);
  const dirStat = assertSafeLedgerDirectory(dir, options.rootDir);
  const before = lstatRegularOrMissing(filePath);
  if (!before) return { rows: [], fileStat: null, dirStat };
  if (before.size === 0n && options.requireNonEmpty) {
    throw new ScopeAttemptLedgerCorruptError(
      `Attempt ledger state file is unexpectedly empty (possible truncation): ${filePath}`,
    );
  }
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | NO_FOLLOW);
  let text: string;
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameFileIdentity(opened, before)) {
      throw new ScopeAttemptLedgerCorruptError(`Attempt ledger changed while opening: ${filePath}`);
    }
    text = fs.readFileSync(fd, "utf8");
    const after = fs.fstatSync(fd, { bigint: true });
    if (
      !sameFileIdentity(after, before) ||
      after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs
    ) {
      throw new ScopeAttemptLedgerCorruptError(`Attempt ledger changed while reading: ${filePath}`);
    }
  } finally {
    fs.closeSync(fd);
  }
  if (dirStat) verifyDirIdentity(dir, dirStat);
  const published = lstatRegularOrMissing(filePath);
  if (!published || !sameFileIdentity(published, before)) {
    throw new ScopeAttemptLedgerCorruptError(`Attempt ledger replaced while reading: ${filePath}`);
  }
  if (text && !text.endsWith("\n")) {
    throw new ScopeAttemptLedgerCorruptError(
      `Attempt ledger file is truncated (missing trailing newline): ${filePath}`,
    );
  }
  const rows: JsonRecord[] = [];
  for (const line of text.split(/\r?\n/u)) {
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new ScopeAttemptLedgerCorruptError(
        `Attempt ledger contains malformed JSON in ${filePath}`,
        { cause: error },
      );
    }
    if (!isJsonRecord(parsed)) {
      throw new ScopeAttemptLedgerCorruptError(
        `Attempt ledger row must be a JSON object in ${filePath}`,
      );
    }
    rows.push(parsed);
  }
  if (rows.length === 0 && options.requireNonEmpty) {
    throw new ScopeAttemptLedgerCorruptError(
      `Attempt ledger state file contains zero records: ${filePath}`,
    );
  }
  return { rows, fileStat: before, dirStat };
}

function assertExpectedStat(
  label: string,
  filePath: string,
  observed: fs.BigIntStats | null,
  expected: fs.BigIntStats | null | undefined,
): void {
  if (expected === undefined) return;
  if (expected === null && observed !== null) {
    throw new ScopeAttemptLedgerCorruptError(`${label} unexpectedly appeared: ${filePath}`);
  }
  if (expected !== null && (!observed || !sameFileIdentity(observed, expected))) {
    throw new ScopeAttemptLedgerCorruptError(`${label} substituted or disappeared: ${filePath}`);
  }
}

export function appendDurableJsonLine(
  filePath: string,
  row: unknown,
  options: {
    rootDir?: string;
    protectedPaths?: ReadonlySet<string>;
    expectedFileStat?: fs.BigIntStats | null;
    expectedDirStat?: fs.BigIntStats | null;
  } = {},
): { fileStat: fs.BigIntStats; dirStat: fs.BigIntStats } {
  const dir = path.dirname(filePath);
  const dirStat = ensureDurableDirectory(dir, options.rootDir);
  assertExpectedStat("Attempt ledger directory", dir, dirStat, options.expectedDirStat);
  const before = lstatRegularOrMissing(filePath);
  assertExpectedStat("Attempt ledger file", filePath, before, options.expectedFileStat);
  assertNotProtectedTarget(filePath, before, options.protectedPaths);
  const flags =
    before === null
      ? fs.constants.O_WRONLY |
        fs.constants.O_APPEND |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        NO_FOLLOW
      : fs.constants.O_WRONLY | fs.constants.O_APPEND | NO_FOLLOW;
  const fd = fs.openSync(filePath, flags, 0o600);
  let closed = false;
  let opened: fs.BigIntStats;
  try {
    opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || (before !== null && !sameFileIdentity(opened, before))) {
      throw new ScopeAttemptLedgerCorruptError(
        `Attempt ledger file substituted while opening for append: ${filePath}`,
      );
    }
    const beforeSize = Number(opened.size);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(row)}\n`);
      fs.fsyncSync(fd);
    } catch (error) {
      try {
        fs.ftruncateSync(fd, beforeSize);
        fs.fsyncSync(fd);
      } catch {
        // On Win32, O_APPEND handles hold FILE_APPEND_DATA without FILE_WRITE_DATA so ftruncateSync
        // fails with EACCES. Reopen without O_APPEND and verify file identity before rolling back.
        if (process.platform === "win32") {
          try {
            fs.closeSync(fd);
            closed = true;
            const rfd = fs.openSync(filePath, fs.constants.O_WRONLY | NO_FOLLOW, 0o600);
            try {
              if (sameFileIdentity(fs.fstatSync(rfd, { bigint: true }), opened)) {
                fs.ftruncateSync(rfd, beforeSize);
                fs.fsyncSync(rfd);
              }
            } finally {
              fs.closeSync(rfd);
            }
          } catch {
            // Best-effort rollback of unsynced trailing bytes.
          }
        }
      }
      throw new ScopeLedgerPersistenceError(`Durable append failed for ${filePath}`, {
        cause: error,
      });
    }
  } finally {
    if (!closed) {
      fs.closeSync(fd);
    }
  }
  verifyDirIdentity(dir, dirStat);
  const published = lstatRegularOrMissing(filePath);
  if (!published || !sameFileIdentity(published, opened)) {
    throw new ScopeAttemptLedgerCorruptError(
      `Attempt ledger pathname no longer matches appended file: ${filePath}`,
    );
  }
  if (before === null) {
    try {
      fsyncDirectory(dir, dirStat);
    } catch (error) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Best-effort removal of un-barriered new file.
      }
      throw error;
    }
  }
  return { fileStat: opened, dirStat };
}

export function writeDurableFile(
  filePath: string,
  content: string,
  options: {
    rootDir?: string;
    protectedPaths?: ReadonlySet<string>;
    expectedFileStat?: fs.BigIntStats | null;
    expectedDirStat?: fs.BigIntStats | null;
  } = {},
): { fileStat: fs.BigIntStats; dirStat: fs.BigIntStats } {
  const dir = path.dirname(filePath);
  const dirStat = ensureDurableDirectory(dir, options.rootDir);
  assertExpectedStat("Attempt ledger directory", dir, dirStat, options.expectedDirStat);
  const targetBefore = lstatRegularOrMissing(filePath);
  assertExpectedStat("Attempt ledger file", filePath, targetBefore, options.expectedFileStat);
  assertNotProtectedTarget(filePath, targetBefore, options.protectedPaths);
  const temp = path.join(dir, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  let fd: number | null = null;
  let tempCreated = false;
  let tempStat!: fs.BigIntStats;
  try {
    fd = fs.openSync(
      temp,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW,
      0o600,
    );
    tempCreated = true;
    tempStat = fs.fstatSync(fd, { bigint: true });
    if (!tempStat.isFile()) {
      throw new ScopeAttemptLedgerCorruptError(`Temporary ledger file is not regular: ${temp}`);
    }
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } catch (error) {
      throw new ScopeLedgerPersistenceError(`Durable temp write failed for ${filePath}`, {
        cause: error,
      });
    }
    const tempPathStat = lstatRegularOrMissing(temp);
    if (!tempPathStat || !sameFileIdentity(tempPathStat, tempStat)) {
      throw new ScopeAttemptLedgerCorruptError(`Temporary ledger file substituted: ${temp}`);
    }
    fs.closeSync(fd);
    fd = null;
    verifyDirIdentity(dir, dirStat);
    const targetNow = lstatRegularOrMissing(filePath);
    if (
      (targetBefore === null && targetNow !== null) ||
      (targetBefore !== null && (!targetNow || !sameFileIdentity(targetNow, targetBefore)))
    ) {
      throw new ScopeAttemptLedgerCorruptError(
        `Attempt ledger target substituted before replacement: ${filePath}`,
      );
    }
    assertNotProtectedTarget(filePath, targetNow, options.protectedPaths);
    fs.renameSync(temp, filePath);
    tempCreated = false;
    verifyDirIdentity(dir, dirStat);
    const published = lstatRegularOrMissing(filePath);
    if (!published || !sameFileIdentity(published, tempStat)) {
      throw new ScopeAttemptLedgerCorruptError(
        `Attempt ledger target does not match published temp file: ${filePath}`,
      );
    }
    fsyncDirectory(dir, dirStat);
    return { fileStat: tempStat, dirStat };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Preserve the primary failure from try.
      }
    }
    if (tempCreated) {
      try {
        fs.unlinkSync(temp);
      } catch {
        // Preserve the primary failure from try.
      }
    }
  }
}

export function createDurableAttemptLedgerAdapter({
  nowIso,
  rootDir,
  nonEmptyFiles,
}: {
  nowIso: () => string;
  rootDir?: string;
  nonEmptyFiles?: ReadonlySet<string>;
}): ScopeAttemptLedgerAdapter {
  const nonEmptyResolved = new Set([...(nonEmptyFiles ?? [])].map((file) => path.resolve(file)));
  const observedDirs = new Map<string, fs.BigIntStats>();
  const observedFiles = new Map<string, fs.BigIntStats | null>();

  const checkDir = (dirPath: string, current: fs.BigIntStats | null): void => {
    const key = path.resolve(dirPath);
    const prior = observedDirs.get(key);
    if (prior) {
      if (!current || !sameFileIdentity(prior, current)) {
        throw new ScopeAttemptLedgerCorruptError(
          `Attempt ledger directory changed across locked session: ${dirPath}`,
        );
      }
    } else if (current) {
      observedDirs.set(key, current);
    }
  };

  const checkFile = (filePath: string, current: fs.BigIntStats | null): void => {
    const key = path.resolve(filePath);
    if (observedFiles.has(key)) {
      assertExpectedStat("Attempt ledger file", filePath, current, observedFiles.get(key));
    } else {
      observedFiles.set(key, current);
    }
  };

  function readJsonLines(filePath: string): JsonRecord[] {
    const key = path.resolve(filePath);
    const { rows, fileStat, dirStat } = readStrictJsonLines(filePath, {
      rootDir,
      requireNonEmpty: nonEmptyResolved.has(key),
    });
    checkDir(path.dirname(filePath), dirStat);
    checkFile(filePath, fileStat);
    return rows;
  }

  function appendJsonLine(filePath: string, row: JsonRecord): void {
    const key = path.resolve(filePath);
    const dirKey = path.resolve(path.dirname(filePath));
    const { fileStat, dirStat } = appendDurableJsonLine(filePath, row, {
      rootDir,
      expectedFileStat: observedFiles.has(key) ? observedFiles.get(key) : undefined,
      expectedDirStat: observedDirs.get(dirKey),
    });
    checkDir(path.dirname(filePath), dirStat);
    observedFiles.set(key, fileStat);
  }

  function writeJsonLines(filePath: string, rows: readonly JsonRecord[]): void {
    const key = path.resolve(filePath);
    const dirKey = path.resolve(path.dirname(filePath));
    const content = rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "";
    const { fileStat, dirStat } = writeDurableFile(filePath, content, {
      rootDir,
      expectedFileStat: observedFiles.has(key) ? observedFiles.get(key) : undefined,
      expectedDirStat: observedDirs.get(dirKey),
    });
    checkDir(path.dirname(filePath), dirStat);
    observedFiles.set(key, fileStat);
  }

  return Object.freeze({ nowIso, readJsonLines, appendJsonLine, writeJsonLines });
}

export function createSafeSiblingWriters(options: {
  rootDir?: string;
  protectedPaths?: ReadonlySet<string>;
}) {
  return Object.freeze({
    writeJson(filePath: string, value: unknown): void {
      writeDurableFile(filePath, `${JSON.stringify(value, null, 2)}\n`, options);
    },
    writeJsonLines(filePath: string, rows: readonly unknown[]): void {
      const content = rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "";
      writeDurableFile(filePath, content, options);
    },
  });
}
