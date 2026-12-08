import { expect } from "@playwright/test";
import { test } from "./source-fixture.mjs";

// Browser-only: real intersection within the scrollport must fetch missing later names.
test("scrolling a reaction preview loads previously uncached names", async ({
  page,
}) => {
  let releaseLast;
  const lastGate = new Promise((resolve) => {
    releaseLast = resolve;
  });
  let lastRequested = false;
  await page.route("**/fixture-reactor-profiles?*", async (route) => {
    const names = new URL(route.request().url()).searchParams
      .get("names")
      .split(",");
    if (names.includes("Teammate 150")) {
      lastRequested = true;
      await lastGate;
    }
    await route.fulfill({ body: "ok" });
  });
  try {
    await page.goto(
      "/tests/fixtures/emoji.html?reactions&grouped=150&cold-profiles",
    );
    await page.getByRole("button", { name: "👍: 150 people" }).focus();
    const people = page.getByRole("region", { name: "Everyone who reacted" });
    await expect(people).toContainText("Teammate 1");
    const last = people.locator("[data-author]").last();
    await expect(last).toHaveText(/, [a-f0-9]{10}$/);
    // Wait for initial intersection delivery before asserting no offscreen read.
    expect(
      await last.evaluate(
        (el) =>
          new Promise((resolve) => {
            const observer = new IntersectionObserver(
              ([entry]) => {
                observer.disconnect();
                resolve(entry.isIntersecting);
              },
              { root: el.closest("section") },
            );
            observer.observe(el);
          }),
      ),
    ).toBe(false);
    expect(lastRequested).toBe(false);
    await people.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect.poll(() => lastRequested).toBe(true);
    await expect(last).toHaveText(/, [a-f0-9]{10}$/);
    releaseLast();
    await expect(last).toHaveText(", Teammate 150");
    await page.keyboard.press("Escape");
    await expect(people).toHaveCount(0);
  } finally {
    releaseLast();
  }
});
