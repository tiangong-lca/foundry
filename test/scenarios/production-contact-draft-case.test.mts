import { runRetainedFoundryTests } from "../helpers/retained-foundry-runtime.mts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import os from "node:os";
import test from "node:test";

import {
  __testInternals,
  parseProductionContactDraftCaseArgs,
  runProductionContactDraftCase,
  type ProductionContactDraftSpawn,
  type RunProductionContactDraftCaseDeps,
} from "../../src/cases/production-contact-draft.ts";
import {
  CLI_PACKAGE_VERSION,
  ProductionContactDraftCaseError,
  assertGitIgnoredCaseOutDir,
} from "../../src/cases/production-contact-draft-runtime.ts";
import {
  containsSecretMaterial,
  redactCredentialText,
  safeChildDiagnosticCode,
} from "../../src/cases/production-contact-draft-artifacts.ts";
import {
  cliContentDigest,
  contactPayload,
  validateCommit,
  validateDryRun,
  validatePostwriteUniqueVersion,
  validatePostwriteVerify,
  validatePrewriteAbsentGet,
  validatePrewriteAbsentVersions,
  validatePublicFlowRead,
  validateSelfOwnershipContactRead,
  validateValidationReport,
} from "../../src/cases/production-contact-draft-reports.ts";
import { resolveInstalledTiangongLcaCliPackage } from "../../src/lib/foundry-runtime-utils.ts";
import {
  fs,
  path,
  readJson,
  repoRoot,
  sha256Text,
  testTmpRoot,
  writeJson,
  writeText,
} from "../fixtures/foundry-core.ts";
import {
  testAuthIdentityReceipt,
  testCanonicalJsonSha256,
} from "../fixtures/auth-identity-receipt.ts";

const PROJECT_REF = "qgzvkongdjqiiamzbbts";
const USER_ID = "c536ee37-64ab-427b-b7e3-4e2bb4fdffb7";
const CONTACT_ID = "11111111-2222-4333-8444-555555555555";
const OWNERSHIP_CONTACT_ID = "22222222-3333-4444-8555-666666666666";
const OWNERSHIP_CONTACT_VERSION = "01.00.000";
const TEST_KEY = "fixture-production-test-key-never-persist";

function receipt(capturedAtUtc: string, packageVersion: string = CLI_PACKAGE_VERSION) {
  return testAuthIdentityReceipt({
    projectRef: PROJECT_REF,
    userId: USER_ID,
    capturedAtUtc,
    packageVersion,
  });
}

function envelope(
  operation: string,
  outcome: string,
  data: Record<string, unknown>,
  context: Record<string, unknown> = {},
  completeness: Record<string, unknown> = {},
  artifacts: Record<string, unknown>[] = [],
) {
  return {
    schemaVersion: 1,
    operation,
    status: "completed",
    outcome,
    summary: `${operation} ${outcome}`,
    data,
    context,
    completeness,
    artifacts,
    warnings: [],
    error: null,
    nextActions: [],
    replyTemplate: null,
  };
}

function option(args: string[], name: string): string {
  const index = args.indexOf(name);
  assert.notEqual(index, -1, `missing ${name}: ${args.join(" ")}`);
  return args[index + 1];
}

function jsonResult(value: unknown) {
  return {
    status: 0,
    signal: null,
    stdout: `${JSON.stringify(value)}\n`,
    stderr: "",
  };
}

test("production contact case parser accepts only one exact intent tuple", () => {
  const parsed = parseProductionContactDraftCaseArgs([
    "--",
    "--env-file",
    "/private/foundry/.env",
    "--expected-project-ref",
    PROJECT_REF,
    "--expected-user-id",
    USER_ID,
    "--out-dir",
    "/private/cases/contact",
  ]);
  assert.deepEqual(parsed, {
    envFile: path.resolve("/private/foundry/.env"),
    expectedProjectRef: PROJECT_REF,
    expectedUserId: USER_ID,
    outDir: path.resolve("/private/cases/contact"),
  });
  for (const argv of [
    [],
    ["--env-file", "/x", "--expected-project-ref", PROJECT_REF],
    [
      "--env-file",
      "/x",
      "--expected-project-ref",
      PROJECT_REF,
      "--expected-user-id",
      USER_ID,
      "--out-dir",
      "/y",
      "--out-dir",
      "/z",
    ],
    ["--api-key", "forbidden"],
    ["--cli-bin", "/untrusted"],
  ]) {
    assert.throws(() => parseProductionContactDraftCaseArgs(argv));
  }
});

test(
  "production contact case direct entry is symlink-safe",
  { skip: process.platform === "win32" },
  () => {
    const root = testTmpRoot("production-contact-symlink-entry");
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(root, { recursive: true });
    const link = path.join(root, "production-contact-draft.ts");
    fs.symlinkSync(path.join(repoRoot, "src", "cases", "production-contact-draft.ts"), link);
    try {
      const child = spawnSync(process.execPath, [link, "--help"], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      assert.equal(child.status, 0, child.stderr);
      assert.match(child.stdout, /case:production:contact-draft/u);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("production contact case requires POSIX-private ignored output before runtime", async () => {
  const root = testTmpRoot("production-contact-boundary");
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  let prepared = 0;
  const runtime = () => {
    prepared += 1;
    return {
      entrypoint: "/never/started.js",
      cliPackageName: "@tiangong-lca/cli",
      cliPackageVersion: CLI_PACKAGE_VERSION,
      cliEntrypointSha256: "a".repeat(64),
      cliRuntimeSha256: "b".repeat(64),
      runnerSha256: "c".repeat(64),
      pnpmLockSha256: "d".repeat(64),
      pnpmInstallationSha256: "e".repeat(64),
      verifyCurrent: () => {},
      cleanup: () => {},
    };
  };
  await assert.rejects(
    runProductionContactDraftCase(
      {
        envFile: path.join(root, "missing.env"),
        expectedProjectRef: PROJECT_REF,
        expectedUserId: USER_ID,
        outDir: path.join(root, "windows-case"),
      },
      { platform: "win32", prepareRuntimeSnapshot: runtime } as never,
    ),
    /private case storage is unsupported on Windows/u,
  );
  assert.equal(prepared, 0);

  if (process.platform === "win32") {
    fs.rmSync(root, { recursive: true, force: true });
    return;
  }

  const nonIgnored = path.join(repoRoot, "test", `production-case-unignored-${process.pid}`);
  try {
    await assert.rejects(
      runProductionContactDraftCase(
        {
          envFile: path.join(root, "missing.env"),
          expectedProjectRef: PROJECT_REF,
          expectedUserId: USER_ID,
          outDir: nonIgnored,
        },
        { prepareRuntimeSnapshot: runtime },
      ),
      /git-ignored per-run directory/u,
    );
    assert.equal(prepared, 0);
  } finally {
    fs.rmSync(nonIgnored, { recursive: true, force: true });
  }

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-case-outside-"));
  const linkedParent = path.join(root, "linked-parent");
  fs.symlinkSync(outside, linkedParent);
  try {
    await assert.rejects(
      runProductionContactDraftCase(
        {
          envFile: path.join(root, "missing.env"),
          expectedProjectRef: PROJECT_REF,
          expectedUserId: USER_ID,
          outDir: path.join(linkedParent, "case-output"),
        },
        { prepareRuntimeSnapshot: runtime },
      ),
      /must not traverse a symbolic link/u,
    );
    assert.equal(prepared, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("production case source contracts bind dependency bytes and durable private evidence", () => {
  const source = [
    fs.readFileSync(path.join(repoRoot, "src", "cases", "production-contact-draft.ts"), "utf8"),
    fs.readFileSync(
      path.join(repoRoot, "src", "cases", "production-contact-draft-artifacts.ts"),
      "utf8",
    ),
  ].join("\n");
  assert.match(source, /pnpmInstallationSha256/u);
  assert.match(source, /verifyCurrent/u);
  assert.match(source, /fsyncSync/u);
  assert.match(source, /Buffer\.compare/u);
  assert.equal(__testInternals.signalExitCode("SIGKILL"), 128 + os.constants.signals.SIGKILL);
});

test(
  "production contact case on its original pinned runtime completes offline gates before env access",
  { skip: process.platform === "win32" },
  (t) =>
    runRetainedFoundryTests(
      t,
      ["test/scenarios/production-contact-draft-case.test.mts"],
      "production contact case default pinned runtime completes offline gates before env access",
    ),
);

test(
  "production contact case on installed CLI 0.4.6 completes offline validation before env access",
  { skip: process.platform === "win32" },
  async (t) => {
    const pkg = readJson(path.join(repoRoot, "package.json")) as {
      dependencies: Record<string, string>;
    };
    assert.equal(CLI_PACKAGE_VERSION, pkg.dependencies["@tiangong-lca/cli"]);
    const root = testTmpRoot("production-contact-installed-v4");
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(root, { recursive: true });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const outDir = path.join(root, "case-output");
    await assert.rejects(
      runProductionContactDraftCase({
        envFile: path.join(root, "missing.env"),
        expectedProjectRef: PROJECT_REF,
        expectedUserId: USER_ID,
        outDir,
      }),
      /env file is not readable/u,
    );
    const validation = readJson(path.join(outDir, "offline-validate", "validation-report.json"));
    assert.equal(validation.status, "passed");
    assert.equal(validation.type, "contact");
    assert.equal(validation.issue_count, 0);
    const failure = readJson(path.join(outDir, "case-failure.json"));
    assert.equal(failure.stage, "load-production-env");
    assert.equal(failure.error_code, "CASE_ENV_INVALID");
    assert.equal(failure.mutation_dispatch_count, 0);
    assert.equal(failure.runtime_cleanup_error_code, null);
  },
);

test(
  "production contact case executes one bounded owner-draft mutation and unique readback",
  { skip: process.platform === "win32" },
  async () => {
    const root = testTmpRoot("production-contact-case");
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(root, { recursive: true });
    const envFile = path.join(root, "foundry.env");
    const outDir = path.join(root, "case-output");
    writeText(
      envFile,
      [
        `TIANGONG_LCA_API_BASE_URL=https://${PROJECT_REF}.supabase.co/functions/v1`,
        "TIANGONG_LCA_SUPABASE_PUBLISHABLE_KEY=fixture-publishable-key",
        `TIANGONG_LCA_SESSION_FILE=${path.join(root, "oauth-session.json")}`,
        "TIANGONG_LCA_OAUTH_CLIENT_ID=11111111-1111-4111-8111-111111111111",
        "UNRELATED_PRIVATE_SECRET=must-never-reach-child",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(root, "oauth-session.json"), TEST_KEY, { mode: 0o600 });
    if (process.platform !== "win32") fs.chmodSync(envFile, 0o600);
    const expectedOrigin = `https://${PROJECT_REF}.supabase.co`;
    const spawns: ProductionContactDraftSpawn[] = [];
    let receiptCount = 0;
    let commitDispatches = 0;
    let runtimeCleanups = 0;
    let successfulSpawn: RunProductionContactDraftCaseDeps["spawnImpl"];
    let receiptPackageVersion: string = CLI_PACKAGE_VERSION;
    let authCallsThisRun = 0;
    let mutateAfterWriteReceipt = false;
    let mutateRequestAfterWriteReceipt = false;
    let wrongPostwriteOwner = false;
    let failIdentityReceipt: string | null = null;
    let injectSecretInPostwrite = false;
    let injectSecretInPostwriteDisk = false;
    let injectPreMutationSidecarSecret: "snake" | "camel" | null = null;
    let ambiguousVersionsCompleteness = false;
    let malformedCommitStdout = false;
    let mismatchedCommitDigest = false;
    let mismatchedCommitReadbackSubject = false;
    let mismatchedCommitEffectiveInput = false;
    let dryRunFlagOnCommit = false;
    let secretInCommitFailure = false;
    let unreadableArtifactDuringCommit = false;
    let readonlyOutDirDuringCommit = false;
    let emptySelfOwnershipContacts = false;
    let injectPreMutationSidecarPattern:
      "snake" | "camel" | "bearer" | "assign" | "escaped" | null = null;
    let tamperReceiptDuringCommit = false;
    let tamperValidationDuringCommit = false;
    let contradictoryPostwriteGetCompleteness = false;
    let duplicatePostwriteVersionsTotal = false;
    let committedContact: Record<string, unknown> | null = null;
    const fakeRuntime = (
      cleanup = () => {
        runtimeCleanups += 1;
      },
    ) => ({
      entrypoint: "/trusted/private/cli.js",
      cliPackageName: "@tiangong-lca/cli",
      cliPackageVersion: CLI_PACKAGE_VERSION,
      cliEntrypointSha256: "a".repeat(64),
      cliRuntimeSha256: "b".repeat(64),
      runnerSha256: "c".repeat(64),
      pnpmLockSha256: "d".repeat(64),
      pnpmInstallationSha256: "e".repeat(64),
      verifyCurrent: () => {},
      cleanup,
    });

    try {
      const manifest = await runProductionContactDraftCase(
        { envFile, expectedProjectRef: PROJECT_REF, expectedUserId: USER_ID, outDir },
        {
          processEnv: { PATH: "/safe/bin", UNRELATED_AMBIENT_SECRET: "forbidden" },
          now: () => new Date("2026-08-25T12:36:00.000Z"),
          randomUUID: () => CONTACT_ID,
          prepareRuntimeSnapshot: fakeRuntime,
          spawnImpl: (successfulSpawn = (command, args, options) => {
            spawns.push({ command, args, options });
            const cliArgs = args.slice(1);
            const input = cliArgs.includes("--input") ? option(cliArgs, "--input") : null;
            const output = cliArgs.includes("--output") ? option(cliArgs, "--output") : null;
            if (cliArgs[0] === "dataset" && cliArgs[1] === "contact" && cliArgs[2] === "validate") {
              const payload = JSON.parse(fs.readFileSync(input as string, "utf8")) as Record<
                string,
                unknown
              >;
              const payloadSha = testCanonicalJsonSha256(payload);
              const contentDigest = cliContentDigest(payload);
              const validation = {
                index: 0,
                id: CONTACT_ID,
                version: "00.00.001",
                type: "contact",
                status: "passed",
                validator: "@tiangong-lca/tidas-sdk/ContactSchema",
                issue_count: 0,
                issues: [],
                payload_sha256: payloadSha,
                validation_layers: {
                  schema: { status: "passed", issue_count: 0 },
                  authoring_evidence: { status: "passed", issue_count: 0 },
                  content: { status: "passed", issue_count: 0 },
                  multilingual: { status: "passed", issue_count: 0 },
                },
                checks: ["schema", "business"],
                notChecked: ["remote_references"],
              };
              writeJson(output as string, {
                ...validation,
                validation_layers: {
                  schema: { status: "passed", issue_count: 0, issues: [] },
                  authoring_evidence: { status: "passed", issue_count: 0, issues: [] },
                  content: { status: "passed", issue_count: 0, issues: [] },
                  multilingual: { status: "passed", issue_count: 0, issues: [] },
                },
              });
              return jsonResult(
                envelope(
                  "dataset contact validate",
                  "validation_passed",
                  { validation },
                  { effectiveInput: { checks: ["schema", "business"], contentDigest } },
                ),
              );
            }
            if (cliArgs[0] === "auth" && cliArgs[1] === "identity-receipt") {
              receiptCount += 1;
              authCallsThisRun += 1;
              if (failIdentityReceipt) {
                return {
                  status: 1,
                  signal: null,
                  stdout: `${JSON.stringify({ error: { code: failIdentityReceipt } })}\n`,
                  stderr: "",
                };
              }
              const value = receipt(
                authCallsThisRun === 1 ? "2026-08-25T12:35:50.000Z" : "2026-08-25T12:35:55.000Z",
                receiptPackageVersion,
              );
              if (mutateAfterWriteReceipt && authCallsThisRun === 2) {
                const candidatePath = path.join(path.dirname(options.cwd), "contact.json");
                if (process.platform !== "win32") fs.chmodSync(candidatePath, 0o600);
                writeText(
                  candidatePath,
                  `${JSON.stringify({ contactDataSet: { drifted: true } })}\n`,
                );
              }
              if (mutateRequestAfterWriteReceipt && authCallsThisRun === 2) {
                const reqPath = path.join(path.dirname(options.cwd), "contact-create-request.json");
                if (process.platform !== "win32") fs.chmodSync(reqPath, 0o600);
                writeText(reqPath, `${JSON.stringify({ drifted: true })}\n`);
              }
              return jsonResult(
                envelope("auth identity-receipt", "identity_verified", { receipt: value }),
              );
            }
            if (cliArgs[0] === "dataset" && cliArgs[1] === "flow" && cliArgs[2] === "list") {
              if (injectPreMutationSidecarSecret || injectPreMutationSidecarPattern) {
                const mode = injectPreMutationSidecarPattern ?? injectPreMutationSidecarSecret;
                const payloadText =
                  mode === "camel"
                    ? JSON.stringify({ refreshToken: TEST_KEY })
                    : mode === "bearer"
                      ? "Authorization header: bearer synthetic-lower-bearer-token-99"
                      : mode === "assign"
                        ? "diagnostic: refresh_token=synthetic-assign-token-88&ok=1"
                        : mode === "escaped"
                          ? 'nested="{\\"refresh_token\\":\\"synthetic-escaped-token-77\\"}"'
                          : JSON.stringify({ access_token: TEST_KEY });
                writeText(path.join(options.cwd, "sidecar-leak.log"), payloadText);
              }
              return jsonResult(
                envelope(
                  "dataset flow list",
                  "datasets_listed",
                  {
                    items: [
                      {
                        type: "flow",
                        id: "public-flow",
                        version: "00.00.001",
                        owner: null,
                        stateCode: 100,
                      },
                    ],
                  },
                  {
                    environment: expectedOrigin,
                    effectiveInput: { type: "flow", action: "list", state: 100, limit: 1 },
                  },
                  {
                    returned: 1,
                    hasMore: false,
                    nextCursor: null,
                    truncated: false,
                  },
                ),
              );
            }
            if (cliArgs[0] === "dataset" && cliArgs[1] === "contact" && cliArgs[2] === "list") {
              assert.equal(option(cliArgs, "--owner"), USER_ID);
              assert.equal(option(cliArgs, "--state"), "0");
              assert.equal(option(cliArgs, "--limit"), "1");
              return jsonResult(
                envelope(
                  "dataset contact list",
                  "datasets_listed",
                  {
                    items: emptySelfOwnershipContacts
                      ? []
                      : [
                          {
                            type: "contact",
                            id: OWNERSHIP_CONTACT_ID,
                            version: OWNERSHIP_CONTACT_VERSION,
                            owner: USER_ID,
                            stateCode: 0,
                          },
                        ],
                  },
                  {
                    environment: expectedOrigin,
                    effectiveInput: {
                      type: "contact",
                      action: "list",
                      owner: USER_ID,
                      state: 0,
                      limit: 1,
                    },
                  },
                  {
                    returned: emptySelfOwnershipContacts ? 0 : 1,
                    hasMore: false,
                    nextCursor: null,
                    truncated: false,
                  },
                ),
              );
            }
            if (cliArgs[0] === "dataset" && cliArgs[1] === "process" && cliArgs[2] === "list") {
              return jsonResult(
                envelope(
                  "dataset process list",
                  "datasets_listed",
                  { items: [] },
                  {
                    environment: expectedOrigin,
                    effectiveInput: {
                      type: "process",
                      action: "list",
                      owner: USER_ID,
                      state: 0,
                      limit: 1,
                    },
                  },
                  {
                    returned: 0,
                    total: 0,
                    hasMore: false,
                    nextCursor: null,
                    truncated: false,
                  },
                ),
              );
            }
            if (cliArgs[0] === "dataset" && cliArgs[1] === "contact" && cliArgs[2] === "versions") {
              const limit = Number(option(cliArgs, "--limit"));
              if (limit === 2) {
                return jsonResult(
                  envelope(
                    "dataset contact versions",
                    "datasets_listed",
                    {
                      items: [
                        {
                          type: "contact",
                          id: CONTACT_ID,
                          version: "00.00.001",
                          owner: USER_ID,
                          stateCode: 0,
                        },
                      ],
                    },
                    {
                      environment: expectedOrigin,
                      effectiveInput: {
                        type: "contact",
                        action: "versions",
                        id: CONTACT_ID,
                        limit: 2,
                      },
                    },
                    duplicatePostwriteVersionsTotal
                      ? {
                          returned: 1,
                          total: 2,
                          hasMore: true,
                          nextCursor: "next",
                          truncated: false,
                        }
                      : {
                          returned: 1,
                          total: 1,
                          hasMore: false,
                          nextCursor: null,
                          truncated: false,
                        },
                  ),
                );
              }
              return jsonResult(
                envelope(
                  "dataset contact versions",
                  "datasets_listed",
                  { items: [] },
                  {
                    environment: expectedOrigin,
                    effectiveInput: {
                      type: "contact",
                      action: "versions",
                      id: CONTACT_ID,
                      limit: 1,
                    },
                  },
                  ambiguousVersionsCompleteness
                    ? { returned: 0, total: null, hasMore: null, nextCursor: null, truncated: true }
                    : { returned: 0, total: 0, hasMore: false, nextCursor: null, truncated: false },
                ),
              );
            }
            if (cliArgs[0] === "dataset" && cliArgs[1] === "contact" && cliArgs[2] === "get") {
              const requestedId = option(cliArgs, "--id");
              const requestedVersion = option(cliArgs, "--version");
              if (!output && requestedId === OWNERSHIP_CONTACT_ID) {
                const ownershipSubject = {
                  type: "contact",
                  id: OWNERSHIP_CONTACT_ID,
                  version: requestedVersion,
                  owner: null,
                  stateCode: 100,
                };
                return jsonResult(
                  envelope(
                    "dataset contact get",
                    "dataset_read",
                    { subject: ownershipSubject },
                    {
                      environment: expectedOrigin,
                      subjects: [ownershipSubject],
                      effectiveInput: {
                        type: "contact",
                        action: "get",
                        id: OWNERSHIP_CONTACT_ID,
                        version: requestedVersion,
                        limit: 1,
                      },
                    },
                    { returned: 1, hasMore: false, nextCursor: null, truncated: false },
                  ),
                );
              }
              if (!output) {
                return {
                  status: 1,
                  signal: null,
                  stdout: `${JSON.stringify({
                    schemaVersion: 1,
                    operation: "dataset contact get",
                    status: "failed",
                    outcome: "not_found_or_not_visible",
                    data: {},
                    context: {
                      environment: expectedOrigin,
                      effectiveInput: {
                        type: "contact",
                        action: "get",
                        id: CONTACT_ID,
                        version: "00.00.001",
                        limit: 1,
                      },
                    },
                    completeness: {
                      returned: 0,
                      total: 0,
                      hasMore: false,
                      nextCursor: null,
                      truncated: false,
                    },
                    artifacts: [],
                    warnings: [],
                    error: {
                      category: "not_found_or_not_visible",
                      code: "DATASET_NOT_FOUND",
                      message: "Requested dataset version was not found or is not visible.",
                    },
                  })}\n`,
                  stderr: "",
                };
              }
              const content = committedContact!;
              writeJson(
                output,
                injectSecretInPostwriteDisk ? { ...content, access_token: TEST_KEY } : content,
              );
              const bytes = fs.statSync(output).size;
              const postwriteSubject = {
                type: "contact",
                id: CONTACT_ID,
                version: "00.00.001",
                owner: wrongPostwriteOwner ? "other-user" : USER_ID,
                stateCode: 0,
              };
              return jsonResult(
                envelope(
                  "dataset contact get",
                  "dataset_read",
                  {
                    subject: postwriteSubject,
                    ...(injectSecretInPostwrite ? { access_token: TEST_KEY } : {}),
                  },
                  {
                    environment: expectedOrigin,
                    subjects: [postwriteSubject],
                    effectiveInput: {
                      type: "contact",
                      action: "get",
                      id: CONTACT_ID,
                      version: "00.00.001",
                      limit: 1,
                    },
                  },
                  contradictoryPostwriteGetCompleteness
                    ? { returned: 1, total: 2, hasMore: true, nextCursor: "c1", truncated: true }
                    : { returned: 1, hasMore: false, nextCursor: null, truncated: false },
                  [{ path: output, purpose: "complete_result", bytes }],
                ),
              );
            }
            if (cliArgs[0] === "dataset" && cliArgs[1] === "contact" && cliArgs[2] === "create") {
              assert.equal(
                input,
                "-",
                "dataset contact create must pass request via stdin (--input -)",
              );
              assert.equal(typeof options.input, "string");
              const req = JSON.parse(options.input as string) as {
                id: string;
                version: string;
                content: Record<string, unknown>;
                requestId: string;
                expectedActor: string;
                expectedEnvironment: string;
              };
              const digest = cliContentDigest(req.content);
              if (cliArgs.includes("--dry-run")) {
                return jsonResult(
                  envelope(
                    "dataset contact create",
                    "preview_completed",
                    {
                      subject: { type: "contact", id: req.id, version: req.version },
                      contentDigest: digest,
                    },
                    {
                      environment: expectedOrigin,
                      actor: { id: req.expectedActor, source: "online" },
                      requestId: req.requestId,
                      observation: { source: "remote", time: "2026-08-25T12:36:00.000Z" },
                      effectiveInput: {
                        id: req.id,
                        version: req.version,
                        action: "create",
                        contentDigest: digest,
                      },
                    },
                    { dryRun: true },
                  ),
                );
              }
              commitDispatches += 1;
              if (secretInCommitFailure) {
                return {
                  status: 1,
                  signal: null,
                  stdout: `${JSON.stringify({ error: { code: "DATASET_WRITE_FAILED", refreshToken: TEST_KEY } })}\n`,
                  stderr: "",
                };
              }
              if (tamperReceiptDuringCommit) {
                const receiptPath = path.join(
                  path.dirname(options.cwd),
                  "identity-receipt-before-write.json",
                );
                if (process.platform !== "win32") fs.chmodSync(receiptPath, 0o600);
                writeText(receiptPath, "{}\n");
              }
              if (tamperValidationDuringCommit) {
                const valPath = path.join(
                  path.dirname(options.cwd),
                  "offline-validate-final",
                  "validation-report.json",
                );
                if (process.platform !== "win32") fs.chmodSync(valPath, 0o600);
                writeText(valPath, '{"status":"failed"}\n');
              }
              if (unreadableArtifactDuringCommit) {
                const locked = path.join(options.cwd, "unreadable.bin");
                writeText(locked, "opaque");
                fs.chmodSync(locked, 0o000);
              }
              if (readonlyOutDirDuringCommit) {
                fs.chmodSync(path.dirname(options.cwd), 0o500);
                return {
                  status: 1,
                  signal: null,
                  stdout: `${JSON.stringify({ error: { code: "DATASET_WRITE_FAILED" } })}\n`,
                  stderr: "",
                };
              }
              if (malformedCommitStdout) {
                return { status: 0, signal: null, stdout: "not-json\n", stderr: "" };
              }
              committedContact = req.content;
              return jsonResult(
                envelope(
                  "dataset contact create",
                  "dataset_written",
                  {
                    subject: { type: "contact", id: req.id, version: req.version },
                    contentDigest: mismatchedCommitDigest ? "0".repeat(64) : digest,
                    stage: "readback",
                    acknowledged: true,
                    acknowledgement: { received: true },
                    readback: {
                      contentMatchesIntent: true,
                      subject: {
                        type: "contact",
                        id: mismatchedCommitReadbackSubject
                          ? "99999999-9999-4999-8999-999999999999"
                          : req.id,
                        version: req.version,
                      },
                    },
                  },
                  {
                    environment: expectedOrigin,
                    actor: { id: req.expectedActor, source: "online" },
                    requestId: req.requestId,
                    observation: { source: "remote", time: "2026-08-25T12:36:00.000Z" },
                    effectiveInput: {
                      id: req.id,
                      version: req.version,
                      action: mismatchedCommitEffectiveInput ? "save" : "create",
                      contentDigest: digest,
                    },
                  },
                  dryRunFlagOnCommit ? { dryRun: true } : {},
                ),
              );
            }
            throw new Error(`Unexpected fake CLI argv: ${cliArgs.join(" ")}`);
          }),
        },
      );

      assert.equal(manifest.status, "passed");
      assert.equal(manifest.contact_id, CONTACT_ID);
      assert.equal(manifest.cli.package_version, CLI_PACKAGE_VERSION);
      assert.equal(manifest.mutation_dispatch_count, 1);
      assert.equal(manifest.unique_root_readback_checks, 1);
      assert.equal(commitDispatches, 1);
      assert.equal(receiptCount, 2);
      assert.equal(runtimeCleanups, 1);
      assert.equal(spawns.length, 13);
      assert.ok(spawns.every((spawn) => !spawn.options.shell));
      assert.ok(spawns.every((spawn) => spawn.options.cwd === path.join(outDir, "clean-cwd")));
      assert.ok(spawns.every((spawn) => spawn.options.env.HOME === path.join(outDir, "cli-home")));
      const remoteSpawns = spawns.filter(
        (spawn) =>
          !(
            spawn.args[1] === "dataset" &&
            spawn.args[2] === "contact" &&
            spawn.args[3] === "validate"
          ),
      );
      assert.equal(remoteSpawns.length, 11);
      assert.ok(
        remoteSpawns.every((spawn) => spawn.options.env.TIANGONG_LCA_API_KEY === undefined),
      );
      assert.ok(
        remoteSpawns.every((spawn) => spawn.options.env.TIANGONG_LCA_AUTH_MODE === "oauth"),
      );
      assert.ok(
        remoteSpawns.every(
          (spawn) =>
            spawn.options.env.TIANGONG_LCA_SESSION_FILE === path.join(root, "oauth-session.json"),
        ),
      );
      assert.ok(
        remoteSpawns.every((spawn) => spawn.options.env.UNRELATED_PRIVATE_SECRET === undefined),
      );
      assert.ok(
        remoteSpawns.every((spawn) => spawn.options.env.UNRELATED_AMBIENT_SECRET === undefined),
      );
      const writtenContact = JSON.parse(
        fs.readFileSync(path.join(outDir, "contact.json"), "utf8"),
      ) as {
        contactDataSet: {
          administrativeInformation: {
            publicationAndOwnership: {
              "common:referenceToOwnershipOfDataSet": {
                "@refObjectId": string;
                "@version": string;
              };
            };
          };
        };
      };
      assert.equal(
        writtenContact.contactDataSet.administrativeInformation.publicationAndOwnership[
          "common:referenceToOwnershipOfDataSet"
        ]["@refObjectId"],
        OWNERSHIP_CONTACT_ID,
      );
      assert.equal(
        writtenContact.contactDataSet.administrativeInformation.publicationAndOwnership[
          "common:referenceToOwnershipOfDataSet"
        ]["@version"],
        OWNERSHIP_CONTACT_VERSION,
      );
      const persisted = fs
        .readdirSync(outDir, { recursive: true, encoding: "utf8" })
        .map((entry) => path.join(outDir, entry))
        .filter((entry) => fs.existsSync(entry) && fs.statSync(entry).isFile())
        .map((entry) => fs.readFileSync(entry, "utf8"))
        .join("\n");
      assert.doesNotMatch(persisted, new RegExp(TEST_KEY, "u"));
      const diskManifest = readJson(path.join(outDir, "case-manifest.json"));
      assert.equal(diskManifest.status, "passed");
      assert.match(diskManifest.manifest_scope_sha256, /^[a-f0-9]{64}$/u);
      assert.equal(
        sha256Text(fs.readFileSync(path.join(outDir, "contact.json"), "utf8")),
        diskManifest.contact_artifact.sha256,
      );

      const ambiguousOutDir = path.join(root, "ambiguous-case-output");
      let ambiguousCommitCalls = 0;
      authCallsThisRun = 0;
      await assert.rejects(
        runProductionContactDraftCase(
          {
            envFile,
            expectedProjectRef: PROJECT_REF,
            expectedUserId: USER_ID,
            outDir: ambiguousOutDir,
          },
          {
            processEnv: { PATH: "/safe/bin", UNRELATED_AMBIENT_SECRET: "forbidden" },
            now: () => new Date("2026-08-25T12:36:00.000Z"),
            randomUUID: () => CONTACT_ID,
            prepareRuntimeSnapshot: fakeRuntime,
            spawnImpl: (command, args, options) => {
              const cliArgs = args.slice(1);
              if (
                cliArgs[0] === "dataset" &&
                cliArgs[1] === "contact" &&
                cliArgs[2] === "create" &&
                !cliArgs.includes("--dry-run")
              ) {
                ambiguousCommitCalls += 1;
                return { status: null, signal: "SIGTERM", stdout: "", stderr: "" };
              }
              return successfulSpawn!(command, args, options);
            },
          },
        ),
        (error: unknown) =>
          error instanceof ProductionContactDraftCaseError &&
          error.code === "CASE_MUTATION_OUTCOME_AMBIGUOUS" &&
          error.exitCode === 70,
      );
      assert.equal(ambiguousCommitCalls, 1);
      assert.equal(runtimeCleanups, 2);
      const failure = readJson(path.join(ambiguousOutDir, "case-failure.json"));
      assert.equal(failure.stage, "commit-contact-draft");
      assert.equal(failure.error_code, "CASE_MUTATION_OUTCOME_AMBIGUOUS");
      assert.equal(failure.diagnostic_code, "CASE_CHILD_CANCELLED");
      assert.equal(failure.mutation_dispatch_count, 1);
      assert.equal(failure.automatic_retry_performed, false);
      assert.equal(fs.existsSync(path.join(ambiguousOutDir, "case-manifest.json")), false);

      const runtimeDriftOutDir = path.join(root, "runtime-drift-before-commit-output");
      authCallsThisRun = 0;
      let runtimeVerifications = 0;
      const commitsBeforeRuntimeDrift = commitDispatches;
      await assert.rejects(
        runProductionContactDraftCase(
          {
            envFile,
            expectedProjectRef: PROJECT_REF,
            expectedUserId: USER_ID,
            outDir: runtimeDriftOutDir,
          },
          {
            processEnv: { PATH: "/safe/bin" },
            now: () => new Date("2026-08-25T12:36:00.000Z"),
            randomUUID: () => CONTACT_ID,
            prepareRuntimeSnapshot: () => ({
              ...fakeRuntime(),
              verifyCurrent: () => {
                runtimeVerifications += 1;
                if (runtimeVerifications === 21) throw new Error("fixture runtime drift");
              },
            }),
            spawnImpl: successfulSpawn,
          },
        ),
        /Runtime evidence drifted at commit-contact-draft/u,
      );
      assert.equal(commitDispatches, commitsBeforeRuntimeDrift);
      assert.equal(
        readJson(path.join(runtimeDriftOutDir, "case-failure.json")).mutation_dispatch_count,
        0,
      );

      const driftOutDir = path.join(root, "drifted-candidate-output");
      authCallsThisRun = 0;
      mutateAfterWriteReceipt = true;
      const commitsBeforeDrift = commitDispatches;
      await assert.rejects(
        runProductionContactDraftCase(
          {
            envFile,
            expectedProjectRef: PROJECT_REF,
            expectedUserId: USER_ID,
            outDir: driftOutDir,
          },
          {
            processEnv: { PATH: "/safe/bin" },
            now: () => new Date("2026-08-25T12:36:00.000Z"),
            randomUUID: () => CONTACT_ID,
            prepareRuntimeSnapshot: fakeRuntime,
            spawnImpl: successfulSpawn,
          },
        ),
        /candidate bytes changed before mutation/u,
      );
      mutateAfterWriteReceipt = false;
      assert.equal(commitDispatches, commitsBeforeDrift);
      assert.equal(
        readJson(path.join(driftOutDir, "case-failure.json")).mutation_dispatch_count,
        0,
      );

      const wrongReceiptOutDir = path.join(root, "wrong-receipt-runtime-output");
      authCallsThisRun = 0;
      receiptPackageVersion = "0.1.2";
      await assert.rejects(
        runProductionContactDraftCase(
          {
            envFile,
            expectedProjectRef: PROJECT_REF,
            expectedUserId: USER_ID,
            outDir: wrongReceiptOutDir,
          },
          {
            processEnv: { PATH: "/safe/bin" },
            now: () => new Date("2026-08-25T12:36:00.000Z"),
            randomUUID: () => CONTACT_ID,
            prepareRuntimeSnapshot: fakeRuntime,
            spawnImpl: successfulSpawn,
          },
        ),
        /receipt CLI does not match the pinned runtime/u,
      );
      receiptPackageVersion = CLI_PACKAGE_VERSION;
      assert.equal(
        readJson(path.join(wrongReceiptOutDir, "case-failure.json")).mutation_dispatch_count,
        0,
      );

      const wrongOwnerOutDir = path.join(root, "wrong-owner-postwrite-output");
      authCallsThisRun = 0;
      wrongPostwriteOwner = true;
      await assert.rejects(
        runProductionContactDraftCase(
          {
            envFile,
            expectedProjectRef: PROJECT_REF,
            expectedUserId: USER_ID,
            outDir: wrongOwnerOutDir,
          },
          {
            processEnv: { PATH: "/safe/bin" },
            now: () => new Date("2026-08-25T12:36:00.000Z"),
            randomUUID: () => CONTACT_ID,
            prepareRuntimeSnapshot: fakeRuntime,
            spawnImpl: successfulSpawn,
          },
        ),
        (error: unknown) =>
          error instanceof ProductionContactDraftCaseError &&
          error.code === "CASE_MUTATION_OUTCOME_AMBIGUOUS" &&
          error.exitCode === 70,
      );
      wrongPostwriteOwner = false;
      assert.equal(
        readJson(path.join(wrongOwnerOutDir, "case-failure.json")).diagnostic_code,
        "CASE_READBACK_FAILED",
      );

      const secretArtifactOutDir = path.join(root, "secret-artifact-output");
      authCallsThisRun = 0;
      injectSecretInPostwrite = true;
      await assert.rejects(
        runProductionContactDraftCase(
          {
            envFile,
            expectedProjectRef: PROJECT_REF,
            expectedUserId: USER_ID,
            outDir: secretArtifactOutDir,
          },
          {
            processEnv: { PATH: "/safe/bin" },
            now: () => new Date("2026-08-25T12:36:00.000Z"),
            randomUUID: () => CONTACT_ID,
            prepareRuntimeSnapshot: fakeRuntime,
            spawnImpl: successfulSpawn,
          },
        ),
        (error: unknown) =>
          error instanceof ProductionContactDraftCaseError &&
          error.code === "CASE_MUTATION_OUTCOME_AMBIGUOUS" &&
          error.exitCode === 70,
      );
      injectSecretInPostwrite = false;
      const secretArtifactText = fs
        .readdirSync(secretArtifactOutDir, { recursive: true, encoding: "utf8" })
        .map((entry) => path.join(secretArtifactOutDir, entry))
        .filter((entry) => fs.existsSync(entry) && fs.statSync(entry).isFile())
        .map((entry) => fs.readFileSync(entry, "utf8"))
        .join("\n");
      assert.doesNotMatch(secretArtifactText, new RegExp(TEST_KEY, "u"));
      assert.equal(fs.existsSync(path.join(secretArtifactOutDir, "case-manifest.json")), false);

      const secretDiskOutDir = path.join(root, "secret-disk-output");
      authCallsThisRun = 0;
      injectSecretInPostwriteDisk = true;
      await assert.rejects(
        runProductionContactDraftCase(
          {
            envFile,
            expectedProjectRef: PROJECT_REF,
            expectedUserId: USER_ID,
            outDir: secretDiskOutDir,
          },
          {
            processEnv: { PATH: "/safe/bin" },
            now: () => new Date("2026-08-25T12:36:00.000Z"),
            randomUUID: () => CONTACT_ID,
            prepareRuntimeSnapshot: fakeRuntime,
            spawnImpl: successfulSpawn,
          },
        ),
        (error: unknown) =>
          error instanceof ProductionContactDraftCaseError &&
          error.code === "CASE_MUTATION_OUTCOME_AMBIGUOUS" &&
          error.exitCode === 70,
      );
      injectSecretInPostwriteDisk = false;
      assert.equal(fs.existsSync(path.join(secretDiskOutDir, "case-manifest.json")), false);

      // Post-dispatch cleanup failure must also normalize to exit-70 CASE_MUTATION_OUTCOME_AMBIGUOUS
      const postDispatchCleanupOut = path.join(root, "post-dispatch-cleanup-failure");
      authCallsThisRun = 0;
      await assert.rejects(
        runProductionContactDraftCase(
          {
            envFile,
            expectedProjectRef: PROJECT_REF,
            expectedUserId: USER_ID,
            outDir: postDispatchCleanupOut,
          },
          {
            processEnv: { PATH: "/safe/bin" },
            now: () => new Date("2026-08-25T12:36:00.000Z"),
            randomUUID: () => CONTACT_ID,
            prepareRuntimeSnapshot: () =>
              fakeRuntime(() => {
                throw new Error("post-dispatch cleanup failure");
              }),
            spawnImpl: successfulSpawn,
          },
        ),
        (error: unknown) =>
          error instanceof ProductionContactDraftCaseError &&
          error.code === "CASE_MUTATION_OUTCOME_AMBIGUOUS" &&
          error.exitCode === 70,
      );
      const postCleanupFailDoc = readJson(path.join(postDispatchCleanupOut, "case-failure.json"));
      assert.equal(postCleanupFailDoc.error_code, "CASE_MUTATION_OUTCOME_AMBIGUOUS");
      assert.equal(postCleanupFailDoc.diagnostic_code, "CASE_RUNTIME_CLEANUP_FAILED");
      assert.equal(postCleanupFailDoc.mutation_dispatch_count, 1);

      const cleanupFailureOutDir = path.join(root, "cleanup-failure-output");
      authCallsThisRun = 0;
      failIdentityReceipt = "AUTH_FIXTURE_FAILED";
      await assert.rejects(
        runProductionContactDraftCase(
          {
            envFile,
            expectedProjectRef: PROJECT_REF,
            expectedUserId: USER_ID,
            outDir: cleanupFailureOutDir,
          },
          {
            processEnv: { PATH: "/safe/bin" },
            now: () => new Date("2026-08-25T12:36:00.000Z"),
            randomUUID: () => CONTACT_ID,
            prepareRuntimeSnapshot: () =>
              fakeRuntime(() => {
                throw new Error("fixture cleanup failure");
              }),
            spawnImpl: successfulSpawn,
          },
        ),
        /CLI failed at identity-before-reads/u,
      );
      failIdentityReceipt = null;
      const cleanupFailure = readJson(path.join(cleanupFailureOutDir, "case-failure.json"));
      assert.equal(cleanupFailure.error_code, "CASE_CHILD_FAILED");
      assert.equal(cleanupFailure.runtime_cleanup_error_code, "CASE_RUNTIME_CLEANUP_FAILED");

      const safeCodeOutDir = path.join(root, "safe-code-output");
      authCallsThisRun = 0;
      failIdentityReceipt = "SUPABASE_OAUTH_LOGIN_REQUIRED";
      await assert.rejects(
        runProductionContactDraftCase(
          {
            envFile,
            expectedProjectRef: PROJECT_REF,
            expectedUserId: USER_ID,
            outDir: safeCodeOutDir,
          },
          {
            processEnv: { PATH: "/safe/bin" },
            now: () => new Date("2026-08-25T12:36:00.000Z"),
            randomUUID: () => CONTACT_ID,
            prepareRuntimeSnapshot: fakeRuntime,
            spawnImpl: successfulSpawn,
          },
        ),
        /CLI failed at identity-before-reads/u,
      );
      failIdentityReceipt = null;
      assert.equal(
        readJson(path.join(safeCodeOutDir, "case-failure.json")).error_code,
        "SUPABASE_OAUTH_LOGIN_REQUIRED",
      );

      for (const secretKind of ["snake", "camel", "bearer", "assign", "escaped"] as const) {
        const preMutationSidecarOutDir = path.join(root, `pre-mutation-sidecar-${secretKind}`);
        authCallsThisRun = 0;
        injectPreMutationSidecarPattern = secretKind;
        const commitsBeforeSidecarSecret: number = commitDispatches;
        await assert.rejects(
          runProductionContactDraftCase(
            {
              envFile,
              expectedProjectRef: PROJECT_REF,
              expectedUserId: USER_ID,
              outDir: preMutationSidecarOutDir,
            },
            {
              processEnv: { PATH: "/safe/bin" },
              now: () => new Date("2026-08-25T12:36:00.000Z"),
              randomUUID: () => CONTACT_ID,
              prepareRuntimeSnapshot: fakeRuntime,
              spawnImpl: successfulSpawn,
            },
          ),
          /Secret material was detected/u,
        );
        injectPreMutationSidecarPattern = null;
        assert.equal(commitDispatches, commitsBeforeSidecarSecret);
        const sidecarFailure = readJson(path.join(preMutationSidecarOutDir, "case-failure.json"));
        assert.equal(sidecarFailure.stage, "public-flow-read");
        assert.equal(sidecarFailure.error_code, "CASE_SECRET_MATERIAL_DETECTED");
        assert.equal(sidecarFailure.secret_material_detected, true);
        assert.equal(sidecarFailure.mutation_dispatch_count, 0);
        const redactedSidecar = fs.readFileSync(
          path.join(preMutationSidecarOutDir, "clean-cwd", "sidecar-leak.log"),
          "utf8",
        );
        assert.doesNotMatch(redactedSidecar, new RegExp(TEST_KEY, "u"));
        assert.doesNotMatch(redactedSidecar, /synthetic-(?:lower-bearer|assign|escaped)-token/u);
      }

      const versionsAmbiguousOutDir = path.join(root, "versions-ambiguous-output");
      authCallsThisRun = 0;
      ambiguousVersionsCompleteness = true;
      const commitsBeforeAmbiguousVersions = commitDispatches;
      await assert.rejects(
        runProductionContactDraftCase(
          {
            envFile,
            expectedProjectRef: PROJECT_REF,
            expectedUserId: USER_ID,
            outDir: versionsAmbiguousOutDir,
          },
          {
            processEnv: { PATH: "/safe/bin" },
            now: () => new Date("2026-08-25T12:36:00.000Z"),
            randomUUID: () => CONTACT_ID,
            prepareRuntimeSnapshot: fakeRuntime,
            spawnImpl: successfulSpawn,
          },
        ),
        /complete absence/u,
      );
      ambiguousVersionsCompleteness = false;
      assert.equal(commitDispatches, commitsBeforeAmbiguousVersions);
      assert.equal(
        readJson(path.join(versionsAmbiguousOutDir, "case-failure.json")).error_code,
        "CASE_PREWRITE_COLLISION",
      );

      const requestDriftOutDir = path.join(root, "request-drift-output");
      authCallsThisRun = 0;
      mutateRequestAfterWriteReceipt = true;
      const commitsBeforeRequestDrift = commitDispatches;
      await assert.rejects(
        runProductionContactDraftCase(
          {
            envFile,
            expectedProjectRef: PROJECT_REF,
            expectedUserId: USER_ID,
            outDir: requestDriftOutDir,
          },
          {
            processEnv: { PATH: "/safe/bin" },
            now: () => new Date("2026-08-25T12:36:00.000Z"),
            randomUUID: () => CONTACT_ID,
            prepareRuntimeSnapshot: fakeRuntime,
            spawnImpl: successfulSpawn,
          },
        ),
        /candidate bytes changed before mutation/u,
      );
      mutateRequestAfterWriteReceipt = false;
      assert.equal(commitDispatches, commitsBeforeRequestDrift);

      for (const [label, toggle, expectSecret, expectedDiagnosticCode] of [
        [
          "malformed-commit-stdout",
          () => (malformedCommitStdout = true),
          false,
          "CASE_CHILD_STDOUT_INVALID",
        ],
        [
          "mismatched-commit-digest",
          () => (mismatchedCommitDigest = true),
          false,
          "CASE_MUTATION_DIGEST_MISMATCH",
        ],
        [
          "mismatched-commit-readback-subject",
          () => (mismatchedCommitReadbackSubject = true),
          false,
          "CASE_MUTATION_READBACK_SUBJECT_MISMATCH",
        ],
        [
          "mismatched-commit-effective-input",
          () => (mismatchedCommitEffectiveInput = true),
          false,
          "CASE_MUTATION_EFFECTIVE_INPUT_MISMATCH",
        ],
        [
          "dry-run-flag-on-commit",
          () => (dryRunFlagOnCommit = true),
          false,
          "CASE_MUTATION_EFFECTIVE_INPUT_MISMATCH",
        ],
        [
          "secret-in-commit-failure",
          () => (secretInCommitFailure = true),
          true,
          "CASE_SECRET_MATERIAL_DETECTED",
        ],
      ] as const) {
        const out = path.join(root, label);
        authCallsThisRun = 0;
        toggle();
        let caught: unknown = null;
        try {
          await runProductionContactDraftCase(
            { envFile, expectedProjectRef: PROJECT_REF, expectedUserId: USER_ID, outDir: out },
            {
              processEnv: { PATH: "/safe/bin" },
              now: () => new Date("2026-08-25T12:36:00.000Z"),
              randomUUID: () => CONTACT_ID,
              prepareRuntimeSnapshot: fakeRuntime,
              spawnImpl: successfulSpawn,
            },
          );
        } catch (error) {
          caught = error;
        } finally {
          malformedCommitStdout = false;
          mismatchedCommitDigest = false;
          mismatchedCommitReadbackSubject = false;
          mismatchedCommitEffectiveInput = false;
          dryRunFlagOnCommit = false;
          secretInCommitFailure = false;
        }
        assert.ok(caught instanceof ProductionContactDraftCaseError, label);
        assert.equal(caught.code, "CASE_MUTATION_OUTCOME_AMBIGUOUS", label);
        assert.equal(caught.exitCode, 70, label);
        const failDoc = readJson(path.join(out, "case-failure.json"));
        assert.equal(failDoc.error_code, "CASE_MUTATION_OUTCOME_AMBIGUOUS", label);
        assert.equal(failDoc.diagnostic_code, expectedDiagnosticCode, label);
        assert.equal(failDoc.mutation_dispatch_count, 1, label);
        assert.equal(failDoc.secret_material_detected, expectSecret, label);
      }

      for (const [label, toggle] of [
        ["unreadable-artifact-during-commit", () => (unreadableArtifactDuringCommit = true)],
        ["readonly-outdir-during-commit", () => (readonlyOutDirDuringCommit = true)],
      ] as const) {
        const out = path.join(root, label);
        authCallsThisRun = 0;
        toggle();
        let caught: unknown = null;
        try {
          await runProductionContactDraftCase(
            { envFile, expectedProjectRef: PROJECT_REF, expectedUserId: USER_ID, outDir: out },
            {
              processEnv: { PATH: "/safe/bin" },
              now: () => new Date("2026-08-25T12:36:00.000Z"),
              randomUUID: () => CONTACT_ID,
              prepareRuntimeSnapshot: fakeRuntime,
              spawnImpl: successfulSpawn,
            },
          );
        } catch (error) {
          caught = error;
        } finally {
          unreadableArtifactDuringCommit = false;
          readonlyOutDirDuringCommit = false;
          try {
            fs.chmodSync(out, 0o700);
          } catch {
            // Best effort before cleanup.
          }
          const locked = path.join(out, "clean-cwd", "unreadable.bin");
          if (fs.existsSync(locked)) fs.chmodSync(locked, 0o600);
        }
        assert.ok(caught instanceof ProductionContactDraftCaseError, label);
        assert.equal(caught.code, "CASE_MUTATION_OUTCOME_AMBIGUOUS", label);
        assert.equal(caught.exitCode, 70, label);
      }

      // Missing self ownership contact without explicit approved env fails closed before commit
      const noOwnershipOut = path.join(root, "missing-ownership-contact");
      authCallsThisRun = 0;
      emptySelfOwnershipContacts = true;
      const commitsBeforeNoOwner = commitDispatches;
      try {
        await assert.rejects(
          runProductionContactDraftCase(
            {
              envFile,
              expectedProjectRef: PROJECT_REF,
              expectedUserId: USER_ID,
              outDir: noOwnershipOut,
            },
            {
              processEnv: { PATH: "/safe/bin" },
              now: () => new Date("2026-08-25T12:36:00.000Z"),
              randomUUID: () => CONTACT_ID,
              prepareRuntimeSnapshot: fakeRuntime,
              spawnImpl: successfulSpawn,
            },
          ),
          /owner-owned contact/u,
        );
      } finally {
        emptySelfOwnershipContacts = false;
      }
      assert.equal(commitDispatches, commitsBeforeNoOwner);
      assert.equal(
        readJson(path.join(noOwnershipOut, "case-failure.json")).error_code,
        "CASE_OWNERSHIP_CONTACT_REQUIRED",
      );

      // Explicit approved ownership contact in env verifies via dataset contact get (not list)
      const explicitEnvFile = path.join(root, "foundry-explicit-owner.env");
      writeText(
        explicitEnvFile,
        [
          `TIANGONG_LCA_API_BASE_URL=https://${PROJECT_REF}.supabase.co/functions/v1`,
          "TIANGONG_LCA_SUPABASE_PUBLISHABLE_KEY=fixture-publishable-key",
          `TIANGONG_LCA_SESSION_FILE=${path.join(root, "oauth-session.json")}`,
          "TIANGONG_LCA_OAUTH_CLIENT_ID=11111111-1111-4111-8111-111111111111",
          `FOUNDRY_CASE_OWNERSHIP_CONTACT_ID=${OWNERSHIP_CONTACT_ID}`,
          `FOUNDRY_CASE_OWNERSHIP_CONTACT_VERSION=${OWNERSHIP_CONTACT_VERSION}`,
          "",
        ].join("\n"),
      );
      if (process.platform !== "win32") fs.chmodSync(explicitEnvFile, 0o600);
      const explicitOut = path.join(root, "explicit-ownership-contact");
      authCallsThisRun = 0;
      emptySelfOwnershipContacts = true;
      try {
        const explicitManifest = await runProductionContactDraftCase(
          {
            envFile: explicitEnvFile,
            expectedProjectRef: PROJECT_REF,
            expectedUserId: USER_ID,
            outDir: explicitOut,
          },
          {
            processEnv: { PATH: "/safe/bin" },
            now: () => new Date("2026-08-25T12:36:00.000Z"),
            randomUUID: () => CONTACT_ID,
            prepareRuntimeSnapshot: fakeRuntime,
            spawnImpl: successfulSpawn,
          },
        );
        assert.equal(explicitManifest.status, "passed");
        assert.equal(
          explicitManifest.stages.some((entry) => entry.stage === "ownership-contact-read"),
          true,
        );
      } finally {
        emptySelfOwnershipContacts = false;
      }

      for (const [label, toggle] of [
        ["tamper-receipt-during-commit", () => (tamperReceiptDuringCommit = true)],
        ["tamper-validation-during-commit", () => (tamperValidationDuringCommit = true)],
      ] as const) {
        const out = path.join(root, label);
        authCallsThisRun = 0;
        toggle();
        try {
          await assert.rejects(
            runProductionContactDraftCase(
              { envFile, expectedProjectRef: PROJECT_REF, expectedUserId: USER_ID, outDir: out },
              {
                processEnv: { PATH: "/safe/bin" },
                now: () => new Date("2026-08-25T12:36:00.000Z"),
                randomUUID: () => CONTACT_ID,
                prepareRuntimeSnapshot: fakeRuntime,
                spawnImpl: successfulSpawn,
              },
            ),
            (error: unknown) =>
              error instanceof ProductionContactDraftCaseError &&
              error.code === "CASE_MUTATION_OUTCOME_AMBIGUOUS" &&
              error.exitCode === 70,
          );
        } finally {
          tamperReceiptDuringCommit = false;
          tamperValidationDuringCommit = false;
        }
        const tamperFail = readJson(path.join(out, "case-failure.json"));
        assert.equal(tamperFail.error_code, "CASE_MUTATION_OUTCOME_AMBIGUOUS");
        assert.equal(tamperFail.diagnostic_code, "CASE_CANDIDATE_ARTIFACT_DRIFT");
        assert.equal(fs.existsSync(path.join(out, "case-manifest.json")), false);
      }

      for (const [label, toggle] of [
        ["contradictory-postwrite-get", () => (contradictoryPostwriteGetCompleteness = true)],
        ["duplicate-postwrite-versions", () => (duplicatePostwriteVersionsTotal = true)],
      ] as const) {
        const out = path.join(root, label);
        authCallsThisRun = 0;
        toggle();
        try {
          await assert.rejects(
            runProductionContactDraftCase(
              { envFile, expectedProjectRef: PROJECT_REF, expectedUserId: USER_ID, outDir: out },
              {
                processEnv: { PATH: "/safe/bin" },
                now: () => new Date("2026-08-25T12:36:00.000Z"),
                randomUUID: () => CONTACT_ID,
                prepareRuntimeSnapshot: fakeRuntime,
                spawnImpl: successfulSpawn,
              },
            ),
            (error: unknown) =>
              error instanceof ProductionContactDraftCaseError &&
              error.code === "CASE_MUTATION_OUTCOME_AMBIGUOUS" &&
              error.exitCode === 70,
          );
        } finally {
          contradictoryPostwriteGetCompleteness = false;
          duplicatePostwriteVersionsTotal = false;
        }
        const readbackFail = readJson(path.join(out, "case-failure.json"));
        assert.equal(readbackFail.error_code, "CASE_MUTATION_OUTCOME_AMBIGUOUS");
        assert.equal(readbackFail.diagnostic_code, "CASE_READBACK_FAILED");
        assert.equal(readbackFail.mutation_dispatch_count, 1);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("production contact payload with live ownership contact has zero self-references under real CLI 0.4.6 list-references", (t) => {
  const root = testTmpRoot("production-contact-no-self-ref");
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const candidate = contactPayload(CONTACT_ID, new Date("2026-08-25T12:36:00.000Z"), {
    id: OWNERSHIP_CONTACT_ID,
    version: OWNERSHIP_CONTACT_VERSION,
  });
  const candidatePath = path.join(root, "contact.json");
  writeJson(candidatePath, candidate);
  const installedCli = resolveInstalledTiangongLcaCliPackage();
  const listed = spawnSync(
    process.execPath,
    [
      installedCli.binPath,
      "dataset",
      "contact",
      "list-references",
      "--input",
      candidatePath,
      "--json",
    ],
    { encoding: "utf8", shell: false },
  );
  assert.equal(listed.status, 0, listed.stderr);
  const parsed = JSON.parse(listed.stdout) as {
    data: { references: Array<{ type: string; id: string; version: string }> };
  };
  assert.equal(
    parsed.data.references.some((ref) => ref.id === CONTACT_ID),
    false,
    "candidate contact must not self-reference its own absent UUID",
  );
  assert.equal(
    parsed.data.references.some(
      (ref) =>
        ref.type === "contact" &&
        ref.id === OWNERSHIP_CONTACT_ID &&
        ref.version === OWNERSHIP_CONTACT_VERSION,
    ),
    true,
  );
});

test("production contact case boundary rejects parent directory '..' as outDir", () => {
  assert.throws(
    () => assertGitIgnoredCaseOutDir(repoRoot, path.dirname(repoRoot)),
    /git-ignored per-run directory/u,
  );
  assert.throws(
    () => assertGitIgnoredCaseOutDir(repoRoot, repoRoot),
    /git-ignored per-run directory/u,
  );
});

test("production contact secret detector redacts header, env-var, Basic, Cookie, and escaped secrets idempotently", () => {
  const samples = [
    "Authorization=Bearer synthetic-bearer-12345",
    "Authorization: Basic c3ludGhldGljOnNlY3JldA==",
    "Cookie: session_id=synthetic-cookie-secret; theme=light",
    'Cookie: sid="synthetic-quoted-cookie"',
    "   Cookie: sid=synthetic-indented-cookie",
    '{"message":"Set-Cookie: sid=synthetic-embedded-cookie; Secure"}',
    '{"x-api-key":"synthetic-json-apikey"}',
    '{"X-Auth-Token":"synthetic-json-authtoken"}',
    '{"headers":{"set-cookie":["sid=synthetic-array-cookie"]}}',
    '{"headers":{"Cookie":{"sid":"synthetic-nested-jsonl-cookie"}}}\n{}',
    '{"access_token":"synthetic-duplicate-key-secret","access_token":"[REDACTED]"}',
    '{"Cookie":{"sid":"synthetic-duplicate-nested-secret"},"Cookie":"[REDACTED]"}',
    '{"headers":{"Cookie":{"sid":"synthetic-first"}},"message":"Cookie: synthetic-second"}',
    '{"headers":{"Cookie":{"sid":"synthetic-first"}},"message":"Cookie: synthetic-second"}\n{}',
    '{"access\\u005ftoken":"synthetic-escaped-dup","access_token":"[REDACTED]"}',
    '{"password":123456}',
    '{"authToken":"synthetic-camel-auth","bearerToken":"synthetic-camel-bearer","csrfToken":"synthetic-camel-csrf"}',
    "refresh-token=synthetic-kebab-assign",
    '{"refresh-token":"synthetic-kebab-dup","refresh-token":"[REDACTED]"}',
    '{"refresh-token":"synthetic-kebab-jsonl","refresh-token":"[REDACTED]"}\n{}',
    "authToken=synthetic-camel-assign",
    "setCookie=synthetic-setcookie-camel",
    '{"setCookie":"synthetic-setcookie-json"}',
    '{"message":"Authorization: Bearer synthetic-dup-ordinary","message":"ok"}',
    "Set-Cookie: access_token=synthetic-setcookie-secret; HttpOnly",
    "X-API-Key: synthetic-api-key-777",
    "TIANGONG_LCA_ACCESS_TOKEN=synthetic-env-token-999",
    'wrapped="{\\"TIANGONG_LCA_PASSWORD\\":\\"synthetic-pw-888\\"}"',
  ];
  for (const sample of samples) {
    assert.equal(containsSecretMaterial(sample, []), true, sample);
    const once = redactCredentialText(sample, []);
    assert.notEqual(once, sample, sample);
    assert.doesNotMatch(once, /synthetic-|c3ludGhldGlj/u, sample);
    assert.equal(containsSecretMaterial(once, []), false, `must be idempotent: ${once}`);
    assert.equal(redactCredentialText(once, []), once, `second pass changed: ${once}`);
  }
});

test("production contact discovery, validation, prewrite, and commit validators reject incomplete or contradictory envelopes", () => {
  const expectedOrigin = `https://${PROJECT_REF}.supabase.co`;
  const payload = contactPayload(CONTACT_ID, new Date("2026-08-25T12:36:00.000Z"));
  const payloadSha = testCanonicalJsonSha256(payload);
  const digest = cliContentDigest(payload);
  const fullStdoutLayers = {
    schema: { status: "passed", issue_count: 0 },
    authoring_evidence: { status: "passed", issue_count: 0 },
    content: { status: "passed", issue_count: 0 },
    multilingual: { status: "passed", issue_count: 0 },
  };
  const fullDiskLayers = {
    schema: { status: "passed", issue_count: 0, issues: [] },
    authoring_evidence: { status: "passed", issue_count: 0, issues: [] },
    content: { status: "passed", issue_count: 0, issues: [] },
    multilingual: { status: "passed", issue_count: 0, issues: [] },
  };
  const baseVal = {
    id: CONTACT_ID,
    version: "00.00.001",
    type: "contact",
    status: "passed",
    issue_count: 0,
    issues: [],
    payload_sha256: payloadSha,
    checks: ["schema", "business"],
    validation_layers: fullStdoutLayers,
  };
  const baseDisk = { ...baseVal, validation_layers: fullDiskLayers };
  // Passing control
  validateValidationReport(
    envelope(
      "dataset contact validate",
      "validation_passed",
      { validation: baseVal },
      { effectiveInput: { checks: ["schema", "business"], contentDigest: digest } },
    ),
    baseDisk,
    CONTACT_ID,
    payloadSha,
    digest,
  );
  // Missing layers on stdout or disk, or truncated checks must fail closed
  assert.throws(
    () =>
      validateValidationReport(
        envelope(
          "dataset contact validate",
          "validation_passed",
          {
            validation: {
              ...baseVal,
              validation_layers: { schema: { status: "passed", issue_count: 0 } },
            },
          },
          { effectiveInput: { checks: ["schema", "business"], contentDigest: digest } },
        ),
        baseDisk,
        CONTACT_ID,
        payloadSha,
        digest,
      ),
    /omitted required layer/u,
  );
  assert.throws(
    () =>
      validateValidationReport(
        envelope(
          "dataset contact validate",
          "validation_passed",
          { validation: { ...baseVal, checks: ["schema"] } },
          { effectiveInput: { checks: ["schema", "business"], contentDigest: digest } },
        ),
        { ...baseDisk, checks: ["schema"] },
        CONTACT_ID,
        payloadSha,
        digest,
      ),
    /Offline contact validation did not pass/u,
  );

  // Public flow read rejects contradictory pagination and unexpected owner filter
  assert.throws(
    () =>
      validatePublicFlowRead(
        envelope(
          "dataset flow list",
          "datasets_listed",
          { items: [{ type: "flow", id: "pub", version: "00.00.001", stateCode: 100 }] },
          {
            environment: expectedOrigin,
            effectiveInput: { type: "flow", action: "list", state: 100, limit: 1 },
          },
          { returned: 1, hasMore: false, nextCursor: "stale-cursor", truncated: false },
        ),
        expectedOrigin,
      ),
    /bounded state-100/u,
  );
  assert.throws(
    () =>
      validatePublicFlowRead(
        envelope(
          "dataset flow list",
          "datasets_listed",
          { items: [{ type: "flow", id: "pub", version: "00.00.001", stateCode: 100 }] },
          {
            environment: expectedOrigin,
            effectiveInput: { type: "flow", action: "list", state: 100, limit: 1, owner: USER_ID },
          },
          { returned: 1, hasMore: false, nextCursor: null, truncated: false },
        ),
        expectedOrigin,
      ),
    /bounded state-100/u,
  );

  // Prewrite absent get rejects unexpected owner/state filter and contradictory completeness
  for (const extra of [
    {
      effectiveInput: {
        type: "contact",
        action: "get",
        id: CONTACT_ID,
        version: "00.00.001",
        owner: USER_ID,
      },
      completeness: { returned: 0, total: 0, hasMore: false, nextCursor: null, truncated: false },
    },
    {
      effectiveInput: { type: "contact", action: "get", id: CONTACT_ID, version: "00.00.001" },
      completeness: {
        returned: 0,
        total: 1,
        hasMore: true,
        nextCursor: "cursor-1",
        truncated: true,
      },
    },
  ]) {
    assert.throws(
      () =>
        validatePrewriteAbsentGet(
          {
            schemaVersion: 1,
            operation: "dataset contact get",
            status: "failed",
            outcome: "not_found_or_not_visible",
            data: {},
            context: { environment: expectedOrigin, effectiveInput: extra.effectiveInput },
            completeness: extra.completeness,
            error: { category: "not_found_or_not_visible", code: "DATASET_NOT_FOUND" },
          },
          CONTACT_ID,
          expectedOrigin,
        ),
      /absent contact version/u,
    );
  }

  // Absence envelope with contradictory data.subject or data.content must reject
  assert.throws(
    () =>
      validatePrewriteAbsentGet(
        {
          schemaVersion: 1,
          operation: "dataset contact get",
          status: "failed",
          outcome: "not_found_or_not_visible",
          data: { subject: { type: "contact", id: CONTACT_ID, version: "00.00.001" } },
          context: {
            environment: expectedOrigin,
            effectiveInput: {
              type: "contact",
              action: "get",
              id: CONTACT_ID,
              version: "00.00.001",
            },
          },
          completeness: {
            returned: 0,
            total: 0,
            hasMore: false,
            nextCursor: null,
            truncated: false,
          },
          error: { category: "not_found_or_not_visible", code: "DATASET_NOT_FOUND" },
        },
        CONTACT_ID,
        expectedOrigin,
      ),
    /absent contact version/u,
  );

  // Prewrite absent versions probe rejects contradictory data.subject or context.subjects
  assert.throws(
    () =>
      validatePrewriteAbsentVersions(
        envelope(
          "dataset contact versions",
          "datasets_listed",
          {
            items: [],
            subject: { type: "contact", id: CONTACT_ID, version: "00.00.001" },
          },
          {
            environment: expectedOrigin,
            subjects: [{ type: "contact", id: CONTACT_ID, version: "00.00.001" }],
            effectiveInput: {
              type: "contact",
              action: "versions",
              id: CONTACT_ID,
              limit: 1,
            },
          },
          { returned: 0, total: 0, hasMore: false, nextCursor: null, truncated: false },
        ),
        CONTACT_ID,
        expectedOrigin,
      ),
    /absence of existing contact versions/u,
  );

  // Dry-run rejects contradictory mutation evidence (acknowledged, acknowledgement, readback)
  assert.throws(
    () =>
      validateDryRun(
        envelope(
          "dataset contact create",
          "preview_completed",
          {
            subject: { type: "contact", id: CONTACT_ID, version: "00.00.001" },
            contentDigest: digest,
            acknowledged: true,
            acknowledgement: { received: true, ok: true },
            readback: {
              contentMatchesIntent: true,
              subject: { type: "contact", id: CONTACT_ID, version: "00.00.001" },
            },
          },
          {
            environment: expectedOrigin,
            actor: { id: USER_ID, source: "online" },
            requestId: "req-1",
            effectiveInput: {
              id: CONTACT_ID,
              version: "00.00.001",
              action: "create",
              contentDigest: digest,
            },
          },
          { dryRun: true },
        ),
        CONTACT_ID,
        USER_ID,
        expectedOrigin,
        "req-1",
        digest,
      ),
    /contradictory preview\/mutation/u,
  );

  // Commit rejects conflicting diagnostic payload and nested acknowledgement ok: false
  assert.throws(
    () =>
      validateCommit(
        envelope(
          "dataset contact create",
          "dataset_written",
          {
            subject: { type: "contact", id: CONTACT_ID, version: "00.00.001" },
            contentDigest: digest,
            acknowledged: true,
            diagnostic: { code: "WRITE_READBACK_MISMATCH", message: "mismatch" },
            readback: {
              contentMatchesIntent: true,
              subject: { type: "contact", id: CONTACT_ID, version: "00.00.001" },
            },
          },
          {
            environment: expectedOrigin,
            actor: { id: USER_ID, source: "online" },
            requestId: "req-1",
            effectiveInput: {
              id: CONTACT_ID,
              version: "00.00.001",
              action: "create",
              contentDigest: digest,
            },
          },
        ),
        CONTACT_ID,
        USER_ID,
        expectedOrigin,
        "req-1",
        digest,
      ),
    /unconfirmed or ambiguous mutation outcome/u,
  );
  assert.equal(
    safeChildDiagnosticCode(
      JSON.stringify({
        error: { code: "WRITE_OUTCOME_UNKNOWN" },
        data: { diagnostic: { code: "WRITE_READBACK_MISMATCH", message: "secret details" } },
      }),
    ),
    "WRITE_READBACK_MISMATCH",
  );
  assert.equal(
    safeChildDiagnosticCode(
      JSON.stringify({ data: { diagnostic: { code: "UNLISTED_ARBITRARY_CODE" } } }),
    ),
    null,
  );

  // Commit rejects nested acknowledgement ok: false even when top-level acknowledged: true
  assert.throws(
    () =>
      validateCommit(
        envelope(
          "dataset contact create",
          "dataset_written",
          {
            subject: { type: "contact", id: CONTACT_ID, version: "00.00.001" },
            contentDigest: digest,
            stage: "readback",
            acknowledged: true,
            acknowledgement: { received: true, ok: false },
            readback: {
              contentMatchesIntent: true,
              subject: { type: "contact", id: CONTACT_ID, version: "00.00.001" },
            },
          },
          {
            environment: expectedOrigin,
            actor: { id: USER_ID, source: "online" },
            requestId: "req-1",
            observation: { source: "remote", time: "2026-08-25T12:36:00.000Z" },
            effectiveInput: {
              id: CONTACT_ID,
              version: "00.00.001",
              action: "create",
              contentDigest: digest,
            },
          },
        ),
        CONTACT_ID,
        USER_ID,
        expectedOrigin,
        "req-1",
        digest,
      ),
    /subject or binding drifted/u,
  );

  // Dry-run rejects recovery payload even without other mutation fields
  assert.throws(
    () =>
      validateDryRun(
        envelope(
          "dataset contact create",
          "preview_completed",
          {
            subject: { type: "contact", id: CONTACT_ID, version: "00.00.001" },
            contentDigest: digest,
            recovery: { guidance: "reconcile" },
          },
          {
            environment: expectedOrigin,
            actor: { id: USER_ID, source: "online" },
            requestId: "req-1",
            effectiveInput: {
              id: CONTACT_ID,
              version: "00.00.001",
              action: "create",
              contentDigest: digest,
            },
          },
          { dryRun: true },
        ),
        CONTACT_ID,
        USER_ID,
        expectedOrigin,
        "req-1",
        digest,
      ),
    /contradictory preview\/mutation/u,
  );

  // Commit rejects recovery payload and contradictory readback.available / establishesRequestOutcome
  for (const [label, extraData, extraReadback, pattern] of [
    ["commit-recovery", { recovery: { guidance: "check" } }, {}, /unconfirmed or ambiguous/u],
    ["readback-unavailable", {}, { available: false }, /exact intent-matching readback/u],
    [
      "readback-unestablished",
      {},
      { establishesRequestOutcome: false },
      /exact intent-matching readback/u,
    ],
  ] as const) {
    assert.throws(
      () =>
        validateCommit(
          envelope(
            "dataset contact create",
            "dataset_written",
            {
              subject: { type: "contact", id: CONTACT_ID, version: "00.00.001" },
              contentDigest: digest,
              stage: "readback",
              acknowledged: true,
              acknowledgement: { received: true },
              ...extraData,
              readback: {
                contentMatchesIntent: true,
                ...extraReadback,
                subject: { type: "contact", id: CONTACT_ID, version: "00.00.001" },
              },
            },
            {
              environment: expectedOrigin,
              actor: { id: USER_ID, source: "online" },
              requestId: "req-1",
              observation: { source: "remote", time: "2026-08-25T12:36:00.000Z" },
              effectiveInput: {
                id: CONTACT_ID,
                version: "00.00.001",
                action: "create",
                contentDigest: digest,
              },
            },
          ),
          CONTACT_ID,
          USER_ID,
          expectedOrigin,
          "req-1",
          digest,
        ),
      pattern,
      label,
    );
  }

  assert.throws(
    () =>
      validateSelfOwnershipContactRead(
        envelope(
          "dataset contact list",
          "datasets_listed",
          { items: [] },
          {
            environment: expectedOrigin,
            effectiveInput: {
              type: "contact",
              action: "list",
              owner: USER_ID,
              state: 0,
              limit: 1,
            },
          },
          {
            returned: 1,
            total: 0,
            hasMore: false,
            nextCursor: null,
            truncated: false,
          },
        ),
        USER_ID,
        expectedOrigin,
        CONTACT_ID,
      ),
    /inconsistent completeness/u,
  );

  // P1-3: GET validators require consistent single context.subjects; postwrite versions rejects owner/state/fields filters
  const validSubject = {
    type: "contact",
    id: CONTACT_ID,
    version: "00.00.001",
    owner: USER_ID,
    stateCode: 0,
  };
  const diskTmp = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-p13-contact-"));
  const diskOut = path.join(diskTmp, "postwrite.json");
  const diskBody = JSON.stringify(payload);
  fs.writeFileSync(diskOut, diskBody);
  const diskFact = {
    path: "postwrite.json",
    bytes: Buffer.byteLength(diskBody),
    sha256: sha256Text(diskBody),
  };
  try {
    for (const [label, subjects] of [
      ["missing-subjects", undefined],
      ["empty-subjects", []],
      ["conflicting-owner", [{ ...validSubject, owner: "other-user" }]],
      ["extra-subject", [validSubject, validSubject]],
    ] as const) {
      assert.throws(
        () =>
          validatePostwriteVerify(
            envelope(
              "dataset contact get",
              "dataset_read",
              { subject: validSubject },
              {
                environment: expectedOrigin,
                ...(subjects !== undefined ? { subjects } : {}),
                effectiveInput: {
                  type: "contact",
                  action: "get",
                  id: CONTACT_ID,
                  version: "00.00.001",
                },
              },
              { returned: 1, hasMore: false, nextCursor: null, truncated: false },
              [{ path: diskOut, purpose: "complete_result", bytes: diskFact.bytes }],
            ),
            payload,
            diskFact,
            diskOut,
            expectedOrigin,
            CONTACT_ID,
            USER_ID,
            payloadSha,
          ),
        /unique owner draft/u,
        label,
      );
    }
    for (const [label, extraInput, extraData] of [
      ["owner-filter", { owner: USER_ID }, {}],
      ["state-filter", { state: 0 }, {}],
      ["fields-filter", { fields: "id" }, {}],
      ["extra-data-key", {}, { subject: validSubject }],
    ] as const) {
      assert.throws(
        () =>
          validatePostwriteUniqueVersion(
            envelope(
              "dataset contact versions",
              "datasets_listed",
              { items: [validSubject], ...extraData },
              {
                environment: expectedOrigin,
                effectiveInput: {
                  type: "contact",
                  action: "versions",
                  id: CONTACT_ID,
                  limit: 2,
                  ...extraInput,
                },
              },
              { returned: 1, total: 1, hasMore: false, nextCursor: null, truncated: false },
            ),
            CONTACT_ID,
            USER_ID,
            expectedOrigin,
          ),
        /unique owner draft/u,
        label,
      );
    }
  } finally {
    fs.rmSync(diskTmp, { recursive: true, force: true });
  }
});
