import path from "node:path";
import { parseFoundryCommandSpec, type FoundryCommandSpec } from "@tiangong-lca/cli/command-spec";
import { assertFoundryCommandSpecArtifactsCurrent } from "../foundry-command-spec.ts";
import { resolveInstalledTiangongLcaCliPackage } from "../foundry-runtime-utils.ts";
import { assertReceiptBoundHandoffAccount } from "../production-case-policy.ts";
import {
  detectRemovedV4BatchCommand,
  isTypedRecord,
  resolveAuthoritativeExpectedOrigin,
  type TypedCliJsonRecord,
} from "./typed-cli-v4-envelope.ts";
import { expectedCommitSubdirs } from "./handoff-report-freshness.ts";
import {
  locateInstalledTiangongLcaCliBinary,
  resolveCommandTarget,
  resolveEffectiveCommandCwd,
  type ResolvedCommandTarget,
} from "./typed-cli-v4-guard.ts";
import {
  TYPED_WRITABLE_CLI_TYPES,
  snapshotStageOutputBeforeRun,
  snapshotVerifyReportBeforeRun,
  validateBoundRowsMatchScope,
  validateTypedV4CommitAndGetPair,
  verifyReadyScopeReadbackEvidence,
  verifyReadyScopeStageResult,
  type ExpectedScopeIdentity,
  type VerifyReportSnapshot,
} from "./typed-cli-v4-ready-readback.ts";
import { extractOptionValues } from "./typed-cli-v4-ready-commit.ts";
import {
  asNonEmptyString,
  extractPositionalVerbTokens,
  hasFlag,
  parsePlanArtifactFact,
  resolveVerifiedReadyScopeHandoffPlan,
  type BoundArtifactFact,
} from "./ready-scope-authority.ts";

export {
  snapshotStageOutputBeforeRun,
  snapshotVerifyReportBeforeRun,
  verifyReadyScopeReadbackEvidence,
  verifyReadyScopeStageResult,
  type ExpectedScopeIdentity,
  type VerifyReportSnapshot,
};

const LEGACY_COMMIT_VERBS = new Set([
  "dataset save-draft",
  "flow publish-version",
  "process save-draft",
  "lifecyclemodel save-draft",
]);
const LEGACY_VERIFY_VERBS = new Set(["dataset verify-remote"]);
const TYPED_COMMIT_ACTIONS = new Set(["create", "save"]);
const ALLOWED_ARTIFACT_ROLES = new Set([
  "final_rows",
  "execution_contract",
  "reference_intent",
  "reference_precommit",
  "reference_review",
]);
const HELP_OR_INFO_FLAGS = ["--help", "-h"] as const;
const MUTATING_TOKENS = new Set([
  "save-draft",
  "publish-version",
  "batch-apply",
  "create",
  "save",
  "update",
  "delete",
]);
const VERIFY_ONLY_TOKENS = new Set(["verify-remote", "validate"]);
const INPUT_CONSUMING_TOKENS = new Set([
  "save-draft",
  "publish-version",
  "verify-remote",
  "dataset-commit-handoff",
]);

function resolveInstalledForGuard(repoRoot: string) {
  try {
    return resolveInstalledTiangongLcaCliPackage();
  } catch {
    return locateInstalledTiangongLcaCliBinary(repoRoot);
  }
}

function artifactFactMatches(
  bound: BoundArtifactFact,
  expected: BoundArtifactFact,
  resolveArtifactPath: (artifactPath: string) => string | null,
): boolean {
  if (
    bound.role !== expected.role ||
    bound.bytes !== expected.bytes ||
    bound.sha256 !== expected.sha256
  ) {
    return false;
  }
  const boundAbs = resolveArtifactPath(bound.path);
  const expectedAbs = resolveArtifactPath(expected.path);
  return Boolean(boundAbs && expectedAbs && path.resolve(boundAbs) === path.resolve(expectedAbs));
}

function matchesDatasetTypeForCommit(
  datasetType: string,
  verb2: string,
  pos: readonly string[],
  argv: readonly string[],
): boolean {
  const expectedCliType = datasetType === "lifecyclemodel" ? "model" : datasetType;
  if (
    pos[0] === "dataset" &&
    pos[1] === expectedCliType &&
    TYPED_COMMIT_ACTIONS.has(pos[2] ?? "")
  ) {
    return true;
  }
  if (datasetType === "flow") {
    if (verb2 === "flow publish-version") return true;
    const types = extractOptionValues(argv, ["--type"]);
    return verb2 === "dataset save-draft" && types?.length === 1 && types[0] === "flow";
  }
  if (datasetType === "process") {
    if (verb2 === "process save-draft") return true;
    const types = extractOptionValues(argv, ["--type"]);
    return verb2 === "dataset save-draft" && types?.length === 1 && types[0] === "process";
  }
  if (datasetType === "lifecyclemodel") {
    if (verb2 === "lifecyclemodel save-draft") return true;
    const types = extractOptionValues(argv, ["--type"]);
    return verb2 === "dataset save-draft" && types?.length === 1 && types[0] === "lifecyclemodel";
  }
  if (["contact", "source", "unitgroup", "flowproperty", "support"].includes(datasetType)) {
    const types = extractOptionValues(argv, ["--type"]);
    if (verb2 !== "dataset save-draft" || !types || types.length !== 1) return false;
    return datasetType === "support"
      ? types[0] === "auto" || types[0] === "support"
      : types[0] === datasetType;
  }
  return false;
}

function classifyCliRole(target: ResolvedCommandTarget): {
  verb2: string;
  pos: string[];
  verbArgv: readonly string[];
  isLegacyCommit: boolean;
  isTypedCommit: boolean;
  isLegacyVerify: boolean;
  isTypedGetVerify: boolean;
  hasCliVerb: boolean;
} {
  const verbArgv =
    target.kind === "v4" || target.kind === "retained" || target.kind === "unqualified"
      ? target.verbArgv
      : [];
  const pos = extractPositionalVerbTokens(verbArgv, 3);
  const verb2 = pos.slice(0, 2).join(" ");
  const isLegacyCommit = LEGACY_COMMIT_VERBS.has(verb2);
  const isTypedCommit =
    pos[0] === "dataset" &&
    TYPED_WRITABLE_CLI_TYPES.has(pos[1] ?? "") &&
    TYPED_COMMIT_ACTIONS.has(pos[2] ?? "");
  const isLegacyVerify = LEGACY_VERIFY_VERBS.has(verb2);
  const isTypedGetVerify =
    pos[0] === "dataset" && TYPED_WRITABLE_CLI_TYPES.has(pos[1] ?? "") && pos[2] === "get";
  return {
    verb2,
    pos,
    verbArgv,
    isLegacyCommit,
    isTypedCommit,
    isLegacyVerify,
    isTypedGetVerify,
    hasCliVerb: isLegacyCommit || isTypedCommit || isLegacyVerify || isTypedGetVerify,
  };
}

export function commandSpecArtifactsMatch(
  commitSpec: FoundryCommandSpec,
  verifySpec: FoundryCommandSpec,
  options: {
    cwd: string;
    repoRoot?: string;
    env?: NodeJS.ProcessEnv;
    resolveArtifactPath: (artifactPath: string) => string | null;
    requireInputArgs?: boolean;
    handoffPlan?: TypedCliJsonRecord | null;
    allowUnrecognizedScopeCommands?: boolean;
    expectedScope?: ExpectedScopeIdentity | null;
  },
): boolean {
  if (commitSpec.sha256 === verifySpec.sha256) return false;
  if (
    JSON.stringify([commitSpec.executable, ...commitSpec.argv]) ===
    JSON.stringify([verifySpec.executable, ...verifySpec.argv])
  ) {
    return false;
  }
  if (
    hasFlag(commitSpec.argv, HELP_OR_INFO_FLAGS) ||
    hasFlag(verifySpec.argv, HELP_OR_INFO_FLAGS)
  ) {
    return false;
  }

  const key = (a: BoundArtifactFact) => `${a.role}|${a.path}|${a.bytes}|${a.sha256}`;
  const commitArtifacts = commitSpec.binding.artifacts;
  const verifyArtifacts = verifySpec.binding.artifacts;
  if (commitArtifacts.length === 0 || verifyArtifacts.length === 0) return false;
  const primaryRole =
    commitArtifacts.some((a) => a.role === "final_rows") ||
    verifyArtifacts.some((a) => a.role === "final_rows")
      ? "final_rows"
      : "scope_rows";
  if (primaryRole === "scope_rows" && !options.allowUnrecognizedScopeCommands) return false;
  const commitPrimary = commitArtifacts.filter((a) => a.role === primaryRole);
  const verifyPrimary = verifyArtifacts.filter((a) => a.role === primaryRole);
  if (commitPrimary.length !== 1 || verifyPrimary.length !== 1) return false;
  if (key(commitPrimary[0]) !== key(verifyPrimary[0])) return false;

  const expectedResolved = options.resolveArtifactPath(commitPrimary[0].path);
  if (!expectedResolved) return false;
  const expectedAbs = path.resolve(expectedResolved);

  const repoRoot = options.repoRoot ?? options.cwd;
  const installedCli = resolveInstalledForGuard(repoRoot);
  const commitCmd = [commitSpec.executable, ...commitSpec.argv];
  const verifyCmd = [verifySpec.executable, ...verifySpec.argv];
  const commitCwd = resolveEffectiveCommandCwd(commitCmd, options.cwd);
  const verifyCwd = resolveEffectiveCommandCwd(verifyCmd, options.cwd);
  if (!commitCwd || !verifyCwd) return false;

  const commitTarget = resolveCommandTarget(commitCmd, {
    installedCli,
    repoRoot,
    cwd: options.cwd,
    env: options.env,
    strictExecution: true,
  });
  const verifyTarget = resolveCommandTarget(verifyCmd, {
    installedCli,
    repoRoot,
    cwd: options.cwd,
    env: options.env,
    strictExecution: true,
  });
  if (
    commitTarget.kind === "ambiguous" ||
    commitTarget.kind === "empty" ||
    verifyTarget.kind === "ambiguous" ||
    verifyTarget.kind === "empty"
  ) {
    return false;
  }

  const commitRole = classifyCliRole(commitTarget);
  const verifyRole = classifyCliRole(verifyTarget);
  const plan = options.handoffPlan ?? null;
  const strictCliRoles = Boolean(
    !options.allowUnrecognizedScopeCommands ||
    primaryRole === "final_rows" ||
    plan ||
    commitTarget.kind === "v4" ||
    commitTarget.kind === "retained" ||
    verifyTarget.kind === "v4" ||
    verifyTarget.kind === "retained" ||
    commitRole.hasCliVerb ||
    verifyRole.hasCliVerb,
  );

  // Role separation: commit must not be dry-run/verify; verify must not mutate.
  if (
    hasFlag(commitSpec.argv, ["--dry-run", "--compare-root-payload", "--reference-intent-file"]) ||
    commitRole.isLegacyVerify ||
    commitRole.isTypedGetVerify ||
    commitSpec.argv.some((t) => VERIFY_ONLY_TOKENS.has(t))
  ) {
    return false;
  }
  if (
    hasFlag(verifySpec.argv, [
      "--commit",
      "--execute",
      "--apply",
      "--execution-contract",
      "--execution-contract-file",
    ]) ||
    verifyRole.isLegacyCommit ||
    verifyRole.isTypedCommit ||
    verifySpec.argv.some((t) => MUTATING_TOKENS.has(t))
  ) {
    return false;
  }

  const isTypedPairCandidate =
    commitTarget.kind === "v4" &&
    commitRole.isTypedCommit &&
    verifyTarget.kind === "v4" &&
    verifyRole.isTypedGetVerify &&
    commitRole.pos[1] === verifyRole.pos[1];

  // Symmetric & allowlisted artifact sets (typed commit adds one typed_write_request artifact).
  const isAllowedRole = (role: string, isCommit: boolean): boolean =>
    ALLOWED_ARTIFACT_ROLES.has(role) ||
    (role === "scope_rows" && Boolean(options.allowUnrecognizedScopeCommands)) ||
    (role === "typed_write_request" && isCommit && isTypedPairCandidate);
  if (
    commitArtifacts.some((a) => !isAllowedRole(a.role, true)) ||
    verifyArtifacts.some((a) => !isAllowedRole(a.role, false))
  ) {
    return false;
  }
  const commitShared = commitArtifacts.filter((a) => a.role !== "typed_write_request");
  const commitSharedKeys = new Set(commitShared.map(key));
  const verifyKeys = new Set(verifyArtifacts.map(key));
  if (
    commitSharedKeys.size !== commitShared.length ||
    verifyKeys.size !== verifyArtifacts.length ||
    commitSharedKeys.size !== verifyKeys.size ||
    !commitShared.every((a) => verifyKeys.has(key(a)))
  ) {
    return false;
  }

  if (options.expectedScope && strictCliRoles) {
    if (
      primaryRole !== "final_rows" ||
      !validateBoundRowsMatchScope(expectedAbs, options.expectedScope)
    ) {
      return false;
    }
  }

  const guard = isTypedRecord(plan?.account_write_guard) ? plan.account_write_guard : null;
  const verifiedEnvUser = asNonEmptyString(options.env?.FOUNDRY_VERIFIED_USER_ID);
  const verifiedEnvProject = asNonEmptyString(options.env?.FOUNDRY_VERIFIED_PROJECT_REF);
  const planProjectRef = asNonEmptyString(plan?.verified_project_ref);
  const authUsers = [
    verifiedEnvUser,
    asNonEmptyString(plan?.verified_user_id),
    asNonEmptyString(plan?.target_user_id),
    asNonEmptyString(guard?.target_user_id),
    asNonEmptyString(options.env?.FOUNDRY_TARGET_USER_ID),
  ].filter((u): u is string => Boolean(u));
  if (new Set(authUsers).size > 1) return false;
  if (planProjectRef && verifiedEnvProject && planProjectRef !== verifiedEnvProject) return false;
  const authoritativeUser = verifiedEnvUser;
  const originRes = resolveAuthoritativeExpectedOrigin({
    verifiedProjectRef: verifiedEnvProject ?? planProjectRef,
    apiBaseUrl: options.env?.TIANGONG_LCA_API_BASE_URL,
  });
  if (originRes.conflicts.length > 0) return false;
  if (strictCliRoles && (!authoritativeUser || !verifiedEnvProject || !originRes.verifiedOrigin)) {
    return false;
  }
  if (strictCliRoles && plan) {
    try {
      assertReceiptBoundHandoffAccount(plan, options.env ?? {});
    } catch {
      return false;
    }
  }

  if (strictCliRoles) {
    const legacyPair =
      commitTarget.kind === "retained" &&
      verifyTarget.kind === "retained" &&
      commitTarget.binPath === verifyTarget.binPath &&
      commitTarget.packageVersion === verifyTarget.packageVersion &&
      commitRole.isLegacyCommit &&
      hasFlag(commitSpec.argv, ["--commit"]) &&
      verifyRole.isLegacyVerify &&
      hasFlag(verifySpec.argv, ["--compare-root-payload"]);
    const commitReqArtifacts = commitArtifacts.filter((a) => a.role === "typed_write_request");
    const typedPair =
      isTypedPairCandidate &&
      commitTarget.kind === "v4" &&
      verifyTarget.kind === "v4" &&
      commitTarget.binPath === verifyTarget.binPath &&
      commitReqArtifacts.length === 1 &&
      validateTypedV4CommitAndGetPair({
        cliType: commitRole.pos[1],
        commitAction: commitRole.pos[2],
        commitVerbArgv: commitRole.verbArgv,
        verifyVerbArgv: verifyRole.verbArgv,
        commitCwd,
        rowsFile: expectedAbs,
        boundRequestArtifact: commitReqArtifacts[0],
        resolveArtifactPath: options.resolveArtifactPath,
        expectedUser: authoritativeUser,
        expectedOrigin: originRes.verifiedOrigin,
        requireAuthoritativeOriginAndActor: true,
      });
    if (!legacyPair && !typedPair) return false;
    const planType =
      asNonEmptyString(plan?.dataset_type) ?? options.expectedScope?.datasetType ?? null;
    if (
      planType &&
      !matchesDatasetTypeForCommit(planType, commitRole.verb2, commitRole.pos, commitSpec.argv)
    ) {
      return false;
    }
  }

  // Reconcile primary --input / --input-file arguments (skipped for typed commit/get, validated above).
  const requireInputs = Boolean(options.requireInputArgs || primaryRole === "final_rows");
  for (const [spec, effectiveCwd, skipPrimaryInput] of [
    [commitSpec, commitCwd, isTypedPairCandidate],
    [verifySpec, verifyCwd, verifyRole.isTypedGetVerify],
  ] as const) {
    if (skipPrimaryInput) continue;
    const inputArgs = extractOptionValues(spec.argv, ["--input", "--input-file"]);
    if (inputArgs === null) return false;
    const consumesInput =
      requireInputs || spec.argv.some((token) => INPUT_CONSUMING_TOKENS.has(token));
    if (consumesInput && inputArgs.length === 0) return false;
    for (const inputArg of inputArgs) {
      if (path.resolve(effectiveCwd, inputArg) !== expectedAbs) return false;
    }
  }

  // Reconcile secondary --execution-contract binding (role, path, bytes, sha256).
  const boundContracts = commitArtifacts.filter((a) => a.role === "execution_contract");
  const commitContractArgs = extractOptionValues(commitSpec.argv, [
    "--execution-contract",
    "--execution-contract-file",
  ]);
  if (commitContractArgs === null || boundContracts.length > 1) return false;
  const planContract = isTypedRecord(plan?.execution_contract) ? plan.execution_contract : null;
  if (planContract) {
    const expectedContract = parsePlanArtifactFact(planContract.artifact, "execution_contract");
    if (
      !expectedContract ||
      boundContracts.length !== 1 ||
      !artifactFactMatches(boundContracts[0], expectedContract, options.resolveArtifactPath)
    ) {
      return false;
    }
  }
  if (boundContracts.length === 1) {
    const resolvedContract = options.resolveArtifactPath(boundContracts[0].path);
    if (
      !resolvedContract ||
      commitContractArgs.length !== 1 ||
      path.resolve(commitCwd, commitContractArgs[0]) !== path.resolve(resolvedContract) ||
      (plan !== null && planContract === null)
    ) {
      return false;
    }
  } else if (commitContractArgs.length > 0) {
    return false;
  }

  // Reconcile secondary --reference-intent-file + precommit + review artifacts (role, path, bytes, sha256).
  const boundRefIntents = verifyArtifacts.filter((a) => a.role === "reference_intent");
  const boundRefPrecommits = verifyArtifacts.filter((a) => a.role === "reference_precommit");
  const boundRefReviews = verifyArtifacts.filter((a) => a.role === "reference_review");
  const verifyRefIntentArgs = extractOptionValues(verifySpec.argv, ["--reference-intent-file"]);
  if (verifyRefIntentArgs === null || boundRefIntents.length > 1) return false;
  const planRefIntent = isTypedRecord(plan?.reference_intent) ? plan.reference_intent : null;
  if (planRefIntent) {
    const expectedIntent = parsePlanArtifactFact(planRefIntent.artifact, "reference_intent");
    const expectedPrecommit = parsePlanArtifactFact(
      planRefIntent.precommit_artifact,
      "reference_precommit",
    );
    const rawReviews = Array.isArray(planRefIntent.review_artifacts)
      ? planRefIntent.review_artifacts
      : null;
    const expectedReviews = rawReviews
      ? rawReviews.map((entry) => parsePlanArtifactFact(entry, "reference_review"))
      : null;
    if (
      !expectedIntent ||
      !expectedPrecommit ||
      !expectedReviews ||
      expectedReviews.length === 0 ||
      expectedReviews.some((r) => r === null) ||
      boundRefIntents.length !== 1 ||
      boundRefPrecommits.length !== 1 ||
      boundRefReviews.length !== expectedReviews.length ||
      !artifactFactMatches(boundRefIntents[0], expectedIntent, options.resolveArtifactPath) ||
      !artifactFactMatches(boundRefPrecommits[0], expectedPrecommit, options.resolveArtifactPath) ||
      !(expectedReviews as BoundArtifactFact[]).every((exp) =>
        boundRefReviews.some((bound) =>
          artifactFactMatches(bound, exp, options.resolveArtifactPath),
        ),
      )
    ) {
      return false;
    }
  }
  const hasAnyRefEvidence =
    boundRefIntents.length > 0 ||
    boundRefPrecommits.length > 0 ||
    boundRefReviews.length > 0 ||
    verifyRefIntentArgs.length > 0 ||
    planRefIntent !== null;
  if (hasAnyRefEvidence) {
    if (
      boundRefIntents.length !== 1 ||
      boundRefPrecommits.length !== 1 ||
      boundRefReviews.length === 0 ||
      verifyRefIntentArgs.length !== 1
    ) {
      return false;
    }
    const resolvedIntent = options.resolveArtifactPath(boundRefIntents[0].path);
    if (
      !resolvedIntent ||
      path.resolve(verifyCwd, verifyRefIntentArgs[0]) !== path.resolve(resolvedIntent) ||
      (plan !== null && planRefIntent === null)
    ) {
      return false;
    }
  }

  // Reconcile account and state-code options (fail closed before dispatch).
  const commitUsers = extractOptionValues(commitSpec.argv, ["--target-user-id"]);
  const verifyUsers = extractOptionValues(verifySpec.argv, ["--target-user-id"]);
  const commitStates = extractOptionValues(commitSpec.argv, ["--state-code"]);
  const verifyStates = extractOptionValues(verifySpec.argv, ["--state-code"]);
  if (
    commitUsers === null ||
    verifyUsers === null ||
    commitStates === null ||
    verifyStates === null ||
    commitUsers.length > 1 ||
    verifyUsers.length > 1 ||
    commitStates.length > 1 ||
    verifyStates.length > 1
  ) {
    return false;
  }
  if (commitUsers.length === 1 && verifyUsers.length === 1 && commitUsers[0] !== verifyUsers[0]) {
    return false;
  }
  const guardBinding = asNonEmptyString(guard?.commit_account_binding);
  const guardVerifyBinding = asNonEmptyString(guard?.verify_account_binding);
  if (
    guardBinding &&
    ![
      "target_user_id_cli_argument",
      "native_execution_contract",
      "current_cli_auth_session",
    ].includes(guardBinding)
  ) {
    return false;
  }
  if (guardBinding === "native_execution_contract" && boundContracts.length !== 1) return false;
  if (authoritativeUser) {
    if (commitUsers.length === 1 && commitUsers[0] !== authoritativeUser) return false;
    if (guardBinding === "target_user_id_cli_argument" && commitUsers.length !== 1) return false;
    if (
      (verifyRole.isLegacyVerify || guardVerifyBinding === "target_user_id_cli_argument") &&
      (verifyUsers.length !== 1 || verifyUsers[0] !== authoritativeUser)
    ) {
      return false;
    }
  }
  if (verifyRole.isLegacyVerify) {
    if (verifyUsers.length !== 1 || verifyStates.length !== 1) return false;
    if (options.expectedScope && commitUsers.length !== 1) return false;
  }
  const rawPlanState = plan?.expected_state_code;
  const planState =
    typeof rawPlanState === "number" ? String(rawPlanState) : asNonEmptyString(rawPlanState);
  if (planState !== null && planState !== "0") return false;
  const requiredState = "0";
  if (verifyRole.isLegacyVerify && verifyStates[0] !== requiredState) return false;
  if (commitStates.length === 1 && commitStates[0] !== requiredState) return false;

  // Reconcile --out-dir against handoff plan expected directories (mandatory for legacy verbs).
  const commitOutDirs = extractOptionValues(commitSpec.argv, ["--out-dir"]);
  const verifyOutDirs = extractOptionValues(verifySpec.argv, ["--out-dir"]);
  if (
    commitOutDirs === null ||
    verifyOutDirs === null ||
    commitOutDirs.length > 1 ||
    verifyOutDirs.length > 1 ||
    (commitRole.isLegacyCommit && commitOutDirs.length !== 1) ||
    (verifyRole.isLegacyVerify && verifyOutDirs.length !== 1)
  ) {
    return false;
  }
  const planFiles = isTypedRecord(plan?.files) ? plan.files : null;
  const expectedCommitDir = asNonEmptyString(planFiles?.expected_commit_report_dir);
  const expectedVerifyDir = asNonEmptyString(planFiles?.expected_post_write_verify_dir);
  if (plan && commitRole.isLegacyCommit && (!expectedCommitDir || !expectedVerifyDir)) {
    return false;
  }
  if (expectedCommitDir) {
    if (commitOutDirs.length !== 1) return false;
    const resolvedExpected = options.resolveArtifactPath(expectedCommitDir);
    const planType =
      asNonEmptyString(plan?.dataset_type) ?? options.expectedScope?.datasetType ?? null;
    const allowedDirs = resolvedExpected
      ? expectedCommitSubdirs(planType, commitRole.verb2).map((sub) =>
          path.resolve(resolvedExpected, sub),
        )
      : [];
    const actualOutDir = path.resolve(commitCwd, commitOutDirs[0]);
    if (!resolvedExpected || !allowedDirs.includes(actualOutDir)) {
      return false;
    }
  }
  if (expectedVerifyDir) {
    if (verifyOutDirs.length !== 1) return false;
    const resolvedExpected = options.resolveArtifactPath(expectedVerifyDir);
    if (
      !resolvedExpected ||
      path.resolve(verifyCwd, verifyOutDirs[0]) !== path.resolve(resolvedExpected)
    ) {
      return false;
    }
  }

  return true;
}

export function assertQualifiedHandoffCommandSpecs(
  commitSpec: FoundryCommandSpec,
  verifySpec: FoundryCommandSpec,
  options: {
    repoRoot: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    resolveArtifactPath: (artifactPath: string) => string | null;
    handoffPlan?: TypedCliJsonRecord | null;
  },
): void {
  const cwd = options.cwd ?? options.repoRoot;
  for (const spec of [commitSpec, verifySpec]) {
    const removed = detectRemovedV4BatchCommand([spec.executable, ...spec.argv], {
      repoRoot: options.repoRoot,
      cwd,
      env: options.env,
    });
    if (removed) throw new Error(`cli_v4_legacy_batch_command_removed: ${removed}`);
  }
  if (
    !commandSpecArtifactsMatch(commitSpec, verifySpec, {
      cwd,
      repoRoot: options.repoRoot,
      env: options.env,
      resolveArtifactPath: options.resolveArtifactPath,
      requireInputArgs: true,
      handoffPlan: options.handoffPlan,
    })
  ) {
    throw new Error(
      "Handoff commit and post_write_verify CommandSpecs failed role, input, secondary-artifact, or account binding verification.",
    );
  }
}

export function qualifyReadyScopeCommandSpec(
  value: unknown,
  options: {
    cwd: string;
    environment: NodeJS.ProcessEnv;
    resolveArtifactPath: (artifactPath: string) => string | null;
  },
):
  | { ok: true; spec: FoundryCommandSpec }
  | {
      ok: false;
      spec: FoundryCommandSpec | null;
      exitCode: number;
      errorCode?: string;
      error: string;
    } {
  let spec: FoundryCommandSpec | null = null;
  try {
    spec = parseFoundryCommandSpec(value);
    if (spec.binding.artifacts.length === 0) {
      throw new Error("Executable scope CommandSpec must bind at least one artifact.");
    }
    const removed = detectRemovedV4BatchCommand([spec.executable, ...spec.argv], {
      repoRoot: options.cwd,
      cwd: options.cwd,
      env: options.environment,
    });
    if (removed) {
      return {
        ok: false,
        spec,
        exitCode: 2,
        errorCode: "cli_v4_legacy_batch_command_removed",
        error: `Installed @tiangong-lca/cli@0.4.6 removed legacy command '${removed}'.`,
      };
    }
    assertFoundryCommandSpecArtifactsCurrent(spec, options.resolveArtifactPath);
    return { ok: true, spec };
  } catch (error) {
    return {
      ok: false,
      spec,
      exitCode: 1,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function qualifyReadyScopeCommandPair(
  commitValue: unknown,
  verifyValue: unknown,
  options: {
    cwd: string;
    environment: NodeJS.ProcessEnv;
    resolveArtifactPath: (artifactPath: string) => string | null;
    allowUnrecognizedScopeCommands?: boolean;
    expectedScope?: ExpectedScopeIdentity | null;
    handoffPlan?: TypedCliJsonRecord | null;
    scopeHandoffPlanPath?: string | null;
    authorizedHandoffPlanPath?: string | null;
    authorizedRewrittenFile?: string | null;
  },
):
  | { ok: true }
  | {
      ok: false;
      failures: Array<{
        stage: "commit" | "verify";
        spec: FoundryCommandSpec | null;
        exitCode: number;
        errorCode?: string;
        error: string;
      }>;
    } {
  const cQ = qualifyReadyScopeCommandSpec(commitValue, options);
  const vQ = verifyValue
    ? qualifyReadyScopeCommandSpec(verifyValue, options)
    : {
        ok: false as const,
        spec: null,
        exitCode: 1,
        error: "Commit requires verify_command.",
      };
  if (!cQ.ok || !vQ.ok) {
    return {
      ok: false,
      failures: [
        ...(cQ.ok ? [] : [{ stage: "commit" as const, ...cQ }]),
        ...(vQ.ok ? [] : [{ stage: "verify" as const, ...vQ }]),
      ],
    };
  }
  let effectiveHandoffPlan = options.handoffPlan ?? null;
  if (!options.allowUnrecognizedScopeCommands && !effectiveHandoffPlan) {
    const auth = resolveVerifiedReadyScopeHandoffPlan({
      scopeHandoffPlanPath: options.scopeHandoffPlanPath,
      authorizedHandoffPlanPath: options.authorizedHandoffPlanPath,
      authorizedRewrittenFile: options.authorizedRewrittenFile,
      expectedDatasetType: options.expectedScope?.datasetType ?? "process",
      requireAuthorizedRewrittenFile: true,
      commitSpec: cQ.spec,
      verifySpec: vQ.spec,
      resolveArtifactPath: options.resolveArtifactPath,
    });
    if (!auth.ok) {
      return {
        ok: false,
        failures: [{ stage: "commit", spec: cQ.spec, exitCode: 1, error: auth.error }],
      };
    }
    effectiveHandoffPlan = auth.handoffPlan;
  }
  const ok = commandSpecArtifactsMatch(cQ.spec, vQ.spec, {
    cwd: options.cwd,
    env: options.environment,
    resolveArtifactPath: options.resolveArtifactPath,
    allowUnrecognizedScopeCommands: options.allowUnrecognizedScopeCommands,
    expectedScope: options.expectedScope,
    handoffPlan: effectiveHandoffPlan,
  });
  return ok
    ? { ok: true }
    : {
        ok: false,
        failures: [
          {
            stage: "verify",
            spec: vQ.spec,
            exitCode: 1,
            error: "Verify command role or artifacts mismatch commit command.",
          },
        ],
      };
}
