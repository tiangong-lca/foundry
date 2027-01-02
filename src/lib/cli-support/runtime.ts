import {
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  assertRuntimeObservationMatches,
  inspectCliRuntime,
  runtimePlatform,
  validateRuntimeExpectation,
} from "./lib/runtime/descriptor.ts";
import { runtimeError } from "./lib/runtime/files.ts";
import {
  CLI_RUNTIME_DESCRIPTOR_SCHEMA,
  CLI_RUNTIME_EXPECTATION_SCHEMA,
  RUNTIME_PLATFORMS,
  type CliRuntimeDescriptor,
  type RuntimeFileFact,
  type RuntimePlatform,
} from "./lib/runtime/types.ts";

export { CLI_RUNTIME_DESCRIPTOR_SCHEMA, CLI_RUNTIME_EXPECTATION_SCHEMA, RUNTIME_PLATFORMS };
export type {
  CliRuntimeDescriptor,
  CliRuntimeExpectation,
  RuntimeFileFact,
  RuntimePlatform,
} from "./lib/runtime/types.ts";

export type StandaloneCliRuntimeDescriptor = Readonly<{
  schema: typeof CLI_RUNTIME_DESCRIPTOR_SCHEMA;
  scope: "cli-binary";
  package: Readonly<{
    name: "@tiangong-lca/cli";
    version: string;
    root: string;
    manifest_sha256: string;
  }>;
  platform: RuntimePlatform;
  binary: Readonly<{ executable: string; bytes: number; sha256: string }>;
  command: Readonly<{ executable: string; argv: readonly string[] }>;
  files: readonly RuntimeFileFact[];
  content_sha256: string;
}>;

export type StandaloneCliRuntimeExpectation = Readonly<{
  schema: typeof CLI_RUNTIME_EXPECTATION_SCHEMA;
  package_version: string;
  platform?: RuntimePlatform;
  binary_sha256?: string;
  content_sha256: string;
}>;

export type StandaloneDescribeSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
) => Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr" | "error">;

const SHA256_RE = /^[a-f0-9]{64}$/u;
const SEMVER_RE = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/u;

function sha256Hex(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function resolveInstalledCliPackageRoot(): string {
  try {
    const publicBin = createRequire(import.meta.url).resolve(
      "@tiangong-lca/cli/bin/tiangong-lca.js",
    );
    return fs.realpathSync(path.resolve(path.dirname(publicBin), ".."));
  } catch {
    return runtimeError(
      "RUNTIME_PACKAGE_INVALID",
      "Unable to locate installed @tiangong-lca/cli package root.",
    );
  }
}

/** Observe the installed CLI package without reading user configuration or accessing the network. */
export function describeCliRuntime(): CliRuntimeDescriptor {
  return inspectCliRuntime(resolveInstalledCliPackageRoot(), {
    executable: process.execPath,
    version: process.versions.node,
    platform: process.platform,
    arch: process.arch,
  });
}

/** The caller supplies independently trusted expected release facts. This grants no account permission. */
export function assertCliRuntimeMatches(expected: unknown): CliRuntimeDescriptor {
  validateRuntimeExpectation(expected);
  return assertRuntimeObservationMatches(describeCliRuntime(), expected);
}

/** Observe a standalone native Rust tiangong-lca binary and cross-check on-disk bytes before trusting its descriptor. */
export function describeStandaloneCliRuntime(
  binaryPath: string,
  options?: {
    spawnImpl?: StandaloneDescribeSpawn;
    env?: NodeJS.ProcessEnv;
    platform?: string;
    arch?: string;
  },
): StandaloneCliRuntimeDescriptor {
  if (!path.isAbsolute(binaryPath) || !fs.existsSync(binaryPath)) {
    runtimeError(
      "RUNTIME_BINARY_MISSING",
      "Standalone CLI binary path must exist and be absolute.",
    );
  }
  const realBinary = fs.realpathSync(binaryPath);
  if (!fs.lstatSync(realBinary).isFile()) {
    runtimeError(
      "RUNTIME_BINARY_INVALID",
      "Standalone CLI binary path must refer to a regular file.",
    );
  }
  const hostPlatform = runtimePlatform(
    options?.platform ?? process.platform,
    options?.arch ?? process.arch,
  );
  const binaryBytes = fs.readFileSync(realBinary);
  const binarySha = sha256Hex(binaryBytes);
  const fileFact: RuntimeFileFact = Object.freeze({
    path: path.basename(realBinary),
    bytes: binaryBytes.byteLength,
    sha256: binarySha,
  });
  const contentSha = sha256Hex(JSON.stringify([fileFact]));
  const spawnImpl =
    options?.spawnImpl ??
    ((cmd: string, argv: readonly string[], spawnOpts: SpawnSyncOptionsWithStringEncoding) =>
      spawnSync(cmd, [...argv], spawnOpts));
  const result = spawnImpl(realBinary, ["runtime", "describe", "--json"], {
    cwd: path.dirname(realBinary),
    encoding: "utf8",
    shell: false,
    stdio: "pipe",
    env: options?.env ?? process.env,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    runtimeError(
      "RUNTIME_DESCRIBE_FAILED",
      `Standalone CLI runtime describe failed: ${result.error?.message ?? result.stderr.trim()}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    runtimeError("RUNTIME_DESCRIPTOR_INVALID", "Standalone CLI returned invalid descriptor JSON.");
  }
  const record = parsed as Record<string, unknown> | null;
  const pkg = record?.package as Record<string, unknown> | undefined;
  const bin = record?.binary as Record<string, unknown> | undefined;
  const cmd = record?.command as Record<string, unknown> | undefined;
  if (
    !record ||
    typeof record !== "object" ||
    Array.isArray(record) ||
    record.schema !== CLI_RUNTIME_DESCRIPTOR_SCHEMA ||
    record.scope !== "cli-binary" ||
    pkg?.name !== "@tiangong-lca/cli" ||
    typeof pkg.version !== "string" ||
    !SEMVER_RE.test(pkg.version) ||
    typeof pkg.root !== "string" ||
    !path.isAbsolute(pkg.root) ||
    fs.realpathSync(pkg.root) !== path.dirname(realBinary) ||
    record.platform !== hostPlatform ||
    bin?.sha256 !== binarySha ||
    bin.bytes !== binaryBytes.byteLength ||
    record.content_sha256 !== contentSha ||
    typeof cmd?.executable !== "string" ||
    !path.isAbsolute(cmd.executable) ||
    fs.realpathSync(cmd.executable) !== realBinary ||
    !Array.isArray(cmd.argv) ||
    cmd.argv.length !== 0
  ) {
    runtimeError(
      "RUNTIME_DESCRIPTOR_MISMATCH",
      "Standalone CLI descriptor failed on-disk identity verification.",
    );
  }
  return Object.freeze({
    schema: CLI_RUNTIME_DESCRIPTOR_SCHEMA,
    scope: "cli-binary",
    package: Object.freeze({
      name: "@tiangong-lca/cli",
      version: pkg.version,
      root: path.dirname(realBinary),
      manifest_sha256: binarySha,
    }),
    platform: hostPlatform,
    binary: Object.freeze({
      executable: realBinary,
      bytes: binaryBytes.byteLength,
      sha256: binarySha,
    }),
    command: Object.freeze({
      executable: realBinary,
      argv: Object.freeze([]),
    }),
    files: Object.freeze([fileFact]),
    content_sha256: contentSha,
  });
}

/** Verify a standalone native Rust tiangong-lca binary against an independently trusted expectation. */
export function assertStandaloneCliRuntimeMatches(
  binaryPath: string,
  expected: unknown,
  options?: {
    spawnImpl?: StandaloneDescribeSpawn;
    env?: NodeJS.ProcessEnv;
    platform?: string;
    arch?: string;
  },
): StandaloneCliRuntimeDescriptor {
  if (!expected || typeof expected !== "object" || Array.isArray(expected)) {
    runtimeError(
      "RUNTIME_EXPECTATION_INVALID",
      "Select exact runtime facts from a trusted release manifest.",
    );
  }
  const exp = expected as Record<string, unknown>;
  if ("node_version" in exp || "node_sha256" in exp) {
    runtimeError(
      "RUNTIME_EXPECTATION_INVALID",
      "Standalone CLI binary cannot satisfy a Node-bound runtime expectation.",
    );
  }
  if (
    exp.schema !== CLI_RUNTIME_EXPECTATION_SCHEMA ||
    typeof exp.package_version !== "string" ||
    !SEMVER_RE.test(exp.package_version) ||
    typeof exp.content_sha256 !== "string" ||
    !SHA256_RE.test(exp.content_sha256) ||
    (exp.platform !== undefined && !RUNTIME_PLATFORMS.includes(exp.platform as RuntimePlatform)) ||
    (exp.binary_sha256 !== undefined &&
      (typeof exp.binary_sha256 !== "string" || !SHA256_RE.test(exp.binary_sha256)))
  ) {
    runtimeError(
      "RUNTIME_EXPECTATION_INVALID",
      "Select exact standalone runtime facts from a trusted release manifest.",
    );
  }
  // Pre-check on-disk bytes before executing the binary so tampered files never run.
  if (!path.isAbsolute(binaryPath) || !fs.existsSync(binaryPath)) {
    runtimeError(
      "RUNTIME_BINARY_MISSING",
      "Standalone CLI binary path must exist and be absolute.",
    );
  }
  const realBinary = fs.realpathSync(binaryPath);
  if (!fs.lstatSync(realBinary).isFile()) {
    runtimeError(
      "RUNTIME_BINARY_INVALID",
      "Standalone CLI binary path must refer to a regular file.",
    );
  }
  const binaryBytes = fs.readFileSync(realBinary);
  const binarySha = sha256Hex(binaryBytes);
  const contentSha = sha256Hex(
    JSON.stringify([
      { path: path.basename(realBinary), bytes: binaryBytes.byteLength, sha256: binarySha },
    ]),
  );
  if (
    contentSha !== exp.content_sha256 ||
    (exp.binary_sha256 !== undefined && binarySha !== exp.binary_sha256)
  ) {
    runtimeError(
      "RUNTIME_IDENTITY_MISMATCH",
      "Standalone CLI binary bytes do not match the selected release expectation.",
    );
  }
  const actual = describeStandaloneCliRuntime(realBinary, options);
  if (
    actual.package.version !== exp.package_version ||
    (exp.platform !== undefined && actual.platform !== exp.platform)
  ) {
    runtimeError(
      "RUNTIME_IDENTITY_MISMATCH",
      "Standalone CLI version or platform does not match the selected release expectation.",
    );
  }
  return actual;
}

export {
  parseRuntimeManifest,
  trustRuntimeManifest,
  loadTrustedRuntimeManifest,
  assertWorkspaceCompatibility,
  copyTrustedRuntimeManifestBytes,
} from "./lib/runtime/manifest.ts";
export {
  RUNTIME_MANIFEST_SCHEMA,
  RUNTIME_BOOTSTRAP_PROTOCOL,
  RUNTIME_ARCHIVE_FORMAT,
  RUNTIME_HOST_CONTEXT_PROTOCOL,
} from "./lib/runtime/manifest-types.ts";
export type {
  RuntimeManifest,
  RuntimeComponent,
  RuntimeLaunch,
  ComponentFile,
  TrustedRuntimeManifest,
  RuntimeHost,
  RuntimeHostContext,
  WorkspaceCompatibility,
} from "./lib/runtime/manifest-types.ts";
export {
  ensureRuntimeComponents,
  inspectRuntimeComponents,
  pruneRuntimeComponents,
} from "./lib/runtime/manager.ts";
export type {
  RuntimeManagerOptions,
  RuntimeManagerReport,
  RuntimeComponentStatus,
} from "./lib/runtime/manager.ts";

export { executeRuntimeLaunch } from "./lib/runtime/execute.ts";
export type { RuntimeExecutionOptions, RuntimeExecutionSpawn } from "./lib/runtime/execute.ts";
export { receiveRuntimeHostContext } from "./lib/runtime/host-context.ts";
export { writeRuntimeComponentArchive } from "./lib/runtime/archive-writer.ts";
