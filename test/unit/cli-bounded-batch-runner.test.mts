import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { batchRunLockPath } from "../../src/lib/cli-support/batch.ts";

import {
  BatchRunCallbackError,
  runLockedCliBatch,
} from "../../src/lib/batch-orchestration/cli-bounded-batch-runner.ts";
import {
  createDurableAttemptLedgerAdapter,
  ScopeLedgerPersistenceError,
} from "../../src/lib/batch-orchestration/attempt-ledger-io.ts";
import { createBatchScopeFinalizeCommitService } from "../../src/lib/batch-orchestration/scope-finalize-commit.ts";
import { createScopeMutationRecoveryService } from "../../src/lib/batch-orchestration/scope-mutation-recovery.ts";
import { runFoundryScopeBatch } from "../../src/lib/batch-orchestration/foundry-scope-batch-runner.ts";
import { createScopeAttemptLedgerService } from "../../src/lib/batch-orchestration/scope-attempt-ledger.ts";
import { createScopeResumeContract } from "../../src/lib/batch-orchestration/scope-resume-contract.ts";
import { createSharedContextCachePruner } from "../../src/lib/batch-orchestration/shared-context-cache-prune.ts";
import { buildSharedAuthoringContextBundle } from "../../src/lib/import-curation/internal/workflow-authoring-context-bundle.ts";

test("BAFU command delegates claims to the locked CLI batch boundary", () => {
  const facadeSource = fs.readFileSync(
    path.resolve("src/commands/bafu-batch-import-run.ts"),
    "utf8",
  );
  const runtimeSource = fs.readFileSync(
    path.resolve("src/lib/batch-orchestration/bafu-batch-command-runtime.ts"),
    "utf8",
  );
  assert.match(facadeSource, /bafu-batch-command-runtime\.ts/u);
  assert.match(runtimeSource, /runFoundryScopeBatch/u);
  assert.doesNotMatch(runtimeSource, /async function worker\(workerIndex/u);
  assert.doesNotMatch(runtimeSource, /Promise\.all\(Array\.from\(\{ length: parallel \}/u);
});

test("locked CLI batch runner binds the public contract and releases its run lock", async () => {
  const runPath = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-cli-batch-runner-"));
  let inFlight = 0;
  let maxInFlight = 0;
  try {
    const result = await runLockedCliBatch({
      runPath,
      reason: "foundry-unit-proof",
      identity: { schema: "foundry.cli-batch-runner.v1", run_id: "unit-proof" },
      content: { items: ["scope-a", "scope-b"] },
      policy: { mode: "read", max_concurrency: 2 },
      items: ["scope-a", "scope-b"],
      getItemIdentity: (item) => item,
      projectItemContent: (item) => ({ item }),
      projectItemPolicy: () => ({ profile: "generic" }),
      mode: "read",
      maxConcurrency: 2,
      execute: async ({ item }) => {
        assert.equal(fs.existsSync(batchRunLockPath(runPath)), true);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => setImmediate(resolve));
        inFlight -= 1;
        return `${item}:completed`;
      },
    });

    assert.equal(result.status, "completed");
    assert.equal(maxInFlight, 2);
    assert.deepEqual(result.claim_order, ["scope-a", "scope-b"]);
    assert.deepEqual(
      result.results_input_order.map((entry) =>
        entry.status === "failed" ? entry.status : entry.value,
      ),
      ["scope-a:completed", "scope-b:completed"],
    );
    assert.equal(fs.existsSync(batchRunLockPath(runPath)), false);
  } finally {
    fs.rmSync(runPath, { recursive: true, force: true });
  }
});

test("locked CLI batch runner preserves pause and stop closure", async () => {
  const pausedPath = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-cli-batch-paused-"));
  const stoppedPath = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-cli-batch-stopped-"));
  try {
    const paused = await runLockedCliBatch({
      runPath: pausedPath,
      reason: "pause-proof",
      identity: { schema: "foundry.cli-batch-runner.v1", run_id: "pause" },
      content: ["a", "b"],
      policy: { pause: true },
      items: ["a", "b"],
      getItemIdentity: (item) => item,
      projectItemContent: (item) => item,
      projectItemPolicy: () => null,
      mode: "read",
      maxConcurrency: 2,
      execute: () => "unexpected",
      shouldPauseBeforeClaim: () => true,
    });
    assert.equal(paused.status, "paused");
    assert.deepEqual(paused.unclaimed_item_ids, ["a", "b"]);

    const stopped = await runLockedCliBatch({
      runPath: stoppedPath,
      reason: "stop-proof",
      identity: { schema: "foundry.cli-batch-runner.v1", run_id: "stop" },
      content: ["a", "b"],
      policy: { stop_after: 1 },
      items: ["a", "b"],
      getItemIdentity: (item) => item,
      projectItemContent: (item) => item,
      projectItemPolicy: () => null,
      mode: "read",
      maxConcurrency: 1,
      execute: ({ item }) => `${item}:done`,
      shouldStop: () => true,
    });
    assert.equal(stopped.status, "stopped");
    assert.deepEqual(stopped.completion_order, ["a"]);
    assert.deepEqual(stopped.unclaimed_item_ids, ["b"]);
  } finally {
    fs.rmSync(pausedPath, { recursive: true, force: true });
    fs.rmSync(stoppedPath, { recursive: true, force: true });
  }
});

test("locked mutation resume consumes no second attempt before readback recovery", async () => {
  const runPath = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-cli-batch-recovery-"));
  let executions = 0;
  let recoverySource = "";
  try {
    const common = {
      runPath,
      reason: "mutation-recovery-proof",
      identity: { schema: "foundry.cli-batch-runner.v1", run_id: "recovery" },
      content: { items: ["scope-a"] },
      policy: { mode: "mutation" },
      items: ["scope-a"],
      getItemIdentity: (item: string) => item,
      projectItemContent: (item: string) => ({ item }),
      projectItemPolicy: () => ({ profile: "bafu" }),
      mode: "mutation" as const,
      maxConcurrency: 1,
    };
    const first = await runLockedCliBatch({
      ...common,
      execute: () => {
        executions += 1;
        throw new Error("transport closed after mutation admission");
      },
      recoverMutation: () => ({ status: "unresolved" as const }),
    });
    const attempted = first.results_input_order[0];
    assert.equal(attempted.status, "failed");
    assert.equal(executions, 1);

    const second = await runLockedCliBatch({
      ...common,
      resumeItems: [
        {
          ...attempted.item_contract,
          state: "attempted" as const,
          attempts: attempted.attempts,
        },
      ],
      execute: () => {
        executions += 1;
        return "unsafe replay";
      },
      recoverMutation: ({ source }) => {
        recoverySource = source;
        return { status: "recovered" as const, value: "verified by readback" };
      },
    });
    assert.equal(executions, 1);
    assert.equal(recoverySource, "resume_incomplete");
    assert.equal(second.results_input_order[0].status, "recovered");
    assert.equal(second.results_input_order[0].resumed, true);
  } finally {
    fs.rmSync(runPath, { recursive: true, force: true });
  }
});

test("Foundry scope adapter serializes one family while independent scope work continues", async () => {
  const runPath = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-family-batch-"));
  const starts: string[] = [];
  let sharedInFlight = 0;
  let sharedMaxInFlight = 0;
  try {
    const result = await runFoundryScopeBatch({
      runPath,
      outDirIdentity: "batch",
      scopeFileIdentity: "ready-scopes.jsonl",
      pauseFileIdentity: null,
      command: "dataset-bafu-batch-import-run",
      profile: "bafu",
      targetUserId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      stateCode: 0,
      selectionOrder: "family-master-first",
      stopAfterBlocked: null,
      maxConcurrency: 2,
      items: [
        { id: "family-master", family: "shared", role: "master" },
        { id: "family-variant", family: "shared", role: "variant" },
        { id: "independent", family: "independent", role: "standard" },
      ],
      getScopeKey: (scope) => scope.id,
      getScopeResumeContract: (scope) =>
        createScopeResumeContract({
          identityKey: scope.id,
          content: scope,
          policy: { profile: "bafu" },
          executable: { cli: "0.1.3" },
        }),
      getFamilyPolicy: (scope) => ({
        familyGroupKey: scope.family,
        optimizationRole: scope.role,
      }),
      executeScope: async (scope) => {
        starts.push(scope.id);
        if (scope.family === "shared") {
          sharedInFlight += 1;
          sharedMaxInFlight = Math.max(sharedMaxInFlight, sharedInFlight);
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (scope.family === "shared") sharedInFlight -= 1;
        return { process_id: scope.id, status: "verified" };
      },
      recoverScopeFailure: (scope) => ({ process_id: scope.id, status: "failed" }),
      recoverScopeMutation: () => null,
      summarizeScope: (_scope, result) => result,
      afterScope: () => undefined,
      pauseRequested: () => false,
    });

    assert.equal(result.paused, false);
    assert.equal(result.stoppedAfterBlocked, false);
    assert.equal(result.unclaimedCount, 0);
    assert.equal(sharedMaxInFlight, 1);
    assert.ok(starts.indexOf("family-master") < starts.indexOf("family-variant"));
    assert.deepEqual(
      result.results.map((entry) => entry.process_id).sort(),
      ["family-master", "family-variant", "independent"].sort(),
    );
  } finally {
    fs.rmSync(runPath, { recursive: true, force: true });
  }
});

test("shared context cache pruning is deferred until all concurrent batch workers finish", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-batch-cache-race-"));
  const runDir = path.join(root, "run");
  const cacheDir = path.join(runDir, "shared-context-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const cacheFileA = path.join(cacheDir, "authoring.a.json");
  const cacheFileB = path.join(cacheDir, "authoring.b.json");
  fs.writeFileSync(cacheFileA, JSON.stringify({ owner: "scope-a" }));
  fs.writeFileSync(cacheFileB, JSON.stringify({ owner: "scope-b" }));
  const pruner = createSharedContextCachePruner({
    nowIso: () => "2026-08-29T00:00:00.000Z",
    repoRelative: (filePath) => path.relative(root, filePath).split(path.sep).join("/"),
    resolveRepoPath: (value) =>
      value
        ? path.isAbsolute(String(value))
          ? String(value)
          : path.join(root, String(value))
        : null,
  });

  let releaseScopeB: (() => void) | null = null;
  let scopeAFinished = false;
  let scopeBReadAfterScopeA = "";
  let afterBatchLockPresent = false;
  let activeWorkers = 0;
  let activeWorkersAtPrune = -1;

  try {
    const scopeBReady = new Promise<void>((resolve) => {
      releaseScopeB = resolve;
    });
    const result = await runFoundryScopeBatch({
      runPath: runDir,
      outDirIdentity: "run",
      scopeFileIdentity: "ready-scopes.jsonl",
      pauseFileIdentity: null,
      command: "dataset-bafu-batch-import-run",
      profile: "bafu",
      targetUserId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      stateCode: 0,
      selectionOrder: "input-order",
      stopAfterBlocked: null,
      maxConcurrency: 2,
      items: [{ id: "scope-a" }, { id: "scope-b" }],
      getScopeKey: (scope) => scope.id,
      getScopeResumeContract: (scope) =>
        createScopeResumeContract({
          identityKey: scope.id,
          content: scope,
          policy: { profile: "bafu" },
          executable: { cli: "0.4.6" },
        }),
      getFamilyPolicy: (scope) => ({
        familyGroupKey: `independent:${scope.id}`,
        optimizationRole: "standard",
      }),
      executeScope: async (scope) => {
        activeWorkers += 1;
        try {
          if (scope.id === "scope-a") {
            await new Promise<void>((resolve) => setImmediate(resolve));
            scopeAFinished = true;
            releaseScopeB?.();
            return { process_id: scope.id, status: "verified" };
          }
          await scopeBReady;
          assert.equal(scopeAFinished, true);
          // Must still exist after sibling scope-a completed!
          scopeBReadAfterScopeA = fs.readFileSync(cacheFileB, "utf8");
          return { process_id: scope.id, status: "verified" };
        } finally {
          activeWorkers -= 1;
        }
      },
      recoverScopeFailure: (scope) => ({ process_id: scope.id, status: "failed" }),
      recoverScopeMutation: () => null,
      summarizeScope: (_scope, res) => res,
      afterBatch: () => {
        activeWorkersAtPrune = activeWorkers;
        afterBatchLockPresent = fs.existsSync(batchRunLockPath(runDir));
        pruner.prune({ runDir, maxEntries: 1 });
      },
      pauseRequested: () => false,
    });
    assert.equal(result.results.length, 2);
    assert.equal(scopeBReadAfterScopeA, JSON.stringify({ owner: "scope-b" }));
    assert.equal(activeWorkersAtPrune, 0);
    assert.equal(afterBatchLockPresent, true);
    assert.deepEqual(fs.readdirSync(cacheDir), []);

    // Atomic shared context bundle writes leave zero temporary files behind.
    const bundleOut = path.join(root, "authoring-out");
    const built = buildSharedAuthoringContextBundle(
      root,
      bundleOut,
      [],
      { scope: "test" },
      {
        sharedContextCacheDir: cacheDir,
      },
    );
    assert.equal(fs.existsSync(built.path), true);
    assert.deepEqual(
      fs.readdirSync(cacheDir).filter((name) => name.includes(".tmp-")),
      [],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("locked batch runner loads resume items, prepares locked selection, and runs beforeUnlock strictly inside the run lock", async () => {
  const runPath = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-cli-batch-lock-hooks-"));
  const runtimeSource = fs.readFileSync(
    path.resolve("src/lib/batch-orchestration/bafu-batch-command-runtime.ts"),
    "utf8",
  );
  assert.match(runtimeSource, /prepareLockedBatch:\s*\(\)\s*=>/u);
  assert.match(runtimeSource, /beforeUnlock:\s*\(\)\s*=>\s*\{[\s\S]*attemptLedger\.compact\(\)/u);
  assert.doesNotMatch(runtimeSource, /\n\s*attemptLedger\.compact\(\);\n\s*const results/u);

  const trace: string[] = [];
  let loadLockPresent = false;
  let beforeUnlockLockPresent = false;
  try {
    const result = await runLockedCliBatch({
      runPath,
      reason: "lock-hook-order",
      identity: { schema: "foundry.cli-batch-runner.v1", run_id: "lock-hooks" },
      content: { items: ["scope-a"] },
      policy: { mode: "read" },
      items: ["scope-a"],
      getItemIdentity: (item) => item,
      projectItemContent: (item) => ({ item }),
      projectItemPolicy: () => ({ profile: "generic" }),
      mode: "read",
      maxConcurrency: 1,
      loadResumeItems: () => {
        loadLockPresent = fs.existsSync(batchRunLockPath(runPath));
        trace.push("loadResumeItems");
        return [];
      },
      execute: ({ item }) => {
        trace.push(`execute:${item}`);
        return `${item}:ok`;
      },
      beforeUnlock: () => {
        beforeUnlockLockPresent = fs.existsSync(batchRunLockPath(runPath));
        trace.push("beforeUnlock");
      },
      afterRun: () => {
        trace.push("afterRun");
      },
    });
    assert.equal(result.status, "completed");
    assert.equal(loadLockPresent, true);
    assert.equal(beforeUnlockLockPresent, true);
    assert.deepEqual(trace, ["loadResumeItems", "execute:scope-a", "beforeUnlock", "afterRun"]);
    assert.equal(fs.existsSync(batchRunLockPath(runPath)), false);

    // Unlike best-effort afterRun, beforeUnlock errors must propagate and still release the lock
    await assert.rejects(
      runLockedCliBatch({
        runPath,
        reason: "lock-hook-throw",
        identity: { schema: "foundry.cli-batch-runner.v1", run_id: "lock-hooks-throw" },
        content: { items: ["scope-a"] },
        policy: { mode: "read" },
        items: ["scope-a"],
        getItemIdentity: (item) => item,
        projectItemContent: (item) => ({ item }),
        projectItemPolicy: () => ({ profile: "generic" }),
        mode: "read",
        maxConcurrency: 1,
        execute: ({ item }) => `${item}:ok`,
        beforeUnlock: () => {
          throw new Error("compaction failed");
        },
      }),
      /compaction failed/u,
    );
    assert.equal(fs.existsSync(batchRunLockPath(runPath)), false);

    // Callback-originated EEXIST (e.g. from compaction) must NOT trigger withStateFileLock retry
    let eexistExecutions = 0;
    await assert.rejects(
      runLockedCliBatch({
        runPath,
        reason: "lock-hook-eexist-no-replay",
        identity: { schema: "foundry.cli-batch-runner.v1", run_id: "lock-hooks-eexist" },
        content: { items: ["scope-a"] },
        policy: { mode: "mutation" },
        items: ["scope-a"],
        getItemIdentity: (item) => item,
        projectItemContent: (item) => ({ item }),
        projectItemPolicy: () => ({ profile: "generic" }),
        mode: "mutation",
        maxConcurrency: 1,
        execute: ({ item }) => {
          eexistExecutions += 1;
          return `${item}:mutated`;
        },
        beforeUnlock: () => {
          throw Object.assign(new Error("simulated temp collision"), { code: "EEXIST" });
        },
      }),
      BatchRunCallbackError,
    );
    assert.equal(eexistExecutions, 1);
    assert.equal(fs.existsSync(batchRunLockPath(runPath)), false);
  } finally {
    fs.rmSync(runPath, { recursive: true, force: true });
  }
});

test("post-write verification failure after commit dispatch preserves consumed attempt and forbids replay across runs", async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-post-write-no-replay-"));
  try {
    const ledgerDir = path.join(runDir, "import-ledger");
    const stateFile = path.join(ledgerDir, "scope-attempt-state.jsonl");
    const eventsFile = path.join(ledgerDir, "scope-attempt-events.jsonl");
    const attemptLedger = createScopeAttemptLedgerService({
      paths: { state: stateFile, events: eventsFile },
      adapter: createDurableAttemptLedgerAdapter({
        nowIso: () => "2026-08-29T00:00:00.000Z",
        rootDir: runDir,
        nonEmptyFiles: new Set([stateFile]),
      }),
    });
    const scope = { process_id: "proc-1", process_version: "00.00.001" };
    const contract = createScopeResumeContract({
      identityKey: "proc-1@00.00.001",
      content: scope,
      policy: { profile: "bafu" },
      executable: { cli: "0.4.6" },
    });
    let commitDispatches = 0;
    let recoveryCalls = 0;
    const runOnce = (recoverSuccess: boolean) =>
      runFoundryScopeBatch({
        runPath: runDir,
        outDirIdentity: "run",
        scopeFileIdentity: "scopes.jsonl",
        pauseFileIdentity: null,
        command: "dataset-bafu-batch-import-run",
        profile: "bafu",
        targetUserId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        stateCode: 0,
        selectionOrder: "input-order",
        stopAfterBlocked: null,
        maxConcurrency: 1,
        items: [scope],
        getScopeKey: (item) => `${item.process_id}@${item.process_version}`,
        getScopeResumeContract: () => contract,
        getFamilyPolicy: () => ({ familyGroupKey: null, optimizationRole: "standard" }),
        executeScope: async () => {
          commitDispatches += 1;
          return { status: "failed", commit_dispatched: true };
        },
        recoverScopeMutation: () => {
          recoveryCalls += 1;
          return recoverSuccess ? { status: "verified" } : null;
        },
        recoverScopeFailure: (item, error) => ({
          process_id: item.process_id,
          status:
            error instanceof Error && error.name === "FoundryScopeMutationReadbackRequiredError"
              ? "ambiguous"
              : "failed",
        }),
        summarizeScope: (item, res) => ({ process_id: item.process_id, status: res.status }),
        beforeUnlock: () => attemptLedger.compact(),
        loadResumeItems: () => attemptLedger.loadResumeItems(new Set(["proc-1@00.00.001"])),
        onEvent: attemptLedger.record,
        pauseRequested: () => false,
      });

    // Run 1: commit dispatched, verification failed -> stays consumed in attempt ledger, status ambiguous
    const first = await runOnce(false);
    assert.equal(commitDispatches, 1);
    assert.equal(recoveryCalls, 1);
    assert.equal(first.results[0]?.status, "ambiguous");
    assert.equal(attemptLedger.loadResumeItems(new Set(["proc-1@00.00.001"])).length, 1);

    // Run 2: readback still unresolved -> MUST NOT dispatch commit a second time!
    const second = await runOnce(false);
    assert.equal(commitDispatches, 1);
    assert.equal(recoveryCalls, 2);
    assert.equal(second.results[0]?.status, "ambiguous");
    assert.equal(attemptLedger.loadResumeItems(new Set(["proc-1@00.00.001"])).length, 1);

    // Run 3: exact readback succeeds -> clears consumed attempt without replaying commit
    const third = await runOnce(true);
    assert.equal(commitDispatches, 1);
    assert.equal(recoveryCalls, 3);
    assert.equal(third.results[0]?.status, "verified");
    assert.equal(attemptLedger.loadResumeItems(new Set(["proc-1@00.00.001"])).length, 0);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("competing pending-only runs refresh selection and shared support cache strictly under the run lock", async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-competing-locked-selection-"));
  try {
    const allScopes = [{ id: "scope-a" }, { id: "scope-b" }];
    const verifiedOnDisk = new Set<string>();
    const verifiedSupportOnDisk = new Set<string>();
    const executedByRun: Record<string, { scope: string; sawSupport: boolean }[]> = {
      run1: [],
      run2: [],
    };
    let releaseRun1!: () => void;
    const run1HoldingLock = new Promise<void>((resolve) => {
      releaseRun1 = resolve;
    });
    let run1Entered!: () => void;
    const run1Started = new Promise<void>((resolve) => {
      run1Entered = resolve;
    });

    const launchCompetingRun = (label: "run1" | "run2", holdLock: boolean) => {
      const localSupport = new Set<string>();
      return runFoundryScopeBatch({
        runPath: runDir,
        outDirIdentity: "run",
        scopeFileIdentity: "scopes.jsonl",
        pauseFileIdentity: null,
        command: "dataset-bafu-batch-import-run",
        profile: "bafu",
        targetUserId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        stateCode: 0,
        selectionOrder: "input-order",
        stopAfterBlocked: null,
        maxConcurrency: 1,
        items: [],
        getScopeKey: (scope) => scope.id,
        getScopeResumeContract: (scope) =>
          createScopeResumeContract({
            identityKey: scope.id,
            content: scope,
            policy: { profile: "bafu" },
            executable: { cli: "0.4.6" },
          }),
        getFamilyPolicy: () => ({ familyGroupKey: null, optimizationRole: "standard" }),
        prepareLockedBatch: () => {
          localSupport.clear();
          for (const key of verifiedSupportOnDisk) localSupport.add(key);
          const pending = allScopes.filter((scope) => !verifiedOnDisk.has(scope.id)).slice(0, 1);
          return { items: pending };
        },
        executeScope: async (scope) => {
          if (holdLock) {
            run1Entered();
            await run1HoldingLock;
          }
          const sawSupport = localSupport.has("contact:shared@00.00.001");
          executedByRun[label].push({ scope: scope.id, sawSupport });
          verifiedOnDisk.add(scope.id);
          verifiedSupportOnDisk.add("contact:shared@00.00.001");
          return { process_id: scope.id, status: "verified" };
        },
        recoverScopeMutation: () => null,
        recoverScopeFailure: (scope) => ({ process_id: scope.id, status: "failed" }),
        summarizeScope: (scope, res) => ({ process_id: scope.id, status: res.status }),
        pauseRequested: () => false,
      });
    };

    const p1 = launchCompetingRun("run1", true);
    await run1Started;
    const p2 = launchCompetingRun("run2", false);
    releaseRun1();
    await Promise.all([p1, p2]);

    assert.deepEqual(executedByRun.run1, [{ scope: "scope-a", sawSupport: false }]);
    assert.deepEqual(executedByRun.run2, [{ scope: "scope-b", sawSupport: true }]);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("failed support commit terminates finalize loop immediately and prevents redispatch across scopes", async () => {
  let supportDispatches = 0;
  let authoringCalls = 0;
  const service = createBatchScopeFinalizeCommitService({
    joinPath: (...parts) => parts.join("/"),
    nowIso: () => "2026-08-29T00:00:00.000Z",
    repoRelative: (filePath) => filePath ?? null,
    resolveRepoPath: (value) => (typeof value === "string" ? value : null),
    fileExists: (filePath) => Boolean(filePath),
    readJson: () => ({ id: "support-plan" }),
    writeJson: () => undefined,
    buildFinalizeArgs: () => [],
    runFinalizeStage: async ({ stage }) => ({
      stage,
      json: {
        status: "blocked",
        files: {
          source_contact_support_commit_handoff_plan: "/repo/support-plan.json",
          curation_gate_report: "/repo/gate.json",
        },
        blockers: [{ code: "support_needed" }],
      },
    }),
    executeHandoff: async () => {
      supportDispatches += 1;
      return {
        status: "failed",
        commit_dispatched: true,
        blockers: [{ code: "post_write_verify_command_failed" }],
        stages: [],
      };
    },
    runIdentityAndPatch: async () => {
      authoringCalls += 1;
      return {
        status: "completed",
        rowsFile: "/repo/rows.jsonl",
        identityApplyReport: "/repo/id.json",
        patchCollectReport: null,
        patchApplyReport: null,
      };
    },
    supportIdentityKeysFromHandoffPlan: () => ["contact:c-1@00.00.001"],
    verifiedSupportIdentities: new Set(),
    staleReusedSupportIdentityKeys: () => [],
    appendSupportIdentityInvalidationRows: () => 0,
    appendSupportIdentityCacheRows: () => 0,
    firstBlocker: (report, code, message) =>
      ((report?.blockers as Record<string, unknown>[] | undefined)?.[0] as Record<
        string,
        unknown
      >) ?? {
        code,
        message,
      },
  });

  const commonInput = {
    type: "process",
    rowsFile: "/repo/rows.jsonl",
    scopeDir: "/repo/scope-1",
    runDir: "/repo/run",
    materialized: {
      supportRowsFile: null,
      sourceRowsFile: null,
      flowpropertyRowsFile: null,
      unitgroupRowsFile: null,
      identityPreflightIndex: null,
      classificationQueue: null,
      locationQueue: null,
      flowRowsFile: null,
      processRowsFile: "/repo/rows.jsonl",
    },
    classificationApplyReport: null,
    locationApplyReport: null,
    identityApplyReports: [],
    patchCollectReport: null,
    patchApplyReport: null,
    targetUserId: "u-1",
    stateCode: 0,
    logDir: "/repo/logs",
    ledgerDir: "/repo/ledger",
    stages: [],
    supportIdentityCacheFile: "/repo/support-cache.jsonl",
  };

  const first = await service.finalizeAndCommit(commonInput);
  assert.equal(first.status, "failed");
  assert.equal(first.handoff?.commit_dispatched, true);
  assert.equal(supportDispatches, 1);
  assert.equal(authoringCalls, 0);

  // Second scope needing the same unresolved support identity must be blocked without redispatching or claiming commit_dispatched
  const second = await service.finalizeAndCommit({ ...commonInput, scopeDir: "/repo/scope-2" });
  assert.equal(second.status, "blocked");
  assert.equal(second.handoff, undefined);
  assert.equal(supportDispatches, 1);
  assert.equal(authoringCalls, 0);
});

test("recovery throwing ScopeLedgerPersistenceError preserves ambiguous disposition inside lock", async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-recovery-throw-ambiguous-"));
  try {
    let lockHeldDuringFailureRecord = false;
    const result = await runFoundryScopeBatch({
      runPath: runDir,
      outDirIdentity: "run",
      scopeFileIdentity: "scopes.jsonl",
      pauseFileIdentity: null,
      command: "dataset-bafu-batch-import-run",
      profile: "bafu",
      targetUserId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      stateCode: 0,
      selectionOrder: "input-order",
      stopAfterBlocked: null,
      maxConcurrency: 1,
      items: [{ process_id: "proc-1", process_version: "00.00.001" }],
      getScopeKey: (s) => `${s.process_id}@${s.process_version}`,
      getScopeResumeContract: (s) =>
        createScopeResumeContract({
          identityKey: `${s.process_id}@${s.process_version}`,
          content: s,
          policy: { profile: "bafu" },
          executable: { cli: "0.4.6" },
        }),
      getFamilyPolicy: () => ({ familyGroupKey: null, optimizationRole: "standard" }),
      executeScope: async (): Promise<Record<string, unknown>> => ({
        status: "failed",
        commit_dispatched: true,
      }),
      recoverScopeMutation: () => {
        throw new ScopeLedgerPersistenceError("recovery readback fsync failed");
      },
      recoverScopeFailure: (item, error) => {
        lockHeldDuringFailureRecord = fs.existsSync(batchRunLockPath(runDir));
        return {
          process_id: item.process_id,
          status:
            error instanceof Error && error.name === "FoundryScopeMutationReadbackRequiredError"
              ? "ambiguous"
              : "failed",
        };
      },
      summarizeScope: (item, res) => ({ process_id: item.process_id, status: res.status }),
      pauseRequested: () => false,
    });
    assert.equal(result.results[0]?.status, "ambiguous");
    assert.equal(lockHeldDuringFailureRecord, true);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("mutation recovery rejects pre-attempt historical verification rows and durability persistence errors", () => {
  const scope = { process_id: "proc-1", process_version: "00.00.001" };
  const contract = createScopeResumeContract({
    identityKey: "proc-1@00.00.001",
    content: scope,
    policy: { profile: "bafu" },
    executable: { cli: "0.4.6" },
  });
  const okScopesRows: Record<string, unknown>[] = [
    {
      process_id: "proc-1",
      process_version: "00.00.001",
      status: "verified",
      generated_at_utc: "2026-08-29T00:00:00.000Z",
      resume_contract: contract,
    },
  ];
  const recovery = createScopeMutationRecoveryService({
    paths: {
      okScopes: "okScopes",
      okProcesses: "okProcesses",
      scopeCheckpoints: "checkpoints",
      resumeContractsByScopeKey: new Map([["proc-1@00.00.001", contract]]),
    },
    adapter: {
      nowIso: () => "2026-08-29T00:05:00.000Z",
      asText: (v) => String(v ?? "").trim(),
      readJson: () => ({ status: "completed" }),
      readJsonLines: (filePath) => (filePath === "okScopes" ? okScopesRows : []),
      fileExists: () => true,
      resolveRepoPath: (v) => (typeof v === "string" ? v : null),
      repoRelative: (v) => v ?? "",
      appendJsonLine: () => undefined,
      getAttemptStartedAt: () => "2026-08-29T00:01:00.000Z",
      getBaselineRowCounts: () => ({ okScopes: 1, okProcesses: 0 }),
    },
  });

  // Historical row predating forced attempt cannot clear newly failed mutation
  assert.equal(recovery.recover(scope, "execution_error", new Error("commit failed")), null);
  assert.equal(recovery.recover(scope, "resume_incomplete"), null);

  // Even a freshly written row cannot convert a ScopeLedgerPersistenceError into success
  okScopesRows.push({
    process_id: "proc-1",
    process_version: "00.00.001",
    status: "verified",
    generated_at_utc: "2026-08-29T00:02:00.000Z",
    resume_contract: contract,
  });
  assert.equal(
    recovery.recover(scope, "execution_error", new ScopeLedgerPersistenceError("fsync failed")),
    null,
  );
  // Genuine post-attempt durable row recovers cleanly on resume_incomplete
  assert.equal(recovery.recover(scope, "resume_incomplete")?.status, "verified");

  // Legacy attempt with null attempt_started_at_utc boundary must NOT clear via historical rows
  const legacyRecovery = createScopeMutationRecoveryService({
    paths: {
      okScopes: "okScopes",
      okProcesses: "okProcesses",
      scopeCheckpoints: "checkpoints",
      resumeContractsByScopeKey: new Map([["proc-1@00.00.001", contract]]),
    },
    adapter: {
      nowIso: () => "2026-08-29T00:05:00.000Z",
      asText: (v) => String(v ?? "").trim(),
      readJson: () => ({ status: "completed" }),
      readJsonLines: (filePath) => (filePath === "okScopes" ? okScopesRows : []),
      fileExists: () => true,
      resolveRepoPath: (v) => (typeof v === "string" ? v : null),
      repoRelative: (v) => v ?? "",
      appendJsonLine: () => undefined,
      getAttemptStartedAt: () => null,
    },
  });
  assert.equal(legacyRecovery.recover(scope, "resume_incomplete"), null);
});
