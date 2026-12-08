import { hoverMessage } from "./message-actions.mjs";
import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";
import { settlePanelMotion } from "./navigation.mjs";

test.use({
  productionBroker: true,
  readState: true,
  threadUnread: true,
  pluginFixtures: true,
  historyCounts: { alpha: 3, beta: 1 },
});

// Every thread reply, nested or not, carries the same full action bar; on desktop
// it is revealed by hover or focus.
async function replyActions(row) {
  await hoverMessage(row);
  return row.getByRole("group", { name: "Message actions", exact: true });
}

// Browser-only boundary: real composer -> signing broker -> live nested row;
// layout/focus at different panel widths, and routed reveal through collapsed DOM.
test("nested replies send, stay open, and reveal through links at readable panel widths", async ({
  page,
  app,
}) => {
  await open(page, app);
  const root = app.histories
    .get("primary/alpha")
    .find((event) => event.content === "Thread root 0");
  await page
    .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
    .getByRole("button", { name: /^View thread:/ })
    .click();
  const panel = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  const editor = panel.getByRole("textbox", {
    name: "Reply to thread",
    exact: true,
  });
  const parent = panel
    .locator("[data-message-id]")
    .filter({ hasText: "Unread reply 0" });
  const history = panel.getByRole("region", { name: "Thread messages" });
  await expect(panel.locator('[data-depth="-1"]')).toHaveCount(0);
  await expect(
    panel.getByRole("button", { name: "Hide thread replies", exact: true }),
  ).toHaveCount(0);
  // Ordinary replies are direct siblings, not children of a collapsible panel.
  await expect(
    history.locator(":scope > [data-thread-rows] > ol > li").filter({
      has: page
        .locator("[data-message-id]")
        .filter({ hasText: "Unread reply 0" }),
    }),
  ).toHaveCount(1);
  // Compare settled positions; WebKit can sample the entering dock's transform
  // at different points even within one geometry read.
  await settlePanelMotion(page);
  const ordinaryGeometry = await parent.evaluate((node) => {
    const item = node.closest("li");
    const root = node
      .closest('[aria-label="Thread messages"]')
      .querySelector("[data-message-id]");
    return {
      rootLeft: root.getBoundingClientRect().left,
      replyLeft: node.getBoundingClientRect().left,
      connector: getComputedStyle(item, "::after").content,
    };
  });
  expect(ordinaryGeometry.replyLeft).toBe(ordinaryGeometry.rootLeft);
  expect(ordinaryGeometry.connector).toBe("none");
  await panel.screenshot({
    path: test.info().outputPath("ordinary-thread-replies.png"),
  });
  await editor.fill("Nested browser reply");
  await hoverMessage(parent);
  await parent.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(editor).toHaveText("Nested browser reply");
  let rejected;
  await page.route("**/api/relay/**/publish", async (route) => {
    const event = route.request().postDataJSON();
    if (!rejected && event.content === "Nested browser reply") {
      rejected = event;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          accepted: false,
          event_id: event.id,
          message: "Fixture rejection",
        }),
      });
    } else await route.continue();
  });
  await editor.press("Enter");
  const failed = panel
    .locator("[data-message-id]")
    .filter({ hasText: "Nested browser reply" });
  await expect(
    failed.getByText("Couldn’t send this message.", { exact: true }),
  ).toBeVisible({ timeout: 15000 });
  await failed.getByRole("button", { name: "Retry", exact: true }).click();
  await expect
    .poll(
      () =>
        app.report.publications.filter(
          ({ event }) => event?.content === "Nested browser reply",
        ).length,
    )
    .toBe(1);
  const nested = app.report.publications.find(
    ({ event }) => event?.content === "Nested browser reply",
  ).event;
  // Compare signed wire fields, not the verifier’s local symbol cache.
  expect(JSON.parse(JSON.stringify(nested))).toEqual(rejected);
  expect(nested.tags.filter(([key]) => key === "e")).toEqual([
    ["e", root.id, "", "root"],
    ["e", await parent.getAttribute("data-message-id"), "", "reply"],
  ]);
  const nestedRow = panel.locator(`[data-message-id="${nested.id}"]`);
  await expect(nestedRow).toBeInViewport();
  // The parent avatar is bottom aligned: its branch spine must begin below it.
  const spine = await parent.evaluate((node) => {
    const wrapper = node.parentElement;
    const line = getComputedStyle(wrapper, "::after");
    const avatar = node.querySelector(
      'button[aria-label^="View "][aria-label$=" profile"]',
    );
    return {
      content: line.content,
      top: wrapper.getBoundingClientRect().top + parseFloat(line.top),
      avatarBottom: avatar.getBoundingClientRect().bottom,
    };
  });
  expect(spine.content).toBe('""');
  expect(spine.top).toBeGreaterThanOrEqual(spine.avatarBottom);
  // Nested ancestry has a quiet elbow even when the author continues.
  const connector = await nestedRow.evaluate(
    (node) => getComputedStyle(node.closest("li"), "::before").content,
  );
  expect(connector).toBe('""');

  await expect(
    panel.getByRole("button", { name: "Cancel reply target" }),
  ).toHaveCount(0);
  await (await replyActions(nestedRow))
    .getByRole("button", { name: "Reply", exact: true })
    .click();
  await expect(editor).toBeFocused();
  // Main's Up-to-edit shares this composer; cancel must retain the nested target
  // and the native draft history, rather than sending the draft to the root.
  await editor.fill("Unsent nested draft");
  await expect(editor).toHaveJSProperty("value", "Unsent nested draft");
  await editor.fill("");
  await expect(editor).toHaveJSProperty("value", "");
  // Up selects the newest message in the thread; E edits it in this composer.
  await editor.press("ArrowUp");
  await page.keyboard.press("e");
  const editInput = panel.getByRole("textbox", {
    name: "Edit message",
    exact: true,
  });
  await expect(editInput).toBeFocused();
  await expect(editInput).toHaveJSProperty("value", "Nested browser reply");
  await expect(
    panel.getByRole("button", { name: "Cancel reply target" }),
  ).toHaveCount(0);
  await editInput.press("Escape");
  await expect(editor).toBeFocused();
  await expect(
    panel.getByRole("button", { name: "Cancel reply target" }),
  ).toBeVisible();
  await editor.press("ControlOrMeta+z");
  await expect(editor).toHaveJSProperty("value", "Unsent nested draft");
  await editor.fill("Grandchild browser reply");
  let releaseGrandchild;
  let grandchildRequested = false;
  const grandchildGate = new Promise((resolve) => {
    releaseGrandchild = resolve;
  });
  await page.route("**/api/relay/**/publish", async (route) => {
    if (route.request().postDataJSON().content === "Grandchild browser reply") {
      grandchildRequested = true;
      await grandchildGate;
      await route.continue();
    } else await route.fallback();
  });
  await editor.press("Enter");
  try {
    const pending = panel
      .locator("[data-message-id]")
      .filter({ hasText: "Grandchild browser reply" });
    // Replying to a nested reply continues its branch, so an own consecutive
    // send stacks as a continuation.
    await expect(pending.locator('[data-layout="continuation"]')).toBeVisible();
    await expect.poll(() => grandchildRequested).toBe(true);
    await expect(
      (await replyActions(pending)).getByRole("button", {
        name: "Reply",
        exact: true,
      }),
    ).toBeDisabled();
    // Focus the bar's menu trigger to prove the full bar is keyboard-reachable on
    // a nested pending row, then return focus to the composer.
    const pendingMenu = pending.getByRole("button", {
      name: "More message actions",
      exact: true,
    });
    await pendingMenu.focus();
    await expect(pendingMenu).toBeFocused();
    // Inspecting the pending row intentionally moved focus away from composing.
    await editor.focus();
  } finally {
    releaseGrandchild();
  }
  await expect
    .poll(() =>
      app.report.publications.some(
        ({ event }) => event?.content === "Grandchild browser reply",
      ),
    )
    .toBe(true);
  const grandchild = app.report.publications.find(
    ({ event }) => event?.content === "Grandchild browser reply",
  ).event;
  expect(grandchild.tags.filter(([key]) => key === "e")).toEqual([
    ["e", root.id, "", "root"],
    ["e", nested.id, "", "reply"],
  ]);
  const grandchildRow = panel.locator(`[data-message-id="${grandchild.id}"]`);
  await expect(grandchildRow).toBeInViewport();
  await expect(editor).toBeFocused();
  // The signed parent stays exact, but the display keeps one level: the reply
  // joins the nested row's branch instead of opening a deeper one.
  await expect(
    grandchildRow.locator('[data-layout="continuation"]'),
  ).toBeVisible();
  const branchOf = (row) =>
    row.locator('xpath=ancestor::*[@data-depth="0"][1]');
  await expect(
    grandchildRow.locator("xpath=ancestor::*[@data-depth][1]"),
  ).toHaveAttribute("data-depth", "1");
  await expect(
    branchOf(nestedRow).locator(`[data-message-id="${grandchild.id}"]`),
  ).toHaveCount(1);
  await editor.focus();
  await expect(
    panel.getByRole("button", { name: /Hide replies|Collapse this branch/ }),
  ).toHaveCount(0);
  await expect(nestedRow).toBeVisible();
  await expect(grandchildRow).toBeVisible();

  let deepest = grandchildRow;
  for (let depth = 0; depth < 6; depth++) {
    await editor.hover();
    await (await replyActions(deepest))
      .getByRole("button", { name: "Reply", exact: true })
      .click();
    await expect(editor).toBeFocused();
    const content = `Deep reply ${depth}`;
    await editor.fill(content);
    await editor.press("Enter");
    await expect
      .poll(() =>
        app.report.publications.some(({ event }) => event?.content === content),
      )
      .toBe(true);
    const event = app.report.publications.find(
      ({ event }) => event?.content === content,
    ).event;
    expect(event.tags.filter(([key]) => key === "e")).toContainEqual([
      "e",
      root.id,
      "",
      "root",
    ]);
    deepest = panel.locator(`[data-message-id="${event.id}"]`);
    await expect(deepest).toBeInViewport();
    // Every reply in the chain stays in the same one-level branch.
    await expect(
      deepest.locator("xpath=ancestor::*[@data-depth][1]"),
    ).toHaveAttribute("data-depth", "1");
    await expect(
      branchOf(nestedRow).locator(`[data-message-id="${event.id}"]`),
    ).toHaveCount(1);
  }
  // Include phone widths with the persistent sidebar still visible.
  for (const width of [1492, 1280, 1024, 524, 522, 480, 390]) {
    await page.setViewportSize({ width, height: 950 });
    await deepest.scrollIntoViewIfNeeded();
    const geometry = await panel.evaluate((element) => {
      const history = element.querySelector('[aria-label="Thread messages"]');
      return { width: history.clientWidth, scroll: history.scrollWidth };
    });
    expect(geometry.scroll).toBeLessThanOrEqual(geometry.width + 1);
    await expect(
      panel.getByRole("button", { name: /Hide replies|Collapse this branch/ }),
    ).toHaveCount(0);
    const deepestBox = await deepest.boundingBox();
    expect(deepestBox.width).toBeGreaterThan(140);
    // The open branch keeps its spine at every width.
    const spine = await branchOf(deepest).evaluate((node) => {
      const message = node.firstElementChild;
      const style = getComputedStyle(message, "::after");
      const history = node.closest('[aria-label="Thread messages"]');
      const x =
        message.getBoundingClientRect().left + parseFloat(style.left || "0");
      const bounds = history.getBoundingClientRect();
      return {
        content: style.content,
        inside: x >= bounds.left && x <= bounds.right,
      };
    });
    expect(spine).toEqual({ content: '""', inside: true });

    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (mode) =>
          document.documentElement.setAttribute("data-color-mode", mode),
        theme,
      );
      await panel.screenshot({
        path: test.info().outputPath(`nested-${width}-${theme}.png`),
      });
    }
  }
  await page.setViewportSize({ width: 1440, height: 950 });
  await page
    .locator(
      '.buzz-tabs-item:has([data-tab-value^="thread:"][aria-selected="true"]) > button:not([role="tab"])',
    )
    .click();
  const linked = app.append(
    "primary",
    "alpha",
    `Open <buzz://message?channel=alpha&id=${grandchild.id}>`,
  );
  const linkRow = page.locator(
    `[data-channel-timeline] [data-message-id="${linked.id}"]`,
  );
  await linkRow
    .getByRole("link", { name: "Fixture Reader in #Alpha", exact: true })
    .click();
  await expect(grandchildRow).toBeInViewport();
  await expect(grandchildRow).toBeFocused();
  await expect
    .poll(() => page.evaluate(() => window.fixtureNavigation.snapshot().status))
    .toBe("opened");
  // Opened branches remain open through live arrivals and ordinary sends.
  app.reply(root.id);
  await expect(
    panel.getByText("New peer reply", { exact: true }),
  ).toBeVisible();
  await expect(grandchildRow).toBeVisible();
  await expect(parent).toBeVisible();
  // Sending to the thread must not disturb an opened nested branch.
  await editor.fill("Own ordinary thread reply");
  await editor.press("Enter");
  await expect(
    panel.getByText("Own ordinary thread reply", { exact: true }),
  ).toBeInViewport();
  // The optimistic row is visible before relay acceptance. Keep the production
  // subscription alive until publication and delivery settle, then end the test.
  await expect
    .poll(() =>
      app.report.publications.some(
        ({ event }) => event?.content === "Own ordinary thread reply",
      ),
    )
    .toBe(true);
  await expect(grandchildRow).toBeVisible();
  await expect(nestedRow).toBeVisible();
  await expect(parent).toBeVisible();
  const finalReply = app.report.publications.find(
    ({ event }) => event?.content === "Own ordinary thread reply",
  ).event;
  const finalActions = await replyActions(
    panel.locator(`[data-message-id="${finalReply.id}"]`),
  );
  await expect(
    finalActions.getByRole("button", { name: "Reply", exact: true }),
  ).toBeEnabled();
});

test("an exact linked reply stays readable when its parent is outside loaded history", async ({
  page,
  app,
}) => {
  const root = app.histories
    .get("primary/alpha")
    .find((event) => event.content === "Thread root 0");
  // Peer-authored rows never enter this viewer's persistent outbox. The bounded
  // history contains the child and root, but not the intermediate parent.
  const child = app.append(
    "primary",
    "alpha",
    "Exact orphan reply",
    false,
    false,
    root.id,
    "a".repeat(64),
  );
  const link = app.append(
    "primary",
    "alpha",
    `Open <buzz://message?channel=alpha&id=${child.id}>`,
    false,
  );
  await open(page, app);
  await page
    .locator(`[data-channel-timeline] [data-message-id="${link.id}"]`)
    .getByRole("link", { name: "Alice Fixture in #Alpha", exact: true })
    .click();
  const panel = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  const orphan = panel.locator(`[data-message-id="${child.id}"]`);
  await expect(orphan).toBeFocused();
  await expect(orphan).toBeInViewport();
  await expect(
    panel.getByText("Earlier reply unavailable in loaded history.", {
      exact: true,
    }),
  ).toBeVisible();
});

test.describe("touch branch controls", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("expands with a visible touch target and removes it once open", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const root = app.histories
      .get("primary/alpha")
      .find((event) => event.content === "Thread root 0");
    const thread = page
      .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
      .getByRole("button", { name: /^View thread:/ });
    // This case exercises touch controls inside the thread, not the virtualized feed's pointer lock.
    await thread.focus();
    await thread.press("Enter");
    const panel = page.getByRole("complementary", {
      name: "Thread",
      exact: true,
    });
    const summary = panel.getByRole("button", { name: /^View 1 reply/ });
    await expect(summary).toContainText("(1 new)");
    await summary.tap();
    await expect(summary).toHaveCount(0);
    await expect(
      panel.getByRole("button", { name: /Hide replies|Collapse this branch/ }),
    ).toHaveCount(0);
    const history = panel.getByRole("region", { name: "Thread messages" });
    const geometry = await history.evaluate((node) => ({
      width: node.clientWidth,
      scroll: node.scrollWidth,
    }));
    expect(geometry.scroll).toBeLessThanOrEqual(geometry.width + 1);
    const branch = panel.locator('[data-depth="0"][data-open="true"]').first();
    const child = branch.locator(":scope > [id] [data-message-id]").first();
    await expect(child).toBeFocused();
    await expect(child).toBeVisible();
    const actions = child.getByRole("group", {
      name: "Message actions",
      exact: true,
    });
    await expect(actions).toBeVisible();
    await actions
      .getByRole("button", { name: "Add reaction", exact: true })
      .tap();
    await expect(
      page.getByRole("dialog", { name: "Emoji picker", exact: true }),
    ).toBeVisible();
    const emojiSearch = page.locator('em-emoji-picker input[type="search"]');
    await expect(emojiSearch).toBeFocused();
    await emojiSearch.press("Escape");
    await expect(
      page.getByRole("dialog", { name: "Emoji picker", exact: true }),
    ).toHaveCount(0);
    await expect(actions).toBeVisible();
    const menuTrigger = actions.getByRole("button", {
      name: "More message actions",
      exact: true,
    });
    await menuTrigger.tap();
    await expect(
      page.getByRole("menuitem", { name: "Copy message", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(menuTrigger).toBeFocused();
    await expect(actions).toBeVisible();
    await actions.getByRole("button", { name: "Reply", exact: true }).tap();
    await expect(
      panel.getByRole("textbox", { name: "Reply to thread" }),
    ).toBeFocused();
    await expect(
      panel.getByRole("button", { name: "Cancel reply target" }),
    ).toBeVisible();
    await page.emulateMedia({ reducedMotion: "reduce" });
    const motion = await branch.locator(":scope > [id]").evaluate((node) => ({
      transition: getComputedStyle(node).transitionDuration,
      animation: getComputedStyle(node).animationDuration,
    }));
    expect(motion).toEqual({ transition: "0s", animation: "0s" });

    app.reply(root.id);
    await expect(
      panel.getByText("New peer reply", { exact: true }),
    ).toBeVisible();
    await expect(child).toBeVisible();
    await expect(summary).toHaveCount(0);
  });
});
