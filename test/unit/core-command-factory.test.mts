import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

type JsonObject = Record<string, unknown>;
type CoreFactory = (dependencies: JsonObject) => {
  acceptanceCheck(): JsonObject;
  buildRoutePlan(options?: JsonObject): JsonObject;
  capabilitiesList(options?: JsonObject): JsonObject;
  doctor(): JsonObject;
  envCheck(): JsonObject;
  initRuntime(): JsonObject;
  storageCheck(): JsonObject;
  surfaceAuditCheck(): JsonObject;
  workspaceMap(): JsonObject;
  workflowCheck(): JsonObject;
  writeRoutePlan(plan: JsonObject, outDir?: string): JsonObject;
};

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "..", "..");
const typedPath = path.join(repoRoot, "src/commands/core.ts");
const legacyPath = path.join(repoRoot, "src/commands/core.mjs");

async function loadFactory(): Promise<CoreFactory> {
  const implementation = fs.existsSync(typedPath) ? typedPath : legacyPath;
  const module = (await import(pathToFileURL(implementation).href)) as {
    createCoreCommands: CoreFactory;
  };
  return module.createCoreCommands;
}

function withTempRoot(run: (root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-core-command-"));
  try {
    run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function ensureArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value === null || value === undefined || value === "" ? [] : [value];
}

function normalizedList(value: unknown): string[] {
  return ensureArray(value)
    .flatMap((entry) => String(entry).split(","))
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function unique(values: unknown[]): unknown[] {
  return [...new Set(values)];
}

function splitFrontmatter(text: string): { frontmatter: string; body: string } {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/u);
  return match ? { frontmatter: match[1], body: match[2] } : { frontmatter: "", body: text };
}

function createHarness(root: string, factory: CoreFactory) {
  const resolveRepoPath = (value: unknown): string =>
    path.isAbsolute(String(value)) ? String(value) : path.join(root, String(value));
  const repoRelativePath = (value: unknown): string =>
    path.relative(root, String(value)).split(path.sep).join("/");
  return factory({
    ensureArray,
    fileExists(value: unknown) {
      return typeof value === "string" && fs.existsSync(value);
    },
    isPlaceholderEnvValue(value: unknown) {
      const text = String(value ?? "").trim();
      return !text || /^<[^>]+>$/u.test(text);
    },
    listImportProfiles() {
      return [{ id: "generic" }, { id: "fixture" }];
    },
    normalizedList,
    nowIso() {
      return "2026-08-25T00:00:00.000Z";
    },
    readJson(value: unknown) {
      return JSON.parse(fs.readFileSync(String(value), "utf8")) as JsonObject;
    },
    readText(value: unknown) {
      return fs.readFileSync(String(value), "utf8");
    },
    repoRelativePath,
    repoRoot: root,
    resolveRepoPath,
    splitFrontmatter,
    unique,
    writeJson(value: unknown, report: unknown) {
      fs.mkdirSync(path.dirname(String(value)), { recursive: true });
      fs.writeFileSync(String(value), `${JSON.stringify(report, null, 2)}\n`);
    },
  });
}

function writeFixtureRepository(root: string): void {
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "WORKFLOW.md"),
    ["---", "tracker:", "workspace:", "policy:", "---", "Run the fixture workflow.", ""].join("\n"),
  );
  fs.writeFileSync(
    path.join(root, ".env.example"),
    ["FOUNDRY_ENABLE_REMOTE_COMMIT=false", "TIANGONG_LCA_AUTH_MODE=oauth", ""].join("\n"),
  );
  fs.writeFileSync(
    path.join(root, "docs/file-location-registry.json"),
    `${JSON.stringify(
      {
        entries: [
          {
            id: "workflow",
            status: "active",
            current_path: "WORKFLOW.md",
            referenced_by: ["missing-advisory.md"],
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  fs.mkdirSync(path.join(root, "specs"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "specs/automated-lca-capability-registry.json"),
    `${JSON.stringify(
      {
        schema_version: 7,
        capabilities: [
          { id: "context", class: "tidas-contract-context", owner_project: "cli" },
          { id: "process-qa", class: "process-qa", owner_project: "cli" },
          { id: "flow-only", class: "dataset-curation", owner_project: "flow-owner" },
        ],
      },
      null,
      2,
    )}\n`,
  );
}

function withEnvironment(values: Record<string, string | undefined>, run: () => void): void {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("core runtime, workflow, storage, environment, and route artifacts preserve order and bytes", async () => {
  const factory = await loadFactory();
  withTempRoot((root) => {
    writeFixtureRepository(root);
    const commands = createHarness(root, factory);
    assert.deepEqual(commands.initRuntime(), {
      repo_root: root,
      created_or_verified: [
        ".foundry/logs",
        ".foundry/state",
        ".foundry/workspaces",
        "tasks/inbox",
        "tasks/active",
        "tasks/done",
      ],
    });
    assert.deepEqual(commands.workflowCheck(), {
      workflow: "WORKFLOW.md",
      has_frontmatter: true,
      has_prompt_body: true,
      missing_required_fragments: [],
      ok: true,
    });
    assert.deepEqual(commands.storageCheck(), {
      registry: "docs/file-location-registry.json",
      entry_count: 1,
      errors: [],
      warnings: ["workflow: referenced_by path does not exist: missing-advisory.md"],
      ok: true,
    });
    withEnvironment(
      {
        FOUNDRY_ENABLE_REMOTE_COMMIT: "true",
        FOUNDRY_SINGLE_RECORD_COMMIT: "false",
        FOUNDRY_REMOTE_COMMIT_LIMIT: "3",
        TIANGONG_LCA_API_BASE_URL: undefined,
        TIANGONG_LCA_SESSION_FILE: undefined,
        TIANGONG_LCA_SUPABASE_PUBLISHABLE_KEY: undefined,
      },
      () => {
        const env = commands.envCheck();
        assert.deepEqual(env.remote_write_policy, {
          enabled: true,
          single_record: false,
          limit: 3,
        });
        assert.deepEqual(env.required_remote_env, {
          TIANGONG_LCA_SESSION_FILE: false,
        });
        assert.equal(env.repo_env_exists, false);
        assert.equal(env.dry_run_allowed, true);
      },
    );

    const plan = commands.buildRoutePlan({
      taskId: "fixture-task",
      kind: "external-dataset-curated-import",
      datasetType: "process",
      requiredGates: "context,qa",
      classes: "dataset-curation",
    });
    assert.deepEqual(plan.required_classes, [
      "import-orchestration",
      "tidas-contract-context",
      "external-lca-package-conversion",
      "schema-gate",
      "process-qa",
      "dataset-curation",
      "reference-closure",
      "publish-prep",
      "remote-verification",
    ]);
    assert.equal(plan.status, "missing_capabilities");
    const written = commands.writeRoutePlan(plan, "route-output");
    assert.deepEqual(written.files, {
      capability_route_plan: "route-output/capability-route-plan.json",
    });
    assert.equal(
      fs.readFileSync(path.join(root, "route-output/capability-route-plan.json"), "utf8"),
      `${JSON.stringify(plan, null, 2)}\n`,
    );
  });
});

test("core diagnostics retain surface/doctor envelopes and native filesystem or JSON errors", async () => {
  const factory = await loadFactory();
  const commands = createHarness(repoRoot, factory);
  const surface = commands.surfaceAuditCheck();
  assert.equal(surface.schema_version, 1);
  assert.equal(surface.status, "passed");
  assert.deepEqual(
    (surface.checks as JsonObject[]).map((check) => check.name),
    ["legacy_aliases", "metadata_categories", "orphan_docs", "inbound_modules"],
  );
  const doctor = commands.doctor();
  const baseDoctorKeys = [
    "repo_root",
    "node",
    "workflow_check",
    "storage_check",
    "env_example_surface",
    "surface_audit",
    "runtime_dirs",
    "import_profiles",
  ];
  const expectedDoctorKeys =
    Array.isArray(doctor.warnings) &&
    doctor.warnings.length === 1 &&
    (doctor.warnings[0] as JsonObject)?.code === "workspace_cli_version_drift"
      ? [...baseDoctorKeys, "warnings"]
      : baseDoctorKeys;
  assert.deepEqual(Object.keys(doctor), expectedDoctorKeys);
  assert.equal(doctor.node, process.version);
  assert.deepEqual(doctor.import_profiles, [{ id: "generic" }, { id: "fixture" }]);

  withTempRoot((root) => {
    const missingWorkflow = createHarness(root, factory);
    assert.throws(
      () => missingWorkflow.workflowCheck(),
      (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT",
    );
    writeFixtureRepository(root);
    fs.writeFileSync(path.join(root, "specs/automated-lca-capability-registry.json"), "{\n");
    assert.throws(() => createHarness(root, factory).capabilitiesList(), SyntaxError);
  });
});

test("core migration preserves exact Foundry help bytes", () => {
  const result = spawnSync(process.execPath, ["src/dev-cli.ts", "help"], {
    cwd: repoRoot,
    encoding: null,
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr.length, 0);
  assert.equal(result.stdout.length, 1265);
  assert.equal(
    createHash("sha256").update(result.stdout).digest("hex"),
    "d22281401aa94f32816b0fc419eb90970649e9554fc85430802f41c7ace8835a",
  );
});

test("core command owner exists only as zero-escape native TypeScript", () => {
  assert.equal(fs.existsSync(typedPath), true);
  assert.equal(fs.existsSync(legacyPath), false);
  const source = fs.readFileSync(typedPath, "utf8");
  assert.doesNotMatch(source, /\bas\s+any\b|:\s*any\b|\bany\s*\[\]|<\s*any\b|,\s*any\s*>/u);
  assert.doesNotMatch(source, /@ts-(?:no)?check|@ts-ignore/u);
  assert.deepEqual(
    [...source.matchAll(/export function\s+([A-Za-z0-9_]+)/gu)].map((match) => match[1]),
    ["createCoreCommands"],
  );
});

test("core command consumers and metadata target the typed owner", () => {
  for (const consumer of ["src/dev-cli.ts", "src/lib/foundry-command-metadata.ts"]) {
    const source = fs.readFileSync(path.join(repoRoot, consumer), "utf8");
    assert.match(source, /(?:commands\/|scripts\/commands\/)core\.ts/u, consumer);
    assert.doesNotMatch(source, /(?:commands\/|scripts\/commands\/)core\.mjs/u, consumer);
  }
});

test("workspace map reports the canonical workspace sibling directories", async () => {
  const factory = await loadFactory();
  withTempRoot((root) => {
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    withEnvironment({ FOUNDRY_LCA_WORKSPACE_ROOT: workspace }, () => {
      function projectsOf(map: JsonObject): Record<string, { path: string; exists: boolean }> {
        return map.projects as Record<string, { path: string; exists: boolean }>;
      }

      const absent = projectsOf(createHarness(root, factory).workspaceMap());
      assert.equal(absent.cli.path, path.join(workspace, "cli"));
      assert.equal(absent.skills.path, path.join(workspace, "agent-skills"));
      assert.equal(absent.foundry.path, root);
      assert.equal(absent.cli.exists, false);
      assert.equal(absent.skills.exists, false);

      fs.mkdirSync(path.join(workspace, "cli"), { recursive: true });
      fs.mkdirSync(path.join(workspace, "agent-skills"), { recursive: true });
      const present = projectsOf(createHarness(root, factory).workspaceMap());
      assert.equal(present.cli.exists, true);
      assert.equal(present.skills.exists, true);
    });
  });
});

test("storageCheck rejects git-ignored referenced_by paths and allows untracked external anchors", async () => {
  const factory = await loadFactory();
  withTempRoot((root) => {
    writeFixtureRepository(root);
    fs.writeFileSync(path.join(root, ".gitignore"), "tasks/*\n!tasks/README.md\ninputs/*\n");
    const initResult = spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" });
    assert.equal(initResult.status, 0, initResult.stderr);

    fs.writeFileSync(
      path.join(root, "docs/file-location-registry.json"),
      `${JSON.stringify(
        {
          entries: [
            {
              id: "untracked-package",
              status: "active",
              current_path: "inputs/external/openlca.json",
              tracked: false,
              referenced_by: ["WORKFLOW.md"],
            },
            {
              id: "ignored-ref-entry",
              status: "active",
              current_path: "WORKFLOW.md",
              tracked: true,
              referenced_by: ["tasks/inbox/ignored-task.md"],
            },
          ],
        },
        null,
        2,
      )}\n`,
    );

    const commands = createHarness(root, factory);
    const report = commands.storageCheck();
    assert.equal(report.ok, false);
    assert.deepEqual(report.errors, [
      "ignored-ref-entry: referenced_by path is git-ignored: tasks/inbox/ignored-task.md",
    ]);
    assert.deepEqual(report.warnings, []);
  });
});

test("doctor and storageCheck surface a non-blocking workspace_cli_version_drift warning when sibling cli differs", async () => {
  const factory = await loadFactory();
  withTempRoot((outer) => {
    const workspace = path.join(outer, "workspace");
    const foundryDir = path.join(workspace, "foundry");
    const cliDir = path.join(workspace, "cli");
    fs.mkdirSync(foundryDir, { recursive: true });
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(path.join(workspace, ".gitmodules"), "");
    writeFixtureRepository(foundryDir);
    fs.writeFileSync(
      path.join(foundryDir, "docs/file-location-registry.json"),
      `${JSON.stringify(
        {
          entries: [
            {
              id: "workflow",
              status: "active",
              current_path: "WORKFLOW.md",
              referenced_by: ["WORKFLOW.md"],
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    fs.writeFileSync(
      path.join(foundryDir, "package.json"),
      `${JSON.stringify({ name: "@tiangong-lca/foundry", dependencies: { "@tiangong-lca/cli": "0.4.0" } })}\n`,
    );
    fs.writeFileSync(
      path.join(cliDir, "package.json"),
      `${JSON.stringify({ name: "@tiangong-lca/cli", version: "0.4.6" })}\n`,
    );

    withEnvironment({ FOUNDRY_LCA_WORKSPACE_ROOT: workspace }, () => {
      const commands = createHarness(foundryDir, factory);
      const storage = commands.storageCheck();
      assert.equal(storage.ok, true);
      assert.deepEqual(storage.errors, []);
      assert.equal(Array.isArray(storage.warnings), true);
      assert.match(
        String((storage.warnings as string[])[0] ?? ""),
        /workspace_cli_version_drift:.*0\.4\.6.*0\.4\.0/u,
      );

      const doctorReport = commands.doctor();
      const doctorWarnings = doctorReport.warnings as Array<Record<string, unknown>>;
      assert.equal(Array.isArray(doctorWarnings), true);
      assert.equal(doctorWarnings.length, 1);
      assert.equal(doctorWarnings[0]?.code, "workspace_cli_version_drift");
      assert.equal(doctorWarnings[0]?.blocking, false);
      assert.equal(doctorWarnings[0]?.pinned_version, "0.4.0");
      assert.equal(doctorWarnings[0]?.sibling_version, "0.4.6");

      // Matching version clears the drift warning cleanly.
      fs.writeFileSync(
        path.join(foundryDir, "package.json"),
        `${JSON.stringify({ name: "@tiangong-lca/foundry", dependencies: { "@tiangong-lca/cli": "0.4.6" } })}\n`,
      );
      const alignedStorage = commands.storageCheck();
      assert.equal(alignedStorage.ok, true);
      assert.deepEqual(alignedStorage.warnings, []);
      assert.equal(commands.doctor().warnings, undefined);
    });
  });
});
