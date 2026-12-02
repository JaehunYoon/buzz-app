// The credential form native opens, from production-built bytes. A fake
// native adapter stands in for Tauri's IPC; nothing here is a native capture.
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test as base } from "./playwright-test.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const vite = pathToFileURL(
  createRequire(join(root, "package.json")).resolve("vite"),
).href;

/** Builds every page with the app's own vite.config.ts, as `pnpm build` does,
 * but from an empty working directory with only PATH set: the config reads
 * BUZZ_ values and `.env.local` from the process and its cwd, so this build
 * sees none of a developer's settings. */
async function buildApp(directory, outDir) {
  const cwd = join(directory, "cwd");
  await mkdir(cwd);
  const script = `const { build } = await import(process.argv[1]);
await build({ root: process.argv[2], configFile: process.argv[3], mode: "production", envFile: false, logLevel: "error", build: { outDir: process.argv[4], emptyOutDir: true } });`;
  await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      script,
      vite,
      root,
      join(root, "vite.config.ts"),
      outDir,
    ],
    {
      cwd,
      env: { PATH: process.env.PATH, HOME: cwd, NODE_ENV: "production" },
    },
  );
}
// Native's response policy for the entry document (host_secrets.rs).
const ENTRY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'none'; connect-src ipc: http://ipc.localhost; object-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
};

const test = base.extend({
  entry: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this pattern.
    async ({}, use) => {
      const directory = await mkdtemp(join(tmpdir(), "buzz-secret-entry-"));
      try {
        const dist = join(directory, "dist");
        await buildApp(directory, dist);
        // On Linux Tauri also writes the app's broad policy into the page;
        // both apply, so the page gets only what both allow.
        const config = JSON.parse(
          await readFile(join(root, "src-tauri/tauri.conf.json"), "utf8"),
        );
        const global = `<meta http-equiv="Content-Security-Policy" content="${config.app.security.csp}">`;
        const unexpected = [];
        const server = createServer(async (request, response) => {
          const path = new URL(request.url, "http://x").pathname;
          const file = normalize(join(dist, path));
          if (!file.startsWith(dist) || path === "/") {
            unexpected.push(path);
            return response.writeHead(404).end();
          }
          try {
            let body = await readFile(file);
            const headers = {
              "content-type":
                TYPES[extname(file)] ?? "application/octet-stream",
            };
            if (path === "/secret-entry.html") {
              headers["content-security-policy"] = ENTRY_POLICY;
              body = body.toString().replace("<head>", `<head>${global}`);
            }
            response.writeHead(200, headers).end(body);
          } catch {
            unexpected.push(path);
            response.writeHead(404).end();
          }
        });
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const origin = `http://127.0.0.1:${server.address().port}`;
        await use({ url: `${origin}/secret-entry.html`, origin, unexpected });
        await new Promise((resolve) => server.close(resolve));
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    // Builds the whole app once per worker.
    { scope: "worker", timeout: 300_000 },
  ],
});

test.use({ video: "on" });

// Stands in for native: context, then fixed answers to Save and Cancel. With
// `hold`, a save waits for `window.__release()`.
function fakeNative(page, { replace = false, refuse, hold, lost } = {}) {
  return page.addInitScript(
    ({ replace, refuse, hold, lost }) => {
      window.__calls = [];
      window.__violations = [];
      document.addEventListener("securitypolicyviolation", (event) =>
        window.__violations.push(event.effectiveDirective),
      );
      window.__TAURI_INTERNALS__ = {
        invoke: async (command, args) => {
          window.__calls.push({ command, args });
          if (command === "plugin_host_secret_entry_context" && lost)
            throw lost;
          if (command === "plugin_host_secret_entry_context")
            return {
              token: "native-token",
              plugin: "Example keys",
              replace,
              slot: {
                id: "api",
                label: "API key",
                origins: ["https://api.example.test"],
                header: "Authorization",
                scheme: "Bearer",
                methods: ["GET"],
                pathPrefixes: ["/v1/"],
              },
            };
          if (command === "plugin_host_secret_submit" && hold)
            await new Promise((resolve) => {
              window.__release = resolve;
            });
          if (command === "plugin_host_secret_submit" && refuse?.length)
            throw refuse.shift();
        },
      };
    },
    { replace, refuse, hold, lost },
  );
}
async function openForm(page, entry, native) {
  await fakeNative(page, native);
  await page.goto(entry.url);
  await expect(
    page.getByRole("heading", { name: "Example keys" }),
  ).toBeVisible();
}
const calls = (page, command) =>
  page.evaluate(
    (command) => window.__calls.filter((call) => call.command === command),
    command,
  );

test("saves a value only through native and shows native's destination", async ({
  page,
  entry,
}) => {
  const VALUE =
    "A credential must be 1–512 visible ASCII characters, with no spaces";
  await openForm(page, entry, { refuse: [VALUE] });
  await expect(
    page.getByText("Sent only to https://api.example.test"),
  ).toBeVisible();
  await expect(page.getByText("Paths starting with /v1/")).toBeVisible();
  const field = page.getByLabel("API key");
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("type", "password");
  await expect(field).toHaveAttribute("autocomplete", "new-password");

  await field.fill("has space");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toHaveText(VALUE);
  await expect(field).toHaveValue("");
  await expect(field).toBeFocused();

  await field.fill("sk-test-123");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(field).toHaveValue("");
  expect(await calls(page, "plugin_host_secret_submit")).toEqual([
    {
      command: "plugin_host_secret_submit",
      args: { token: "native-token", value: "has space" },
    },
    {
      command: "plugin_host_secret_submit",
      args: { token: "native-token", value: "sk-test-123" },
    },
  ]);
  expect(entry.unexpected).toEqual([]);
});

test("a whole paste goes to native, and the page empties it while native works", async ({
  page,
  entry,
}) => {
  await openForm(page, entry, { hold: true });
  const field = page.getByLabel("API key");
  // Longer than native accepts: native refuses it whole, never a cut-off copy.
  const pasted = "k".repeat(600);
  await field.fill(pasted);
  await page.getByRole("button", { name: "Save" }).click();
  await expect
    .poll(() => calls(page, "plugin_host_secret_submit"))
    .toEqual([
      {
        command: "plugin_host_secret_submit",
        args: { token: "native-token", value: pasted },
      },
    ]);
  await expect(field).toHaveValue("");
  await expect(page.getByRole("button", { name: "Save" })).toHaveAttribute(
    "aria-busy",
    "true",
  );
  await page.evaluate(() => window.__release());
  await expect(field).toBeFocused();
});

test("a form that lost its context can still close itself", async ({
  page,
  entry,
}) => {
  await fakeNative(page, { lost: "This form is no longer open" });
  await page.goto(entry.url);
  await expect(page.getByRole("alert")).toHaveText(
    "This form is no longer open",
  );
  await page.getByRole("button", { name: "Close" }).click();
  expect(await calls(page, "plugin_host_secret_cancel")).toEqual([
    { command: "plugin_host_secret_cancel", args: {} },
  ]);
  expect(entry.unexpected).toEqual([]);
});

test("Cancel and Escape hand the form back to native without a value", async ({
  page,
  entry,
}) => {
  await openForm(page, entry, { replace: true });
  const field = page.getByLabel("API key");
  await field.fill("never-sent");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Replace" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(field).toHaveValue("");
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(await calls(page, "plugin_host_secret_cancel")).toEqual([
    { command: "plugin_host_secret_cancel", args: { token: "native-token" } },
    { command: "plugin_host_secret_cancel", args: { token: "native-token" } },
  ]);
  expect(await calls(page, "plugin_host_secret_submit")).toEqual([]);
});

test("the built form loads its own bundle and can reach nothing else", async ({
  page,
  entry,
}) => {
  await openForm(page, entry);
  // Its bundled stylesheet and font loaded under the entry policy.
  await expect
    .poll(() =>
      page.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].some(
          (font) => font.family.includes("Inter") && font.status === "loaded",
        );
      }),
    )
    .toBe(true);
  expect(await page.evaluate(() => window.__violations)).toEqual([]);

  const port = new URL(entry.origin).port;
  const attempts = await page.evaluate(async (port) => {
    const settle = (start) =>
      new Promise((resolve) => {
        try {
          start(resolve);
        } catch {
          resolve("refused");
        }
        setTimeout(() => resolve("refused"), 2000);
      });
    const fetched = (url) =>
      fetch(url).then(
        () => "reached",
        () => "refused",
      );
    const ran = (code) => {
      try {
        return code() ? "ran" : "refused";
      } catch {
        return "refused";
      }
    };
    return {
      fetch: await fetched("/assets/"),
      remote: await fetched("https://example.org/"),
      socket: await settle((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
        socket.onopen = () => resolve("reached");
        socket.onerror = () => resolve("refused");
      }),
      // biome-ignore lint/security/noGlobalEval: proves the form's policy refuses eval.
      eval: ran(() => eval("1") === 1),
      inline: await settle((resolve) => {
        window.__inline = () => resolve("ran");
        const script = document.createElement("script");
        script.textContent = "window.__inline()";
        document.body.append(script);
        setTimeout(() => resolve("refused"), 300);
      }),
      worker: await settle((resolve) => {
        const worker = new Worker("/assets/none.js");
        worker.onerror = () => resolve("refused");
        setTimeout(() => resolve("refused"), 300);
      }),
      frame: await settle((resolve) => {
        const frame = document.createElement("iframe");
        frame.src = "/secret-entry.html";
        frame.onload = () => {
          try {
            resolve(frame.contentDocument?.title ? "reached" : "refused");
          } catch {
            resolve("refused");
          }
        };
        document.body.append(frame);
      }),
    };
  }, port);
  expect(attempts).toEqual({
    fetch: "refused",
    remote: "refused",
    socket: "refused",
    eval: "refused",
    inline: "refused",
    worker: "refused",
    frame: "refused",
  });
  // Every refusal was the policy's, not a missing server.
  const violations = await page.evaluate(() => window.__violations);
  for (const directive of ["connect-src", "script-src", "frame-src"])
    expect(violations).toContain(directive);
  expect(entry.unexpected).toEqual([]);
});
