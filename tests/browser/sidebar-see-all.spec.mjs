import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({ largeSidebar: true, historyCounts: { alpha: 1, beta: 1 } });

const sidebar = (page) =>
  page.getByRole("complementary", { name: "Sidebar", exact: true });
const list = (page) =>
  page.getByRole("navigation", { name: "Subscribed channels" });

// "See more" ends a card that hides conversations, and grows the card in
// place over the sidebar, keeping the list's place behind it.
test("See more shows a card's conversations in place over the sidebar", async ({
  page,
  app,
}) => {
  await open(page, app);
  const expand = list(page)
    .getByRole("button", { name: /^See \d+ in / })
    .first();
  await expect(expand).toBeVisible();
  await expect(expand).toHaveText("See more");
  const [, count, card] =
    /^See (\d+) in (.+)$/.exec(
      (await expand.getAttribute("aria-label")) ?? "",
    ) ?? [];
  const total = Number(count);
  const section = expand.locator("xpath=ancestor::*[@data-sidebar-card][1]");
  const shown = section.locator(
    "[data-card-rows] [data-card-row]:not([data-card-clipped])",
  );
  expect(await shown.count()).toBeLessThan(total);
  // It sits under the card's last row that shows.
  const lastRow = await shown.last().boundingBox();
  const box = await expand.boundingBox();
  expect(box.y).toBeGreaterThanOrEqual(lastRow.y + lastRow.height - 1);

  await list(page).evaluate((element) => {
    element.scrollTop = 40;
  });
  const scrolled = await list(page).evaluate((element) => element.scrollTop);
  await expand.click();
  const sheet = sidebar(page).getByRole("dialog", { name: card });
  await expect(sheet).toBeVisible();
  const collapse = sheet.getByRole("button", { name: `Collapse ${card}` });
  await expect(collapse).toBeFocused();
  await expect(sheet.locator("[data-card-row]")).toHaveCount(total);
  await expect(list(page)).toHaveJSProperty("inert", true);

  // Escape closes it, focus returns, and the list kept its place.
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(expand).toBeFocused();
  await expect(list(page)).toHaveJSProperty("inert", false);
  expect(await list(page).evaluate((element) => element.scrollTop)).toBe(
    scrolled,
  );

  // The collapse button closes it too.
  await expand.click();
  await expect(sheet).toBeVisible();
  await collapse.click();
  await expect(sheet).toHaveCount(0);

  // Opening a conversation from it opens it and closes the card.
  await expand.click();
  const row = sheet
    .locator("[data-card-row]")
    .last()
    .locator("button[data-channel-id], button[data-solo-channel-id]")
    .first();
  const id =
    (await row.getAttribute("data-channel-id")) ??
    (await row.getAttribute("data-solo-channel-id"));
  await row.click();
  await expect(sheet).toHaveCount(0);
  await expect(
    list(page).locator(
      `[data-channel-id="${id}"][aria-current="page"], [data-solo-channel-id="${id}"][aria-current="page"]`,
    ),
  ).toHaveCount(1);
});
