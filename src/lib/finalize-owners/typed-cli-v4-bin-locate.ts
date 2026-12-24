import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { isRetainedLegacyCliRuntime } from "../cli-compatibility-capabilities.ts";

export type LocatedInstalledCli = {
  binPath: string;
  packageRoot?: string;
  packageVersion: string;
};

export function safeRealpath(candidate: string, baseDir?: string): string | null {
  try {
    const resolved =
      baseDir && !path.isAbsolute(candidate) ? path.resolve(baseDir, candidate) : candidate;
    return fs.realpathSync(resolved);
  } catch {
    return null;
  }
}

export function packageRootFromBinPath(binPath: string, explicitRoot?: string): string | null {
  if (explicitRoot) return safeRealpath(explicitRoot);
  const realBin = safeRealpath(binPath);
  if (!realBin) return null;
  let dir = path.dirname(realBin);
  for (let i = 0; i < 6; i += 1) {
    const pkgFile = path.join(dir, "package.json");
    if (fs.existsSync(pkgFile)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8")) as { name?: unknown };
        if (pkg.name === "@tiangong-lca/cli") return safeRealpath(dir);
      } catch {
        return null;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function locateInstalledTiangongLcaCliBinary(
  foundryRepoRoot: string,
): { packageRoot: string; binPath: string; packageVersion: string } | null {
  const pkgFile = path.join(
    foundryRepoRoot,
    "node_modules",
    "@tiangong-lca",
    "cli",
    "package.json",
  );
  if (!fs.existsSync(pkgFile)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8")) as {
      name?: unknown;
      version?: unknown;
      bin?: unknown;
    };
    if (pkg.name !== "@tiangong-lca/cli" || typeof pkg.version !== "string") return null;
    const binEntry =
      typeof pkg.bin === "string"
        ? pkg.bin
        : pkg.bin && typeof pkg.bin === "object"
          ? (pkg.bin as Record<string, unknown>)["tiangong-lca"]
          : undefined;
    if (typeof binEntry !== "string" || !binEntry.trim()) return null;
    const packageRoot = path.dirname(pkgFile);
    return {
      packageRoot,
      binPath: path.resolve(packageRoot, binEntry),
      packageVersion: pkg.version,
    };
  } catch {
    return null;
  }
}

function readPackageAtDir(
  dir: string,
): { rootReal: string; version: string; binReal: string | null } | null {
  const pkgFile = path.join(dir, "node_modules", "@tiangong-lca", "cli", "package.json");
  if (!fs.existsSync(pkgFile)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8")) as {
      name?: unknown;
      version?: unknown;
      bin?: unknown;
    };
    if (pkg.name !== "@tiangong-lca/cli" || typeof pkg.version !== "string") return null;
    const pkgDir = path.dirname(pkgFile);
    const rootReal = safeRealpath(pkgDir);
    if (!rootReal) return null;
    const binEntry =
      typeof pkg.bin === "string"
        ? pkg.bin
        : pkg.bin && typeof pkg.bin === "object"
          ? (pkg.bin as Record<string, unknown>)["tiangong-lca"]
          : undefined;
    const declaredBinReal =
      typeof binEntry === "string" && binEntry.trim()
        ? safeRealpath(path.resolve(pkgDir, binEntry))
        : null;
    const binReal = declaredBinReal && isExecutableFile(declaredBinReal) ? declaredBinReal : null;
    return { rootReal, version: pkg.version.trim(), binReal };
  } catch {
    return null;
  }
}

export function resolveProjectInstalledCli(
  startDir: string,
): { rootReal: string; version: string; binReal: string | null } | null {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 20; i += 1) {
    const found = readPackageAtDir(dir);
    if (found) return found;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const PNPM_SHIM_EXEC_RE =
  /^exec\s+(?:node|node\.exe|"\$basedir\/node"|"\$basedir\/node\.exe")\s+"\$basedir(?:_win)?\/([^"$`\\;|&\n]+)"\s+"\$@"$/u;
const PNPM_SHIM_BOILERPLATE_RE =
  /^(?:link="\$0"|hops=0|while \[ -L "\$link" \] && \[ "\$hops" -lt 40 \]; do|hops=\$\(\(hops\+1\)\)|target=\$\(readlink "\$link"\)|case "\$target" in|\/\*\) link="\$target" ;;|\*\)  ?link="\$\(dirname "\$link"\)\/\$target" ;;|esac|done|basedir=\$\(dirname "\$\(echo "\$link" \| sed -e 's,\\\\,\/,g'\)"\)|basedir=\$\(dirname "\$\(echo "\$0" \| sed -e 's,\\\\,\/,g'\)"\)|basedir_win="\$basedir"|exe=""|exe="\.exe"|msys=""|msys="true"|case `uname -a` in|\*CYGWIN\*\|\*MINGW\*\|\*MSYS\*\)|\*WSL2\*\)|;;|if command -v (?:cygpath|wslpath) > \/dev\/null 2>&1; then|basedir_win=`cygpath -w "\$basedir"`|basedir_win="\$\(wslpath -w "\$basedir" 2> \/dev\/null\)"|if \[ \$\? -ne 0 \] \|\| \[ -z "\$basedir_win" \]; then|else|fi|if \[ -z "\$NODE_PATH" \]; then|export NODE_PATH="[^"`$;|&\n]*(?::\$NODE_PATH)?"|if \[ -n "\$exe" \] && \[ -x "\$basedir\/node\.exe" \]; then|elif \[ -x "\$basedir\/node" \]; then|elif command -v node >\/dev\/null 2>&1; then|elif \[ -n "\$exe" \] && command -v node\.exe >\/dev\/null 2>&1; then|if \[ -x "\$basedir\/node" \]; then)$/u;

export function resolveVerifiedBinShimTarget(candidatePath: string): string | null {
  try {
    const lstat = fs.lstatSync(candidatePath);
    if (lstat.isSymbolicLink()) {
      const targetReal = safeRealpath(candidatePath);
      return targetReal && isExecutableFile(targetReal) ? targetReal : null;
    }
    if (!lstat.isFile() || !isExecutableFile(candidatePath)) return null;
    const realShim = safeRealpath(candidatePath);
    if (!realShim) return null;
    const content = fs.readFileSync(realShim, "utf8");
    const lines = content.split(/\r?\n/u);
    if (lines[0]?.trim() !== "#!/bin/sh") return null;
    const shimDir = path.dirname(realShim);
    const execTargets = new Set<string>();
    let commentTarget: string | null = null;
    for (let i = 1; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("#")) {
        const cm = /^#\s*cmd-shim-target=(.+)$/u.exec(trimmed);
        if (cm?.[1]) {
          const resolved = safeRealpath(cm[1].trim(), shimDir);
          if (!resolved) return null;
          commentTarget = resolved;
        }
        continue;
      }
      const execMatch = PNPM_SHIM_EXEC_RE.exec(trimmed);
      if (execMatch?.[1]) {
        const resolved = safeRealpath(path.resolve(shimDir, execMatch[1]));
        if (!resolved || !isExecutableFile(resolved)) return null;
        execTargets.add(resolved);
        continue;
      }
      if (!PNPM_SHIM_BOILERPLATE_RE.test(trimmed)) return null;
    }
    if (execTargets.size !== 1) return null;
    const [onlyTarget] = execTargets;
    if (commentTarget !== null && commentTarget !== onlyTarget) return null;
    return onlyTarget;
  } catch {
    return null;
  }
}

function isVerifiedInstalledBinShim(
  candidatePath: string,
  expectedBinReal: string,
  _expectedPkgRootReal: string | null,
): boolean {
  const realCandidate = safeRealpath(candidatePath);
  if (realCandidate && realCandidate === expectedBinReal) {
    return true;
  }
  const base = path.basename(candidatePath).toLowerCase();
  if (base !== "tiangong-lca" && base !== "tiangong-lca.cmd" && base !== "tiangong-lca.ps1") {
    return false;
  }
  const binDir = path.dirname(path.resolve(candidatePath));
  if (path.basename(binDir) !== ".bin") return false;
  const nodeModulesDir = path.dirname(binDir);
  if (path.basename(nodeModulesDir) !== "node_modules") return false;
  const verifiedTarget = resolveVerifiedBinShimTarget(candidatePath);
  return verifiedTarget !== null && verifiedTarget === expectedBinReal;
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveExecutableOnPath(
  name: string,
  env: NodeJS.ProcessEnv | undefined,
  searchDirs: readonly string[],
  options: { strictAbsolutePath?: boolean } = {},
): string | null {
  if (name.includes("/") || name.includes("\\")) return null;
  const pathValue = env?.PATH ?? env?.Path ?? process.env.PATH ?? "";
  if (!pathValue) return null;
  const cwdDirs = [...new Set([...searchDirs, process.cwd()])];
  for (const rawDir of pathValue.split(path.delimiter)) {
    if (rawDir === "") {
      // Fail closed on empty PATH segments before the resolved executable across all platforms.
      return null;
    }
    if (options.strictAbsolutePath && !path.isAbsolute(rawDir)) return null;
    const resolvedDirs = path.isAbsolute(rawDir)
      ? [rawDir]
      : cwdDirs.map((base) => path.resolve(base, rawDir));
    for (const dir of resolvedDirs) {
      for (const suffix of process.platform === "win32" ? ["", ".cmd", ".exe", ".ps1"] : [""]) {
        const candidate = path.join(dir, `${name}${suffix}`);
        if (isExecutableFile(candidate)) return candidate;
      }
    }
  }
  return null;
}

export function resolveCandidateInstalledCliPath(
  candidate: string | undefined,
  options: {
    binPath: string;
    packageRoot?: string;
    repoRoot?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    allowBareFileInCwd?: boolean;
    nodeScript?: boolean;
  },
): string | null {
  if (typeof candidate !== "string" || !candidate.trim()) return null;
  const expectedBinReal = safeRealpath(options.binPath);
  if (!expectedBinReal) return null;
  const expectedPkgRootReal = packageRootFromBinPath(options.binPath, options.packageRoot);
  const searchDirs = options.cwd
    ? [path.resolve(options.cwd)]
    : [
        ...new Set(
          [options.repoRoot, process.cwd()]
            .filter((value): value is string => Boolean(value))
            .map((value) => path.resolve(value)),
        ),
      ];

  const isBareName = !candidate.includes("/") && !candidate.includes("\\");
  if (!isBareName || options.allowBareFileInCwd || options.nodeScript) {
    for (const dir of searchDirs) {
      const resolved = path.isAbsolute(candidate)
        ? path.resolve(candidate)
        : path.resolve(dir, candidate);
      if (isVerifiedInstalledBinShim(resolved, expectedBinReal, expectedPkgRootReal)) {
        return resolved;
      }
    }
    if (!isBareName || options.nodeScript) return null;
  }

  const onPath = resolveExecutableOnPath(candidate, options.env, searchDirs);
  if (onPath && isVerifiedInstalledBinShim(onPath, expectedBinReal, expectedPkgRootReal)) {
    return onPath;
  }
  return null;
}

export function matchesInstalledTiangongCliBin(
  candidate: string | undefined,
  options: {
    binPath: string;
    packageRoot?: string;
    repoRoot?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  },
): boolean {
  return resolveCandidateInstalledCliPath(candidate, options) !== null;
}

export function resolveProjectBinShim(
  startDir: string,
  binName: string,
): { shimPath: string; targetReal: string } | null {
  const names =
    process.platform === "win32" ? [binName, `${binName}.cmd`, `${binName}.ps1`] : [binName];
  let dir = path.resolve(startDir);
  for (let i = 0; i < 20; i += 1) {
    const binDir = path.join(dir, "node_modules", ".bin");
    for (const name of names) {
      const candidate = path.join(binDir, name);
      if (!isExecutableFile(candidate)) continue;
      const targetReal = resolveVerifiedBinShimTarget(candidate);
      if (!targetReal) return null;
      return { shimPath: candidate, targetReal };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function resolveAuthorizedRetainedBinReal(options: {
  installedCli?: LocatedInstalledCli | null;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): Set<string> {
  const allowed = new Set<string>();
  if (options.installedCli && isRetainedLegacyCliRuntime(options.installedCli.packageVersion)) {
    const real = safeRealpath(options.installedCli.binPath);
    if (real) allowed.add(real);
  }
  const envBin =
    typeof options.env?.TIANGONG_LCA_CLI_BIN === "string"
      ? options.env.TIANGONG_LCA_CLI_BIN.trim()
      : "";
  if (envBin) {
    const isBare = !envBin.includes("/") && !envBin.includes("\\");
    const resolved = isBare
      ? resolveExecutableOnPath(envBin, options.env, [path.resolve(options.cwd)], {
          strictAbsolutePath: true,
        })
      : path.isAbsolute(envBin)
        ? path.resolve(envBin)
        : path.resolve(options.cwd, envBin);
    const target = resolved
      ? (resolveVerifiedBinShimTarget(resolved) ?? safeRealpath(resolved))
      : null;
    if (target) allowed.add(target);
  }
  return allowed;
}

export function locateCustomRetainedCliPackage(
  candidate: string,
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    allowBareFileInCwd?: boolean;
    nodeScript?: boolean;
    installedCli?: LocatedInstalledCli | null;
    requireAuthorizedBinding?: boolean;
  },
): { packageSpec: string; packageVersion: string; packageRoot: string; binPath: string } | null {
  if (!candidate.trim()) return null;
  const isBare = !candidate.includes("/") && !candidate.includes("\\");
  const strictPath = Boolean(options.requireAuthorizedBinding);
  const resolved = isBare
    ? options.nodeScript
      ? safeRealpath(path.resolve(options.cwd, candidate))
      : options.allowBareFileInCwd
        ? (safeRealpath(path.resolve(options.cwd, candidate)) ??
          resolveExecutableOnPath(candidate, options.env, [path.resolve(options.cwd)], {
            strictAbsolutePath: strictPath,
          }))
        : resolveExecutableOnPath(candidate, options.env, [path.resolve(options.cwd)], {
            strictAbsolutePath: strictPath,
          })
    : path.isAbsolute(candidate)
      ? path.resolve(candidate)
      : path.resolve(options.cwd, candidate);
  const realBin = resolved
    ? (resolveVerifiedBinShimTarget(resolved) ?? safeRealpath(resolved))
    : null;
  if (!realBin || !isExecutableFile(realBin)) return null;
  if (options.requireAuthorizedBinding) {
    const authorized = resolveAuthorizedRetainedBinReal(options);
    if (!authorized.has(realBin)) return null;
  }
  const rawExpectedSha = options.env?.FOUNDRY_RETAINED_CLI_SHA256;
  if (rawExpectedSha !== undefined) {
    const expectedSha =
      typeof rawExpectedSha === "string" ? rawExpectedSha.trim().toLowerCase() : "";
    if (!/^[a-f0-9]{64}$/u.test(expectedSha)) return null;
    const actualSha = createHash("sha256").update(fs.readFileSync(realBin)).digest("hex");
    if (actualSha !== expectedSha) return null;
  }
  let dir = path.dirname(realBin);
  for (let i = 0; i < 4; i += 1) {
    const pkgFile = path.join(dir, "package.json");
    if (fs.existsSync(pkgFile)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8")) as {
          name?: unknown;
          version?: unknown;
          bin?: unknown;
        };
        const version = typeof pkg.version === "string" ? pkg.version.trim() : "";
        const binEntry =
          typeof pkg.bin === "string"
            ? pkg.bin
            : pkg.bin && typeof pkg.bin === "object"
              ? (pkg.bin as Record<string, unknown>)["tiangong-lca"]
              : undefined;
        const declaredBinReal =
          typeof binEntry === "string" && binEntry.trim()
            ? safeRealpath(path.resolve(dir, binEntry))
            : null;
        if (
          pkg.name === "@tiangong-lca/cli" &&
          isRetainedLegacyCliRuntime(version) &&
          declaredBinReal === realBin
        ) {
          return {
            packageSpec: `${pkg.name}@${version}`,
            packageVersion: version,
            packageRoot: dir,
            binPath: realBin,
          };
        }
      } catch {
        return null;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function isVerifiedCurrentNode(
  token: string,
  cwd: string,
  env: NodeJS.ProcessEnv | undefined,
): boolean {
  const realExec = safeRealpath(process.execPath);
  if (!realExec) return false;
  if (token.includes("/") || token.includes("\\")) {
    const resolved = path.isAbsolute(token) ? token : path.resolve(cwd, token);
    return safeRealpath(resolved) === realExec;
  }
  const lower = token.toLowerCase();
  if (lower !== "node" && lower !== "node.exe") return false;
  const resolved = resolveExecutableOnPath(token, env, [path.resolve(cwd)], {
    strictAbsolutePath: true,
  });
  return Boolean(resolved && safeRealpath(resolved) === realExec);
}

const SCRIPT_SUFFIXES = new Set(["", ".cmd", ".exe", ".cjs", ".js", ".mjs"]);
const ALT_EXEC_LAUNCHER_RE = /^np[x](?:-cli)?(?:@[^/\\]+)?(?:\.(?:cmd|cjs|js|mjs))?$/u;
const NODE_VALUE_FLAGS = new Set(
  "-r --require --import --loader --experimental-loader -C --conditions --env-file --env-file-if-exists --input-type --title --redirect-warnings --heapsnapshot-signal --heapsnapshot-near-heap-limit --dns-result-order --max-old-space-size --max-semi-space-size --max-http-header-size --inspect-port --diagnostic-dir --openssl-config --icu-data-dir --v8-pool-size --cpu-prof-dir --cpu-prof-name --cpu-prof-interval --heap-prof-dir --heap-prof-name --heap-prof-interval --report-dir --report-directory --report-filename --report-signal --test-name-pattern --test-reporter --test-reporter-destination --test-shard --watch-path --network-family-autoselection-attempt-timeout --tls-cipher-list --tls-keylog --allow-fs-read --allow-fs-write --disable-proto --unhandled-rejections --trace-event-categories --trace-event-file-pattern".split(
    " ",
  ),
);

function matchesLauncherName(
  token: string | undefined,
  name: string,
  stripVersion = true,
): boolean {
  if (!token) return false;
  let base = path.basename(token).toLowerCase();
  if (stripVersion) {
    const at = base.indexOf("@");
    if (at > 0) base = base.slice(0, at);
  }
  return base.startsWith(name) && SCRIPT_SUFFIXES.has(base.slice(name.length));
}

export const isPnpmToken = (token: string | undefined) => matchesLauncherName(token, "pnpm");
export const isCorepackToken = (token: string | undefined) =>
  matchesLauncherName(token, "corepack", false);
export const isYarnToken = (token: string | undefined) => matchesLauncherName(token, "yarn");

export function isNpmFamilyLauncher(token: string | undefined): "npm" | "alt_exec" | null {
  if (!token) return null;
  if (matchesLauncherName(token, "npm") || matchesLauncherName(token, "npm-cli")) return "npm";
  return ALT_EXEC_LAUNCHER_RE.test(path.basename(token).toLowerCase()) ? "alt_exec" : null;
}

export function isNodeToken(token: string | undefined): boolean {
  if (!token) return false;
  const base = path.basename(token).toLowerCase();
  if (base === "node" || base === "node.exe") return true;
  const realTok = safeRealpath(token);
  const realExec = safeRealpath(process.execPath);
  return Boolean(realTok && realExec && realTok === realExec);
}

export function isEnvToken(token: string | undefined): boolean {
  if (!token) return false;
  const base = path.basename(token).toLowerCase();
  return base === "env" || base === "env.exe";
}

function isExistingFileAt(token: string, cwd: string): boolean {
  try {
    const resolved = path.isAbsolute(token) ? token : path.resolve(cwd, token);
    return fs.existsSync(resolved) && fs.statSync(resolved).isFile();
  } catch {
    return false;
  }
}

export function findNodeScriptIndex(
  command: readonly string[],
  effectiveCwd: string,
  isTargetScript: (token: string) => boolean,
): number {
  for (let i = 1; i < command.length; i += 1) {
    const token = command[i];
    if (token === "-e" || token === "--eval" || token === "-p" || token === "--print") return -1;
    if (token === "--") return i + 1 < command.length ? i + 1 : -1;
    if (NODE_VALUE_FLAGS.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      const next = command[i + 1];
      if (
        !token.includes("=") &&
        next &&
        !next.startsWith("-") &&
        !isTargetScript(next) &&
        !isExistingFileAt(next, effectiveCwd)
      ) {
        i += 1;
      }
      continue;
    }
    return i;
  }
  return -1;
}
