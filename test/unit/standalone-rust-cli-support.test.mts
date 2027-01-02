import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertStandaloneCliRuntimeMatches,
  CLI_RUNTIME_DESCRIPTOR_SCHEMA,
  CLI_RUNTIME_EXPECTATION_SCHEMA,
  describeStandaloneCliRuntime,
} from "../../src/lib/cli-support/runtime.ts";
import { resolveBundledFoundryTidasSchemaSource } from "../../src/lib/foundry-tidas-source.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (/\.(?:ts|mts|cts)$/u.test(entry.name)) out.push(full);
  }
  return out;
}

test("Foundry src/ and devops/ have zero imports of the 4 retired @tiangong-lca/cli TS library subpaths", () => {
  const forbidden =
    /(?:from\s+|import\s*\(\s*|import\.meta\.resolve\s*\(\s*)["']@tiangong-lca\/cli\/(?:auth-identity-receipt|command-spec|batch|runtime)["']/u;
  const hits: string[] = [];
  for (const top of ["src", "devops"]) {
    for (const file of walkTs(path.join(repoRoot, top))) {
      const content = fs.readFileSync(file, "utf8");
      if (forbidden.test(content)) {
        hits.push(path.relative(repoRoot, file));
      }
    }
  }
  assert.deepEqual(hits, []);
});

test("Foundry vendored TIDAS 0.2.3 schemas verify against their pinned SHA-256 manifest", () => {
  const bundled = resolveBundledFoundryTidasSchemaSource();
  assert.equal(bundled.tidasSpecSource.spec_version, "0.2.3");
  assert.equal(bundled.tidasSpecSource.schemas.length, 18);
  assert.equal(fs.existsSync(path.join(bundled.schemaDir, "tidas_processes.json")), true);
});

test("standalone native Rust CLI binary descriptor verification fails closed on tampering and Node expectations", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-standalone-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binName = process.platform === "win32" ? "tiangong-lca.exe" : "tiangong-lca";
  const binPath = path.join(dir, binName);
  const bytes = Buffer.from("synthetic-standalone-rust-cli-binary");
  fs.writeFileSync(binPath, bytes);
  const realBin = fs.realpathSync(binPath);
  const binSha = sha256(bytes);
  const contentSha = sha256(
    JSON.stringify([{ path: binName, bytes: bytes.byteLength, sha256: binSha }]),
  );
  const hostPlatform = `${process.platform}-${process.arch}`;
  const validDescriptor = {
    schema: CLI_RUNTIME_DESCRIPTOR_SCHEMA,
    scope: "cli-binary",
    package: {
      name: "@tiangong-lca/cli",
      version: "0.5.0",
      root: path.dirname(realBin),
      manifest_sha256: binSha,
    },
    platform: hostPlatform,
    binary: { executable: realBin, bytes: bytes.byteLength, sha256: binSha },
    command: { executable: realBin, argv: [] },
    files: [{ path: binName, bytes: bytes.byteLength, sha256: binSha }],
    content_sha256: contentSha,
  };
  const mockSpawn = (cmd: string, argv: readonly string[]) => {
    assert.equal(cmd, realBin);
    assert.deepEqual(argv, ["runtime", "describe", "--json"]);
    return { status: 0, stdout: `${JSON.stringify(validDescriptor)}\n`, stderr: "" };
  };

  const described = describeStandaloneCliRuntime(binPath, { spawnImpl: mockSpawn });
  assert.equal(described.scope, "cli-binary");
  assert.equal(described.package.version, "0.5.0");
  assert.equal(described.binary.sha256, binSha);
  assert.equal(described.content_sha256, contentSha);

  const matched = assertStandaloneCliRuntimeMatches(
    binPath,
    {
      schema: CLI_RUNTIME_EXPECTATION_SCHEMA,
      package_version: "0.5.0",
      platform: hostPlatform,
      binary_sha256: binSha,
      content_sha256: contentSha,
    },
    { spawnImpl: mockSpawn },
  );
  assert.equal(matched.command.executable, realBin);
  assert.deepEqual(matched.command.argv, []);

  // Reject Node-bound expectations
  assert.throws(
    () =>
      assertStandaloneCliRuntimeMatches(
        binPath,
        {
          schema: CLI_RUNTIME_EXPECTATION_SCHEMA,
          package_version: "0.5.0",
          content_sha256: contentSha,
          node_version: process.versions.node,
          node_sha256: "a".repeat(64),
        },
        { spawnImpl: mockSpawn },
      ),
    /Node-bound runtime expectation/,
  );

  // Reject spoofed binary version/digest
  assert.throws(
    () =>
      describeStandaloneCliRuntime(binPath, {
        spawnImpl: () => ({
          status: 0,
          stdout: JSON.stringify({
            ...validDescriptor,
            binary: { ...validDescriptor.binary, sha256: "0".repeat(64) },
          }),
          stderr: "",
        }),
      }),
    /failed on-disk identity verification/,
  );

  // Tampered on-disk bytes fail closed BEFORE spawning binary
  let spawned = false;
  fs.writeFileSync(binPath, Buffer.from("tampered-bytes"));
  assert.throws(
    () =>
      assertStandaloneCliRuntimeMatches(
        binPath,
        {
          schema: CLI_RUNTIME_EXPECTATION_SCHEMA,
          package_version: "0.5.0",
          binary_sha256: binSha,
          content_sha256: contentSha,
        },
        {
          spawnImpl: () => {
            spawned = true;
            return { status: 0, stdout: JSON.stringify(validDescriptor), stderr: "" };
          },
        },
      ),
    /do not match the selected release expectation/,
  );
  assert.equal(spawned, false);
});
