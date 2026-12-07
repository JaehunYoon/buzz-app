import { test, expect } from "./source-fixture.mjs";

// Go to Plugins twice opens the Bestie DM through the app's own navigation.
// The shell binds the page request after the page renders, and the DM can load
// later still; either may come first. Typing lands in the DM only while focus
// stays where the open left it.
const fixture = "/tests/fixtures/bestie-open-focus.html";
const composerOf = (page) =>
  page.getByRole("textbox", { name: "Message Bestie" });
const bestieRow = (page) => page.getByRole("button", { name: /^Bestie/ });
const sidebarSearch = (page) =>
  page.getByRole("textbox", { name: "Sidebar search" });
const conversationTab = (page) =>
  page
    .getByRole("tablist", { name: "Bestie conversation tabs" })
    .getByRole("tab", { name: "Bestie", exact: true });

async function goToBestie(page) {
  await page.keyboard.press("ControlOrMeta+d");
  await expect(bestieRow(page)).toBeFocused();
  await page.keyboard.press("ControlOrMeta+d");
}

// The new editor's effects run before focus is checked.
const settle = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );

test("a fresh open types in the DM once the shell binds its request", async ({
  page,
}) => {
  await page.goto(fixture);
  await page.getByRole("textbox", { name: "Note" }).click();
  await goToBestie(page);
  // No wait: the first keys after the open belong to the DM.
  await page.keyboard.type("hello");
  await expect(composerOf(page)).toHaveText("hello");
  await expect(composerOf(page)).toBeFocused();
});

test.describe("opened again over a main-pane tab", () => {
  test.use({ threadPlacement: "main" });

  test("a thread tab: typing returns to the DM and both drafts stay", async ({
    page,
  }) => {
    await page.goto(`${fixture}?bestie`);
    const composer = composerOf(page);
    await composer.fill("Main draft");
    await page
      .getByRole("button", { name: "View thread: 1 reply" })
      .first()
      .click();
    const threadTab = page.getByRole("tab", {
      name: "Planning the day",
      exact: true,
    });
    await expect(threadTab).toHaveAttribute("aria-selected", "true");
    const reply = page.getByRole("textbox", { name: "Reply to thread" });
    await reply.fill("Reply draft");
    await expect(composer).not.toBeVisible();
    await sidebarSearch(page).click();
    await goToBestie(page);
    await page.keyboard.type("!");
    await expect(composer).toHaveText("Main draft!");
    await expect(conversationTab(page)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await threadTab.click();
    await expect(reply).toHaveText("Reply draft");
  });

  test("a profile tab: typing returns to the DM and its draft stays", async ({
    page,
  }) => {
    await page.goto(`${fixture}?bestie`);
    const composer = composerOf(page);
    await composer.fill("Main draft");
    await page.getByRole("link", { name: "View profile" }).click();
    const profileTab = page.getByRole("tab", { name: "Profile", exact: true });
    await profileTab.focus();
    await page.keyboard.press("Alt+Shift+ArrowLeft");
    await expect(
      page
        .getByRole("tablist", { name: "Bestie conversation tabs" })
        .getByRole("tab", { name: "Profile", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(composer).not.toBeVisible();
    const note = page.getByRole("textbox", { name: "Profile note" });
    await note.fill("Profile draft");
    await sidebarSearch(page).click();
    await goToBestie(page);
    await page.keyboard.type("!");
    await expect(composer).toHaveText("Main draft!");
    await expect(conversationTab(page)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await profileTab.click();
    await expect(note).toHaveValue("Profile draft");
  });
});

test.describe("a DM that loads after the open", () => {
  async function openLoading(page) {
    await page.goto(`${fixture}?delay-dm`);
    await page.getByRole("textbox", { name: "Note" }).click();
    await goToBestie(page);
    await expect(page.getByText("Loading your Bestie…")).toBeVisible();
    await expect(page.locator("#main-content")).toBeFocused();
  }
  async function finishLoading(page) {
    await page.evaluate(() => window.bestieFixture.finishLoadingDM());
    await expect(composerOf(page)).toBeVisible();
    await settle(page);
  }

  test("takes the keys when nothing moved focus meanwhile", async ({
    page,
  }) => {
    await openLoading(page);
    await finishLoading(page);
    await page.keyboard.type("hello");
    await expect(composerOf(page)).toHaveText("hello");
  });

  test("leaves them with a field clicked meanwhile", async ({ page }) => {
    await openLoading(page);
    await sidebarSearch(page).click();
    await page.keyboard.type("before");
    await finishLoading(page);
    await page.keyboard.type("after");
    await expect(sidebarSearch(page)).toHaveValue("beforeafter");
    await expect(composerOf(page)).toHaveText("");
  });

  test("leaves them alone when that field has since gone", async ({ page }) => {
    await openLoading(page);
    await sidebarSearch(page).click();
    await page.evaluate(() => window.bestieFixture.dismissSidebarSearch());
    await expect(page.locator("body")).toBeFocused();
    await finishLoading(page);
    await expect(composerOf(page)).not.toBeFocused();
    await expect(page.locator("body")).toBeFocused();
  });

  test("leaves them alone after a press that left focus put", async ({
    page,
  }) => {
    await openLoading(page);
    await page.getByText("Loading your Bestie…").click();
    await expect(page.locator("#main-content")).toBeFocused();
    await finishLoading(page);
    await expect(composerOf(page)).not.toBeFocused();
    await expect(page.locator("#main-content")).toBeFocused();
  });

  test("leaves them alone after the window lost focus", async ({ page }) => {
    await openLoading(page);
    // Headless has no other app to switch to.
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await finishLoading(page);
    await expect(composerOf(page)).not.toBeFocused();
    await expect(page.locator("#main-content")).toBeFocused();
  });
});

test.describe("the Bestie page waiting for the saved choice", () => {
  async function openReading(page) {
    await page.goto(`${fixture}?account`);
    await page.getByRole("textbox", { name: "Note" }).click();
    await goToBestie(page);
    await expect(page.getByText("Reading your saved choice.")).toBeVisible();
    await expect(page.locator("#main-content")).toBeFocused();
  }
  async function finishReading(page) {
    await page.evaluate(() => window.bestieFixture.finishReadingBestie());
    await expect(composerOf(page)).toBeVisible();
    await settle(page);
  }

  test("types in the DM when nothing moved focus meanwhile", async ({
    page,
  }) => {
    await openReading(page);
    await finishReading(page);
    await expect(composerOf(page)).toBeFocused();
  });

  test("leaves the keys alone after a press on the notice", async ({
    page,
  }) => {
    await openReading(page);
    await page.getByText("Reading your saved choice.").click();
    await expect(page.locator("#main-content")).toBeFocused();
    await finishReading(page);
    await expect(composerOf(page)).not.toBeFocused();
    await expect(page.locator("#main-content")).toBeFocused();
  });

  test("leaves the keys alone after the window lost focus", async ({
    page,
  }) => {
    await openReading(page);
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await finishReading(page);
    await expect(page.locator("#main-content")).toBeFocused();
  });

  test("leaves the keys alone after a field clicked meanwhile has gone", async ({
    page,
  }) => {
    await openReading(page);
    await sidebarSearch(page).click();
    await page.evaluate(() => window.bestieFixture.dismissSidebarSearch());
    await expect(page.locator("body")).toBeFocused();
    await finishReading(page);
    await expect(page.locator("body")).toBeFocused();
  });
});

test("Back after a refused Plugins row open returns to the DM and its draft", async ({
  page,
}) => {
  await page.goto(`${fixture}?bestie`);
  const composer = composerOf(page);
  await composer.fill("Keep my Bestie draft");
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  await page.getByRole("textbox", { name: "Note" }).click();
  const attempt = await page.evaluate(() => {
    window.bestieFixture.refuseNextBestieOpen();
    return window.bestieFixture.attempt();
  });
  await page.keyboard.press("ControlOrMeta+d");
  await expect(bestieRow(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect
    .poll(() => page.evaluate(() => window.bestieFixture.refusals))
    .toBe(1);
  expect(await page.evaluate(() => window.bestieFixture.attempt())).toBe(
    attempt,
  );
  await expect(page.getByRole("heading", { name: "Notes" })).toBeVisible();
  await page.evaluate(() => window.bestieFixture.back());
  await expect(composer).toHaveText("Keep my Bestie draft");
});

test.describe("Go to Plugins", () => {
  const note = (page) => page.getByRole("textbox", { name: "Note" });
  const keysShown = (page) => page.locator("#shell-plugin-keys-hint");

  test("without Bestie, the first row is focused and a second press opens it", async ({
    page,
  }) => {
    await page.goto(`${fixture}?no-bestie`);
    await note(page).click();
    await page.keyboard.press("ControlOrMeta+d");
    await expect(page.getByRole("button", { name: /^Tasks/ })).toBeFocused();
    await page.keyboard.press("ControlOrMeta+d");
    await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();
    await expect(page.locator("#main-content")).toBeFocused();
  });

  test("Escape returns to the page's draft", async ({ page }) => {
    await page.goto(fixture);
    await note(page).fill("first");
    await page.keyboard.press("ControlOrMeta+d");
    await expect(bestieRow(page)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(note(page)).toBeFocused();
    await page.keyboard.type(" second");
    await expect(note(page)).toHaveValue("first second");
  });

  test("Escape returns to the Bestie editor and its draft", async ({
    page,
  }) => {
    await page.goto(`${fixture}?bestie`);
    const composer = composerOf(page);
    await composer.click();
    await page.keyboard.type("first");
    await page.keyboard.press("ControlOrMeta+d");
    await expect(bestieRow(page)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(composer).toBeFocused();
    await page.keyboard.type(" second");
    await expect(composer).toHaveText("first second");
  });

  test("switching community drops the numbers; the new list's keys are its own", async ({
    page,
  }) => {
    await page.goto(fixture);
    await note(page).click();
    await page.keyboard.press("ControlOrMeta+d");
    await expect(bestieRow(page)).toBeFocused();
    await expect(keysShown(page)).toHaveCount(1);
    await page.evaluate(() => window.bestieFixture.switchCommunity());
    await expect(keysShown(page)).toHaveCount(0);
    await expect(page.locator("[aria-keyshortcuts]")).toHaveCount(0);
    await page.getByRole("button", { name: /^Notes/ }).focus();
    await page.keyboard.press("1");
    expect(
      await page.evaluate(() => window.bestieFixture.target()),
    ).toMatchObject({ pluginId: "example.notes" });
    await note(page).click();
    await page.keyboard.type("2");
    await expect(note(page)).toHaveValue("2");
  });

  test("an embedded app with focus keeps the shortcut", async ({ page }) => {
    await page.goto(fixture);
    // An embedded app is another origin's document: its keys go to it, not
    // to Buzz's own window.
    await page.evaluate(() => {
      const app = document.createElement("iframe");
      app.title = "Embedded app";
      app.sandbox = "allow-scripts";
      app.srcdoc = `<input aria-label="App field"><script>
        addEventListener("keydown", (event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "d") {
            event.preventDefault();
            document.title = "app got the shortcut";
            document.querySelector("input").value += "[shortcut]";
          }
        });
      </script>`;
      document.querySelector("section[aria-label=Notes]").append(app);
    });
    const field = page
      .frameLocator('iframe[title="Embedded app"]')
      .getByRole("textbox", { name: "App field" });
    await field.click();
    await page.keyboard.press("ControlOrMeta+d");
    await expect(field).toHaveValue("[shortcut]");
    await expect(field).toBeFocused();
    await expect(keysShown(page)).toHaveCount(0);
    await expect(bestieRow(page)).not.toBeFocused();
    expect(
      await page.evaluate(() => window.bestieFixture.target()),
    ).toMatchObject({ pluginId: "example.notes" });
  });
});
