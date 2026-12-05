import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";
import { openPage } from "./navigation.mjs";
import { holdReadingFocus, readJournal } from "./reading.mjs";

test.use({
  productionBroker: true,
  pluginFixtures: true,
  savedSidebar: true,
  readState: true,
  historyCounts: { alpha: 1, beta: 1 },
  video: "on",
});

test("a host default is dismissible from native controls across reload, without changing later synced choices", async ({
  page,
  app,
}) => {
  await holdReadingFocus(page);
  await open(page, app);
  const sidebar = page.getByRole("navigation", {
    name: "Subscribed channels",
    includeHidden: true,
  });
  const beta = sidebar.locator('[data-channel-id="beta"]');
  const menu = page.getByRole("menu", { name: "Actions for Beta" });
  const apply = () =>
    page.evaluate(async () => {
      const preferences =
        window.fixtureRelay.snapshot().session.sidebarPreferences;
      await preferences.ensure();
      return preferences.applyDefaultMute("beta", new AbortController().signal);
    });
  const choose = async (name) => {
    await beta.focus();
    await page.keyboard.press("Shift+F10");
    await menu.getByRole("menuitem", { name, exact: true }).click();
    await expect(menu).toHaveCount(0);
    await expect(beta).toBeFocused();
  };
  const muted = beta.getByRole("img", { name: "Muted", exact: true });
  const signedMutes = () =>
    (app.report.sidebarPublications ?? []).filter(
      ({ coordinate }) => coordinate === "channel-mutes",
    );

  expect(await apply()).toEqual({ status: "applied", muted: true });
  await expect(muted).toBeVisible();
  expect(signedMutes()).toHaveLength(0);
  await choose("Unmute");
  await expect(muted).toHaveCount(0);
  expect(signedMutes()).toHaveLength(0);
  await expect(
    beta.getByRole("img", { name: /^1 observed unread message/ }),
  ).toBeVisible();
  expect((await readJournal(page))?.state.frontiers.beta).toBeUndefined();

  await page.reload();
  await openPage(page, "Messages");
  await expect(beta).toBeVisible();
  await expect(muted).toHaveCount(0);
  expect(await apply()).toEqual({ status: "preserved", muted: false });
  await choose("Mute");
  await expect
    .poll(() => signedMutes().at(-1)?.blob.channels.beta.muted)
    .toBe(true);
  await expect(muted).toBeVisible();
  await choose("Unmute");
  await expect
    .poll(() => signedMutes().at(-1)?.blob.channels.beta.muted)
    .toBe(false);
  await expect(muted).toHaveCount(0);
  expect(signedMutes()).toHaveLength(2);
  expect((await readJournal(page))?.state.frontiers.beta).toBeUndefined();
});
