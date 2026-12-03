import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({ largeSidebar: true, historyCounts: { alpha: 1, beta: 1 } });

const sidebar = (page) =>
  page.getByRole("complementary", { name: "Sidebar", exact: true });
const list = (page) =>
  page.getByRole("navigation", { name: "Subscribed channels" });

// "See all" ends a card that hides conversations, and slides to the card's
// subnav, which keeps the list's place behind it until Back.
test("See all slides to a card's subnav and back", async ({ page, app }) => {
  await open(page, app);
  const seeAll = list(page)
    .getByRole("button", { name: /^See all \d+ in / })
    .first();
  await expect(seeAll).toBeVisible();
  await expect(seeAll).toHaveText("See all");
  const [, count, card] =
    /^See all (\d+) in (.+)$/.exec(
      (await seeAll.getAttribute("aria-label")) ?? "",
    ) ?? [];
  const total = Number(count);
  const section = seeAll.locator("xpath=ancestor::*[@data-sidebar-card][1]");
  const shown = section.locator(
    "[data-card-rows] [data-card-row]:not([data-card-clipped])",
  );
  expect(await shown.count()).toBeLessThan(total);
  // It sits under the card's last row that shows.
  const lastRow = await shown.last().boundingBox();
  const box = await seeAll.boundingBox();
  expect(box.y).toBeGreaterThanOrEqual(lastRow.y + lastRow.height - 1);

  // The page shares the list's frame, so its card sits where the list's
  // first card sits at rest.
  const firstCard = await list(page)
    .locator("[data-sidebar-card]")
    .first()
    .boundingBox();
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
  await expect(list(page)).toHaveJSProperty("inert", true);
  await expect
    .poll(async () => {
      const box = await subnav.boundingBox();
      return [box.x, box.y, box.width].map(Math.round);
    })
    .toEqual([firstCard.x, firstCard.y, firstCard.width].map(Math.round));

  // Escape goes back, focus returns, and the list kept its place.
  await page.keyboard.press("Escape");
  await expect(subnav).toHaveCount(0);
  await expect(seeAll).toBeFocused();
  await expect(list(page)).toHaveJSProperty("inert", false);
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

  // Back returns to the list.
  await back.click();
  await expect(subnav).toHaveCount(0);
  await expect(list(page)).toHaveJSProperty("inert", false);
});
