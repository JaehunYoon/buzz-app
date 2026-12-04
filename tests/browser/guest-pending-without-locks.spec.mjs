import { test, expect } from "./source-fixture.mjs";

// Two windows of one account in a web view without Web Locks (WKWebView before
// macOS 12.3). Nothing can say which window holds a pending question, so a
// Solo ask is refused before anything is kept or sent: the question stays in
// the draft, and the other window has nothing to put back.

const question = "Who is on call for the launch review?";
const composer = (page) =>
  page.getByRole("textbox", { name: "Message launch" });

const withoutLocks = (page, queue) =>
  page.addInitScript(
    ({ queue }) => {
      if (queue) localStorage.setItem("buzz-follow-up-behavior.v1", "queue");
      Object.defineProperty(navigator, "locks", {
        value: undefined,
        configurable: true,
      });
    },
    { queue },
  );

async function open(page, url) {
  await page.goto(url);
  await page
    .getByRole("button", { name: "Launch channel", exact: true })
    .click();
}

for (const delivery of ["first chat", "queued"]) {
  test(`${delivery}: without Web Locks nothing is asked, and the draft keeps the question`, async ({
    context,
    page: sender,
  }) => {
    test.setTimeout(60_000);
    const queue = delivery === "queued";
    const url =
      delivery === "first chat"
        ? "/tests/fixtures/guest-agent-solo-ask.html?shared&new-solo-review"
        : "/tests/fixtures/guest-agent-solo-ask.html?shared";
    await withoutLocks(sender, queue);
    const receiver = await context.newPage();
    await withoutLocks(receiver, queue);
    await open(sender, url);
    expect(await sender.evaluate(() => navigator.locks)).toBeUndefined();
    if (queue) await sender.evaluate(() => window.agentTyping());
    await composer(sender).click();
    await sender.keyboard.type("@Poll");
    await sender.getByRole("option", { name: /^Pollen / }).click();
    await sender.keyboard.type(` ${question}`);
    await sender.keyboard.press("Enter");
    await sender.getByRole("button", { name: "Ask in a Solo chat" }).click();
    // The question is still the sender's draft, and the sender is told why.
    await expect(composer(sender)).toContainText(question);
    await expect(
      sender.getByText(/Asking in a Solo chat needs a newer system web view/),
    ).toBeVisible();
    // The other window sees the same draft and nothing to put back.
    await open(receiver, url);
    await expect(composer(receiver)).toContainText(question);
    await expect(
      receiver.getByRole("button", { name: "Put back in draft" }),
    ).toHaveCount(0);
    // Whatever the relay or the agent does next, no question reaches it.
    if (queue) await sender.evaluate(() => window.agentDone());
    expect(
      await sender.evaluate(() => typeof window.confirmReviewChat),
    ).not.toBe("function");
    expect(await sender.evaluate(() => window.soloMessages.length)).toBe(0);
    await sender.reload();
    await sender
      .getByRole("button", { name: "Launch channel", exact: true })
      .click();
    await expect(composer(sender)).toContainText(question);
    expect(await sender.evaluate(() => window.soloMessages.length)).toBe(0);
  });
}
