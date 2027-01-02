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
  resolveVerifiedStandaloneCliEnv,
} from "../../src/lib/cli-support/runtime.ts";
import { resolveTiangongLcaCliRuntimeCommand } from "../../src/lib/foundry-runtime-utils.ts";
import { resolveBundledFoundryTidasSchemaSource } from "../../src/lib/foundry-tidas-source.ts";
import {
  firstTidasSchemaDir,
  tidasSchemaPath,
} from "../../src/lib/import-curation/internal/context-inputs.ts";
import { acceptTraceHashOnlyRemoteVerificationMismatch } from "../../src/lib/remote-verification-accepted-diff.ts";
import { canonicalPayloadSha256 } from "../../src/lib/post-write-root-proof.ts";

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

  // Replacement between pre-check and spawn MUST fail closed (P1 #5)
  fs.writeFileSync(binPath, bytes);
  assert.throws(
    () =>
      assertStandaloneCliRuntimeMatches(
        binPath,
        {
          schema: CLI_RUNTIME_EXPECTATION_SCHEMA,
          package_version: "0.5.0",
          platform: hostPlatform,
          binary_sha256: binSha,
          content_sha256: contentSha,
        },
        {
          spawnImpl: () => {
            fs.writeFileSync(binPath, Buffer.from("swapped-binary-during-describe!!"));
            return { status: 0, stdout: `${JSON.stringify(validDescriptor)}\n`, stderr: "" };
          },
        },
      ),
    /changed during verification/,
  );

  // Explicit TIANGONG_LCA_CLI_BIN rejects missing binary and verifies expectation file when set (P1 #4)
  assert.throws(
    () =>
      resolveTiangongLcaCliRuntimeCommand({
        TIANGONG_LCA_CLI_BIN: path.join(dir, "definitely-missing-cli"),
      }),
    /does not point to an existing file/,
  );
  fs.writeFileSync(binPath, bytes);
  const expPath = path.join(dir, "standalone-expectation.json");
  const expBody = JSON.stringify({
    schema: CLI_RUNTIME_EXPECTATION_SCHEMA,
    scope: "cli-binary",
    package_version: "0.5.0",
    platform: hostPlatform,
    binary_sha256: binSha,
    content_sha256: contentSha,
  });
  fs.writeFileSync(expPath, expBody);
  const verifiedEnv = resolveVerifiedStandaloneCliEnv(
    {
      TIANGONG_LCA_CLI_BIN: binPath,
      TIANGONG_LCA_CLI_RUNTIME_EXPECTATION_FILE: expPath,
      TIANGONG_LCA_CLI_RUNTIME_EXPECTATION_SHA256: sha256(expBody),
    },
    { spawnImpl: mockSpawn },
  );
  assert.equal(verifiedEnv.command, realBin);
  assert.deepEqual(verifiedEnv.args, []);
  assert.equal(verifiedEnv.packageSpec, "@tiangong-lca/cli@0.5.0");
  assert.equal(verifiedEnv.packageVersion, "0.5.0");

  // Bundled schema resolution works directly from specs/tidas-schemas without npm CLI (P1 #9a)
  const bundledDir = firstTidasSchemaDir(repoRoot);
  assert.ok(bundledDir);
  assert.equal(bundledDir, resolveBundledFoundryTidasSchemaSource().schemaDir);
  assert.equal(
    tidasSchemaPath(repoRoot, "tidas_flows.json"),
    path.join(bundledDir, "tidas_flows.json"),
  );

  // Default remote verification reader uses native `dataset flow get` argv and extracts data.content (P1 #9b)
  const verifyDir = path.join(dir, "remote-verify-p9");
  fs.mkdirSync(verifyDir, { recursive: true });
  const localFlow = {
    flowDataSet: {
      flowInformation: {
        dataSetInformation: {
          "common:UUID": "8be4cf81-079c-5a30-a353-fdc219cce43b",
          "common:other": {
            "tiangongfoundry:importTraceSummary": {
              "@status": "externalized_before_remote_write",
              traceHash: "local-trace-hash",
            },
          },
        },
      },
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": "00.00.001" },
      },
    },
  };
  const remoteFlow = structuredClone(localFlow);
  remoteFlow.flowDataSet.flowInformation.dataSetInformation["common:other"][
    "tiangongfoundry:importTraceSummary"
  ].traceHash = "remote-trace-hash";
  const inputPath = path.join(verifyDir, "flows.jsonl");
  const checksPath = path.join(verifyDir, "checks.jsonl");
  const blockersPath = path.join(verifyDir, "blockers.jsonl");
  const reportPath = path.join(verifyDir, "report.json");
  fs.writeFileSync(inputPath, `${JSON.stringify(localFlow)}\n`);
  fs.writeFileSync(
    checksPath,
    `${JSON.stringify({
      role: "root",
      table: "flows",
      id: "8be4cf81-079c-5a30-a353-fdc219cce43b",
      version: "00.00.001",
      row_index: 0,
      status: "payload_mismatch",
      path: "/flowDataSet#readback",
      local_payload_sha256: canonicalPayloadSha256(localFlow),
      remote_payload_sha256: canonicalPayloadSha256(remoteFlow),
      remote_user_id: "user-1",
      remote_state_code: 0,
    })}\n`,
  );
  fs.writeFileSync(
    blockersPath,
    `${JSON.stringify({
      code: "payload_mismatch",
      role: "root",
      table: "flows",
      id: "8be4cf81-079c-5a30-a353-fdc219cce43b",
      version: "00.00.001",
      row_index: 0,
      path: "/flowDataSet#readback",
    })}\n`,
  );
  fs.writeFileSync(
    reportPath,
    JSON.stringify({
      status: "blocked_remote_verification",
      input_path: inputPath,
      counts: {
        rows: 1,
        checked: 1,
        blockers: 1,
        root_readback_checks: 1,
        root_payload_mismatches: 1,
        by_status: { ok: 0, payload_mismatch: 1 },
      },
      blockers: [
        {
          code: "payload_mismatch",
          role: "root",
          table: "flows",
          id: "8be4cf81-079c-5a30-a353-fdc219cce43b",
          version: "00.00.001",
          row_index: 0,
          path: "/flowDataSet#readback",
        },
      ],
      files: { report: reportPath, checks: checksPath, blockers: blockersPath },
    }),
  );
  const fakeCliPath = path.join(
    verifyDir,
    process.platform === "win32" ? "fake-cli.cmd" : "fake-cli.sh",
  );
  const argsLogPath = path.join(verifyDir, "cli-args.txt");
  const envelopePath = path.join(verifyDir, "cli-envelope.json");
  fs.writeFileSync(
    envelopePath,
    JSON.stringify({
      schemaVersion: 1,
      operation: "dataset flow get",
      status: "completed",
      data: { content: remoteFlow },
    }),
  );
  if (process.platform === "win32") {
    fs.writeFileSync(
      fakeCliPath,
      `@echo off\r\necho %*>"${argsLogPath}"\r\ntype "${envelopePath}"\r\n`,
    );
  } else {
    fs.writeFileSync(
      fakeCliPath,
      `#!/bin/sh\nprintf '%s\\n' "$*" > '${argsLogPath}'\n/bin/cat '${envelopePath}'\n`,
    );
    fs.chmodSync(fakeCliPath, 0o755);
  }
  const prevCliBin = process.env.TIANGONG_LCA_CLI_BIN;
  process.env.TIANGONG_LCA_CLI_BIN = fakeCliPath;
  try {
    const accepted = acceptTraceHashOnlyRemoteVerificationMismatch({
      verifyReportPath: reportPath,
      outDir: path.join(verifyDir, "out"),
      repoRoot: verifyDir,
    });
    assert.equal(accepted.accepted, true);
    const seenArgs = fs.readFileSync(argsLogPath, "utf8").trim();
    assert.match(
      seenArgs,
      /^dataset flow get --id 8be4cf81-079c-5a30-a353-fdc219cce43b --version 00\.00\.001 --json$/u,
    );
  } finally {
    if (prevCliBin === undefined) delete process.env.TIANGONG_LCA_CLI_BIN;
    else process.env.TIANGONG_LCA_CLI_BIN = prevCliBin;
  }
});
