import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

// TEMPORARY: the subnav experience, chosen by the top bar's switch. Remove
// with see-all-style once one experience is picked.
test.use({ largeSidebar: true, historyCounts: { alpha: 1, beta: 1 } });

const sidebar = (page) =>
  page.getByRole("complementary", { name: "Sidebar", exact: true });
const list = (page) =>
  page.getByRole("navigation", { name: "Subscribed channels" });
const rows = (page) => list(page).locator("[data-sidebar-list-content]");
const SEE_ALL = /^See all in (.+), (\d+) conversations$/;

// The switch flips "See more" to "See all", which slides to the card's
// subnav, keeping the list's place behind it until Back.
test("the switch's Subnav slides a card's conversations in and back", async ({
  page,
  app,
}) => {
  await open(page, app);
  await page.getByRole("button", { name: "See more: Grow" }).click();
  const seeAll = list(page).getByRole("button", { name: SEE_ALL }).first();
  await expect(seeAll).toBeVisible();
  await expect(seeAll).toHaveText("See all");
  const [, card, count] =
    SEE_ALL.exec((await seeAll.getAttribute("aria-label")) ?? "") ?? [];
  const total = Number(count);

  await list(page).evaluate((element) => {
    element.scrollTop = 40;
  });
  const scrolled = await list(page).evaluate((element) => element.scrollTop);
  await seeAll.click();
  const subnav = sidebar(page).getByRole("region", { name: card });
  await expect(subnav).toBeVisible();
  const back = subnav.getByRole("button", { name: `Back from ${card}` });
  await expect(back).toBeFocused();
  await expect(subnav.locator("[data-card-row]")).toHaveCount(total);
  await expect(rows(page)).toHaveJSProperty("inert", true);

  // Escape goes back, focus returns, and the list kept its place.
  await page.keyboard.press("Escape");
  await expect(subnav).toHaveCount(0);
  await expect(seeAll).toBeFocused();
  await expect(rows(page)).toHaveJSProperty("inert", false);
  expect(await list(page).evaluate((element) => element.scrollTop)).toBe(
    scrolled,
  );

  // Opening a conversation from the subnav keeps it, marking the one open.
  await seeAll.click();
  await expect(subnav).toBeVisible();
  const row = subnav
    .locator("[data-card-row]")
    .last()
    .locator("button[data-channel-id], button[data-solo-channel-id]")
    .first();
  const id =
    (await row.getAttribute("data-channel-id")) ??
    (await row.getAttribute("data-solo-channel-id"));
  await row.click();
  await expect(subnav).toBeVisible();
  await expect(
    subnav.locator(
      `[data-channel-id="${id}"][aria-current="page"], [data-solo-channel-id="${id}"][aria-current="page"]`,
    ),
  ).toHaveCount(1);

  // Back returns to the list; switching back restores "See more".
  await back.click();
  await expect(subnav).toHaveCount(0);
  await expect(rows(page)).toHaveJSProperty("inert", false);
  await page.getByRole("button", { name: "See more: Subnav" }).click();
  await expect(
    list(page)
      .getByRole("button", { name: /^See more in / })
      .first(),
  ).toBeVisible();
});
