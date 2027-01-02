import { proveFoundryRepairRemoteIntegrity } from "./foundry-repair-reference-binding.ts";
import fs from "node:fs";
import { assertFoundryRepairExecution } from "./foundry-repair-execution.ts";
import { withFoundryTaskMetadata } from "./foundry-task-store.ts";
import { validateNativeDraftCloseout } from "./finalize-owners/native-draft-closeout.ts";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { parseFoundryCommandSpec, commandSpecOptionValue } from "./cli-support/command-spec.ts";
import { createFoundryCommandSpec } from "./foundry-command-spec.ts";
import { inside } from "./foundry-runtime-cache.ts";
import {
  FoundryContextError,
  resolveFoundryOutput,
  readFoundryInput,
  captureFoundryInput,
  type FoundryRuntimeContext,
} from "./foundry-runtime-context.ts";
import {
  assertQualifiedFoundryRuntime,
  type QualifiedFoundryRuntime,
} from "./foundry-runtime-qualification.ts";
import {
  verifyFoundryRuntimeIdentity,
  type FoundryAuthentication,
} from "./foundry-runtime-identity.ts";
import { createFoundryAuthenticationEnvironment } from "./foundry-authentication-environment.ts";
import { resolveInstalledTiangongLcaCliPackage } from "./foundry-runtime-utils.ts";
import { createFoundryFinalizeOwners } from "./foundry-finalize-owners.ts";
import { canonicalPayloadSha256 } from "./post-write-root-proof.ts";
import { normalizeAllowedTraceHashDifference } from "./remote-verification-accepted-diff.ts";
import {
  datasetIdentity,
  unwrapDatasetPayload,
} from "./import-curation/internal/dataset-payload.ts";
import {
  buildReferenceClosureBlockers,
  referenceKey,
} from "./import-curation/internal/workflow-reference-closure.ts";
import { readRows, repoRelativePath } from "./import-curation/internal/runtime-io.ts";
import { bundleRowTypes, type BundleRowType } from "./bundle-row-types.ts";
import { workflowObject } from "./foundry-workflow-state.ts";
import type { OwnerExecutionRequest } from "./foundry-owner-execution-store.ts";
import { acceptFoundryOwnerTraceDifference } from "./foundry-owner-trace-acceptance.ts";
import { verifySelectedEdgeDraftPlan } from "./foundry-edge-draft-admission.ts";
import { isEdgeSupportPlan } from "./foundry-edge-support-plan.ts";
import { createFoundryEdgeActor } from "./foundry-edge-session.ts";
import { verifyFoundryEdgeSupport } from "./foundry-edge-support.ts";
import { verifyScientificRepairAfterReadback } from "./foundry-workflow-repair.ts";

export async function readbackFoundryOwner(
  context: FoundryRuntimeContext,
  qualified: QualifiedFoundryRuntime,
  request: OwnerExecutionRequest,
  authentication: FoundryAuthentication = { mode: "oauth" },
  commitReport?: string,
) {
  assertQualifiedFoundryRuntime(context, qualified);
  const repair = await withFoundryTaskMetadata(context, (_, entries) =>
    assertFoundryRepairExecution(context, entries, request),
  );
  const identity = verifyFoundryRuntimeIdentity(context, authentication, process.env, qualified);
  if (
    identity.receipt.project.project_ref !== request.policy.project_ref ||
    identity.receipt.identity.user_id !== request.policy.user_id
  )
    throw new FoundryContextError(
      "execution_account_mismatch",
      "Readback account differs from the recorded owner intent.",
    );
  if (isEdgeSupportPlan(request.content.commit)) {
    const plan = request.content.commit;
    verifySelectedEdgeDraftPlan(
      context,
      plan,
      captureFoundryInput(request.content.input.path),
      request.policy,
    );
    const actor = await createFoundryEdgeActor(context, qualified, authentication);
    const verification = await verifyFoundryEdgeSupport(actor, plan, "after");
    const output = resolveFoundryOutput(context, `outputs/owner-readback/${randomUUID()}`);
    fs.mkdirSync(output, { recursive: true, mode: 0o700 });
    let scientificReadback: Record<string, unknown> | null = null;
    const scientificBlockers: Record<string, unknown>[] = [];
    if (repair && !verification.blockers.length) {
      try {
        scientificReadback = await verifyScientificRepairAfterReadback(
          context,
          qualified,
          authentication,
          path.join(output, "scientific-census"),
        );
      } catch (error) {
        if (!(error instanceof FoundryContextError)) throw error;
        scientificBlockers.push({
          code: error.code,
          message: error.message,
          mutation_attempt_consumed: true,
          recovery: "readback_only",
        });
      }
    }
    const report = path.join(output, "edge-verification.json");
    const checks = path.join(output, "edge-checks.json");
    fs.writeFileSync(report, JSON.stringify(verification.responses, null, 2) + "\n", {
      mode: 0o600,
    });
    fs.writeFileSync(checks, JSON.stringify(verification.blockers, null, 2) + "\n", {
      mode: 0o600,
    });
    readFoundryInput(context, request.content.input.path);
    const proof = {
      schema: "tiangong-foundry.owner-readback.v1",
      status: verification.blockers.length || scientificBlockers.length ? "unresolved" : "verified",
      request_scope: request.scope_id,
      input: request.content.input,
      edge_plan_sha256: plan.sha256,
      ...(plan.reference_intent && plan.reference_evidence
        ? { reference_evidence: [plan.reference_evidence, ...plan.reference_intent] }
        : {}),
      ...(repair && plan.update
        ? {
            repair_preparation: captureFoundryInput(repair.preparation.file),
            publication_ready: false,
          }
        : {}),
      report: captureFoundryInput(report),
      checks: captureFoundryInput(checks),
      blockers: [...verification.blockers, ...scientificBlockers],
      ...(scientificReadback ? { scientific_readback: scientificReadback } : {}),
    };
    fs.writeFileSync(
      path.join(output, "owner-readback.json"),
      JSON.stringify(proof, null, 2) + "\n",
      { mode: 0o600 },
    );
    return { output, proof };
  }
  const source = parseFoundryCommandSpec(request.content.verify),
    cli = resolveInstalledTiangongLcaCliPackage();
  if (
    source.executable !== process.execPath ||
    source.argv[0] !== cli.binPath ||
    source.argv[1] !== "dataset" ||
    source.argv[2] !== "verify-remote" ||
    !source.argv.includes("--compare-root-payload") ||
    source.argv.includes("--commit") ||
    commandSpecOptionValue(source, "--input") !== request.content.input.path ||
    commandSpecOptionValue(source, "--target-user-id") !== request.policy.user_id ||
    commandSpecOptionValue(source, "--state-code") !== "0"
  )
    throw new FoundryContextError(
      "execution_readback_invalid",
      "Readback must use the recorded exact owner rows, account and state.",
    );
  readFoundryInput(context, request.content.input.path);
  const output = resolveFoundryOutput(context, `outputs/owner-readback/${randomUUID()}`);
  fs.mkdirSync(output, { recursive: true, mode: 0o700 });
  const argv = [...source.argv],
    outIndex = argv.indexOf("--out-dir");
  if (outIndex < 0 || argv.lastIndexOf("--out-dir") !== outIndex)
    throw new FoundryContextError(
      "execution_readback_invalid",
      "Readback output must be explicit.",
    );
  argv[outIndex + 1] = output;
  const spec = createFoundryCommandSpec({
    executable: source.executable,
    argv,
    binding: { artifacts: [...source.binding.artifacts] },
  });
  const environment = createFoundryAuthenticationEnvironment(
    authentication,
    context.accountIntent?.sessionReference,
    process.env,
  );
  environment.FOUNDRY_ACCOUNT_MODE = request.policy.account_mode;
  try {
    const result = spawnSync(spec.executable, [...spec.argv], {
      cwd: output,
      env: environment,
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    fs.writeFileSync(path.join(output, "stdout.json"), result.stdout ?? "");
    fs.writeFileSync(path.join(output, "stderr.log"), result.stderr ?? "");
    const blockers: Record<string, unknown>[] = [];
    const native = commandSpecOptionValue(request.content.commit, "--execution-contract") !== null;
    let commitFact: ReturnType<typeof captureFoundryInput> | null = null;
    if (native) {
      try {
        const commitOutput = commandSpecOptionValue(request.content.commit, "--out-dir");
        if (!commitOutput) throw new Error("Native output is missing.");
        const candidate = resolveFoundryOutput(
          context,
          commitReport ?? path.join(commitOutput, "outputs", "dataset-save-draft", "summary.json"),
        );
        if (
          !inside(commitOutput, candidate) ||
          !fs.lstatSync(candidate).isFile() ||
          fs.lstatSync(candidate).isSymbolicLink()
        )
          throw new Error("Native receipt must be contained and regular.");
        commitFact = captureFoundryInput(candidate);
        commitReport = candidate;
      } catch {
        blockers.push({
          code: "native_execution_report_required",
          message:
            "Native insert recovery requires the original matching CLI execution report; root readback alone cannot prove contract consumption.",
        });
      }
    }
    let report: Record<string, unknown> = {},
      reportFile: string | null = null,
      checksFile: string | null = null;
    try {
      report = workflowObject(JSON.parse(result.stdout));
      if (
        repair &&
        (typeof report.input_path !== "string" ||
          path.resolve(report.input_path) !== path.resolve(request.content.input.path))
      )
        throw new Error("Repair readback report must name the exact selected candidate input.");
      const files = workflowObject(report.files);
      for (const name of ["report", "checks"]) {
        const file =
          typeof files[name] === "string" ? resolveFoundryOutput(context, files[name]) : null;
        if (
          !file ||
          !inside(output, file) ||
          !fs.lstatSync(file).isFile() ||
          fs.lstatSync(file).isSymbolicLink()
        )
          throw new Error("Readback files must be fresh and contained.");
        if (name === "report") reportFile = file;
        else checksFile = file;
      }
      if (
        canonicalPayloadSha256(JSON.parse(fs.readFileSync(reportFile!, "utf8"))) !==
        canonicalPayloadSha256(report)
      )
        throw new Error("Readback stdout and report differ.");
    } catch {
      blockers.push({
        code: "readback_report_invalid",
        message: "Readback needs matching fresh stdout, report and check artifacts.",
      });
    }
    const original = {
      report: reportFile ? captureFoundryInput(reportFile) : null,
      checks: checksFile ? captureFoundryInput(checksFile) : null,
    };
    let acceptance: ReturnType<typeof captureFoundryInput> | null = null;
    let referenceFacts: ReturnType<typeof captureFoundryInput>[] = [];
    if (
      !blockers.length &&
      reportFile &&
      !result.error &&
      !result.signal &&
      // The published CLI uses exit 1 for a completed, blocked remote report.
      result.status === 1 &&
      request.policy.account_mode === "ordinary" &&
      !repair
    ) {
      const accepted = acceptFoundryOwnerTraceDifference(
        context,
        qualified,
        request,
        reportFile,
        output,
        environment,
      );
      if (accepted.accepted) {
        reportFile = resolveFoundryOutput(context, accepted.verifyReportPath);
        report = workflowObject(JSON.parse(fs.readFileSync(reportFile, "utf8")));
        checksFile = resolveFoundryOutput(context, String(workflowObject(report.files).checks));
        acceptance = captureFoundryInput(
          resolveFoundryOutput(context, accepted.acceptanceReportPath),
        );
      }
    }
    let repairIntegrity: ReturnType<typeof proveFoundryRepairRemoteIntegrity> | null = null;
    if (
      repair &&
      !blockers.length &&
      reportFile &&
      checksFile &&
      !result.error &&
      !result.signal &&
      (result.status === 0 || result.status === 1)
    ) {
      try {
        repairIntegrity = proveFoundryRepairRemoteIntegrity({
          report,
          checks: fs
            .readFileSync(checksFile, "utf8")
            .split(/\r?\n/u)
            .filter((line) => line.trim())
            .map((line) => JSON.parse(line) as unknown),
          expectation: repair.expectation,
          beforeRows: readRows(repair.beforeFile, (file) =>
            readFoundryInput(context, file).toString("utf8"),
          ),
          candidateRows: readRows(request.content.input.path, (file) =>
            readFoundryInput(context, file).toString("utf8"),
          ),
          content: "candidate",
        });
        if (result.status !== (repairIntegrity.retained_references ? 1 : 0))
          throw new Error("Repair owner status and exit disagree.");
      } catch (error) {
        repairIntegrity = null;
        blockers.push({
          code: "repair_reference_integrity_unproven",
          message:
            error instanceof FoundryContextError
              ? error.message
              : "Repair reference evidence is invalid.",
        });
      }
    }
    if (result.error || result.signal || (result.status !== 0 && !acceptance && !repairIntegrity))
      blockers.push({ code: "readback_cli_failed", exit_code: result.status });
    if (!blockers.length && reportFile) {
      const rows = readRows(request.content.input.path).map((row) =>
        unwrapDatasetPayload(row, request.policy.dataset_type),
      );
      const type = request.policy.dataset_type as BundleRowType;
      if (!Object.hasOwn(bundleRowTypes, type))
        throw new FoundryContextError(
          "execution_readback_invalid",
          "Unsupported recorded dataset type.",
        );
      const intended = rows.map((row, rowIndex) => {
        const id = datasetIdentity(row, rowIndex, type),
          normalized = normalizeAllowedTraceHashDifference(row);
        return {
          rowIndex,
          table: bundleRowTypes[type].plural,
          id: id.id,
          version: id.version,
          payloadSha256: canonicalPayloadSha256(row),
          acceptedNormalizedPayloadSha256: normalized.removed_paths.length
            ? normalized.normalized_sha256
            : null,
          acceptedNormalizedRemovedPaths: normalized.removed_paths,
        };
      });
      const owners = createFoundryFinalizeOwners(context, qualified, output, {
        environment,
        tidasExecutable: qualified.tidas.executable_path,
      });
      const rootProof = repair
        ? { referenceArtifacts: [] }
        : owners.closeout.validatePostWriteVerifyForCloseout({
            handoffPlan: JSON.parse(
              readFoundryInput(context, request.handoff_file).toString("utf8"),
            ) as Record<string, unknown>,
            verifyReport: report,
            verifyReportPath: reportFile,
            finalRowsFile: request.content.input.path,
            expectedRows: rows.length,
            targetUserId: request.policy.user_id,
            expectedStateCode: 0,
            intendedRoots: intended,
            allowTraceHashOnlyNormalization:
              !repair && request.policy.account_mode !== "production-test",
            blockers,
          });
      referenceFacts = (rootProof.referenceArtifacts ?? []).map(({ path, sha256, bytes }) => ({
        path,
        sha256,
        bytes,
      }));
      blockers.push(
        ...buildReferenceClosureBlockers({
          repoRoot: context.assetRoot,
          rows,
          datasetType: type,
          remoteVerifyArtifact: { value: report },
          allowAccountLocalSupportAndElementary: false,
          ...(repairIntegrity?.retained_references
            ? {
                provenReferenceKeys: new Set(
                  repairIntegrity.retained_references.outdated.map(referenceKey),
                ),
              }
            : {}),
        }),
      );
      if (commitReport) {
        try {
          const closed = repair
            ? (() => {
                if (
                  !validateNativeDraftCloseout({
                    handoff: repair.handoff,
                    report: workflowObject(JSON.parse(fs.readFileSync(commitReport, "utf8"))),
                    rowsFile: request.content.input.path,
                    datasetType: request.policy.dataset_type,
                    targetUserId: request.policy.user_id,
                    stateCode: "0",
                    expectedRows: rows.length,
                    resolveFile: (value) =>
                      typeof value === "string" ? path.resolve(context.assetRoot, value) : null,
                    relativePath: (file) => repoRelativePath(context.assetRoot, file),
                  })
                )
                  throw new Error("Repair requires its consumed native contract receipt.");
                return { status: "completed" };
              })()
            : workflowObject(
                owners.closeout.runDatasetPostWriteCloseout({
                  handoffPlan: request.handoff_file,
                  commitReport,
                  postWriteVerifyReport: reportFile,
                  rowsFile: request.content.input.path,
                  finalizeReport: request.finalize_file,
                  mutationManifest: request.mutation_file,
                  outDir: path.join(output, "closeout"),
                  targetUserId: request.policy.user_id,
                  stateCode: "0",
                }),
              );
          if (closed.status !== "completed")
            blockers.push({ code: "owner_closeout_blocked", report: closed });
          if (commitFact && captureFoundryInput(commitReport).sha256 !== commitFact.sha256)
            throw new Error("Native receipt changed during verification.");
        } catch (error) {
          if (!native) throw error;
          blockers.push({
            code: "native_execution_evidence_invalid",
            message: "Native execution receipt could not be verified.",
          });
        }
      }
    }
    for (const fact of referenceFacts) {
      const current = captureFoundryInput(fact.path);
      if (current.sha256 !== fact.sha256 || current.bytes !== fact.bytes)
        blockers.push({
          code: "reference_intent_evidence_invalid",
          message: "Reference evidence changed during owner readback.",
        });
    }
    readFoundryInput(context, request.content.input.path);
    const proof = {
      schema: "tiangong-foundry.owner-readback.v1",
      status: blockers.length ? "unresolved" : "verified",
      request_scope: request.scope_id,
      input: request.content.input,
      command: spec,
      report: reportFile ? captureFoundryInput(reportFile) : null,
      checks: checksFile ? captureFoundryInput(checksFile) : null,
      ...(native ? { commit_report: commitFact } : {}),
      ...(referenceFacts.length ? { reference_evidence: referenceFacts } : {}),
      original_verification: original,
      acceptance,
      ...(repair
        ? {
            repair_preparation: captureFoundryInput(repair.preparation.file),
            publication_ready: false,
            retained_reference_integrity: repairIntegrity?.retained_references ?? null,
          }
        : {}),
      blockers,
    };
    fs.writeFileSync(
      path.join(output, "owner-readback.json"),
      JSON.stringify(proof, null, 2) + "\n",
    );
    return { output, proof };
  } finally {
    delete environment.TIANGONG_LCA_ACCESS_TOKEN;
  }
}
