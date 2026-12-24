import { createHash } from "node:crypto";
import {
  datasetIdentity,
  detectDatasetType,
  unwrapDatasetPayload,
} from "../../src/lib/import-curation/internal/dataset-payload.ts";
import { readRows } from "../../src/lib/import-curation/internal/runtime-io.ts";
import { canonicalPayloadSha256 } from "../../src/lib/post-write-root-proof.ts";
import { fs, path, rel, writeJson, writeJsonLines } from "./foundry-core.ts";

const TABLE_BY_TYPE: Record<string, string> = {
  contact: "contacts",
  source: "sources",
  unitgroup: "unitgroups",
  flowproperty: "flowproperties",
  flow: "flows",
  process: "processes",
  lifecyclemodel: "lifecyclemodels",
};

const ROOT_KEY_BY_TYPE: Record<string, string> = {
  contact: "contactDataSet",
  source: "sourceDataSet",
  unitgroup: "unitGroupDataSet",
  flowproperty: "flowPropertyDataSet",
  flow: "flowDataSet",
  process: "processDataSet",
  lifecyclemodel: "lifeCycleModelDataSet",
};

export function writeTypedV4DryRunFixture(input: {
  outDir: string;
  rowsFile: string;
  datasetType: string;
  reportPath?: string;
}): { dryRunReport: string; progressPath: string; failuresPath: string } {
  const rows = readRows(input.rowsFile);
  const inputSha256 = createHash("sha256").update(fs.readFileSync(input.rowsFile)).digest("hex");
  const isFlow = input.datasetType === "flow";
  const prepared = rows.map((row, row_index) => {
    const detected =
      input.datasetType === "support" || input.datasetType === "auto"
        ? (detectDatasetType(row) ?? "contact")
        : input.datasetType;
    const identity = datasetIdentity(row, row_index, detected);
    const payload = unwrapDatasetPayload(row, detected);
    return {
      row_index,
      id: identity.id,
      version: identity.version,
      type: detected,
      table: TABLE_BY_TYPE[detected] ?? "processes",
      payload_sha256: canonicalPayloadSha256(payload),
      status: "prepared",
      operation: isFlow ? "validation_prepared" : "save_draft_prepared",
    };
  });
  if (isFlow) {
    const progressPath = path.join(input.outDir, "success-list.json");
    const failuresPath = path.join(input.outDir, "remote-failed.jsonl");
    const dryRunReport =
      input.reportPath ??
      path.join(input.outDir, "flows_tidas_sdk_plus_classification_mcp_sync_report.json");
    writeJson(progressPath, prepared);
    writeJsonLines(failuresPath, []);
    writeJson(dryRunReport, {
      schema: "tiangong-foundry.typed-cli-v4-dry-run.v1",
      schema_version: 1,
      status: "completed",
      mode: "dry_run",
      dry_run: true,
      commit: false,
      requested_type: "flow",
      input_path: rel(input.rowsFile),
      rows_file: rel(input.rowsFile),
      input_sha256: inputSha256,
      counts: { selected: rows.length, prepared: prepared.length, executed: 0, failed: 0 },
      files: {
        report: rel(dryRunReport),
        success_list: rel(progressPath),
        remote_failed: rel(failuresPath),
      },
    });
    return { dryRunReport, progressPath, failuresPath };
  }
  const subdir =
    input.datasetType === "process"
      ? "save-draft-rpc"
      : input.datasetType === "lifecyclemodel"
        ? "save-draft-bundle"
        : "dataset-save-draft";
  const stageDir = path.join(input.outDir, "outputs", subdir);
  const progressPath = path.join(stageDir, "progress.jsonl");
  const failuresPath = path.join(stageDir, "failures.jsonl");
  const dryRunReport = input.reportPath ?? path.join(stageDir, "summary.json");
  writeJsonLines(progressPath, prepared);
  writeJsonLines(failuresPath, []);
  writeJson(dryRunReport, {
    schema: "tiangong-foundry.typed-cli-v4-dry-run.v1",
    schema_version: 1,
    status: "completed",
    mode: "dry_run",
    dry_run: true,
    commit: false,
    requested_type: input.datasetType,
    input_path: rel(input.rowsFile),
    rows_file: rel(input.rowsFile),
    input_sha256: inputSha256,
    counts: { selected: rows.length, prepared: prepared.length, executed: 0, failed: 0 },
    files: {
      progress_jsonl: rel(progressPath),
      failures_jsonl: rel(failuresPath),
      summary_json: rel(dryRunReport),
    },
  });
  return { dryRunReport, progressPath, failuresPath };
}

export function writeTypedV4RemoteVerifyFixture(input: {
  outDir: string;
  rowsFile: string;
  datasetType: string;
  targetUserId: string;
  referenceChecks?: Record<string, unknown>[];
  blockers?: Record<string, unknown>[];
  status?: string;
  environment?: string;
}): { remoteVerifyReport: string; checksFile: string; blockersFile: string } {
  const rows = readRows(input.rowsFile);
  const inputSha256 = createHash("sha256").update(fs.readFileSync(input.rowsFile)).digest("hex");
  const rootChecks = rows.map((row, row_index) => {
    const detected =
      input.datasetType === "support" || input.datasetType === "auto"
        ? (detectDatasetType(row) ?? "contact")
        : input.datasetType;
    const identity = datasetIdentity(row, row_index, detected);
    return {
      row_index,
      role: "root",
      table: TABLE_BY_TYPE[detected] ?? "processes",
      id: identity.id,
      version: identity.version,
      path: `/${ROOT_KEY_BY_TYPE[detected] ?? "processDataSet"}`,
      status: "ok",
      exact_version: null,
      latest_version: null,
    };
  });
  const refChecks = (input.referenceChecks ?? []).map((c) => ({
    exact_version: c.version ?? "00.00.001",
    latest_version: c.latest_version ?? c.version ?? "00.00.001",
    remote_state_code: 100,
    remote_user_id: null,
    ...c,
  }));
  const allChecks = [...rootChecks, ...refChecks];
  const blockers = input.blockers ?? [];
  const checksFile = path.join(input.outDir, "remote-verification.jsonl");
  const blockersFile = path.join(input.outDir, "blockers.jsonl");
  const remoteVerifyReport = path.join(input.outDir, "remote-verification-report.json");
  writeJsonLines(checksFile, allChecks);
  writeJsonLines(blockersFile, blockers);
  writeJson(remoteVerifyReport, {
    schema: "tiangong-foundry.typed-cli-v4-remote-verify.v1",
    schema_version: 1,
    status:
      input.status ??
      (blockers.length > 0 ? "blocked_remote_verification" : "passed_remote_verification"),
    environment: input.environment ?? "https://fixture.supabase.co",
    root_policy: "candidate",
    compare_root_payload: false,
    target_user_id: input.targetUserId,
    state_code: 0,
    input_path: rel(input.rowsFile),
    input_sha256: inputSha256,
    counts: {
      rows: rows.length,
      references: refChecks.length,
      checked: allChecks.length,
      blockers: blockers.length,
      root_readback_checks: 0,
      root_payload_mismatches: 0,
    },
    blockers,
    files: { checks: rel(checksFile), blockers: rel(blockersFile) },
  });
  return { remoteVerifyReport, checksFile, blockersFile };
}
