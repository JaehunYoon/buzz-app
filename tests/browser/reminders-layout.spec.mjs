import { expect, test } from "./playwright-test.mjs";
import { build, preview } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";

let server;
let directory;
let url;

test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  directory = await mkdtemp(join(tmpdir(), "buzz-reminders-layout-"));
  const config = {
    root,
    configFile: false,
    envFile: false,
    logLevel: "error",
    plugins: [react()],
    build: {
      rollupOptions: {
        input: join(root, "tests/browser/reminders-layout.html"),
      },
      outDir: join(directory, "dist"),
      emptyOutDir: true,
      target: "esnext",
    },
  };
  await build(config);
  server = await preview({
    ...config,
    preview: { host: "127.0.0.1", port: 0, strictPort: true },
  });
  url = `http://127.0.0.1:${server.httpServer.address().port}/tests/browser/reminders-layout.html`;
});
test.afterAll(async () => {
  if (server) await new Promise((resolve) => server.httpServer.close(resolve));
  if (directory) await rm(directory, { recursive: true, force: true });
});

// 480 is the desktop minimum window width; 390 is a narrower content region.
for (const width of [480, 390]) {
  test(`reminder rows stay readable and contained at ${width}px`, async ({
    page,
  }) => {
    const { errors } = watchPageErrors(page);
    await page.setViewportSize({ width: 800, height: 900 });
    await page.goto(`${url}?width=${width}`);
    const rows = page.getByRole("listitem");
    await expect(rows).toHaveCount(2);
    for (const row of await rows.all()) {
      const box = await row.boundingBox();
      const geometry = await row.evaluate((el) => ({
        overflow: el.scrollWidth - el.clientWidth,
        // The message navigation target keeps the text width independent of completion.
        text: el.querySelector("button.navigation-item").getBoundingClientRect()
          .width,
      }));
      expect(geometry.overflow, "row content stays inside the row").toBe(0);
      expect(geometry.text, "text keeps a readable width").toBeGreaterThan(
        width / 2,
      );
      for (const button of await row.getByRole("button").all()) {
        const control = await button.boundingBox();
        expect(control.x).toBeGreaterThanOrEqual(box.x);
        expect(control.x + control.width).toBeLessThanOrEqual(
          box.x + box.width,
        );
      }
    }
    // The due date reads on one line rather than one word per line.
    const due = rows.first().locator("time");
    const lineHeight = await due.evaluate((el) =>
      Number.parseFloat(getComputedStyle(el).lineHeight),
    );
    expect((await due.boundingBox()).height).toBeLessThan(lineHeight * 1.5);
    // A note is read only here, so it wraps in full rather than clamping.
    const note = page.getByText("x".repeat(2000), { exact: true });
    expect(
      await note.evaluate((el) => el.scrollHeight - el.clientHeight),
      "the whole note is visible",
    ).toBe(0);
    expect((await note.boundingBox()).height).toBeGreaterThan(lineHeight * 3);
    // Compact time and ellipsis triggers retain pointer menus in the real browser.
    await rows
      .first()
      .getByRole("button", { name: "Snooze: Ada Lovelace" })
      .click();
    await expect(
      page.getByRole("menuitem", { name: /^In 1 hour/ }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await rows
      .first()
      .getByRole("button", { name: "More actions: Ada Lovelace" })
      .click();
    await expect(
      page.getByText("Ada Lovelace · #release-planning", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("menuitem", { name: "Open message", exact: true }),
    ).toBeVisible();
    const cancel = page.getByRole("menuitem", {
      name: "Cancel reminder",
      exact: true,
    });
    // Keyboard highlight uses the same danger fill as pointer highlight.
    // Base UI ignores WebKit's zero-delta synthetic hover events.
    await page
      .getByRole("menuitem", { name: "Open message", exact: true })
      .focus();
    await page.keyboard.press("ArrowDown");
    await expect(cancel).toHaveAttribute("data-highlighted", "");
    const danger = await cancel.evaluate((el) => ({
      color: getComputedStyle(el).color,
      icon: getComputedStyle(el.querySelector("svg")).color,
      background: getComputedStyle(el).backgroundColor,
    }));
    expect(danger.icon).toBe(danger.color);
    expect(danger.background).not.toBe("rgba(0, 0, 0, 0)");
    await page.keyboard.press("Escape");
    // Reduced motion keeps a visible static boundary, and keyboard activation
    // still opens the same snooze choices after the border treatment changes.
    const snooze = rows
      .first()
      .getByRole("button", { name: "Snooze: Ada Lovelace" });
    const dashOffset = () =>
      snooze
        .locator("rect")
        .evaluate((el) => getComputedStyle(el).strokeDashoffset);
    const initialOffset = await dashOffset();
    await expect.poll(dashOffset).not.toBe(initialOffset);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const border = await snooze.evaluate((el) => {
      const outline = el.querySelector(".buzz-button-attention");
      const stroke = getComputedStyle(outline.querySelector("rect"));
      return {
        animation: stroke.animationName,
        stroke: stroke.stroke,
        dashes: stroke.strokeDasharray,
        opacity: Number(getComputedStyle(outline).opacity),
      };
    });
    expect(border.animation).toBe("none");
    expect(border.stroke).not.toBe("none");
    expect(border.dashes).not.toBe("none");
    expect(border.opacity).toBeGreaterThan(0);
    await snooze.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("menuitem", { name: /^In 1 hour/ }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    expect(errors).toEqual([]);
  });
}

test("completion preserves section alignment and avatar opens its conversation", async ({
  page,
}) => {
  const { errors } = watchPageErrors(page);
  // Keep the three scheduled demo rows in Today regardless of the runner's clock.
  await page.clock.setFixedTime(new Date("2026-10-14T12:00:00Z"));
  await page.goto(`${url}?width=900&demo`);
  const today = page.getByRole("region", { name: "Today", exact: true });
  // Pointer completion removes a whole section, then a row in a surviving one.
  await page
    .getByRole("region", { name: "Overdue" })
    .getByRole("checkbox")
    .click();
  await expect(page.getByRole("region", { name: "Overdue" })).toHaveCount(0);
  await today.getByRole("checkbox").first().click();
  const done = page.getByRole("region", { name: "Done", exact: true });
  await done.getByRole("button", { name: "Done 2" }).click();
  await expect(done.getByRole("listitem")).toHaveCount(2);
  const heading = (locator) =>
    locator.evaluate((el) => {
      const text = el.querySelector("span");
      const style = getComputedStyle(text);
      return {
        x: text.getBoundingClientRect().x,
        size: style.fontSize,
        weight: style.fontWeight,
        lineHeight: style.lineHeight,
      };
    });
  expect(await heading(done.getByRole("heading"))).toEqual(
    await heading(today.getByRole("heading")),
  );
  const centerX = (locator) =>
    locator.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return rect.x + rect.width / 2;
    });
  expect(await centerX(done.getByRole("heading").locator("svg"))).toBe(
    await centerX(
      today.getByRole("button", { name: "More actions: Ada Lovelace" }).first(),
    ),
  );
  const textX = (region) =>
    region
      .getByRole("button", { name: "Open message from Ada Lovelace" })
      .first()
      .evaluate((el) => el.getBoundingClientRect().x);
  expect(await textX(done)).toBe(await textX(today));
  await today
    .getByRole("button", { name: "Open conversation: #release-planning" })
    .first()
    .click();
  await expect(
    page.getByText("Demo conversation", { exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("dialog")
      .getByText("Share the final designs", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  // Keyboard completion is immediate and focus stays on another actionable row.
  await today.getByRole("checkbox").first().focus();
  await page.keyboard.press("Space");
  await expect(today.getByRole("checkbox")).toHaveCount(1);
  await expect(today.getByRole("checkbox")).toBeFocused();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await today.getByRole("checkbox").click();
  await expect(
    page.getByRole("region", { name: "Today", exact: true }),
  ).toHaveCount(0);
  await expect(done.getByRole("button", { name: "Done 4" })).toBeVisible();
  expect(errors).toEqual([]);
});

for (const message of [false, true]) {
  test(`the ${message ? "message" : "standalone"} editor keeps focused fields clear of the title and actions at 200% text`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 480, height: 720 });
    await page.goto(`${url}?width=480&demo`);
    await page.evaluate(() => {
      document.documentElement.style.fontSize = "200%";
      document.documentElement.dataset.colorMode = "dark";
    });

    await page
      .getByRole("button", {
        name: message ? "Set a reminder" : "New reminder",
      })
      .click();
    const name = message ? "Remind me" : "New reminder";
    const dialog = page.getByRole("dialog", { name });
    const title = dialog.getByRole("heading", { name });
    const note = dialog.getByRole("textbox", {
      name: message ? "Note (optional)" : "Reminder text",
    });
    const when = dialog.getByRole("combobox", { name: "When" });
    const cancel = dialog.getByRole("button", { name: "Cancel" });
    const save = dialog.getByRole("button", { name: "Set reminder" });
    const body = dialog.locator(".buzz-dialog-body");
    const firstLineExposed = () =>
      note.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return (
          document.elementFromPoint(
            rect.left +
              el.clientLeft +
              Number.parseFloat(style.paddingLeft) +
              8,
            rect.top +
              el.clientTop +
              Number.parseFloat(style.paddingTop) +
              Number.parseFloat(style.lineHeight) / 2,
          ) === el
        );
      });

    await expect(message ? when : note).toBeFocused();
    if (message) {
      await page.keyboard.press("Tab");
      await expect(note).toBeFocused();
      await expect.poll(firstLineExposed).toBe(true);
    }
    await note.fill("Renew insurance\nReview deductible");
    await expect.poll(firstLineExposed).toBe(true);
    await page.keyboard.press(message ? "Shift+Tab" : "Tab");
    await expect(when).toBeFocused();
    const whenExposed = () =>
      when.evaluate((el) => {
        const { left, top, width, height } = el.getBoundingClientRect();
        return el.contains(
          document.elementFromPoint(left + width / 2, top + height - 2),
        );
      });
    await expect.poll(whenExposed).toBe(true);

    const box = await dialog.boundingBox();
    await page.mouse.move(box.x + 12, box.y + box.height / 2);
    await page.mouse.wheel(0, 1000);
    await expect
      .poll(() =>
        body.evaluate(
          (el) =>
            el.scrollTop > 0 &&
            el.scrollTop === el.scrollHeight - el.clientHeight,
        ),
      )
      .toBe(true);
    await expect(title).toBeInViewport();
    await expect(save).toBeInViewport();
    await expect.poll(whenExposed).toBe(!message);

    await page.keyboard.press(message ? "Tab" : "Shift+Tab");
    await expect(note).toBeFocused();
    await expect.poll(firstLineExposed).toBe(true);
    await expect(note).toHaveValue("Renew insurance\nReview deductible");
    await page.keyboard.press(message ? "Shift+Tab" : "Tab");
    await expect(when).toBeFocused();
    await expect.poll(whenExposed).toBe(true);
    if (message) {
      await page.keyboard.press("Tab");
      await expect(note).toBeFocused();
      await expect.poll(firstLineExposed).toBe(true);
    }
    await page.keyboard.press("Tab");
    await expect(cancel).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(save).toBeFocused();
  });
}

test("native history restores the reminder draft, explicit dismissal retires it, and saved lines stay distinct", async ({
  page,
}) => {
  await page.goto(`${url}?width=900&demo`);
  const open = page.getByRole("button", { name: "New reminder" });
  const dialog = page.getByRole("dialog", { name: "New reminder" });
  const note = dialog.getByRole("textbox", { name: "Reminder text" });
  await open.click();
  await note.fill("Renew insurance\nReview deductible");
  await page.goBack();
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeVisible();
  await page.goBack();
  await expect(page.getByText("Fixture home", { exact: true })).toBeVisible();
  await page.goForward();
  await expect(open).toBeVisible();
  await page.goForward();
  await expect(note).toHaveValue("Renew insurance\nReview deductible");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page.goBack();
  await expect(page.getByText("Fixture home", { exact: true })).toBeVisible();
  await page.goForward();
  await expect(open).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await open.click();
  await expect(note).toHaveValue("");
  await note.fill("Renew insurance\nReview deductible");
  await dialog
    .getByRole("button", { name: "Set reminder", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  const saved = page.getByText("Renew insurance Review deductible", {
    exact: true,
  });
  await expect(saved).toBeVisible();
  expect(
    await saved.evaluate((el) => {
      const range = document.createRange();
      const text = el.firstChild;
      const newline = text.textContent.indexOf("\n");
      range.setStart(text, 0);
      range.setEnd(text, newline);
      const first = range.getBoundingClientRect();
      range.setStart(text, newline + 1);
      range.setEnd(text, text.length);
      return range.getBoundingClientRect().top > first.top;
    }),
  ).toBe(true);
  await page.goBack();
  await expect(page.getByText("Fixture home", { exact: true })).toBeVisible();
  await page.goForward();
  await expect(open).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

test("pointer completion animates surviving rows in a scrolled list", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-10-14T12:00:00Z"));
  await page.setViewportSize({ width: 1000, height: 260 });
  await page.goto(`${url}?width=900&demo`);
  const today = page.getByRole("region", { name: "Today", exact: true });
  const checkbox = today.getByRole("checkbox").nth(1);
  await checkbox.scrollIntoViewIfNeeded();
  await checkbox.evaluate((el) => {
    const section = el.closest("section");
    const survivor = section.querySelectorAll("li")[2];
    el.addEventListener(
      "pointerdown",
      () => {
        const samples = [survivor.getBoundingClientRect().y];
        const exitChecks = [];
        window.completionFrames = { samples, exitChecks, finished: false };
        const sample = () => {
          samples.push(survivor.getBoundingClientRect().y);
          if (el.isConnected && el.closest("[inert]")) {
            exitChecks.push(el.getAttribute("aria-checked"));
          }
          if (
            section.querySelectorAll("li").length === 2 &&
            getComputedStyle(survivor).transform === "none"
          ) {
            window.completionFrames.finished = true;
          } else requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      },
      { once: true },
    );
  });
  await checkbox.click();
  await expect
    .poll(() => page.evaluate(() => window.completionFrames?.finished))
    .toBe(true);
  const samples = await page.evaluate(() => window.completionFrames.samples);
  const exitChecks = await page.evaluate(
    () => window.completionFrames.exitChecks,
  );
  expect(exitChecks.length).toBeGreaterThan(0);
  expect(exitChecks.every((checked) => checked === "true")).toBe(true);
  const start = samples[0];
  const end = samples.at(-1);
  expect(start - end).toBeGreaterThan(20);
  expect(
    samples.some((y) => y < start - 1 && y > end + 1),
    "the next row moves through intermediate positions instead of jumping into the fading row",
  ).toBe(true);
});

// Only a browser can detect a sidebar row clipping a badge's text or bubble.
// Use the real plugin contribution inside PageNavigation, not a copied count.
test("due reminder counts fit the sidebar row at every supported text size", async ({
  page,
}) => {
  const { unexplained } = watchPageErrors(page);
  for (const count of [0, 1, 12, 125]) {
    await page.goto(`${url}?rows&count=${count}`);
    const row = page.getByRole("button", { name: /Reminders/ });
    const badge = row.getByRole("img", { name: `${count} due`, exact: true });
    if (!count) {
      await expect(row).toBeVisible();
      await expect(badge).toHaveCount(0);
      continue;
    }
    await expect(badge).toHaveText(count > 99 ? "99+" : String(count));
    await page.evaluate(() => document.fonts.ready);
    for (const width of [480, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      for (const mode of ["light", "dark"]) {
        for (const font of ["default", "larger"]) {
          await page.evaluate(
            ({ mode, font }) => {
              document.documentElement.dataset.colorMode = mode;
              document.documentElement.dataset.fontSize = font;
            },
            { mode, font },
          );
          const geometry = await badge.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            const row = el.closest("button").getBoundingClientRect();
            const icon = el
              .closest("button")
              .querySelector("svg")
              .getBoundingClientRect();
            const label = [...el.closest("button").querySelectorAll("span")]
              .find((span) => span.textContent === "Reminders")
              .getBoundingClientRect();
            const scrollport = el.closest("nav").getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(el);
            const text = range.getBoundingClientRect();
            return {
              bubbleFits:
                rect.left >= row.left &&
                rect.right <= row.right &&
                rect.top >= row.top &&
                rect.bottom <= row.bottom,
              textFits:
                text.left >= rect.left &&
                text.right <= rect.right &&
                text.top >= rect.top &&
                text.bottom <= rect.bottom,
              clearOfIcon: rect.left >= icon.right,
              clearOfLabel: rect.left >= label.right,
              insideScrollport:
                rect.left >= scrollport.left &&
                rect.right <= scrollport.right &&
                rect.top >= scrollport.top &&
                rect.bottom <= scrollport.bottom,
              overflow: el.scrollWidth - el.clientWidth,
              fontSize: Number.parseFloat(getComputedStyle(el).fontSize),
              rowHeight: row.height,
              background: getComputedStyle(el).backgroundColor,
            };
          });
          expect(
            geometry.bubbleFits,
            `${count}, ${width}, ${mode}, ${font}`,
          ).toBe(true);
          expect(geometry.textFits).toBe(true);
          expect(geometry.clearOfIcon).toBe(true);
          expect(geometry.clearOfLabel).toBe(true);
          expect(geometry.insideScrollport).toBe(true);
          expect(geometry.overflow).toBe(0);
          expect(geometry.fontSize).toBeLessThan(geometry.rowHeight / 2);
          expect(geometry.background).not.toBe("rgba(0, 0, 0, 0)");
        }
      }
    }
    // A badge must not intercept the row's pointer or keyboard action.
    await page.goto(`${url}?rows&count=${count}&inactive`);
    await expect(row).not.toHaveAttribute("aria-current");
    await badge.click();
    await expect(row).toHaveAttribute("aria-current", "page");
    await page.reload();
    await row.focus();
    await page.keyboard.press("Enter");
    await expect(row).toHaveAttribute("aria-current", "page");
  }
  expect(unexplained()).toEqual([]);
});
