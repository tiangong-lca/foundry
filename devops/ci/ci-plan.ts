import fs from "node:fs";
import path from "node:path";
import {
  foundryCiSelfHostedWindowsShardCount,
  loadFoundryTestPlan,
  selectFoundryCiMode,
  foundryCiTestMatrix,
  resolveFoundryCiPlatformHosts,
} from "./foundry-ci-plan.ts";
import {
  inspectFoundryRelease,
  readFoundryReleaseGit,
  type FoundryReleaseChange,
} from "../release/foundry-release-contract.ts";
import { restoreStage, stageExpectation, stageArtifactName } from "./foundry-ci-stage.ts";

const root = path.resolve(import.meta.dirname, "../..");
function main(args: readonly string[]): void {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--github-output"))
    throw new Error("Usage: ci-plan [--github-output]");
  const source = readFoundryReleaseGit(root, ["rev-parse", "HEAD"]).trim();
  const reusable = process.env.FOUNDRY_CI_SOURCE_SHA || undefined;
  const expected = reusable ?? process.env.GITHUB_SHA;
  if (expected !== undefined && (!/^[0-9a-f]{40}$/u.test(expected) || expected !== source))
    throw new Error("CI checkout does not match its exact source.");
  if (process.env.GITHUB_ACTIONS === "true" && !expected)
    throw new Error("CI source binding is missing.");
  const event = process.env.GITHUB_EVENT_NAME ?? "local";
  const inspection: FoundryReleaseChange =
    event === "pull_request" && reusable === undefined
      ? inspectFoundryRelease(root, process.env.FOUNDRY_CI_BASE_SHA ?? "", source)
      : { release: false, changedPaths: [] };
  const forceFull = process.env.FOUNDRY_CI_FORCE_FULL === "true";
  const dependabotPr = process.env.FOUNDRY_CI_DEPENDABOT_PR === "true";
  let mode: string = selectFoundryCiMode(event, reusable, inspection, { forceFull, dependabotPr });
  const platformHosts = resolveFoundryCiPlatformHosts({
    allowLocal: process.env.FOUNDRY_CI_ALLOW_LOCAL === "true",
    localPlatforms: process.env.FOUNDRY_CI_LOCAL_PLATFORMS,
    runLabel: process.env.FOUNDRY_CI_RUN_LABEL,
  });
  const windowsShardCount = Array.isArray(platformHosts["win32-x64"])
    ? foundryCiSelfHostedWindowsShardCount
    : undefined;
  const tests = loadFoundryTestPlan(root, 4, { windowsShardCount });
  let reuse: Record<string, unknown> = {};
  let capsuleName = "";
  if (
    process.env.GITHUB_ACTIONS === "true" &&
    mode === "full" &&
    process.env.FOUNDRY_CI_CAN_SEAL === "true"
  ) {
    const expected = stageExpectation("source", "all");
    capsuleName = stageArtifactName(expected);
    const temporary = process.env.RUNNER_TEMP;
    if (!temporary || !path.isAbsolute(temporary))
      throw new Error("CI stage recovery requires runner temporary storage.");
    reuse = restoreStage(
      expected,
      path.join(temporary, "qualified-source"),
      process.env.FOUNDRY_RESUME_RUN || undefined,
    );
    if (reuse.reused === true) mode = "reused";
  }
  const testMatrix =
    mode === "full"
      ? foundryCiTestMatrix(tests, ["win32-x64", "linux-arm64", "linux-x64"], platformHosts)
      : mode === "pr-fast"
        ? foundryCiTestMatrix(tests, ["linux-x64"], platformHosts)
        : { include: [] };
  const darwinTestMatrix =
    mode === "full" ? foundryCiTestMatrix(tests, ["darwin-arm64"], platformHosts) : { include: [] };
  const sealable = mode === "full" && process.env.FOUNDRY_CI_CAN_SEAL === "true";
  const result = {
    schema: "tiangong-foundry.ci-plan.v1",
    mode,
    source,
    inspection,
    tests,
    reuse,
    platformHosts,
  };
  if (args.length) {
    const output = process.env.GITHUB_OUTPUT;
    if (process.env.GITHUB_ACTIONS !== "true" || !output || !path.isAbsolute(output))
      throw new Error("CI outputs require the owning GitHub job.");
    fs.appendFileSync(
      output,
      `mode=${mode}\nsource_sha=${source}\ntest_plan_sha256=${tests.planSha256}\nshards=${JSON.stringify(tests.shards.map((shard) => shard.index))}\nwindows_shards=${windowsShardCount ?? ""}\ntest_matrix=${JSON.stringify(testMatrix)}\ndarwin_test_matrix=${JSON.stringify(darwinTestMatrix)}\nlinux_runner=${JSON.stringify(platformHosts["linux-x64"])}\nplatform_runners=${JSON.stringify(platformHosts)}\ncapsule_name=${capsuleName}\nrun_id=${process.env.GITHUB_RUN_ID ?? ""}\nreuse_verified=${reuse.reused === true}\npackage_sha256=${String(reuse.package_sha256 ?? "")}\npackage_manifest_sha256=${String(reuse.package_manifest_sha256 ?? "")}\nsealable=${sealable}\n`,
      "utf8",
    );
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "CI planning failed."}\n`);
    process.exitCode = 1;
  }
}
