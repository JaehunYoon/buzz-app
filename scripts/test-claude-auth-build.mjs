// Exercise the same typecheck and production frontend build as the packager.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

const root = await mkdtemp(join(tmpdir(), "buzz-claude-auth-"));
try {
  const release = join(root, "release checkout");
  await mkdir(release);
  const policy = join(release, "policy.tsx");
  await copyFile("tests/fixtures/claude-auth/policy.tsx", policy);
  const outDir = join(root, "client");
  const env = { ...process.env, BUZZ_BUILD_CLAUDE_AUTH_MODULE: policy };
  const build = spawnSync("./bin/pnpm", ["build", "--outDir", outDir], {
    env,
    stdio: "inherit",
  });
  assert.ifError(build.error);
  assert.equal(build.status, 0, "The external policy must build in the client");

  const assets = join(outDir, "assets");
  const scripts = (await readdir(assets)).filter((file) =>
    file.endsWith(".js"),
  );
  const output = await Promise.all(
    scripts.map((file) => readFile(join(assets, file), "utf8")),
  );
  assert.ok(
    output.some((script) => script.includes("Connect an Example account")),
  );
  assert.ok(
    output.every((script) => !script.includes("buzz-claude-auth:api-key")),
  );

  // Vite can transpile this file. The packager must still reject its export.
  await writeFile(
    policy,
    "export const claudeAuthV1 = { attentionLabel: 123 };\n",
  );
  const invalid = spawnSync("./bin/pnpm", ["typecheck"], {
    env,
    encoding: "utf8",
  });
  assert.ifError(invalid.error);
  assert.notEqual(
    invalid.status,
    0,
    "An incompatible policy must fail typecheck",
  );
  assert.match(
    stripVTControlCharacters(invalid.stdout + invalid.stderr),
    /auth-selection\.tsx.*error TS\d+:/,
  );
  console.log(
    "External Claude policy built, and an incompatible export was rejected.",
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
