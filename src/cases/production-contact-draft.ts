#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { randomUUID as nodeRandomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { inside } from "../lib/foundry-runtime-cache.ts";
import { readFoundryCliIdentityResult } from "../lib/foundry-runtime-identity.ts";
import { parseFreshIntentBoundAuthReceipt, sha256Json } from "../lib/identity-preflight-proof.ts";
import {
  artifactInventory,
  containsSecretMaterial,
  fileFactFromBytes,
  hasSecretInTree,
  isDirectEntryModule,
  readDiskJsonArtifact,
  redactSecretsInTree,
  renderProductionContactDraftHelp,
  safeChildDiagnosticCode,
  writeFailure,
  writePrivateFile,
  writePrivateJson,
} from "./production-contact-draft-artifacts.ts";
import {
  cliContentDigest,
  contactPayload,
  parseSingleJsonLine,
  safeChildCode,
  signalExitCode,
  validateApprovedOwnershipContactGet,
  validateCommit,
  validateDryRun,
  validatePostwriteUniqueVersion,
  validatePostwriteVerify,
  validatePrewriteAbsentGet,
  validatePrewriteAbsentVersions,
  validatePublicFlowRead,
  validateSelfDraftRead,
  validateSelfOwnershipContactRead,
  validateValidationReport,
} from "./production-contact-draft-reports.ts";
import {
  CASE_SCHEMA,
  CHILD_TIMEOUT_MS,
  MAX_CHILD_OUTPUT_BYTES,
  ProductionContactDraftCaseError,
  RECEIPT_MAX_AGE_MS,
  assertCanonicalUuid,
  assertGitIgnoredCaseOutDir,
  assertPrivateParentInsideRepository,
  assertReceiptRuntime,
  environmentOriginFromBaseUrl,
  fail,
  hardenTree,
  normalizeOptions,
  parseProductionContactDraftCaseArgs,
  prepareRuntimeSnapshotForRunner,
  projectRefFromBaseUrl,
  readCaseEnv,
  readRegularFile,
  remoteEnv,
  repositoryRoot,
  systemEnv,
  token,
  validateRuntimeEvidence,
  type ArtifactFact,
  type JsonRecord,
  type ManifestScope,
  type ProductionContactDraftCaseManifest,
  type ProductionContactDraftCaseOptions,
  type ProductionContactDraftRuntimeEvidence,
  type ProductionContactDraftSpawn,
  type RunProductionContactDraftCaseDeps,
  type SpawnResult,
  type StageEvidence,
} from "./production-contact-draft-runtime.ts";

export {
  parseProductionContactDraftCaseArgs,
  type ProductionContactDraftCaseManifest,
  type ProductionContactDraftCaseOptions,
  type ProductionContactDraftRuntimeEvidence,
  type ProductionContactDraftSpawn,
  type RunProductionContactDraftCaseDeps,
};

function prepareRuntimeSnapshot(): ProductionContactDraftRuntimeEvidence {
  return prepareRuntimeSnapshotForRunner(import.meta.url);
}

export async function runProductionContactDraftCase(
  rawOptions: ProductionContactDraftCaseOptions,
  deps: RunProductionContactDraftCaseDeps = {},
): Promise<ProductionContactDraftCaseManifest> {
  const options = normalizeOptions(rawOptions);
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    return fail(
      "Secure private case storage is unsupported on Windows without a verified user-exclusive ACL.",
      "CASE_PLATFORM_PRIVATE_STORAGE_UNSUPPORTED",
      2,
    );
  }
  const root = repositoryRoot();
  assertPrivateParentInsideRepository(root, options.outDir);
  assertGitIgnoredCaseOutDir(root, options.outDir);
  const runtime = validateRuntimeEvidence(
    (deps.prepareRuntimeSnapshot ?? prepareRuntimeSnapshot)(),
  );
  let cleanupAttempted = false;
  let runtimeCleanupErrorCode: string | null = null;
  const cleanup = (): void => {
    if (cleanupAttempted) return;
    cleanupAttempted = true;
    try {
      runtime.cleanup();
    } catch {
      runtimeCleanupErrorCode = "CASE_RUNTIME_CLEANUP_FAILED";
    }
  };
  const now = deps.now ?? (() => new Date());
  const processEnv = deps.processEnv ?? process.env;
  const spawnImpl =
    deps.spawnImpl ??
    ((command: string, args: string[], spawnOptions: ProductionContactDraftSpawn["options"]) =>
      spawnSync(command, args, spawnOptions));
  const stages: StageEvidence[] = [];
  const pinnedEvidence = new Map<string, Buffer>();
  let stage = "prepare";
  let mutationDispatchCount = 0;
  let contactId: string | null = null;
  let secrets: string[] = [];
  let secretMaterialDetected = false;

  try {
    const outParent = path.dirname(options.outDir);
    const outParentExisted = existsSync(outParent);
    try {
      mkdirSync(outParent, { recursive: true, mode: 0o700 });
      if (!lstatSync(outParent).isDirectory()) throw new Error("not a directory");
      const realParent = realpathSync(outParent);
      if (!inside(root, realParent)) {
        throw new Error("parent escaped repository");
      }
      if (!outParentExisted && process.platform !== "win32") chmodSync(outParent, 0o700);
    } catch {
      return fail(
        "Production case output parent could not be created safely.",
        "CASE_OUTPUT_PARENT_CREATE_FAILED",
        2,
      );
    }
    try {
      mkdirSync(options.outDir, { recursive: false, mode: 0o700 });
    } catch {
      return fail(
        "Production case output directory could not be created exclusively.",
        "CASE_OUTPUT_CREATE_FAILED",
        2,
      );
    }
    if (process.platform !== "win32") chmodSync(options.outDir, 0o700);
    const cleanCwd = path.join(options.outDir, "clean-cwd");
    mkdirSync(cleanCwd, { recursive: false, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(cleanCwd, 0o700);
    const cliHome = path.join(options.outDir, "cli-home");
    mkdirSync(cliHome, { recursive: false, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(cliHome, 0o700);
    if (existsSync(path.join(cleanCwd, ".env"))) {
      return fail("Production case cwd contains .env.", "CASE_CWD_UNSAFE", 2);
    }

    const pinPrivateFile = (filePath: string, text: string, mode = 0o600): Buffer => {
      writePrivateFile(filePath, text, mode);
      const bytes = Buffer.from(text, "utf8");
      pinnedEvidence.set(filePath, bytes);
      return bytes;
    };
    const pinPrivateJson = (filePath: string, value: unknown, mode = 0o600): Buffer =>
      pinPrivateFile(filePath, `${JSON.stringify(value, null, 2)}\n`, mode);
    const assertPinnedEvidenceImmutable = (): void => {
      for (const [filePath, expectedBytes] of pinnedEvidence.entries()) {
        if (!readRegularFile(filePath).equals(expectedBytes)) {
          fail(
            "The candidate bytes changed before mutation dispatch or manifest sealing.",
            "CASE_CANDIDATE_ARTIFACT_DRIFT",
          );
        }
      }
    };

    contactId = assertCanonicalUuid((deps.randomUUID ?? nodeRandomUUID)(), "Generated contact id");
    const executionTime = now();

    const invoke = (
      stageName: string,
      argv: string[],
      env: NodeJS.ProcessEnv,
      diskReportPath: string | null,
      optionsForInvoke: {
        markMutationDispatch?: boolean;
        allowedExitCodes?: readonly number[];
        stdinText?: string;
      } = {},
    ): { report: JsonRecord; diskReport: JsonRecord | null; diskFact: ArtifactFact | null } => {
      const { markMutationDispatch = false, allowedExitCodes = [0], stdinText } = optionsForInvoke;
      stage = stageName;
      if (diskReportPath && existsSync(diskReportPath)) {
        return fail(`Refusing stale report path at ${stageName}.`, "CASE_STALE_ARTIFACT");
      }
      const spawnOptions: ProductionContactDraftSpawn["options"] = {
        cwd: cleanCwd,
        env,
        ...(stdinText !== undefined ? { input: stdinText } : {}),
        shell: false,
        encoding: "utf8",
        maxBuffer: MAX_CHILD_OUTPUT_BYTES,
        timeout: CHILD_TIMEOUT_MS,
        windowsHide: true,
      };
      let child: SpawnResult;
      try {
        runtime.verifyCurrent();
      } catch {
        return fail(`Runtime evidence drifted at ${stageName}.`, "CASE_RUNTIME_DRIFT");
      }
      if (markMutationDispatch) mutationDispatchCount += 1;
      try {
        child = spawnImpl(process.execPath, [runtime.entrypoint, ...argv], spawnOptions);
      } catch {
        return fail(`CLI spawn failed at ${stageName}.`, "CASE_CHILD_SPAWN_FAILED");
      }
      const stdout = typeof child.stdout === "string" ? child.stdout : "";
      const stderr = typeof child.stderr === "string" ? child.stderr : "";
      let secretInTree = false;
      try {
        secretInTree = hasSecretInTree(options.outDir, secrets);
      } catch {
        return fail(
          `Artifact secret inspection failed at ${stageName}.`,
          "CASE_ARTIFACT_INSPECTION_FAILED",
        );
      }
      if (
        containsSecretMaterial(stdout, secrets) ||
        containsSecretMaterial(stderr, secrets) ||
        secretInTree
      ) {
        secretMaterialDetected = true;
        return fail(
          "Secret material was detected in production case child output or artifacts.",
          "CASE_SECRET_MATERIAL_DETECTED",
        );
      }
      try {
        runtime.verifyCurrent();
      } catch {
        return fail(`Runtime evidence drifted at ${stageName}.`, "CASE_RUNTIME_DRIFT");
      }
      if (
        child.error ||
        child.status === null ||
        !allowedExitCodes.includes(child.status) ||
        child.signal !== null ||
        stderr !== ""
      ) {
        if (child.signal) {
          return fail(
            `CLI was cancelled at ${stageName}.`,
            "CASE_CHILD_CANCELLED",
            signalExitCode(child.signal),
          );
        }
        return fail(
          `CLI failed at ${stageName}.`,
          child.error ? "CASE_CHILD_SPAWN_FAILED" : safeChildCode(stdout, stderr),
          1,
          child.error ? null : safeChildDiagnosticCode(stdout),
        );
      }
      const report = parseSingleJsonLine(stdout, stageName);
      const disk = diskReportPath ? readDiskJsonArtifact(diskReportPath, stageName) : null;
      if (diskReportPath && disk) pinnedEvidence.set(diskReportPath, disk.bytes);
      stages.push({
        stage: stageName,
        argv,
        argv_sha256: sha256Json(argv),
        report_sha256: sha256Json(report),
        disk_report_sha256: disk?.fact.sha256 ?? null,
        status: token(report.status),
      });
      return { report, diskReport: disk?.value ?? null, diskFact: disk?.fact ?? null };
    };

    const offlineEnv = { ...systemEnv(processEnv), HOME: cliHome };
    const offlineValidateDir = path.join(options.outDir, "offline-validate");
    mkdirSync(offlineValidateDir, { recursive: false, mode: 0o700 });
    const offlineTemplate = contactPayload(contactId, executionTime);
    const offlineTemplatePath = path.join(offlineValidateDir, "offline-candidate.json");
    pinPrivateFile(offlineTemplatePath, `${JSON.stringify(offlineTemplate, null, 2)}\n`);
    chmodSync(offlineTemplatePath, 0o400);
    const offlineValidationReportPath = path.join(offlineValidateDir, "validation-report.json");
    const offlineValidation = invoke(
      "offline-validate",
      [
        "dataset",
        "contact",
        "validate",
        "--input",
        offlineTemplatePath,
        "--output",
        offlineValidationReportPath,
        "--json",
      ],
      offlineEnv,
      offlineValidationReportPath,
    );
    validateValidationReport(
      offlineValidation.report,
      offlineValidation.diskReport!,
      contactId,
      sha256Json(offlineTemplate),
      cliContentDigest(offlineTemplate),
    );

    stage = "load-production-env";
    const caseEnv = readCaseEnv(options.envFile, root);
    secrets = [caseEnv.TIANGONG_LCA_SESSION_FILE];
    if (projectRefFromBaseUrl(caseEnv.TIANGONG_LCA_API_BASE_URL) !== options.expectedProjectRef) {
      return fail("Production env project does not match intent.", "CASE_PROJECT_MISMATCH", 2);
    }
    const expectedEnvironment = environmentOriginFromBaseUrl(caseEnv.TIANGONG_LCA_API_BASE_URL);
    const authenticatedEnv = remoteEnv(processEnv, caseEnv, cliHome);

    const authArgv = [
      "auth",
      "identity-receipt",
      "--expected-project-ref",
      options.expectedProjectRef,
      "--expected-user-id",
      options.expectedUserId,
      "--json",
    ];
    const readAuthReceipt = (stageName: string) => {
      const { report } = invoke(stageName, authArgv, authenticatedEnv, null);
      let rawReceipt: unknown;
      try {
        rawReceipt = readFoundryCliIdentityResult(
          JSON.stringify(report),
          runtime.cliPackageVersion,
        );
      } catch {
        return fail("Identity receipt envelope was invalid.", "CASE_RECEIPT_INVALID");
      }
      const parsed = parseFreshIntentBoundAuthReceipt(rawReceipt, {
        nowMs: now().getTime(),
        maxAgeMs: RECEIPT_MAX_AGE_MS,
        expectedProjectRef: options.expectedProjectRef,
        expectedUserId: options.expectedUserId,
      });
      assertReceiptRuntime(parsed, runtime);
      return parsed;
    };

    const firstReceipt = readAuthReceipt("identity-before-reads");
    const firstReceiptPath = path.join(options.outDir, "identity-receipt-before-reads.json");
    pinPrivateJson(firstReceiptPath, firstReceipt);
    chmodSync(firstReceiptPath, 0o400);

    const publicRead = invoke(
      "public-flow-read",
      ["dataset", "flow", "list", "--state", "100", "--limit", "1", "--json"],
      authenticatedEnv,
      null,
    );
    validatePublicFlowRead(publicRead.report, expectedEnvironment);

    const ownershipContact = caseEnv.ownershipContact
      ? validateApprovedOwnershipContactGet(
          invoke(
            "ownership-contact-read",
            [
              "dataset",
              "contact",
              "get",
              "--id",
              caseEnv.ownershipContact.id,
              "--version",
              caseEnv.ownershipContact.version,
              "--json",
            ],
            authenticatedEnv,
            null,
          ).report,
          expectedEnvironment,
          caseEnv.ownershipContact,
          options.expectedUserId,
          contactId,
        )
      : validateSelfOwnershipContactRead(
          invoke(
            "self-ownership-contact-read",
            [
              "dataset",
              "contact",
              "list",
              "--owner",
              options.expectedUserId,
              "--state",
              "0",
              "--limit",
              "1",
              "--json",
            ],
            authenticatedEnv,
            null,
          ).report,
          options.expectedUserId,
          expectedEnvironment,
          contactId,
        );

    const selfDraftRead = invoke(
      "self-process-draft-read",
      [
        "dataset",
        "process",
        "list",
        "--owner",
        options.expectedUserId,
        "--state",
        "0",
        "--limit",
        "1",
        "--json",
      ],
      authenticatedEnv,
      null,
    );
    validateSelfDraftRead(selfDraftRead.report, options.expectedUserId, expectedEnvironment);

    const candidate = contactPayload(contactId, executionTime, ownershipContact);
    const candidatePath = path.join(options.outDir, "contact.json");
    const candidateText = `${JSON.stringify(candidate, null, 2)}\n`;
    pinPrivateFile(candidatePath, candidateText);
    chmodSync(candidatePath, 0o400);
    const candidatePayloadSha256 = sha256Json(candidate);
    const candidateContentDigest = cliContentDigest(candidate);

    const finalValidateDir = path.join(options.outDir, "offline-validate-final");
    mkdirSync(finalValidateDir, { recursive: false, mode: 0o700 });
    const finalValidationReportPath = path.join(finalValidateDir, "validation-report.json");
    const finalValidation = invoke(
      "offline-validate-final",
      [
        "dataset",
        "contact",
        "validate",
        "--input",
        candidatePath,
        "--output",
        finalValidationReportPath,
        "--json",
      ],
      offlineEnv,
      finalValidationReportPath,
    );
    validateValidationReport(
      finalValidation.report,
      finalValidation.diskReport!,
      contactId,
      candidatePayloadSha256,
      candidateContentDigest,
    );

    const prewriteGet = invoke(
      "prewrite-absent-get",
      ["dataset", "contact", "get", "--id", contactId, "--version", "00.00.001", "--json"],
      authenticatedEnv,
      null,
      { allowedExitCodes: [1] },
    );
    validatePrewriteAbsentGet(prewriteGet.report, contactId, expectedEnvironment);

    const prewriteVersions = invoke(
      "prewrite-absent-versions",
      ["dataset", "contact", "versions", "--id", contactId, "--limit", "1", "--json"],
      authenticatedEnv,
      null,
    );
    validatePrewriteAbsentVersions(prewriteVersions.report, contactId, expectedEnvironment);

    const requestId = sha256Json({
      schema: CASE_SCHEMA,
      contact_id: contactId,
      version: "00.00.001",
      project_ref: options.expectedProjectRef,
      user_id: options.expectedUserId,
      payload_sha256: candidatePayloadSha256,
    });
    const createRequest = {
      id: contactId,
      version: "00.00.001",
      content: candidate,
      requestId,
      expectedActor: options.expectedUserId,
      expectedEnvironment,
    };
    const createRequestPath = path.join(options.outDir, "contact-create-request.json");
    const createRequestText = `${JSON.stringify(createRequest, null, 2)}\n`;
    pinPrivateFile(createRequestPath, createRequestText);
    chmodSync(createRequestPath, 0o400);

    const dryRun = invoke(
      "prewrite-create-dry-run",
      ["dataset", "contact", "create", "--input", "-", "--dry-run", "--json"],
      authenticatedEnv,
      null,
      { stdinText: createRequestText },
    );
    validateDryRun(
      dryRun.report,
      contactId,
      options.expectedUserId,
      expectedEnvironment,
      requestId,
      candidateContentDigest,
    );

    const secondReceipt = readAuthReceipt("identity-before-write");
    if (Date.parse(secondReceipt.captured_at_utc) < Date.parse(firstReceipt.captured_at_utc)) {
      return fail("Write receipt predates the read receipt.", "CASE_RECEIPT_ORDER_INVALID");
    }
    const secondReceiptPath = path.join(options.outDir, "identity-receipt-before-write.json");
    pinPrivateJson(secondReceiptPath, secondReceipt);
    chmodSync(secondReceiptPath, 0o400);

    assertPinnedEvidenceImmutable();
    const commit = invoke(
      "commit-contact-draft",
      ["dataset", "contact", "create", "--input", "-", "--json"],
      authenticatedEnv,
      null,
      { markMutationDispatch: true, stdinText: createRequestText },
    );
    validateCommit(
      commit.report,
      contactId,
      options.expectedUserId,
      expectedEnvironment,
      requestId,
      candidateContentDigest,
    );

    const postwriteDir = path.join(options.outDir, "postwrite-verify");
    mkdirSync(postwriteDir, { recursive: false, mode: 0o700 });
    const postwriteReadbackPath = path.join(postwriteDir, "contact-readback.json");
    const postwrite = invoke(
      "postwrite-verify",
      [
        "dataset",
        "contact",
        "get",
        "--id",
        contactId,
        "--version",
        "00.00.001",
        "--output",
        postwriteReadbackPath,
        "--json",
      ],
      authenticatedEnv,
      postwriteReadbackPath,
    );
    validatePostwriteVerify(
      postwrite.report,
      postwrite.diskReport!,
      postwrite.diskFact!,
      postwriteReadbackPath,
      expectedEnvironment,
      contactId,
      options.expectedUserId,
      candidatePayloadSha256,
    );
    const postwriteVersions = invoke(
      "postwrite-versions",
      ["dataset", "contact", "versions", "--id", contactId, "--limit", "2", "--json"],
      authenticatedEnv,
      null,
    );
    validatePostwriteUniqueVersion(
      postwriteVersions.report,
      contactId,
      options.expectedUserId,
      expectedEnvironment,
    );
    assertPinnedEvidenceImmutable();

    cleanup();
    if (runtimeCleanupErrorCode) {
      return fail("The private runtime snapshot could not be cleaned up.", runtimeCleanupErrorCode);
    }
    const redactedPaths = redactSecretsInTree(options.outDir, secrets);
    if (redactedPaths.length > 0) {
      secretMaterialDetected = true;
      return fail(
        "Secret material was detected in persisted production case artifacts.",
        "CASE_SECRET_MATERIAL_DETECTED",
      );
    }
    hardenTree(options.outDir);
    assertPinnedEvidenceImmutable();
    const pinnedFact = (filePath: string) =>
      fileFactFromBytes(filePath, options.outDir, pinnedEvidence.get(filePath)!);
    const candidateFact = pinnedFact(candidatePath);
    const firstReceiptFact = pinnedFact(firstReceiptPath);
    const secondReceiptFact = pinnedFact(secondReceiptPath);
    const scope: ManifestScope = {
      schema: CASE_SCHEMA,
      status: "passed",
      executed_at_utc: now().toISOString(),
      project_ref: options.expectedProjectRef,
      user_id: options.expectedUserId,
      contact_id: contactId,
      contact_version: "00.00.001",
      contact_artifact: { ...candidateFact, payload_sha256: candidatePayloadSha256 },
      cli: {
        package_name: runtime.cliPackageName,
        package_version: runtime.cliPackageVersion,
        entrypoint_sha256: runtime.cliEntrypointSha256,
        runtime_sha256: runtime.cliRuntimeSha256,
        pnpm_installation_sha256: runtime.pnpmInstallationSha256,
      },
      foundry: {
        runner_sha256: runtime.runnerSha256,
        source_sha256: runtime.foundrySourceSha256 ?? null,
        pnpm_lock_sha256: runtime.pnpmLockSha256,
      },
      receipts: [
        {
          role: "before_reads",
          file: firstReceiptFact.path,
          file_sha256: firstReceiptFact.sha256,
          receipt_scope_sha256: firstReceipt.receipt_scope_sha256,
          captured_at_utc: firstReceipt.captured_at_utc,
        },
        {
          role: "before_write",
          file: secondReceiptFact.path,
          file_sha256: secondReceiptFact.sha256,
          receipt_scope_sha256: secondReceipt.receipt_scope_sha256,
          captured_at_utc: secondReceipt.captured_at_utc,
        },
      ],
      stages,
      mutation_dispatch_count: 1,
      mutation_disposition: "retained_owner_draft",
      unique_root_readback_checks: 1,
      artifacts: artifactInventory(options.outDir),
    };
    const manifest = { ...scope, manifest_scope_sha256: sha256Json(scope) };
    writePrivateJson(path.join(options.outDir, "case-manifest.json"), manifest, 0o400);
    if (process.platform !== "win32") {
      for (const immutable of [
        candidatePath,
        createRequestPath,
        firstReceiptPath,
        secondReceiptPath,
      ]) {
        chmodSync(immutable, 0o400);
      }
    }
    return manifest;
  } catch (error) {
    cleanup();
    let redactionErrorCode: string | null = null;
    try {
      redactSecretsInTree(options.outDir, secrets);
    } catch {
      redactionErrorCode = "CASE_SECRET_REDACTION_FAILED";
    }
    const diagnosticCode =
      error instanceof ProductionContactDraftCaseError ? error.code : "CASE_UNEXPECTED_FAILURE";
    const childDiagnosticCode =
      error instanceof ProductionContactDraftCaseError ? error.childDiagnosticCode : null;
    const postDispatch = mutationDispatchCount > 0;
    const code = postDispatch ? "CASE_MUTATION_OUTCOME_AMBIGUOUS" : diagnosticCode;
    try {
      writeFailure(options.outDir, {
        stage,
        code,
        diagnosticCode: postDispatch ? diagnosticCode : null,
        childDiagnosticCode,
        mutationDispatchCount,
        contactId,
        runtimeCleanupErrorCode,
        redactionErrorCode,
        secretMaterialDetected,
      });
    } catch {
      // Preserve the primary failure/ambiguity exception if failure artifact persistence fails.
    }
    try {
      hardenTree(options.outDir);
    } catch {
      // Preserve the primary failure/ambiguity exception if final tree hardening fails.
    }
    if (
      postDispatch &&
      !(
        error instanceof ProductionContactDraftCaseError &&
        error.code === "CASE_MUTATION_OUTCOME_AMBIGUOUS" &&
        error.exitCode === 70
      )
    ) {
      throw new ProductionContactDraftCaseError(
        `Production case failed after mutation dispatch at ${stage} (${diagnosticCode}).`,
        "CASE_MUTATION_OUTCOME_AMBIGUOUS",
        70,
      );
    }
    throw error;
  } finally {
    cleanup();
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${renderProductionContactDraftHelp()}\n`);
    return 0;
  }
  try {
    const options = parseProductionContactDraftCaseArgs(argv);
    const manifest = await runProductionContactDraftCase(options);
    process.stdout.write(
      `${JSON.stringify({ status: manifest.status, out_dir: options.outDir, contact_id: manifest.contact_id, manifest_scope_sha256: manifest.manifest_scope_sha256 })}\n`,
    );
    return 0;
  } catch (error) {
    const code =
      error instanceof ProductionContactDraftCaseError ? error.code : "CASE_UNEXPECTED_FAILURE";
    const exitCode = error instanceof ProductionContactDraftCaseError ? error.exitCode : 1;
    process.stderr.write(`${JSON.stringify({ error: { code } })}\n`);
    return exitCode;
  }
}

export const __testInternals = {
  contactPayload,
  prepareRuntimeSnapshot,
  signalExitCode,
};

if (isDirectEntryModule(import.meta.url, process.argv[1])) process.exitCode = await main();
