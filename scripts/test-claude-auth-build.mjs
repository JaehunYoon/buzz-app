// Exercise the packager's Vite aliases and load the emitted module.
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "vite";

const outDir = await mkdtemp("node_modules/.claude-auth-test-");
try {
  process.env.BUZZ_BUILD_CLAUDE_AUTH_MODULE =
    "tests/fixtures/claude-auth/policy.tsx";
  await build({
    build: { ssr: "tests/fixtures/claude-auth/build-probe.tsx", outDir },
  });
  await import(pathToFileURL(join(outDir, "build-probe.js")).href);
} finally {
  await rm(outDir, { recursive: true, force: true });
}
