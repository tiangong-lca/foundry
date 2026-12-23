import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  bafuFamilyPlanFields,
  bafuFamilySelectionRank,
  bafuFamilySignatureForScope,
  buildBafuFamilySignatureIndex,
  compactBafuFamilySignature,
  emptyBafuFamilySignatureIndex,
  summarizeBafuFamilyScopes,
  type BafuFamilySignatureIndexLike,
} from "../bafu-family-signatures.ts";
import {
  assertFoundryCommandSpecArtifactsCurrent,
  assertFoundryCommandSpecBindsArtifact,
} from "../foundry-command-spec.ts";
import {
  buildClassificationDecisionIndex,
  preflightPlanRows,
  selectScopesForRun,
  scopeKey,
} from "./scope-selection.ts";
import { loadScopeResumeProjection } from "./scope-resume-projection.ts";
import {
  assertSafeLedgerDirectory,
  createDurableAttemptLedgerAdapter,
  createSafeSiblingWriters,
} from "./attempt-ledger-io.ts";
import { createScopeAttemptLedgerService } from "./scope-attempt-ledger.ts";
import { createScopeExecutionExceptionRecorder } from "./scope-execution-exception.ts";
import { createScopeMutationRecoveryService } from "./scope-mutation-recovery.ts";
import { runFoundryScopeBatch } from "./foundry-scope-batch-runner.ts";
import { createBatchScopeExecutionService } from "./scope-execution.ts";
import { createBatchScopePreparationService } from "./scope-preparation.ts";
import { createUniverseCoverageService } from "./universe-coverage.ts";
import {
  DEFAULT_COVERAGE_COMMAND_NAME,
  resolveLibraryBatchProfileStrategy,
  type JsonRecord,
  type LibraryBatchProfileConfig,
  type LibraryBatchProfileStrategy,
} from "./library-batch-profile-strategy.ts";
import {
  buildFoundryCommand,
  createLibraryBatchRuntimeHelpers,
  createUniverseCoverageRuntimeAdapter,
  resolveLibraryBatchRuntime,
  type LibraryBatchRuntime,
} from "./library-batch-runtime-helpers.ts";
import { createLibraryBatchStageServices } from "./library-batch-stage-wiring.ts";
import {
  buildScopeResumeContracts,
  resolveBatchRunConfig,
} from "./library-batch-paths-and-resume.ts";
import {
  buildBatchHelpPayload,
  buildBatchRunManifest,
  buildUniverseCoverageHelpPayload,
  writeCommitBatchReport,
  writeFamilySignaturesReport,
  writePreflightBatchReport,
} from "./library-batch-reporting.ts";
import { resolveFoundryRuntimePaths } from "../foundry-runtime-paths.ts";

type BafuFamilySignature = ReturnType<typeof bafuFamilySignatureForScope>;

const { entryRepoRelativePath: foundryEntryPath, repoRoot: defaultRepoRoot } =
  resolveFoundryRuntimePaths(import.meta.url);

function resolveInstanceRepoRoot(deps: unknown): string {
  const candidate =
    deps && typeof deps === "object" ? (deps as { repoRoot?: unknown }).repoRoot : null;
  return typeof candidate === "string" && candidate.trim()
    ? path.resolve(candidate)
    : defaultRepoRoot;
}

// Identity preflight result cache entries consumed by carry-forward are produced by
// src/commands/identity-preflight-run.ts.
function createBatchRuntimeWiring(
  resolvedDeps: LibraryBatchRuntime,
  getStrategy: () => LibraryBatchProfileStrategy,
  instanceRepoRoot: string,
) {
  const verifiedSupportIdentities = new Set<string>();
  const helpers = createLibraryBatchRuntimeHelpers({
    getRuntime: () => resolvedDeps,
    repoRoot: instanceRepoRoot,
    foundryEntryPath,
  });
  const stageServices = createLibraryBatchStageServices({
    helpers,
    repoRoot: instanceRepoRoot,
    foundryEntryPath,
    getStrategy,
    verifiedSupportIdentities,
    assertCommandSpecBindsArtifact: assertFoundryCommandSpecBindsArtifact,
    assertCommandSpecArtifactsCurrent: (commandSpec) =>
      assertFoundryCommandSpecArtifactsCurrent(commandSpec, helpers.resolveRepoPath),
  });
  return { verifiedSupportIdentities, helpers, stageServices };
}

export function createLibraryBatchImportRunCommands(
  deps: unknown,
  config: LibraryBatchProfileConfig = {},
): {
  runDatasetBafuBatchImportRun: (options?: JsonRecord) => Promise<JsonRecord>;
  runDatasetBafuUniverseCoverageReport: (options?: JsonRecord) => JsonRecord;
} {
  const resolvedDeps = resolveLibraryBatchRuntime(deps);
  const strategy = resolveLibraryBatchProfileStrategy(config);
  const instanceRepoRoot = resolveInstanceRepoRoot(deps);
  const universeCoverage = createUniverseCoverageService(
    createUniverseCoverageRuntimeAdapter(resolvedDeps),
  );
  const { ledgerFiles, resolveLedgerSourceDirs, summarizeLedgerSources, sumLedgerSourceRows } =
    universeCoverage;

  function runDatasetBafuUniverseCoverageReport(options: JsonRecord = {}): JsonRecord {
    if (options.help) return buildUniverseCoverageHelpPayload(DEFAULT_COVERAGE_COMMAND_NAME);
    return universeCoverage.runReport(options, {
      commandName: DEFAULT_COVERAGE_COMMAND_NAME,
      defaultInputDir: "inputs/BAFU-2025 Version 2 - TIDAS 2026-03-09",
    });
  }

  async function runDatasetBafuBatchImportRun(options: JsonRecord = {}): Promise<JsonRecord> {
    if (options.help || options.h) return buildBatchHelpPayload(strategy.commandName);

    const { verifiedSupportIdentities, helpers, stageServices } = createBatchRuntimeWiring(
      resolvedDeps,
      () => strategy,
      instanceRepoRoot,
    );
    const {
      nowIso,
      resolveRepoPath,
      repoRelative,
      directoryExists,
      fileExists,
      readJson,
      readJsonLines,
      setProtectedPaths,
      writeJson,
      writeJsonLines,
      appendJsonLine,
      sha256File,
      asText,
      booleanOption,
      integerOption,
      commandString,
      findOneFile,
      requestedProcessIdValues,
      datasetIdentity,
      readRows,
      uniqueExistingPaths,
      foundryCommand,
      runArgvStage,
      defaultSchemaFiles,
    } = helpers;
    const {
      supportIdentityCache,
      classificationSchemaRepair,
      identityDecisionCarryForward,
      verifiedLedgerProjection,
      flowResumeLedger,
      verifiedFlowWrite,
      batchPostWriteHandoff,
      scopeRecoveryEvidence,
      batchFinalizeStage,
      identityPatchStage,
      batchScopeFinalizeCommit,
      scopeScratchPolicy,
    } = stageServices;
    const recordScopeExecutionException = createScopeExecutionExceptionRecorder({
      processExecPath: process.execPath,
      foundryEntryPath,
      commandName: () => strategy.commandName,
      nowIso,
      asText,
      repoRelative,
      commandString,
      familyPlanFields: (signature) =>
        bafuFamilyPlanFields(signature as BafuFamilySignature | null | undefined),
      blockRow: verifiedLedgerProjection.blockRow,
      appendJsonLine,
    });
    const scopePreparation = createBatchScopePreparationService({
      io: {
        processExecPath: process.execPath,
        foundryEntryPath,
        joinPath: (...parts) => path.join(...parts),
        repoRelative,
        resolveRepoPath,
        fileExists,
        fileBytes: (filePath) => fs.statSync(filePath).size,
        sha256File,
        readJsonLines,
      },
      operations: {
        runArgvStage,
        foundryCommand,
        activeProfile: () => strategy.profile,
        libraryContact: () => strategy.libraryContact,
        firstBlocker: scopeRecoveryEvidence.firstBlocker,
        repairClassificationDecisionCodes: classificationSchemaRepair.repair,
        defaultContext: batchScopeFinalizeCommit.defaultContext,
        reportFile: scopeRecoveryEvidence.reportFile,
        outputRowsByStem: scopeRecoveryEvidence.outputRowsByStem,
        findOneFile,
      },
    });
    const scopeExecution = createBatchScopeExecutionService({
      io: {
        processExecPath: process.execPath,
        foundryEntryPath,
        rerunCommandName: strategy.commandName,
        joinPath: (...parts) => path.join(...parts),
        ensureDirectory: (directory) => fs.mkdirSync(directory, { recursive: true }),
        nowIso,
        asText,
        integerOption,
        booleanOption,
        repoRelative,
        resolveRepoPath,
        fileExists,
        readJsonLines,
        readRows,
        writeJson,
        writeJsonLines,
        appendJsonLine,
      },
      operations: {
        prepareScope: scopePreparation.prepareScope,
        requestedProcessIdValues,
        familyPlanFields: (signature) => bafuFamilyPlanFields(signature as BafuFamilySignature),
        compactFamilySignature: (signature, relativePath) =>
          compactBafuFamilySignature(signature as BafuFamilySignature, relativePath),
        commandString,
        blockRow: verifiedLedgerProjection.blockRow,
        categoryForBlocker: scopeRecoveryEvidence.categoryForBlocker,
        retryableStageFailure: batchFinalizeStage.retryableStageFailure,
        firstBlocker: scopeRecoveryEvidence.firstBlocker,
        datasetIdentity,
        datasetIdentityKey: verifiedLedgerProjection.datasetIdentityKey,
        flowRowsPendingVerification: flowResumeLedger.partitionRows,
        recordVerifiedFlowRows: verifiedFlowWrite.record,
        writeScopeCarriedForwardVerifiedFlowRows:
          verifiedLedgerProjection.writeScopeCarriedForwardVerifiedFlowRows,
        existingIdentityApplyReportsWithReferenceRewrites:
          scopeRecoveryEvidence.existingIdentityApplyReportsWithReferenceRewrites,
        uniqueExistingPaths,
        buildFinalizeArgs: batchFinalizeStage.buildFinalizeArgs,
        runFinalizeStage: batchFinalizeStage.runFinalizeStage,
        defaultContext: batchScopeFinalizeCommit.defaultContext,
        commitFlowSupportInline: () => strategy.commitFlowSupportInline,
        maybeCommitSupportThenRerunFinalize:
          batchScopeFinalizeCommit.maybeCommitSupportThenRerunFinalize,
        runIdentityAndPatch: identityPatchStage.runIdentityAndPatch,
        preFinalizeRecoveryBlocker: scopeRecoveryEvidence.preFinalizeRecoveryBlocker,
        finalizeAndCommitDataset: batchScopeFinalizeCommit.finalizeAndCommit,
        okDatasetRow: verifiedLedgerProjection.okDatasetRow,
        executeHandoff: batchPostWriteHandoff.execute,
        trimVerifiedScopeScratch: scopeScratchPolicy.trimVerifiedScopeScratch,
      },
    });

    const runConfig = resolveBatchRunConfig({
      options,
      repoRoot: instanceRepoRoot,
      strategy,
      helpers,
      loadResolutionRewritesByProcess: identityDecisionCarryForward.loadResolutionRewritesByProcess,
    });
    const {
      scopeFile,
      processBundlesDir,
      outDir,
      commit,
      preflightOnly,
      targetUserId,
      stateCode,
      parallel,
      limit,
      requestedProcessIds,
      pendingOnly,
      force,
      selectionOrder,
      requireLeafClassification,
      pauseFile,
      stopAfterBlocked,
      paths,
    } = runConfig;
    const ledgerSourceDirs = resolveLedgerSourceDirs(
      options.ledgerSourceDir ||
        options.ledgerSourceDirs ||
        options.carryForwardLedgerDir ||
        options.carryForwardLedgerDirs,
    );
    const ledgerSourceSummary = summarizeLedgerSources(ledgerSourceDirs);
    const okScopeFiles = [
      ...ledgerFiles(ledgerSourceDirs, "ok.scopes.verified.jsonl"),
      paths.okScopes,
    ];
    const okFlowFiles = [
      ...ledgerFiles(ledgerSourceDirs, "ok.flows.verified.jsonl"),
      paths.okFlows,
    ];
    const blockedScopeFiles = [
      ...ledgerFiles(ledgerSourceDirs, "blocked.scopes.human-review.jsonl"),
      paths.blockedHumanReview,
    ];
    const allScopes = readJsonLines(scopeFile);
    const defaultProcessesDir = path.join(path.dirname(processBundlesDir), "tidas", "processes");
    const processFilesDir = resolveRepoPath(
      options.bafuProcessesDir ||
        options.processesDir ||
        (directoryExists(defaultProcessesDir) ? defaultProcessesDir : null),
    );
    const schemas = defaultSchemaFiles(options);
    paths.resumeContractsByScopeKey = buildScopeResumeContracts({
      allScopes,
      runConfig,
      schemas,
      strategy,
      defaultContext: batchScopeFinalizeCommit.defaultContext,
      helpers,
    });
    const familySignatureIndex: BafuFamilySignatureIndexLike = strategy.enableFamilySignatures
      ? buildBafuFamilySignatureIndex({
          scopes: allScopes,
          processBundlesDir,
          processesDir: directoryExists(processFilesDir) ? processFilesDir : null,
          readJson,
        })
      : emptyBafuFamilySignatureIndex();
    const familyAdapter = {
      selectionRank: bafuFamilySelectionRank,
      planFields: bafuFamilyPlanFields,
    };
    const classificationDecisionIndex = buildClassificationDecisionIndex(
      readJsonLines(paths.libraryClassificationDecisions),
    );
    const protectedLedgerPaths = new Set([paths.attemptState, paths.attemptEvents]);
    setProtectedPaths(protectedLedgerPaths);
    const { writeJson: safeWriteJson, writeJsonLines: safeWriteJsonLines } =
      createSafeSiblingWriters({ rootDir: outDir, protectedPaths: protectedLedgerPaths });
    let verifiedScopes = new Set<string>();
    let blockedScopes = new Set<string>();
    let resumeInvalidatedRows: JsonRecord[] = [];
    let verifiedFlows = new Set<string>();
    let verifiedFlowRowsByKey = new Map<string, JsonRecord>();
    let supportCacheSummary: JsonRecord = {};
    let selection!: ReturnType<typeof selectScopesForRun>;
    let scopes: JsonRecord[] = [];
    let selectedFamilySummary!: ReturnType<typeof summarizeBafuFamilyScopes>;
    let manifest!: ReturnType<typeof buildBatchRunManifest>;

    const prepareSnapshot = (activeAttemptIds: ReadonlySet<string> = new Set()): void => {
      assertSafeLedgerDirectory(path.dirname(paths.attemptState), outDir);
      const projected = loadScopeResumeProjection({
        verifiedFiles: okScopeFiles,
        blockedFiles: blockedScopeFiles,
        contracts: paths.resumeContractsByScopeKey,
        adapter: { nowIso, readJsonLines, repoRelative },
      });
      verifiedScopes = projected.verifiedScopes;
      blockedScopes = projected.blockedScopes;
      for (const id of activeAttemptIds) {
        verifiedScopes.delete(id);
        blockedScopes.delete(id);
      }
      resumeInvalidatedRows = projected.invalidatedRows;
      safeWriteJsonLines(paths.resumeInvalidated, resumeInvalidatedRows);
      verifiedFlows = verifiedLedgerProjection.loadVerifiedSetFromFiles(okFlowFiles, "flow");
      verifiedFlowRowsByKey = flowResumeLedger.loadRowsByKey(okFlowFiles);
      supportCacheSummary = supportIdentityCache.prime({
        outDir,
        cacheFile: paths.supportIdentityCache,
        sourceLedgerDirs: ledgerSourceDirs,
      });
      selection = selectScopesForRun({
        allScopes,
        requestedProcessIds,
        verifiedScopes,
        blockedScopes,
        pendingOnly,
        force,
        selectionOrder,
        limit,
        familySignaturesByScopeKey: familySignatureIndex.byScopeKey,
        familyAdapter,
        classificationDecisionIndex,
        requireLeafClassification,
      });
      scopes = selection.scopes;
      selectedFamilySummary = summarizeBafuFamilyScopes(scopes, familySignatureIndex);
      writeFamilySignaturesReport({
        paths,
        nowIso,
        activeCommandName: strategy.commandName,
        scopeFile,
        processBundlesDir,
        processFilesDir,
        familySignatureIndex,
        selectedFamilySummary,
        repoRelative,
        writeJson: safeWriteJson,
      });
      manifest = buildBatchRunManifest({
        nowIso,
        activeCommandName: strategy.commandName,
        preflightOnly,
        targetUserId,
        stateCode,
        commit,
        parallel,
        allScopesCount: allScopes.length,
        selectedScopesCount: scopes.length,
        selection,
        resumeInvalidatedCount: resumeInvalidatedRows.length,
        verifiedScopesCount: verifiedScopes.size,
        verifiedFlowsCount: verifiedFlows.size,
        blockedScopesCount: blockedScopes.size,
        verifiedSupportIdentitiesCount: verifiedSupportIdentities.size,
        ledgerSourceDirs,
        ledgerSourceSummary,
        sumLedgerSourceRows,
        classificationDecisionIndex,
        familySignatureIndex,
        selectedFamilySummary,
        paths,
        pendingOnly,
        selectionOrder,
        limit,
        requestedProcessIds,
        requireLeafClassification,
        pauseFile,
        stopAfterBlocked,
        supportIdentityCache: supportCacheSummary,
        repoRelative,
      });
      safeWriteJson(path.join(outDir, "import-ledger", "run-manifest.json"), manifest);
    };

    const sharedReportArgs = () => ({
      outDir,
      paths,
      manifest,
      nowIso,
      activeCommandName: strategy.commandName,
      parallel,
      targetUserId,
      supportIdentityCache: supportCacheSummary,
      familySignatureIndex,
      selectedFamilySummary,
      selectedScopesCount: scopes.length,
      selection,
      resumeInvalidatedCount: resumeInvalidatedRows.length,
      verifiedScopesCount: verifiedScopes.size,
      verifiedFlowsCount: verifiedFlows.size,
      blockedScopesCount: blockedScopes.size,
      verifiedSupportIdentitiesCount: verifiedSupportIdentities.size,
      ledgerSourceSummary,
      sumLedgerSourceRows,
      classificationDecisionIndex,
      repoRelative,
      writeJson: safeWriteJson,
    });

    if (preflightOnly) {
      prepareSnapshot();
      safeWriteJsonLines(
        paths.preflightPlan,
        preflightPlanRows({
          scopes,
          verifiedScopes,
          blockedScopes,
          familySignaturesByScopeKey: familySignatureIndex.byScopeKey,
          familyAdapter,
          classificationDecisionIndex,
        }),
      );
      return writePreflightBatchReport(sharedReportArgs());
    }

    assertSafeLedgerDirectory(path.dirname(paths.attemptState), outDir);
    const attemptLedger = createScopeAttemptLedgerService({
      paths: { state: paths.attemptState, events: paths.attemptEvents },
      adapter: createDurableAttemptLedgerAdapter({
        nowIso,
        rootDir: outDir,
        nonEmptyFiles: new Set([paths.attemptState]),
      }),
      policy: { requireScopeResumeContract: true, singleAttemptMutation: true },
    });
    const baselineCountsByScope = new Map<string, { okScopes: number; okProcesses: number }>();
    const mutationRecovery = createScopeMutationRecoveryService({
      paths,
      adapter: {
        nowIso,
        asText,
        readJson,
        readJsonLines,
        fileExists,
        resolveRepoPath,
        repoRelative,
        appendJsonLine,
        getAttemptStartedAt: attemptLedger.getAttemptStartedAt,
        getBaselineRowCounts: (key) => baselineCountsByScope.get(key) ?? null,
      },
    });
    const familyFor = (scope: JsonRecord) =>
      bafuFamilySignatureForScope(familySignatureIndex, scope);
    let blockedScopeViews: JsonRecord = { historical: 0, active: 0, resolved: 0 };
    const batchResult = await runFoundryScopeBatch({
      runPath: outDir,
      outDirIdentity: repoRelative(outDir),
      scopeFileIdentity: repoRelative(scopeFile),
      pauseFileIdentity: repoRelative(pauseFile),
      command: strategy.commandName,
      profile: strategy.profile,
      targetUserId,
      stateCode,
      selectionOrder,
      stopAfterBlocked,
      maxConcurrency: parallel,
      items: scopes,
      getScopeKey: scopeKey,
      getScopeResumeContract: (scope) => paths.resumeContractsByScopeKey.get(scopeKey(scope))!,
      getFamilyPolicy: (scope) => ({
        familyGroupKey: familyFor(scope)?.family_group_key ?? null,
        optimizationRole: familyFor(scope)?.optimization_role ?? "unknown",
      }),
      executeScope: async (scope, inputIndex) => {
        baselineCountsByScope.set(scopeKey(scope), {
          okScopes: readJsonLines(paths.okScopes).length,
          okProcesses: readJsonLines(paths.okProcesses).length,
        });
        return scopeExecution.runOneScope({
          scope,
          familySignature: familyFor(scope),
          options: { ...options, targetUserId, stateCode },
          paths,
          schemas,
          verifiedScopes,
          verifiedFlows,
          verifiedFlowRowsByKey,
          blockedScopes,
          workerIndex: inputIndex % parallel,
        });
      },
      recoverScopeMutation: (scope, error, source) =>
        mutationRecovery.recover(scope, source, error),
      recoverScopeFailure: (scope, error) =>
        recordScopeExecutionException({ scope, familySignature: familyFor(scope), error, paths }),
      summarizeScope: (scope, result) => ({
        process_id: scope.process_id || scope.id,
        status: result.status,
        ...bafuFamilyPlanFields(familyFor(scope)),
      }),
      afterBatch: () => scopeScratchPolicy.enforceSharedContextCacheCap(paths.runDir, options),
      beforeUnlock: () => {
        attemptLedger.compact();
        blockedScopeViews = verifiedLedgerProjection.writeBlockedScopeViews(paths);
      },
      pauseRequested: () => Boolean(pauseFile && fileExists(pauseFile)),
      prepareLockedBatch: () => {
        const activeAttempts = attemptLedger.loadResumeItems(new Set(allScopes.map(scopeKey)));
        prepareSnapshot(new Set(activeAttempts.map((item) => item.item_id)));
        const selectedKeys = new Set(scopes.map(scopeKey));
        return {
          items: scopes,
          resumeItems: activeAttempts.filter((item) => selectedKeys.has(item.item_id)),
        };
      },
      onEvent: attemptLedger.record,
    });
    const { results, paused: pauseObserved, stoppedAfterBlocked } = batchResult;
    const pausedNotStarted = pauseObserved || stoppedAfterBlocked ? batchResult.unclaimedCount : 0;

    return writeCommitBatchReport({
      ...sharedReportArgs(),
      status: verifiedLedgerProjection.batchRunStatus(results, {
        paused: pauseObserved,
        stoppedAfterBlocked,
      }),
      results,
      pausedNotStarted,
      pauseObserved,
      stoppedAfterBlocked,
      blockedScopeViews,
      readJsonLines,
    });
  }

  return { runDatasetBafuBatchImportRun, runDatasetBafuUniverseCoverageReport };
}

export const createBafuBatchImportRunCommands = createLibraryBatchImportRunCommands;

export function createBafuBatchImportRunTestHooks(
  deps: unknown,
  config: LibraryBatchProfileConfig = {},
) {
  let strategy = resolveLibraryBatchProfileStrategy(config);
  const { helpers, stageServices } = createBatchRuntimeWiring(
    resolveLibraryBatchRuntime(deps),
    () => strategy,
    resolveInstanceRepoRoot(deps),
  );
  return {
    commitFailuresAllAlreadyExist:
      stageServices.batchPostWriteHandoff.commitFailuresAllAlreadyExist,
    enforceSharedContextCacheCap: stageServices.scopeScratchPolicy.enforceSharedContextCacheCap,
    filterAuthoringTaskManifestToRows:
      stageServices.authoringTaskFilter.filterAuthoringTaskManifestToRows,
    flowPayloadSha256: stageServices.flowResumeLedger.payloadSha256,
    flowRowsPendingVerification: stageServices.flowResumeLedger.partitionRows,
    foundryCommand: helpers.foundryCommand,
    identityUnresolvedReferenceBlocker:
      stageServices.scopeRecoveryEvidence.identityUnresolvedReferenceBlocker,
    invalidateIdentityPreflightResultCacheEntry:
      stageServices.identityDecisionCarryForward.invalidateIdentityPreflightResultCacheEntry,
    mergeCompletedReusableIdentityDecisions:
      stageServices.identityDecisionCarryForward.mergeCompletedReusableIdentityDecisions,
    postWriteVerifyRetryReason: stageServices.batchPostWriteHandoff.postWriteVerifyRetryReason,
    preFinalizeRecoveryBlocker: stageServices.scopeRecoveryEvidence.preFinalizeRecoveryBlocker,
    requestedProcessIdValues: helpers.requestedProcessIdValues,
    retryableStageFailure: stageServices.batchFinalizeStage.retryableStageFailure,
    sha256File: helpers.sha256File,
    splitSupportIdentityKey: stageServices.supportIdentityCache.splitIdentityKey,
    supportIdentityKeysFromHandoffPlan: stageServices.supportIdentityKeysFromHandoffPlan,
    supportIdentityTypes: stageServices.supportIdentityTypes,
    trimVerifiedScopeScratch: stageServices.scopeScratchPolicy.trimVerifiedScopeScratch,
    writeScopeCarriedForwardVerifiedFlowRows:
      stageServices.verifiedLedgerProjection.writeScopeCarriedForwardVerifiedFlowRows,
    setBafuBatchConfigForTest: (nextConfig: LibraryBatchProfileConfig): void => {
      strategy = resolveLibraryBatchProfileStrategy(nextConfig);
    },
  };
}

export const bafuBatchImportRunTestHooks = Object.freeze({
  foundryCommand: (command: string, options: JsonRecord = {}): string[] =>
    buildFoundryCommand(foundryEntryPath, command, options),
});
