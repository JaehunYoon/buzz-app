import { test, expect } from "./fixture.mjs";
import { hoverMessage } from "./message-actions.mjs";
import { clickRow } from "./timeline.mjs";

const source = "11111111-1111-4111-8111-111111111111";
const solo = "33333333-3333-4333-8333-333333333333";
test.use({
  productionBroker: true,
  olderPageDelayMs: 0,
  threadPlacement: "inline",
  channelIds: [source, solo],
  channelNames: { [source]: "launch", [solo]: "Planning" },
  soloChannels: [solo],
  ownSoloChannels: [solo],
  soloAgentNames: ["Honey"],
  soloStarts: true,
  historyCounts: { [source]: 0, [solo]: 1 },
});

async function liveTemporaryChatId(app) {
  await expect.poll(() => app.report.soloStarts?.length ?? 0).toBe(1);
  const id = app.report.soloStarts[0].tags.find(([key]) => key === "h")[1];
  // The opening copy can render before the relay subscribes to the new chat.
  await expect.poll(() => app.relay.hasRoute("primary", id)).toBe(true);
  return id;
}

test("a temporary chat opens over its message, stays out of the sidebar and posts back", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  const sidebar = page.getByRole("navigation", { name: "Subscribed channels" });
  await sidebar.getByRole("button", { name: "launch", exact: true }).click();
  app.append(
    "primary",
    source,
    "Morning! Release branch is cut, QA starts on it today.",
    true,
    true,
  );
  const question = app.append(
    "primary",
    source,
    "Where did we land on the launch checklist? I need the open items before Thursday.",
    true,
    false,
  );
  const row = page.locator(`[data-message-id="${question.id}"]`);
  await expect(row).toBeVisible();
  await hoverMessage(row);
  await row
    .getByRole("button", { name: "More message actions", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "Temporary chat", exact: true })
    .click();
  const sheet = page.getByRole("dialog", { name: "Temporary chat" });
  await expect(sheet).toBeVisible();
  const chat = await liveTemporaryChatId(app);
  const [start] = app.report.soloStarts;
  expect(start.tags).toContainEqual(["t", "buzz.unlisted"]);
  expect(start.tags).toContainEqual(["ttl", "604800"]);
  // The forwarded source is the chat's first message.
  await expect(
    sheet.getByText("Where did we land on the launch"),
  ).toBeVisible();
  const composer = sheet.getByRole("textbox").last();
  await composer.click();
  await page.keyboard.type("Pull the open items from the checklist for me?", {
    delay: 25,
  });
  await page.keyboard.press("Enter");
  const answer = app.soloAgentMessage(
    chat,
    "Three items are still open: the status page copy, the rollback drill, and sign-off from support. Everything else is done.",
  );
  const reply = sheet.locator(`[data-message-id="${answer.id}"]`);
  await expect(reply).toBeVisible();
  await hoverMessage(reply);
  await reply
    .getByRole("button", { name: "More message actions", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "Post to thread", exact: true })
    .click();
  // Post to thread closes the temporary chat and stages the reply as an
  // attributed forward card in the source thread's reply box so the viewer can
  // review, add a note, and send with clear agent attribution.
  await expect(sheet).toBeHidden();
  const thread = page.getByRole("dialog", { name: "Thread" });
  await expect(thread).toBeVisible();
  const stagedForward = thread.getByRole("group", {
    name: /Forwarded message from Honey/,
  });
  await expect(stagedForward).toBeVisible();
  await expect(stagedForward).toContainText("Three items are still open");
  // Nothing was published yet until the viewer sends.
  expect(
    app.report.publications.some(
      ({ event }) =>
        event.kind === 9 &&
        event.tags.some(([key, value]) => key === "h" && value === source) &&
        event.tags.some(([key, value]) => key === "e" && value === question.id),
    ),
  ).toBe(false);
  const threadComposer = thread.getByRole("textbox", {
    name: "Reply to thread",
    exact: true,
  });
  await threadComposer.click();
  await page.keyboard.type("Checked with Honey — here is what is left:");
  await page.keyboard.press("Enter");
  await expect
    .poll(() =>
      app.report.publications.some(
        ({ event }) =>
          event.kind === 9 &&
          event.tags.some(([key, value]) => key === "h" && value === source) &&
          event.tags.some(
            ([key, value]) => key === "e" && value === question.id,
          ),
      ),
    )
    .toBe(true);
  await expect(
    thread.getByText("Checked with Honey — here is what is left:"),
  ).toBeVisible();
  const postedForward = thread.getByRole("group", {
    name: /Forwarded message from Honey/,
  });
  await expect(postedForward).toBeVisible();
  await expect(postedForward).toContainText("Temporary chat");
  await expect(postedForward).toContainText("Three items are still open");
  // Clicking "View original" reopens the temporary chat sheet right over the thread.
  await postedForward
    .getByRole("button", { name: "View original", exact: true })
    .click();
  await expect(sheet).toBeVisible();
  await expect(
    sheet.locator(`[data-message-id="${answer.id}"]`),
  ).toBeInViewport();
  await expect(thread).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(thread).toBeHidden();
  // Nothing lists the temporary chat: only its message's marker reopens it.
  await expect(sidebar.getByText(/^About:/)).toHaveCount(0);
  // A follow-up from the agent while closed marks the source message as unread.
  const followUp = app.soloAgentMessage(
    chat,
    "Support just signed off — down to two open items.",
  );
  const unreadMarker = row.getByRole("button", {
    name: /Your temporary chat · 1 new/,
  });
  await expect(unreadMarker).toBeVisible();
  await unreadMarker.click();
  await expect(sheet).toBeVisible();
  await expect(
    sheet.locator(`[data-message-id="${followUp.id}"]`),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(
    row.getByRole("button", { name: "Your temporary chat", exact: true }),
  ).toBeVisible();
  // After the temporary chat archives, the marker stays visible, opens read-only
  // with an Unarchive button, and Search still finds its messages.
  app.archiveSoloChat(chat, true);
  const archivedMarker = row.getByRole("button", {
    name: "Your temporary chat · Archived",
    exact: true,
  });
  await expect(archivedMarker).toBeVisible();
  await archivedMarker.click();
  await expect(sheet).toBeVisible();
  await expect(
    sheet.getByText("This temporary chat is archived and read-only."),
  ).toBeVisible();
  await expect(
    sheet.locator(`[data-message-id="${followUp.id}"]`),
  ).toBeVisible();
  await expect(
    sheet.getByRole("button", { name: "Unarchive", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  // An older search hit must be loaded and revealed even after a fresh visit.
  app.archiveSoloChat(chat, false);
  for (let index = 0; index < 80; index++)
    app.soloAgentMessage(chat, `Later update ${index}`);
  app.archiveSoloChat(chat, true);
  await page.reload();
  await page
    .getByRole("button", { name: /Search/i })
    .first()
    .click();
  const searchBox = page.getByRole("combobox", { name: /Search/i });
  await searchBox.fill("signed off");
  const hit = page.getByRole("option", { name: /Support just signed off/ });
  await expect(hit).toBeVisible();
  await hit.click();
  await expect(sheet).toBeVisible();
  await expect(
    sheet.locator(`[data-message-id="${followUp.id}"]`),
  ).toBeInViewport();
  // Unarchiving restores the composer in place.
  await sheet.getByRole("button", { name: "Unarchive", exact: true }).click();
  await expect(
    sheet.getByText("This temporary chat is archived and read-only."),
  ).toBeHidden();
  await expect(sheet.getByRole("textbox").last()).toBeVisible();
});

test("a temporary chat stacks on the inline thread it opens from, and its details expand in place", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  const sidebar = page.getByRole("navigation", { name: "Subscribed channels" });
  await sidebar.getByRole("button", { name: "launch", exact: true }).click();
  const root = app.append(
    "primary",
    source,
    "Release branch is cut, QA starts on it today.",
    true,
    false,
  );
  const answer = app.append(
    "primary",
    source,
    "The rollback drill is still open; I can run it Wednesday.",
    true,
    false,
    root.id,
  );
  const rootRow = page.locator(`[data-message-id="${root.id}"]`);
  await expect(rootRow).toBeVisible();
  await hoverMessage(rootRow);
  await rootRow.getByRole("button", { name: "Reply", exact: true }).click();
  const thread = page.getByRole("dialog", { name: "Thread" });
  const replyRow = thread.locator(`[data-message-id="${answer.id}"]`);
  await expect(replyRow).toBeVisible();
  const caption = thread.getByRole("textbox", {
    name: "Reply to thread",
    exact: true,
  });
  await caption.click();
  await caption.press("ControlOrMeta+b");
  await page.keyboard.type("Existing caption");
  await caption.press("ControlOrMeta+b");
  await hoverMessage(replyRow);
  await replyRow
    .getByRole("button", { name: "More message actions", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "Temporary chat", exact: true })
    .click();
  const sheet = page.getByRole("dialog", { name: "Temporary chat" });
  await expect(sheet).toBeVisible();
  // It stacks on the thread, which stays open under it.
  await expect(thread).toBeVisible();
  const chat = await liveTemporaryChatId(app);
  await expect(
    sheet.getByText("The rollback drill is still open"),
  ).toBeVisible();
  // Its composer is on top and takes typing.
  const composer = sheet.getByRole("textbox").last();
  await composer.click();
  await page.keyboard.type("What does the drill need?");
  await expect(composer).toContainText("What does the drill need?");
  // A details message in it expands in place rather than opening nowhere.
  const filler = "More of it follows here. ".repeat(30);
  const details = app.soloAgentMessage(chat, `Drill checklist\n\n${filler}`, [
    ["audience", "details"],
  ]);
  const detailsRow = sheet.locator(`[data-message-id="${details.id}"]`);
  await expect(detailsRow).toBeVisible();
  await page.mouse.move(0, 0);
  // The latest reply starts open. Folding it changes the scrolling list's height.
  const history = sheet.getByRole("region", {
    name: "Channel message history",
  });
  const less = detailsRow.getByRole("button", {
    name: "Show less",
    exact: true,
  });
  const more = detailsRow.getByRole("button", {
    name: "Show more",
    exact: true,
  });
  await clickRow(page, less, history);
  await clickRow(page, more, history);
  await expect(less).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("dialog")).toHaveCount(2);
  // Posting back from a temporary chat over an already-open inline thread
  // closes only the chat and puts the text right into the thread's reply box.
  const summary = app.soloAgentMessage(
    chat,
    "Drill needs a staging snapshot and 15 minutes with on-call.",
  );
  const summaryRow = sheet.locator(`[data-message-id="${summary.id}"]`);
  await expect(summaryRow).toBeVisible();
  await hoverMessage(summaryRow);
  await summaryRow
    .getByRole("button", { name: "More message actions", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "Post to thread", exact: true })
    .click();
  await expect(sheet).toBeHidden();
  await expect(thread).toBeVisible();
  const staged = thread.getByRole("group", {
    name: /Forwarded message from Honey/,
  });
  await expect(staged).toBeVisible();
  await expect(caption.locator("strong")).toHaveText("Existing caption");
  await expect(staged).toContainText(
    "Drill needs a staging snapshot and 15 minutes with on-call.",
  );
});

test("a private source names the agent and waits for consent before sharing", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  const sidebar = page.getByRole("navigation", { name: "Subscribed channels" });
  await sidebar.getByRole("button", { name: "Planning", exact: true }).click();
  const sourceMessage = app.append(
    "primary",
    solo,
    "Private planning decision",
    true,
    false,
  );
  const row = page.locator(`[data-message-id="${sourceMessage.id}"]`);
  const menu = async () => {
    await hoverMessage(row);
    await row
      .getByRole("button", { name: "More message actions", exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "Temporary chat", exact: true })
      .click();
  };
  await menu();
  const share = page.getByRole("menuitem", { name: "Share a copy with Honey" });
  await expect(share).toHaveAccessibleDescription(
    /Honey will be able to read this message/,
  );
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  expect(app.report.soloStarts ?? []).toHaveLength(0);
  await menu();
  await share.click();
  const chat = page.getByRole("dialog", {
    name: "Temporary chat",
    exact: true,
  });
  await expect(
    chat.getByText("Private planning decision", { exact: true }),
  ).toBeVisible();
  // The viewer can still read their own chat after losing access to its source.
  const chatId = await liveTemporaryChatId(app);
  const retained = app.soloAgentMessage(chatId, "Retained planning answer");
  await expect(
    chat.locator(`[data-message-id="${retained.id}"]`),
  ).toBeVisible();
  await chat.getByRole("button", { name: "Close", exact: true }).click();
  app.removeViewer(solo);
  await expect(
    sidebar.getByRole("button", { name: "Planning", exact: true }),
  ).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await page.getByRole("button", { name: "Search Buzz", exact: true }).click();
  const search = page.getByRole("dialog", { name: "Search Buzz" });
  const input = search.getByRole("combobox");
  await expect(input).toBeFocused();
  await page.keyboard.type(retained.content);
  await expect(input).toHaveValue(retained.content);
  await search
    .getByRole("option", { name: /Retained planning answer/ })
    .click();
  await expect(
    page.locator(
      `[data-channel-workspace="${chatId}"] [data-message-id="${retained.id}"]`,
    ),
  ).toBeInViewport();
});

test.describe("read-only source", () => {
  test.use({
    lifecycleVisibility: { archived: [source], hidden: [] },
    historyCounts: { [source]: 2, [solo]: 1 },
  });
  test("creates and reopens the chat from an archived conversation", async ({
    page,
    app,
  }) => {
    await page.goto(app.origin);
    await page
      .getByRole("button", { name: "Search Buzz", exact: true })
      .click();
    const search = page.getByRole("dialog", { name: "Search Buzz" });
    await search.getByRole("combobox").fill("launch");
    await search
      .getByRole("option", { name: /launch Archived channel/i })
      .click();
    const row = page
      .locator(
        `[data-channel-workspace="${source}"] [data-channel-history] [data-message-id]:has([data-stack-previous])`,
      )
      .first();
    await hoverMessage(row);
    await row
      .getByRole("button", { name: "More message actions", exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "Temporary chat", exact: true })
      .click();
    const reader = page.getByRole("dialog", {
      name: "Temporary chat",
      exact: true,
    });
    await expect(reader.getByRole("textbox").last()).toBeVisible();
    await reader.getByRole("button", { name: "Close", exact: true }).click();
    await row
      .getByRole("button", { name: "Your temporary chat", exact: true })
      .click();
    await expect(reader.getByRole("textbox").last()).toBeVisible();
    expect(app.report.soloStarts).toHaveLength(1);
  });
});
