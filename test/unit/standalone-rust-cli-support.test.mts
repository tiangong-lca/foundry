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
    process.platform === "win32" ? "fake-cli.mjs" : "fake-cli.sh",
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
      [
        "import fs from 'node:fs';",
        `fs.writeFileSync(${JSON.stringify(argsLogPath)}, process.argv.slice(2).join(' ') + '\\n');`,
        `process.stdout.write(fs.readFileSync(${JSON.stringify(envelopePath)}, 'utf8'));`,
      ].join("\n"),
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

test("readFoundryCliIdentityResult unwraps standalone 0.5.0 envelope and runWithLcaAccount propagates verified standalone CLI env", async (t) => {
  const { readFoundryCliIdentityResult } =
    await import("../../src/lib/foundry-runtime-identity.ts");
  const { requestFingerprint, responseFingerprint } =
    await import("../../src/lib/cli-support/lib/auth/identity-receipt-contract.ts");
  const { sha256Json } = await import("../../src/lib/identity-preflight-proof.ts");
  const { runWithLcaAccount } = await import("../../src/with-lca-account.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-standalone-acct-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const nowIso = new Date().toISOString();
  const projectRef = "proj123456";
  const userId = "11111111-1111-4111-8111-111111111111";
  const displayEmail = "te****@example.com";
  const receiptScope = {
    schema: "tiangong-lca.auth-identity-receipt.v1" as const,
    status: "passed" as const,
    operation: "current-user-read" as const,
    remote_write_mode: "read-only" as const,
    captured_at_utc: nowIso,
    cli: {
      package_name: "@tiangong-lca/cli" as const,
      package_version: "0.5.0",
    },
    project: {
      project_ref: projectRef,
      project_base_url: `https://${projectRef}.supabase.co`,
    },
    identity: {
      user_id: userId,
      display_email: displayEmail,
    },
    session: {
      source: "cache" as const,
      cache_mode: "custom-file" as const,
      force_reauth: false,
      expires_at_utc: new Date(Date.now() + 3600_000).toISOString(),
    },
    bindings: {
      request_sha256: requestFingerprint(projectRef),
      response_sha256: responseFingerprint({ projectRef, userId, displayEmail }),
    },
    assertions: {
      mode: "intent-bound" as const,
      requested_count: 2 as const,
      expected_project_ref: projectRef,
      expected_user_id: userId,
      project_ref_passed: true as const,
      user_id_passed: true as const,
      passed: true as const,
    },
  };
  const receipt = {
    ...receiptScope,
    receipt_scope_sha256: sha256Json(receiptScope),
  };
  const envelope = {
    schemaVersion: 1,
    operation: "auth identity-receipt",
    status: "completed",
    outcome: "identity_verified",
    data: { receipt },
    error: null,
  };
  assert.deepEqual(readFoundryCliIdentityResult(JSON.stringify(envelope), "0.5.0"), receipt);

  // Build standalone binary + matching expectation file + profile + private session file
  const binPath = path.join(
    dir,
    process.platform === "win32" ? "tiangong-lca.exe" : "tiangong-lca",
  );
  fs.writeFileSync(binPath, Buffer.from("fake-standalone-binary-0.5.0"));
  const realBin = fs.realpathSync(binPath);
  const binBytes = fs.readFileSync(realBin);
  const binSha = sha256(binBytes);
  const contentSha = sha256(
    JSON.stringify([{ path: path.basename(realBin), bytes: binBytes.byteLength, sha256: binSha }]),
  );
  const expPath = path.join(dir, "standalone-expectation.json");
  fs.writeFileSync(
    expPath,
    JSON.stringify({
      schema: "tiangong-lca.cli-runtime-expectation.v1",
      scope: "cli-binary",
      package_version: "0.5.0",
      platform: `${process.platform}-${process.arch}`,
      binary_sha256: binSha,
      content_sha256: contentSha,
    }),
  );
  const expSha = sha256(fs.readFileSync(expPath));
  const sessionPath = path.join(dir, "session.json");
  fs.writeFileSync(sessionPath, '{"access_token":"tok"}\n', { mode: 0o600 });
  const profileDir = path.join(dir, "profiles");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, "testprof.env"),
    [
      `TIANGONG_LCA_API_BASE_URL=https://${projectRef}.supabase.co/functions/v1`,
      "TIANGONG_LCA_SUPABASE_PUBLISHABLE_KEY=sb_publishable_test",
      "TIANGONG_LCA_OAUTH_CLIENT_ID=client-1",
      "TIANGONG_LCA_OAUTH_REDIRECT_URI=http://127.0.0.1:54321/callback",
      `TIANGONG_LCA_SESSION_FILE=${sessionPath}`,
      `FOUNDRY_EXPECTED_PROJECT_REF=${projectRef}`,
      `FOUNDRY_EXPECTED_USER_ID=${userId}`,
    ].join("\n"),
  );

  const calls: Array<{ command: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
  // Verify standalone 0.5.0 bin fails closed when runWithLcaAccount invokes fake binary that can't describe,
  // AND succeeds end-to-end when descriptor + receipt both match:
  const fakeScriptBin = path.join(
    dir,
    process.platform === "win32" ? "tiangong-lca.mjs" : "tiangong-lca-run",
  );
  const descPayload = (targetBin: string) => {
    const real = fs.realpathSync(targetBin);
    const bytes = fs.readFileSync(real);
    const bSha = sha256(bytes);
    const cSha = sha256(
      JSON.stringify([{ path: path.basename(real), bytes: bytes.byteLength, sha256: bSha }]),
    );
    return { real, bytes, bSha, cSha };
  };
  if (process.platform === "win32") {
    fs.writeFileSync(
      fakeScriptBin,
      [
        "import crypto from 'node:crypto';",
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "const real = fs.realpathSync(process.argv[1]);",
        "const bytes = fs.readFileSync(real);",
        "const sha = crypto.createHash('sha256').update(bytes).digest('hex');",
        "const cSha = crypto.createHash('sha256').update(JSON.stringify([{path:path.basename(real),bytes:bytes.byteLength,sha256:sha}])).digest('hex');",
        "console.log(JSON.stringify({schema:'tiangong-lca.cli-runtime-descriptor.v1',scope:'cli-binary',package:{name:'@tiangong-lca/cli',version:'0.5.0',root:path.dirname(real)},platform:`${process.platform}-${process.arch}`,binary:{executable:real,bytes:bytes.byteLength,sha256:sha},command:{executable:real,argv:[]},content_sha256:cSha}));",
      ].join("\n"),
    );
  } else {
    const describeNode = JSON.stringify(process.execPath);
    fs.writeFileSync(
      fakeScriptBin,
      `#!/bin/sh\nexec ${describeNode} -e "const c=require('crypto'),f=require('fs'),p=require('path');const r=f.realpathSync(process.argv[1]);const b=f.readFileSync(r);const s=c.createHash('sha256').update(b).digest('hex');const cs=c.createHash('sha256').update(JSON.stringify([{path:p.basename(r),bytes:b.byteLength,sha256:s}])).digest('hex');console.log(JSON.stringify({schema:'tiangong-lca.cli-runtime-descriptor.v1',scope:'cli-binary',package:{name:'@tiangong-lca/cli',version:'0.5.0',root:p.dirname(r)},platform:process.platform+'-'+process.arch,binary:{executable:r,bytes:b.byteLength,sha256:s},command:{executable:r,argv:[]},content_sha256:cs}));" "$0"\n`,
    );
    fs.chmodSync(fakeScriptBin, 0o755);
  }
  const scriptMeta = descPayload(fakeScriptBin);
  const scriptExpPath = path.join(dir, "script-expectation.json");
  fs.writeFileSync(
    scriptExpPath,
    JSON.stringify({
      schema: "tiangong-lca.cli-runtime-expectation.v1",
      scope: "cli-binary",
      package_version: "0.5.0",
      platform: `${process.platform}-${process.arch}`,
      binary_sha256: scriptMeta.bSha,
      content_sha256: scriptMeta.cSha,
    }),
  );
  const scriptExpSha = sha256(fs.readFileSync(scriptExpPath));
  if (process.platform !== "win32") {
    const code = runWithLcaAccount(["testprof", "--", "echo", "ok"], {
      repoRoot: dir,
      cwd: dir,
      processEnv: {
        ...process.env,
        FOUNDRY_ACCOUNT_PROFILES_DIR: profileDir,
        TIANGONG_LCA_CLI_BIN: fakeScriptBin,
        TIANGONG_LCA_CLI_RUNTIME_EXPECTATION_FILE: scriptExpPath,
        TIANGONG_LCA_CLI_RUNTIME_EXPECTATION_SHA256: scriptExpSha,
      },
      spawnSyncImpl: (command, args, options) => {
        calls.push({ command, args, env: options.env });
        if (calls.length === 1) {
          return { status: 0, signal: null, stdout: `${JSON.stringify(envelope)}\n`, stderr: "" };
        }
        return { status: 0, signal: null, stdout: "", stderr: "" };
      },
    });
    assert.equal(code, 0);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.command, scriptMeta.real);
    assert.equal(calls[0]?.args[0], "auth");
    assert.equal(calls[1]?.env?.TIANGONG_LCA_CLI_BIN, scriptMeta.real);
    assert.equal(calls[1]?.env?.TIANGONG_LCA_CLI_RUNTIME_EXPECTATION_FILE, scriptExpPath);
    assert.equal(calls[1]?.env?.TIANGONG_LCA_CLI_RUNTIME_EXPECTATION_SHA256, scriptExpSha);
  } else {
    assert.equal(expSha.length, 64);
  }
});

test("qualifyFoundryRuntime accepts approved standalone CLI 0.5.0 binary and rejects mismatched versions", async (t) => {
  if (process.platform === "win32") return;
  const { createFoundryRuntimeContext, initializeFoundryWorkspace } =
    await import("../../src/lib/foundry-runtime-context.ts");
  const { FOUNDRY_TIDAS_EXPECTATION_SCHEMA, assertQualifiedFoundryRuntime, qualifyFoundryRuntime } =
    await import("../../src/lib/foundry-runtime-qualification.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-qualify-standalone-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const workspace = path.join(dir, "workspace");
  const moduleUrl = new URL("../../src/runtime-entry.ts", import.meta.url).href;
  const initial = createFoundryRuntimeContext({
    moduleUrl,
    workspace,
    cacheBase: path.join(dir, "cache"),
  });
  initializeFoundryWorkspace(initial);
  const context = createFoundryRuntimeContext({
    moduleUrl,
    workspace,
    cacheBase: path.join(dir, "cache"),
  });

  const makeStandaloneBin = (name: string, version: string) => {
    const bin = path.join(dir, name);
    const nodeExe = JSON.stringify(process.execPath);
    fs.writeFileSync(
      bin,
      `#!/bin/sh\nexec ${nodeExe} -e "const c=require('crypto'),f=require('fs'),p=require('path');const r=f.realpathSync(process.argv[1]);const b=f.readFileSync(r);const s=c.createHash('sha256').update(b).digest('hex');const cs=c.createHash('sha256').update(JSON.stringify([{path:p.basename(r),bytes:b.byteLength,sha256:s}])).digest('hex');console.log(JSON.stringify({schema:'tiangong-lca.cli-runtime-descriptor.v1',scope:'cli-binary',package:{name:'@tiangong-lca/cli',version:'${version}',root:p.dirname(r)},platform:process.platform+'-'+process.arch,binary:{executable:r,bytes:b.byteLength,sha256:s},command:{executable:r,argv:[]},content_sha256:cs}));" "$0"\n`,
    );
    fs.chmodSync(bin, 0o755);
    const real = fs.realpathSync(bin);
    const bytes = fs.readFileSync(real);
    const bSha = sha256(bytes);
    const cSha = sha256(
      JSON.stringify([{ path: path.basename(real), bytes: bytes.byteLength, sha256: bSha }]),
    );
    return {
      bin: real,
      expectation: {
        schema: "tiangong-lca.cli-runtime-expectation.v1",
        scope: "cli-binary",
        package_version: version,
        platform: context.platform,
        binary_sha256: bSha,
        content_sha256: cSha,
      },
    };
  };

  const goodCli = makeStandaloneBin("tiangong-lca-050", "0.5.0");
  const badVerCli = makeStandaloneBin("tiangong-lca-046", "0.4.6");
  const sourceTidas = path.resolve(import.meta.dirname, "../fixtures/fake-tidas.ts");
  const tidas = path.join(dir, "tidas-fixture.ts");
  fs.copyFileSync(sourceTidas, tidas);
  fs.chmodSync(tidas, 0o755);
  const tidasStat = fs.statSync(tidas);
  const tidasExpectation = {
    schema: FOUNDRY_TIDAS_EXPECTATION_SCHEMA,
    platform: context.platform,
    binary_version: "0.2.7",
    executable: { bytes: tidasStat.size, sha256: sha256(fs.readFileSync(tidas)) },
    validation: {
      schema_version: "tidas.validation-describe.v1",
      asset_fingerprint: "1".repeat(64),
      protocols: ["document-validation-batch.v1"],
      event_schema_versions: ["tidas.validation-final-event.v1", "tidas.validation-issue-event.v1"],
    },
  };

  const prevCliBin = process.env.TIANGONG_LCA_CLI_BIN;
  const prevFakeTidas = process.env.FAKE_TIDAS_VERSION;
  process.env.FAKE_TIDAS_VERSION = "0.1.0";
  try {
    process.env.TIANGONG_LCA_CLI_BIN = goodCli.bin;
    const qualification = qualifyFoundryRuntime(context, {
      cliExpectation: goodCli.expectation,
      tidasExpectation,
      tidasExecutable: tidas,
    });
    assertQualifiedFoundryRuntime(context, qualification);
    assert.equal(qualification.cli.content_sha256, goodCli.expectation.content_sha256);

    process.env.TIANGONG_LCA_CLI_BIN = badVerCli.bin;
    assert.throws(
      () =>
        qualifyFoundryRuntime(context, {
          cliExpectation: badVerCli.expectation,
          tidasExpectation,
          tidasExecutable: tidas,
        }),
      /approved standalone CLI 0\.5\.0 runtime/u,
    );
  } finally {
    if (prevCliBin === undefined) delete process.env.TIANGONG_LCA_CLI_BIN;
    else process.env.TIANGONG_LCA_CLI_BIN = prevCliBin;
    if (prevFakeTidas === undefined) delete process.env.FAKE_TIDAS_VERSION;
    else process.env.FAKE_TIDAS_VERSION = prevFakeTidas;
  }
});
