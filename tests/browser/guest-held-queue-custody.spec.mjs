import { createServer } from "node:http";
import { test, expect } from "./source-fixture.mjs";

// A question a plugin's gate held and that an earlier Send as a new message
// left kept (replaced) is sent again with "Send as a new message". With the
// Queue preference on and the agent still at work in the chat, that new
// message waits in the chat's follow-up queue. Two windows of one account: A
// has it queued, B offers the same kept question to Put back in draft or
// Discard. Whichever takes the kept question first has it: delivered, B has
// nothing to put back or discard; put back or discarded, the relay never gets
// it. Each window is held inside its own kept-question write, with its main
// thread blocked, while the other one tries.
// (guest-pending-custody.spec.mjs does the same for an ordinary queued ask.)

const question = "Who is on call for the launch review?";
const url = "/tests/fixtures/guest-agent-solo-ask.html?shared&held-replaced";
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

/** The Queue preference on, and the page stops the next time `window.pauseKept`
 * is set and it writes or removes the kept-question list: a release's record of
 * the delivery, or a take-out of the only question. */
const pauseOnKeptWrite = (page, endpoint) =>
  page.addInitScript(
    ({ endpoint }) => {
      localStorage.setItem("buzz-follow-up-behavior.v1", "queue");
      const pause = (storage, key) => {
        if (
          storage === localStorage &&
          window.pauseKept &&
          key.includes("kept-questions:")
        ) {
          window.pauseKept = false;
          const wait = new XMLHttpRequest();
          wait.open("GET", endpoint, false);
          wait.send();
        }
      };
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        pause(this, key);
        return set.call(this, key, value);
      };
      const remove = Storage.prototype.removeItem;
      Storage.prototype.removeItem = function (key) {
        pause(this, key);
        return remove.call(this, key);
      };
    },
    { endpoint },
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

async function open(page) {
  await page.goto(url);
  await page
    .getByRole("button", { name: "Launch channel", exact: true })
    .click();
}

/** Window A queues the kept question with Send as a new message, behind an
 * agent still typing; window B offers it. */
async function queueAndOffer({ context, sender, endpoints }) {
  await pauseOnKeptWrite(sender, endpoints.sender);
  const receiver = await context.newPage();
  await pauseOnKeptWrite(receiver, endpoints.receiver);
  await open(sender);
  await sender.evaluate(() => window.agentTyping());
  await sender.getByRole("button", { name: "Send as a new message" }).click();
  await expect(
    sender.getByText(/Queued your question for Pollen/),
  ).toBeVisible();
  await open(receiver);
  await expect(
    receiver.getByRole("button", { name: "Send as a new message" }),
  ).toBeVisible();
  expect(await sender.evaluate(() => window.soloMessages.length)).toBe(0);
  return {
    receiver,
    buttons: {
      "Put back in draft": receiver.getByRole("button", {
        name: "Put back in draft",
      }),
      "Discard question": receiver.getByRole("button", {
        name: "Discard question",
      }),
    },
    // The agent stops typing, and the question is released once it lapses.
    deliver: () => sender.evaluate(() => window.agentDone()),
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

for (const action of ["Put back in draft", "Discard question"]) {
  const put = action === "Put back in draft";
  const noun = put ? "Put back" : "Discard";

  test(`held queue: delivery wins, so ${noun} in the other window has nothing to take`, async ({
    context,
    page: sender,
  }, testInfo) => {
    test.setTimeout(60_000);
    const held = { sender: await barrier(), receiver: await barrier() };
    try {
      const { receiver, buttons, deliver } = await queueAndOffer({
        context,
        sender,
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
          message:
            "the queue is recording the question's delivery, holding its lock",
          timeout: 20_000,
        })
        .toBe(true);
      // Put back or Discard waits for the queued release to finish.
      await buttons[action].click();
      const waited = await waitedForKept(
        receiver,
        async () =>
          (await composer(receiver).innerText()).includes(question) ||
          (await receiver.getByRole("button", { name: action }).count()) === 0,
        3_000,
      );
      held.sender.release();
      await delivering;
      await expect
        .poll(() => sender.evaluate(() => window.soloMessages.length))
        .toBeGreaterThan(0);
      const result = await outcome(
        sender,
        receiver,
        testInfo,
        `held queue, delivery wins, ${noun}`,
      );
      expect(result.sent).toHaveLength(1);
      expect(result.sent[0]).toContain(question);
      expect(result.restored).not.toContain(question);
      expect(result.reopened).not.toContain(question);
      expect(result.offered).toBe(0);
      expect(waited).toBe(true);
    } finally {
      held.sender.release();
      held.receiver.release();
      await held.sender.close();
      await held.receiver.close();
    }
  });

  test(`held queue: ${noun} wins, so the relay gets no question`, async ({
    context,
    page: sender,
  }, testInfo) => {
    test.setTimeout(60_000);
    const held = { sender: await barrier(), receiver: await barrier() };
    try {
      const { receiver, buttons, deliver } = await queueAndOffer({
        context,
        sender,
        endpoints: {
          sender: held.sender.endpoint,
          receiver: held.receiver.endpoint,
        },
      });
      await receiver.evaluate(() => {
        window.pauseKept = true;
      });
      // Not awaited: the receiver's main thread stops inside the click.
      const clicking = buttons[action].click().catch(() => {});
      await expect
        .poll(held.receiver.reached, {
          message: `the receiver is taking the question out to ${noun}`,
        })
        .toBe(true);
      const delivering = deliver();
      // The queue's release waits for the receiver's take-out to finish.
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
        `held queue, ${noun} wins`,
      );
      expect(result.sent).toHaveLength(0);
      if (put) {
        expect(result.restored).toContain(question);
        expect(result.reopened).toContain(question);
      } else {
        expect(result.restored).not.toContain(question);
        expect(result.reopened).not.toContain(question);
      }
      expect(result.offered).toBe(0);
      expect(waited).toBe(true);
    } finally {
      held.sender.release();
      held.receiver.release();
      await held.sender.close();
      await held.receiver.close();
    }
  });
}
