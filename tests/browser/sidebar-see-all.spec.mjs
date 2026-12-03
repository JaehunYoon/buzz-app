import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";
import { clickSidebarHeadingAction } from "./navigation.mjs";

test.use({ largeSidebar: true, historyCounts: { alpha: 1, beta: 1 } });

const sidebar = (page) =>
  page.getByRole("complementary", { name: "Sidebar", exact: true });
const list = (page) =>
  page.getByRole("navigation", { name: "Subscribed channels" });

// A card that hides conversations offers an expand button in its heading,
// between its menu and its create button. It grows the card in place over
// the sidebar, keeping the list's place behind it.
test("Expand shows a card's conversations in place over the sidebar", async ({
  page,
  app,
}) => {
  await open(page, app);
  const expand = list(page)
    .getByRole("button", { name: /^Expand / })
    .first();
  await expect(expand).toHaveCount(1);
  const card = /^Expand (.+)$/.exec(
    (await expand.getAttribute("aria-label")) ?? "",
  )?.[1];
  const section = expand.locator("xpath=ancestor::*[@data-sidebar-card][1]");
  const shown = await section
    .locator("[data-card-rows] [data-card-row]:not([data-card-clipped])")
    .count();
  const total = await section
    .locator("[data-card-rows] [data-card-row]")
    .count();
  expect(shown).toBeLessThan(total);
  // No "See all" row ends the card any more.
  await expect(section.getByText("See all")).toHaveCount(0);
  // It sits after the menu and before the create button.
  const order = await section
    .locator(
      "[data-navigation-reveal] button, .navigation-section-heading button",
    )
    .evaluateAll((buttons) => buttons.map((b) => b.getAttribute("aria-label")));
  const at = order.indexOf(`Expand ${card}`);
  expect(order[at - 1] ?? "").toMatch(/^More actions for /);

  await list(page).evaluate((element) => {
    element.scrollTop = 40;
  });
  const scrolled = await list(page).evaluate((element) => element.scrollTop);
  await clickSidebarHeadingAction(expand);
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
  await clickSidebarHeadingAction(expand);
  await expect(sheet).toBeVisible();
  await collapse.click();
  await expect(sheet).toHaveCount(0);

  // Opening a conversation from it opens it and closes the card.
  await clickSidebarHeadingAction(expand);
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
