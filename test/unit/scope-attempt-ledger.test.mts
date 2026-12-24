import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createBatchContract,
  createBatchItemContract,
  runBoundedBatch,
  type BatchEvent,
} from "@tiangong-lca/cli/batch";

import {
  appendDurableJsonLine,
  createDurableAttemptLedgerAdapter,
  createSafeSiblingWriters,
  ScopeLedgerPersistenceError,
} from "../../src/lib/batch-orchestration/attempt-ledger-io.ts";
import { computeStateIntegrity } from "../../src/lib/batch-orchestration/scope-attempt-ledger-reducer.ts";
import {
  createScopeAttemptLedgerService,
  ScopeAttemptLedgerCorruptError,
} from "../../src/lib/batch-orchestration/scope-attempt-ledger.ts";
import { createScopeResumeContract } from "../../src/lib/batch-orchestration/scope-resume-contract.ts";

type JsonRecord = Record<string, unknown>;

function event(
  type: BatchEvent["type"],
  itemId: string,
  sequence: number,
  attempt = 1,
  source?: "execution_error" | "resume_incomplete",
): BatchEvent {
  return {
    sequence,
    timestamp_ms: sequence,
    type,
    item_id: itemId,
    attempt,
    ...(source ? { source } : {}),
  };
}

function attestedStateRow(
  itemContract: ReturnType<typeof createBatchItemContract>,
  attempts = 1,
  scopeResumeContract: ReturnType<typeof createScopeResumeContract> | null = null,
  startedAtUtc: string | null = "2026-08-29T00:00:00.000Z",
): JsonRecord {
  const integrity = computeStateIntegrity(
    new Map([
      [
        itemContract.item_id,
        {
          itemContract,
          attempts,
          scopeResumeContract,
          phase: "persisted" as const,
          recoverySource: null,
          startedAtUtc,
        },
      ],
    ]),
  );
  return {
    schema_version: 2,
    generated_at_utc: "2026-08-29T00:00:00.000Z",
    state: "attempted",
    item_contract: itemContract,
    attempts,
    scope_resume_contract: scopeResumeContract,
    attempt_started_at_utc: startedAtUtc,
    state_integrity: integrity,
  };
}

function makeMemoryLedger(
  stateRows: JsonRecord[] = [],
  eventRows: JsonRecord[] = [],
  policy: { requireScopeResumeContract?: boolean; singleAttemptMutation?: boolean } = {},
) {
  const files = new Map<string, JsonRecord[]>([
    ["state", [...stateRows]],
    ["events", [...eventRows]],
  ]);
  const service = createScopeAttemptLedgerService({
    paths: { state: "state", events: "events" },
    policy,
    adapter: {
      nowIso: () => "2026-08-29T00:00:00.000Z",
      readJsonLines: (filePath) => [...(files.get(filePath) ?? [])],
      appendJsonLine: (filePath, row) => files.set(filePath, [...(files.get(filePath) ?? []), row]),
      writeJsonLines: (filePath, rows) => files.set(filePath, [...rows]),
    },
  });
  return { files, service };
}

test("attempt state compacts 1,358 outage scopes without replay growth", () => {
  const { files, service } = makeMemoryLedger([], [], {
    requireScopeResumeContract: true,
    singleAttemptMutation: true,
  });
  const ids = Array.from({ length: 1_358 }, (_, index) => `scope-${index}`);
  for (const [index, itemId] of ids.entries()) {
    const itemContract = createBatchItemContract({
      item_id: itemId,
      content: { index },
      policy: { profile: "uslci" },
    });
    const scopeResumeContract = createScopeResumeContract({
      identityKey: itemId,
      content: { index },
      policy: { profile: "uslci" },
      executable: { cli: "0.1.3" },
    });
    service.record({
      event: event("attempt_started", itemId, index * 4 + 1),
      itemContract,
      scopeResumeContract,
    });
    service.record({
      event: event("attempt_failed", itemId, index * 4 + 2),
      itemContract,
      scopeResumeContract,
    });
    service.record({
      event: event("recovery_started", itemId, index * 4 + 3, 1, "execution_error"),
      itemContract,
      scopeResumeContract,
    });
    service.record({
      event: event("recovery_failed", itemId, index * 4 + 4, 1, "execution_error"),
      itemContract,
      scopeResumeContract,
    });
  }
  service.compact();
  assert.equal(files.get("state")?.length, 1_358);
  assert.equal(files.get("state")?.[0]?.schema_version, 2);
  assert.deepEqual(files.get("events"), []);
  assert.equal(service.loadResumeItems(new Set(ids)).length, 1_358);

  for (const [index, itemId] of ids.entries()) {
    const resume = service.loadResumeItems(new Set([itemId]))[0];
    service.record({
      event: event("item_resume_rejected", itemId, 6_000 + index),
      itemContract: {
        item_id: itemId,
        content_sha256: "changed-content",
        policy_sha256: "changed-policy",
      },
      scopeResumeContract: null,
    });
    assert.equal(resume.content_sha256 === "changed-content", false);
  }
  service.compact();
  assert.equal(files.get("state")?.length, 1_358);
  assert.deepEqual(files.get("events"), []);
});

test("successful attempt or valid readback recovery clears consumed attempt state", () => {
  const { service } = makeMemoryLedger();
  const contract = createBatchItemContract({ item_id: "scope-a", content: null, policy: null });
  service.record({ event: event("attempt_started", "scope-a", 1), itemContract: contract });
  service.record({ event: event("attempt_succeeded", "scope-a", 2), itemContract: contract });
  assert.deepEqual(service.loadResumeItems(new Set(["scope-a"])), []);
  service.record({ event: event("attempt_started", "scope-a", 3), itemContract: contract });
  service.record({ event: event("attempt_failed", "scope-a", 4), itemContract: contract });
  service.record({
    event: event("recovery_started", "scope-a", 5, 1, "execution_error"),
    itemContract: contract,
  });
  service.record({
    event: event("recovery_succeeded", "scope-a", 6, 1, "execution_error"),
    itemContract: contract,
  });
  assert.deepEqual(service.loadResumeItems(new Set(["scope-a"])), []);
});

test("crash mid-attempt or mid-recovery remains resumable and compactable with the real CLI batch engine", async () => {
  for (const crashPoint of ["running", "recovering"] as const) {
    const { files, service } = makeMemoryLedger([], [], {
      requireScopeResumeContract: true,
      singleAttemptMutation: true,
    });
    const resumeContract = createScopeResumeContract({
      identityKey: "scope-a",
      content: { v: 1 },
      policy: { profile: "bafu" },
      executable: { cli: "0.4.6" },
    });
    const batchContract = createBatchContract({
      identity: `crash-${crashPoint}`,
      content: { v: 1 },
      policy: { mode: "mutation" },
    });
    const itemContract = createBatchItemContract({
      item_id: "scope-a",
      content: { v: 1 },
      policy: { profile: "bafu" },
    });
    service.record({
      event: { sequence: 1, timestamp_ms: 1, type: "batch_started" },
      itemContract: null,
    });
    service.record({
      event: event("attempt_started", "scope-a", 2),
      itemContract,
      scopeResumeContract: resumeContract,
    });
    if (crashPoint === "recovering") {
      service.record({
        event: event("attempt_failed", "scope-a", 3),
        itemContract,
        scopeResumeContract: resumeContract,
      });
      service.record({
        event: event("recovery_started", "scope-a", 4, 1, "execution_error"),
        itemContract,
        scopeResumeContract: resumeContract,
      });
    }
    // Restart without prior compaction: CLI emits batch_started + recovery_started(resume_incomplete) + recovery_succeeded
    let executed = 0;
    const result = await runBoundedBatch({
      contract: batchContract,
      items: ["scope-a"],
      getItemIdentity: (item) => item,
      projectItemContent: () => ({ v: 1 }),
      projectItemPolicy: () => ({ profile: "bafu" }),
      mode: "mutation",
      maxConcurrency: 1,
      resume: { contract: batchContract, items: service.loadResumeItems(new Set(["scope-a"])) },
      eventSink: (evt) =>
        service.record({
          event: evt,
          itemContract: evt.item_id ? itemContract : null,
          scopeResumeContract: evt.item_id ? resumeContract : null,
        }),
      execute: () => {
        executed += 1;
        return "illegal-replay";
      },
      recoverMutation: ({ source }) => {
        assert.equal(source, "resume_incomplete");
        return { status: "recovered", value: "verified" };
      },
    });
    assert.equal(executed, 0);
    assert.equal(result.results_input_order[0]?.status, "recovered");
    service.compact();
    assert.deepEqual(service.loadResumeItems(new Set(["scope-a"])), []);
    assert.equal(files.get("state")?.[0]?.state, "compacted_empty");
  }
});

test("legacy schema_version=1 active state blocks replay and upgrades to v2 on compaction", () => {
  const contract = createBatchItemContract({ item_id: "scope-a", content: { v: 1 }, policy: null });
  const resumeContract = createScopeResumeContract({
    identityKey: "scope-a",
    content: { v: 1 },
    policy: { p: 1 },
    executable: { cli: "0.4.6" },
  });
  const { files, service } = makeMemoryLedger(
    [
      {
        schema_version: 1,
        generated_at_utc: "2026-08-29T00:00:00.000Z",
        state: "attempted",
        item_contract: contract,
        attempts: 1,
        scope_resume_contract: resumeContract,
      },
    ],
    [],
    { requireScopeResumeContract: true, singleAttemptMutation: true },
  );
  const loaded = service.loadResumeItems(new Set(["scope-a"]));
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0]?.item_id, "scope-a");
  service.compact();
  assert.equal(files.get("state")?.[0]?.schema_version, 2);
  assert.ok(files.get("state")?.[0]?.state_integrity);
});

test("corrupted attempt_started and mismatched terminal events fail closed without replay", async () => {
  const contract = createBatchItemContract({ item_id: "scope-a", content: { v: 1 }, policy: null });
  const otherContract = createBatchItemContract({
    item_id: "scope-a",
    content: { v: 2 },
    policy: null,
  });

  const { files: corruptStartFiles, service: corruptStart } = makeMemoryLedger(
    [],
    [
      {
        schema_version: 1,
        generated_at_utc: "2026-08-29T00:00:00.000Z",
        ...event("attempt_started", "scope-a", 1),
        item_contract: null,
      },
    ],
  );
  let executions = 0;
  await assert.rejects(async () => {
    const resumeItems = corruptStart.loadResumeItems(new Set(["scope-a"]));
    const batchContract = createBatchContract({
      identity: "corrupt-test",
      content: { v: 1 },
      policy: null,
    });
    await runBoundedBatch({
      contract: batchContract,
      items: ["scope-a"],
      getItemIdentity: (item) => item,
      projectItemContent: () => ({ v: 1 }),
      projectItemPolicy: () => null,
      mode: "mutation",
      maxConcurrency: 1,
      resume: { contract: batchContract, items: resumeItems },
      execute: () => {
        executions += 1;
        return "unsafe-replay";
      },
      recoverMutation: () => ({ status: "unresolved" as const }),
    });
  }, ScopeAttemptLedgerCorruptError);
  assert.equal(executions, 0);
  assert.throws(() => corruptStart.compact(), ScopeAttemptLedgerCorruptError);
  assert.equal(corruptStartFiles.get("events")?.length, 1);

  for (const badContract of [null, otherContract]) {
    const { files: badClearFiles, service: badClear } = makeMemoryLedger();
    badClear.record({ event: event("attempt_started", "scope-a", 1), itemContract: contract });
    badClear.record({ event: event("attempt_succeeded", "scope-a", 2), itemContract: badContract });
    assert.throws(
      () => badClear.loadResumeItems(new Set(["scope-a"])),
      ScopeAttemptLedgerCorruptError,
    );
    assert.throws(() => badClear.compact(), ScopeAttemptLedgerCorruptError);
    assert.equal(badClearFiles.get("events")?.length, 2);
  }

  const { service: badState } = makeMemoryLedger([
    { schema_version: 2, state: "attempted", item_contract: null, attempts: 1 },
  ]);
  assert.throws(
    () => badState.loadResumeItems(new Set(["scope-a"])),
    ScopeAttemptLedgerCorruptError,
  );
});

test("durable attempt ledger disk adapter rejects truncation, newline-only state, symlinks, substitution, sibling aliases, and barrier errors", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-durable-attempt-ledger-"));
  try {
    const stateFile = path.join(dir, "attempt-state.jsonl");
    const eventsFile = path.join(dir, "attempt-events.jsonl");
    const adapter = createDurableAttemptLedgerAdapter({
      nowIso: () => "2026-08-29T00:00:00.000Z",
      rootDir: dir,
      nonEmptyFiles: new Set([stateFile]),
    });
    const service = createScopeAttemptLedgerService({
      paths: { state: stateFile, events: eventsFile },
      adapter,
    });
    const contract = createBatchItemContract({ item_id: "scope-a", content: null, policy: null });
    service.record({ event: event("attempt_started", "scope-a", 1), itemContract: contract });
    service.compact();
    assert.equal(service.loadResumeItems(new Set(["scope-a"])).length, 1);
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes(".tmp")),
      [],
    );

    // Sibling writer and appendDurableJsonLine must reject symlink or hardlink aliasing a protected ledger file
    const protectedPaths = new Set([stateFile, eventsFile]);
    const siblings = createSafeSiblingWriters({ rootDir: dir, protectedPaths });
    const savedStateBytes = fs.readFileSync(stateFile, "utf8");
    if (process.platform !== "win32") {
      const siblingLink = path.join(dir, "resume.invalidated.jsonl");
      fs.symlinkSync(stateFile, siblingLink);
      assert.throws(() => siblings.writeJsonLines(siblingLink, []), ScopeAttemptLedgerCorruptError);
      assert.equal(fs.readFileSync(stateFile, "utf8"), savedStateBytes);

      const siblingHardlink = path.join(dir, "resume.hardlink.jsonl");
      fs.linkSync(stateFile, siblingHardlink);
      assert.throws(
        () => siblings.writeJsonLines(siblingHardlink, []),
        ScopeAttemptLedgerCorruptError,
      );
      assert.throws(
        () =>
          appendDurableJsonLine(siblingHardlink, { bad: true }, { rootDir: dir, protectedPaths }),
        ScopeAttemptLedgerCorruptError,
      );
      assert.equal(fs.readFileSync(stateFile, "utf8"), savedStateBytes);
    }

    // Session-retained identity check detects file substitution between load and compact
    const swappedFile = path.join(dir, "swapped-state.jsonl");
    fs.writeFileSync(swappedFile, savedStateBytes);
    fs.renameSync(swappedFile, stateFile);
    assert.throws(() => service.compact(), ScopeAttemptLedgerCorruptError);

    // Existing 0-byte or newline-only state file must fail closed
    for (const [name, content] of [
      ["zero-state.jsonl", ""],
      ["newline-state.jsonl", "\n"],
    ] as const) {
      const badStateFile = path.join(dir, name);
      fs.writeFileSync(badStateFile, content);
      const badAdapter = createDurableAttemptLedgerAdapter({
        nowIso: () => "2026-08-29T00:00:00.000Z",
        rootDir: dir,
        nonEmptyFiles: new Set([badStateFile]),
      });
      const badService = createScopeAttemptLedgerService({
        paths: { state: badStateFile, events: path.join(dir, `${name}.events.jsonl`) },
        adapter: badAdapter,
      });
      assert.throws(
        () => badService.loadResumeItems(new Set(["scope-a"])),
        ScopeAttemptLedgerCorruptError,
      );
    }

    // Truncated trailing line (no newline) must fail closed
    const truncDir = path.join(dir, "trunc");
    fs.mkdirSync(truncDir, { recursive: true });
    const truncEvents = path.join(truncDir, "events.jsonl");
    fs.writeFileSync(truncEvents, '{"type":"attempt_started"');
    const truncAdapter = createDurableAttemptLedgerAdapter({
      nowIso: () => "2026-08-29T00:00:00.000Z",
      rootDir: truncDir,
    });
    assert.throws(() => truncAdapter.readJsonLines(truncEvents), ScopeAttemptLedgerCorruptError);

    // Symlinked parent directory and dangling symlink file must fail closed (POSIX)
    if (process.platform !== "win32") {
      const freshAdapter = createDurableAttemptLedgerAdapter({
        nowIso: () => "2026-08-29T00:00:00.000Z",
        rootDir: dir,
      });
      const danglingState = path.join(dir, "dangling-state.jsonl");
      fs.symlinkSync(path.join(dir, "nonexistent-target.jsonl"), danglingState);
      const danglingService = createScopeAttemptLedgerService({
        paths: { state: danglingState, events: path.join(dir, "clean-events.jsonl") },
        adapter: freshAdapter,
      });
      assert.throws(
        () => danglingService.loadResumeItems(new Set(["scope-a"])),
        ScopeAttemptLedgerCorruptError,
      );

      const realTargetDir = path.join(dir, "real-ledger-dir");
      const linkedLedgerDir = path.join(dir, "linked-ledger-dir");
      fs.mkdirSync(realTargetDir, { recursive: true });
      fs.symlinkSync(realTargetDir, linkedLedgerDir);
      const linkedService = createScopeAttemptLedgerService({
        paths: {
          state: path.join(linkedLedgerDir, "attempt-state.jsonl"),
          events: path.join(linkedLedgerDir, "attempt-events.jsonl"),
        },
        adapter: freshAdapter,
      });
      assert.throws(
        () => linkedService.loadResumeItems(new Set(["scope-a"])),
        ScopeAttemptLedgerCorruptError,
      );
    }

    // Real TOCTOU file substitution between lstat and open must fail closed without writing
    const subFile = path.join(dir, "sub-events.jsonl");
    const decoyFile = path.join(dir, "decoy-events.jsonl");
    fs.writeFileSync(subFile, "");
    fs.writeFileSync(decoyFile, "");
    const origOpen = fs.openSync;
    let swapped = false;
    try {
      (fs as { openSync: typeof fs.openSync }).openSync = ((
        target: fs.PathLike,
        flags: fs.OpenMode,
        mode?: fs.Mode,
      ) => {
        if (!swapped && String(target) === subFile) {
          swapped = true;
          fs.renameSync(decoyFile, subFile);
        }
        return origOpen(target, flags, mode);
      }) as typeof fs.openSync;
      assert.throws(
        () => appendDurableJsonLine(subFile, { type: "attempt_started" }, { rootDir: dir }),
        ScopeAttemptLedgerCorruptError,
      );
    } finally {
      (fs as { openSync: typeof fs.openSync }).openSync = origOpen;
    }
    assert.equal(swapped, true);
    assert.equal(fs.readFileSync(subFile, "utf8"), "");

    // Simulated file fsync failure must throw ScopeLedgerPersistenceError and roll back unsynced bytes
    const syncFailFile = path.join(dir, "sync-fail.jsonl");
    fs.writeFileSync(syncFailFile, '{"existing":true}\n');
    const origFsync = fs.fsyncSync;
    const origFtruncate = fs.ftruncateSync;
    try {
      (fs as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = () => {
        throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
      };
      assert.throws(
        () => appendDurableJsonLine(syncFailFile, { unsynced: true }, { rootDir: dir }),
        ScopeLedgerPersistenceError,
      );
      // Also simulate Windows O_APPEND ftruncate EINVAL so rollback uses the verified O_WRONLY fallback handle.
      let truncateCalls = 0;
      (fs as { ftruncateSync: typeof fs.ftruncateSync }).ftruncateSync = (
        fd: number,
        len?: number,
      ) => {
        truncateCalls += 1;
        if (truncateCalls === 1) {
          throw Object.assign(new Error("simulated O_APPEND EINVAL"), { code: "EINVAL" });
        }
        return origFtruncate(fd, len);
      };
      assert.throws(
        () => appendDurableJsonLine(syncFailFile, { unsyncedFallback: true }, { rootDir: dir }),
        ScopeLedgerPersistenceError,
      );
      assert.equal(truncateCalls, 2);
    } finally {
      (fs as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = origFsync;
      (fs as { ftruncateSync: typeof fs.ftruncateSync }).ftruncateSync = origFtruncate;
    }
    assert.equal(fs.readFileSync(syncFailFile, "utf8"), '{"existing":true}\n');

    // Simulated POSIX directory fsync EPERM must propagate ScopeLedgerPersistenceError
    if (process.platform !== "win32") {
      const barrierFile = path.join(dir, "barrier-events.jsonl");
      let calls = 0;
      try {
        (fs as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = (fd: number) => {
          calls += 1;
          if (calls === 2) throw Object.assign(new Error("dir barrier EPERM"), { code: "EPERM" });
          return origFsync(fd);
        };
        assert.throws(
          () => appendDurableJsonLine(barrierFile, { type: "attempt_started" }, { rootDir: dir }),
          ScopeLedgerPersistenceError,
        );
        assert.equal(fs.existsSync(barrierFile), false);
      } finally {
        (fs as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = origFsync;
      }
    }

    // Write failure before rename must clean up temp file
    const failDir = path.join(dir, "rename-fail");
    fs.mkdirSync(failDir, { recursive: true });
    const badTarget = path.join(failDir, "attempt-state.jsonl");
    const restoreRename = fs.renameSync;
    try {
      (fs as { renameSync: typeof fs.renameSync }).renameSync = () => {
        throw new Error("simulated rename failure");
      };
      assert.throws(
        () =>
          createSafeSiblingWriters({ rootDir: failDir }).writeJsonLines(badTarget, [
            { state: "attempted" },
          ]),
        /simulated rename failure/u,
      );
    } finally {
      (fs as { renameSync: typeof fs.renameSync }).renameSync = restoreRename;
    }
    assert.deepEqual(
      fs.readdirSync(failDir).filter((name) => name.includes(".tmp")),
      [],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("contradictory sequences, single-attempt/contract policy, state truncation, and interrupted compaction are enforced", () => {
  const contractA = createBatchItemContract({
    item_id: "scope-a",
    content: { v: 1 },
    policy: null,
  });
  const contractB = createBatchItemContract({
    item_id: "scope-a",
    content: { v: 2 },
    policy: null,
  });
  const contractScopeB = createBatchItemContract({
    item_id: "scope-b",
    content: { v: 1 },
    policy: null,
  });
  const resumeA = createScopeResumeContract({
    identityKey: "scope-a",
    content: { v: 1 },
    policy: { p: 1 },
    executable: { cli: "0.4.6" },
  });
  const resumeA2 = createScopeResumeContract({
    identityKey: "scope-a",
    content: { v: 2 },
    policy: { p: 1 },
    executable: { cli: "0.4.6" },
  });

  // 1. Contradictory terminal & recovery phase sequences (Codex P1 #2 & #5)
  const { service: wrongAttemptSucceed } = makeMemoryLedger();
  wrongAttemptSucceed.record({
    event: event("attempt_started", "scope-a", 1, 1),
    itemContract: contractA,
  });
  wrongAttemptSucceed.record({
    event: event("attempt_succeeded", "scope-a", 2, 2),
    itemContract: contractA,
  });
  assert.throws(
    () => wrongAttemptSucceed.loadResumeItems(new Set(["scope-a"])),
    ScopeAttemptLedgerCorruptError,
  );

  const { service: succeedAfterFail } = makeMemoryLedger();
  succeedAfterFail.record({
    event: event("attempt_started", "scope-a", 1),
    itemContract: contractA,
  });
  succeedAfterFail.record({
    event: event("attempt_failed", "scope-a", 2),
    itemContract: contractA,
  });
  succeedAfterFail.record({
    event: event("attempt_succeeded", "scope-a", 3),
    itemContract: contractA,
  });
  assert.throws(
    () => succeedAfterFail.loadResumeItems(new Set(["scope-a"])),
    ScopeAttemptLedgerCorruptError,
  );

  // Direct recovery_succeeded without recovery_started must fail closed
  const { service: unstartedRecovery } = makeMemoryLedger();
  unstartedRecovery.record({
    event: event("attempt_started", "scope-a", 1),
    itemContract: contractA,
  });
  unstartedRecovery.record({
    event: event("recovery_succeeded", "scope-a", 2, 1, "execution_error"),
    itemContract: contractA,
  });
  assert.throws(
    () => unstartedRecovery.loadResumeItems(new Set(["scope-a"])),
    ScopeAttemptLedgerCorruptError,
  );

  // recovery_succeeded after recovery_failed (without new recovery_started) must fail closed
  const { service: succeedAfterRecFail } = makeMemoryLedger();
  succeedAfterRecFail.record({
    event: event("attempt_started", "scope-a", 1),
    itemContract: contractA,
  });
  succeedAfterRecFail.record({
    event: event("attempt_failed", "scope-a", 2),
    itemContract: contractA,
  });
  succeedAfterRecFail.record({
    event: event("recovery_started", "scope-a", 3, 1, "execution_error"),
    itemContract: contractA,
  });
  succeedAfterRecFail.record({
    event: event("recovery_failed", "scope-a", 4, 1, "execution_error"),
    itemContract: contractA,
  });
  succeedAfterRecFail.record({
    event: event("recovery_succeeded", "scope-a", 5, 1, "execution_error"),
    itemContract: contractA,
  });
  assert.throws(
    () => succeedAfterRecFail.loadResumeItems(new Set(["scope-a"])),
    ScopeAttemptLedgerCorruptError,
  );

  // item_resumed(succeeded) over an active attempted mutation must fail closed
  const { service: illegalResumed } = makeMemoryLedger();
  illegalResumed.record({ event: event("attempt_started", "scope-a", 1), itemContract: contractA });
  illegalResumed.record({
    event: {
      sequence: 2,
      timestamp_ms: 2,
      type: "item_resumed",
      item_id: "scope-a",
      status: "succeeded",
    },
    itemContract: contractA,
  });
  assert.throws(
    () => illegalResumed.loadResumeItems(new Set(["scope-a"])),
    ScopeAttemptLedgerCorruptError,
  );

  // resume_incomplete without batch_started boundary or overlapping active recovery must fail closed (Codex R3 #5)
  const { service: resumeWithoutRestart } = makeMemoryLedger();
  resumeWithoutRestart.record({
    event: event("attempt_started", "scope-a", 1),
    itemContract: contractA,
  });
  resumeWithoutRestart.record({
    event: event("recovery_started", "scope-a", 2, 1, "resume_incomplete"),
    itemContract: contractA,
  });
  assert.throws(
    () => resumeWithoutRestart.loadResumeItems(new Set(["scope-a"])),
    ScopeAttemptLedgerCorruptError,
  );

  const { service: overlappingRecovery } = makeMemoryLedger();
  overlappingRecovery.record({
    event: event("attempt_started", "scope-a", 1),
    itemContract: contractA,
  });
  overlappingRecovery.record({
    event: event("attempt_failed", "scope-a", 2),
    itemContract: contractA,
  });
  overlappingRecovery.record({
    event: event("recovery_started", "scope-a", 3, 1, "execution_error"),
    itemContract: contractA,
  });
  overlappingRecovery.record({
    event: event("recovery_started", "scope-a", 4, 1, "resume_incomplete"),
    itemContract: contractA,
  });
  assert.throws(
    () => overlappingRecovery.loadResumeItems(new Set(["scope-a"])),
    ScopeAttemptLedgerCorruptError,
  );

  // 2. Strict mutation policy rejects missing scope contract, initial attempt != 1, and second attempt_started (P1 #8)
  const { service: strictPolicyMissingContract } = makeMemoryLedger([], [], {
    requireScopeResumeContract: true,
    singleAttemptMutation: true,
  });
  strictPolicyMissingContract.record({
    event: event("attempt_started", "scope-a", 1, 1),
    itemContract: contractA,
    scopeResumeContract: null,
  });
  assert.throws(
    () => strictPolicyMissingContract.loadResumeItems(new Set(["scope-a"])),
    ScopeAttemptLedgerCorruptError,
  );

  const { service: strictPolicyAttempt9 } = makeMemoryLedger([], [], {
    requireScopeResumeContract: true,
    singleAttemptMutation: true,
  });
  strictPolicyAttempt9.record({
    event: event("attempt_started", "scope-a", 1, 9),
    itemContract: contractA,
    scopeResumeContract: resumeA,
  });
  assert.throws(
    () => strictPolicyAttempt9.loadResumeItems(new Set(["scope-a"])),
    ScopeAttemptLedgerCorruptError,
  );

  const { service: strictPolicyRetry } = makeMemoryLedger([], [], {
    requireScopeResumeContract: true,
    singleAttemptMutation: true,
  });
  strictPolicyRetry.record({
    event: event("attempt_started", "scope-a", 1, 1),
    itemContract: contractA,
    scopeResumeContract: resumeA,
  });
  strictPolicyRetry.record({
    event: event("attempt_failed", "scope-a", 2, 1),
    itemContract: contractA,
    scopeResumeContract: resumeA,
  });
  strictPolicyRetry.record({
    event: event("attempt_started", "scope-a", 3, 2),
    itemContract: contractA,
    scopeResumeContract: resumeA,
  });
  assert.throws(
    () => strictPolicyRetry.loadResumeItems(new Set(["scope-a"])),
    ScopeAttemptLedgerCorruptError,
  );

  // 3. Complete-row truncation during interrupted compaction and finalized state (Codex P1 #3)
  const { files: truncFiles, service: truncLedger } = makeMemoryLedger();
  truncLedger.record({ event: event("attempt_started", "scope-a", 1), itemContract: contractA });
  truncLedger.record({
    event: event("attempt_started", "scope-b", 2),
    itemContract: contractScopeB,
  });
  let failClear = true;
  const truncService = createScopeAttemptLedgerService({
    paths: { state: "state", events: "events" },
    adapter: {
      nowIso: () => "2026-08-29T00:00:00.000Z",
      readJsonLines: (filePath) => [...(truncFiles.get(filePath) ?? [])],
      appendJsonLine: (filePath, row) =>
        truncFiles.set(filePath, [...(truncFiles.get(filePath) ?? []), row]),
      writeJsonLines: (filePath, rows) => {
        if (filePath === "events" && failClear) throw new Error("crash before clear");
        truncFiles.set(filePath, [...rows]);
      },
    },
  });
  assert.throws(() => truncService.compact(), /crash before clear/u);
  const fullCheckpoint = [...(truncFiles.get("state") ?? [])];
  truncFiles.set("state", [fullCheckpoint[0]]);
  assert.throws(
    () => truncService.loadResumeItems(new Set(["scope-a", "scope-b"])),
    ScopeAttemptLedgerCorruptError,
  );
  const row0NoPrefix = { ...fullCheckpoint[0] };
  delete row0NoPrefix.compacted_prefix;
  truncFiles.set("state", [row0NoPrefix, fullCheckpoint[1]]);
  assert.throws(
    () => truncService.loadResumeItems(new Set(["scope-a", "scope-b"])),
    ScopeAttemptLedgerCorruptError,
  );
  truncFiles.set("state", fullCheckpoint);
  failClear = false;
  truncService.compact();
  const finalizedRows = [...(truncFiles.get("state") ?? [])];
  truncFiles.set("state", [finalizedRows[0]]);
  assert.throws(
    () => truncService.loadResumeItems(new Set(["scope-a", "scope-b"])),
    ScopeAttemptLedgerCorruptError,
  );

  // 4. Scope resume contract full validation & terminal drift (P2 #7)
  const { service: driftingResumeClear } = makeMemoryLedger();
  driftingResumeClear.record({
    event: event("attempt_started", "scope-a", 1),
    itemContract: contractA,
    scopeResumeContract: resumeA,
  });
  driftingResumeClear.record({
    event: event("attempt_failed", "scope-a", 2),
    itemContract: contractA,
    scopeResumeContract: resumeA,
  });
  driftingResumeClear.record({
    event: event("recovery_started", "scope-a", 3, 1, "execution_error"),
    itemContract: contractA,
    scopeResumeContract: resumeA,
  });
  driftingResumeClear.record({
    event: event("recovery_succeeded", "scope-a", 4, 1, "execution_error"),
    itemContract: contractA,
    scopeResumeContract: resumeA2,
  });
  assert.throws(
    () => driftingResumeClear.loadResumeItems(new Set(["scope-a"])),
    ScopeAttemptLedgerCorruptError,
  );

  // 5. Interrupted compaction BEFORE and AFTER event clear (active + empty)
  const interruptFiles = new Map<string, JsonRecord[]>([
    ["state", [attestedStateRow(contractA, 1)]],
    ["events", []],
  ]);
  let failStep: "events" | "finalize" | null = "events";
  let stateWriteCount = 0;
  const interrupted = createScopeAttemptLedgerService({
    paths: { state: "state", events: "events" },
    adapter: {
      nowIso: () => "2026-08-29T00:00:00.000Z",
      readJsonLines: (filePath) => [...(interruptFiles.get(filePath) ?? [])],
      appendJsonLine: (filePath, row) =>
        interruptFiles.set(filePath, [...(interruptFiles.get(filePath) ?? []), row]),
      writeJsonLines: (filePath, rows) => {
        if (filePath === "events" && failStep === "events") throw new Error("crash before clear");
        if (filePath === "state") {
          stateWriteCount += 1;
          if (failStep === "finalize" && stateWriteCount === 2)
            throw new Error("crash after clear");
        }
        interruptFiles.set(filePath, [...rows]);
      },
    },
  });
  interrupted.record({
    event: event("recovery_started", "scope-a", 1, 1, "resume_incomplete"),
    itemContract: contractA,
  });
  interrupted.record({
    event: event("recovery_succeeded", "scope-a", 2, 1, "resume_incomplete"),
    itemContract: contractA,
  });
  interrupted.record({ event: event("attempt_started", "scope-a", 3), itemContract: contractB });
  assert.throws(() => interrupted.compact(), /crash before clear/u);
  // Damaged/truncated events prefix must fail closed instead of replaying from offset 0 (Codex R3 #4)
  const savedEvents = [...(interruptFiles.get("events") ?? [])];
  interruptFiles.set("events", savedEvents.slice(0, 2));
  assert.throws(
    () => interrupted.loadResumeItems(new Set(["scope-a"])),
    ScopeAttemptLedgerCorruptError,
  );
  interruptFiles.set("events", savedEvents);
  assert.equal(
    interrupted.loadResumeItems(new Set(["scope-a"]))[0]?.content_sha256,
    contractB.content_sha256,
  );
  failStep = "finalize";
  stateWriteCount = 0;
  assert.throws(() => interrupted.compact(), /crash after clear/u);
  assert.deepEqual(interruptFiles.get("events"), []);
  assert.equal(
    interrupted.loadResumeItems(new Set(["scope-a"]))[0]?.content_sha256,
    contractB.content_sha256,
  );
  failStep = null;
  interrupted.compact();
  assert.equal("compacted_prefix" in (interruptFiles.get("state")?.[0] ?? {}), false);
});
