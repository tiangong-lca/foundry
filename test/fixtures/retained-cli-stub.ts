import fs from "node:fs";
import path from "node:path";
import process from "node:process";

export function createQualifiedRetainedLegacyCliStub(rootDir: string, version = "0.1.28"): string {
  const pkgDir = path.join(rootDir, "node_modules", "@tiangong-lca", "cli");
  const binPath = path.join(pkgDir, "bin", "tiangong-lca.js");
  fs.mkdirSync(path.dirname(binPath), { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@tiangong-lca/cli",
        version,
        bin: { "tiangong-lca": "./bin/tiangong-lca.js" },
      },
      null,
      2,
    )}\n`,
  );
  fs.writeFileSync(binPath, "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o755 });
  if (process.platform !== "win32") fs.chmodSync(binPath, 0o755);
  return binPath;
}
