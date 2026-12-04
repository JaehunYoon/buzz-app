// @vitest-environment jsdom
import { afterEach, assert, expect, it, vi } from "vitest";
import { createRelaySession } from "../relay/session";
import {
  PublishRejected,
  type OutboxStorage,
  type OutgoingEvent,
} from "../relay/outbox";
import type { EventTemplate } from "nostr-tools";
import type { RelayEvent } from "../relay/events";
import { flush, keypair, scriptedTransport, signed } from "../relay/testing";
import { writeView } from "../../shared/view-state";
import {
  deliveryViewKey,
  recordSoloAskDelivery,
  soloAskDelivery,
} from "./solo-ask-delivery";
import { keepQuestions, keptViewKey } from "./kept-questions";
import { mentionDraft } from "./mention-draft";
import { retireSoloAskDeliveries } from "./solo-ask-provenance";

const viewer = keypair(),
  relay = keypair();
const chat = "11111111-1111-4111-8111-111111111111";
const agent = "b".repeat(64);
const draftKey = "draft:channel";

const owners: ReturnType<typeof createRelaySession>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
  localStorage.clear();
  vi.restoreAllMocks();
});

function memory(initial: readonly OutgoingEvent[] = []) {
  let records: readonly OutgoingEvent[] = initial;
  let readable = true;
  const storage: OutboxStorage = {
    load: (options) => {
      if (options?.readOnly && !readable)
        throw new Error("The journal is unreadable.");
      return structuredClone(records);
    },
    save: (next) => {
      records = structuredClone(next);
    },
  };
  return {
    storage,
    saved: () => records,
    unreadable: () => {
      readable = false;
    },
  };
}

/** A real session over `storage`, as a window opens it, and a way to drive its
 * Outbox: each publication is answered as the test says. */
function open(storage: OutboxStorage) {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const outcomes: ("ok" | "lost" | "rejected")[] = [];
  const publish = vi.fn(async (_event: RelayEvent) => {
    const outcome = outcomes.shift() ?? "ok";
    if (outcome === "lost") throw new Error("Receipt lost");
    if (outcome === "rejected") throw new PublishRejected("refused");
  });
  const sign = vi.fn(async (template: EventTemplate) =>
    signed(viewer, template),
  );
  const owner = createRelaySession(
    { ...wire.transport, writer: { sign, publish } },
    { outboxStorage: storage },
  );
  owners.push(owner);
  const outbox = owner.session.outbox;
  assert.exists(outbox);
  const sendHeld = outbox.sendHeld?.bind(outbox);
  assert.exists(sendHeld);
  return {
    owner,
    outbox,
    scope: owner.session.scope,
    outcomes,
    publish,
    /** A Solo question as Buzz sends it: a held, guarded kind 9 to the chat,
     * with Buzz's record of sending it. */
    ask(content = "Is launch on Thursday?") {
      const id = sendHeld(
        {
          kind: 9,
          content,
          tags: [["h", chat]],
        },
        async () => {},
        undefined,
        () => true,
        {
          before: (event) =>
            void recordSoloAskDelivery(
              owner.session.scope,
              viewer.pubkey,
              event.id,
              chat,
              agent,
            ),
        },
      );
      return id;
    },
  };
}

const record = (w: { scope: string }, id: string) =>
  soloAskDelivery(w.scope, viewer.pubkey, id);
/** What a saved Solo question looks like in the journal. */
function journaled(
  content: string,
  delivery: OutgoingEvent["delivery"],
  over: Partial<OutgoingEvent> = {},
): OutgoingEvent {
  const event = signed(viewer, {
    kind: 9,
    content,
    tags: [["h", chat]],
  });
  return {
    event,
    signed: event,
    delivery,
    held: true,
    guarded: true,
    ...over,
  };
}
/** A record saved long enough ago for a sweep to judge it. */
function oldRecord(scope: string, id: string) {
  writeView(scope, deliveryViewKey(id), {
    eventId: id,
    scope,
    viewer: viewer.pubkey,
    chat,
    agent,
    at: Date.now() - 60 * 60 * 1000,
  });
}
async function settled() {
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await flush();
}

it("restores an entry the journal records as accepted as accepted, which offers no Retry, and ends its record, without any composer", async () => {
  const accepted = journaled("accepted", "accepted");
  const unknown = journaled("lost", "unknown");
  const plain = (() => {
    const event = signed(viewer, {
      kind: 9,
      content: "plain",
      tags: [["h", "other"]],
    });
    return { event, signed: event, delivery: "accepted" } as OutgoingEvent;
  })();
  const store = memory([accepted, unknown, plain]);
  const first = open(store.storage);
  recordSoloAskDelivery(
    first.scope,
    viewer.pubkey,
    accepted.event.id,
    chat,
    agent,
  );
  recordSoloAskDelivery(
    first.scope,
    viewer.pubkey,
    unknown.event.id,
    chat,
    agent,
  );
  await first.outbox.ready();
  const state = (id: string) =>
    first.outbox.snapshot().find((item) => item.event.id === id)?.delivery;
  // The relay's acceptance survives the restart; nothing else is promoted.
  expect(state(accepted.event.id)).toBe("accepted");
  expect(state(unknown.event.id)).toBe("unknown");
  expect(state(plain.event.id)).toBe("unknown");
  // The accepted one needs no record; the unknown one still can be retried.
  await vi.waitFor(() =>
    expect(record(first, accepted.event.id)).toBeUndefined(),
  );
  expect(record(first, unknown.event.id)).toEqual({ chat, agent });
});

it("keeps an accepted entry's journal shape: a restore never rewrites it as anything else", async () => {
  const accepted = journaled("accepted", "accepted");
  const store = memory([accepted]);
  const w = open(store.storage);
  await w.outbox.ready();
  expect(w.outbox.snapshot()[0]).toMatchObject({
    delivery: "accepted",
    held: true,
    guarded: true,
  });
  expect(store.saved()[0]).toMatchObject({ delivery: "accepted" });
});

it("keeps the record of a question that failed, and ends it when a retry of that delivery is accepted", async () => {
  const store = memory();
  const w = open(store.storage);
  await w.outbox.ready();
  w.outcomes.push("lost");
  const id = w.ask();
  await vi.waitFor(() =>
    expect(w.outbox.snapshot()[0]?.delivery).toMatch(/unknown|failed/),
  );
  await settled();
  expect(record(w, id)).toEqual({ chat, agent });
  w.outbox.retry(
    id,
    () => true,
    async () => {},
  );
  await vi.waitFor(() =>
    expect(w.outbox.snapshot()[0]?.delivery).toBe("accepted"),
  );
  await vi.waitFor(() => expect(record(w, id)).toBeUndefined());
});

it("ends the record when the entry is removed from the Outbox, with no composer open", async () => {
  const store = memory();
  const w = open(store.storage);
  await w.outbox.ready();
  w.outcomes.push("rejected");
  const id = w.ask();
  await vi.waitFor(() =>
    expect(w.outbox.snapshot()[0]?.delivery).toBe("failed"),
  );
  await settled();
  expect(record(w, id)).toBeDefined();
  await w.outbox.dismiss(id);
  await vi.waitFor(() => expect(record(w, id)).toBeUndefined());
});

it("ends the record of a restored entry when it is removed after a reload", async () => {
  const failed = journaled("failed", "failed");
  const store = memory([failed]);
  const w = open(store.storage);
  recordSoloAskDelivery(w.scope, viewer.pubkey, failed.event.id, chat, agent);
  await w.outbox.ready();
  await settled();
  expect(record(w, failed.event.id)).toBeDefined();
  await w.outbox.dismiss(failed.event.id);
  await vi.waitFor(() => expect(record(w, failed.event.id)).toBeUndefined());
});

it("ends the record of a restored entry when a retry of it is accepted", async () => {
  const unknown = journaled("lost", "unknown");
  const store = memory([unknown]);
  const w = open(store.storage);
  recordSoloAskDelivery(w.scope, viewer.pubkey, unknown.event.id, chat, agent);
  await w.outbox.ready();
  await settled();
  expect(record(w, unknown.event.id)).toBeDefined();
  // A retry of the restored entry, with a hold, is accepted by the relay.
  w.outbox.retry(
    unknown.event.id,
    () => true,
    async () => {},
  );
  await settled();
  await vi.waitFor(() => expect(record(w, unknown.event.id)).toBeUndefined());
});

it("leaves a record alone while the saved journal still holds the entry as one that can be retried", async () => {
  const unknown = journaled("lost", "unknown");
  const store = memory([unknown]);
  const w = open(store.storage);
  recordSoloAskDelivery(w.scope, viewer.pubkey, unknown.event.id, chat, agent);
  await w.outbox.ready();
  // This window's own list shows nothing for it, but the journal still holds
  // it as an entry that can be retried.
  await retireSoloAskDeliveries(
    { scope: w.scope, outbox: { ...w.outbox, snapshot: () => [] } },
    [unknown.event.id],
  );
  expect(record(w, unknown.event.id)).toBeDefined();
});

it("sweeps at start-up the records nothing names, and keeps the ones an entry, the journal or an unsaved kept release still names", async () => {
  const lost = journaled("lost", "unknown");
  const store = memory([lost]);
  const w = open(store.storage);
  const orphan = "o".repeat(64),
    stranded = "s".repeat(64),
    savedMark = "m".repeat(64),
    young = "y".repeat(64);
  oldRecord(w.scope, orphan);
  oldRecord(w.scope, stranded);
  oldRecord(w.scope, savedMark);
  oldRecord(w.scope, lost.event.id);
  // Kept questions: one release whose event the Outbox never saved, one whose
  // entry it saved and that has since been retired.
  const held = (eventId: string, saved: boolean) => ({
    handle: crypto.randomUUID(),
    gate: "t",
    gateName: "T",
    chat,
    agent,
    text: "q",
    picks: {},
    at: Date.now(),
    transfer: { at: Date.now(), eventId, ...(saved ? { saved: true } : {}) },
  });
  keepQuestions(w.scope, draftKey, () => [
    {
      id: "one",
      agent: "Honey",
      draft: mentionDraft("q"),
      held: held(stranded, false) as never,
    },
    {
      id: "two",
      agent: "Honey",
      draft: mentionDraft("q"),
      held: held(savedMark, true) as never,
    },
  ]);
  // A record written just now may belong to an entry another window is still
  // saving.
  recordSoloAskDelivery(w.scope, viewer.pubkey, young, chat, agent);
  await w.outbox.ready();
  await vi.waitFor(() => expect(record(w, orphan)).toBeUndefined());
  expect(record(w, stranded)).toBeDefined();
  expect(record(w, savedMark)).toBeUndefined();
  expect(record(w, lost.event.id)).toBeDefined();
  expect(record(w, young)).toBeDefined();
});

it.each([
  {
    what: "the saved journal can't be read",
    arrange: (_scope: string, store: ReturnType<typeof memory>) =>
      store.unreadable(),
  },
  {
    what: "a kept question list can't be read",
    arrange: (scope: string) =>
      localStorage.setItem(
        `buzz-view.v1:${JSON.stringify([scope, keptViewKey(draftKey)])}`,
        "{not json",
      ),
  },
  {
    what: "a kept question list isn't a list",
    arrange: (scope: string) =>
      localStorage.setItem(
        `buzz-view.v1:${JSON.stringify([scope, keptViewKey(draftKey)])}`,
        '{"a":1}',
      ),
  },
])("keeps every record when $what", async ({ arrange }) => {
  const store = memory();
  const w = open(store.storage);
  const orphan = "o".repeat(64);
  oldRecord(w.scope, orphan);
  arrange(w.scope, store);
  await w.outbox.ready();
  await settled();
  expect(record(w, orphan)).toBeDefined();
  // And a retirement asked for by hand decides nothing either.
  await retireSoloAskDeliveries(w.owner.session as never, [orphan]);
  expect(record(w, orphan)).toBeDefined();
});

it("keeps every record when storage can't be walked to the end", async () => {
  const store = memory();
  const w = open(store.storage);
  await w.outbox.ready();
  const orphan = "o".repeat(64);
  oldRecord(w.scope, orphan);
  vi.spyOn(Storage.prototype, "key").mockImplementation(() => {
    throw new Error("storage unavailable");
  });
  await retireSoloAskDeliveries(w.owner.session as never, [orphan]);
  vi.restoreAllMocks();
  expect(record(w, orphan)).toBeDefined();
  // Walked to the end, nothing names it: it ends.
  await retireSoloAskDeliveries(w.owner.session as never, [orphan]);
  expect(record(w, orphan)).toBeUndefined();
});
