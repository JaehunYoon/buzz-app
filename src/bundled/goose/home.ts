import { REQUEST_TIMEOUT_MS, type GooseHost } from "./goose";
import script from "./goose-home.sh?raw";

let home: Promise<string> | undefined;

/** The environment that puts a goose in Buzz's own goose home, which
 * `goose-home.sh` makes once, or again after it fails. */
export async function homeEnv(
  host: GooseHost,
): Promise<Record<string, string>> {
  // Windows keeps the user's goose home: stock Windows lacks `bash`.
  if (!/Mac|Linux/i.test(navigator.platform)) return {};
  home ??= make(host).catch((error) => {
    home = undefined;
    throw error;
  });
  return { GOOSE_PATH_ROOT: await home };
}

async function make({ spawn }: GooseHost) {
  let stdout = "";
  let stderr = "";
  const process = await spawn("goose-home", {
    args: [script, "goose-home.sh"],
    onStdout: (data) => {
      stdout += data;
    },
    onStderr: (data) => {
      stderr += data;
    },
  });
  const timer = setTimeout(() => void process.kill(), REQUEST_TIMEOUT_MS);
  const code = await process.exited.finally(() => clearTimeout(timer));
  if (code !== 0)
    throw new Error(
      `Buzz couldn't make its goose home: ${stderr.trim() || `exit ${code}`}`,
    );
  return stdout.trim();
}
