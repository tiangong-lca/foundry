import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveInstalledTiangongLcaCliPackage } from "../foundry-runtime-utils.ts";
import { redactArgv } from "./secret-redaction.ts";
import {
  detectRemovedV4BatchCommandWithInstalledCli,
  detectRemovedV4BatchForPrefixAndCliArgs,
} from "./typed-cli-v4-guard.ts";

export type TypedCliJsonRecord = Record<string, unknown>;

export type TypedCliRunner = (
  cliArgs: string[],
  errorMessage: string,
  temporary?: string,
) => {
  exitCode: number;
  report: TypedCliJsonRecord;
  stderr: string;
};

export type TypedCliResolution = {
  command: string;
  args: string[];
  package_version?: string | null;
};

export const TYPED_CLI_V4_DRY_RUN_SCHEMA = "tiangong-foundry.typed-cli-v4-dry-run.v1" as const;
export const CANONICAL_VERSION_PATTERN = /^\d{2}\.\d{2}\.\d{3}$/u;

export const DATASET_TABLES: Record<string, string> = {
  contact: "contacts",
  source: "sources",
  unitgroup: "unitgroups",
  flowproperty: "flowproperties",
  flow: "flows",
  process: "processes",
  lifecyclemodel: "lifecyclemodels",
  model: "lifecyclemodels",
  lciamethod: "lciamethods",
};

export const EXPECTED_ROOT_KEY_BY_CLI_TYPE: Record<string, string> = {
  contact: "contactDataSet",
  source: "sourceDataSet",
  unitgroup: "unitGroupDataSet",
  flowproperty: "flowPropertyDataSet",
  flow: "flowDataSet",
  process: "processDataSet",
  model: "lifeCycleModelDataSet",
  lciamethod: "LCIAMethodDataSet",
};

const INFO_KEY_BY_CLI_TYPE: Record<string, string> = {
  contact: "contactInformation",
  source: "sourceInformation",
  unitgroup: "unitGroupInformation",
  flowproperty: "flowPropertiesInformation",
  flow: "flowInformation",
  process: "processInformation",
  model: "lifeCycleModelInformation",
  lciamethod: "LCIAMethodInformation",
};

const VALIDATE_CLI_TYPES = new Set([
  "contact",
  "source",
  "unitgroup",
  "flowproperty",
  "flow",
  "process",
  "model",
  "lciamethod",
]);

const REMOTE_READ_CLI_TYPES = new Set([
  "contact",
  "source",
  "unitgroup",
  "flowproperty",
  "flow",
  "process",
  "model",
]);

export const WRITABLE_CLI_V4_TYPES = new Set(["contact", "source", "flow", "process", "model"]);

export function isTypedRecord(value: unknown): value is TypedCliJsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function cliTypeForValidation(datasetType: string): string | null {
  const normalized = datasetType.trim().toLowerCase();
  const mapped = normalized === "lifecyclemodel" ? "model" : normalized;
  return VALIDATE_CLI_TYPES.has(mapped) ? mapped : null;
}

export function cliTypeForRemoteRead(datasetType: string): string | null {
  const mapped = cliTypeForValidation(datasetType);
  return mapped && REMOTE_READ_CLI_TYPES.has(mapped) ? mapped : null;
}

export function extractOrigin(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

const PROJECT_REF_ASCII_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;

export function isValidSupabaseProjectRef(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && PROJECT_REF_ASCII_RE.test(trimmed);
}

export function isCanonicalCliToken(value: string): boolean {
  if (!value || value !== value.trim()) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

export function resolveAuthoritativeExpectedOrigin(input: {
  verifiedProjectRef?: unknown;
  callerEnvironment?: unknown;
  apiBaseUrl?: unknown;
}): {
  origin: string | null;
  verifiedOrigin: string | null;
  conflicts: Array<{ message: string; expected?: string | null; actual?: string | null }>;
} {
  const verifiedRef =
    typeof input.verifiedProjectRef === "string" ? input.verifiedProjectRef.trim() : "";
  const verifiedOrigin =
    verifiedRef && isValidSupabaseProjectRef(verifiedRef)
      ? extractOrigin(`https://${verifiedRef}.supabase.co`)
      : null;
  const rawCaller =
    typeof input.callerEnvironment === "string" ? input.callerEnvironment.trim() : "";
  const callerOrigin = rawCaller ? extractOrigin(rawCaller) : null;
  const rawApi = typeof input.apiBaseUrl === "string" ? input.apiBaseUrl.trim() : "";
  const apiOrigin = rawApi ? extractOrigin(rawApi) : null;
  const conflicts: Array<{ message: string; expected?: string | null; actual?: string | null }> =
    [];
  if (verifiedRef && !verifiedOrigin) {
    conflicts.push({
      message: "FOUNDRY_VERIFIED_PROJECT_REF did not yield a valid Supabase origin.",
      actual: "<invalid-project-ref>",
    });
  }
  if (rawCaller && !callerOrigin) {
    conflicts.push({
      message: "Caller expectedEnvironment must be a valid HTTP(S) origin.",
      actual: "<invalid-origin>",
    });
  }
  if (rawApi && !apiOrigin && !verifiedOrigin) {
    conflicts.push({
      message: "Configured TIANGONG_LCA_API_BASE_URL must be a valid HTTP(S) origin.",
      actual: "<invalid-origin>",
    });
  }
  if (verifiedOrigin && callerOrigin && callerOrigin !== verifiedOrigin) {
    conflicts.push({
      message:
        "Caller expectedEnvironment conflicts with receipt-verified FOUNDRY_VERIFIED_PROJECT_REF.",
      expected: verifiedOrigin,
      actual: callerOrigin,
    });
  }
  if (verifiedOrigin && rawApi && (!apiOrigin || apiOrigin !== verifiedOrigin)) {
    conflicts.push({
      message:
        "Configured TIANGONG_LCA_API_BASE_URL conflicts with receipt-verified FOUNDRY_VERIFIED_PROJECT_REF.",
      expected: verifiedOrigin,
      actual: apiOrigin ?? "<invalid-origin>",
    });
  }
  if (!verifiedOrigin && callerOrigin && rawApi && apiOrigin && apiOrigin !== callerOrigin) {
    conflicts.push({
      message: "Caller expectedEnvironment conflicts with configured TIANGONG_LCA_API_BASE_URL.",
      expected: callerOrigin,
      actual: apiOrigin,
    });
  }
  return conflicts.length > 0
    ? { origin: null, verifiedOrigin: null, conflicts }
    : {
        origin: verifiedOrigin ?? callerOrigin ?? apiOrigin ?? null,
        verifiedOrigin,
        conflicts,
      };
}

export function explicitEmbeddedIdentity(
  payload: unknown,
  datasetType: string,
): { id: string | null; version: string | null } {
  const cliType = cliTypeForValidation(datasetType);
  if (!cliType || !isTypedRecord(payload)) return { id: null, version: null };
  const rootKey = EXPECTED_ROOT_KEY_BY_CLI_TYPE[cliType];
  const infoKey = INFO_KEY_BY_CLI_TYPE[cliType];
  const root = isTypedRecord(payload[rootKey]) ? payload[rootKey] : null;
  if (!root) return { id: null, version: null };
  const infoContainer = isTypedRecord(root[infoKey]) ? root[infoKey] : null;
  const dataSetInfo =
    infoContainer &&
    (isTypedRecord(infoContainer.dataSetInformation)
      ? infoContainer.dataSetInformation
      : isTypedRecord(infoContainer["common:dataSetInformation"])
        ? infoContainer["common:dataSetInformation"]
        : null);
  const admin = isTypedRecord(root.administrativeInformation)
    ? root.administrativeInformation
    : null;
  const pub =
    admin &&
    (isTypedRecord(admin.publicationAndOwnership)
      ? admin.publicationAndOwnership
      : isTypedRecord(admin["common:publicationAndOwnership"])
        ? admin["common:publicationAndOwnership"]
        : null);
  const rawId = dataSetInfo?.["common:UUID"] ?? dataSetInfo?.UUID;
  const rawVersion = pub?.["common:dataSetVersion"] ?? pub?.dataSetVersion;
  const id = typeof rawId === "string" && rawId.trim() ? rawId.trim() : null;
  const version = typeof rawVersion === "string" && rawVersion.trim() ? rawVersion.trim() : null;
  return { id, version };
}

export function writeTypedJsonFile(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export function writeTypedJsonLinesFile(filePath: string, rows: readonly unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""),
    { mode: 0o600 },
  );
}

export function cliContentDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export type ParsedStrictCliArgs = {
  values: Map<string, string>;
  repeated: Map<string, string[]>;
  flags: Set<string>;
};

export function parseStrictCliStageArgs(
  argv: readonly string[],
  spec: {
    valueFlags: readonly string[];
    booleanFlags: readonly string[];
    repeatableValueFlags?: readonly string[];
  },
): ParsedStrictCliArgs {
  const valueSet = new Set(spec.valueFlags);
  const boolSet = new Set(spec.booleanFlags);
  const repeatSet = new Set(spec.repeatableValueFlags ?? []);
  const values = new Map<string, string>();
  const repeated = new Map<string, string[]>();
  const flags = new Set<string>();

  for (let i = 2; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith("--")) {
      throw new Error(`Unexpected positional argument in typed CLI stage: ${raw}`);
    }
    const eqIndex = raw.indexOf("=");
    const flag = eqIndex >= 0 ? raw.slice(0, eqIndex) : raw;
    const inlineValue = eqIndex >= 0 ? raw.slice(eqIndex + 1) : null;
    if (boolSet.has(flag)) {
      if (inlineValue !== null) {
        throw new Error(`Boolean option ${flag} does not accept an inline value.`);
      }
      if (flags.has(flag)) {
        throw new Error(`Duplicate boolean option ${flag} in typed CLI stage.`);
      }
      flags.add(flag);
      continue;
    }
    if (valueSet.has(flag) || repeatSet.has(flag)) {
      const value = inlineValue !== null ? inlineValue : argv[i + 1];
      if (inlineValue === null) i += 1;
      if (!value || value.startsWith("-") || !isCanonicalCliToken(value)) {
        throw new Error(`Option ${flag} requires a canonical non-flag value.`);
      }
      if (repeatSet.has(flag)) {
        const list = repeated.get(flag) ?? [];
        list.push(value);
        repeated.set(flag, list);
      } else {
        if (values.has(flag)) {
          throw new Error(`Duplicate option ${flag} in typed CLI stage.`);
        }
        values.set(flag, value);
      }
      continue;
    }
    throw new Error(`Unsupported option ${flag} in typed CLI 0.4.6 stage.`);
  }
  return { values, repeated, flags };
}

export type TypedV4MutationEnvelopeExpectation = {
  cliType: string;
  action: "create" | "save";
  expectedId: string;
  expectedVersion: string;
  expectedUserId: string;
  expectedOrigin: string;
  expectedRequestId: string;
  expectedContentDigest: string;
  requireExactEnvironment?: boolean;
};

export type TypedV4MutationValidationResult =
  { ok: true } | { ok: false; code: string; message: string };

export function validateTypedV4MutationEnvelope(
  report: unknown,
  expected: TypedV4MutationEnvelopeExpectation,
): TypedV4MutationValidationResult {
  const {
    cliType,
    action,
    expectedId,
    expectedVersion,
    expectedUserId,
    expectedOrigin,
    expectedRequestId,
    expectedContentDigest,
    requireExactEnvironment = false,
  } = expected;
  if (
    !isTypedRecord(report) ||
    report.schemaVersion !== 1 ||
    report.operation !== `dataset ${cliType} ${action}` ||
    report.status !== "completed" ||
    report.outcome !== "dataset_written" ||
    report.error !== null ||
    !isTypedRecord(report.data) ||
    !isTypedRecord(report.context) ||
    (report.data.diagnostic !== undefined && report.data.diagnostic !== null) ||
    (report.data.recovery !== undefined && report.data.recovery !== null) ||
    report.data.stage !== "readback" ||
    (report.data.dispatched !== undefined && report.data.dispatched !== true)
  ) {
    return {
      ok: false,
      code: "CASE_MUTATION_ENVELOPE_INVALID",
      message: "Dataset mutation returned an unconfirmed or ambiguous mutation outcome.",
    };
  }
  const data = report.data;
  const context = report.context;
  const completeness = isTypedRecord(report.completeness) ? report.completeness : null;
  const effectiveInput = isTypedRecord(context.effectiveInput) ? context.effectiveInput : null;
  if (
    !effectiveInput ||
    completeness?.dryRun === true ||
    data.dryRun === true ||
    effectiveInput.id !== expectedId ||
    effectiveInput.version !== expectedVersion ||
    effectiveInput.action !== action ||
    effectiveInput.contentDigest !== expectedContentDigest
  ) {
    return {
      ok: false,
      code: "CASE_MUTATION_EFFECTIVE_INPUT_MISMATCH",
      message: "Dataset mutation effectiveInput or dryRun flag contradicted the request.",
    };
  }
  if (data.contentDigest !== expectedContentDigest) {
    return {
      ok: false,
      code: "CASE_MUTATION_DIGEST_MISMATCH",
      message: "Dataset mutation contentDigest did not match the candidate.",
    };
  }
  const readback = isTypedRecord(data.readback) ? data.readback : null;
  const readbackSubject = readback && isTypedRecord(readback.subject) ? readback.subject : null;
  if (
    !readback ||
    !readbackSubject ||
    (readback.available !== undefined && readback.available !== true) ||
    (readback.establishesRequestOutcome !== undefined &&
      readback.establishesRequestOutcome !== true) ||
    (readback.ok !== undefined && readback.ok !== true) ||
    (readback.matches !== undefined && readback.matches !== true) ||
    readback.contentMatchesIntent !== true ||
    readbackSubject.type !== cliType ||
    readbackSubject.id !== expectedId ||
    readbackSubject.version !== expectedVersion
  ) {
    return {
      ok: false,
      code: "CASE_MUTATION_READBACK_SUBJECT_MISMATCH",
      message: "Dataset mutation did not prove exact intent-matching readback.",
    };
  }
  const subject = isTypedRecord(data.subject) ? data.subject : null;
  const actor = isTypedRecord(context.actor) ? context.actor : null;
  const observation = isTypedRecord(context.observation) ? context.observation : null;
  const ack = isTypedRecord(data.acknowledgement) ? data.acknowledgement : null;
  const ackData = ack && isTypedRecord(ack.data) ? ack.data : null;
  const observedOrigin = extractOrigin(context.environment);
  const envOk = requireExactEnvironment
    ? context.environment === expectedOrigin && observedOrigin === extractOrigin(expectedOrigin)
    : Boolean(observedOrigin) && observedOrigin === expectedOrigin;
  const ackInvalid =
    !ack ||
    ack.received !== true ||
    (ack.ok !== undefined && ack.ok !== true) ||
    (ack.accepted !== undefined && ack.accepted !== true) ||
    (ack.confirmed !== undefined && ack.confirmed !== true) ||
    (ack.id !== undefined && ack.id !== expectedId) ||
    (ack.version !== undefined && ack.version !== expectedVersion) ||
    (ack.data !== undefined &&
      ack.data !== null &&
      (!ackData ||
        ackData.id !== expectedId ||
        ackData.version !== expectedVersion ||
        (ackData.type !== undefined && ackData.type !== cliType)));
  if (
    !subject ||
    !actor ||
    actor.source !== "online" ||
    !observation ||
    observation.source !== "remote" ||
    subject.type !== cliType ||
    subject.id !== expectedId ||
    subject.version !== expectedVersion ||
    !envOk ||
    actor.id !== expectedUserId ||
    context.requestId !== expectedRequestId ||
    data.acknowledged !== true ||
    ackInvalid
  ) {
    return {
      ok: false,
      code: "CASE_MUTATION_BINDING_MISMATCH",
      message: "Dataset mutation subject or binding drifted from the mutation request.",
    };
  }
  return { ok: true };
}

export type ValidatedTypedV4Get =
  | { kind: "not_found"; environment: string }
  | {
      kind: "found";
      environment: string;
      subject: {
        type: string;
        id: string;
        version: string;
        owner: string | null;
        stateCode: number;
      };
      content: TypedCliJsonRecord;
    }
  | { kind: "invalid"; code: string };

export function validateTypedV4GetEnvelope(
  result: { exitCode: number; report: TypedCliJsonRecord },
  options: {
    cliType: string;
    expectedId: string;
    expectedVersion: string;
    allowLatest?: boolean;
    expectedOrigin: string | null;
  },
): ValidatedTypedV4Get {
  const { cliType, expectedId, expectedVersion, allowLatest = false, expectedOrigin } = options;
  const report = result.report;
  const context = isTypedRecord(report.context) ? report.context : null;
  const effectiveInput =
    context && isTypedRecord(context.effectiveInput) ? context.effectiveInput : null;
  const completeness = isTypedRecord(report.completeness) ? report.completeness : null;
  const observedOrigin = extractOrigin(context?.environment);
  if (
    report.schemaVersion !== 1 ||
    report.operation !== `dataset ${cliType} get` ||
    !observedOrigin ||
    (expectedOrigin && observedOrigin !== expectedOrigin) ||
    !effectiveInput ||
    effectiveInput.type !== cliType ||
    effectiveInput.action !== "get" ||
    effectiveInput.id !== expectedId ||
    effectiveInput.version !== expectedVersion ||
    effectiveInput.fields !== undefined ||
    (effectiveInput.owner !== undefined && effectiveInput.owner !== null) ||
    (effectiveInput.state !== undefined && effectiveInput.state !== null) ||
    !completeness
  ) {
    return { kind: "invalid", code: "remote_lookup_failed" };
  }
  const error = isTypedRecord(report.error) ? report.error : null;
  const data = isTypedRecord(report.data) ? report.data : null;
  const hasEmptyAbsentData =
    data !== null &&
    data.subject === undefined &&
    data.content === undefined &&
    Object.keys(data).length === 0 &&
    context?.subjects === undefined;
  if (
    result.exitCode === 1 &&
    report.status === "failed" &&
    report.outcome === "not_found_or_not_visible" &&
    error?.category === "not_found_or_not_visible" &&
    error?.code === "DATASET_NOT_FOUND" &&
    hasEmptyAbsentData &&
    completeness.returned === 0 &&
    completeness.total === 0 &&
    completeness.hasMore === false &&
    completeness.nextCursor === null &&
    completeness.truncated === false
  ) {
    return { kind: "not_found", environment: observedOrigin };
  }
  const subject = data && isTypedRecord(data.subject) ? data.subject : null;
  const contextSubjects = Array.isArray(context?.subjects) ? context.subjects : null;
  const contextSubject =
    contextSubjects && contextSubjects.length === 1 && isTypedRecord(contextSubjects[0])
      ? contextSubjects[0]
      : null;
  const subjectsConsistent = Boolean(
    subject &&
    contextSubject &&
    contextSubject.type === subject.type &&
    contextSubject.id === subject.id &&
    contextSubject.version === subject.version &&
    contextSubject.owner === subject.owner &&
    contextSubject.stateCode === subject.stateCode,
  );
  const content = data && isTypedRecord(data.content) ? data.content : null;
  const expectedRootKey = EXPECTED_ROOT_KEY_BY_CLI_TYPE[cliType];
  const validContentWrapper = Boolean(
    content && expectedRootKey && isTypedRecord(content[expectedRootKey]),
  );
  const validSubjectVersion =
    typeof subject?.version === "string" &&
    CANONICAL_VERSION_PATTERN.test(subject.version) &&
    (allowLatest || subject.version === expectedVersion);
  const embedded = validContentWrapper ? explicitEmbeddedIdentity(content, cliType) : null;
  const validEmbeddedIdentity = Boolean(
    embedded &&
    embedded.id === expectedId &&
    embedded.version !== null &&
    embedded.version === subject?.version,
  );
  const validFoundCompleteness =
    completeness.returned === 1 &&
    completeness.hasMore === false &&
    completeness.nextCursor === null &&
    completeness.truncated === false &&
    (completeness.total === undefined || completeness.total === 1);
  if (
    result.exitCode !== 0 ||
    report.status !== "completed" ||
    report.outcome !== "dataset_read" ||
    report.error !== null ||
    !validFoundCompleteness ||
    !subject ||
    !subjectsConsistent ||
    !validContentWrapper ||
    !validEmbeddedIdentity ||
    subject.type !== cliType ||
    subject.id !== expectedId ||
    !validSubjectVersion ||
    typeof subject.stateCode !== "number" ||
    !Number.isInteger(subject.stateCode) ||
    (subject.owner !== null && subject.owner !== undefined && typeof subject.owner !== "string")
  ) {
    return { kind: "invalid", code: "remote_lookup_failed" };
  }
  return {
    kind: "found",
    environment: observedOrigin,
    subject: {
      type: cliType,
      id: expectedId,
      version: subject.version as string,
      owner: typeof subject.owner === "string" ? subject.owner : null,
      stateCode: subject.stateCode,
    },
    content: content!,
  };
}

export function detectRemovedV4BatchCommand(
  command: readonly string[],
  options: {
    repoRoot?: string;
    cwd?: string;
    installedCli?: { binPath: string; packageRoot?: string; packageVersion: string } | null;
    env?: NodeJS.ProcessEnv;
  } = {},
): string | null {
  let installedCli = options.installedCli;
  if (installedCli === undefined) {
    try {
      installedCli = resolveInstalledTiangongLcaCliPackage();
    } catch {
      installedCli = null;
    }
  }
  return detectRemovedV4BatchCommandWithInstalledCli(command, {
    installedCli,
    repoRoot: options.repoRoot,
    cwd: options.cwd,
    env: options.env,
  });
}

export function detectRemovedV4BatchCommandWithPrefix(
  cliPrefix: readonly string[],
  cliArgs: readonly string[],
  options: {
    repoRoot?: string;
    cwd?: string;
    installedCli?: { binPath: string; packageRoot?: string; packageVersion: string } | null;
    env?: NodeJS.ProcessEnv;
  } = {},
): string | null {
  let installedCli = options.installedCli;
  if (installedCli === undefined) {
    try {
      installedCli = resolveInstalledTiangongLcaCliPackage();
    } catch {
      installedCli = null;
    }
  }
  return detectRemovedV4BatchForPrefixAndCliArgs(cliPrefix, cliArgs, {
    installedCli,
    repoRoot: options.repoRoot,
    cwd: options.cwd,
    env: options.env,
  });
}

type BatchStageResult = TypedCliJsonRecord & {
  stage: string;
  exit_code: number;
  spawned?: boolean;
};

export function guardV4LegacyBatchStage<
  TInput extends { stage: string; command: string[]; logDir: string },
>(
  runStage: (input: TInput) => Promise<BatchStageResult>,
  repoRoot?: string,
  env?: NodeJS.ProcessEnv,
): (input: TInput) => Promise<BatchStageResult> {
  return async (input) => {
    const removedVerb = detectRemovedV4BatchCommand(input.command, { repoRoot, env });
    if (removedVerb) {
      return {
        stage: input.stage,
        command: redactArgv(input.command),
        exit_code: 2,
        spawned: false,
        status: "failed",
        error_code: "cli_v4_legacy_batch_command_removed",
        message: `Installed @tiangong-lca/cli@0.4.6 removed legacy command '${removedVerb}'; use the public task workflow or upgrade to @tiangong-lca/cli with dataset batch-apply.`,
      };
    }
    return runStage(input);
  };
}
