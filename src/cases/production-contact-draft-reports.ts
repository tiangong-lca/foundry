import path from "node:path";
import { validateTypedV4MutationEnvelope } from "../lib/finalize-owners/typed-cli-v4-envelope.ts";
import { sha256Json, stableJson } from "../lib/identity-preflight-proof.ts";
import {
  cliContentDigest,
  contactPayload,
  parseSingleJsonLine,
  safeChildCode,
  signalExitCode,
  type OwnershipContactRef,
} from "./production-contact-draft-artifacts.ts";
import {
  fail,
  isRecord,
  token,
  type ArtifactFact,
  type JsonRecord,
} from "./production-contact-draft-runtime.ts";

export {
  cliContentDigest,
  contactPayload,
  parseSingleJsonLine,
  safeChildCode,
  signalExitCode,
  type OwnershipContactRef,
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const VERSION_PATTERN = /^\d{2}\.\d{2}\.\d{3}$/u;

const numberAt = (value: unknown, label: string): number =>
  typeof value === "number" && Number.isFinite(value)
    ? value
    : fail(`Expected numeric ${label}.`, "CASE_REPORT_INVALID");

const recordAt = (value: unknown, label: string): JsonRecord =>
  isRecord(value) ? value : fail(`Expected object ${label}.`, "CASE_REPORT_INVALID");

const arrayAt = (value: unknown, label: string): unknown[] =>
  Array.isArray(value) ? value : fail(`Expected array ${label}.`, "CASE_REPORT_INVALID");

function assertEnvironmentMatches(
  context: JsonRecord,
  expectedEnvironment: string,
  code: string,
  message: string,
): void {
  const actual = token(context.environment);
  if (!actual) return fail(message, code);
  try {
    const parsed = new URL(actual);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username ||
      parsed.password ||
      parsed.origin !== expectedEnvironment
    ) {
      return fail(message, code);
    }
  } catch {
    return fail(message, code);
  }
}

const assertCompletedEnvelope = (
  report: JsonRecord,
  operation: string,
  outcome: string,
  code: string,
  message: string,
) => {
  if (
    report.schemaVersion !== 1 ||
    report.operation !== operation ||
    report.status !== "completed" ||
    report.outcome !== outcome ||
    report.error !== null
  ) {
    return fail(message, code);
  }
  return {
    data: recordAt(report.data, `${operation} data`),
    context: recordAt(report.context, `${operation} context`),
    completeness: recordAt(report.completeness, `${operation} completeness`),
    artifacts: arrayAt(report.artifacts, `${operation} artifacts`),
  };
};

const REQUIRED_VALIDATION_LAYERS = [
  "schema",
  "authoring_evidence",
  "content",
  "multilingual",
] as const;
const isExactValidationChecks = (v: unknown) =>
  Array.isArray(v) && v.length === 2 && v[0] === "schema" && v[1] === "business";

function assertValidationLayersPassed(layers: JsonRecord, requireIssuesArray: boolean): void {
  for (const required of REQUIRED_VALIDATION_LAYERS) {
    if (!Object.hasOwn(layers, required))
      return fail(
        `Offline contact validation omitted required layer '${required}'.`,
        "CASE_OFFLINE_VALIDATE_FAILED",
      );
  }
  for (const [name, raw] of Object.entries(layers)) {
    const layer = recordAt(raw, `validation layer ${name}`);
    if (layer.status !== "passed" || numberAt(layer.issue_count, `${name} issue_count`) !== 0)
      return fail(
        `Offline contact validation layer ${name} did not pass cleanly.`,
        "CASE_OFFLINE_VALIDATE_FAILED",
      );
    if (requireIssuesArray && !Array.isArray(layer.issues))
      return fail(
        `Offline contact validation disk layer ${name} omitted issues array.`,
        "CASE_OFFLINE_VALIDATE_FAILED",
      );
    if (layer.issues !== undefined && arrayAt(layer.issues, `${name} issues`).length !== 0)
      return fail(
        `Offline contact validation layer ${name} reported issues.`,
        "CASE_OFFLINE_VALIDATE_FAILED",
      );
  }
}

export function validateValidationReport(
  report: JsonRecord,
  diskValidation: JsonRecord,
  contactId: string,
  payloadSha256: string,
  contentDigest: string,
): void {
  const { data, context } = assertCompletedEnvelope(
    report,
    "dataset contact validate",
    "validation_passed",
    "CASE_OFFLINE_VALIDATE_FAILED",
    "Offline contact validation did not pass.",
  );
  const validation = recordAt(data.validation, "validation");
  const effectiveInput = recordAt(context.effectiveInput, "validation effectiveInput");
  if (
    !isExactValidationChecks(effectiveInput.checks) ||
    !isExactValidationChecks(validation.checks) ||
    effectiveInput.contentDigest !== contentDigest ||
    validation.id !== contactId ||
    validation.version !== "00.00.001" ||
    validation.type !== "contact" ||
    validation.status !== "passed" ||
    numberAt(validation.issue_count, "validation issue_count") !== 0 ||
    arrayAt(validation.issues, "validation issues").length !== 0 ||
    validation.payload_sha256 !== payloadSha256
  ) {
    return fail(
      "Offline contact validation did not pass exactly one matching candidate.",
      "CASE_OFFLINE_VALIDATE_FAILED",
    );
  }
  assertValidationLayersPassed(recordAt(validation.validation_layers, "validation layers"), false);
  if (
    diskValidation.id !== validation.id ||
    diskValidation.version !== validation.version ||
    diskValidation.type !== validation.type ||
    diskValidation.status !== validation.status ||
    !isExactValidationChecks(diskValidation.checks) ||
    numberAt(diskValidation.issue_count, "disk validation issue_count") !== 0 ||
    arrayAt(diskValidation.issues, "disk validation issues").length !== 0 ||
    diskValidation.payload_sha256 !== payloadSha256 ||
    stableJson(diskValidation.checks) !== stableJson(validation.checks)
  ) {
    return fail(
      "CLI stdout and disk report differ at offline-validate.",
      "CASE_DISK_REPORT_MISMATCH",
    );
  }
  assertValidationLayersPassed(recordAt(diskValidation.validation_layers, "disk layers"), true);
}

function hasConsistentListCompleteness(completeness: JsonRecord, itemCount: number): boolean {
  if (completeness.returned !== itemCount || completeness.truncated !== false) return false;
  if (typeof completeness.hasMore !== "boolean") return false;
  if (completeness.hasMore) {
    if (typeof completeness.nextCursor !== "string" || !completeness.nextCursor.trim()) {
      return false;
    }
  } else if (completeness.nextCursor !== null) {
    return false;
  }
  if (completeness.total !== undefined && completeness.total !== null) {
    if (
      typeof completeness.total !== "number" ||
      !Number.isInteger(completeness.total) ||
      completeness.total < itemCount ||
      completeness.hasMore !== itemCount < completeness.total
    ) {
      return false;
    }
  }
  return true;
}

export function validatePublicFlowRead(report: JsonRecord, expectedEnvironment: string): void {
  const { data, context, completeness } = assertCompletedEnvelope(
    report,
    "dataset flow list",
    "datasets_listed",
    "CASE_PUBLIC_READ_FAILED",
    "Public flow read did not complete cleanly.",
  );
  assertEnvironmentMatches(
    context,
    expectedEnvironment,
    "CASE_PUBLIC_READ_FAILED",
    "Public flow read environment did not match the target project.",
  );
  const effectiveInput = recordAt(context.effectiveInput, "flow list effectiveInput");
  const items = arrayAt(data.items, "flow list items");
  if (
    effectiveInput.type !== "flow" ||
    effectiveInput.action !== "list" ||
    (effectiveInput.owner !== undefined && effectiveInput.owner !== null) ||
    numberAt(effectiveInput.state, "flow list state") !== 100 ||
    numberAt(effectiveInput.limit, "flow list limit") !== 1 ||
    items.length !== 1 ||
    !hasConsistentListCompleteness(completeness, items.length) ||
    items.some((item) => !isRecord(item) || item.type !== "flow" || item.stateCode !== 100)
  ) {
    return fail(
      "Public flow read was not the exact bounded state-100 case.",
      "CASE_PUBLIC_READ_FAILED",
    );
  }
}

function hasUnfilteredProbeInput(input: JsonRecord): boolean {
  return (
    (input.owner === undefined || input.owner === null) &&
    (input.state === undefined || input.state === null) &&
    (input.fields === undefined || input.fields === null)
  );
}

function hasConsistentGetSubject(context: JsonRecord, subject: JsonRecord): boolean {
  const subjects = Array.isArray(context.subjects) ? context.subjects : null;
  const only = subjects?.length === 1 && isRecord(subjects[0]) ? subjects[0] : null;
  return Boolean(
    only &&
    only.type === subject.type &&
    only.id === subject.id &&
    only.version === subject.version &&
    only.owner === subject.owner &&
    only.stateCode === subject.stateCode,
  );
}

function hasSingleGetCompleteness(c: JsonRecord): boolean {
  return (
    c.returned === 1 &&
    (c.total === undefined || c.total === 1) &&
    c.hasMore === false &&
    c.nextCursor === null &&
    c.truncated === false
  );
}

export function validateApprovedOwnershipContactGet(
  report: JsonRecord,
  expectedEnvironment: string,
  expectedRef: OwnershipContactRef,
  userId: string,
  candidateId: string,
): OwnershipContactRef {
  const { data, context, completeness } = assertCompletedEnvelope(
    report,
    "dataset contact get",
    "dataset_read",
    "CASE_OWNERSHIP_CONTACT_INVALID",
    "Approved ownership contact lookup did not complete cleanly.",
  );
  assertEnvironmentMatches(
    context,
    expectedEnvironment,
    "CASE_OWNERSHIP_CONTACT_INVALID",
    "Approved ownership contact environment did not match the target project.",
  );
  const effectiveInput = recordAt(context.effectiveInput, "ownership contact effectiveInput");
  const subject = recordAt(data.subject, "ownership contact subject");
  const visible =
    subject.stateCode === 100 || (subject.stateCode === 0 && subject.owner === userId);
  if (
    effectiveInput.type !== "contact" ||
    effectiveInput.action !== "get" ||
    !hasUnfilteredProbeInput(effectiveInput) ||
    effectiveInput.id !== expectedRef.id ||
    effectiveInput.version !== expectedRef.version ||
    !hasSingleGetCompleteness(completeness) ||
    !hasConsistentGetSubject(context, subject) ||
    subject.type !== "contact" ||
    subject.id !== expectedRef.id ||
    subject.version !== expectedRef.version ||
    subject.id.toLowerCase() === candidateId.toLowerCase() ||
    !visible
  ) {
    return fail(
      "Approved ownership contact did not verify as an existing published or owner-draft contact.",
      "CASE_OWNERSHIP_CONTACT_INVALID",
    );
  }
  return expectedRef;
}

export function validateSelfOwnershipContactRead(
  report: JsonRecord,
  userId: string,
  expectedEnvironment: string,
  candidateId: string,
): OwnershipContactRef {
  const { data, context, completeness } = assertCompletedEnvelope(
    report,
    "dataset contact list",
    "datasets_listed",
    "CASE_OWNERSHIP_CONTACT_REQUIRED",
    "Owner contact lookup did not complete cleanly.",
  );
  assertEnvironmentMatches(
    context,
    expectedEnvironment,
    "CASE_OWNERSHIP_CONTACT_REQUIRED",
    "Owner contact lookup environment did not match the target project.",
  );
  const effectiveInput = recordAt(context.effectiveInput, "contact list effectiveInput");
  const items = arrayAt(data.items, "contact list items");
  if (!hasConsistentListCompleteness(completeness, items.length)) {
    return fail(
      "Owner contact lookup returned inconsistent completeness metadata.",
      "CASE_OWNERSHIP_CONTACT_REQUIRED",
    );
  }
  const first = items.length === 1 && isRecord(items[0]) ? items[0] : null;
  const ownerId = first ? token(first.id) : null;
  const ownerVersion = first ? token(first.version) : null;
  if (
    effectiveInput.type !== "contact" ||
    effectiveInput.action !== "list" ||
    effectiveInput.owner !== userId ||
    numberAt(effectiveInput.state, "contact list state") !== 0 ||
    numberAt(effectiveInput.limit, "contact list limit") !== 1 ||
    !first ||
    first.type !== "contact" ||
    first.owner !== userId ||
    first.stateCode !== 0 ||
    !ownerId ||
    !UUID_PATTERN.test(ownerId) ||
    ownerId.toLowerCase() === candidateId.toLowerCase() ||
    !ownerVersion ||
    !VERSION_PATTERN.test(ownerVersion)
  ) {
    return fail(
      "No verified owner-owned contact exists; bind FOUNDRY_CASE_OWNERSHIP_CONTACT_ID and FOUNDRY_CASE_OWNERSHIP_CONTACT_VERSION in the private case env.",
      "CASE_OWNERSHIP_CONTACT_REQUIRED",
    );
  }
  return { id: ownerId.toLowerCase(), version: ownerVersion };
}

export function validateSelfDraftRead(
  report: JsonRecord,
  userId: string,
  expectedEnvironment: string,
): void {
  const { data, context, completeness } = assertCompletedEnvelope(
    report,
    "dataset process list",
    "datasets_listed",
    "CASE_SELF_DRAFT_READ_FAILED",
    "Self-draft read did not complete cleanly.",
  );
  assertEnvironmentMatches(
    context,
    expectedEnvironment,
    "CASE_SELF_DRAFT_READ_FAILED",
    "Self-draft read environment did not match the target project.",
  );
  const effectiveInput = recordAt(context.effectiveInput, "process list effectiveInput");
  const items = arrayAt(data.items, "process list items");
  if (
    effectiveInput.type !== "process" ||
    effectiveInput.action !== "list" ||
    effectiveInput.owner !== userId ||
    numberAt(effectiveInput.state, "process list state") !== 0 ||
    numberAt(effectiveInput.limit, "process list limit") !== 1 ||
    items.length > 1 ||
    !hasConsistentListCompleteness(completeness, items.length) ||
    items.some(
      (item) =>
        !isRecord(item) || item.type !== "process" || item.owner !== userId || item.stateCode !== 0,
    )
  ) {
    return fail(
      "Self-draft read escaped the exact owner/state scope.",
      "CASE_SELF_DRAFT_READ_FAILED",
    );
  }
}

export function validatePrewriteAbsentGet(
  report: JsonRecord,
  contactId: string,
  expectedEnvironment: string,
): void {
  const error = isRecord(report.error) ? report.error : null;
  const context = isRecord(report.context) ? report.context : null;
  const completeness = isRecord(report.completeness) ? report.completeness : null;
  const effectiveInput =
    context && isRecord(context.effectiveInput) ? context.effectiveInput : null;
  if (context) {
    assertEnvironmentMatches(
      context,
      expectedEnvironment,
      "CASE_PREWRITE_COLLISION",
      "Prewrite lookup environment did not match the target project.",
    );
  }
  const data = isRecord(report.data) ? report.data : null;
  const hasEmptyAbsentData =
    data !== null && Object.keys(data).length === 0 && context?.subjects === undefined;
  if (
    report.schemaVersion !== 1 ||
    report.operation !== "dataset contact get" ||
    report.status !== "failed" ||
    report.outcome !== "not_found_or_not_visible" ||
    error?.category !== "not_found_or_not_visible" ||
    error?.code !== "DATASET_NOT_FOUND" ||
    !hasEmptyAbsentData ||
    !context ||
    !completeness ||
    completeness.returned !== 0 ||
    completeness.total !== 0 ||
    completeness.hasMore !== false ||
    completeness.nextCursor !== null ||
    completeness.truncated !== false ||
    effectiveInput?.type !== "contact" ||
    effectiveInput?.action !== "get" ||
    !effectiveInput ||
    !hasUnfilteredProbeInput(effectiveInput) ||
    effectiveInput.id !== contactId ||
    effectiveInput.version !== "00.00.001"
  ) {
    return fail(
      "Prewrite verification did not prove an absent contact version.",
      "CASE_PREWRITE_COLLISION",
    );
  }
}

export function validatePrewriteAbsentVersions(
  report: JsonRecord,
  contactId: string,
  expectedEnvironment: string,
): void {
  const { data, context, completeness } = assertCompletedEnvelope(
    report,
    "dataset contact versions",
    "datasets_listed",
    "CASE_PREWRITE_COLLISION",
    "Prewrite version probe did not complete cleanly.",
  );
  assertEnvironmentMatches(
    context,
    expectedEnvironment,
    "CASE_PREWRITE_COLLISION",
    "Prewrite version probe environment did not match the target project.",
  );
  const effectiveInput = recordAt(context.effectiveInput, "versions effectiveInput");
  const items = arrayAt(data.items, "contact versions items");
  if (
    effectiveInput.type !== "contact" ||
    effectiveInput.action !== "versions" ||
    effectiveInput.id !== contactId ||
    !hasUnfilteredProbeInput(effectiveInput) ||
    numberAt(effectiveInput.limit, "versions limit") !== 1 ||
    numberAt(completeness.returned, "versions returned") !== 0 ||
    completeness.total !== 0 ||
    completeness.hasMore !== false ||
    completeness.nextCursor !== null ||
    completeness.truncated !== false ||
    items.length !== 0 ||
    data.subject !== undefined ||
    data.content !== undefined ||
    context.subjects !== undefined ||
    Object.keys(data).some((k) => k !== "items")
  ) {
    return fail(
      "Prewrite verification did not prove complete absence of existing contact versions.",
      "CASE_PREWRITE_COLLISION",
    );
  }
}

function assertWriteIdentityBinding(
  data: JsonRecord,
  context: JsonRecord,
  contactId: string,
  userId: string,
  expectedEnvironment: string,
  requestId: string,
  contentDigest: string,
  code: string,
  message: string,
  exitCode = 1,
): void {
  const subject = recordAt(data.subject, "write subject");
  const actor = recordAt(context.actor, "write actor");
  const observation = isRecord(context.observation) ? context.observation : null;
  const effectiveInput = isRecord(context.effectiveInput) ? context.effectiveInput : null;
  if (
    subject.type !== "contact" ||
    subject.id !== contactId ||
    subject.version !== "00.00.001" ||
    data.contentDigest !== contentDigest ||
    context.environment !== expectedEnvironment ||
    actor.id !== userId ||
    actor.source !== "online" ||
    !observation ||
    observation.source !== "remote" ||
    context.requestId !== requestId ||
    !effectiveInput ||
    effectiveInput.id !== contactId ||
    effectiveInput.version !== "00.00.001" ||
    effectiveInput.action !== "create" ||
    effectiveInput.contentDigest !== contentDigest
  ) {
    return fail(message, code, exitCode);
  }
}

export function validateDryRun(
  report: JsonRecord,
  contactId: string,
  userId: string,
  expectedEnvironment: string,
  requestId: string,
  contentDigest: string,
): void {
  const { data, context, completeness } = assertCompletedEnvelope(
    report,
    "dataset contact create",
    "preview_completed",
    "CASE_DRY_RUN_FAILED",
    "Contact create dry-run did not pass.",
  );
  if (
    completeness.dryRun !== true ||
    (data.acknowledged !== undefined && data.acknowledged !== false) ||
    data.acknowledgement !== undefined ||
    data.readback !== undefined ||
    data.diagnostic !== undefined ||
    data.recovery !== undefined ||
    data.dispatched === true ||
    (data.stage !== undefined && data.stage !== "preflight")
  ) {
    return fail(
      "Contact create dry-run returned contradictory preview/mutation evidence.",
      "CASE_DRY_RUN_FAILED",
    );
  }
  assertWriteIdentityBinding(
    data,
    context,
    contactId,
    userId,
    expectedEnvironment,
    requestId,
    contentDigest,
    "CASE_DRY_RUN_FAILED",
    "Contact create dry-run binding drifted from the candidate request.",
  );
}

export function validateCommit(
  report: JsonRecord,
  contactId: string,
  userId: string,
  expectedEnvironment: string,
  requestId: string,
  contentDigest: string,
): void {
  const checked = validateTypedV4MutationEnvelope(report, {
    cliType: "contact",
    action: "create",
    expectedId: contactId,
    expectedVersion: "00.00.001",
    expectedUserId: userId,
    expectedOrigin: expectedEnvironment,
    expectedRequestId: requestId,
    expectedContentDigest: contentDigest,
    requireExactEnvironment: true,
  });
  if (!checked.ok) {
    return fail(checked.message, checked.code);
  }
}

export function validatePostwriteVerify(
  report: JsonRecord,
  diskContent: JsonRecord,
  diskFact: ArtifactFact,
  expectedOutputPath: string,
  expectedEnvironment: string,
  contactId: string,
  userId: string,
  payloadSha256: string,
): void {
  const { data, context, completeness, artifacts } = assertCompletedEnvelope(
    report,
    "dataset contact get",
    "dataset_read",
    "CASE_READBACK_FAILED",
    "Postwrite contact readback did not complete cleanly.",
  );
  assertEnvironmentMatches(
    context,
    expectedEnvironment,
    "CASE_READBACK_FAILED",
    "Postwrite readback environment did not match the target project.",
  );
  const effectiveInput = recordAt(context.effectiveInput, "postwrite effectiveInput");
  const subject = recordAt(data.subject, "postwrite subject");
  const matchingArtifact = artifacts.find(
    (entry) =>
      isRecord(entry) &&
      entry.purpose === "complete_result" &&
      typeof entry.path === "string" &&
      path.resolve(entry.path) === path.resolve(expectedOutputPath) &&
      entry.bytes === diskFact.bytes,
  );
  if (
    effectiveInput.type !== "contact" ||
    effectiveInput.action !== "get" ||
    !hasUnfilteredProbeInput(effectiveInput) ||
    effectiveInput.id !== contactId ||
    effectiveInput.version !== "00.00.001" ||
    !hasSingleGetCompleteness(completeness) ||
    !matchingArtifact ||
    !hasConsistentGetSubject(context, subject) ||
    subject.type !== "contact" ||
    subject.id !== contactId ||
    subject.version !== "00.00.001" ||
    subject.owner !== userId ||
    subject.stateCode !== 0 ||
    sha256Json(diskContent) !== payloadSha256
  ) {
    return fail(
      "Postwrite verification did not prove the unique owner draft.",
      "CASE_READBACK_FAILED",
    );
  }
  if (data.content !== undefined && stableJson(data.content) !== stableJson(diskContent)) {
    return fail(
      "CLI stdout and disk report differ at postwrite-verify.",
      "CASE_DISK_REPORT_MISMATCH",
    );
  }
}

export function validatePostwriteUniqueVersion(
  report: JsonRecord,
  contactId: string,
  userId: string,
  expectedEnvironment: string,
): void {
  const { data, context, completeness } = assertCompletedEnvelope(
    report,
    "dataset contact versions",
    "datasets_listed",
    "CASE_READBACK_FAILED",
    "Postwrite version uniqueness probe did not complete cleanly.",
  );
  assertEnvironmentMatches(
    context,
    expectedEnvironment,
    "CASE_READBACK_FAILED",
    "Postwrite version uniqueness probe environment did not match the target project.",
  );
  const effectiveInput = recordAt(context.effectiveInput, "postwrite versions effectiveInput");
  const items = arrayAt(data.items, "postwrite versions items");
  const only = items.length === 1 && isRecord(items[0]) ? items[0] : null;
  if (
    effectiveInput.type !== "contact" ||
    effectiveInput.action !== "versions" ||
    effectiveInput.id !== contactId ||
    !hasUnfilteredProbeInput(effectiveInput) ||
    numberAt(effectiveInput.limit, "postwrite versions limit") !== 2 ||
    numberAt(completeness.returned, "postwrite versions returned") !== 1 ||
    numberAt(completeness.total, "postwrite versions total") !== 1 ||
    completeness.hasMore !== false ||
    completeness.nextCursor !== null ||
    completeness.truncated !== false ||
    data.subject !== undefined ||
    data.content !== undefined ||
    context.subjects !== undefined ||
    Object.keys(data).some((k) => k !== "items") ||
    !only ||
    only.type !== "contact" ||
    only.id !== contactId ||
    only.version !== "00.00.001" ||
    only.owner !== userId ||
    only.stateCode !== 0
  ) {
    return fail(
      "Postwrite version uniqueness probe did not prove one unique owner draft.",
      "CASE_READBACK_FAILED",
    );
  }
}
