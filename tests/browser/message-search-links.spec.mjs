import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({
  pluginFixtures: true,
  enabledPlugins: ["fixture.search-links"],
  historyCounts: { alpha: 1, beta: 1 },
  video: "on",
});

test("related pages are optional actions; Enter still jumps to the native message", async ({
  page,
  app,
}, testInfo) => {
  await open(page, app);
  const root = app.append("primary", "alpha", "Quartz planning root");
  const reply = app.append(
    "primary",
    "alpha",
    "Quartz planning reply",
    true,
    true,
    root.id,
  );
  app.append("primary", "alpha", "Quartz planning unrelated");
  app.append("primary", "beta", "Quartz planning other conversation");
  const scope = {
    viewer: app.viewer,
    communityOrigin: "https://primary.example",
  };
  const target = (project) => ({
    version: 1,
    kind: "page",
    pluginId: "fixture.search-links",
    pageId: "board",
    scope,
    route: { version: 1, params: project },
  });
  await page.evaluate(
    (links) => {
      for (const link of links) window.fixtureSearchLinks.register(link);
      window.fixtureSearchLinks.validations = 0;
    },
    [
      {
        id: "conversation",
        scope,
        channelId: "alpha",
        label: "Conversation board",
        target: target("conversation"),
      },
      {
        id: "thread",
        scope,
        channelId: "alpha",
        threadRootId: root.id,
        label: "Thread board",
        target: target("project"),
      },
      {
        id: "other-viewer",
        scope: { ...scope, viewer: "e".repeat(64) },
        channelId: "beta",
        label: "Private board",
        target: {
          ...target("private"),
          scope: { ...scope, viewer: "e".repeat(64) },
        },
      },
    ],
  );
  const search = async (query = "Quartz planning reply") => {
    await page
      .getByRole("button", { name: "Search Buzz", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "Search Buzz" });
    const input = dialog.getByRole("combobox", { name: "Search Buzz" });
    await input.fill(query);
    return { dialog, input };
  };
  let { dialog, input } = await search("Quartz planning other conversation");
  const row = (text) =>
    dialog.getByRole("row", { name: new RegExp(`^${text} —`) });
  const capture = async (name) => {
    const path = testInfo.outputPath(`${name}.png`);
    await dialog.screenshot({ path });
    await testInfo.attach(name, { path, contentType: "image/png" });
  };
  // Neither another viewer's binding nor this viewer's unrelated conversation
  // bindings turn an ordinary result set into an interactive grid.
  await expect(input).toHaveAttribute("aria-haspopup", "listbox");
  await expect(dialog.getByRole("listbox")).toBeVisible();
  await expect(dialog.getByRole("option", { selected: true })).toContainText(
    "Quartz planning other conversation",
  );
  await expect(
    dialog.getByRole("heading", { name: /^Messages/ }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: /^Open .*board$/ }),
  ).toHaveCount(0);
  expect(await page.evaluate(() => window.fixtureSearchLinks.validations)).toBe(
    0,
  );
  await capture("unrelated-binding-native-search");
  await input.fill("Quartz planning reply");
  await expect(row("Quartz planning reply")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const related = dialog.getByRole("button", { name: "Open Thread board" });
  await expect(related).toBeVisible();
  await expect(row("Quartz planning reply")).toHaveAccessibleDescription(
    /Related pages: Open Thread board.*Right Arrow/s,
  );
  await expect(input).toBeFocused();
  const before = await page.evaluate(
    () => window.fixtureNavigation.snapshot().entry.target,
  );
  // Start in the field. ArrowRight edits the query until the caret reaches its
  // end; only the next press transfers focus to the selected result's action.
  await page.keyboard.press("ArrowLeft");
  expect(await input.evaluate((field) => field.selectionStart)).toBe(
    "Quartz planning reply".length - 1,
  );
  await page.keyboard.press("ArrowRight");
  await expect(input).toBeFocused();
  expect(await input.evaluate((field) => field.selectionStart)).toBe(
    "Quartz planning reply".length,
  );
  await page.keyboard.press("ArrowRight");
  await expect(related).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(input).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(related).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();
  await expect(dialog).toBeVisible();
  expect(
    await page.evaluate(() => window.fixtureNavigation.snapshot().entry.target),
  ).toEqual(before);
  await capture("related-message-actions");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect
    .poll(() =>
      page.evaluate(() => window.fixtureNavigation.snapshot().entry.target),
    )
    .toMatchObject({
      kind: "conversation",
      channelId: "alpha",
      messageId: reply.id,
      threadRootId: root.id,
    });
  expect(await page.evaluate(() => window.fixtureSearchLinks.validations)).toBe(
    0,
  );
  ({ dialog, input } = await search());
  await expect(row("Quartz planning reply")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(input).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(
    dialog.getByRole("button", { name: "Open Thread board" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page.getByText("Project destination: project", { exact: true }),
  ).toBeVisible();
  ({ dialog, input } = await search());
  await input.fill("Quartz planning root");
  await expect(
    row("Quartz planning root").getByRole("button", {
      name: "Open Thread board",
    }),
  ).toBeVisible();
  await input.fill("Quartz planning unrelated");
  await expect(
    row("Quartz planning unrelated").getByRole("button", {
      name: "Open Conversation board",
    }),
  ).toBeVisible();
  await input.fill("Quartz planning reply");
  await page.setViewportSize({ width: 580, height: 800 });
  const action = row("Quartz planning reply").getByRole("button", {
    name: "Open Thread board",
  });
  await expect(action).toBeVisible();
  await capture("related-message-actions-narrow");
  await page.emulateMedia({ colorScheme: "dark" });
  await capture("related-message-actions-dark");
  await page.evaluate(() => {
    window.fixtureSearchLinks.valid = false;
  });
  await action.click();
  await expect(dialog).toBeVisible();
  await page.evaluate(() => {
    window.fixtureSearchLinks.revoke("thread");
  });
  await expect(action).toHaveCount(0);
  await expect(
    row("Quartz planning reply").getByRole("button", {
      name: "Open Conversation board",
    }),
  ).toBeVisible();
  await page.evaluate(() => {
    window.fixtureSearchLinks.revoke("conversation");
  });
  await expect(
    dialog.getByRole("button", { name: /^Open .*board$/ }),
  ).toHaveCount(0);
  await expect(dialog.getByRole("listbox")).toBeVisible();
});
