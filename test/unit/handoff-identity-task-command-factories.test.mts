import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createCommitHandoffCommands } from "../../src/commands/commit-handoff.ts";
import { createIdentityDecisionTaskCommands } from "../../src/commands/identity-decision-task.ts";
import { profileFor } from "../../src/lib/import-curation/internal/profiles-config.ts";
import { createQualifiedRetainedLegacyCliStub } from "../fixtures/retained-cli-stub.ts";
import {
  authorizedProfileOptions,
  taskAuthorizationFixture,
} from "../fixtures/task-authorizations.ts";
import { validateTaskAuthorization } from "../../src/lib/task-authorization.ts";
import { parseArgs, parseScalar } from "../../src/lib/foundry-args.ts";
import { createFoundryRuntimeUtils } from "../../src/lib/foundry-runtime-utils.ts";
import { createFoundryCommandSpec } from "../../src/lib/foundry-command-spec.ts";
import { sha256Json } from "../../src/lib/identity-preflight-proof.ts";
import { validateNativeDraftCloseout } from "../../src/lib/finalize-owners/native-draft-closeout.ts";

type JsonObject = Record<string, unknown>;

interface HandoffReport extends JsonObject {
  status: string;
  final_rows_artifact: { path: string; bytes: number; sha256: string } | null;
  blockers: JsonObject[];
  commands: {
    commit: CommandSpec | null;
    post_write_verify: CommandSpec | null;
  };
  files: Record<string, unknown> & { report?: string };
}

interface CommandSpec extends JsonObject {
  schema: string;
  executable: string;
  argv: string[];
  display: string;
  sha256: string;
  binding: {
    artifacts: Array<{ role: string; path: string; bytes: number; sha256: string }>;
  };
}

interface IdentityTaskReport extends JsonObject {
  status: string;
  counts: Record<string, number>;
  identity_action_items: JsonObject[];
  context_bundle: JsonObject & { sha256: string };
  files: Record<string, string>;
}

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "..", "..");
const fixedNow = "2026-08-25T11:00:00.000Z";

function asText(value: unknown): string {
  return value === null || value === undefined ? "" : String(value).trim();
}

function ensureArray<T>(value: T | T[] | null | undefined): T[] {
  if (Array.isArray(value)) return value;
  return value === null || value === undefined ? [] : [value];
}

function writeText(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text);
}

function writeJson(filePath: string, value: unknown): void {
  writeText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function writeJsonLines(filePath: string, rows: unknown[]): void {
  writeText(
    filePath,
    rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""),
  );
}

function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function withTempRoot(name: string, run: (root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `foundry-${name}-`));
  try {
    run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function resolveFrom(root: string, value: unknown): string | null {
  const text = asText(value);
  if (!text) return null;
  return path.isAbsolute(text) ? path.resolve(text) : path.resolve(root, text);
}

function relativeTo(root: string, filePath: string): string {
  return path.relative(root, filePath).split(path.sep).join("/");
}

function withoutAccountEnvironment<T>(run: () => T): T {
  const keys = [
    "FOUNDRY_TARGET_USER_ID",
    "FOUNDRY_VERIFIED_PROJECT_REF",
    "FOUNDRY_VERIFIED_USER_ID",
    "FOUNDRY_ACCOUNT_MODE",
  ] as const;
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  try {
    return run();
  } finally {
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function handoffHarness(
  root: string,
  onArtifactRead: () => void = () => {},
  executionEnvironment: NodeJS.ProcessEnv = process.env,
) {
  const traceCoverageCalls: unknown[] = [];
  const retainedCliBin = createQualifiedRetainedLegacyCliStub(path.join(root, "retained-cli"));
  const effectiveEnv = new Proxy(executionEnvironment, {
    get(target, prop, receiver) {
      if (prop === "TIANGONG_LCA_CLI_BIN" && target.TIANGONG_LCA_CLI_BIN === undefined) {
        return retainedCliBin;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const resolveRepoPath = (value: unknown) => resolveFrom(root, value);
  const commands = createCommitHandoffCommands({
    executionEnvironment: effectiveEnv,
    appendOption(args: string[], name: string, value: unknown) {
      const text = asText(value);
      if (text) args.push(name, text);
    },
    asText,
    countJsonLinesFile(filePath: string) {
      const text = fs.readFileSync(filePath, "utf8").trim();
      return text ? text.split(/\r?\n/u).length : 0;
    },
    fileExists(filePath: string | null) {
      return Boolean(filePath && fs.existsSync(filePath));
    },
    fullContextProofCheck() {
      return { required: true, blockers: [] };
    },
    nowIso: () => fixedNow,
    profileFor,
    readJsonArtifactOption(value: unknown) {
      onArtifactRead();
      const artifactPath = resolveRepoPath(value);
      if (!artifactPath || !fs.existsSync(artifactPath)) return null;
      return { path: artifactPath, value: JSON.parse(fs.readFileSync(artifactPath, "utf8")) };
    },
    repoRelativePath(filePath: string) {
      return relativeTo(root, filePath);
    },
    repoRoot: root,
    resolveRepoPath,
    resolveTiangongLcaCliCommand() {
      return { command: process.execPath, args: [retainedCliBin] };
    },
    resolveTiangongLcaCliBin() {
      return "/unused/tiangong-lca";
    },
    shellQuote(value: unknown) {
      return JSON.stringify(String(value));
    },
    validateTraceQueueCoverageForRows(input: unknown) {
      traceCoverageCalls.push(input);
    },
    writeJson,
  });
  return { commands, traceCoverageCalls, retainedCliBin };
}

function syncFixtureRowsArtifact(root: string, rows: string): void {
  const bytes = fs.readFileSync(rows);
  const artifact = {
    path: relativeTo(root, rows),
    bytes: bytes.byteLength,
    sha256: sha256(bytes),
  };
  for (const relPath of ["scope/finalize.json", "scope/mutation.json"]) {
    const filePath = path.join(root, relPath);
    if (!fs.existsSync(filePath)) continue;
    const doc = JSON.parse(fs.readFileSync(filePath, "utf8")) as JsonObject;
    doc.final_rows_artifact = artifact;
    writeJson(filePath, doc);
  }
}

function writeHandoffFixture(
  root: string,
  overrides: { datasetType?: string; targetUserId?: string } = {},
): { finalize: string; rows: string; rowsText: string } {
  const datasetType = overrides.datasetType ?? "process";
  const targetUserId = overrides.targetUserId ?? "owner-1";
  const rows = path.join(root, "scope/final-rows.jsonl");
  const rowsText = `${JSON.stringify({ processDataSet: { id: "process-1" } })}\n`;
  writeText(rows, rowsText);
  const finalRowsArtifact = {
    path: relativeTo(root, rows),
    bytes: Buffer.byteLength(rowsText),
    sha256: sha256(rowsText),
  };
  writeJson(path.join(root, "scope/mutation.json"), {
    status: "ready_for_remote_write",
    profile: "generic",
    target_user_id: targetUserId,
    final_rows_artifact: finalRowsArtifact,
    counts: {
      write_candidates: 1,
      unresolved_trace_entries: 0,
      source_exchange_completeness_entries: 0,
      source_reference_rewrites: 0,
    },
    files: {},
  });
  const finalize = path.join(root, "scope/finalize.json");
  writeJson(finalize, {
    status: "ready_for_remote_write",
    dataset_type: datasetType,
    profile: "generic",
    target_user_id: targetUserId,
    final_rows_artifact: finalRowsArtifact,
    counts: { location_audit_blockers: 0, write_candidates: 1 },
    files: {
      final_rows: relativeTo(root, rows),
      mutation_manifest: "scope/mutation.json",
    },
  });
  return { finalize: relativeTo(root, finalize), rows, rowsText };
}

test("handoff rejects ambiguous or unsupported execution-contract selection before artifact reads", () => {
  withTempRoot("handoff-contract-selection", (root) => {
    const { commands } = handoffHarness(root, () => {
      assert.fail("Invalid contract selection must be rejected before artifact reads.");
    });
    const malformed = [
      ["--execution-contract", "missing.json"],
      ["--execution-contract-file"],
      ["--execution-contract-file", "true"],
      ["--execution-contract-file", "false"],
      ["--execution-contract-file", "123"],
      ["--execution-contract-file", " "],
      ["--execution-contract-file", "a.json", "--execution-contract-file", "b.json"],
      ["--execution-contract-file", "a.json", "--execution-contract", "b.json"],
      ["--execution-contract-mode", "insert"],
    ];
    for (const argv of malformed) {
      assert.throws(
        () => commands.runDatasetCommitHandoffPlan({ ...parseArgs(argv), outDir: "handoff" }),
        /execution-contract-file/u,
        argv.join(" "),
      );
      assert.equal(fs.existsSync(path.join(root, "handoff")), false);
    }
  });
});

test("explicit native insert handoff binds each supported payload and contract without legacy fallback", () => {
  for (const type of ["flow", "process", "source"]) {
    withTempRoot(`native-${type}-handoff`, (root) => {
      const fixture = writeHandoffFixture(root, { datasetType: type });
      const id = "11111111-1111-4111-8111-111111111111";
      const version = "00.00.001";
      const payload = {
        [`${type}DataSet`]: {
          [`${type}Information`]: { dataSetInformation: { "common:UUID": id } },
          ...(type === "flow"
            ? { modellingAndValidation: { LCIMethod: { typeOfDataSet: "Product flow" } } }
            : {}),
          administrativeInformation: {
            publicationAndOwnership: { "common:dataSetVersion": version },
          },
        },
      };
      writeJsonLines(fixture.rows, [payload]);
      syncFixtureRowsArtifact(root, fixture.rows);
      const contract = path.join(root, "insert-contract.json");
      writeJson(contract, {
        schema_version: "dataset-save-draft-execution-contract.v1",
        execution_id: `insert-${type}`,
        project_ref: "abcdefghijklmnopqrst",
        target_mode: "owner_draft",
        owner: { user_id: "owner-1", email: "synthetic@example.invalid", state_code: 0 },
        actions: [
          {
            action_id: "create-one",
            desired_sha256: sha256Json(payload),
            expected_operation: "insert",
            table: type === "process" ? "processes" : `${type}s`,
            id,
            version,
            before_sha256: null,
            dependency_action_ids: [],
          },
        ],
      });
      const contractValue = JSON.parse(fs.readFileSync(contract, "utf8")) as {
        schema_version: string;
        project_ref: string;
        owner: { user_id: string; state_code: number };
        actions: Array<Record<string, unknown>>;
      };
      const { commands } = handoffHarness(root, () => {}, {
        FOUNDRY_VERIFIED_PROJECT_REF: "abcdefghijklmnopqrst",
        FOUNDRY_VERIFIED_USER_ID: "owner-1",
      });
      const report = commands.runDatasetCommitHandoffPlan({
        finalizeReport: fixture.finalize,
        type,
        executionContractFile: contract,
        outDir: "native-handoff",
      }) as HandoffReport;
      assert.equal(report.status, "ready_for_explicit_commit");
      const argv = report.commands.commit!.argv;
      assert.deepEqual(argv.slice(0, 5), [
        path.join(root, "retained-cli/node_modules/@tiangong-lca/cli/bin/tiangong-lca.js"),
        "dataset",
        "save-draft",
        "--type",
        type,
      ]);
      assert.equal(argv[argv.indexOf("--execution-contract") + 1], contract);
      assert.equal(argv.includes("--target-user-id"), false);
      for (const spec of [report.commands.commit, report.commands.post_write_verify]) {
        assert.ok(
          spec!.binding.artifacts.some(
            (a) =>
              a.role === "execution_contract" && a.sha256 === sha256(fs.readFileSync(contract)),
          ),
        );
      }
      const nativeReport = {
        schema_version: 2,
        mode: "commit",
        commit: true,
        status: "completed",
        requested_type: type,
        input_path: fixture.rows,
        counts: {
          selected: 1,
          executed: 1,
          attempts_consumed: 1,
          failed: 0,
          unknown: 0,
          blocked: 0,
        },
        execution_contract: {
          path: contract,
          sha256: sha256Json(contractValue),
          execution_id: `insert-${type}`,
          target_mode: "owner_draft",
        },
        rows: [
          {
            index: 0,
            type,
            table: type === "process" ? "processes" : `${type}s`,
            id,
            version,
            action_id: "create-one",
            desired_sha256: sha256Json(payload),
            status: "executed",
            operation: "insert",
            attempt_consumed: true,
            replayed: false,
            readback: "desired_exact",
          },
        ],
      };
      const validateNative = (value: unknown) =>
        validateNativeDraftCloseout({
          handoff: report,
          report: value as JsonObject,
          rowsFile: fixture.rows,
          datasetType: type,
          targetUserId: "owner-1",
          stateCode: "0",
          expectedRows: 1,
          resolveFile: (v) => resolveFrom(root, v),
          relativePath: (file) => relativeTo(root, file),
        });
      assert.equal(validateNative(nativeReport), true);
      const equivalentHandoff = structuredClone(report);
      for (const key of ["commit", "post_write_verify"] as const) {
        const source = report.commands[key]!;
        const equivalent = createFoundryCommandSpec({
          executable: source.executable,
          argv: source.argv,
          binding: {
            artifacts: source.binding.artifacts.map((fact) => {
              const file = path.resolve(root, fact.path);
              return {
                ...fact,
                path: `${path.dirname(file)}${path.sep}.${path.sep}${path.basename(file)}`,
              };
            }),
          },
        });
        (equivalentHandoff.commands as Record<string, unknown>)[key] = equivalent;
      }
      const runtime = createFoundryRuntimeUtils({ repoRoot: root, parseScalar });
      assert.equal(
        validateNativeDraftCloseout({
          handoff: equivalentHandoff,
          report: nativeReport,
          rowsFile: fixture.rows,
          datasetType: type,
          targetUserId: "owner-1",
          stateCode: "0",
          expectedRows: 1,
          resolveFile: runtime.resolveRepoPath,
          relativePath: runtime.repoRelativePath,
        }),
        true,
        "equivalent absolute artifact paths must resolve before native evidence comparison",
      );

      const invalidReports: Array<(value: typeof nativeReport) => void> = [
        (value) => {
          value.schema_version = 1;
        },
        (value) => {
          value.status = "completed_with_unknowns";
        },
        (value) => {
          value.counts.unknown = 1;
        },
        (value) => {
          value.counts.blocked = 1;
        },
        (value) => {
          value.counts.attempts_consumed = 0;
        },
        (value) => {
          value.execution_contract.sha256 = sha256(fs.readFileSync(contract));
        },
        (value) => {
          value.execution_contract.execution_id = "other-execution";
        },
        (value) => {
          value.execution_contract.path = "another-contract.json";
        },
        (value) => {
          value.rows[0].action_id = "another-action";
        },
        (value) => {
          value.rows[0].operation = "save_draft";
        },
        (value) => {
          value.rows[0].readback = "not_performed";
        },
        (value) => {
          value.rows[0].replayed = true;
        },
      ];
      for (const mutate of invalidReports) {
        const value = structuredClone(nativeReport);
        mutate(value);
        assert.throws(() => validateNative(value));
      }
      const recorded = fs.readFileSync(
        path.join(root, "native-handoff/dataset-commit-handoff-plan.json"),
      );
      assert.throws(
        () =>
          commands.runDatasetCommitHandoffPlan({
            finalizeReport: fixture.finalize,
            type,
            executionContractFile: contract,
            outDir: "native-handoff",
          }),
        /fresh handoff output directory/u,
      );
      assert.deepEqual(
        fs.readFileSync(path.join(root, "native-handoff/dataset-commit-handoff-plan.json")),
        recorded,
      );
      const rawPayloadContract = structuredClone(contractValue);
      rawPayloadContract.actions[0].desired_sha256 = sha256(JSON.stringify(payload, null, 2));
      const wrongDigestFile = path.join(root, "raw-payload-digest.json");
      writeJson(wrongDigestFile, rawPayloadContract);
      assert.throws(
        () =>
          commands.runDatasetCommitHandoffPlan({
            finalizeReport: fixture.finalize,
            type,
            executionContractFile: wrongDigestFile,
            outDir: "raw-digest-output",
          }),
        /desired_sha256.*canonical.*payload.*raw file bytes/u,
      );
      assert.equal(fs.existsSync(path.join(root, "raw-digest-output")), false);
      const invalid: Array<(value: typeof contractValue) => void> = [
        (value) => {
          value.schema_version = "unknown";
        },
        (value) => {
          value.project_ref = "wrong-project";
        },
        (value) => {
          value.owner.user_id = "wrong-owner";
        },
        (value) => {
          value.owner.state_code = 100;
        },
        (value) => {
          value.actions[0].expected_operation = "save_draft";
        },
        (value) => {
          value.actions[0].before_sha256 = "a".repeat(64);
        },
        (value) => {
          value.actions[0].id = "wrong-id";
        },
        (value) => {
          value.actions[0].version = "00.00.002";
        },
        (value) => {
          value.actions[0].desired_sha256 = "a".repeat(64);
        },
        (value) => {
          value.actions[0].dependency_action_ids = ["unselected-action"];
        },
        (value) => {
          value.actions.push(value.actions[0]);
        },
      ];
      for (const [index, mutate] of invalid.entries()) {
        const value = structuredClone(contractValue);
        mutate(value);
        const file = path.join(root, `invalid-${index}.json`);
        writeJson(file, value);
        const output = `invalid-output-${index}`;
        assert.throws(
          () =>
            commands.runDatasetCommitHandoffPlan({
              finalizeReport: fixture.finalize,
              type,
              executionContractFile: file,
              outDir: output,
            }),
          /execution-contract-file/u,
        );
        assert.equal(fs.existsSync(path.join(root, output)), false);
      }
    });
  }
});

function draftPayloadFor(type: string, id: string, version: string, note: string): JsonObject {
  return {
    [`${type}DataSet`]: {
      [`${type}Information`]: {
        dataSetInformation: { "common:UUID": id, "common:generalComment": note },
      },
      ...(type === "flow"
        ? { modellingAndValidation: { LCIMethod: { typeOfDataSet: "Product flow" } } }
        : {}),
      administrativeInformation: {
        publicationAndOwnership: { "common:dataSetVersion": version },
      },
    },
  };
}

function draftActionFor(
  actionId: string,
  payload: JsonObject,
  table: string,
  id: string,
  version: string,
  operation: string,
  beforeSha256: string | null,
  dependencyActionIds: string[] = [],
): JsonObject {
  return {
    action_id: actionId,
    desired_sha256: sha256Json(payload),
    expected_operation: operation,
    table,
    id,
    version,
    before_sha256: beforeSha256,
    dependency_action_ids: dependencyActionIds,
  };
}

function draftContractFor(
  executionId: string,
  actions: JsonObject[],
): JsonObject & { actions: JsonObject[] } {
  return {
    schema_version: "dataset-save-draft-execution-contract.v1",
    execution_id: executionId,
    project_ref: "abcdefghijklmnopqrst",
    target_mode: "owner_draft",
    owner: { user_id: "owner-1", email: "owner@example.invalid", state_code: 0 },
    actions,
  };
}

test("explicit native draft handoff binds a save_draft update and preserves the exact CLI action projection", () => {
  for (const type of ["process", "source"]) {
    withTempRoot(`native-save-draft-${type}`, (root) => {
      const fixture = writeHandoffFixture(root, { datasetType: type });
      const id = "22222222-2222-4222-8222-222222222222";
      const version = "01.01.000";
      const table = type === "process" ? "processes" : `${type}s`;
      const beforePayload = draftPayloadFor(type, id, version, "before");
      const payload = draftPayloadFor(type, id, version, "after");
      const beforeSha256 = sha256Json(beforePayload);
      assert.notEqual(beforeSha256, sha256Json(payload));
      writeJsonLines(fixture.rows, [payload]);
      syncFixtureRowsArtifact(root, fixture.rows);
      const contractBytes = draftContractFor(`save-draft-${type}`, [
        draftActionFor("update-one", payload, table, id, version, "save_draft", beforeSha256),
      ]);
      const contract = path.join(root, "save-draft-contract.json");
      writeJson(contract, contractBytes);
      const { commands } = handoffHarness(root, () => {}, {
        FOUNDRY_VERIFIED_PROJECT_REF: "abcdefghijklmnopqrst",
        FOUNDRY_VERIFIED_USER_ID: "owner-1",
      });
      const report = commands.runDatasetCommitHandoffPlan({
        finalizeReport: fixture.finalize,
        type,
        executionContractFile: contract,
        outDir: "native-handoff",
      }) as HandoffReport;
      assert.equal(report.status, "ready_for_explicit_commit");
      const binding = report.execution_contract as JsonObject;
      assert.equal(binding.operation, "save_draft");
      assert.equal(binding.execution_id, `save-draft-${type}`);
      assert.equal(binding.project_ref, "abcdefghijklmnopqrst");
      // The canonical digest proves the projection is exactly the CLI's fixed eight-key action
      // shape under the same canonical JSON hashing, so payload, identity and order are unchanged.
      assert.equal(binding.canonical_sha256, sha256Json(contractBytes));
      assert.equal(report.final_rows_artifact?.sha256, sha256(fs.readFileSync(fixture.rows)));
      const argv = report.commands.commit!.argv;
      assert.deepEqual(argv.slice(0, 5), [
        path.join(root, "retained-cli/node_modules/@tiangong-lca/cli/bin/tiangong-lca.js"),
        "dataset",
        "save-draft",
        "--type",
        type,
      ]);
      assert.equal(argv[argv.indexOf("--execution-contract") + 1], contract);
      for (const spec of [report.commands.commit, report.commands.post_write_verify]) {
        assert.ok(
          spec!.binding.artifacts.some(
            (artifact) =>
              artifact.role === "execution_contract" &&
              artifact.sha256 === sha256(fs.readFileSync(contract)),
          ),
        );
      }
      const nativeReport = {
        schema_version: 2,
        mode: "commit",
        commit: true,
        status: "completed",
        requested_type: type,
        input_path: fixture.rows,
        counts: {
          selected: 1,
          executed: 1,
          attempts_consumed: 1,
          failed: 0,
          unknown: 0,
          blocked: 0,
        },
        execution_contract: {
          path: contract,
          sha256: sha256Json(contractBytes),
          execution_id: `save-draft-${type}`,
          target_mode: "owner_draft",
        },
        rows: [
          {
            index: 0,
            type,
            table,
            id,
            version,
            action_id: "update-one",
            desired_sha256: sha256Json(payload),
            status: "executed",
            operation: "save_draft",
            attempt_consumed: true,
            replayed: false,
            readback: "desired_exact",
          },
        ],
      };
      const validateNative = (value: unknown) =>
        validateNativeDraftCloseout({
          handoff: report,
          report: value as JsonObject,
          rowsFile: fixture.rows,
          datasetType: type,
          targetUserId: "owner-1",
          stateCode: "0",
          expectedRows: 1,
          resolveFile: (v) => resolveFrom(root, v),
          relativePath: (file) => relativeTo(root, file),
        });
      assert.equal(validateNative(nativeReport), true);
      const wrongOperation = structuredClone(nativeReport);
      wrongOperation.rows[0].operation = "insert";
      assert.throws(() => validateNative(wrongOperation), Error, "report operation must match");
      const recovered = structuredClone(nativeReport);
      recovered.rows[0].operation = "recovered_exact_readback";
      assert.equal(validateNative(recovered), true);
    });
  }
});

test("explicit native draft handoff derives mixed insert/save_draft metadata from the hashed contract", () => {
  const type = "process";
  withTempRoot("native-mixed-draft-handoff", (root) => {
    const fixture = writeHandoffFixture(root);
    const insertId = "33333333-3333-4333-8333-333333333333";
    const updateId = "44444444-4444-4444-8444-444444444444";
    const version = "00.00.001";
    const insertPayload = draftPayloadFor(type, insertId, version, "create");
    const beforePayload = draftPayloadFor(type, updateId, version, "before");
    const updatePayload = draftPayloadFor(type, updateId, version, "after");
    writeJsonLines(fixture.rows, [insertPayload, updatePayload]);
    syncFixtureRowsArtifact(root, fixture.rows);
    const contractBytes = draftContractFor("mixed-process", [
      draftActionFor("create-one", insertPayload, "processes", insertId, version, "insert", null),
      draftActionFor(
        "update-two",
        updatePayload,
        "processes",
        updateId,
        version,
        "save_draft",
        sha256Json(beforePayload),
        ["create-one"],
      ),
    ]);
    const contract = path.join(root, "mixed-draft-contract.json");
    writeJson(contract, contractBytes);
    const { commands } = handoffHarness(root, () => {}, {
      FOUNDRY_VERIFIED_PROJECT_REF: "abcdefghijklmnopqrst",
      FOUNDRY_VERIFIED_USER_ID: "owner-1",
    });
    const report = commands.runDatasetCommitHandoffPlan({
      finalizeReport: fixture.finalize,
      type,
      executionContractFile: contract,
      outDir: "native-handoff",
    }) as HandoffReport;
    assert.equal(report.status, "ready_for_explicit_commit");
    const binding = report.execution_contract as JsonObject;
    assert.equal(binding.operation, "mixed");
    assert.equal(binding.canonical_sha256, sha256Json(contractBytes));
    const nativeReport = {
      schema_version: 2,
      mode: "commit",
      commit: true,
      status: "completed",
      requested_type: type,
      input_path: fixture.rows,
      counts: {
        selected: 2,
        executed: 2,
        attempts_consumed: 2,
        failed: 0,
        unknown: 0,
        blocked: 0,
      },
      execution_contract: {
        path: contract,
        sha256: sha256Json(contractBytes),
        execution_id: "mixed-process",
        target_mode: "owner_draft",
      },
      rows: [
        {
          index: 0,
          type,
          table: "processes",
          id: insertId,
          version,
          action_id: "create-one",
          desired_sha256: sha256Json(insertPayload),
          status: "executed",
          operation: "insert",
          attempt_consumed: true,
          replayed: false,
          readback: "desired_exact",
        },
        {
          index: 1,
          type,
          table: "processes",
          id: updateId,
          version,
          action_id: "update-two",
          desired_sha256: sha256Json(updatePayload),
          status: "executed",
          operation: "save_draft",
          attempt_consumed: true,
          replayed: false,
          readback: "desired_exact",
        },
      ],
    };
    const validateNative = (value: unknown) =>
      validateNativeDraftCloseout({
        handoff: report,
        report: value as JsonObject,
        rowsFile: fixture.rows,
        datasetType: type,
        targetUserId: "owner-1",
        stateCode: "0",
        expectedRows: 2,
        resolveFile: (v) => resolveFrom(root, v),
        relativePath: (file) => relativeTo(root, file),
      });
    assert.equal(validateNative(nativeReport), true);
    const swapped = structuredClone(nativeReport);
    swapped.rows[0].operation = "save_draft";
    swapped.rows[1].operation = "insert";
    assert.throws(() => validateNative(swapped));
    const recoveredSecond = structuredClone(nativeReport);
    recoveredSecond.rows[1].operation = "recovered_exact_readback";
    assert.equal(validateNative(recoveredSecond), true);
  });
});

test("native draft handoff rejects invalid operation/before combinations, duplicates and forward dependencies", () => {
  const type = "process";
  const id = "55555555-5555-4555-8555-555555555555";
  const version = "00.00.001";
  const payload = draftPayloadFor(type, id, version, "candidate");
  const otherPayload = draftPayloadFor(type, "66666666-6666-4666-8666-666666666666", version, "c2");
  const validBefore = sha256Json(draftPayloadFor(type, id, version, "before"));
  const invalidContracts: Array<{ name: string; contract: JsonObject }> = [
    {
      name: "save_draft without before hash",
      contract: draftContractFor("invalid", [
        draftActionFor("a", payload, "processes", id, version, "save_draft", null),
      ]),
    },
    {
      name: "insert with a before hash",
      contract: draftContractFor("invalid", [
        draftActionFor("a", payload, "processes", id, version, "insert", validBefore),
      ]),
    },
    {
      name: "uppercase before hash",
      contract: draftContractFor("invalid", [
        draftActionFor(
          "a",
          payload,
          "processes",
          id,
          version,
          "save_draft",
          validBefore.toUpperCase(),
        ),
      ]),
    },
    {
      name: "short before hash",
      contract: draftContractFor("invalid", [
        draftActionFor("a", payload, "processes", id, version, "save_draft", "0".repeat(63)),
      ]),
    },
    {
      name: "non-string before hash",
      contract: draftContractFor("invalid", [
        draftActionFor("a", payload, "processes", id, version, "save_draft", 123 as never),
      ]),
    },
    {
      name: "unsupported operation",
      contract: draftContractFor("invalid", [
        draftActionFor("a", payload, "processes", id, version, "update", validBefore),
      ]),
    },
    {
      name: "forward dependency",
      contract: draftContractFor("invalid", [
        draftActionFor("a", payload, "processes", id, version, "save_draft", validBefore, ["b"]),
        draftActionFor(
          "b",
          otherPayload,
          "processes",
          "66666666-6666-4666-8666-666666666666",
          version,
          "insert",
          null,
        ),
      ]),
    },
    {
      name: "duplicate target identity",
      contract: draftContractFor("invalid", [
        draftActionFor("a", payload, "processes", id, version, "save_draft", validBefore),
        draftActionFor("b", payload, "processes", id, version, "save_draft", validBefore),
      ]),
    },
  ];
  withTempRoot("native-draft-invalid", (root) => {
    const fixture = writeHandoffFixture(root);
    writeJsonLines(fixture.rows, [payload, otherPayload]);
    const { commands } = handoffHarness(root, () => {}, {
      FOUNDRY_VERIFIED_PROJECT_REF: "abcdefghijklmnopqrst",
      FOUNDRY_VERIFIED_USER_ID: "owner-1",
    });
    invalidContracts.forEach(({ name, contract }, index) => {
      const file = path.join(root, `invalid-draft-${index}.json`);
      writeJson(file, contract);
      const outDir = `invalid-draft-output-${index}`;
      assert.throws(
        () =>
          commands.runDatasetCommitHandoffPlan({
            finalizeReport: fixture.finalize,
            type,
            executionContractFile: file,
            outDir,
          }),
        /execution-contract-file/u,
        name,
      );
      assert.equal(fs.existsSync(path.join(root, outDir)), false, name);
    });
  });
});

test("native draft closeout rejects forged, incomplete or wrong-operation recovered rows", () => {
  const type = "process";
  withTempRoot("native-recovered-closeout", (root) => {
    const fixture = writeHandoffFixture(root);
    const id = "77777777-7777-4777-8777-777777777777";
    const version = "00.00.001";
    const beforePayload = draftPayloadFor(type, id, version, "before");
    const payload = draftPayloadFor(type, id, version, "after");
    writeJsonLines(fixture.rows, [payload]);
    syncFixtureRowsArtifact(root, fixture.rows);
    const contractBytes = draftContractFor("recovered-process", [
      draftActionFor(
        "update-one",
        payload,
        "processes",
        id,
        version,
        "save_draft",
        sha256Json(beforePayload),
      ),
    ]);
    const contract = path.join(root, "recovered-contract.json");
    writeJson(contract, contractBytes);
    const { commands } = handoffHarness(root, () => {}, {
      FOUNDRY_VERIFIED_PROJECT_REF: "abcdefghijklmnopqrst",
      FOUNDRY_VERIFIED_USER_ID: "owner-1",
    });
    const report = commands.runDatasetCommitHandoffPlan({
      finalizeReport: fixture.finalize,
      type,
      executionContractFile: contract,
      outDir: "native-handoff",
    }) as HandoffReport;
    assert.equal(report.status, "ready_for_explicit_commit");
    const nativeReport = {
      schema_version: 2,
      mode: "commit",
      commit: true,
      status: "completed",
      requested_type: type,
      input_path: fixture.rows,
      counts: {
        selected: 1,
        executed: 1,
        attempts_consumed: 1,
        failed: 0,
        unknown: 0,
        blocked: 0,
      },
      execution_contract: {
        path: contract,
        sha256: sha256Json(contractBytes),
        execution_id: "recovered-process",
        target_mode: "owner_draft",
      },
      rows: [
        {
          index: 0,
          type,
          table: "processes",
          id,
          version,
          action_id: "update-one",
          desired_sha256: sha256Json(payload),
          status: "executed",
          operation: "recovered_exact_readback",
          attempt_consumed: true,
          replayed: false,
          readback: "desired_exact",
        },
      ],
    };
    const validateNative = (value: unknown) =>
      validateNativeDraftCloseout({
        handoff: report,
        report: value as JsonObject,
        rowsFile: fixture.rows,
        datasetType: type,
        targetUserId: "owner-1",
        stateCode: "0",
        expectedRows: 1,
        resolveFile: (v) => resolveFrom(root, v),
        relativePath: (file) => relativeTo(root, file),
      });
    assert.equal(validateNative(nativeReport), true);
    const forged: Array<{ name: string; mutate: (value: typeof nativeReport) => void }> = [
      {
        name: "wrong action identity",
        mutate: (value) => {
          value.rows[0].action_id = "another-action";
        },
      },
      {
        name: "wrong desired payload digest",
        mutate: (value) => {
          value.rows[0].desired_sha256 = "a".repeat(64);
        },
      },
      {
        name: "unconsumed attempt",
        mutate: (value) => {
          value.rows[0].attempt_consumed = false;
        },
      },
      {
        name: "attempt count not consumed",
        mutate: (value) => {
          value.counts.attempts_consumed = 0;
        },
      },
      {
        name: "readback not desired exact",
        mutate: (value) => {
          value.rows[0].readback = "not_desired";
        },
      },
      {
        name: "row marked replayed",
        mutate: (value) => {
          value.rows[0].replayed = true;
        },
      },
      {
        name: "unresolved row status",
        mutate: (value) => {
          value.rows[0].status = "unknown";
        },
      },
      {
        name: "unknown recovered-like operation",
        mutate: (value) => {
          value.rows[0].operation = "replayed_insert";
        },
      },
      {
        name: "contract digest drift",
        mutate: (value) => {
          value.execution_contract.sha256 = "b".repeat(64);
        },
      },
      {
        name: "execution id drift",
        mutate: (value) => {
          value.execution_contract.execution_id = "other-execution";
        },
      },
    ];
    for (const { name, mutate } of forged) {
      const value = structuredClone(nativeReport);
      mutate(value);
      assert.throws(() => validateNative(value), Error, name);
    }
  });
});

test("mixed support handoff rechecks exact task actions against actual final rows", () => {
  withTempRoot("handoff-task-authorization", (root) =>
    withoutAccountEnvironment(() => {
      const owner = "11111111-1111-4111-8111-111111111111";
      const fixture = writeHandoffFixture(root, { datasetType: "support", targetUserId: owner });
      writeJson(path.join(root, "specs/import-profiles.json"), {
        profiles: { generic: { id: "generic" } },
      });
      const fp = {
        flowPropertyDataSet: {
          flowPropertiesInformation: { dataSetInformation: { "common:UUID": "fp" } },
        },
      };
      const ug = {
        unitGroupDataSet: { unitGroupInformation: { dataSetInformation: { "common:UUID": "ug" } } },
      };
      writeText(fixture.rows, `${JSON.stringify(fp)}\n`);
      syncFixtureRowsArtifact(root, fixture.rows);
      const { commands } = handoffHarness(root);
      const options = {
        finalizeReport: fixture.finalize,
        type: "support",
        targetUserId: owner,
        outDir: "handoff",
      };
      const denied = commands.runDatasetCommitHandoffPlan(options) as HandoffReport;
      assert.equal(denied.status, "blocked");
      assert.equal(denied.commands.commit, null);
      assert.deepEqual(
        denied.blockers
          .filter((row) => row.code === "task_authorization_action_required")
          .map((row) => row.action),
        ["flowproperty_write", "canonical_support_local_mint"],
      );
      const fpGrant = authorizedProfileOptions(
        root,
        "generic",
        ["flowproperty_write", "canonical_support_local_mint"],
        sha256(fs.readFileSync(fixture.rows, "utf8")),
      );
      const fpReady = commands.runDatasetCommitHandoffPlan({
        ...options,
        ...fpGrant,
      }) as HandoffReport;
      assert.equal(fpReady.status, "ready_for_explicit_commit");
      assert.ok(fpReady.commands.commit?.argv.includes("--allow-account-local-support"));
      writeText(fixture.rows, `${JSON.stringify(fp)}\n${JSON.stringify(ug)}\n`);
      syncFixtureRowsArtifact(root, fixture.rows);
      const widened = commands.runDatasetCommitHandoffPlan({
        ...options,
        ...fpGrant,
      }) as HandoffReport;
      assert.equal(widened.status, "blocked");
      assert.ok(widened.blockers.some((row) => row.action === "unitgroup_write"));
      assert.ok(widened.blockers.some((row) => row.code === "task_authorization_input_mismatch"));
      const mixedGrant = authorizedProfileOptions(
        root,
        "generic",
        ["flowproperty_write", "unitgroup_write", "canonical_support_local_mint"],
        sha256(fs.readFileSync(fixture.rows, "utf8")),
      );
      assert.equal(
        (commands.runDatasetCommitHandoffPlan({ ...options, ...mixedGrant }) as HandoffReport)
          .status,
        "ready_for_explicit_commit",
      );
      const wrongOwner = commands.runDatasetCommitHandoffPlan({
        ...options,
        ...mixedGrant,
        targetUserId: "different-owner",
      }) as HandoffReport;
      assert.equal(wrongOwner.commands.commit, null);
      assert.ok(
        wrongOwner.blockers.some((row) => row.code === "task_authorization_account_mismatch"),
      );
    }),
  );
});

test("old non-generic ready reports require current rule evidence before handoff", () => {
  withTempRoot("handoff-legacy-rules", (root) =>
    withoutAccountEnvironment(() => {
      const fixture = writeHandoffFixture(root);
      writeJson(path.join(root, "specs/import-profiles.json"), {
        profiles: { bafu: { id: "bafu" } },
      });
      const finalizePath = path.join(root, fixture.finalize);
      const finalize = JSON.parse(fs.readFileSync(finalizePath, "utf8"));
      writeJson(finalizePath, { ...finalize, profile: "bafu" });
      const mutationPath = path.join(root, "scope/mutation.json");
      const mutation = JSON.parse(fs.readFileSync(mutationPath, "utf8"));
      writeJson(mutationPath, { ...mutation, profile: "bafu" });
      const options = { finalizeReport: fixture.finalize, outDir: "handoff" };
      const { commands } = handoffHarness(root);
      const legacy = commands.runDatasetCommitHandoffPlan(options) as HandoffReport;
      assert.equal(legacy.commands.commit, null);
      assert.ok(legacy.blockers.some((row) => row.code === "task_profile_rules_evidence_required"));
      writeJson(mutationPath, {
        ...mutation,
        profile: "bafu",
        profile_rules_sha256: profileFor(root, "bafu").rulesSha256,
      });
      assert.equal(
        (commands.runDatasetCommitHandoffPlan(options) as HandoffReport).status,
        "ready_for_explicit_commit",
      );
      writeJson(finalizePath, { ...finalize, profile: "generic" });
      writeJson(mutationPath, { ...mutation, profile: "bafu" });
      const mixedProfile = commands.runDatasetCommitHandoffPlan(options) as HandoffReport;
      assert.equal(mixedProfile.commands.commit, null);
      assert.ok(mixedProfile.blockers.some((row) => row.code === "task_profile_mismatch"));
    }),
  );
});

test("retained QA exceptions require a live task grant at the final handoff", () => {
  withTempRoot("handoff-qa-approval", (root) =>
    withoutAccountEnvironment(() => {
      const rules = { id: "generic" };
      const grant = taskAuthorizationFixture("generic", rules);
      const fixture = writeHandoffFixture(root, { targetUserId: grant.binding.user_id });
      writeJson(path.join(root, "specs/import-profiles.json"), { profiles: { generic: rules } });
      const mutationPath = path.join(root, "scope/mutation.json");
      const mutation = JSON.parse(fs.readFileSync(mutationPath, "utf8"));
      writeJson(mutationPath, {
        ...mutation,
        required_qa_waiver_codes: ["process_material_balance_deviation"],
      });
      grant.binding.input_scope_sha256 = sha256(fs.readFileSync(fixture.rows, "utf8"));
      grant.authorization.binding = { ...grant.binding };
      grant.authorization.allowed_actions = [];
      grant.authorization.evidence.push({
        id: "source-model",
        kind: "source-model",
        reference: "fixture/source-model.json",
        sha256: "b".repeat(64),
      });
      grant.authorization.qa_waivers = [
        {
          dataset_type: "process",
          code: "process_material_balance_deviation",
          evidence_ids: ["source-model"],
        },
      ];
      const result = validateTaskAuthorization(grant.authorization, grant.binding);
      assert.equal(result.status, "authorized");
      const options = {
        finalizeReport: fixture.finalize,
        outDir: "handoff",
        targetUserId: grant.binding.user_id,
        taskAuthorizationBinding: grant.binding,
      };
      const { commands } = handoffHarness(root);
      const absent = commands.runDatasetCommitHandoffPlan(options) as HandoffReport;
      assert.equal(absent.commands.commit, null);
      assert.ok(
        absent.blockers.some((row) => row.code === "task_authorization_qa_waiver_required"),
      );
      assert.equal(
        (
          commands.runDatasetCommitHandoffPlan({
            ...options,
            taskAuthorization: result.authorization,
          }) as HandoffReport
        ).status,
        "ready_for_explicit_commit",
      );
      const serialized = commands.runDatasetCommitHandoffPlan({
        ...options,
        taskAuthorization: JSON.parse(JSON.stringify(result.authorization)),
      }) as HandoffReport;
      assert.equal(serialized.commands.commit, null);
      assert.ok(
        serialized.blockers.some((row) => row.code === "task_authorization_qa_waiver_required"),
      );
    }),
  );
});

test("commit handoff binds exact final-row bytes, argv order, hashes, and report bytes", () => {
  withTempRoot("handoff-ready", (root) => {
    const fixture = writeHandoffFixture(root);
    const { commands, traceCoverageCalls } = handoffHarness(root);
    const report = withoutAccountEnvironment(
      () =>
        commands.runDatasetCommitHandoffPlan({
          finalizeReport: fixture.finalize,
          outDir: "handoff",
          targetUserId: "owner-1",
          accountMode: "ordinary",
        }) as HandoffReport,
    );

    assert.equal(report.status, "ready_for_explicit_commit");
    assert.deepEqual(report.final_rows_artifact, {
      path: "scope/final-rows.jsonl",
      bytes: Buffer.byteLength(fixture.rowsText),
      sha256: sha256(fixture.rowsText),
    });
    const commit = report.commands.commit;
    const verify = report.commands.post_write_verify;
    assert.ok(commit);
    assert.ok(verify);
    assert.equal(commit.schema, "tiangong-foundry.command-spec.v1");
    assert.equal(commit.executable, process.execPath);
    assert.deepEqual(commit.argv, [
      path.join(root, "retained-cli/node_modules/@tiangong-lca/cli/bin/tiangong-lca.js"),
      "process",
      "save-draft",
      "--input",
      fixture.rows,
      "--out-dir",
      path.join(root, "handoff/commit/process-save-draft"),
      "--commit",
      "--json",
      "--target-user-id",
      "owner-1",
    ]);
    assert.deepEqual(commit.binding.artifacts, verify.binding.artifacts);
    assert.deepEqual(commit.binding.artifacts, [
      {
        role: "final_rows",
        path: "scope/final-rows.jsonl",
        bytes: Buffer.byteLength(fixture.rowsText),
        sha256: sha256(fixture.rowsText),
      },
    ]);
    assert.match(commit.sha256, /^[a-f0-9]{64}$/u);
    assert.equal(commit.display.includes("--target-user-id"), true);
    assert.deepEqual(verify.argv.slice(-4), ["--target-user-id", "owner-1", "--state-code", "0"]);
    assert.equal(traceCoverageCalls.length, 1);

    const written = structuredClone(report);
    delete written.files.report;
    assert.equal(
      fs.readFileSync(path.join(root, "handoff/dataset-commit-handoff-plan.json"), "utf8"),
      `${JSON.stringify(written, null, 2)}\n`,
    );
  });
});

test("commit handoff stays fail-closed and preserves native malformed-report errors", () => {
  withTempRoot("handoff-blocked", (root) => {
    const fixture = writeHandoffFixture(root);
    const mutationPath = path.join(root, "scope/mutation.json");
    fs.rmSync(mutationPath);
    const finalizePath = path.join(root, fixture.finalize);
    const finalize = JSON.parse(fs.readFileSync(finalizePath, "utf8")) as JsonObject;
    delete finalize.target_user_id;
    writeJson(finalizePath, finalize);
    const { commands } = handoffHarness(root);
    const blocked = withoutAccountEnvironment(
      () =>
        commands.runDatasetCommitHandoffPlan({
          finalizeReport: fixture.finalize,
          outDir: "blocked",
          accountMode: "ordinary",
        }) as HandoffReport,
    );
    assert.equal(blocked.status, "blocked");
    assert.deepEqual(
      blocked.blockers.map((entry) => entry.code),
      ["mutation_manifest_required", "target_user_id_required"],
    );
    assert.equal(blocked.commands.commit, null);
    assert.equal(blocked.commands.post_write_verify, null);

    writeText(path.join(root, "malformed.json"), "{ malformed\n");
    assert.throws(
      () =>
        withoutAccountEnvironment(() =>
          commands.runDatasetCommitHandoffPlan({ finalizeReport: "malformed.json" }),
        ),
      SyntaxError,
    );
  });
});

function identityTaskHarness(root: string) {
  const resolveRepoPath = (value: unknown) => resolveFrom(root, value);
  const summary = (value: unknown) => {
    const file = value as JsonObject;
    return { kind: asText(file.kind), text: asText(file.text) };
  };
  const commands = createIdentityDecisionTaskCommands({
    asText,
    datasetRowsFileStem(datasetType: string) {
      return datasetType === "process" ? "processes" : "flows";
    },
    decisionAuthoringContext(bundle: JsonObject) {
      return { context_bundle_sha256: bundle.sha256 };
    },
    decisionTaskBuildStatus(input: {
      queueRows: unknown[];
      blockers: unknown[];
      readyStatus: string;
      emptyStatus: string;
    }) {
      if (input.blockers.length) return "blocked_missing_full_context";
      return input.queueRows.length ? input.readyStatus : input.emptyStatus;
    },
    decisionTaskContextFileSummary: summary,
    dedupeDecisionTaskContextFiles(files) {
      const byKey = new Map<string, (typeof files)[number]>();
      for (const file of files) byKey.set(JSON.stringify(summary(file)), file);
      return [...byKey.values()];
    },
    ensureArray,
    fileExists(filePath: string | null) {
      return Boolean(filePath && fs.existsSync(filePath));
    },
    hasQueueSelectionOptions() {
      return false;
    },
    normalizedList(value: unknown) {
      return ensureArray(value).map(asText).filter(Boolean);
    },
    nowIso: () => fixedNow,
    readJson(filePath: string) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    },
    readText(filePath: string) {
      return fs.readFileSync(filePath, "utf8");
    },
    repoRelativePath(filePath: string) {
      return relativeTo(root, filePath);
    },
    repoRoot: root,
    resolveRepoPath,
    selectDecisionTaskQueueRows(rows) {
      return {
        selected: rows.map((row, index) => ({ row, index })),
        selection: { source_queue_rows: rows.length, selected_queue_rows: rows.length },
      };
    },
    sha256Text: sha256,
    shellQuote(value: unknown) {
      return JSON.stringify(String(value));
    },
    unique<T>(values: T[]) {
      return [...new Set(values)];
    },
    writeDecisionTaskSharedContextBundle(input: {
      outDir: string;
      taskKind: string;
      files: unknown[];
      references: unknown[];
    }) {
      const bundlePath = path.join(input.outDir, "shared-context-bundle.json");
      const payload = {
        task_kind: input.taskKind,
        files: input.files,
        references: input.references,
      };
      const text = `${JSON.stringify(payload, null, 2)}\n`;
      writeText(bundlePath, text);
      return { path: relativeTo(root, bundlePath), sha256: sha256(text) };
    },
    writeJson,
    writeJsonLines,
  });
  return { commands };
}

function writeIdentityTaskFixture(root: string): {
  gatePath: string;
  packagePath: string;
  packageText: string;
} {
  const packagePath = path.join(root, "packages/flow.authoring-package.json");
  const packagePayload = {
    dataset_type: "process",
    entity_id: "process-owner",
    version: "01.00.000",
    full_context_ai_completion: {
      required_context_kinds: ["schema", "methodology_yaml", "ruleset"],
    },
    contract_context_files: [
      { kind: "schema", text: "schema text" },
      { kind: "methodology_yaml", text: "method text" },
      { kind: "ruleset", text: "rules text" },
    ],
    missing_context_files: [],
    action_items: [
      {
        code: "identity_preflight_manual_review",
        dependency_type: "flow",
        dependency_id: "flow-target",
        dependency_version: "01.02.003",
        relation: "exchange",
        evidence: { target: "candidate-a" },
      },
      {
        code: "elementary_flow_identity_manual_review",
        dependency_type: "flow",
        dependency_id: "flow-target",
        dependency_version: "01.02.003",
        relation: "exchange",
        evidence: { target: "candidate-b", top_candidates: ["canonical-b"] },
      },
    ],
  };
  const packageText = `${JSON.stringify(packagePayload, null, 2)}\n`;
  writeText(packagePath, packageText);
  const gatePath = path.join(root, "gate.json");
  writeJson(gatePath, {
    entities: [
      {
        authoring_package: relativeTo(root, packagePath),
        authoring_package_sha256: sha256(packageText),
      },
    ],
  });
  return { gatePath: relativeTo(root, gatePath), packagePath, packageText };
}

test("identity task preserves package SHA snapshots, action order, dedupe, and exact artifacts", () => {
  withTempRoot("identity-task", (root) => {
    const fixture = writeIdentityTaskFixture(root);
    const { commands } = identityTaskHarness(root);
    const task = commands.runDatasetIdentityDecisionTaskBuild({
      curationGateReport: fixture.gatePath,
      outDir: "identity-task",
      rowsFile: "rows/flows.jsonl",
    }) as IdentityTaskReport;

    assert.equal(task.status, "ready_for_ai_identity_decisions");
    assert.deepEqual(
      {
        identity_action_items: task.counts.identity_action_items,
        unique_identity_targets: task.counts.unique_identity_targets,
        selected_identity_action_items: task.counts.selected_identity_action_items,
        selected_unique_identity_targets: task.counts.selected_unique_identity_targets,
        deduplicated_identity_action_items: task.counts.deduplicated_identity_action_items,
        template_decisions: task.counts.template_decisions,
        blockers: task.counts.blockers,
      },
      {
        identity_action_items: 2,
        unique_identity_targets: 1,
        selected_identity_action_items: 2,
        selected_unique_identity_targets: 1,
        deduplicated_identity_action_items: 1,
        template_decisions: 1,
        blockers: 0,
      },
    );
    const item = task.identity_action_items[0];
    assert.deepEqual(item.action_item_codes, [
      "identity_preflight_manual_review",
      "elementary_flow_identity_manual_review",
    ]);
    assert.equal(item.action_item_code, "elementary_flow_identity_manual_review");
    assert.equal(item.source_action_item_count, 2);

    const snapshotName = `flow.authoring-package.${sha256(fixture.packageText)}.snapshot.json`;
    const snapshotPath = path.join(root, "identity-task/authoring-package-snapshots", snapshotName);
    assert.equal(fs.readFileSync(snapshotPath, "utf8"), fixture.packageText);
    const templateText = fs.readFileSync(
      path.join(root, "identity-task/identity-decisions.template.jsonl"),
      "utf8",
    );
    const templateRows = templateText
      .trim()
      .split(/\r?\n/u)
      .map((line) => JSON.parse(line));
    assert.equal(templateRows.length, 1);
    assert.equal(
      templateRows[0].identity_decision,
      "__AI_SELECT_REUSE_EXISTING_REFERENCE_OR_BLOCK_UNRESOLVED__",
    );
    assert.deepEqual(templateRows[0].closes_action_items, [
      "identity_preflight_manual_review",
      "elementary_flow_identity_manual_review",
    ]);
    assert.equal(templateRows[0].authoring_package, relativeTo(root, snapshotPath));
    assert.equal(templateRows[0].authoring_package_sha256, sha256(fixture.packageText));
    assert.equal(
      templateRows[0].authoring_context.context_bundle_sha256,
      task.context_bundle.sha256,
    );
    assert.equal(
      fs.readFileSync(path.join(root, "identity-task/identity-decision-task.json"), "utf8"),
      `${JSON.stringify(task, null, 2)}\n`,
    );
    assert.equal(
      fs.readFileSync(path.join(root, "identity-task/identity-decision-task-report.json"), "utf8"),
      `${JSON.stringify(task, null, 2)}\n`,
    );
  });
});

test("identity task blocks malformed packages and preserves native malformed-gate errors", () => {
  withTempRoot("identity-task-errors", (root) => {
    writeText(path.join(root, "package.json"), "{ malformed\n");
    writeJson(path.join(root, "gate.json"), {
      entities: [{ authoring_package: "package.json" }],
    });
    const { commands } = identityTaskHarness(root);
    const blocked = commands.runDatasetIdentityDecisionTaskBuild({
      curationGateReport: "gate.json",
      outDir: "blocked",
    }) as IdentityTaskReport;
    assert.equal(blocked.status, "blocked_missing_full_context");
    assert.deepEqual(
      (blocked.blockers as JsonObject[]).map((entry) => entry.code),
      ["identity_decision_authoring_package_invalid"],
    );
    assert.equal(blocked.counts.template_decisions, 0);

    writeText(path.join(root, "malformed-gate.json"), "{ malformed\n");
    assert.throws(
      () =>
        commands.runDatasetIdentityDecisionTaskBuild({
          curationGateReport: "malformed-gate.json",
          outDir: "native-error",
        }),
      SyntaxError,
    );
  });
});

test("handoff and identity task factories exist only as zero-escape native TypeScript", () => {
  for (const moduleName of ["commit-handoff", "identity-decision-task"]) {
    const typedPath = path.join(repoRoot, `src/commands/${moduleName}.ts`);
    assert.equal(fs.existsSync(typedPath), true);
    assert.equal(fs.existsSync(typedPath.replace(/\.ts$/u, ".mjs")), false);
    const ownerPath =
      moduleName === "commit-handoff"
        ? path.join(repoRoot, "src/lib/finalize-owners/commit-handoff.ts")
        : path.join(repoRoot, "src/lib/decision-owners/identity-task.ts");
    const source = fs.readFileSync(ownerPath, "utf8");
    assert.doesNotMatch(source, /\bas\s+any\b|:\s*any\b|\bany\s*\[\]|<\s*any\b|,\s*any\s*>/u);
    assert.doesNotMatch(source, /@ts-(?:no)?check|@ts-ignore/u);
  }
});

test("handoff and identity task consumers target the typed command factories", () => {
  for (const moduleName of ["commit-handoff", "identity-decision-task"]) {
    for (const consumer of [
      "src/dev-cli.ts",
      "src/lib/foundry-command-metadata.ts",
      "test/unit/handoff-identity-task-command-factories.test.mts",
    ]) {
      const source = fs.readFileSync(path.join(repoRoot, consumer), "utf8");
      assert.match(source, new RegExp(`(?:commands/|src/commands/)${moduleName}\\.ts`, "u"));
      assert.doesNotMatch(
        source,
        new RegExp(`(?:commands/|src/commands/)${moduleName}\\.mjs`, "u"),
      );
    }
  }
});
