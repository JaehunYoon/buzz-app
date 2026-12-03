import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({ largeSidebar: true, historyCounts: { alpha: 1, beta: 1 } });

const sidebar = (page) =>
  page.getByRole("complementary", { name: "Sidebar", exact: true });
const list = (page) =>
  page.getByRole("navigation", { name: "Subscribed channels" });
/** The list's own rows, which wait inert behind an open card. */
const rows = (page) => list(page).locator("[data-sidebar-list-content]");
const SEE_MORE = /^See more in (.+), (\d+) conversations$/;
const seeMore = (page) =>
  list(page).getByRole("button", { name: SEE_MORE }).first();
async function opened(page) {
  const expand = seeMore(page);
  await expect(expand).toBeVisible();
  const [, card, count] =
    SEE_MORE.exec((await expand.getAttribute("aria-label")) ?? "") ?? [];
  return { expand, card, total: Number(count) };
}

// "See more" ends a card that hides conversations, and grows the card in
// place over the sidebar, keeping the list's place behind it.
test("See more shows a card's conversations in place over the sidebar", async ({
  page,
  app,
}) => {
  await open(page, app);
  const { expand, card, total } = await opened(page);
  await expect(expand).toHaveText("See more");
  await expect(expand).toHaveAttribute("aria-haspopup", "dialog");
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
  // Its rows render only in the open card; the list's wait inert behind it.
  await expect(section.locator("[data-card-row]")).toHaveCount(0);
  await expect(rows(page)).toHaveJSProperty("inert", true);

  // Escape closes it, focus returns, and the list kept its place.
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(expand).toBeFocused();
  await expect(rows(page)).toHaveJSProperty("inert", false);
  expect(await list(page).evaluate((element) => element.scrollTop)).toBe(
    scrolled,
  );

  // The collapse button closes it too, shrinking onto the card at its real
  // size: nothing below the card moves while it does.
  await expand.click();
  await expect(sheet).toBeVisible();
  // Grown and settled.
  await expect
    .poll(() =>
      sheet.evaluate((element) =>
        element
          .getAnimations()
          .some((animation) => animation.playState === "running"),
      ),
    )
    .toBe(false);
  const sampling = page.evaluate(
    (key) =>
      new Promise((resolve) => {
        const card = document.querySelector(`[data-sidebar-section="${key}"]`);
        const at = () => Math.round(card.getBoundingClientRect().bottom);
        const seen = new Set([at()]);
        const frame = () => {
          seen.add(at());
          if (document.querySelector("[data-sidebar-sheet]"))
            requestAnimationFrame(frame);
          else resolve([...seen]);
        };
        requestAnimationFrame(frame);
      }),
    await section.getAttribute("data-sidebar-section"),
  );
  await collapse.click();
  await expect(sheet).toHaveCount(0);
  expect((await sampling).length).toBe(1);

  // Reopened while it shrinks over See more, Collapse takes focus again.
  await expand.click();
  await expect(collapse).toBeFocused();
  await collapse.click();
  await expand.dispatchEvent("click");
  await expect(collapse).toBeFocused();
  await collapse.click();
  await expect(sheet).toHaveCount(0);

  // Opening a conversation from it opens it and closes the card. Focus goes
  // where opening it from the list sends it, never to the page itself.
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
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.activeElement !== document.body &&
          !document.activeElement?.closest("[data-sidebar-sheet]"),
      ),
    )
    .toBe(true);
});

test("rows in the open card are the live ones", async ({ page, app }) => {
  await open(page, app);
  const { expand, card } = await opened(page);
  await expand.click();
  const sheet = sidebar(page).getByRole("dialog", { name: card });
  await expect(sheet).toBeVisible();
  const first = sheet
    .locator("button[data-channel-id], button[data-solo-channel-id]")
    .first();
  // Conversation shortcuts step through the open card's rows.
  const firstId = await first.getAttribute("data-channel-id");
  await first.click();
  await expect(sheet).toHaveCount(0);
  await expand.click();
  await expect(sheet).toBeVisible();
  await page.keyboard.press("Alt+ArrowDown");
  const second = sheet.locator('button[aria-current="page"]');
  await expect(second).toHaveCount(1);
  await expect(second).not.toHaveAttribute("data-channel-id", firstId);
  // Stepping past the open card's visible rows scrolls its own rows, so the
  // open conversation stays in view.
  const scroller = sheet.locator("[data-scroll-fade]");
  const before = await scroller.evaluate((element) => element.scrollTop);
  for (let step = 0; step < 30; step++)
    await page.keyboard.press("Alt+ArrowDown");
  await expect(sheet.locator('button[aria-current="page"]')).toBeInViewport();
  expect(
    await scroller.evaluate((element) => element.scrollTop),
  ).toBeGreaterThan(before);
  const current = await sheet
    .locator('button[aria-current="page"]')
    .boundingBox();
  const box = await scroller.boundingBox();
  expect(current.y + current.height).toBeLessThanOrEqual(
    box.y + box.height + 1,
  );

  // A row's menu opens once, and Escape in it closes only the menu.
  await second.click({ button: "right" });
  await expect(page.getByRole("menu")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(sheet).toBeVisible();
  await expect(second).toBeFocused();
});

test.describe("an open workspace card", () => {
  test.use({
    largeSidebar: false,
    productionBroker: true,
    savedSidebar: true,
    sortingSidebar: true,
    savedSidebarAssignments: { cedar: "work", maple: "work", willow: "work" },
  });
  test("removed from its own menu, leaves the sidebar usable", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const work = sidebar(page).locator('[data-sidebar-section="group:work"]');
    const grip = work.getByRole("separator", { name: "Resize Work" });
    await expect(grip).toBeVisible();
    await grip.focus();
    for (let step = 0; step < 4; step++) await page.keyboard.press("ArrowUp");
    const expand = work.getByRole("button", { name: SEE_MORE });
    await expect(expand).toBeVisible();
    await expand.click();
    const sheet = sidebar(page).getByRole("dialog", { name: "Work" });
    await expect(sheet).toBeVisible();
    await sheet.getByRole("button", { name: "More actions for Work" }).click();
    await page
      .getByRole("menuitem", { name: "Remove workspace", exact: true })
      .click();
    const confirm = page.getByRole("dialog", { name: "Remove Work?" });
    await confirm
      .getByRole("button", { name: "Remove workspace", exact: true })
      .click();
    await expect(work).toHaveCount(0);
    await expect(sheet).toHaveCount(0);
    await expect(rows(page)).toHaveJSProperty("inert", false);
    await list(page).locator('[data-channel-id="cedar"]').click();
    await expect(
      list(page).locator('[data-channel-id="cedar"]'),
    ).toHaveAttribute("aria-current", "page");
  });
});
