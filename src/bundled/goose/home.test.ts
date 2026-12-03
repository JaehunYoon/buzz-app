import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { homeEnv } from "./home";
import script from "./goose-home.sh?raw";

const run = (home: string) =>
  execFileSync("bash", ["-c", script, "goose-home.sh"], {
    env: { PATH: process.env.PATH, HOME: home },
    encoding: "utf8",
  }).trim();

describe("goose-home.sh", () => {
  it("makes Buzz's goose home, sharing only the user's goose config", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "goose-home-")));
    const root = run(home);
    expect(root).toBe(
      process.platform === "darwin"
        ? join(home, "Library/Application Support/Buzz/goose-home")
        : join(home, ".local/share/buzz/goose-home"),
    );
    expect(readlinkSync(join(root, "config"))).toBe(
      join(home, ".config/goose"),
    );
    // Run again, it keeps what's there, even a folder in the link's place.
    expect(run(home)).toBe(root);
    const other = realpathSync(mkdtempSync(join(tmpdir(), "goose-home-")));
    const folder = join(other, root.slice(home.length), "config");
    mkdirSync(folder, { recursive: true });
    run(other);
    expect(lstatSync(folder).isDirectory()).toBe(true);
    expect(readdirSync(folder)).toEqual([]);
  });
});

it("leaves Windows on the user's goose home without running bash", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  const spawn = vi.fn();
  expect(await homeEnv({ spawn } as never)).toEqual({});
  expect(spawn).not.toHaveBeenCalled();
});
