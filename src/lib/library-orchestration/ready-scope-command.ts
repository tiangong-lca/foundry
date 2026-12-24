import path from "node:path";
import {
  executeFoundryCommandSpec,
  type ExecuteFoundryCommandSpecOptions,
  type FoundryCommandSpec,
  type FoundryCommandSpecSpawnResult,
} from "@tiangong-lca/cli/command-spec";
import {
  redactCredentialText,
  redactDiagnosticValue,
  writePrivateRedactedLog,
} from "../finalize-owners/secret-redaction.ts";
import {
  qualifyReadyScopeCommandPair,
  qualifyReadyScopeCommandSpec,
  snapshotStageOutputBeforeRun,
  verifyReadyScopeStageResult,
  type ExpectedScopeIdentity,
} from "../finalize-owners/typed-cli-v4-handoff-guard.ts";
import type { JsonRecord } from "./entity-projection.ts";

export interface ReadyScopeCommandContext {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  logDir: string;
  token: string;
  stage: string;
  expectedScope?: ExpectedScopeIdentity | null;
  scopeHandoffPlanPath?: string | null;
  authorizedHandoffPlanPath?: string | null;
  authorizedRewrittenFile?: string | null;
}

export interface ReadyScopeCommandExecutorDependencies {
  resolveArtifactPath: (artifactPath: string) => string | null;
  repoRelativePath: (filePath: string) => string;
  executeCommandSpec?: (
    v: FoundryCommandSpec,
    o: ExecuteFoundryCommandSpecOptions,
  ) => Promise<FoundryCommandSpecSpawnResult>;
}
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createReadyScopeCommandExecutor({
  resolveArtifactPath,
  repoRelativePath,
  executeCommandSpec = executeFoundryCommandSpec,
}: ReadyScopeCommandExecutorDependencies) {
  const allowCustomScopeCmd = executeCommandSpec !== executeFoundryCommandSpec;
  const writeLogs = (c: ReadyScopeCommandContext, stdout: string, stderr: string) => {
    const [out, err] = [
      path.join(c.logDir, `${c.token}.${c.stage}.stdout.log`),
      path.join(c.logDir, `${c.token}.${c.stage}.stderr.log`),
    ];
    writePrivateRedactedLog(out, stdout);
    writePrivateRedactedLog(err, stderr);
    return { stdout_log: repoRelativePath(out), stderr_log: repoRelativePath(err) };
  };
  const failStage = (
    c: ReadyScopeCommandContext,
    command: FoundryCommandSpec | null,
    error: string,
    exitCode = 1,
    errorCode?: string,
  ): JsonRecord => ({
    stage: c.stage,
    command: command ? redactDiagnosticValue(command) : null,
    exit_code: exitCode,
    spawned: false,
    ...(errorCode ? { error_code: errorCode } : {}),
    error: redactCredentialText(error),
    ...writeLogs(c, "", ""),
  });
  const qualify = (value: unknown, c: ReadyScopeCommandContext) => {
    const q = qualifyReadyScopeCommandSpec(value, { ...c, resolveArtifactPath });
    return q.ok
      ? q
      : { ok: false as const, result: failStage(c, q.spec, q.error, q.exitCode, q.errorCode) };
  };
  const qualifyPair = (
    commitValue: unknown,
    verifyValue: unknown,
    base: Omit<ReadyScopeCommandContext, "stage">,
  ) => {
    const pair = qualifyReadyScopeCommandPair(commitValue, verifyValue, {
      ...base,
      resolveArtifactPath,
      allowUnrecognizedScopeCommands: allowCustomScopeCmd,
    });
    if (pair.ok) return { ok: true as const };
    const results = pair.failures.map((f) =>
      failStage({ ...base, stage: f.stage }, f.spec, f.error, f.exitCode, f.errorCode),
    );
    return { ok: false as const, results };
  };
  async function run(value: unknown, c: ReadyScopeCommandContext): Promise<JsonRecord> {
    const q = qualify(value, c);
    if (!q.ok) return q.result;
    const preSnap = snapshotStageOutputBeforeRun(c.stage, q.spec, c.cwd, c.environment);
    let res: FoundryCommandSpecSpawnResult | null = null;
    let failure: string | null = null;
    try {
      res = await executeCommandSpec(q.spec, {
        resolveArtifactPath,
        cwd: c.cwd,
        env: c.environment,
      });
      if (res.error) failure = errMsg(res.error);
    } catch (error) {
      failure = errMsg(error);
    }
    const rawOut = res?.stdout ?? "";
    const logs = writeLogs(c, rawOut, res?.stderr ?? "");
    let exitCode = typeof res?.status === "number" ? res.status : 1;
    if (exitCode === 0 && (c.stage === "commit" || c.stage === "verify")) {
      const check = verifyReadyScopeStageResult({
        stage: c.stage,
        spec: q.spec,
        cwd: c.cwd,
        env: c.environment,
        resolveArtifactPath,
        stdout: rawOut,
        preRunSnapshot: preSnap,
        allowUnrecognizedScopeCommands: allowCustomScopeCmd,
        expectedScope: c.expectedScope,
      });
      if (!check.ok) [exitCode, failure] = [1, check.error];
    }
    return {
      stage: c.stage,
      command: redactDiagnosticValue(q.spec),
      exit_code: exitCode,
      ...logs,
      ...(failure ? { error: redactCredentialText(failure) } : {}),
    };
  }
  return { qualify, qualifyPair, run };
}
