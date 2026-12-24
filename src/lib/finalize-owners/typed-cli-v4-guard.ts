import path from "node:path";
import { isTypedV4CliRuntime } from "../cli-compatibility-capabilities.ts";
import {
  findNodeScriptIndex,
  isCorepackToken,
  isEnvToken,
  isNodeToken,
  isNpmFamilyLauncher,
  isPnpmToken,
  isVerifiedCurrentNode,
  isYarnToken,
  locateCustomRetainedCliPackage,
  locateInstalledTiangongLcaCliBinary,
  matchesInstalledTiangongCliBin,
  resolveCandidateInstalledCliPath,
  resolveProjectBinShim,
  safeRealpath,
  type LocatedInstalledCli,
} from "./typed-cli-v4-bin-locate.ts";

export {
  locateCustomRetainedCliPackage,
  locateInstalledTiangongLcaCliBinary,
  matchesInstalledTiangongCliBin,
  resolveCandidateInstalledCliPath,
  type LocatedInstalledCli,
};

const REMOVED_V4_BATCH_VERBS = new Set([
  "dataset save-draft",
  "flow publish-version",
  "process save-draft",
  "lifecyclemodel save-draft",
  "dataset verify-remote",
]);

const OUTER_CLI_FLAGS = new Set(["--json", "--no-color", "--help", "-h", "--"]);

const PNPM_DIR_FLAGS = new Set(["-C", "--dir", "--prefix"]);
const PNPM_SAFE_BOOL_FLAGS = new Set(["--silent", "-s", "--color", "--no-color"]);
const YARN_SAFE_BOOL_FLAGS = new Set(["--silent", "-s"]);
const NPM_SAFE_BOOL_FLAGS = new Set(["-y", "--yes", "--no", "--quiet", "-q", "--silent", "-s"]);
const NPM_SAFE_VALUE_FLAGS = new Set(["--loglevel", "-L"]);

type LauncherStep =
  | { kind: "ambiguous" }
  | {
      kind: "env" | "corepack";
      nextArgv: readonly string[];
      nextCwd: string;
      nextEnv: NodeJS.ProcessEnv | undefined;
    }
  | {
      kind: "project";
      packageDir: string;
      execCwd: string;
      token: string;
      restArgv: readonly string[];
      nextEnv: NodeJS.ProcessEnv | undefined;
    };

function unwrapLauncherStep(
  argv: readonly string[],
  effectiveCwd: string,
  effectiveEnv: NodeJS.ProcessEnv | undefined,
): LauncherStep | null {
  if (argv.length === 0) return null;
  const head = argv[0];

  if (isEnvToken(head)) {
    let nextEnv: NodeJS.ProcessEnv = { ...(effectiveEnv ?? {}) };
    let nextCwd = effectiveCwd;
    let optionsEnded = false;
    let i = 1;
    while (i < argv.length) {
      const token = argv[i];
      if (!optionsEnded) {
        if (token === "--") {
          optionsEnded = true;
          i += 1;
          continue;
        }
        if (token === "-" || token === "-i" || token === "--ignore-environment") {
          nextEnv = {};
          i += 1;
          continue;
        }
        if (
          token === "-S" ||
          token === "--split-string" ||
          token.startsWith("-S") ||
          token.startsWith("--split-string=")
        ) {
          return { kind: "ambiguous" };
        }
        if (token === "-u" || token === "--unset" || token === "-C" || token === "--chdir") {
          if (!argv[i + 1]) return { kind: "ambiguous" };
          if (token === "-C" || token === "--chdir") nextCwd = path.resolve(nextCwd, argv[i + 1]);
          else delete nextEnv[argv[i + 1]];
          i += 2;
          continue;
        }
        if (token.startsWith("--chdir=")) {
          const dir = token.slice("--chdir=".length);
          if (!dir) return { kind: "ambiguous" };
          nextCwd = path.resolve(nextCwd, dir);
          i += 1;
          continue;
        }
        if (token.startsWith("--unset=")) {
          delete nextEnv[token.slice("--unset=".length)];
          i += 1;
          continue;
        }
        if (token.startsWith("-") && !token.startsWith("--") && token.length > 2) {
          for (let j = 1; j < token.length; j += 1) {
            const ch = token[j];
            if (ch === "i") nextEnv = {};
            else if (ch === "C") {
              const attached = token.slice(j + 1);
              if (attached) nextCwd = path.resolve(nextCwd, attached);
              else if (argv[i + 1]) {
                nextCwd = path.resolve(nextCwd, argv[i + 1]);
                i += 1;
              } else return { kind: "ambiguous" };
              break;
            } else if (ch === "u") {
              const attached = token.slice(j + 1);
              if (attached) delete nextEnv[attached];
              else if (argv[i + 1]) {
                delete nextEnv[argv[i + 1]];
                i += 1;
              } else return { kind: "ambiguous" };
              break;
            } else return { kind: "ambiguous" };
          }
          i += 1;
          continue;
        }
        if (token.startsWith("-")) return { kind: "ambiguous" };
      }
      const eq = token.indexOf("=");
      if (eq > 0 && !token.slice(0, eq).includes("/") && !token.slice(0, eq).includes("\\")) {
        nextEnv[token.slice(0, eq)] = token.slice(eq + 1);
        i += 1;
        continue;
      }
      break;
    }
    if (i >= argv.length) return { kind: "ambiguous" };
    return { kind: "env", nextArgv: argv.slice(i), nextCwd, nextEnv };
  }

  if (isCorepackToken(head)) {
    for (let i = 1; i < argv.length; i += 1) {
      const token = argv[i];
      if (token === "--") continue;
      if (token.startsWith("-")) return { kind: "ambiguous" };
      if (isPnpmToken(token) || isYarnToken(token) || isNpmFamilyLauncher(token)) {
        return {
          kind: "corepack",
          nextArgv: argv.slice(i),
          nextCwd: effectiveCwd,
          nextEnv: effectiveEnv,
        };
      }
      return { kind: "ambiguous" };
    }
    return { kind: "ambiguous" };
  }

  const projectStep = (
    explicitDir: string | null,
    changesExecCwd: boolean,
    token: string,
    restArgv: readonly string[],
  ): LauncherStep => {
    const packageDir = explicitDir ? path.resolve(effectiveCwd, explicitDir) : effectiveCwd;
    const execCwd = changesExecCwd ? packageDir : effectiveCwd;
    const binDir = path.join(packageDir, "node_modules", ".bin");
    const existingPath = effectiveEnv?.PATH ?? effectiveEnv?.Path ?? "";
    const nextEnv: NodeJS.ProcessEnv = {
      ...(effectiveEnv ?? {}),
      PATH: existingPath ? `${binDir}${path.delimiter}${existingPath}` : binDir,
    };
    return { kind: "project", packageDir, execCwd, token, restArgv, nextEnv };
  };

  if (isPnpmToken(head)) {
    let explicitDir: string | null = null;
    let sawExec = false;
    for (let i = 1; i < argv.length; i += 1) {
      const token = argv[i];
      if (token === "--") continue;
      if (!sawExec && token === "exec") {
        sawExec = true;
        continue;
      }
      if (PNPM_DIR_FLAGS.has(token)) {
        const val = argv[i + 1];
        if (!val) return { kind: "ambiguous" };
        explicitDir = val;
        i += 1;
        continue;
      }
      if (token.startsWith("--dir=") || token.startsWith("--prefix=")) {
        const val = token.slice(token.indexOf("=") + 1);
        if (!val) return { kind: "ambiguous" };
        explicitDir = val;
        continue;
      }
      if (PNPM_SAFE_BOOL_FLAGS.has(token)) continue;
      if (token.startsWith("-")) return { kind: "ambiguous" };
      if (!sawExec && token !== "tiangong-lca" && token !== "tiangong-lca.cmd") {
        return { kind: "ambiguous" };
      }
      return projectStep(explicitDir, true, token, argv.slice(i + 1));
    }
    return { kind: "ambiguous" };
  }

  if (isYarnToken(head)) {
    let explicitDir: string | null = null;
    let sawExec = false;
    for (let i = 1; i < argv.length; i += 1) {
      const token = argv[i];
      if (token === "--") continue;
      if (!sawExec && token === "exec") {
        sawExec = true;
        continue;
      }
      if (token === "--cwd" || token === "-C") {
        const val = argv[i + 1];
        if (!val) return { kind: "ambiguous" };
        explicitDir = val;
        i += 1;
        continue;
      }
      if (token.startsWith("--cwd=")) {
        const val = token.slice("--cwd=".length);
        if (!val) return { kind: "ambiguous" };
        explicitDir = val;
        continue;
      }
      if (YARN_SAFE_BOOL_FLAGS.has(token)) continue;
      if (token.startsWith("-")) return { kind: "ambiguous" };
      if (!sawExec && token !== "tiangong-lca" && token !== "tiangong-lca.cmd") {
        return { kind: "ambiguous" };
      }
      return projectStep(explicitDir, true, token, argv.slice(i + 1));
    }
    return { kind: "ambiguous" };
  }

  const npmKind = isNpmFamilyLauncher(head);
  if (npmKind) {
    let explicitDir: string | null = null;
    let sawExec = npmKind === "alt_exec";
    for (let i = 1; i < argv.length; i += 1) {
      const token = argv[i];
      if (token === "--") continue;
      if (token === "--prefix" || token === "-C") {
        const val = argv[i + 1];
        if (!val) return { kind: "ambiguous" };
        explicitDir = val;
        i += 1;
        continue;
      }
      if (token.startsWith("--prefix=")) {
        const val = token.slice("--prefix=".length);
        if (!val) return { kind: "ambiguous" };
        explicitDir = val;
        continue;
      }
      if (NPM_SAFE_VALUE_FLAGS.has(token)) {
        if (!argv[i + 1]) return { kind: "ambiguous" };
        i += 1;
        continue;
      }
      if (token.startsWith("--loglevel=")) continue;
      if (NPM_SAFE_BOOL_FLAGS.has(token)) continue;
      if (token.startsWith("-")) return { kind: "ambiguous" };
      if (!sawExec) {
        if (token === "exec" || token === "x") {
          sawExec = true;
          continue;
        }
        return { kind: "ambiguous" };
      }
      return projectStep(explicitDir, false, token, argv.slice(i + 1));
    }
    return { kind: "ambiguous" };
  }

  return null;
}

function isAnyPackageLauncher(token: string | undefined): boolean {
  return (
    isPnpmToken(token) ||
    isCorepackToken(token) ||
    isYarnToken(token) ||
    isNpmFamilyLauncher(token) !== null
  );
}

export function resolveEffectiveCommandCwd(
  command: readonly string[],
  initialCwd: string,
): string | null {
  let argv = command;
  let cwd = path.resolve(initialCwd);
  for (let depth = 0; depth <= 6 && argv.length > 0; depth += 1) {
    const step = unwrapLauncherStep(argv, cwd, undefined);
    if (step) {
      if (step.kind === "ambiguous") return null;
      if (depth === 6) return null;
      if (step.kind === "project") {
        cwd = step.execCwd;
        argv = [step.token, ...step.restArgv];
      } else {
        cwd = step.nextCwd;
        argv = step.nextArgv;
      }
      continue;
    }
    if (isEnvToken(argv[0]) || isAnyPackageLauncher(argv[0])) return null;
    if (isNodeToken(argv[0])) {
      const idx = findNodeScriptIndex(argv, cwd, isAnyPackageLauncher);
      if (idx > 0 && isAnyPackageLauncher(argv[idx])) {
        if (depth === 6) return null;
        argv = argv.slice(idx);
        continue;
      }
    }
    break;
  }
  return cwd;
}

export type ResolvedCommandTarget =
  | {
      kind: "v4";
      binPath: string;
      verbArgv: readonly string[];
      cwd: string;
      env: NodeJS.ProcessEnv | undefined;
    }
  | {
      kind: "retained";
      binPath: string;
      verbArgv: readonly string[];
      cwd: string;
      env: NodeJS.ProcessEnv | undefined;
      packageVersion: string;
    }
  | {
      kind: "unqualified";
      executable: string;
      verbArgv: readonly string[];
      cwd: string;
      env: NodeJS.ProcessEnv | undefined;
    }
  | { kind: "non_script"; executable: string; cwd: string; env: NodeJS.ProcessEnv | undefined }
  | { kind: "ambiguous" }
  | { kind: "empty" };

export function resolveCommandTarget(
  command: readonly string[],
  options: {
    installedCli: LocatedInstalledCli | null;
    repoRoot?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    strictExecution?: boolean;
  },
): ResolvedCommandTarget {
  const installedV4 =
    options.installedCli && isTypedV4CliRuntime(options.installedCli.packageVersion)
      ? options.installedCli
      : null;
  const installedV4Real = installedV4
    ? (safeRealpath(installedV4.binPath) ?? installedV4.binPath)
    : "";
  const initialCwd = path.resolve(options.cwd ?? options.repoRoot ?? process.cwd());
  const strict = Boolean(options.strictExecution);

  const walk = (
    argv: readonly string[],
    effectiveCwd: string,
    effectiveEnv: NodeJS.ProcessEnv | undefined,
    depth: number,
    viaEnv: boolean,
  ): ResolvedCommandTarget => {
    if (argv.length === 0) return { kind: "empty" };
    if (depth > 6) return { kind: "ambiguous" };
    const head = argv[0];
    const matchOpts = installedV4
      ? {
          binPath: installedV4.binPath,
          packageRoot: installedV4.packageRoot,
          repoRoot: options.repoRoot,
          cwd: effectiveCwd,
          env: effectiveEnv,
        }
      : null;

    const step = unwrapLauncherStep(argv, effectiveCwd, effectiveEnv);
    if (step) {
      if (step.kind === "ambiguous") return { kind: "ambiguous" };
      if (strict) {
        return {
          kind: "unqualified",
          executable: head,
          verbArgv: argv.slice(1),
          cwd: effectiveCwd,
          env: effectiveEnv,
        };
      }
      if (step.kind === "project") {
        const isBareCli = step.token === "tiangong-lca" || step.token === "tiangong-lca.cmd";
        if (isBareCli) {
          const shim = resolveProjectBinShim(step.packageDir, step.token);
          if (shim) {
            if (
              matchOpts &&
              matchesInstalledTiangongCliBin(shim.shimPath, { ...matchOpts, cwd: step.execCwd })
            ) {
              return {
                kind: "v4",
                binPath: installedV4Real,
                verbArgv: step.restArgv,
                cwd: step.execCwd,
                env: step.nextEnv,
              };
            }
            const retained = !viaEnv
              ? locateCustomRetainedCliPackage(shim.targetReal, {
                  cwd: step.execCwd,
                  env: step.nextEnv,
                  installedCli: options.installedCli,
                  requireAuthorizedBinding: true,
                })
              : null;
            if (retained) {
              return {
                kind: "retained",
                binPath: retained.binPath,
                verbArgv: step.restArgv,
                cwd: step.execCwd,
                env: step.nextEnv,
                packageVersion: retained.packageVersion,
              };
            }
          }
          return {
            kind: "unqualified",
            executable: step.token,
            verbArgv: step.restArgv,
            cwd: step.execCwd,
            env: step.nextEnv,
          };
        }
        if (
          matchOpts &&
          matchesInstalledTiangongCliBin(step.token, { ...matchOpts, cwd: step.execCwd })
        ) {
          return {
            kind: "v4",
            binPath: installedV4Real,
            verbArgv: step.restArgv,
            cwd: step.execCwd,
            env: step.nextEnv,
          };
        }
        return walk([step.token, ...step.restArgv], step.execCwd, step.nextEnv, depth + 1, viaEnv);
      }
      return walk(
        step.nextArgv,
        step.nextCwd,
        step.nextEnv,
        depth + 1,
        viaEnv || step.kind === "env",
      );
    }

    if (isNodeToken(head)) {
      const isLauncherOrCli = (candidate: string): boolean =>
        Boolean(
          matchOpts &&
          resolveCandidateInstalledCliPath(candidate, { ...matchOpts, nodeScript: true }) !== null,
        ) ||
        locateCustomRetainedCliPackage(candidate, {
          cwd: effectiveCwd,
          env: effectiveEnv,
          nodeScript: true,
        }) !== null ||
        isAnyPackageLauncher(candidate);
      const scriptIdx = findNodeScriptIndex(argv, effectiveCwd, isLauncherOrCli);
      if (scriptIdx <= 0) {
        return { kind: "non_script", executable: head, cwd: effectiveCwd, env: effectiveEnv };
      }
      const script = argv[scriptIdx];
      const cleanNode =
        !viaEnv && scriptIdx === 1 && isVerifiedCurrentNode(head, effectiveCwd, effectiveEnv);
      if (
        matchOpts &&
        resolveCandidateInstalledCliPath(script, { ...matchOpts, nodeScript: true }) !== null
      ) {
        if (strict && !cleanNode) {
          return {
            kind: "unqualified",
            executable: head,
            verbArgv: argv.slice(scriptIdx + 1),
            cwd: effectiveCwd,
            env: effectiveEnv,
          };
        }
        return {
          kind: "v4",
          binPath: installedV4Real,
          verbArgv: argv.slice(scriptIdx + 1),
          cwd: effectiveCwd,
          env: effectiveEnv,
        };
      }
      if (isAnyPackageLauncher(script)) {
        if (strict) {
          return {
            kind: "unqualified",
            executable: head,
            verbArgv: argv.slice(scriptIdx + 1),
            cwd: effectiveCwd,
            env: effectiveEnv,
          };
        }
        return walk(
          argv.slice(scriptIdx),
          effectiveCwd,
          effectiveEnv,
          depth + 1,
          viaEnv || !cleanNode,
        );
      }
      const retained = cleanNode
        ? locateCustomRetainedCliPackage(script, {
            cwd: effectiveCwd,
            env: effectiveEnv,
            nodeScript: true,
            installedCli: options.installedCli,
            requireAuthorizedBinding: true,
          })
        : null;
      if (retained) {
        return {
          kind: "retained",
          binPath: retained.binPath,
          verbArgv: argv.slice(scriptIdx + 1),
          cwd: effectiveCwd,
          env: effectiveEnv,
          packageVersion: retained.packageVersion,
        };
      }
      return {
        kind: "unqualified",
        executable: script,
        verbArgv: argv.slice(scriptIdx + 1),
        cwd: effectiveCwd,
        env: effectiveEnv,
      };
    }

    if (matchOpts && matchesInstalledTiangongCliBin(head, matchOpts)) {
      return {
        kind: "v4",
        binPath: installedV4Real,
        verbArgv: argv.slice(1),
        cwd: effectiveCwd,
        env: effectiveEnv,
      };
    }
    const retained = !viaEnv
      ? locateCustomRetainedCliPackage(head, {
          cwd: effectiveCwd,
          env: effectiveEnv,
          installedCli: options.installedCli,
          requireAuthorizedBinding: true,
        })
      : null;
    if (retained) {
      return {
        kind: "retained",
        binPath: retained.binPath,
        verbArgv: argv.slice(1),
        cwd: effectiveCwd,
        env: effectiveEnv,
        packageVersion: retained.packageVersion,
      };
    }
    return {
      kind: "unqualified",
      executable: head,
      verbArgv: argv.slice(1),
      cwd: effectiveCwd,
      env: effectiveEnv,
    };
  };

  return walk(command, initialCwd, options.env, 0, false);
}

function extractRemovedV4Verb(argv: readonly string[]): string | null {
  const positional: string[] = [];
  for (const token of argv) {
    if (OUTER_CLI_FLAGS.has(token) || token.startsWith("-")) continue;
    positional.push(token);
    if (positional.length === 2) break;
  }
  const verb = positional.join(" ");
  return REMOVED_V4_BATCH_VERBS.has(verb) ? verb : null;
}

export function detectRemovedV4BatchCommandWithInstalledCli(
  command: readonly string[],
  options: {
    installedCli: LocatedInstalledCli | null;
    repoRoot?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  },
): string | null {
  const outcome = resolveCommandTarget(command, options);
  if (outcome.kind === "ambiguous") return "unsupported_launcher_syntax";
  if (outcome.kind === "retained" || outcome.kind === "empty" || outcome.kind === "non_script") {
    return null;
  }

  const verb = extractRemovedV4Verb(outcome.verbArgv);
  if (!verb) return null;
  return outcome.kind === "v4" ? verb : `unqualified_cli_runtime:${verb}`;
}

export function detectRemovedV4BatchForPrefixAndCliArgs(
  cliPrefix: readonly string[],
  cliArgs: readonly string[],
  options: {
    installedCli: LocatedInstalledCli | null;
    repoRoot?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  },
): string | null {
  const direct = detectRemovedV4BatchCommandWithInstalledCli([...cliPrefix, ...cliArgs], options);
  if (direct) return direct;
  const directVerb = extractRemovedV4Verb(cliArgs);
  if (!directVerb) return null;
  const prefixOutcome = resolveCommandTarget(cliPrefix, { ...options, strictExecution: true });
  if (prefixOutcome.kind === "retained" && prefixOutcome.verbArgv.length === 0) return null;
  return prefixOutcome.kind === "v4"
    ? directVerb
    : prefixOutcome.kind === "ambiguous"
      ? "unsupported_launcher_syntax"
      : `unqualified_cli_runtime:${directVerb}`;
}

export function buildRemovedV4RuntimeStage(input: {
  stage: string;
  cli: {
    command: string;
    display: string;
    spawn_args: string[];
    package: string | null;
  };
  cliArgs: string[];
  repoRoot: string;
  cwd?: string;
  env: NodeJS.ProcessEnv;
  resolveInstalled: () => LocatedInstalledCli;
}) {
  let installedCli: LocatedInstalledCli | null = null;
  try {
    installedCli = input.resolveInstalled();
  } catch {
    installedCli = locateInstalledTiangongLcaCliBinary(input.repoRoot);
  }
  const resolveOpts = {
    installedCli,
    repoRoot: input.repoRoot,
    cwd: input.cwd ?? input.repoRoot,
    env: input.env,
  };
  const tailMatches =
    input.cli.spawn_args.length >= input.cliArgs.length &&
    input.cliArgs.every(
      (arg, idx) =>
        input.cli.spawn_args[input.cli.spawn_args.length - input.cliArgs.length + idx] === arg,
    );
  const prefixArgs = tailMatches
    ? input.cli.spawn_args.slice(0, input.cli.spawn_args.length - input.cliArgs.length)
    : [];
  const removedVerb =
    detectRemovedV4BatchCommandWithInstalledCli(
      [input.cli.command, ...input.cli.spawn_args],
      resolveOpts,
    ) ??
    detectRemovedV4BatchForPrefixAndCliArgs(
      [input.cli.command, ...prefixArgs],
      input.cliArgs,
      resolveOpts,
    );
  if (!removedVerb) return null;
  return {
    stage: input.stage,
    command: input.cli.display,
    executable: input.cli.command,
    args: input.cli.spawn_args,
    cli_args: input.cliArgs,
    cli_package: input.cli.package,
    exit_code: 2,
    spawned: false,
    stderr: `Installed @tiangong-lca/cli@0.4.6 removed legacy command '${removedVerb}'.`,
    report: {
      status: "failed",
      error_code: "cli_v4_legacy_batch_command_removed",
      removed_command: removedVerb,
    },
    report_file: null,
  };
}
