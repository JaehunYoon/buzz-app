import { ENV, type Spawn } from "./claude";

/** The managed CLI reads its own setup without a Buzz credential. */
export async function readClaudeAuthStatus(spawn: Spawn) {
  let stdout = "";
  const process = await spawn("claude", {
    args: ["auth", "status", "--json"],
    env: ENV,
    onStdout: (text) => {
      stdout += text;
    },
  });
  const timer = setTimeout(() => void process.kill(), 15_000);
  let exitCode: number | null;
  try {
    await process.end();
    exitCode = await process.exited;
  } finally {
    clearTimeout(timer);
  }
  const status: unknown = JSON.parse(stdout);
  if (!status || typeof status !== "object")
    throw new Error("Claude did not report its setup");
  return { status: status as Readonly<Record<string, unknown>>, exitCode };
}
