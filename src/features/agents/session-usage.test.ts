// @vitest-environment node
import { expect, it } from "vitest";
import type { SessionUsage } from "./service";
import {
  withLauncherSessionIds,
  withRevision,
  withWakes,
} from "./session-usage";

const session = (id: string): SessionUsage => ({
  id,
  revision: `r-${id}`,
  gaps: [],
  startedAt: 1,
  lastAt: 2,
  observations: [],
});

it("fills in the wake of the sessions a harness saved one for, its revision covering it", async () => {
  const filled = await withWakes(
    [session("a"), session("b"), session("c")],
    [
      { id: "a", wake: "timer/daily" },
      { id: "b" },
      { id: "z", wake: "watch/gone" },
    ],
  );
  expect(filled).toEqual([
    { ...session("a"), wake: "timer/daily", revision: expect.any(String) },
    session("b"),
    session("c"),
  ]);
  const { revision: _revision, ...usage } = filled[0] ?? session("a");
  expect(filled[0]?.revision).toBe((await withRevision(usage)).revision);
  const other = await withWakes(
    [session("a")],
    [{ id: "a", wake: "timer/hourly" }],
  );
  expect(other[0]?.revision).not.toBe(filled[0]?.revision);
});

it("returns the sessions as they are when none has a saved start", async () => {
  const sessions = [session("a")];
  await expect(withWakes(sessions, [])).resolves.toEqual(sessions);
});

it("fills in launcherSessionId for matching sessions, updating revision, and omits absent ones", async () => {
  const launcherId = "11111111-1111-4111-8111-111111111111";
  const filled = await withLauncherSessionIds(
    [session("a"), session("b")],
    new Map([["a", launcherId]]),
  );
  expect(filled).toEqual([
    {
      ...session("a"),
      launcherSessionId: launcherId,
      revision: expect.any(String),
    },
    session("b"),
  ]);
  expect(filled[1]).not.toHaveProperty("launcherSessionId");
  const { revision: _revision, ...usage } = filled[0] ?? session("a");
  expect(filled[0]?.revision).toBe((await withRevision(usage)).revision);
  const other = await withLauncherSessionIds(
    [session("a")],
    new Map([["a", "22222222-2222-4222-8222-222222222222"]]),
  );
  expect(other[0]?.revision).not.toBe(filled[0]?.revision);
  await expect(
    withLauncherSessionIds([session("a")], new Map()),
  ).resolves.toEqual([session("a")]);
});
