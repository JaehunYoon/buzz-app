import { test, expect } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";
import { expectThreadOwners } from "./thread-owners.mjs";
import { settle } from "./timeline.mjs";

// Opens the fixture's thread again at the height that leaves its newest
// replies overflowing their reader by `overflow` px, in a window that holds it.
async function reopen(page, overflow) {
  const { top, height } = await page
    .getByRole("region", { name: "Thread messages" })
    .evaluate((el) => {
      const thread = el.closest("aside").getBoundingClientRect();
      return {
        top: thread.top + window.scrollY,
        height: thread.height - el.clientHeight + el.scrollHeight,
      };
    });
  await page.setViewportSize({
    width: page.viewportSize().width,
    height: Math.ceil(top + height - overflow),
  });
  await page.goto(`${page.url()}&threadHeight=${height - overflow}`);
}
// Scroll events and resize observations of the last change have run.
const settled = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );

test("reconnect repair failure keeps retry reachable at the newest replies", async ({
  page,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  try {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/messages.html?threadWindow=1`,
    );
    const history = page.getByRole("region", { name: "Thread messages" });
    await expectThreadOwners(history, 10);
    await expect
      .poll(() =>
        history.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeLessThan(2);
    const beforeRepair = await history.evaluate((el) => ({
      height: el.scrollHeight,
      top: el.querySelector("ol [data-message-id]").getBoundingClientRect().top,
    }));
    await page.evaluate(() => window.messagesFixture.holdReconnectRepair());
    // Observe the real pending read, not text that the product deliberately omits.
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.reconnectRepairPending()),
      )
      .toBe(true);
    await expect(history.getByText("Loading thread…")).toHaveCount(0);
    expect(
      await history.evaluate((el) => ({
        height: el.scrollHeight,
        top: el.querySelector("ol [data-message-id]").getBoundingClientRect()
          .top,
      })),
    ).toEqual(beforeRepair);
    await expect(history.getByText("Loading older replies…")).toHaveCount(0);
    await page.evaluate(() => window.messagesFixture.releaseReconnectRepair());
    const error = history.getByRole("alert");
    const retry = history.getByRole("button", { name: "Try again" });
    // The notice says what happened; the read error stays a diagnostic.
    await expect(error).toHaveText("This thread didn’t load.");
    await expect(retry).toBeInViewport();
    await expectThreadOwners(history, 10);
    await retry.click();
    await expect(error).toHaveCount(0);
    // The click can scroll to the button and legitimately demand an older page;
    // recovery must retain the newest reply regardless of that extra request.
    await expect(
      history.getByText("First root reply 302", { exact: true }),
    ).toBeVisible();
    await expect(retry).toHaveCount(0);
  } finally {
    await page
      .evaluate(() => window.messagesFixture.releaseReconnectRepair())
      .catch(() => {});
    await server.close();
  }
});

test("older-page retry repeats the failed continuation at the scrollback cue", async ({
  page,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  try {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/messages.html?threadWindow=1`,
    );
    const history = page.getByRole("region", { name: "Thread messages" });
    await expectThreadOwners(history, 10);
    await history.hover();
    await page.mouse.wheel(0, -4000);
    await expectThreadOwners(history, 60);
    await page.evaluate(() => {
      window.messagesFixture.failOlderPages(2);
      window.messagesFixture.holdOlderPage();
    });
    // Re-establish the scrollback boundary after the first page settles. One
    // wheel step alone can stop mid-history in WebKit's hosted viewport.
    await history.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await history.hover();
    await page.mouse.wheel(0, -300);
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(3);
    // The full-image root can fill the viewport. Read the reply cue before
    // releasing the request so recovery is measured from that position.
    await settle(page, history);
    const first = history
      .locator("li[data-first-owner] [data-message-id]")
      .first();
    await first.scrollIntoViewIfNeeded();
    await expect(first).toBeInViewport();
    await page.evaluate(() => window.messagesFixture.releaseOlderPage());
    const error = history.getByRole("alert");
    const retry = history.getByRole("button", { name: "Try again" });
    await expect(error).toContainText("Older page failed");
    await expect(retry).toBeInViewport();
    await retry.click();
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(4);
    await expect(error).toContainText("Older page failed");
    await expect(retry).toBeInViewport();
    await retry.click();
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(5);
    await expectThreadOwners(history, 110);
    await expect(retry).toHaveCount(0);
    const filters = await page.evaluate(
      () => window.messagesFixture.report.filters,
    );
    expect(filters).toHaveLength(5);
    expect(filters[2].until).toBeDefined();
    for (const filter of filters.slice(3)) {
      expect(filter.until).toBe(filters[2].until);
      expect(filter.before_id).toBe(filters[2].before_id);
    }
  } finally {
    await page
      .evaluate(() => window.messagesFixture.releaseOlderPage())
      .catch(() => {});
    await server.close();
  }
});

// Browser boundary: actual layout/scroll anchoring and user demand over the real
// StrictMode session and ThreadPanel. Protocol permutations stay in owner tests.
test("older-page loading adds no row or layout shift while the request is held, and a page that leaves its reader at the latest reply keeps them following", async ({
  page,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  try {
    const url = `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/messages.html?threadWindow=1`;
    const viewport = page.viewportSize();
    await page.goto(url);
    const history = page.getByRole("region", { name: "Thread messages" });
    await expectThreadOwners(history, 10);
    // The newest replies fit their reader, so the opening reads the next page
    // without a gesture and still shows the latest reply.
    await reopen(page, 0);
    await expectThreadOwners(history, 60);
    await expect
      .poll(() =>
        history.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeLessThan(2);
    const opening = await page.evaluate(
      () => window.messagesFixture.report.filters,
    );
    expect(opening).toHaveLength(2);
    expect(opening[1].until).toBeDefined();
    // Settle at the top before the held request so native scrolling cannot
    // masquerade as a layout shift caused by a loading row.
    await history.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await expect.poll(() => history.evaluate((el) => el.scrollTop)).toBe(0);
    await expect(history.locator("li[data-first-owner]")).toHaveCount(1);
    await page.evaluate(() => document.fonts.ready);
    const before = await history.evaluate((el) => ({
      height: el.scrollHeight,
      top: el
        .querySelector("li[data-first-owner] [data-message-id]")
        .getBoundingClientRect().top,
    }));
    await page.evaluate(() => window.messagesFixture.holdOlderPage());
    await history.hover();
    await page.mouse.wheel(0, -300);
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(3);
    const cue = history.getByText("Loading older replies…", { exact: true });
    await expect(cue).toHaveCount(0);
    await expect(history.getByText("Loading thread…")).toHaveCount(0);
    expect(
      await history.evaluate((el) => ({
        height: el.scrollHeight,
        top: el
          .querySelector("li[data-first-owner] [data-message-id]")
          .getBoundingClientRect().top,
      })),
    ).toEqual(before);
    await expectThreadOwners(history, 60);
    await page.evaluate(() => window.messagesFixture.releaseOlderPage());
    await expectThreadOwners(history, 110);
    await expect(cue).toHaveCount(0);
    // A reader who asked for a page and scrolls back to the latest reply
    // before it lands follows a live reply, and still follows after it lands.
    // At the first viewport the newest replies overflow it, so it opens on
    // them alone.
    await page.setViewportSize(viewport);
    await page.goto(url);
    await expectThreadOwners(history, 10);
    await reopen(page, 40);
    await expectThreadOwners(history, 60);
    const gap = () =>
      history.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      );
    await expect.poll(gap).toBeLessThan(2);
    await page.evaluate(() => window.messagesFixture.holdOlderPage());
    await history.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await history.hover();
    await page.mouse.wheel(0, -300);
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(3);
    await expect.poll(() => history.evaluate((el) => el.scrollTop)).toBe(0);
    await history.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      el.dispatchEvent(new Event("scroll"));
    });
    await expect.poll(gap).toBeLessThan(1);
    await settled(page);
    await page.evaluate(() => window.messagesFixture.live());
    await expectThreadOwners(history, 61);
    await expect.poll(gap).toBeLessThan(2);
    await page.evaluate(() => window.messagesFixture.releaseOlderPage());
    await expectThreadOwners(history, 111);
    await settled(page);
    await expect.poll(gap).toBeLessThan(2);
  } finally {
    await page
      .evaluate(() => window.messagesFixture.releaseOlderPage())
      .catch(() => {});
    await server.close();
  }
});

test("newest window positions immediately; scrollback holds the visible reply in place and live following", async ({
  page,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  const errors = watchPageErrors(page);
  try {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/messages.html?threadWindow=1`,
    );
    const panel = page.getByRole("complementary", {
      name: "Thread",
      exact: true,
    });
    const history = panel.getByRole("region", { name: "Thread messages" });
    const replies = history.locator("ol [data-message-id]");
    await expectThreadOwners(history, 10);
    // The newest replies overflow their reader by less than a screen, so the
    // opening reads the next page too, still at the latest reply.
    await reopen(page, 40);
    await expectThreadOwners(history, 60);
    // Loading belongs to history; the composer retains its live region idle.
    await expect(history.getByRole("status")).toHaveCount(0);
    await expect(
      panel.getByText("First root reply 302", { exact: true }),
    ).toBeInViewport();
    const gap = () =>
      history.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      );
    await expect.poll(gap).toBeLessThan(2);
    const initial = await page.evaluate(
      () => window.messagesFixture.report.filters,
    );
    expect(initial).toHaveLength(2);
    expect(initial[0].thread_window).toBe(true);
    expect(initial[1].until).toBeDefined();
    // Past that one page, a user gesture, not mounting or live reflow, asks
    // for older history.
    await settled(page);
    expect(
      await page.evaluate(() => window.messagesFixture.report.filters.length),
    ).toBe(2);
    await page.evaluate(() => window.messagesFixture.holdOlderPage());
    await history.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await history.hover();
    await page.mouse.wheel(0, -300);
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(3);
    // The wheel may still move the viewport after dispatch. Measure only after
    // it rests at the top with the continuation pending, then release it to
    // isolate prepend geometry.
    await expect.poll(() => history.evaluate((el) => el.scrollTop)).toBe(0);
    await settled(page);
    const continuation = await page.evaluate(
      () => window.messagesFixture.report.filters[2],
    );
    expect(continuation.thread_window).toBe(true);
    expect(continuation.until).toBeDefined();
    expect(continuation.before_id).toBeDefined();
    await expect(history.getByText("Loading older replies…")).toHaveCount(0);
    // Newly prepended content leaves the reply being read where it is. The
    // oldest loaded reply loses its byline to the page.
    const readingId = await history.evaluate((el) => {
      const viewport = el.getBoundingClientRect();
      const visible = [...el.querySelectorAll("ol [data-message-id]")].filter(
        (row) => {
          const bounds = row.getBoundingClientRect();
          return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
        },
      );
      const reading = visible[Math.floor(visible.length / 2)];
      if (!reading) throw new Error("No complete reply in the viewport");
      return reading.dataset.messageId;
    });
    const readingReply = history.locator(`ol [data-message-id="${readingId}"]`);
    const readingTop = () =>
      readingReply.evaluate((row) => row.getBoundingClientRect().top);
    const top = await readingTop();
    const ownerTopBefore = await readingReply.evaluate((row) =>
      Number.parseFloat(row.closest("li[data-owner]").style.top),
    );
    await page.evaluate(() => window.messagesFixture.releaseOlderPage());
    await expectThreadOwners(history, 110);
    await expect(history.getByText("Loading older replies…")).toHaveCount(0);
    await settled(page);
    expect(Math.abs((await readingTop()) - top)).toBeLessThan(1);
    // The page was prepended above the reply being read, not substituted for it.
    expect(await history.evaluate((el) => el.scrollTop)).toBeGreaterThan(500);
    expect(
      await readingReply.evaluate((row) =>
        Number.parseFloat(row.closest("li[data-owner]").style.top),
      ),
    ).toBeGreaterThan(ownerTopBefore + 500);
    // The same message survives the prepend and a live append outside its window.
    await page.evaluate(() => window.messagesFixture.live());
    await expectThreadOwners(history, 111);
    await expect(readingReply).toBeInViewport();
    // Demand each remaining older page. No automatic full-history waterfall.
    for (const count of [161, 211, 261, 305]) {
      await history.evaluate((el) => {
        el.scrollTop = 0;
        el.dispatchEvent(new Event("scroll"));
      });
      await history.hover();
      await page.mouse.wheel(0, -300);
      await expectThreadOwners(history, count);
    }
    expect(await replies.count()).toBeLessThan(305);
    const ids = await history
      .locator("ol [data-message-id]")
      .evaluateAll((rows) => rows.map((r) => r.dataset.messageId));
    expect(new Set(ids).size).toBe(ids.length);
    await history
      .getByRole("button", { name: /Jump to latest|new message/ })
      .click();
    await expect(
      history.getByText("Live reply", { exact: true }),
    ).toBeInViewport();
    await expect.poll(gap).toBeLessThan(2);
    expect(
      (await page.evaluate(() => window.messagesFixture.report.filters)).every(
        (f) => f.thread_window,
      ),
    ).toBe(true);
    expect(errors.unexplained()).toEqual([]);
  } finally {
    await page
      .evaluate(() => window.messagesFixture.releaseOlderPage())
      .catch(() => {});
    await server.close();
  }
});

test("older-page retry reveals a hidden nested reply under its late parent", async ({
  page,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  try {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/messages.html?threadWindow=1&nestedWindow=1&failOlderPages=2`,
    );
    const history = page.getByRole("region", { name: "Thread messages" });
    const child = history.getByText("Nested window child", { exact: true });
    const note = history.getByText(
      "Earlier reply unavailable in loaded history.",
    );
    // Strict orphan hiding: the nested reply whose parent is in page 2 stays
    // hidden instead of promoting to top level, and never shows an orphan note.
    await expectThreadOwners(history, 9);
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(2);
    // No gesture: the background seek failed quietly without an alert or orphan promotion.
    await expect(history.getByRole("alert")).toHaveCount(0);
    await expect(child).toHaveCount(0);
    await expect(note).toHaveCount(0);
    // The page the reader scrolls for fails as theirs.
    await history.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await history.hover();
    await page.mouse.wheel(0, -300);
    const retry = history.getByRole("button", { name: "Try again" });
    await expect(history.getByRole("alert")).toContainText("Older page failed");
    await expect(child).toHaveCount(0);
    await page.evaluate(() => window.messagesFixture.holdOlderPage());
    await retry.click();
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(4);
    await expect(child).toHaveCount(0);
    await page.evaluate(() => window.messagesFixture.releaseOlderPage());
    await expectThreadOwners(history, 59);
    await expect(note).toHaveCount(0);
    // Once its parent loads, the nested reply lives collapsed inside the parent's branch.
    const parent = history.getByText("First root reply 292", { exact: true });
    await parent.scrollIntoViewIfNeeded();
    await expect(parent).toBeVisible();
    await expect(child).toHaveCount(0);
    await parent
      .locator("xpath=ancestor::li[@data-owner][1]")
      .getByRole("button", { name: /^View 1 reply/ })
      .click();
    await expect(child).toBeInViewport();
    expect(
      await parent.evaluate((el) =>
        el.closest("li")?.textContent.includes("Nested window child"),
      ),
    ).toBe(true);
    await expect(note).toHaveCount(0);
  } finally {
    await page
      .evaluate(() => window.messagesFixture.releaseOlderPage())
      .catch(() => {});
    await server.close();
  }
});

for (const reading of [false, true, "exact"])
  test(`a thread keeps a parentless nested reply hidden while seeking its parent, then attaches it ${reading === "exact" ? "and reveals it for a direct link" : reading ? "without moving the reply being read" : "behind the newest reply"}`, async ({
    page,
  }) => {
    const server = await createServer({
      root: fileURLToPath(new URL("../../", import.meta.url)),
      configFile: false,
      envFile: false,
      plugins: [react()],
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, strictPort: false },
    });
    await server.listen();
    try {
      // Short enough that the opened reply is not also the latest reading.
      if (reading === "exact")
        await page.setViewportSize({ width: 1280, height: 560 });
      await page.goto(
        `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/messages.html?threadWindow=1&nestedWindow=1&holdOlderPage=1${reading === "exact" ? "&exactChild=1" : ""}`,
      );
      const history = page.getByRole("region", { name: "Thread messages" });
      const child = history.getByText("Nested window child", { exact: true });
      const newest = history.getByText("First root reply 302", { exact: true });
      const parent = history.getByText("First root reply 292", { exact: true });
      const orphanNote = history.getByText(
        "Earlier reply unavailable in loaded history.",
      );
      // With no gesture the thread reads the page that holds the child's parent
      // behind its first window. While held, the parentless child stays hidden.
      await expectThreadOwners(history, 9);
      await expect
        .poll(() =>
          page.evaluate(() => window.messagesFixture.report.filters.length),
        )
        .toBe(2);
      await expect(child).toHaveCount(0);
      await expect(orphanNote).toHaveCount(0);
      if (reading === "exact") {
        await page.evaluate(() => window.messagesFixture.releaseOlderPage());
        await expectThreadOwners(history, 59);
        await expect(parent).toBeVisible();
        await expect(child).toBeInViewport();
        await expect(
          child.locator("xpath=ancestor::*[@data-message-id][1]"),
        ).toBeFocused();
        expect(
          await parent.evaluate((el) =>
            el.closest("li")?.textContent.includes("Nested window child"),
          ),
        ).toBe(true);
        await expect(orphanNote).toHaveCount(0);
        return;
      }
      await expect(history).not.toHaveAttribute("data-positioning");
      let held = newest;
      if (reading === true) {
        // The reader leaves the newest reply to read an earlier visible reply.
        await history.evaluate((el) => {
          el.scrollTop -= 120;
        });
        await expect(history).toHaveAttribute("data-jump-visible");
        const visibleId = await history.evaluate((el) => {
          const viewport = el.getBoundingClientRect();
          const visible = [
            ...el.querySelectorAll("ol [data-message-id]"),
          ].filter((row) => {
            const bounds = row.getBoundingClientRect();
            return (
              bounds.top >= viewport.top && bounds.bottom <= viewport.bottom
            );
          });
          return visible[0]?.dataset.messageId;
        });
        expect(visibleId).toBeTruthy();
        held = history.locator(`ol [data-message-id="${visibleId}"]`);
      }
      const top = () => held.evaluate((el) => el.getBoundingClientRect().top);
      await expect(held).toBeInViewport({ ratio: 1 });
      const before = await top();
      await page.evaluate(() => window.messagesFixture.releaseOlderPage());
      // The page lands with no gesture. The reader stays where they were and
      // the child attaches collapsed under its parent's branch.
      await expectThreadOwners(history, 59);
      await expect
        .poll(async () => Math.abs((await top()) - before))
        .toBeLessThan(2);
      await expect(child).toHaveCount(0);
      await parent.scrollIntoViewIfNeeded();
      await expect(parent).toBeVisible();
      await parent
        .locator("xpath=ancestor::li[@data-owner][1]")
        .getByRole("button", { name: /^View 1 reply/ })
        .click();
      await expect(child).toBeVisible();
      expect(
        await parent.evaluate((el) =>
          el.closest("li")?.textContent.includes("Nested window child"),
        ),
      ).toBe(true);
      await expect(orphanNote).toHaveCount(0);
    } finally {
      await page
        .evaluate(() => window.messagesFixture.releaseOlderPage())
        .catch(() => {});
      await server.close();
    }
  });
