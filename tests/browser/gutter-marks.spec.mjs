import { test, expect } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";
import { clickRow, virtuaIdle } from "./timeline.mjs";

test.use({ video: "on" });
for (const density of ["default", "compact"]) {
  test(`gutter marks preview, expand and reveal title messages in ${density} density`, async ({
    page,
  }, testInfo) => {
    const server = await createServer({
      configFile: false,
      envFile: false,
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, strictPort: false },
    });
    await server.listen();
    try {
      await page.setViewportSize({ width: 860, height: 700 });
      await page.goto(
        `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/activity-groups.html?thread-title&gutter`,
      );
      await page
        .getByRole("button", {
          name: density === "compact" ? "Compact" : "Bubbles",
          exact: true,
        })
        .click();
      const history = page.getByRole("region", {
        name: "Channel message history",
      });
      await expect(
        history.getByRole("button", { name: /^Thread by/ }),
      ).toHaveCount(3);
      await page.screenshot({
        path: testInfo.outputPath(`gutter-${density}-before.png`),
      });
      await page.getByRole("button", { name: "Channel actions" }).click();
      await expect(
        page.getByRole("menuitemradio", { name: "Compact rows" }),
      ).toHaveAttribute("aria-checked", "true");
      await page.getByRole("menuitemradio", { name: "Gutter marks" }).click();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      const marks = history.locator("[data-gutter-side]");
      await expect(marks).toHaveCount(density === "compact" ? 1 : 2);
      await expect(
        history.getByRole("button", { name: /^Thread by/ }),
      ).toHaveCount(0);
      for (const width of [860, 420]) {
        await page.setViewportSize({ width, height: 700 });
        await virtuaIdle(page, history);
        await page.screenshot({
          path: testInfo.outputPath(`gutter-${density}-${width}-closed.png`),
        });
        const mark = marks.first();
        await mark.hover();
        await expect(
          page
            .getByRole("button", { name: "Open thread", exact: true })
            .first(),
        ).toBeVisible();
        if (width === 860) {
          await page
            .getByRole("button", { name: "Open thread", exact: true })
            .first()
            .click();
          await expect(page.locator("output")).toContainText("Opened thread");
          await page.mouse.move(0, 0);
          await mark.hover();
          await expect(
            page
              .getByRole("button", { name: "Open thread", exact: true })
              .first(),
          ).toBeVisible();
        }
        await mark.press("Escape");
        await expect(
          page.getByRole("button", { name: "Open thread", exact: true }),
        ).toHaveCount(0);
        await mark.click();
        await expect(
          page.getByRole("button", { name: "Open thread", exact: true }),
        ).toHaveCount(0);
        await expect(
          history.getByRole("button", { name: /^Thread by/ }),
        ).toHaveCount(3);
        await expect(mark).toHaveAttribute("aria-expanded", "true");
        await page.screenshot({
          path: testInfo.outputPath(`gutter-${density}-${width}-tray.png`),
        });
        if (width === 860) {
          const titleRow = history.getByRole("button", {
            name: /^Thread by .*: Second thread title/,
          });
          await titleRow.hover();
          await titleRow
            .locator("xpath=..")
            .getByRole("button", { name: "More message actions" })
            .click();
          await expect(page.getByRole("menu")).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(page.getByRole("menu")).toHaveCount(0);
          await expect(
            history.getByRole("button", { name: "Collapse", exact: true }),
          ).toBeVisible();
        }
        await history
          .getByRole("button", { name: "Collapse", exact: true })
          .click();
        await expect(
          history.getByRole("button", { name: /^Thread by/ }),
        ).toHaveCount(0);
        await page.screenshot({
          path: testInfo.outputPath(`gutter-${density}-${width}.png`),
        });
      }
      if (density === "default") {
        await marks.first().click({ modifiers: ["Meta"] });
        await expect(page.getByText("Opened thread activity-3")).toBeVisible();
      }
      await page.getByRole("button", { name: "Surround with history" }).click();
      await history.evaluate((element) => {
        element.scrollTop = 0;
      });
      await expect(marks).toHaveCount(0);
      await page.getByRole("button", { name: "Visit first update" }).click();
      const second = history.getByRole("button", {
        name: /^Thread by .*: Second thread title/,
      });
      await expect(second).toBeVisible();
      await second.press("Escape");
      await expect(second).toHaveCount(0);
      await virtuaIdle(page, history);
      await marks.first().hover();
      await marks.first().click();
      await history
        .getByRole("button", { name: /^Thread by .*: Second thread title/ })
        .scrollIntoViewIfNeeded();
      await clickRow(
        page,
        history.getByRole("button", {
          name: /^Thread by .*: Second thread title/,
        }),
        history,
      );
      await expect(
        page.getByText(`Opened thread ${"2".repeat(64)}`),
      ).toBeVisible();
    } finally {
      await server.close();
    }
  });
}
