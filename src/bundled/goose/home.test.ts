import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import script from "./goose-home.sh?raw";

const run = (home: string, path = process.env.PATH) =>
  execFileSync("bash", ["-c", script, "goose-home.sh"], {
    env: { PATH: path, HOME: home },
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
    mkdirSync(join(other, root.slice(home.length), "config"), {
      recursive: true,
    });
    expect(() => run(other)).not.toThrow();
  });

  it("leaves Windows on the user's goose home", () => {
    const home = mkdtempSync(join(tmpdir(), "goose-home-"));
    writeFileSync(join(home, "uname"), "echo MINGW64_NT-10.0", { mode: 0o755 });
    expect(run(home, `${home}:${process.env.PATH}`)).toBe("");
    expect(readdirSync(home)).toEqual(["uname"]);
  });
});
