import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { inside } from "./foundry-runtime-cache.ts";
import { runFoundryTypedDatasetQa } from "./foundry-typed-flow-qa.ts";
import {
  buildEdgeSupportPlan,
  isFoundryEdgeDraftType,
  type EdgeDraftType,
} from "./foundry-edge-support-plan.ts";
import { planFoundryEdgeSupportStage } from "./foundry-edge-support-planning.ts";
import { buildFoundryCurationQueue } from "./foundry-curation-queue.ts";
import {
  bindWorkflowChildExecution,
  workflowChildFailure,
} from "./foundry-workflow-child-failure.ts";
import { parseScalar } from "./foundry-args.ts";
import {
  createFoundryRuntimeUtils,
  resolveTiangongLcaCliRuntimeCommand,
} from "./foundry-runtime-utils.ts";
import { createTidasRowUtils } from "./tidas-row-utils.ts";
import { bundleRowTypes } from "./bundle-row-types.ts";
import { createDecisionTaskUtils } from "./decision-task-utils.ts";
import { createFullContextProofUtils } from "./full-context-proof.ts";
import { createTraceCoverageUtils } from "./trace-coverage.ts";
import { createCanonicalSupportRewriteUtils } from "./canonical-support-rewrites.ts";
import { createSourceSemanticUtils } from "./source-semantics.ts";
import { createBundleSampleUtils } from "./bundle-sample-utils.ts";
import { createIdentityReferenceRewriteUtils } from "./identity-reference-rewrite-utils.ts";
import { createPostAuthoringFinalizeUtils } from "./post-authoring-finalize-utils.ts";
import { createFoundryIdentityOwners } from "./foundry-identity-owners.ts";
import { createCliWrapperCommands } from "./finalize-owners/cli-wrappers.ts";
import { createCommitHandoffCommands } from "./finalize-owners/commit-handoff.ts";
import { createPostAuthoringFinalizeCommands } from "./finalize-owners/post-authoring.ts";
import { createPostWriteCloseoutCommands } from "./finalize-owners/post-write-closeout.ts";
import { listImportProfiles, profileFor } from "./import-curation/profiles.ts";
import { foundryTraceSummary } from "./import-curation/trace-summary.ts";
import { runDatasetCurationCleanup } from "./import-curation/curation-cleanup.ts";
import { runDatasetCurationGate } from "./import-curation/curation-gate.ts";
import { runDatasetMutationManifest } from "./import-curation/mutation-manifest.ts";
import { normalizeUtcDateTimeString } from "./import-curation/internal/prewrite-cleanup.ts";
import { runTidasRowsValidation } from "./tidas-adapter.ts";
import {
  datasetIdentity,
  unwrapDatasetPayload,
} from "./import-curation/internal/dataset-payload.ts";
import { workflowObject } from "./foundry-workflow-state.ts";
import { assertWorkflowReportArtifact, runWorkflowLocalCliResult } from "./foundry-workflow-io.ts";
import { createFoundryIsolatedChildEnvironment } from "./foundry-runtime-environment.ts";
import {
  FoundryContextError,
  captureFoundryInput,
  readFoundryInput,
  resolveFoundryOutput,
  writeFoundryArtifact,
  type FoundryRuntimeContext,
} from "./foundry-runtime-context.ts";
import {
  assertQualifiedFoundryRuntime,
  type QualifiedFoundryRuntime,
} from "./foundry-runtime-qualification.ts";
import { isTypedV4CliRuntime } from "./cli-compatibility-capabilities.ts";

interface FoundryFinalizeOwners {
  finalize: ReturnType<typeof createPostAuthoringFinalizeCommands>;
  handoff: ReturnType<typeof createCommitHandoffCommands>;
  preflight: ReturnType<typeof createFoundryIdentityOwners>["preflight"];
  closeout: ReturnType<typeof createPostWriteCloseoutCommands>;
  invoke<T>(action: () => T): T;
}

/** Reuse finalization owners with fixed installed CLI and explicitly selected execution environments. */
export function createFoundryFinalizeOwners(
  context: FoundryRuntimeContext,
  qualified: QualifiedFoundryRuntime,
  temporary: string,
  execution: {
    environment: NodeJS.ProcessEnv;
    tidasExecutable: string;
    receiptFile?: string;
    datasetType?: string;
    outputRoot?: string;
  },
): FoundryFinalizeOwners {
  assertQualifiedFoundryRuntime(context, qualified);
  const runtime = createFoundryRuntimeUtils({ parseScalar, repoRoot: context.assetRoot });
  const rows = createTidasRowUtils({ ...runtime, bundleRowTypes });
  const localEnvironment = createFoundryIsolatedChildEnvironment({ tempRoot: temporary });
  const readStageRows = (file: string) => {
    const selected = runtime.resolveRepoPath(file)!;
    if (
      execution.outputRoot &&
      inside(execution.outputRoot, selected) &&
      path.resolve(selected) !== path.resolve(execution.outputRoot)
    )
      return fs.readFileSync(assertWorkflowReportArtifact(context, selected, execution.outputRoot));
    return readFoundryInput(context, selected);
  };

  const cli = resolveTiangongLcaCliRuntimeCommand({});
  const base = {
    ...runtime,
    ...rows,
    repoRoot: context.assetRoot,
    datasetIdentity: (row: unknown, type: string) => datasetIdentity(row, 0, type),
    flowTypeOfDataSet: (row: unknown) => rows.flowTypeOfDataSet(unwrapDatasetPayload(row, "flow")),
    flowClassificationSchemaType: (row: unknown) =>
      rows.flowClassificationSchemaType(unwrapDatasetPayload(row, "flow")),
    bundleClassificationPath: (row: unknown, type: string) =>
      rows.bundleClassificationPath(unwrapDatasetPayload(row, type), type),
    resolveTiangongLcaCliCommand: () => cli,
    resolveTiangongLcaCliBin: () => cli.display,
    resolveTiangongLcaCliCommandPrefix: () => [cli.command, ...cli.args],
  };
  const decisions = createDecisionTaskUtils(base);
  const proofs = createFullContextProofUtils({ ...base, ...decisions, listImportProfiles });
  const trace = createTraceCoverageUtils({ ...base, foundryTraceSummary });
  const canonical = createCanonicalSupportRewriteUtils(base);
  const source = createSourceSemanticUtils(base);
  const bundle = createBundleSampleUtils({ ...base, ...source, normalizeUtcDateTimeString });
  const identity = createFoundryIdentityOwners(context, qualified, "flow", {
    environment: execution.environment,
    cwd: temporary,
  }).preflight;
  const identityCommands = {
    ...identity,
    runDatasetIdentityPreflightRun: (
      options: Parameters<typeof identity.runDatasetIdentityPreflightRun>[0],
    ) =>
      identity.runDatasetIdentityPreflightRun({
        ...options,
        type: execution.datasetType ?? options.type,
        ...(execution.receiptFile ? { authReceipt: execution.receiptFile } : {}),
        expectedProjectRef: context.accountIntent?.projectRef,
        expectedUserId: context.accountIntent?.userId,
      }),
  };
  const references = createIdentityReferenceRewriteUtils({
    ...base,
    ...canonical,
    foundryTraceNamespace: "https://tiangong-lca.dev/foundry/import-curation/1",
    identityPreflightCommands: identityCommands,
  });
  const cliWrappers = createCliWrapperCommands({
    ...base,
    executionEnvironment: localEnvironment,
    executionCwd: temporary,
  });
  const finalizeUtils = createPostAuthoringFinalizeUtils({
    ...base,
    ...references,
    cliWrapperCommands: isTypedV4CliRuntime(qualified.cli.expectation.package_version)
      ? {
          ...cliWrappers,
          runDatasetCurationQueueBuild: (options: Record<string, unknown>) => {
            const file = (value: unknown) => resolveFoundryOutput(context, String(value));
            const processes = file(options.processes);
            return buildFoundryCurationQueue({
              processes,
              flows: options.flows ? runtime.resolveRepoPath(options.flows) : null,
              support: runtime
                .normalizedList(options.support)
                .map((name) => runtime.resolveRepoPath(name)!),
              external: runtime
                .normalizedList(options.externalFlowRef)
                .map((name) => runtime.resolveRepoPath(name)!),
              outDir: file(options.outDir),
              readInput: readStageRows,
            });
          },
        }
      : cliWrappers,
    identityPreflightCommands: identityCommands,
    executionEnvironment: execution.environment,
    readRowsFile: (file: string | null | undefined) =>
      runtime.readRowsFile(file).map((row) => workflowObject(unwrapDatasetPayload(row, ""))),
  });
  const handoff = createCommitHandoffCommands({
    ...base,
    ...proofs,
    ...trace,
    profileFor,
    executionEnvironment: execution.environment,
    allowExternalCommandSubstitution:
      isTypedV4CliRuntime(qualified.cli.expectation.package_version) &&
      isFoundryEdgeDraftType(execution.datasetType),
  });
  const closeout = createPostWriteCloseoutCommands({
    ...base,
    ...proofs,
    ...trace,
    executionEnvironment: execution.environment,
    writeCloseoutImportLedger: undefined,
    readRowsFile: (file: string | null | undefined) =>
      runtime.readRowsFile(file).map((row) => workflowObject(unwrapDatasetPayload(row, ""))),
  });
  const readOnlyReports = new WeakMap<
    object,
    { outputDirectory: string; failure: (rejection: unknown) => Error }
  >();
  const runTiangongJsonStage = (stage: string, argv: string[]) => {
    assertQualifiedFoundryRuntime(context, qualified);
    const name = argv.slice(0, 2).join(" ");
    const dryRun =
      [
        "flow publish-version",
        "process save-draft",
        "lifecyclemodel save-draft",
        "dataset save-draft",
      ].includes(name) && argv.includes("--dry-run");
    const remoteRead = name === "dataset verify-remote";
    if (argv.some((arg) => /^--(?:commit|execute)(?:=|$)/u.test(arg)))
      throw new FoundryContextError(
        "finalize_write_forbidden",
        "Finalization cannot dispatch a remote mutation.",
      );
    const supportType = execution.datasetType;
    if (
      isTypedV4CliRuntime(qualified.cli.expectation.package_version) &&
      isFoundryEdgeDraftType(supportType) &&
      (dryRun || remoteRead)
    ) {
      return planFoundryEdgeSupportStage(
        context,
        qualified,
        execution.environment,
        supportType,
        stage,
        argv,
        remoteRead,
        execution.receiptFile,
      );
    }
    const qaType = argv[0] === "qa" ? argv[1] : null;
    if (
      isTypedV4CliRuntime(qualified.cli.expectation.package_version) &&
      (qaType === "flow" || qaType === "process" || qaType === "lifecyclemodel")
    ) {
      const rowsFile = argv[argv.indexOf("--rows-file") + 1];
      const directory = argv[argv.indexOf("--out-dir") + 1];
      const result = runFoundryTypedDatasetQa(
        context,
        qualified,
        temporary,
        (file, value) => writeFoundryArtifact(context, file, JSON.stringify(value, null, 2) + "\n"),
        qaType,
        rowsFile,
        directory,
        {
          readRowsFile: (file) => readStageRows(file).toString("utf8"),
          referenceFiles: argv.flatMap((value, index) =>
            value === "--reference-rows-file" ? [argv[index + 1]] : [],
          ),
        },
      );
      return {
        stage,
        exit_code: result.exit || (qaType !== "process" && result.report.findings.length) ? 2 : 0,
        report: result.report,
        ...(qaType === "process"
          ? { cli_validation: { report: result.validationReportFile, exit: result.exit } }
          : {}),
        status: result.report.status,
        command: cli.command,
        args: [...cli.args, "dataset", qaType === "lifecyclemodel" ? "model" : qaType, "validate"],
        stderr: "",
      };
    }
    if (!dryRun && !remoteRead) {
      const result = runWorkflowLocalCliResult(context, qualified, temporary, argv);
      return result.validate(() => {
        const ownerStage = {
          stage,
          exit_code: result.exit,
          report: result.report,
          status: String(result.report.status),
          command: cli.command,
          args: [...cli.args, ...argv],
          stderr: "",
        };
        const reportFile = runtime.reportFileFromCliStage(ownerStage, ["files.report"], null);
        if (!reportFile)
          throw new FoundryContextError(
            "workflow_report_invalid",
            "The local finalization owner returned no existing report artifact.",
          );
        result.verifyReportFile(reportFile);
        return ownerStage;
      });
    }
    if (!context.accountIntent)
      throw new FoundryContextError(
        "needs_auth",
        "Remote finalization checks require explicit task account intent.",
      );
    const childExecution = bindWorkflowChildExecution(
      context,
      qualified,
      cli.bin_path,
      argv,
      temporary,
      cli.command,
    );
    const result = spawnSync(cli.command, [...cli.args, ...argv], {
      cwd: temporary,
      env: execution.environment,
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const kind = result.error
      ? "spawn_error"
      : result.signal
        ? "signal"
        : ![0, 1, 2].includes(result.status ?? -1)
          ? "exit_code"
          : !result.stdout.trim()
            ? "empty_stdout"
            : null;
    if (kind) throw workflowChildFailure(childExecution, result, kind);
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      throw workflowChildFailure(childExecution, result, "malformed_json");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw workflowChildFailure(childExecution, result, "invalid_report");
    const report = workflowObject(parsed);
    // Domain blocked/readback findings remain with the existing read-only owner contract.
    if ("error" in report || typeof report.status !== "string" || !report.status.trim())
      throw workflowChildFailure(
        childExecution,
        result,
        "stage_rejected",
        new FoundryContextError(
          "finalize_cli_failed",
          "The qualified read-only owner returned an error or no stage status.",
        ),
      );
    const ownerStage = {
      stage,
      exit_code: result.status ?? 1,
      report,
      status: report.status,
      command: cli.command,
      args: [...cli.args, ...argv],
      stderr: result.stderr,
    };
    readOnlyReports.set(ownerStage, {
      outputDirectory: argv[argv.indexOf("--out-dir") + 1],
      failure: (rejection) =>
        workflowChildFailure(childExecution, result, "stage_rejected", rejection),
    });
    return ownerStage;
  };
  const finalize = createPostAuthoringFinalizeCommands({
    ...base,
    ...canonical,
    ...source,
    ...bundle,
    ...references,
    ...proofs,
    ...finalizeUtils,
    ...handoff,
    profileFor,
    executionEnvironment: execution.environment,
    readReferenceBytes: (file: string) => readFoundryInput(context, file),
    runDatasetCurationCleanup,
    runDatasetMutationManifest: (input: Parameters<typeof runDatasetMutationManifest>[0]) => {
      const typedV4 = isTypedV4CliRuntime(qualified.cli.expectation.package_version);
      const isEdge = typedV4 && isFoundryEdgeDraftType(execution.datasetType);
      const edgeType = isEdge ? (execution.datasetType as EdgeDraftType) : null;
      return runDatasetMutationManifest({
        ...input,
        trustedContext: {
          ...(input?.trustedContext ?? {}),
          evidenceContract: isEdge ? "edge_support" : typedV4 ? "typed_v4" : "legacy",
          executionEnvironment: execution.environment,
          verifiedProjectRef: context.accountIntent?.projectRef ?? null,
          verifiedUserId: context.accountIntent?.userId ?? null,
          datasetType: execution.datasetType ?? null,
          ...(edgeType && context.accountIntent
            ? {
                validateEdgeSupportPrecommit: ({ rowsFile, rows, report, reportPath }) => {
                  buildEdgeSupportPlan(
                    edgeType,
                    captureFoundryInput(rowsFile),
                    {
                      project_ref: context.accountIntent!.projectRef,
                      user_id: context.accountIntent!.userId,
                    },
                    [...rows],
                    { fact: captureFoundryInput(reportPath), report },
                  );
                },
              }
            : {}),
        },
      });
    },
    runDatasetCurationGate: (request: Parameters<typeof runDatasetCurationGate>[0]) =>
      runDatasetCurationGate({
        ...request,
        requireIdentityPreflight: true,
      }),
    runTidasRowsValidation: (options: Record<string, unknown>) =>
      runTidasRowsValidation({
        repoRoot: context.assetRoot,
        options: { ...options, tidasBin: execution.tidasExecutable },
        environment: localEnvironment,
      }),
    runTiangongJsonStage,
    reportFileFromCliStage(
      stage: Parameters<typeof runtime.reportFileFromCliStage>[0],
      selectors: string[],
      fallbackPath: unknown,
    ) {
      const proof = readOnlyReports.get(stage);
      if (!proof) return runtime.reportFileFromCliStage(stage, selectors, fallbackPath);
      try {
        // Preserve the owner selectors and fallback rules. Some read-only commands return
        // a summary rather than the same full report, so do not invent stdout/file equality.
        const file = runtime.reportFileFromCliStage(stage, selectors, fallbackPath);
        if (!file)
          throw new FoundryContextError(
            "finalize_report_invalid",
            "The read-only owner returned no existing selected or fallback report artifact.",
          );
        return assertWorkflowReportArtifact(context, file, proof.outputDirectory);
      } catch (error) {
        throw proof.failure(error);
      }
    },
    writeFinalizeImportLedger: undefined,
  });
  return {
    finalize,
    handoff,
    closeout,
    preflight: identityCommands,
    invoke<T>(action: () => T): T {
      const previous = process.exitCode;
      try {
        return action();
      } finally {
        process.exitCode = previous;
      }
    },
  };
}
