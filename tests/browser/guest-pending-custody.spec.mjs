import { createServer } from "node:http";
import { test, expect } from "./source-fixture.mjs";

// Two windows of one account: the one that asked a question hands it on to its
// Solo chat, and the other offers to put it back in the draft. Whichever takes
// the kept question first has it: sent, nothing is left to edit; put back, the
// relay never gets it. Each window is held inside its own take-out, with its
// main thread blocked, while the other one tries.

const question = "Who is on call for the launch review?";
const composer = (page) =>
  page.getByRole("textbox", { name: "Message launch" });

/** A loopback endpoint a page calls synchronously to stop where it is, inside
 * a kept-question write, until `release()`. */
async function barrier() {
  let reached = false;
  let response;
  const server = createServer((request, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    if (request.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    reached = true;
    response = res;
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    endpoint: `http://127.0.0.1:${server.address().port}/kept-question`,
    reached: () => reached,
    release: () => response?.end("continue"),
    async close() {
      response?.end();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Stops the page the next time `window.pauseKept` is set and it removes the
 * kept-question list, as taking out its only question does. */
const pauseOnTakeOut = (page, endpoint, queue) =>
  page.addInitScript(
    ({ endpoint, queue }) => {
      if (queue) localStorage.setItem("buzz-follow-up-behavior.v1", "queue");
      const remove = Storage.prototype.removeItem;
      Storage.prototype.removeItem = function (key) {
        if (
          this === localStorage &&
          window.pauseKept &&
          key.includes("kept-questions:")
        ) {
          window.pauseKept = false;
          const wait = new XMLHttpRequest();
          wait.open("GET", endpoint, false);
          wait.send();
        }
        return remove.call(this, key);
      };
    },
    { endpoint, queue },
  );

/** Requests for the draft's kept-question lock still waiting, as any window of
 * this origin sees them. */
const waitingForKept = (page) =>
  page.evaluate(
    async () =>
      (await navigator.locks.query()).pending.filter((lock) =>
        lock.name?.startsWith("buzz-solo-ask:"),
      ).length,
  );

/** Waits until `page` is queued for the kept-question lock, or `acted` says it
 * went ahead without it. True when it waited. */
async function waitedForKept(page, acted, timeout = 20_000) {
  let state;
  await expect
    .poll(
      async () => {
        state =
          (await waitingForKept(page)) > 0
            ? "waited"
            : (await acted())
              ? "acted"
              : "neither";
        return state;
      },
      { timeout },
    )
    .not.toBe("neither");
  return state === "waited";
}

/** Whether any window of this origin holds or waits for the kept-question
 * lock: once none does, each window's take-out has decided. */
const keptBusy = (page) =>
  page.evaluate(async () => {
    const { held, pending } = await navigator.locks.query();
    return [...held, ...pending].some((lock) =>
      lock.name?.startsWith("buzz-solo-ask:"),
    );
  });

async function open(page, url) {
  await page.goto(url);
  await page
    .getByRole("button", { name: "Launch channel", exact: true })
    .click();
}

/** Asks the question from `sender` and opens `receiver` on the same channel,
 * where it is offered to put back. Returns what delivers it. */
async function askAndOffer({ context, sender, delivery, endpoints }) {
  const url =
    delivery === "first chat"
      ? "/tests/fixtures/guest-agent-solo-ask.html?shared&new-solo-review"
      : "/tests/fixtures/guest-agent-solo-ask.html?shared";
  const queue = delivery === "queued";
  await pauseOnTakeOut(sender, endpoints.sender, queue);
  const receiver = await context.newPage();
  await pauseOnTakeOut(receiver, endpoints.receiver, queue);
  await open(sender, url);
  // Queued: the agent is still at work in the chat, so the question waits
  // behind it, kept, until the typing lapses.
  if (queue) await sender.evaluate(() => window.agentTyping());
  await composer(sender).click();
  await sender.keyboard.type("@Poll");
  await sender.getByRole("option", { name: /^Pollen / }).click();
  await sender.keyboard.type(` ${question}`);
  await sender.keyboard.press("Enter");
  await sender.getByRole("button", { name: "Ask in a Solo chat" }).click();
  await expect(composer(sender)).toHaveText("");
  if (!queue)
    await expect
      .poll(() => sender.evaluate(() => typeof window.confirmReviewChat))
      .toBe("function");
  await open(receiver, url);
  const restore = receiver.getByRole("button", { name: "Put back in draft" });
  await expect(restore).toBeVisible();
  expect(await sender.evaluate(() => window.soloMessages.length)).toBe(0);
  return {
    receiver,
    restore,
    // First chat: the relay confirms the chat. Queued: the agent stops typing,
    // and the question is released once its typing lapses.
    deliver: () =>
      queue
        ? sender.evaluate(() => window.agentDone())
        : sender.evaluate(() => window.confirmReviewChat()),
  };
}

async function outcome(sender, receiver, testInfo, label) {
  // Both windows' take-outs decided: a claim that lost sends nothing after.
  await expect.poll(() => keptBusy(sender)).toBe(false);
  const sent = await sender.evaluate(() =>
    window.soloMessages.map((message) => message.content),
  );
  const restored = await composer(receiver).innerText();
  await receiver.reload();
  await receiver
    .getByRole("button", { name: "Launch channel", exact: true })
    .click();
  await expect(
    receiver.getByText("Should we launch on Thursday?"),
  ).toBeVisible();
  const reopened = await composer(receiver).innerText();
  const offered = await receiver
    .getByRole("button", { name: "Put back in draft" })
    .count();
  console.log(
    JSON.stringify({
      browser: testInfo.project.name,
      label,
      sent,
      restored,
      reopened,
      offered,
    }),
  );
  return { sent, restored, reopened, offered };
}

for (const delivery of ["first chat", "queued"]) {
  test(`${delivery}: sending wins, so the other window has nothing to put back`, async ({
    context,
    page: sender,
  }, testInfo) => {
    test.setTimeout(60_000);
    const held = { sender: await barrier(), receiver: await barrier() };
    try {
      const { receiver, restore, deliver } = await askAndOffer({
        context,
        sender,
        delivery,
        endpoints: {
          sender: held.sender.endpoint,
          receiver: held.receiver.endpoint,
        },
      });
      await sender.evaluate(() => {
        window.pauseKept = true;
      });
      const delivering = deliver();
      await expect
        .poll(held.sender.reached, {
          message: "the sender is taking the question out to send it",
          timeout: 20_000,
        })
        .toBe(true);
      // Put back waits for the sender's take-out to finish.
      await restore.click();
      const waited = await waitedForKept(
        receiver,
        async () =>
          (await composer(receiver).innerText()).includes(question) ||
          (await receiver.getByText(/sent already, or taken back/).count()) > 0,
        3_000,
      );
      held.sender.release();
      await delivering;
      // Sent once its claim won.
      await expect
        .poll(() => sender.evaluate(() => window.soloMessages.length))
        .toBeGreaterThan(0);
      const told = await receiver
        .getByText(/sent already, or taken back/)
        .isVisible();
      const result = await outcome(
        sender,
        receiver,
        testInfo,
        `${delivery}, sending wins`,
      );
      expect(result.sent).toHaveLength(1);
      expect(result.sent[0]).toContain(question);
      expect(result.restored).not.toContain(question);
      expect(result.reopened).not.toContain(question);
      expect(result.offered).toBe(0);
      expect(told).toBe(true);
      expect(waited).toBe(true);
    } finally {
      held.sender.release();
      held.receiver.release();
      await held.sender.close();
      await held.receiver.close();
    }
  });

  test(`${delivery}: editing wins, so the relay gets no question`, async ({
    context,
    page: sender,
  }, testInfo) => {
    test.setTimeout(60_000);
    const held = { sender: await barrier(), receiver: await barrier() };
    try {
      const { receiver, restore, deliver } = await askAndOffer({
        context,
        sender,
        delivery,
        endpoints: {
          sender: held.sender.endpoint,
          receiver: held.receiver.endpoint,
        },
      });
      await receiver.evaluate(() => {
        window.pauseKept = true;
      });
      // Not awaited: the receiver's main thread stops inside the click.
      const clicking = restore.click().catch(() => {});
      await expect
        .poll(held.receiver.reached, {
          message: "the receiver is taking the question out to put it back",
        })
        .toBe(true);
      const delivering = deliver();
      // The sender's take-out waits for the receiver's to finish.
      const waited = await waitedForKept(
        sender,
        async () =>
          (await sender.evaluate(() => window.soloMessages.length)) > 0,
      );
      held.receiver.release();
      await clicking;
      await delivering;
      const result = await outcome(
        sender,
        receiver,
        testInfo,
        `${delivery}, editing wins`,
      );
      expect(result.sent).toHaveLength(0);
      expect(result.restored).toContain(question);
      expect(result.reopened).toContain(question);
      expect(waited).toBe(true);
    } finally {
      held.sender.release();
      held.receiver.release();
      await held.sender.close();
      await held.receiver.close();
    }
  });
}
