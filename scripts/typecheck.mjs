import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import config from "../tsconfig.json" with { type: "json" };

const root = fileURLToPath(new URL("../", import.meta.url));

function typecheck(args) {
  const result = spawnSync(
    process.execPath,
    [resolve(root, "node_modules/typescript/bin/tsc"), ...args],
    { cwd: root, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

const policy = process.env.BUZZ_BUILD_CLAUDE_AUTH_MODULE;
if (!policy) {
  typecheck(["--noEmit"]);
} else {
  const dir = mkdtempSync(resolve(root, "node_modules/.claude-auth-types-"));
  try {
    const project = resolve(dir, "tsconfig.json");
    const paths = {
      ...config.compilerOptions.paths,
      "#buzz-claude-auth-policy": [policy],
      react: ["node_modules/@types/react/index.d.ts"],
      "react/*": ["node_modules/@types/react/*"],
      "react-dom": ["node_modules/@types/react-dom/index.d.ts"],
      "react-dom/*": ["node_modules/@types/react-dom/*"],
    };
    writeFileSync(
      project,
      JSON.stringify({
        extends: resolve(root, "tsconfig.json"),
        compilerOptions: {
          paths: Object.fromEntries(
            Object.entries(paths).map(([name, targets]) => [
              name,
              targets.map((target) => resolve(root, target)),
            ]),
          ),
        },
      }),
    );
    typecheck(["--project", project]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
