// @vitest-environment jsdom
import {
  act,
  cleanup as cleanupUI,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { QueuedFollowUps } from "./QueuedFollowUps";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, getPublicKey } from "nostr-tools";
import type { LocalWork } from "../agents/local-activity";
import type { RelaySession } from "../relay/session";
import type { ProfileQueries } from "../relay/profile-directory";
import {
  createOutbox,
  PublishRejected,
  type OutgoingEvent,
} from "../relay/outbox";
import { createMessages } from "../relay/messages";
import { followUpQueue } from "./follow-up-queue";
import { followUpMessage } from "./follow-up-message";
import {
  followUpRecovery,
  followUpStorage,
  type FollowUpMessage,
} from "./follow-up-storage";
import { messageTokenTags } from "./message-tokens";
import { enableFollowUpRelease } from "./follow-up-release-testing";
import { followUpRelease } from "./follow-up-release";
import { queuePause } from "../agents/work-stop";

// These tests cover the queue as it ships once both switches are on.
enableFollowUpRelease();

// Pause storage helpers that read either saved pause shape, so the same
// test runs against the commit before a pause storage change.
type PauseStorage = {
  pauseState?(channelId: string): { paused: boolean };
  savePauseState?(
    channelId: string,
    state: {
      seq: number;
      paused: boolean;
      lastStopSeq: number;
      generation: number;
    },
  ): void;
  paused?(channelId: string): boolean;
  pause?(channelId: string, paused: boolean): void;
};
function savedPause(scope: string, channelId: string) {
  const storage = followUpStorage(scope) as unknown as PauseStorage;
  return storage.pauseState
    ? storage.pauseState(channelId).paused
    : !!storage.paused?.(channelId);
}
/** The storage event another window's latest pause write sends. */
function pauseStorageEvent(scope: string) {
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.includes(scope) && key.includes("follow-up-pause"))
      return new StorageEvent("storage", {
        key,
        newValue: localStorage.getItem(key),
      });
  }
  return new StorageEvent("storage");
}
/** Releases check recipients before they take the chat lock; let those
 * checks finish, then wait for every release holding or queued on it. */
async function releasesSettled(scope: string, channelId = "chat") {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await followUpStorage(scope).lockChat(channelId, async () => {});
}
function writeSavedPause(scope: string, channelId: string) {
  const storage = followUpStorage(scope) as unknown as PauseStorage;
  if (storage.savePauseState)
    storage.savePauseState(channelId, {
      seq: 1,
      paused: true,
      lastStopSeq: 1,
      generation: 0,
    });
  else storage.pause?.(channelId, true);
}

const secret = new Uint8Array(32).fill(7);
const viewer = getPublicKey(secret);
const agent = "a".repeat(64);
const scope = `https://relay.example:${viewer}`;
const message: FollowUpMessage = {
  channelId: "chat",
  text: "Remember this",
  recipients: [agent],
  attachments: [],
  references: [],
  picks: { [agent]: { model: "model", effort: "high" } },
};
const cleanup: (() => void)[] = [];
// Queued rows' durable admissions, which wait for the chat lock.
const admissions: Promise<unknown>[] = [];
/** Every row queued so far has been saved, or failed to save. */
async function admitted() {
  await Promise.all(admissions.splice(0));
}
const journals = new Map<string, readonly OutgoingEvent[]>();
beforeEach(() => {
  localStorage.clear();
  journals.clear();
  admissions.length = 0;
  const locks = new Map<string, Promise<unknown>>();
  vi.stubGlobal("navigator", {
    locks: {
      query: async () => ({
        held: [...locks.keys()].map((name) => ({ name })),
        pending: [],
      }),
      request(
        name: string,
        options: unknown,
        callback?: (lock: unknown) => unknown,
      ) {
        if (callback) {
          return Promise.resolve(callback(locks.has(name) ? null : {}));
        }
        const run = options as () => unknown;
        const next = (locks.get(name) ?? Promise.resolve()).then(run);
        const held = next.catch(() => {});
        locks.set(name, held);
        void held.then(() => {
          if (locks.get(name) === held) locks.delete(name);
        });
        return next;
      },
    },
  });
});
afterEach(() => {
  cleanupUI();
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) close();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function fixture(
  partition = scope,
  records: readonly OutgoingEvent[] = [],
  incremental = false,
  dm = false,
) {
  let signGate: Promise<void> | undefined;
  let persisted = structuredClone(records);
  if (records.length || !journals.has(partition))
    journals.set(partition, persisted);
  const publish = vi.fn(async () => {});
  const save = vi.fn(
    async (value: readonly OutgoingEvent[], options?: { force?: string }) => {
      if (incremental) {
        const next = new Map(
          (journals.get(partition) ?? []).map((item) => [item.event.id, item]),
        );
        for (const item of value) {
          const old = persisted.find(
            (previous) => previous.event.id === item.event.id,
          );
          if (
            options?.force === item.event.id ||
            JSON.stringify(old) !== JSON.stringify(item)
          )
            next.set(item.event.id, structuredClone(item));
        }
        for (const old of persisted)
          if (!value.some((item) => item.event.id === old.event.id))
            next.delete(old.event.id);
        journals.set(partition, [...next.values()]);
      } else journals.set(partition, structuredClone(value));
      persisted = structuredClone(value);
    },
  );
  const owner = createOutbox(
    viewer,
    {
      sign: async (event) => {
        await signGate;
        return finalizeEvent(structuredClone(event), secret);
      },
      publish,
    },
    {
      lock: (id, run) =>
        navigator.locks.request(`outbox:${partition}:${id}`, run),
      forget: (id) => {
        persisted = persisted.filter((item) => item.event.id !== id);
      },
      load: (options) => {
        const records = journals.get(partition) ?? [];
        if (!options?.readOnly) persisted = structuredClone(records);
        return records;
      },
      save,
    },
  );
  const listeners = new Set<() => void>();
  let working = true;
  let complete = true;
  let selectable: { pubkey: string; managed?: boolean }[] = [
    { pubkey: agent, ...(dm ? { managed: true } : {}) },
  ];
  let local: LocalWork[] = [];
  let observedRequest: string | undefined;
  let channel: {
    id: string;
    channelType: string;
    creator?: string;
    members: string[];
    archived: boolean;
  } = dm
    ? {
        id: "chat",
        channelType: "dm",
        members: [viewer, agent],
        archived: false,
      }
    : {
        id: "chat",
        channelType: "solo",
        creator: viewer,
        members: [viewer, agent],
        archived: false,
      };
  let rosterStatus = "ready";
  let channelVisible = true;
  const channelListeners = new Set<() => void>();
  const refresh = vi.fn(async () => channel);
  let profileCache = new Map([[agent, { name: "Agent", isAgent: true }]]);
  const messages = createMessages(
    owner.outbox,
    viewer,
    () => undefined,
    () => [],
    () => {},
    () => true,
    "https://relay.example",
    undefined,
    undefined,
    {
      snapshot: () => profileCache,
    } as unknown as ProfileQueries,
    (id) =>
      id === channel.id && channel.channelType === "dm"
        ? channel.members.filter((key) => key !== viewer)
        : [],
  );
  const send = vi.spyOn({ ...messages }, "send");
  const lifetime = new AbortController();
  const session = {
    scope: partition,
    viewer,
    lifetimeSignal: lifetime.signal,
    channels: {
      list: () => ({
        status: rosterStatus,
        channels: channelVisible ? [channel] : [],
      }),
      subscribeList: (listener: () => void) => {
        channelListeners.add(listener);
        return () => channelListeners.delete(listener);
      },
    },
    channelWrites: { refreshMembership: refresh },
    agentChoices: {
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      snapshot: () => ({
        identities: [{ pubkey: agent }],
        selectable,
        complete,
      }),
    },
    agentActivity: {
      activate: () => () => {},
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      snapshot: () => ({
        status: "listening",
        typing: [],
        local,
        turns: [
          {
            agent,
            channelId: "chat",
            turnId: "old",
            state: working ? "working" : "ended",
            ...(observedRequest
              ? { requests: [{ messageId: observedRequest, threadRootId: "" }] }
              : {}),
          },
        ],
      }),
    },
    messages: { ...messages, send },
    outbox: owner.outbox,
  } as unknown as RelaySession;
  const queue = followUpQueue(session);
  let lastAdmission: Promise<unknown> | undefined;
  cleanup.push(() => {
    for (const entry of queue.snapshot()) queue.remove(entry.id);
    owner.dispose();
  });
  return {
    session,
    queue,
    owner,
    /** The relay session is disposed. */
    dispose: () => lifetime.abort(),
    save,
    publish,
    refresh,
    send,
    saved: () => persisted,
    holdSigning(gate: Promise<void>) {
      signGate = gate;
    },
    roster(status: string, visible: boolean) {
      rosterStatus = status;
      channelVisible = visible;
      for (const listener of channelListeners) listener();
    },
    finish() {
      working = false;
      for (const listener of listeners) listener();
    },
    work(messageId: string, state: LocalWork["state"], worker = agent) {
      local = [
        ...local.filter((row) => row.messageId !== messageId),
        {
          scope: partition,
          agent: worker,
          channelId: "chat",
          messageId,
          threadRootId: "",
          startedAt: 1,
          state,
        },
      ];
      for (const listener of listeners) listener();
    },
    observe(messageId: string) {
      observedRequest = messageId;
      for (const listener of listeners) listener();
    },
    choices(ready: boolean, keys: string[]) {
      complete = ready;
      selectable = keys.map((pubkey) => ({ pubkey }));
      for (const listener of listeners) listener();
    },
    deny() {
      channel = { ...channel, members: [viewer] };
    },
    /** The agent stays selectable, but its profile isn't cached yet. */
    coldProfiles() {
      profileCache = new Map();
    },
    members(keys: string[]) {
      channel = { ...channel, members: keys };
    },
    ownership(choice: { managed?: boolean; messageable?: boolean } | null) {
      selectable = choice ? [{ pubkey: agent, ...choice }] : [];
      for (const listener of listeners) listener();
    },
    // A copy each time: saving an edit changes the queued message's text.
    enqueue(value = { ...message }, validated = false) {
      const admission = queue.submit(
        {
          ...value,
          message: value,
          ...followUpMessage(session, value),
        },
        validated,
      );
      if (admission instanceof Promise) {
        admissions.push(admission.catch(() => {}));
        lastAdmission = admission;
      }
      return queue.snapshot().at(-1)?.id ?? "missing";
    },
    /** The last queued row's durable admission under the chat lock. */
    admission: () => lastAdmission,
  };
}

it("restores ordered payloads in the same account/community without automatically publishing", async () => {
  const first = fixture();
  const attachment = {
    name: "note.wav",
    url: `https://relay.example/media/${"b".repeat(64)}.wav`,
    type: "audio/wav",
    size: 32,
    sha256: "b".repeat(64),
    voice: { duration: 2, waveform: [20, 80] },
  };
  first.enqueue({
    ...message,
    attachments: [attachment],
    references: ["c".repeat(64)],
  });
  await admitted();
  first.enqueue({ ...message, text: "Second" });
  await admitted();
  const restored = fixture();
  await restored.owner.ready;
  restored.finish();
  expect(restored.queue.snapshot().map((row) => row.text)).toEqual([
    "Remember this",
    "Second",
  ]);
  expect(restored.queue.snapshot()[0]?.message).toMatchObject({
    attachments: [attachment],
    references: ["c".repeat(64)],
    picks: message.picks,
  });
  expect(restored.queue.snapshot().every((row) => row.restored)).toBe(true);
  expect(restored.send).not.toHaveBeenCalled();
  expect(fixture(`https://other.example:${viewer}`).queue.snapshot()).toEqual(
    [],
  );
  expect(
    fixture("https://relay.example:another-viewer").queue.snapshot(),
  ).toEqual([]);
  const id = restored.queue.snapshot()[0]?.id ?? "missing";
  restored.queue.sendNow(id);
  await vi.waitFor(() =>
    expect(
      restored.queue.snapshot().map(({ text, error }) => ({ text, error })),
    ).toEqual([{ text: "Second", error: undefined }]),
  );
  expect(restored.send).toHaveBeenCalledWith(
    "chat",
    "Remember this",
    [agent],
    [attachment],
    followUpRecovery(id),
    ["c".repeat(64)],
    message.picks,
  );
  expect(
    followUpStorage(scope)
      .load()
      .map((row) => row.text),
  ).toEqual(["Second"]);
});

it("restores a queued message's chips and signs them on the recovered send", async () => {
  const token = {
    kind: "folder" as const,
    id: "/example/repos/notes",
    label: "notes",
  };
  fixture().enqueue({ ...message, tokens: [token] });
  await admitted();
  const restored = fixture();
  await restored.owner.ready;
  const row = restored.queue.snapshot()[0];
  if (!row) throw new Error("Queued message was not restored");
  expect(row.message?.tokens).toEqual([token]);
  restored.queue.sendNow(row.id);
  await vi.waitFor(() => expect(restored.publish).toHaveBeenCalledOnce());
  const [event] = restored.publish.mock.calls[0] as unknown as [
    { tags: string[][] },
  ];
  expect(event.tags).toContainEqual(messageTokenTags([token])[0]);
});

it.each([
  {},
  [{ kind: "unknown", id: "broken", label: "Broken" }],
  Array(33).fill({ kind: "folder", id: "/f", label: "f" }),
])(
  "keeps saved messages with invalid or oversized chips unsent and unchanged: %j",
  async (tokens) => {
    followUpStorage(scope).save({
      ...message,
      id: "invalid-tokens",
      createdAt: 1,
      tokens: tokens as unknown as NonNullable<FollowUpMessage["tokens"]>,
    });
    const key = `buzz-view.v1:${JSON.stringify([scope, "follow-up:invalid-tokens"])}`;
    const saved = localStorage.getItem(key);
    const restored = fixture();
    await restored.owner.ready.catch(() => {});
    expect(restored.queue.storageError()).toContain("could not be read");
    expect(restored.queue.snapshot()).toEqual([]);
    expect(restored.send).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBe(saved);
  },
);

it("refuses enqueue on save failure and leaves no in-memory-only queued row", async () => {
  const h = fixture();
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("Disk full");
  });
  h.enqueue();
  await expect(h.admission()).rejects.toThrow(
    "Could not save the queued message",
  );
  expect(h.queue.snapshot()).toEqual([]);
  expect(h.send).not.toHaveBeenCalled();
});

it("durably removes a restored row, and retains it if removal fails", async () => {
  const h = fixture();
  const id = h.enqueue();
  await admitted();
  const restarted = fixture();
  const remove = vi
    .spyOn(Storage.prototype, "removeItem")
    .mockImplementation(() => {
      throw new Error("Disk unavailable");
    });
  restarted.queue.remove(id);
  await vi.waitFor(() =>
    expect(restarted.queue.snapshot()[0]?.error).toBe("Disk unavailable"),
  );
  expect(followUpStorage(scope).load()).toHaveLength(1);
  remove.mockRestore();
  restarted.queue.remove(id);
  await vi.waitFor(() => expect(restarted.queue.snapshot()).toEqual([]));
  expect(fixture().queue.snapshot()).toEqual([]);
  expect(restarted.send).not.toHaveBeenCalled();
});

it("revalidates restored recipients and retains the payload on denial", async () => {
  const h = fixture();
  const id = h.enqueue();
  await admitted();
  const restarted = fixture();
  restarted.deny();
  restarted.queue.sendNow(id);
  await vi.waitFor(() =>
    expect(restarted.queue.snapshot()[0]?.error).toContain(
      "no longer a member",
    ),
  );
  expect(restarted.send).not.toHaveBeenCalled();
  expect(followUpStorage(scope).load()).toHaveLength(1);
});

it("checks compaction again after fresh membership validation", async () => {
  const h = fixture();
  const id = h.enqueue();
  await admitted();
  const restarted = fixture();
  restarted.queue.sendNow(id, () => {
    throw new Error("Compacting");
  });
  await vi.waitFor(() =>
    expect(restarted.queue.snapshot()[0]?.error).toBe("Compacting"),
  );
  expect(restarted.refresh).toHaveBeenCalledOnce();
  expect(restarted.send).not.toHaveBeenCalled();
});

it("keeps the queued payload until Outbox durability succeeds and recovers the same event", async () => {
  const h = fixture();
  await h.owner.ready;
  const id = h.enqueue();
  h.save.mockRejectedValue(new Error("Disk full"));
  h.queue.sendNow(id);
  await vi.waitFor(() => expect(h.queue.snapshot()[0]?.error).toBeTruthy());
  expect(followUpStorage(scope).load()).toHaveLength(1);
  expect(h.send).toHaveBeenCalledOnce();
  h.save.mockImplementation(async () => {});
  h.queue.sendNow(id);
  await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
  expect(h.send).toHaveBeenCalledOnce();
  expect(followUpStorage(scope).load()).toEqual([]);
});

it("does not create another message after restart between Outbox save and queue cleanup", async () => {
  const h = fixture();
  await h.owner.ready;
  const id = h.enqueue();
  const remove = vi
    .spyOn(Storage.prototype, "removeItem")
    .mockImplementation(() => {
      throw new Error("Cleanup failed");
    });
  h.queue.sendNow(id);
  await vi.waitFor(() =>
    expect(h.queue.snapshot()[0]?.error).toBe("Cleanup failed"),
  );
  expect(h.send).toHaveBeenCalledOnce();
  remove.mockRestore();
  const restarted = fixture(scope, h.saved());
  restarted.queue.sendNow(id);
  await vi.waitFor(() => expect(restarted.queue.snapshot()).toEqual([]));
  expect(restarted.send).not.toHaveBeenCalled();
  expect(followUpStorage(scope).load()).toEqual([]);
});

it("waits for a recovered unknown receipt before releasing the next resumed row", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  first.enqueue({ ...message, text: "Second" });
  await admitted();
  const event = finalizeEvent(
    {
      kind: 9,
      created_at: 1,
      content: message.text,
      tags: [
        ["h", "chat"],
        ["p", agent],
      ],
    },
    secret,
  );
  followUpStorage(scope).sending(id, true);
  const restarted = fixture(scope, [
    {
      event,
      signed: event,
      recovery: followUpRecovery(id),
      delivery: "unknown",
    },
  ]);
  await restarted.owner.ready;
  restarted.finish();
  restarted.queue.resumeAfter(agent, { original: "chat" });
  restarted.work("original", "done");
  // Wait for recovery, queue cleanup, and the finally-scheduled pump to settle.
  await vi.waitFor(() => expect(followUpStorage(scope).has(id)).toBe(false));
  expect(restarted.queue.snapshot().map((row) => row.text)).toEqual(["Second"]);
  expect(restarted.send).not.toHaveBeenCalled();
  expect(restarted.owner.outbox.snapshot()[0]?.delivery).toBe("unknown");
  restarted.work(event.id, "working");
  expect(restarted.send).not.toHaveBeenCalled();
  restarted.work(event.id, "done");
  await vi.waitFor(() => expect(restarted.queue.snapshot()).toEqual([]));
  expect(restarted.send).toHaveBeenCalledOnce();
  expect(restarted.send.mock.calls[0]?.[1]).toBe("Second");
});

it("serializes competing releases from two windows", async () => {
  const h = fixture();
  const id = h.enqueue();
  await admitted();
  const second = fixture();
  // Both windows hold the row, so the two Sends below do race.
  expect(second.queue.snapshot().map((row) => row.id)).toEqual([id]);
  h.queue.sendNow(id);
  second.queue.sendNow(id);
  await vi.waitFor(() => {
    expect(h.queue.snapshot()).toEqual([]);
    expect(second.queue.snapshot()).toEqual([]);
  });
  expect(h.send.mock.calls.length + second.send.mock.calls.length).toBe(1);
});

it("keeps unreadable storage intact and reports it instead of overwriting", () => {
  const key = `buzz-view.v1:${JSON.stringify([scope, "follow-up:broken"])}`;
  localStorage.setItem(key, "not json");
  const h = fixture();
  expect(h.queue.storageError()).toContain("could not be read");
  expect(() => h.enqueue()).toThrow("could not be read");
  expect(localStorage.getItem(key)).toBe("not json");
});

it("does not republish from a stale window after the sending window fails queue cleanup", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  const stale = fixture();
  await Promise.all([first.owner.ready, stale.owner.ready]);
  const remove = vi
    .spyOn(Storage.prototype, "removeItem")
    .mockImplementation(() => {
      throw new Error("Cleanup failed");
    });
  first.queue.sendNow(id);
  await vi.waitFor(() =>
    expect(first.queue.snapshot()[0]?.error).toBe("Cleanup failed"),
  );
  remove.mockRestore();
  stale.queue.sendNow(id);
  await vi.waitFor(() =>
    expect(stale.queue.snapshot()[0]?.error).toContain("Reload to recover"),
  );
  expect(stale.send).not.toHaveBeenCalled();
  expect(followUpStorage(scope).load()[0]?.sending).toBe(true);
  const refreshed = fixture(scope, first.saved());
  refreshed.queue.sendNow(id);
  await vi.waitFor(() => expect(refreshed.queue.snapshot()).toEqual([]));
  expect(refreshed.send).not.toHaveBeenCalled();
});

it("retains an interrupted handoff with no receipt for explicit inspection, never automatic resend", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  followUpStorage(scope).sending(id, true);
  const restarted = fixture();
  restarted.queue.sendNow(id);
  await vi.waitFor(() =>
    expect(restarted.queue.snapshot()[0]?.error).toContain(
      "check the conversation",
    ),
  );
  expect(restarted.send).not.toHaveBeenCalled();
  expect(restarted.queue.snapshot()[0]?.text).toBe(message.text);
  restarted.queue.remove(id);
  await vi.waitFor(() => expect(followUpStorage(scope).load()).toEqual([]));
});

it("Resume waits for the restarted request, then drains restored rows one turn at a time", async () => {
  const first = fixture();
  first.enqueue();
  await admitted();
  first.enqueue({ ...message, text: "Second" });
  await admitted();
  const restarted = fixture();
  restarted.finish();
  restarted.queue.resumeAfter(agent, { original: "chat" });
  await Promise.resolve();
  expect(restarted.queue.snapshot().every((row) => !row.restored)).toBe(true);
  expect(restarted.send).not.toHaveBeenCalled();
  restarted.work("original", "working");
  expect(restarted.send).not.toHaveBeenCalled();
  restarted.work("original", "done");
  await vi.waitFor(() => expect(restarted.queue.snapshot()).toHaveLength(1));
  expect(restarted.send).toHaveBeenCalledOnce();
  const sentId = restarted.send.mock.results[0]?.value as string;
  restarted.work(sentId, "working");
  expect(restarted.send).toHaveBeenCalledOnce();
  restarted.work(sentId, "done");
  await vi.waitFor(() => expect(restarted.queue.snapshot()).toEqual([]));
  expect(restarted.send).toHaveBeenCalledTimes(2);
});

it("does not let an old observer turn hold the queue after its resumed request completes", async () => {
  const first = fixture();
  first.enqueue();
  await admitted();
  const restarted = fixture();
  restarted.observe("original");
  restarted.queue.resumeAfter(agent, { original: "chat" });
  restarted.work("original", "working");
  expect(restarted.send).not.toHaveBeenCalled();
  restarted.work("original", "done");
  await vi.waitFor(() => expect(restarted.queue.snapshot()).toEqual([]));
  expect(restarted.send).toHaveBeenCalledOnce();
});

it("keeps unrelated restored chats paused and uncertain resumed requests waiting", async () => {
  const first = fixture();
  first.enqueue();
  await admitted();
  const restarted = fixture();
  restarted.finish();
  restarted.queue.resumeAfter(agent, { elsewhere: "other-chat" });
  await Promise.resolve();
  expect(restarted.queue.snapshot()[0]?.restored).toBe(true);
  restarted.queue.resumeAfter(agent, { missing: "chat" });
  restarted.work("unrelated", "done");
  expect(restarted.send).not.toHaveBeenCalled();
  expect(restarted.queue.snapshot()).toHaveLength(1);
});

it("rechecks resumed automatic sends at the final publication boundary", async () => {
  const first = fixture();
  first.enqueue();
  await admitted();
  const restarted = fixture();
  restarted.finish();
  const guard = vi.fn(() => {
    throw new Error("Compacting");
  });
  restarted.queue.resumeAfter(agent, { original: "chat" }, guard);
  restarted.work("original", "done");
  await vi.waitFor(() =>
    expect(restarted.queue.snapshot()[0]?.error).toBe("Compacting"),
  );
  expect(restarted.refresh).toHaveBeenCalledOnce();
  expect(guard).toHaveBeenCalledWith(
    expect.objectContaining({ channelId: "chat", recipients: [agent] }),
  );
  expect(restarted.send).not.toHaveBeenCalled();
  expect(
    followUpStorage(scope).isSending(
      restarted.queue.snapshot()[0]?.id ?? "missing",
    ),
  ).toBe(false);
});

it("waits for every resumed agent in a chat before releasing its first saved message", async () => {
  const first = fixture();
  first.enqueue();
  await admitted();
  const restarted = fixture();
  restarted.finish();
  const otherAgent = "d".repeat(64);
  restarted.queue.resumeAfter(agent, { firstRequest: "chat" });
  restarted.queue.resumeAfter(otherAgent, { secondRequest: "chat" });
  restarted.work("firstRequest", "done");
  restarted.work("secondRequest", "working", otherAgent);
  await Promise.resolve();
  expect(restarted.send).not.toHaveBeenCalled();
  restarted.work("secondRequest", "done", otherAgent);
  await vi.waitFor(() => expect(restarted.queue.snapshot()).toEqual([]));
  expect(restarted.send).toHaveBeenCalledOnce();
});

it("refuses Remove in either window while the Outbox handoff is pending", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  const second = fixture();
  cleanup.push(second.queue.subscribe(() => {}));
  await first.owner.ready;
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  first.save.mockImplementationOnce(() => pending);
  try {
    first.queue.sendNow(id);
    await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce());
    window.dispatchEvent(new StorageEvent("storage"));
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    render(
      createElement(QueuedFollowUps, {
        session: second.session,
        channelId: "chat",
        disabled: false,
        focusComposer() {},
      }),
    );
    expect(
      (
        screen.getByRole("button", {
          name: "Remove queued message",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(screen.getByText("Sending…")).toBeTruthy();
    expect(first.queue.snapshot()[0]?.sending).toBe(true);
    expect(second.queue.snapshot()[0]?.sending).toBe(true);
    first.queue.remove(id);
    second.queue.remove(id);
    await Promise.resolve();
    expect(followUpStorage(scope).has(id)).toBe(true);
    expect(first.queue.snapshot()).toHaveLength(1);
    expect(second.queue.snapshot()).toHaveLength(1);
  } finally {
    finish();
  }
  await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
  expect(first.send).toHaveBeenCalledOnce();
});

it("keeps earlier rows draining when another window removes a later row", async () => {
  const first = fixture();
  const earlier = first.enqueue();
  await admitted();
  const later = first.enqueue({ ...message, text: "Later" });
  await admitted();
  cleanup.push(first.queue.subscribe(() => {}));
  const second = fixture();
  second.queue.remove(later);
  await vi.waitFor(() => expect(followUpStorage(scope).has(later)).toBe(false));
  window.dispatchEvent(new StorageEvent("storage"));
  expect(first.queue.snapshot()).toMatchObject([{ id: earlier }]);
  expect(first.queue.snapshot()[0]?.restored).not.toBe(true);
  first.finish();
  await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce());
});

it("cancels a local queued send while membership validation is pending", async () => {
  const first = fixture();
  const id = first.enqueue();
  const channel = await first.refresh();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  first.refresh.mockImplementationOnce(async () => {
    await held;
    return channel;
  });
  first.refresh.mockClear();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: first.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  first.finish();
  try {
    await vi.waitFor(() => expect(first.refresh).toHaveBeenCalledOnce());
    screen.getByRole("button", { name: "Remove queued message" }).click();
    await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
    expect(followUpStorage(scope).has(id)).toBe(false);
  } finally {
    release();
    // Acquiring the row lock proves the validation/release operation finished.
    await followUpStorage(scope).lock(id, async () => {});
  }
  expect(first.send).not.toHaveBeenCalled();
});

it("pauses newly discovered successors when predecessor storage events are coalesced", async () => {
  const first = fixture();
  const predecessor = first.enqueue();
  await admitted();
  cleanup.push(first.queue.subscribe(() => {}));
  const second = fixture();
  const successor = second.enqueue({ ...message, text: "New successor" });
  await admitted();
  second.queue.remove(predecessor);
  await vi.waitFor(() =>
    expect(followUpStorage(scope).has(predecessor)).toBe(false),
  );
  // This window never observed the successor while its predecessor existed.
  window.dispatchEvent(new StorageEvent("storage"));
  expect(first.queue.snapshot()).toMatchObject([
    {
      id: successor,
      restored: true,
      resumeCancelled: true,
      predecessorRemoved: true,
    },
  ]);
  first.queue.resumeAfter(agent, { original: "chat" });
  first.work("original", "done");
  first.finish();
  await followUpStorage(scope).lock(successor, async () => {});
  expect(first.send).not.toHaveBeenCalled();
  expect(first.queue.snapshot()[0]?.restored).toBe(true);
});

it("refuses removal while another window owns the row before setting its sending marker", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  const second = fixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const acquired = new Promise<void>((resolve) => {
    started = resolve;
  });
  const lock = followUpStorage(scope).lock(id, async () => {
    started();
    await held;
  });
  try {
    await acquired;
    expect(followUpStorage(scope).isSending(id)).toBe(false);
    second.queue.remove(id);
    await Promise.resolve();
    expect(followUpStorage(scope).has(id)).toBe(true);
  } finally {
    release();
    await lock;
  }
  second.queue.remove(id);
  await vi.waitFor(() => expect(followUpStorage(scope).has(id)).toBe(false));
});

it("pauses a later row when another window removes its handed-off predecessor", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  const second = fixture();
  cleanup.push(second.queue.subscribe(() => {}));
  second.enqueue({ ...message, text: "Second" });
  second.finish();
  first.queue.sendNow(id);
  await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
  // The second window has no Outbox receipt or activity for the predecessor.
  window.dispatchEvent(new StorageEvent("storage"));
  expect(second.queue.snapshot()).toMatchObject([
    { text: "Second", restored: true },
  ]);
  expect(second.send).not.toHaveBeenCalled();
  second.queue.resumeAfter(agent, { original: "chat" });
  second.work("original", "done");
  expect(second.queue.snapshot()[0]?.restored).toBe(true);
  expect(second.send).not.toHaveBeenCalled();
  second.queue.sendNow(second.queue.snapshot()[0]?.id ?? "missing");
  await vi.waitFor(() => expect(second.send).toHaveBeenCalledOnce());
});

it("defers missing recipients in partial inventory, then drains when choices arrive", async () => {
  fixture().enqueue();
  await admitted();
  const restarted = fixture();
  restarted.choices(false, []);
  restarted.finish();
  restarted.queue.resumeAfter(agent, { original: "chat" });
  restarted.work("original", "done");
  // Drain the current microtask work (including membership validation and release).
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(restarted.queue.snapshot()[0]?.error).toBeUndefined();
  expect(restarted.send).not.toHaveBeenCalled();
  restarted.choices(true, [agent]);
  await vi.waitFor(() => expect(restarted.queue.snapshot()).toEqual([]));
  expect(restarted.send).toHaveBeenCalledOnce();
});

it("retains an availability error once inventory confirms a missing recipient", async () => {
  fixture().enqueue();
  await admitted();
  const restarted = fixture();
  restarted.choices(false, []);
  restarted.finish();
  restarted.queue.resumeAfter(agent, { original: "chat" });
  restarted.work("original", "done");
  restarted.choices(true, []);
  await vi.waitFor(() =>
    expect(restarted.queue.snapshot()[0]?.error).toContain(
      "no longer available",
    ),
  );
  expect(restarted.send).not.toHaveBeenCalled();
});

it("pauses forgotten resumes without discarding another agent's barrier", async () => {
  fixture().enqueue();
  await admitted();
  const restarted = fixture();
  restarted.finish();
  const other = "d".repeat(64);
  restarted.queue.resumeAfter(agent, { missing: "chat" });
  restarted.queue.resumeAfter(other, { retained: "chat" });
  restarted.queue.pauseAfter(agent, { missing: "chat" });
  expect(restarted.queue.snapshot()[0]?.restored).toBe(true);
  expect(restarted.send).not.toHaveBeenCalled();
  // Another runner arming this same chat must not undo an abandonment pause.
  restarted.queue.resumeAfter(agent, { newer: "chat" });
  restarted.work("newer", "done");
  await Promise.resolve();
  expect(restarted.send).not.toHaveBeenCalled();
  expect(restarted.queue.snapshot()[0]?.restored).toBe(true);
  restarted.queue.remove(restarted.queue.snapshot()[0]?.id ?? "missing");
  restarted.enqueue({ ...message, text: "New follow-up" });
  await admitted();
  expect(restarted.send).not.toHaveBeenCalled();
  restarted.work("retained", "done", other);
  await vi.waitFor(() => expect(restarted.queue.snapshot()).toEqual([]));
});

it("lets the user remove an abandoned sending marker without trying Send first", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  followUpStorage(scope).sending(id, true);
  const restarted = fixture();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: restarted.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  const remove = screen.getByRole("button", {
    name: "Remove queued message",
  }) as HTMLButtonElement;
  await vi.waitFor(() => expect(remove.disabled).toBe(false));
  remove.click();
  await vi.waitFor(() => expect(followUpStorage(scope).has(id)).toBe(false));
  expect(restarted.send).not.toHaveBeenCalled();
});

it("retains a manual Send through partial discovery even while another turn works", async () => {
  const id = fixture().enqueue();
  await admitted();
  const restarted = fixture();
  restarted.choices(false, []);
  const guard = vi.fn();
  restarted.queue.sendNow(id, guard);
  // The chat lock surrounds the release, including its row-lock acquisition.
  await followUpStorage(scope).lockChat("chat", async () => {});
  expect(restarted.send).not.toHaveBeenCalled();
  expect(guard).not.toHaveBeenCalled();
  restarted.choices(true, [agent]);
  await vi.waitFor(() => expect(restarted.queue.snapshot()).toEqual([]));
  expect(restarted.send).toHaveBeenCalledOnce();
  expect(guard).toHaveBeenCalledOnce();
});

it("cancels a deferred manual Send when its row is removed", async () => {
  const id = fixture().enqueue();
  await admitted();
  const restarted = fixture();
  restarted.choices(false, []);
  restarted.queue.sendNow(id);
  await releasesSettled(scope);
  restarted.queue.remove(id);
  restarted.choices(true, [agent]);
  await followUpStorage(scope).lockChat("chat", async () => {});
  expect(restarted.queue.snapshot()).toEqual([]);
  expect(restarted.send).not.toHaveBeenCalled();
});

it("never sends a row removed while its release is in flight", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  await first.owner.ready;
  let reached!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const outbox = { ...first.owner.outbox };
  vi.spyOn(outbox, "recovery").mockImplementation(async () => {
    reached();
    await gate;
    return undefined;
  });
  Object.assign(first.session, { outbox });
  // The agent finishes: the release holds the chat and row locks, then waits
  // on the outbox before its final checks.
  first.finish();
  await inFlight;
  first.queue.remove(id);
  open();
  await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
  await releasesSettled(scope);
  expect(first.send).not.toHaveBeenCalled();
  expect(followUpStorage(scope).has(id)).toBe(false);
  // A later restore from storage does not bring it back or send it.
  window.dispatchEvent(new StorageEvent("storage"));
  await releasesSettled(scope);
  expect(first.queue.snapshot()).toEqual([]);
  expect(first.send).not.toHaveBeenCalled();
});

it("removes a row once another holder of its lock lets go, and never sends it", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const holder = followUpStorage(scope).lock(id, () => gate);
  first.queue.remove(id);
  await new Promise((resolve) => setTimeout(resolve, 0));
  // Remove waits for the holder instead of being dropped.
  expect(first.queue.snapshot().map((row) => row.id)).toEqual([id]);
  open();
  await holder;
  await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
  expect(followUpStorage(scope).has(id)).toBe(false);
  first.finish();
  await releasesSettled(scope);
  expect(first.send).not.toHaveBeenCalled();
});

/** A full store: a write to a key that holds nothing yet throws. */
function failNewKeys(only?: string) {
  const write = Storage.prototype.setItem;
  return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if ((!only || key.includes(only)) && this.getItem(key) === null)
      throw new DOMException(
        "The quota has been exceeded.",
        "QuotaExceededError",
      );
    return write.call(this, key, value);
  });
}

it("removes a queued row when storage is too full to save the Remove request", async () => {
  const h = fixture(scope, [], true, true);
  await h.owner.ready;
  const id = h.enqueue({ ...message, text: "queued" });
  await admitted();
  expect(followUpStorage(scope).has(id)).toBe(true);
  const full = failNewKeys();
  try {
    h.queue.remove(id);
    await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
    await releasesSettled(scope);
  } finally {
    full.mockRestore();
  }
  expect(followUpStorage(scope).has(id)).toBe(false);
  expect(h.queue.snapshot()).toEqual([]);
  expect(h.queue.notices().get("chat")).toBeUndefined();
  h.finish();
  await releasesSettled(scope);
  expect(h.send).not.toHaveBeenCalled();
});

it("still drops a row another window asked to remove when storage cannot save the honored record", async () => {
  const h = fixture();
  const id = h.enqueue();
  await admitted();
  // Another window saved its Remove; this window's release reads it at its
  // final guard, and storage is too full to record that it honored it.
  followUpStorage(scope).requestRemoval(id);
  const full = failNewKeys("follow-up-honored");
  try {
    h.finish();
    await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
    await releasesSettled(scope);
  } finally {
    full.mockRestore();
  }
  expect(followUpStorage(scope).has(id)).toBe(false);
  expect(followUpStorage(scope).removalRequested(id)).toBe(false);
  expect(h.send).not.toHaveBeenCalled();
});

it("keeps a row removed while its admission waits for the chat lock gone", async () => {
  const first = fixture();
  let release!: () => void;
  let held!: () => void;
  const holding = new Promise<void>((resolve) => {
    held = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = followUpStorage(scope).lockChat("chat", async () => {
    held();
    await gate;
  });
  await holding;
  const id = first.enqueue();
  expect(first.queue.snapshot().map((row) => row.id)).toEqual([id]);
  first.queue.remove(id);
  await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
  release();
  await holder;
  await admitted();
  // The admission finds the row gone and saves nothing.
  expect(followUpStorage(scope).has(id)).toBe(false);
  window.dispatchEvent(new StorageEvent("storage"));
  await releasesSettled(scope);
  expect(first.queue.snapshot()).toEqual([]);
  first.finish();
  await releasesSettled(scope);
  expect(first.send).not.toHaveBeenCalled();
});

it("unlocks Remove in an already-open window after the sending window abandons its handoff", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  const second = fixture();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: second.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  const remove = screen.getByRole("button", {
    name: "Remove queued message",
  }) as HTMLButtonElement;
  await first.owner.ready;
  let fail!: (error: Error) => void;
  const pending = new Promise<void>((_resolve, reject) => {
    fail = reject;
  });
  first.save.mockImplementation(() => pending);
  try {
    first.queue.sendNow(id);
    await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce());
    window.dispatchEvent(new StorageEvent("storage"));
    await vi.waitFor(() => expect(remove.disabled).toBe(true));
  } finally {
    fail(new Error("Outbox unavailable"));
  }
  // No storage event or remount follows the lock release.
  await vi.waitFor(() => expect(first.queue.snapshot()[0]?.error).toBeTruthy());
  await vi.waitFor(() => expect(remove.disabled).toBe(false));
  expect(followUpStorage(scope).isSending(id)).toBe(true);
  const next = second.enqueue();
  await admitted();
  await followUpStorage(scope).lock(id, async () => {});
  await vi.waitFor(() => expect(remove.disabled).toBe(false));
  expect(followUpStorage(scope).isSending(id)).toBe(true);
  remove.click();
  await vi.waitFor(() =>
    expect(second.queue.snapshot().map((entry) => entry.id)).toEqual([next]),
  );
  expect(second.send).not.toHaveBeenCalled();
});

it.each([false, true])(
  "preserves in-flight cleanup and errors when a resume is abandoned (failure: %s)",
  async (failure) => {
    const id = fixture().enqueue();
    await admitted();
    const restarted = fixture();
    restarted.queue.resumeAfter(agent, { missing: "chat" });
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const pending = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const outbox = { ...restarted.owner.outbox };
    const recover = vi
      .spyOn(outbox, "recover")
      .mockImplementationOnce((_id, _recovery, consume) =>
        pending.then(() => {
          consume?.();
        }),
      );
    Object.assign(restarted.session, { outbox });
    try {
      restarted.queue.sendNow(id);
      await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
      restarted.queue.pauseAfter(agent, { missing: "chat" });
      expect(restarted.queue.snapshot()[0]?.restored).toBe(true);
    } finally {
      if (failure) fail(new Error("Recovery failed"));
      else finish();
    }
    if (failure) {
      await vi.waitFor(() =>
        expect(restarted.queue.snapshot()[0]?.error).toBe("Recovery failed"),
      );
      expect(restarted.queue.snapshot()[0]?.sending).toBe(true);
    } else {
      await vi.waitFor(() => expect(restarted.queue.snapshot()).toEqual([]));
      expect(followUpStorage(scope).has(id)).toBe(false);
    }
    expect(restarted.send).toHaveBeenCalledOnce();
  },
);

it.each([false, true])(
  "respects a pause during membership validation except for explicit Send (manual: %s)",
  async (manual) => {
    const id = fixture().enqueue();
    await admitted();
    const restarted = fixture();
    const channel = await restarted.refresh();
    restarted.refresh.mockClear();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    restarted.refresh.mockImplementationOnce(async () => {
      await pending;
      return channel;
    });
    restarted.finish();
    restarted.queue.resumeAfter(agent, { original: "chat" });
    try {
      if (manual) restarted.queue.sendNow(id);
      else restarted.work("original", "done");
      await vi.waitFor(() => expect(restarted.refresh).toHaveBeenCalledOnce());
      restarted.queue.pauseAfter(agent, { original: "chat" });
    } finally {
      finish();
    }
    await releasesSettled(scope);
    await followUpStorage(scope).lock(id, async () => {});
    if (manual) {
      expect(restarted.send).toHaveBeenCalledOnce();
      expect(restarted.queue.snapshot()).toEqual([]);
    } else {
      expect(restarted.send).not.toHaveBeenCalled();
      expect(restarted.queue.snapshot()[0]?.restored).toBe(true);
    }
  },
);

it.each(["loading", "error"])(
  "keeps resumed saved rows when the empty roster is %s",
  async (status) => {
    const id = fixture().enqueue();
    await admitted();
    await admitted();
    const h = fixture();
    h.roster(status, false);
    h.queue.resumeAfter(agent, { original: "chat" });
    h.roster(status, false);
    await followUpStorage(scope).lock(id, async () => {});
    expect(h.queue.snapshot().map((row) => row.id)).toEqual([id]);
    expect(followUpStorage(scope).has(id)).toBe(true);
    expect(h.send).not.toHaveBeenCalled();
    h.roster("ready", true);
    h.work("original", "done");
    h.finish();
    await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
    expect(h.send).toHaveBeenCalledOnce();
  },
);

it.each([
  "accepted",
  "failed",
  "storage-error",
  "storage-error-remove",
  "other-handoff",
  "claim-only",
  "newer-event",
  "newer-receipt",
])(
  "keeps Remove fenced after recovery failure until delivery or failed dismissal (%s)",
  async (mode) => {
    const failed = mode !== "accepted";
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const h = fixture();
    await h.owner.ready;
    const id = h.enqueue();
    await admitted();
    await admitted();
    let release!: () => void;
    h.holdSigning(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    if (failed)
      h.publish.mockRejectedValue(new PublishRejected("Publish refused"));
    h.save
      .mockImplementationOnce(async () => {})
      .mockRejectedValueOnce(new Error("Recovery disk failure"));
    render(
      createElement(QueuedFollowUps, {
        session: h.session,
        channelId: "chat",
        disabled: false,
        focusComposer() {},
      }),
    );
    try {
      h.queue.sendNow(id);
      await vi.waitFor(() =>
        expect(h.queue.snapshot()[0]?.error).toBe("Recovery disk failure"),
      );
      await followUpStorage(scope).lock(id, async () => {});
      expect(
        (
          screen.getByRole("button", {
            name: "Remove queued message",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
      h.queue.remove(id);
      await followUpStorage(scope).lock(id, async () => {});
      expect(followUpStorage(scope).has(id)).toBe(true);
      // Restoring the row must not clear known Outbox ownership either.
      window.dispatchEvent(new StorageEvent("storage"));
      await followUpStorage(scope).lock(id, async () => {});
      expect(h.queue.snapshot()[0]?.sending).toBe(true);
    } finally {
      release();
    }
    await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
    if (failed) {
      await vi.waitFor(() =>
        expect(h.owner.outbox.snapshot()[0]?.delivery).toBe("failed"),
      );
      const storage = followUpStorage(scope);
      if (mode === "other-handoff")
        storage.claim("chat", {
          id: "other-row",
          message: "other-event",
          recipients: [agent],
        });
      if (mode === "claim-only")
        storage.claim("chat", { id, recipients: [agent] });
      if (mode === "newer-event")
        storage.claim("chat", {
          id,
          message: "newer-event",
          recipients: [agent],
        });
      if (mode === "newer-receipt") {
        const receipt = h.owner.outbox.snapshot()[0];
        if (!receipt) throw new Error("Missing failed receipt");
        storage.retire("chat");
        Object.assign(h.session, {
          outbox: {
            ...h.owner.outbox,
            recovery: async () => ({
              ...receipt,
              event: { ...receipt.event, id: "f".repeat(64) },
            }),
          },
        });
      }
      const setItem = Storage.prototype.setItem;
      let rejectCleanup = mode.startsWith("storage-error");
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        key,
        value,
      ) {
        if (rejectCleanup && key.includes(`follow-up:${id}`))
          throw new Error("Cleanup disk failure");
        setItem.call(this, key, value);
      });
      await h.owner.outbox.dismiss(
        h.owner.outbox.snapshot()[0]?.event.id ?? "missing",
      );
      await followUpStorage(scope).lockChat("chat", async () => {});
      if (mode === "newer-receipt") {
        expect(storage.isSending(id)).toBe(true);
        expect(h.queue.snapshot()[0]).toMatchObject({
          sending: true,
          deliveryId: "f".repeat(64),
        });
        return;
      }
      if (mode === "newer-event") {
        expect(storage.isSending(id)).toBe(true);
        expect(h.queue.snapshot()[0]?.sending).toBe(true);
        expect(storage.handoff("chat")?.message).toBe("newer-event");
        return;
      }
      if (mode.startsWith("storage-error")) {
        expect(storage.isSending(id)).toBe(true);
        expect(h.queue.snapshot()[0]?.error).toBe(
          "Could not save queued message delivery. Try again.",
        );
        expect(h.queue.snapshot()[0]?.sending).toBe(false);
        await vi.waitFor(() =>
          expect(
            (
              screen.getByRole("button", {
                name: "Remove queued message",
              }) as HTMLButtonElement
            ).disabled,
          ).toBe(false),
        );
        expect(
          screen.getByText(
            "Could not save queued message delivery. Try again.",
          ),
        ).not.toBeNull();
        window.dispatchEvent(new StorageEvent("storage"));
        await storage.lock(id, async () => {});
        expect(h.queue.snapshot()[0]?.sending).toBe(false);
        rejectCleanup = false;
        h.publish.mockResolvedValue(undefined);
        if (mode === "storage-error-remove") {
          h.enqueue({ ...message, text: "Successor" });
          await admitted();
          await admitted();
          h.finish();
          h.queue.remove(id);
        } else h.queue.sendNow(id);
        await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
        expect(h.send).toHaveBeenCalledTimes(2);
        return;
      }
      if (mode === "other-handoff")
        expect(storage.handoff("chat")).toMatchObject({
          id: "other-row",
          message: "other-event",
        });
      expect(
        (
          screen.getByRole("button", {
            name: "Remove queued message",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
      expect(followUpStorage(scope).isSending(id)).toBe(false);
      window.dispatchEvent(new StorageEvent("storage"));
      await followUpStorage(scope).lock(id, async () => {});
      expect(h.queue.snapshot()[0]?.sending).toBe(false);
      h.publish.mockResolvedValue(undefined);
      h.queue.sendNow(id);
    } else h.queue.sendNow(id);
    await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
    expect(h.send).toHaveBeenCalledTimes(failed ? 2 : 1);
  },
);

it("abandoning a gated resumed reread pauses only its saved rows, not fresh submissions", async () => {
  const id = fixture().enqueue();
  await admitted();
  await admitted();
  await admitted();
  const h = fixture();
  h.finish();
  h.queue.resumeAfter(agent, { original: "chat" });
  let finishRead!: () => void;
  const read = new Promise<void>((resolve) => {
    finishRead = resolve;
  });
  const abandoned = read.then(() =>
    h.queue.pauseAfter(agent, { original: "chat" }),
  );
  const fresh = h.enqueue({ ...message, text: "Fresh follow-up" });
  await admitted();
  await admitted();
  await admitted();
  finishRead();
  await abandoned;
  expect(h.queue.snapshot().find((row) => row.id === id)?.restored).toBe(true);
  expect(h.queue.snapshot().find((row) => row.id === fresh)?.restored).not.toBe(
    true,
  );
  h.queue.remove(id);
  await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.send.mock.calls[0]?.[1]).toBe("Fresh follow-up");
});

it.each(["together", "after handoff", "later row first"])(
  "coordinates distinct automatic rows with delayed storage notifications (%s)",
  async (order) => {
    const first = fixture();
    const firstId = first.enqueue({ ...message, text: "First" });
    await admitted();
    const savedFirst = followUpStorage(scope).load()[0];
    if (!savedFirst) throw new Error("Missing first row");
    // Model two windows reading before either sees the other's save. No storage
    // event is delivered; both records are durable before the turn completes.
    followUpStorage(scope).remove(firstId);
    const second = fixture();
    const secondId = second.enqueue({ ...message, text: "Second" });
    await admitted();
    followUpStorage(scope).save({
      ...savedFirst,
      createdAt: savedFirst.createdAt - 1,
    });
    expect(first.queue.snapshot().map((row) => row.id)).toEqual([firstId]);
    expect(second.queue.snapshot().map((row) => row.id)).toEqual([secondId]);
    if (order === "later row first") second.finish();
    first.finish();
    if (order === "after handoff")
      await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
    if (order !== "later row first") second.finish();
    await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
    await releasesSettled(scope);
    await followUpStorage(scope).lock(secondId, async () => {});
    expect(first.send).toHaveBeenCalledOnce();
    expect(second.send).not.toHaveBeenCalled();
    expect(followUpStorage(scope).has(secondId)).toBe(true);
    expect(second.queue.snapshot()[0]?.restored).toBe(true);
    second.queue.sendNow(secondId);
    await vi.waitFor(() => expect(second.queue.snapshot()).toEqual([]));
    expect(second.send).toHaveBeenCalledOnce();
  },
);

it("resumes the saved successor after restart during a handed-off turn", async () => {
  const first = fixture();
  first.enqueue({ ...message, text: "First" });
  await admitted();
  const secondId = first.enqueue({ ...message, text: "Second" });
  await admitted();
  first.finish();
  await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce());
  await vi.waitFor(() =>
    expect(first.queue.snapshot().map((row) => row.id)).toEqual([secondId]),
  );
  const event = first.send.mock.results[0]?.value as string;
  first.owner.dispose();
  const restarted = fixture();
  restarted.finish();
  restarted.queue.resumeAfter(agent, { [event]: "chat" });
  restarted.work(event, "done");
  await vi.waitFor(() => expect(restarted.queue.snapshot()).toEqual([]));
  expect(restarted.send.mock.calls[0]?.[1]).toBe("Second");
});

it("keeps completed handoffs from blocking a fresh queue after restart", async () => {
  const first = fixture();
  first.enqueue();
  first.finish();
  await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
  const event = first.send.mock.results[0]?.value as string;
  first.work(event, "done");
  await followUpStorage(scope).lockChat("chat", async () => {});
  expect(followUpStorage(scope).handoff("chat")?.complete).toBe(true);
  first.owner.dispose();
  const restarted = fixture();
  restarted.enqueue({ ...message, text: "New turn follow-up" });
  restarted.finish();
  await vi.waitFor(() => expect(restarted.queue.snapshot()).toEqual([]));
  expect(restarted.send).toHaveBeenCalledOnce();
});

it("does not publish when the shared handoff claim cannot be saved", async () => {
  const h = fixture();
  const id = h.enqueue();
  const set = Storage.prototype.setItem;
  const failing = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key, value) {
      if (key.includes("follow-up-handoff:")) throw new Error("Disk full");
      set.call(this, key, value);
    });
  h.finish();
  await vi.waitFor(() =>
    expect(h.queue.snapshot()[0]?.error).toContain(
      "Could not save queued message ordering",
    ),
  );
  expect(h.send).not.toHaveBeenCalled();
  expect(followUpStorage(scope).has(id)).toBe(true);
  failing.mockRestore();
  h.queue.sendNow(id);
  await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
  expect(h.send).toHaveBeenCalledOnce();
});

it("repairs a failed event claim before recovering the receipt and restarting", async () => {
  const h = fixture();
  const id = h.enqueue({ ...message, text: "First" });
  h.enqueue({ ...message, text: "Second" });
  const set = Storage.prototype.setItem;
  const failing = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key, value) {
      if (key.includes("follow-up-handoff:") && JSON.parse(value).message)
        throw new Error("Event claim failed");
      set.call(this, key, value);
    });
  h.finish();
  await vi.waitFor(() =>
    expect(h.queue.snapshot()[0]?.error).toContain(
      "Could not save queued message ordering",
    ),
  );
  expect(h.send).toHaveBeenCalledOnce();
  failing.mockRestore();
  h.queue.sendNow(id);
  await vi.waitFor(() => expect(followUpStorage(scope).has(id)).toBe(false));
  const event = h.send.mock.results[0]?.value as string;
  expect(followUpStorage(scope).handoff("chat")?.message).toBe(event);
  h.owner.dispose();
  const restarted = fixture();
  restarted.finish();
  restarted.queue.resumeAfter(agent, { [event]: "chat" });
  restarted.work(event, "done");
  await vi.waitFor(() => expect(restarted.queue.snapshot()).toEqual([]));
  expect(restarted.send.mock.calls[0]?.[1]).toBe("Second");
});

it("settles a claim when publication fails synchronously before handoff", async () => {
  const h = fixture();
  const id = h.enqueue();
  h.send.mockImplementationOnce(() => {
    throw new Error("Publish unavailable");
  });
  h.finish();
  await vi.waitFor(() =>
    expect(h.queue.snapshot()[0]?.error).toBe("Publish unavailable"),
  );
  await followUpStorage(scope).lockChat("chat", async () => {});
  expect(followUpStorage(scope).handoff("chat")?.complete).toBe(true);
  h.queue.remove(id);
  await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
  const next = fixture();
  next.enqueue({ ...message, text: "Fresh" });
  next.finish();
  await vi.waitFor(() => expect(next.queue.snapshot()).toEqual([]));
  expect(next.send).toHaveBeenCalledOnce();
});

it("settles a newer completed handoff after an older completion write waits for its lock", async () => {
  const h = fixture();
  h.enqueue({ ...message, text: "First" });
  const next = h.enqueue({ ...message, text: "Second" });
  h.finish();
  await vi.waitFor(() =>
    expect(h.queue.snapshot().map((row) => row.id)).toEqual([next]),
  );
  const firstEvent = h.send.mock.results[0]?.value as string;
  const channel = await h.refresh();
  let releaseMembership!: () => void;
  const membership = new Promise<void>((resolve) => {
    releaseMembership = resolve;
  });
  h.refresh.mockImplementationOnce(async () => {
    await membership;
    return channel;
  });
  let releaseRecovery!: () => void;
  const recovery = new Promise<void>((resolve) => {
    releaseRecovery = resolve;
  });
  const recover = vi.fn(
    async (...args: Parameters<typeof h.owner.outbox.recover>) => {
      await h.owner.outbox.recover(...args);
      await recovery;
    },
  );
  Object.assign(h.session, { outbox: { ...h.owner.outbox, recover } });
  h.refresh.mockClear();
  try {
    h.queue.sendNow(next);
    await vi.waitFor(() => expect(h.refresh).toHaveBeenCalledOnce());
    h.work(firstEvent, "done");
    releaseMembership();
    await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
    const secondEvent = h.send.mock.results[1]?.value as string;
    h.work(secondEvent, "done");
  } finally {
    releaseMembership();
    releaseRecovery();
  }
  await vi.waitFor(() =>
    expect(followUpStorage(scope).handoff("chat")).toMatchObject({
      id: next,
      complete: true,
    }),
  );
});

it("removes a manual send while another row holds the chat lock", async () => {
  const h = fixture();
  const first = h.enqueue({ ...message, text: "First" });
  const second = h.enqueue({ ...message, text: "Second" });
  const channel = await h.refresh();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.refresh.mockImplementationOnce(async () => {
    await gate;
    return channel;
  });
  h.refresh.mockClear();
  const locks = vi.spyOn(navigator.locks, "request");
  // Recipient checks run before the chat lock, so model another row holding
  // it directly. The first row is still checking its recipients; the second
  // waits on the held lock.
  const held = followUpStorage(scope).lockChat("chat", () => gate);
  try {
    h.queue.sendNow(first);
    await vi.waitFor(() => expect(h.refresh).toHaveBeenCalledOnce());
    h.queue.sendNow(second);
    await vi.waitFor(() =>
      expect(
        locks.mock.calls.filter(([name]) =>
          name.startsWith("buzz-follow-up-chat:"),
        ),
      ).toHaveLength(2),
    );
    h.queue.remove(second);
    await vi.waitFor(() =>
      expect(followUpStorage(scope).has(second)).toBe(false),
    );
  } finally {
    release();
    await held;
    await releasesSettled(scope);
    await followUpStorage(scope).lock(second, async () => {});
  }
  await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.send.mock.calls[0]?.[1]).toBe("First");
});

it("sends a manual send once its chat lock frees, even if a notification starts a failing recheck while it waits", async () => {
  const h = fixture();
  const id = h.enqueue({ ...message, text: "Send me" });
  await admitted();
  h.refresh.mockClear();
  const locks = vi.spyOn(navigator.locks, "request");
  const gate = deferredVoid();
  // Another window holds the chat lock, so this window's validated release
  // waits for it.
  const held = followUpStorage(scope).lockChat("chat", () => gate.promise);
  h.queue.sendNow(id);
  await vi.waitFor(() => {
    expect(h.refresh).toHaveBeenCalledOnce();
    expect(
      locks.mock.calls.filter(([name]) =>
        name.startsWith("buzz-follow-up-chat:"),
      ),
    ).toHaveLength(2);
  });
  // The agent's activity changes while the first release waits. Any redundant
  // recheck it starts fails, which must not cancel the waiting send.
  h.refresh.mockRejectedValue(new Error("Membership unavailable."));
  h.work("someone-else", "working");
  h.choices(true, [agent]);
  gate.resolve();
  await held;
  await releasesSettled(scope);
  await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
  expect(h.send.mock.calls[0]?.[1]).toBe("Send me");
});

it("renders the automatic predecessor pause without another store update", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const h = fixture();
  await h.owner.ready;
  const id = h.enqueue();
  followUpStorage(scope).claim("chat", {
    id: "other-row",
    message: "other-message",
    recipients: [agent],
  });
  render(
    createElement(QueuedFollowUps, {
      session: h.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  h.finish();
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Another window may be handling an earlier queued message",
  );
  await followUpStorage(scope).lock(id, async () => {});
  expect(h.send).not.toHaveBeenCalled();
});

it("settles a resumed handoff without a saved successor before reopening", async () => {
  const event = "e".repeat(64);
  followUpStorage(scope).claim("chat", {
    id: "sent-row",
    message: event,
    recipients: [agent],
  });
  const h = fixture();
  // The old observer's replayed completion cannot finish the resumed request.
  h.observe(event);
  h.finish();
  h.queue.resumeAfter(agent, { [event]: "chat" });
  await Promise.resolve();
  await followUpStorage(scope).lockChat("chat", async () => {});
  expect(followUpStorage(scope).handoff("chat")?.complete).not.toBe(true);
  h.work(event, "done");
  await vi.waitFor(() =>
    expect(followUpStorage(scope).handoff("chat")?.complete).toBe(true),
  );
  h.owner.dispose();
  // A later session has no local or observer evidence for the old event.
  const reopened = fixture();
  reopened.enqueue({ ...message, text: "Fresh follow-up" });
  reopened.finish();
  await vi.waitFor(() => expect(reopened.queue.snapshot()).toEqual([]));
  expect(reopened.send).toHaveBeenCalledOnce();
});

it.each(["abandoned", "removed", "revoked"])(
  "retires resumed handoff tracking without a successor when %s",
  async (reason) => {
    const event = "e".repeat(64);
    followUpStorage(scope).claim("chat", {
      id: "sent-row",
      message: event,
      recipients: [agent],
    });
    const h = fixture();
    let removed!: (id: string) => void;
    Object.assign(h.session, {
      channelLifecycle: {
        observeRemoval(listener: (id: string) => void) {
          removed = listener;
          return () => {};
        },
      },
    });
    const deactivate = vi.fn();
    vi.spyOn(h.session.agentActivity, "activate").mockReturnValue(deactivate);
    h.finish();
    h.queue.resumeAfter(agent, { [event]: "chat" });
    await Promise.resolve();
    expect(deactivate).not.toHaveBeenCalled();
    if (reason === "abandoned") h.queue.pauseAfter(agent, { [event]: "chat" });
    else if (reason === "removed") removed("chat");
    else h.roster("ready", false);
    expect(deactivate).toHaveBeenCalledOnce();
    await followUpStorage(scope).lockChat("chat", async () => {});
    expect(followUpStorage(scope).handoff("chat")?.complete).not.toBe(true);
  },
);

it("keeps a restored mixed resume cohort paused when an unarmed request is abandoned", async () => {
  const other = "d".repeat(64);
  fixture().enqueue({ ...message, recipients: [agent, other] });
  await admitted();
  const h = fixture();
  h.choices(true, [agent, other]);
  h.finish();
  h.queue.resumeAfter(agent, { original: "chat" });
  h.queue.pauseAfter(other, { unsupported: "chat" });
  h.work("original", "done");
  await followUpStorage(scope).lockChat("chat", async () => {});
  expect(h.queue.snapshot()[0]?.restored).toBe(true);
  expect(h.send).not.toHaveBeenCalled();
});

it.each(["liveness", "owner"])(
  "keeps a restored mixed resume cohort paused when abandonment races the %s check",
  async (check) => {
    const other = "d".repeat(64);
    fixture().enqueue({ ...message, recipients: [agent, other] });
    await admitted();
    const h = fixture();
    await h.owner.ready;
    h.choices(true, [agent, other]);
    h.refresh.mockResolvedValue({
      ...(await h.refresh()),
      members: [viewer, agent, other],
    });
    h.finish();
    const storage = followUpStorage(scope);
    storage.claim("chat", {
      id: "earlier-row",
      message: "earlier-request",
      recipients: [agent],
      owner: "buzz-follow-up-window:closed",
    });
    let reached!: () => void;
    const checking = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (check === "liveness") {
      vi.spyOn(navigator.locks, "query").mockImplementation(async () => {
        reached();
        await gate;
        return { held: [], pending: [] };
      });
    } else {
      const request = navigator.locks.request.bind(navigator.locks);
      vi.spyOn(navigator.locks, "request").mockImplementation((...args) => {
        if (args[0].startsWith("buzz-follow-up-window:")) {
          reached();
          return gate.then(() => request(...args));
        }
        return request(...args);
      });
    }
    h.queue.resumeAfter(agent, { original: "chat" });
    h.work("original", "done");
    try {
      await checking;
      h.queue.pauseAfter(other, { unsupported: "chat" });
      expect(h.queue.snapshot()[0]?.restored).toBe(true);
    } finally {
      release();
      await storage.lockChat("chat", async () => {});
    }
    expect(h.queue.snapshot()[0]?.restored).toBe(true);
    expect(h.send).not.toHaveBeenCalled();
  },
);

it.each(["completion", "activity"])(
  "keeps a successor automatic when predecessor %s precedes removal",
  async (evidence) => {
    const first = fixture();
    const id = first.enqueue();
    await admitted();
    const second = fixture();
    cleanup.push(second.queue.subscribe(() => {}));
    second.enqueue({ ...message, text: "Second" });
    // Hold the second window busy until it receives the removal notification.
    first.queue.sendNow(id);
    await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
    const event = first.send.mock.results[0]?.value as string;
    if (evidence === "completion") {
      first.work(event, "done");
      await followUpStorage(scope).lockChat("chat", async () => {});
    } else second.work(event, "done");
    window.dispatchEvent(new StorageEvent("storage"));
    expect(second.queue.snapshot()[0]?.restored).not.toBe(true);
    second.finish();
    await vi.waitFor(() => expect(second.send).toHaveBeenCalledOnce());
  },
);

it.each(["completion", "activity"])(
  "pauses successors when %s belongs to an older handoff",
  async (evidence) => {
    const first = fixture();
    const completed = first.enqueue({ ...message, text: "A" });
    await admitted();
    first.queue.sendNow(completed);
    await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
    const event = first.send.mock.results[0]?.value as string;
    if (evidence === "completion") {
      first.work(event, "done");
      await followUpStorage(scope).lockChat("chat", async () => {});
    }
    const observer = fixture();
    cleanup.push(observer.queue.subscribe(() => {}));
    if (evidence === "activity") observer.work(event, "done");
    const predecessor = observer.enqueue({ ...message, text: "B" });
    await admitted();
    const successor = observer.enqueue({ ...message, text: "C" });
    await admitted();
    const remover = fixture();
    remover.queue.remove(predecessor);
    await vi.waitFor(() =>
      expect(followUpStorage(scope).has(predecessor)).toBe(false),
    );
    window.dispatchEvent(new StorageEvent("storage"));
    expect(observer.queue.snapshot()).toMatchObject([
      { id: successor, restored: true, predecessorRemoved: true },
    ]);
    observer.finish();
    await followUpStorage(scope).lock(successor, async () => {});
    expect(observer.send).not.toHaveBeenCalled();
    observer.queue.sendNow(successor);
    await vi.waitFor(() => expect(observer.send).toHaveBeenCalledOnce());
  },
);

it("requires completion for every coalesced removed predecessor", async () => {
  const observer = fixture();
  cleanup.push(observer.queue.subscribe(() => {}));
  const unknown = observer.enqueue({ ...message, text: "B" });
  await admitted();
  await admitted();
  const completed = observer.enqueue({ ...message, text: "C" });
  await admitted();
  await admitted();
  const successor = observer.enqueue({ ...message, text: "D" });
  await admitted();
  await admitted();
  const storage = followUpStorage(scope);
  storage.claim("chat", { id: completed, recipients: [agent], complete: true });
  storage.remove(unknown);
  storage.remove(completed);
  window.dispatchEvent(new StorageEvent("storage"));
  expect(observer.queue.snapshot()).toMatchObject([
    { id: successor, restored: true, predecessorRemoved: true },
  ]);
  observer.finish();
  await storage.lock(successor, async () => {});
  expect(observer.send).not.toHaveBeenCalled();
});

it.each([false, true])(
  "drains fresh rows after an interrupted handoff is abandoned (resumed: %s)",
  async (resumed) => {
    const event = "e".repeat(64);
    followUpStorage(scope).claim("chat", {
      id: "old",
      message: event,
      recipients: [agent],
    });
    const h = fixture();
    if (resumed) h.queue.resumeAfter(agent, { [event]: "chat" });
    h.queue.pauseAfter(agent, { [event]: "chat" });
    await followUpStorage(scope).lockChat("chat", async () => {});
    h.enqueue();
    h.finish();
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
  },
);

it.each([false, true])(
  "does not let a closed window's incomplete handoff pause fresh rows (receipt retry: %s)",
  async (retry) => {
    const first = fixture();
    const id = first.enqueue();
    const set = Storage.prototype.setItem;
    const failing = retry
      ? vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
          this: Storage,
          key,
          value,
        ) {
          if (key.includes("follow-up-handoff:") && JSON.parse(value).message)
            throw new Error("Event claim failed");
          set.call(this, key, value);
        })
      : undefined;
    first.finish();
    if (failing) {
      await vi.waitFor(() =>
        expect(first.queue.snapshot()[0]?.error).toBeTruthy(),
      );
      failing.mockRestore();
      first.queue.sendNow(id);
    }
    await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
    first.owner.dispose();
    // A closed document releases its Web Locks, even after a crash.
    vi.spyOn(navigator.locks, "query").mockResolvedValue({
      held: [],
      pending: [],
    });
    const next = fixture();
    next.enqueue();
    next.finish();
    await vi.waitFor(() => expect(next.send).toHaveBeenCalledOnce());
  },
);

it("keeps cross-window Remove fenced by a receipt absent from the observer snapshot", async () => {
  const first = fixture();
  await first.owner.ready;
  const id = first.enqueue();
  await admitted();
  const second = fixture();
  await second.owner.ready;
  cleanup.push(second.queue.subscribe(() => {}));
  let release!: () => void;
  first.holdSigning(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  first.save
    .mockImplementationOnce(async (value) => {
      journals.set(scope, structuredClone(value));
    })
    .mockRejectedValueOnce(new Error("Recovery disk failure"));
  try {
    first.queue.sendNow(id);
    await vi.waitFor(() =>
      expect(first.queue.snapshot()[0]?.error).toBe("Recovery disk failure"),
    );
    window.dispatchEvent(new StorageEvent("storage"));
    await followUpStorage(scope).lock(id, async () => {});
    expect(second.queue.snapshot()[0]?.sending).toBe(true);
    second.queue.remove(id);
    await followUpStorage(scope).lock(id, async () => {});
    expect(followUpStorage(scope).has(id)).toBe(true);
  } finally {
    release();
  }
  await vi.waitFor(() => expect(first.publish).toHaveBeenCalledOnce());
});

it.each([false, true])(
  "keeps another window behind a resumed handoff after original owner exits (partial abandonment: %s)",
  async (abandon) => {
    const other = "d".repeat(64);
    const event = "e".repeat(64);
    followUpStorage(scope).claim("chat", {
      id: "old",
      message: event,
      recipients: [agent, other],
      owner: "buzz-follow-up-window:closed",
    });
    const recovering = fixture();
    recovering.queue.resumeAfter(agent, { [event]: "chat" });
    if (abandon) recovering.queue.pauseAfter(other, { [event]: "chat" });
    await followUpStorage(scope).lockChat("chat", async () => {});
    const next = fixture();
    next.enqueue();
    next.finish();
    await releasesSettled(scope);
    expect(next.send).not.toHaveBeenCalled();
    expect(next.queue.snapshot()[0]?.restored).toBe(true);
    expect(followUpStorage(scope).handoff("chat")?.recipients).toContain(agent);
    if (abandon) {
      recovering.work(event, "done");
      await followUpStorage(scope).lockChat("chat", async () => {});
      expect(followUpStorage(scope).handoff("chat")?.complete).toBe(true);
    }
  },
);

it.each(["send", "storage", "after-lookup"])(
  "revalidates a stale hydrated failed receipt after another window dismisses it (%s)",
  async (trigger) => {
    const first = fixture(scope, [], true);
    await first.owner.ready;
    const id = first.enqueue();
    await admitted();
    const event = finalizeEvent(
      {
        kind: 9,
        created_at: 1,
        content: message.text,
        tags: [
          ["h", "chat"],
          ["p", agent],
        ],
      },
      secret,
    );
    followUpStorage(scope).sending(id, true);
    const dismissing = fixture(
      scope,
      [
        {
          event,
          signed: event,
          recovery: followUpRecovery(id),
          delivery: "failed",
        },
      ],
      true,
    );
    const stale = fixture(scope, [], true);
    cleanup.push(stale.queue.subscribe(() => {}));
    await Promise.all([dismissing.owner.ready, stale.owner.ready]);
    const old = stale.owner.outbox.snapshot()[0];
    if (!old) throw new Error("Missing failed receipt");
    await followUpStorage(scope).lock(id, async () => {});
    expect(stale.queue.snapshot()[0]?.deliveryId).toBe(old.event.id);
    if (trigger === "after-lookup") {
      let reached!: () => void;
      const adopting = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      Object.assign(stale.session, {
        outbox: {
          ...stale.owner.outbox,
          recover: async (
            ...args: Parameters<typeof stale.owner.outbox.recover>
          ) => {
            reached();
            await gate;
            return stale.owner.outbox.recover(...args);
          },
        },
      });
      stale.queue.sendNow(id);
      await adopting;
      await dismissing.owner.outbox.dismiss(old.event.id);
      release();
      await followUpStorage(scope).lockChat("chat", async () => {});
      expect(followUpStorage(scope).has(id)).toBe(true);
      expect(stale.publish).not.toHaveBeenCalled();
      Object.assign(stale.session, { outbox: stale.owner.outbox });
    } else await dismissing.owner.outbox.dismiss(old.event.id);
    await followUpStorage(scope).lockChat("chat", async () => {});
    expect(journals.get(scope)).toEqual([]);
    expect(stale.owner.outbox.snapshot()[0]?.event.id).toBe(old.event.id);
    if (trigger === "storage") {
      window.dispatchEvent(new StorageEvent("storage"));
      await followUpStorage(scope).lock(id, async () => {});
      await vi.waitFor(() =>
        expect(stale.queue.snapshot()[0]?.deliveryId).toBeUndefined(),
      );
      expect(stale.queue.snapshot()[0]?.sending).toBe(false);
    }
    stale.queue.sendNow(id);
    await vi.waitFor(() => expect(stale.publish).toHaveBeenCalledOnce());
    expect(stale.send).toHaveBeenCalledOnce();
    expect(
      stale.owner.outbox
        .snapshot()
        .some((item) => item.event.id === old.event.id),
    ).toBe(false);
    await vi.waitFor(() => expect(stale.queue.snapshot()).toEqual([]));
    expect(followUpStorage(scope).has(id)).toBe(false);
    expect(
      journals
        .get(scope)
        ?.some(
          (item) =>
            item.event.content === message.text &&
            item.event.id !== old.event.id,
        ),
    ).toBe(true);
    if (trigger === "after-lookup") {
      const replacement = stale.send.mock.results[0]?.value as string;
      expect(replacement).not.toBe(old.event.id);
      stale.enqueue({ ...message, text: "Successor" });
      await admitted();
      stale.finish();
      stale.work(replacement, "done");
      await vi.waitFor(() => expect(stale.send).toHaveBeenCalledTimes(2));
      expect(stale.send.mock.calls[1]?.[1]).toBe("Successor");
      await vi.waitFor(() => expect(stale.queue.snapshot()).toEqual([]));
    }
  },
);

it("durably adopts a locally owned failed receipt after another window dismisses it", async () => {
  const h = fixture(scope, [], true);
  await h.owner.ready;
  const id = h.enqueue();
  await admitted();
  let release!: () => void;
  h.holdSigning(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  h.publish.mockRejectedValue(new PublishRejected("Refused"));
  h.save
    .mockImplementationOnce(async () => {})
    .mockRejectedValueOnce(new Error("Recovery disk failure"));
  h.queue.sendNow(id);
  try {
    await vi.waitFor(() =>
      expect(h.queue.snapshot()[0]?.error).toBe("Recovery disk failure"),
    );
  } finally {
    release();
  }
  await vi.waitFor(() =>
    expect(journals.get(scope)?.[0]?.delivery).toBe("failed"),
  );
  const receipt = h.owner.outbox.snapshot()[0];
  if (!receipt) throw new Error("Missing receipt");
  const peer = fixture(scope, [], true);
  await peer.owner.ready;
  await peer.owner.outbox.dismiss(receipt.event.id);
  expect(journals.get(scope)).toEqual([]);
  h.queue.sendNow(id);
  await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
  expect(followUpStorage(scope).has(id)).toBe(false);
  expect(journals.get(scope)?.[0]).toMatchObject({
    event: { id: receipt.event.id },
    recovery: followUpRecovery(id),
  });
  const reloaded = fixture(scope, [], true);
  await reloaded.owner.ready;
  expect(reloaded.owner.outbox.snapshot()[0]).toMatchObject({
    event: { id: receipt.event.id },
    recovery: followUpRecovery(id),
  });
  expect(h.send).toHaveBeenCalledOnce();
});

it("edits durable text in place and publishes that text from another window", async () => {
  const first = fixture();
  const id = first.enqueue(structuredClone(message));
  await admitted();
  const second = fixture();
  cleanup.push(second.queue.subscribe(() => {}));
  const before = followUpStorage(scope).load()[0];
  const edit = first.queue.edit(id);
  await edit.save("Updated queued request");
  expect(followUpStorage(scope).load()[0]).toEqual({
    ...before,
    text: "Updated queued request",
  });
  second.queue.sendNow(id);
  await vi.waitFor(() => expect(second.send).toHaveBeenCalledOnce());
  expect(second.send.mock.calls[0]?.[1]).toBe("Updated queued request");
});

it("keeps the original text after cancelling and rejects a stale edit", async () => {
  const first = fixture();
  const id = first.enqueue(structuredClone(message));
  await admitted();
  const cancelled = first.queue.edit(id);
  cancelled.cancel();
  await expect(cancelled.save("Discarded")).rejects.toThrow(
    "no longer available",
  );
  expect(followUpStorage(scope).load()[0]?.text).toBe(message.text);
  const second = fixture();
  const edit = first.queue.edit(id);
  const otherEdit = second.queue.edit(id);
  await otherEdit.save("Other window edit");
  await expect(edit.save("My stale edit")).rejects.toThrow(
    "changed in another window",
  );
  expect(followUpStorage(scope).load()[0]?.text).toBe("Other window edit");
  edit.cancel();
});

it("does not resurrect a removed queued message when saving an edit", async () => {
  const h = fixture();
  const id = h.enqueue(structuredClone(message));
  await admitted();
  const edit = h.queue.edit(id);
  followUpStorage(scope).remove(id);
  await expect(edit.save("Keep my draft")).rejects.toThrow("sent or removed");
  expect(followUpStorage(scope).has(id)).toBe(false);
  edit.cancel();
});

it("keeps an edit open on blank text or storage failure", async () => {
  const h = fixture();
  const id = h.enqueue(structuredClone(message));
  await admitted();
  const edit = h.queue.edit(id);
  await expect(edit.save("  ")).rejects.toThrow("Enter a message");
  const original = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("Disk full");
  });
  await expect(edit.save("Changed")).rejects.toThrow("Could not save");
  expect(h.queue.snapshot()[0]?.text).toBe(message.text);
  Storage.prototype.setItem = original;
  await edit.save("Changed");
  expect(h.queue.snapshot()[0]?.text).toBe("Changed");
});

it("holds automatic release while editing, then sends the saved text", async () => {
  const h = fixture();
  const id = h.enqueue(structuredClone(message));
  await admitted();
  const edit = h.queue.edit(id);
  h.finish();
  // Drain the same locks automatic release uses before asserting it was held.
  const storage = followUpStorage(scope);
  await storage.lockChat("chat", () => storage.lock(id, async () => {}));
  expect(h.send).not.toHaveBeenCalled();
  await edit.save("Saved before release");
  await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
  expect(h.send.mock.calls[0]?.[1]).toBe("Saved before release");
});

it("resolves queued agent mentions before publishing its snapshot with recovery", async () => {
  const h = fixture();
  const reference = {
    version: 1 as const,
    origin: "https://relay.example",
    channelId: "source",
    id: "c".repeat(64),
  };
  const saved = {
    ...message,
    forward: reference,
    id: "queued-forward",
    createdAt: 1,
  };
  followUpStorage(scope).save(saved);
  expect(followUpStorage(scope).load()[0]?.forward).toEqual(reference);
  const forward = vi
    .spyOn(h.session.messages, "forward")
    .mockReturnValue("forward-id");
  const row = {
    id: reference.id,
    channelId: "source",
    authorId: viewer,
    createdAt: 1,
    content: "Hello @Local Agent",
    mentions: [agent],
    participants: [],
    attachments: [],
    reactions: [],
    replyCount: 0,
  };
  Object.assign(h.session, {
    profiles: { snapshot: () => new Map() },
    agentLibrary: {
      snapshot: () => ({
        identities: [{ pubkey: agent, name: "Local Agent" }],
      }),
    },
    thread: () => ({
      snapshot: () => ({
        status: "ready",
        targetStatus: "ready",
        target: row,
        replies: [],
        canLoadMore: false,
      }),
      subscribe: () => () => {},
      refresh: async () => {},
      dispose() {},
    }),
  });
  vi.spyOn(h.session.messages, "forwardProblem").mockReturnValue(undefined);
  const entry = followUpMessage(h.session, saved);
  await entry.beforeRelease();
  const recovery = followUpRecovery(saved.id);
  expect(entry.publish(recovery)).toBe("forward-id");
  expect(forward).toHaveBeenCalledWith(
    "chat",
    { ...row, mentionLabels: [{ id: agent, names: ["Local Agent"] }] },
    viewer.slice(0, 10),
    message.text,
    recovery,
    {
      mentions: message.recipients,
      attachments: [],
      references: [],
      picks: message.picks,
    },
  );
  expect(h.send).not.toHaveBeenCalled();
});

it("allows clearing a queued forward note and labels the remaining content", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const h = fixture();
  const forward = {
    version: 1 as const,
    origin: "https://relay.example",
    channelId: "source",
    id: "c".repeat(64),
  };
  const id = h.enqueue({ ...structuredClone(message), forward });
  await admitted();
  await h.queue.edit(id).save("");
  expect(followUpStorage(scope).load()[0]).toMatchObject({ text: "", forward });
  render(
    createElement(QueuedFollowUps, {
      session: h.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  expect(screen.getAllByText("Forwarded message").length).toBeGreaterThan(0);
});

const dmMessage: FollowUpMessage = {
  channelId: "chat",
  text: "Use the other repo",
  recipients: [],
  dmAgent: agent,
  attachments: [],
  references: [],
  picks: {},
};

it("releases an untagged DM row to the owner's agent with an immediate send's tags", async () => {
  const h = fixture(scope, [], false, true);
  await h.owner.ready;
  const id = h.enqueue(dmMessage);
  await admitted();
  expect(h.queue.snapshot()[0]?.recipients).toEqual([agent]);
  expect(h.send).not.toHaveBeenCalled();
  h.finish();
  await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
  expect(h.send).toHaveBeenCalledWith(
    "chat",
    "Use the other repo",
    [agent],
    [],
    followUpRecovery(id),
    [],
    {},
  );
  h.session.messages.send("chat", "Use the other repo", [], []);
  await vi.waitFor(() => expect(h.publish).toHaveBeenCalledTimes(2));
  // Each event has its own client ID and timing; every other tag matches.
  const [queued, immediate] = (
    h.publish.mock.calls as unknown as [{ tags: string[][] }][]
  ).map(([event]) =>
    event.tags.filter(([name]) => name !== "client-id" && name !== "ms"),
  );
  expect(queued).toContainEqual(["p", agent]);
  expect(queued).toEqual(immediate);
});

it("restores a DM row with its agent and sends it on Send now", async () => {
  const first = fixture(scope, [], false, true);
  first.enqueue(dmMessage);
  await admitted();
  const restored = fixture(scope, [], false, true);
  await restored.owner.ready;
  const [row] = restored.queue.snapshot();
  expect(row?.recipients).toEqual([agent]);
  expect(row?.message?.dmAgent).toBe(agent);
  restored.finish();
  expect(restored.send).not.toHaveBeenCalled();
  restored.queue.sendNow(row?.id ?? "missing");
  await vi.waitFor(() => expect(restored.queue.snapshot()).toEqual([]));
  expect(restored.send).toHaveBeenCalledWith(
    "chat",
    "Use the other repo",
    [agent],
    [],
    followUpRecovery(row?.id ?? "missing"),
    [],
    {},
  );
});

it.each([
  [
    "someone joins the DM",
    (h: ReturnType<typeof fixture>) =>
      h.members([viewer, agent, "c".repeat(64)]),
    "This DM's members changed",
  ],
  [
    "the agent becomes another owner's",
    (h: ReturnType<typeof fixture>) => h.ownership({ managed: false }),
    "no longer available",
  ],
  [
    "the agent is archived or deleting",
    (h: ReturnType<typeof fixture>) => h.ownership(null),
    "no longer available",
  ],
] as const)(
  "keeps a DM row queued with an error when %s",
  async (_label, change, error) => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    h.enqueue(dmMessage);
    change(h);
    h.finish();
    await vi.waitFor(() =>
      expect(h.queue.snapshot()[0]?.error).toContain(error),
    );
    expect(h.send).not.toHaveBeenCalled();
    expect(followUpStorage(scope).load()).toHaveLength(1);
  },
);

it("refuses a DM row whose saved recipients are empty", async () => {
  const h = fixture(scope, [], false, true);
  await h.owner.ready;
  const { dmAgent: _, ...untargeted } = dmMessage;
  h.enqueue(untargeted);
  h.finish();
  await vi.waitFor(() => expect(h.queue.snapshot()[0]?.error).toBeTruthy());
  expect(h.send).not.toHaveBeenCalled();
});

it("holds at most 20 rows in a DM queue", async () => {
  const h = fixture(scope, [], false, true);
  for (let index = 0; index < 20; index++)
    h.enqueue({ ...dmMessage, text: `Row ${index}` });
  expect(() => h.enqueue(dmMessage)).toThrow(
    "Queue is full: remove one or send now.",
  );
  expect(h.queue.snapshot()).toHaveLength(20);
});

it("rejects a queued row whose chat is retired before its save takes the lock", async () => {
  const h = fixture(scope, [], false, true);
  await h.owner.ready;
  const gate = deferredVoid();
  const busy = followUpStorage(scope).lockChat("chat", () => gate.promise);
  h.enqueue({ ...dmMessage, text: "Lost" });
  const admission = h.admission();
  const outcome = admission?.then(
    () => "queued",
    (error: unknown) => (error instanceof Error ? error.message : error),
  );
  // The chat leaves the roster while the save waits: its row goes with it.
  h.roster("ready", false);
  await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
  gate.resolve();
  await busy;
  // Nothing was queued, so the caller must get its draft back.
  await expect(outcome).resolves.toBe(
    "This chat is no longer available for sending.",
  );
  expect(followUpStorage(scope).load()).toEqual([]);
});

it.each([
  ["a Stop with no saved pause", "stop"],
  ["a Stop over a newer build's saved pause", "stop-over-saved"],
  ["a Resume of a newer build's saved pause", "resume-over-saved"],
  ["the queue emptying under a saved pause", "empty"],
] as const)(
  "leaves the pause record alone for %s once its relay session is disposed while it waits for the chat lock",
  async (_name, intent) => {
    const storage = followUpStorage(scope);
    const pauseKey = `buzz-view.v1:${JSON.stringify([scope, "follow-up-pause:chat"])}`;
    let id = "saved";
    if (intent === "stop-over-saved" || intent === "resume-over-saved") {
      storage.save({ ...dmMessage, id, createdAt: 1 });
      writeSavedPause(scope, "chat");
    }
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    if (intent === "stop" || intent === "empty") {
      id = h.enqueue({ ...dmMessage, text: "Waiting" });
      await admitted();
    }
    if (intent === "empty") await h.queue.pause("chat");
    const before = localStorage.getItem(pauseKey);
    const gate = deferredVoid();
    const busy = storage.lockChat("chat", () => gate.promise);
    const waiting =
      intent === "stop" || intent === "stop-over-saved"
        ? h.queue.pause("chat")
        : intent === "resume-over-saved"
          ? h.queue.resume("chat")
          : undefined;
    if (intent === "empty") h.queue.remove(id);
    // The person leaves the community while the write waits: its data is
    // purged, and the pause must not be written back into it.
    h.dispose();
    gate.resolve();
    await busy;
    await waiting;
    await releasesSettled(scope);
    expect(localStorage.getItem(pauseKey)).toBe(before);
  },
);

it.each([
  { seq: 0, paused: true, lastStopSeq: 0, generation: -1 },
  { seq: 0, paused: true, lastStopSeq: -1, generation: 0 },
  { seq: -1, paused: true, lastStopSeq: -1, generation: 0 },
  { seq: Number.MAX_SAFE_INTEGER, paused: true, lastStopSeq: 0, generation: 0 },
  { seq: 0, paused: true, lastStopSeq: 0, generation: Number.MAX_SAFE_INTEGER },
])(
  "reads a saved pause with out-of-range counters as unreadable: %j",
  (saved) => {
    // -1 is the queue's own "no pause seen" sentinel, and the next write needs
    // a counter it can add one to.
    localStorage.setItem(
      `buzz-view.v1:${JSON.stringify([scope, "follow-up-pause:chat"])}`,
      JSON.stringify(saved),
    );
    expect(() => followUpStorage(scope).pauseState("chat")).toThrow(
      "The queue pause is unavailable",
    );
  },
);

it("reads a hand-off record only when its owner is a window lock, or it has none", () => {
  const storage = followUpStorage(scope);
  const handoff = { id: "first", message: "f".repeat(64), recipients: [agent] };
  // Older builds saved no owner; their markers keep working.
  storage.claim("chat", handoff);
  expect(storage.handoff("chat")).toEqual(handoff);
  const owned = { ...handoff, owner: "buzz-follow-up-window:open" };
  storage.claim("chat", owned);
  expect(storage.handoff("chat")).toEqual(owned);
  // The owner names a Web Lock this window will request: nothing else does.
  for (const owner of ["", "other-lock", "buzz-follow-up-chat:scope:chat"]) {
    storage.claim("chat", { ...handoff, owner });
    expect(() => storage.handoff("chat")).toThrow("ordering is unavailable");
    storage.claim("chat", { ...owned, after: [{ ...handoff, owner }] });
    expect(() => storage.handoff("chat")).toThrow("ordering is unavailable");
  }
});

it("saves nothing for a row whose relay session is disposed before its save takes the lock", async () => {
  const h = fixture(scope, [], false, true);
  await h.owner.ready;
  const gate = deferredVoid();
  const busy = followUpStorage(scope).lockChat("chat", () => gate.promise);
  h.enqueue({ ...dmMessage, text: "Typed before leaving" });
  const admission = h.admission();
  const outcome = admission?.then(
    () => "queued",
    (error: unknown) => (error instanceof Error ? error.message : error),
  );
  // The person leaves the community while the save waits: its data is purged,
  // and this row must not be written back into it.
  h.dispose();
  gate.resolve();
  await busy;
  await expect(outcome).resolves.toBe(
    "This chat is no longer available for sending.",
  );
  expect(followUpStorage(scope).load()).toEqual([]);
  expect(h.queue.snapshot()).toEqual([]);
});

it("keeps the draft of a row whose chat is retired while the roster cleanup's Remove still waits on the row", async () => {
  const h = fixture(scope, [], false, true);
  await h.owner.ready;
  const gate = deferredVoid();
  const busy = followUpStorage(scope).lockChat("chat", () => gate.promise);
  const id = h.enqueue({ ...dmMessage, text: "Draft to keep" });
  const outcome = h.admission()?.then(
    () => "queued",
    (error: unknown) => (error instanceof Error ? error.message : error),
  );
  // Another holder has the row's lock, so the cleanup's Remove waits with the
  // row still listed.
  const rowGate = deferredVoid();
  const holder = followUpStorage(scope).lock(id, () => rowGate.promise);
  // Access is revoked while the save waits for the chat lock.
  h.roster("ready", false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(h.queue.snapshot()).toHaveLength(1);
  gate.resolve();
  await busy;
  // The save must not land: the cleanup is about to delete the row, and a
  // saved row would retire the draft first.
  await expect(outcome).resolves.toBe(
    "This chat is no longer available for sending.",
  );
  rowGate.resolve();
  await holder;
  await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
  expect(followUpStorage(scope).load()).toEqual([]);
});

it("never loses both the row and its draft when the roster cleanup's Remove awaits the delivery receipt", async () => {
  const h = fixture(scope, [], false, true);
  await h.owner.ready;
  // The receipt lookup is what the cleanup's Remove awaits for a row that
  // reads absent.
  const receipt = deferredVoid();
  Object.assign(h.session, {
    outbox: {
      ...h.session.outbox,
      recovery: async () => {
        await receipt.promise;
        return undefined;
      },
    },
  });
  const gate = deferredVoid();
  const busy = followUpStorage(scope).lockChat("chat", () => gate.promise);
  const id = h.enqueue({ ...dmMessage, text: "Draft or row" });
  const outcome = h.admission()?.then(
    () => "queued",
    (error: unknown) => (error instanceof Error ? error.message : error),
  );
  // Access is revoked while the save waits for the chat lock.
  h.roster("ready", false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  gate.resolve();
  await busy;
  const submitted = await outcome;
  receipt.resolve();
  await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
  await releasesSettled(scope);
  // A queued submit retires the draft, so the row must outlive the cleanup;
  // otherwise the submit has to reject and keep the draft.
  const draftKept = submitted !== "queued";
  expect(draftKept || followUpStorage(scope).has(id)).toBe(true);
});

it("drops a Remove of a row still being saved without saying it left elsewhere", async () => {
  const h = fixture(scope, [], false, true);
  await h.owner.ready;
  const gate = deferredVoid();
  const busy = followUpStorage(scope).lockChat("chat", () => gate.promise);
  const id = h.enqueue({ ...dmMessage, text: "Removed" });
  const admission = h.admission();
  h.queue.remove(id);
  await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
  // The user cancelled their own row; nothing else sent or removed it.
  expect(h.queue.notices().get("chat")?.removals).toBeUndefined();
  gate.resolve();
  await busy;
  await expect(admission).resolves.toBeUndefined();
  expect(followUpStorage(scope).load()).toEqual([]);
});

it("stops hearing other windows' saves once its relay session is disposed", async () => {
  const added = vi.spyOn(window, "addEventListener");
  const removed = vi.spyOn(window, "removeEventListener");
  const h = fixture(scope, [], false, true);
  await h.owner.ready;
  h.enqueue({ ...dmMessage, text: "Waiting" });
  await admitted();
  const observer = added.mock.calls.find(([type]) => type === "storage")?.[1];
  expect(observer).toBeTypeOf("function");
  h.dispose();
  expect(removed).toHaveBeenCalledWith("storage", observer);
  // A save in another window no longer reaches the disposed session's queue.
  followUpStorage(scope).save({ ...dmMessage, id: "other", createdAt: 9 });
  window.dispatchEvent(new StorageEvent("storage"));
  expect(h.queue.snapshot().map((row) => row.text)).toEqual(["Waiting"]);
});

it("holds at most 20 saved rows when two windows queue the last slot together", async () => {
  const first = fixture(scope, [], false, true);
  for (let index = 0; index < 19; index++)
    first.enqueue({ ...dmMessage, text: `Row ${index}` });
  await admitted();
  const second = fixture(scope, [], false, true);
  expect(second.queue.snapshot()).toHaveLength(19);
  // Neither window sees the other's row before its own save takes the lock.
  first.enqueue({ ...dmMessage, text: "From first" });
  second.enqueue({ ...dmMessage, text: "From second" });
  const results = await Promise.allSettled([
    first.admission(),
    second.admission(),
  ]);
  expect(
    results
      .filter((result) => result.status === "rejected")
      .map((result) => String((result as PromiseRejectedResult).reason)),
  ).toEqual(["Error: Queue is full: remove one or send now."]);
  expect(
    followUpStorage(scope)
      .load()
      .filter((row) => row.channelId === "chat"),
  ).toHaveLength(20);
  // The window whose save was refused shows no row for it.
  const refused = results.findIndex((result) => result.status === "rejected");
  expect([first, second][refused]?.queue.snapshot()).toHaveLength(19);
});

describe("Stop pauses the queue", () => {
  it("holds automatic release until Resume queue, then releases in order", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    h.enqueue({ ...dmMessage, text: "First" });
    h.enqueue({ ...dmMessage, text: "Second" });
    await h.queue.pause("chat");
    expect(h.queue.pauses().get("chat")).toEqual({});
    expect(savedPause(scope, "chat")).toBe(true);
    h.finish();
    await Promise.resolve();
    expect(h.send).not.toHaveBeenCalled();
    await h.queue.resume("chat");
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    expect(h.send.mock.calls[0]?.[1]).toBe("First");
    const firstId = h.send.mock.results[0]?.value as string;
    h.work(firstId, "working");
    h.work(firstId, "done");
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    expect(h.send.mock.calls[1]?.[1]).toBe("Second");
    expect(savedPause(scope, "chat")).toBe(false);
  });

  it("sends only the chosen row on Send now and keeps the chat paused", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    h.enqueue({ ...dmMessage, text: "First" });
    const second = h.enqueue({ ...dmMessage, text: "Correction" });
    await h.queue.pause("chat");
    h.finish();
    h.queue.sendNow(second);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    expect(h.send.mock.calls[0]?.[1]).toBe("Correction");
    const id = h.send.mock.results[0]?.value as string;
    h.work(id, "working");
    h.work(id, "done");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.queue.pauses().has("chat")).toBe(true);
    expect(h.queue.snapshot().map((row) => row.text)).toEqual(["First"]);
  });

  it("keeps the in-memory pause and reports separately when it cannot be saved", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    h.enqueue(dmMessage);
    const request = navigator.locks.request.bind(navigator.locks);
    vi.spyOn(navigator.locks, "request").mockImplementation(((
      name: string,
      ...rest: unknown[]
    ) =>
      name.startsWith("buzz-follow-up-chat:")
        ? Promise.reject(new Error("Locks unavailable"))
        : (request as (...args: unknown[]) => Promise<unknown>)(
            name,
            ...rest,
          )) as typeof navigator.locks.request);
    await expect(h.queue.pause("chat")).rejects.toThrow("Locks unavailable");
    expect(h.queue.pauses().get("chat")?.saveError).toBe(
      "Queue paused in this window only. Couldn’t save the pause, so other windows or a restart may not keep it.",
    );
    h.finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.send).not.toHaveBeenCalled();
  });

  it("keeps a saved pause across restart, even when interrupted turns resume", async () => {
    const first = fixture(scope, [], false, true);
    await first.owner.ready;
    first.enqueue(dmMessage);
    await admitted();
    await first.queue.pause("chat");
    const restored = fixture(scope, [], false, true);
    await restored.owner.ready;
    expect(restored.queue.pauses().has("chat")).toBe(true);
    restored.queue.resumeAfter(agent, { previous: "chat" });
    restored.work("previous", "done");
    restored.finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(restored.send).not.toHaveBeenCalled();
    await restored.queue.resume("chat");
    await vi.waitFor(() => expect(restored.send).toHaveBeenCalledOnce());
  });

  it("reports a row already being sent at Stop as one that may still go out", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    const gate = deferredVoid();
    h.enqueue({ ...dmMessage, text: "First" });
    h.enqueue({ ...dmMessage, text: "Second" });
    // Hold the Outbox journal save: the first row is past its final check.
    const save = h.save.getMockImplementation();
    h.save.mockImplementation(async (...args) => {
      await gate.promise;
      return save?.(...args);
    });
    h.finish();
    await vi.waitFor(() => expect(h.queue.snapshot()[0]?.sending).toBe(true));
    void h.queue.pause("chat");
    expect(h.queue.pauses().get("chat")).toEqual({ sentBeforeStop: true });
    gate.resolve();
    await vi.waitFor(() =>
      expect(h.queue.snapshot().map((row) => row.text)).toEqual(["Second"]),
    );
    const id = h.send.mock.results[0]?.value as string;
    h.work(id, "working");
    h.work(id, "done");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.send).toHaveBeenCalledOnce();
  });

  it("queues a new message while paused rows wait, and sends at once after they leave", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    const first = h.enqueue({ ...dmMessage, text: "First" });
    await h.queue.pause("chat");
    h.finish();
    // The agent is idle, but the paused row still waits, so a new message joins it.
    const next = h.enqueue({ ...dmMessage, text: "Next" }, true);
    await Promise.resolve();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.queue.snapshot().map((row) => row.text)).toEqual([
      "First",
      "Next",
    ]);
    h.queue.remove(first);
    h.queue.remove(next);
    await vi.waitFor(() => expect(h.queue.pauses().size).toBe(0));
    // With nothing left to protect, a correction sends at once.
    h.enqueue({ ...dmMessage, text: "Correction" }, true);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    expect(h.send.mock.calls[0]?.[1]).toBe("Correction");
    expect(h.queue.snapshot()).toEqual([]);
  });

  it("does nothing without queued rows and clears once the queue empties", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    await h.queue.pause("chat");
    expect(h.queue.pauses().size).toBe(0);
    const only = h.enqueue(dmMessage);
    await h.queue.pause("chat");
    h.queue.sendNow(only);
    await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
    await vi.waitFor(() => expect(h.queue.pauses().size).toBe(0));
    await vi.waitFor(() => expect(savedPause(scope, "chat")).toBe(false));
  });
});

function deferredVoid() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("Stop pause across windows and restarts", () => {
  it("retires a saved pause no row holds before it queues a new message", async () => {
    // A window closed, or its save failed, as the last held row left.
    writeSavedPause(scope, "chat");
    expect(followUpStorage(scope).load()).toEqual([]);
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    h.enqueue({ ...dmMessage, text: "Fresh" });
    await admitted();
    expect(h.queue.pauses().has("chat")).toBe(false);
    expect(savedPause(scope, "chat")).toBe(false);
    h.finish();
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    expect(h.send.mock.calls[0]?.[1]).toBe("Fresh");
  });

  it("checks a restored row again when Resume queue releases it", async () => {
    const storage = followUpStorage(scope);
    storage.save({ ...dmMessage, id: "restored", createdAt: 1 });
    writeSavedPause(scope, "chat");
    const restarted = fixture(scope, [], false, true);
    await restarted.owner.ready;
    restarted.finish();
    let compacting = true;
    const guard = vi.fn(() => {
      if (compacting)
        throw new Error("Wait for compaction to finish, or interrupt it.");
    });
    await restarted.queue.resume("chat", guard);
    await releasesSettled(scope);
    // The row stays queued, with the reason, rather than publishing.
    expect(restarted.send).not.toHaveBeenCalled();
    expect(guard).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: "chat", recipients: [agent] }),
    );
    expect(restarted.queue.snapshot()[0]?.error).toBe(
      "Wait for compaction to finish, or interrupt it.",
    );
    expect(storage.has("restored")).toBe(true);
    // Send now once compaction ends.
    compacting = false;
    restarted.queue.sendNow("restored");
    await vi.waitFor(() => expect(restarted.send).toHaveBeenCalledOnce());
  });

  it("keeps a saved pause a waiting row of another window still holds", async () => {
    followUpStorage(scope).save({ ...dmMessage, id: "held", createdAt: 1 });
    writeSavedPause(scope, "chat");
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    h.enqueue({ ...dmMessage, text: "Behind" });
    await admitted();
    h.finish();
    await releasesSettled(scope);
    expect(h.queue.pauses().has("chat")).toBe(true);
    expect(savedPause(scope, "chat")).toBe(true);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("keeps each successor held after overriding an unresolved handoff for one row", async () => {
    const storage = followUpStorage(scope);
    storage.save({ ...dmMessage, id: "second", createdAt: 2 });
    storage.save({ ...dmMessage, id: "third", createdAt: 3 });
    storage.claim("chat", {
      id: "first",
      message: "f".repeat(64),
      recipients: [agent],
      owner: "buzz-follow-up-window:closed",
    });
    writeSavedPause(scope, "chat");
    const restarted = fixture(scope, [], true, true);
    await restarted.owner.ready;
    restarted.finish();
    await restarted.queue.resume("chat");
    await storage.lockChat("chat", async () => {});
    expect(restarted.queue.snapshot()[0]?.error).toContain(
      "earlier queued message",
    );
    expect(restarted.send).not.toHaveBeenCalled();

    restarted.queue.sendNow("second");
    await vi.waitFor(() =>
      expect(restarted.queue.snapshot().map((row) => row.id)).toEqual([
        "third",
      ]),
    );
    const sent = restarted.send.mock.results[0]?.value as string;
    restarted.work(sent, "done");
    await storage.lockChat("chat", async () => {});
    expect(restarted.send).toHaveBeenCalledOnce();
    expect(storage.has("third")).toBe(true);
  });

  it("lets resumed rows follow a live window's hand-off once its turn finishes", async () => {
    const storage = followUpStorage(scope);
    // Another window, still open, is handing off the row ahead of these.
    const live = await followUpStorage(scope).owner();
    const handoff = {
      id: "first",
      message: "f".repeat(64),
      recipients: [agent],
      owner: live,
    };
    storage.save({ ...dmMessage, id: "second", createdAt: 2 });
    storage.save({ ...dmMessage, id: "third", createdAt: 3 });
    storage.claim("chat", handoff);
    writeSavedPause(scope, "chat");
    const resuming = fixture(scope, [], true, true);
    await resuming.owner.ready;
    await resuming.queue.resume("chat");
    await storage.lockChat("chat", async () => {});
    // Resume does not send behind a turn that is still running.
    expect(resuming.send).not.toHaveBeenCalled();
    // The live window finishes its turn and records that.
    storage.claim("chat", { ...handoff, complete: true });
    resuming.finish();
    // The rows follow on their own; neither needs its own Send now.
    await vi.waitFor(() => expect(resuming.send).toHaveBeenCalledOnce());
    expect(storage.held("second")).toBe(false);
    expect(storage.held("third")).toBe(false);
  });

  /** Chat-lock requests: every release attempt takes one. */
  function chatLockRequests() {
    const request = navigator.locks.request.bind(navigator.locks);
    const calls: string[] = [];
    const spy = vi.spyOn(navigator.locks, "request").mockImplementation(((
      name: string,
      ...rest: unknown[]
    ) => {
      if (name.startsWith("buzz-follow-up-chat:")) calls.push(name);
      return (request as (...args: unknown[]) => Promise<unknown>)(
        name,
        ...rest,
      );
    }) as typeof navigator.locks.request);
    return { calls, stop: () => spy.mockRestore() };
  }
  /** Two rows saved behind another window's hand-off, with a saved pause. */
  function rowsBehind(owner?: string) {
    const storage = followUpStorage(scope);
    const handoff = {
      id: "first",
      message: "f".repeat(64),
      recipients: [agent],
      ...(owner ? { owner } : {}),
    };
    storage.save({ ...dmMessage, text: "Second", id: "second", createdAt: 2 });
    storage.save({ ...dmMessage, text: "Third", id: "third", createdAt: 3 });
    storage.claim("chat", handoff);
    writeSavedPause(scope, "chat");
    return { storage, handoff };
  }
  async function sendsInOrder(h: ReturnType<typeof fixture>) {
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    expect(h.send.mock.calls[0]?.[1]).toBe("Second");
    const sent = h.send.mock.results[0]?.value as string;
    h.work(sent, "done");
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    await releasesSettled(scope);
    expect(h.send.mock.calls.map((call) => call[1])).toEqual([
      "Second",
      "Third",
    ]);
    expect(h.publish).toHaveBeenCalledTimes(2);
  }
  /** The wait asks for no release attempt until new evidence arrives. */
  async function stillWaiting(h: ReturnType<typeof fixture>) {
    await releasesSettled(scope);
    const attempts = chatLockRequests();
    h.finish();
    window.dispatchEvent(new StorageEvent("storage"));
    h.finish();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(attempts.calls).toEqual([]);
    attempts.stop();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
    // Neither row shows an error that needs its own Send.
    expect(h.queue.snapshot().map((row) => row.error)).toEqual([
      undefined,
      undefined,
    ]);
    expect(followUpStorage(scope).held("second")).toBe(false);
    expect(followUpStorage(scope).held("third")).toBe(false);
  }

  it("waits on a live window's hand-off when only a storage event reports its completion", async () => {
    const live = await followUpStorage(scope).owner();
    const { storage, handoff } = rowsBehind(live);
    const resuming = fixture(scope, [], true, true);
    await resuming.owner.ready;
    // No activity is running here when Resume lands.
    resuming.finish();
    await resuming.queue.resume("chat");
    await stillWaiting(resuming);
    storage.claim("chat", { ...handoff, complete: true });
    window.dispatchEvent(new StorageEvent("storage"));
    await sendsInOrder(resuming);
  });

  it.each(["storage event", "activity"])(
    "waits on a live window's hand-off when this window sees the turn end after Resume (completion by %s)",
    async (by) => {
      const live = await followUpStorage(scope).owner();
      const { storage, handoff } = rowsBehind(live);
      const resuming = fixture(scope, [], true, true);
      await resuming.owner.ready;
      await resuming.queue.resume("chat");
      // The turn ends here before the other window records completion.
      resuming.finish();
      await stillWaiting(resuming);
      if (by === "storage event") {
        storage.claim("chat", { ...handoff, complete: true });
        window.dispatchEvent(new StorageEvent("storage"));
      } else resuming.work(handoff.message, "done");
      await sendsInOrder(resuming);
    },
  );

  it("sends both rows once, in order, when completion is saved before Resume", async () => {
    const live = await followUpStorage(scope).owner();
    const { storage, handoff } = rowsBehind(live);
    storage.claim("chat", { ...handoff, complete: true });
    const resuming = fixture(scope, [], true, true);
    await resuming.owner.ready;
    resuming.finish();
    await resuming.queue.resume("chat");
    await sendsInOrder(resuming);
  });

  it.each([
    ["a closed window", "buzz-follow-up-window:closed"],
    ["a legacy hand-off with no owner", undefined],
  ])("still needs each row's own Send behind %s", async (_name, owner) => {
    rowsBehind(owner);
    const resuming = fixture(scope, [], true, true);
    await resuming.owner.ready;
    resuming.finish();
    await resuming.queue.resume("chat");
    await releasesSettled(scope);
    expect(resuming.send).not.toHaveBeenCalled();
    expect(resuming.queue.snapshot()[0]?.error).toBeTruthy();
    resuming.queue.sendNow("second");
    await vi.waitFor(() => expect(resuming.send).toHaveBeenCalledOnce());
    resuming.work(resuming.send.mock.results[0]?.value as string, "done");
    await releasesSettled(scope);
    // The next row does not follow on its own.
    expect(resuming.send).toHaveBeenCalledOnce();
    resuming.queue.sendNow("third");
    await vi.waitFor(() => expect(resuming.send).toHaveBeenCalledTimes(2));
    expect(resuming.send.mock.calls.map((call) => call[1])).toEqual([
      "Second",
      "Third",
    ]);
    expect(resuming.publish).toHaveBeenCalledTimes(2);
  });

  it("needs its own Send once the live window closes before its hand-off resolves", async () => {
    const live = "buzz-follow-up-window:closing";
    const closing = deferredVoid();
    void navigator.locks.request(live, () => closing.promise);
    rowsBehind(live);
    const resuming = fixture(scope, [], true, true);
    await resuming.owner.ready;
    await resuming.queue.resume("chat");
    resuming.finish();
    await stillWaiting(resuming);
    closing.resolve();
    await vi.waitFor(() =>
      expect(resuming.queue.snapshot()[0]?.error).toContain(
        "earlier queued message",
      ),
    );
    expect(resuming.send).not.toHaveBeenCalled();
    resuming.queue.sendNow("second");
    await vi.waitFor(() => expect(resuming.send).toHaveBeenCalledOnce());
    expect(resuming.send.mock.calls[0]?.[1]).toBe("Second");
  });

  it("saves the hold on later rows when Send now goes first, across another restart", async () => {
    const storage = followUpStorage(scope);
    storage.save({ ...dmMessage, id: "second", createdAt: 2 });
    storage.save({ ...dmMessage, id: "third", createdAt: 3 });
    storage.claim("chat", {
      id: "first",
      message: "f".repeat(64),
      recipients: [agent],
      owner: "buzz-follow-up-window:closed",
    });
    const restarted = fixture(scope, [], true, true);
    await restarted.owner.ready;
    restarted.finish();
    // Send now before Resume queue still replaces the unresolved hand-off.
    restarted.queue.sendNow("second");
    await vi.waitFor(() =>
      expect(restarted.queue.snapshot().map((row) => row.id)).toEqual([
        "third",
      ]),
    );
    expect(storage.held("third")).toBe(true);
    const sent = restarted.send.mock.results[0]?.value as string;
    restarted.work(sent, "done");
    await restarted.queue.resume("chat");
    await storage.lockChat("chat", async () => {});
    expect(restarted.send).toHaveBeenCalledOnce();

    const again = fixture(scope, [], true, true);
    await again.owner.ready;
    again.finish();
    expect(again.queue.snapshot()[0]?.error).toContain(
      "earlier queued message",
    );
    again.queue.resumeAfter(agent, { [sent]: "chat" });
    await again.queue.resume("chat");
    await storage.lockChat("chat", async () => {});
    expect(again.send).not.toHaveBeenCalled();
    again.queue.sendNow("third");
    await vi.waitFor(() => expect(again.send).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(storage.held("third")).toBe(false));
  });

  it("keeps later rows automatic when Send now goes past a live window's hand-off", async () => {
    const storage = followUpStorage(scope);
    const b = fixture(scope, [], true, true);
    await b.owner.ready;
    b.enqueue({ ...dmMessage, text: "first" });
    await admitted();
    b.finish();
    await vi.waitFor(() => expect(b.send).toHaveBeenCalledOnce());
    const first = b.send.mock.results[0]?.value as string;
    const a = fixture(scope, [], true, true);
    await a.owner.ready;
    const second = a.enqueue({ ...dmMessage, text: "second" });
    const third = a.enqueue({ ...dmMessage, text: "third" });
    await admitted();
    a.finish();
    await releasesSettled(scope);
    // B is alive and still handing off "first", so A waits for its own Send.
    expect(a.send).not.toHaveBeenCalled();
    // Send now replaces that hand-off's evidence, but B will report its own
    // turn, so the row behind it still follows automatically.
    a.queue.sendNow(second);
    await vi.waitFor(() => expect(a.send).toHaveBeenCalledOnce());
    expect(storage.held(third)).toBe(false);
    const sent = a.send.mock.results[0]?.value as string;
    b.work(first, "done");
    a.work(sent, "working");
    a.work(sent, "done");
    await vi.waitFor(() => expect(a.send).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(storage.has(third)).toBe(false));
    expect(storage.held(third)).toBe(false);
    expect(a.send).toHaveBeenCalledTimes(2);
    expect(a.send.mock.calls[1]?.[1]).toBe("third");
  });

  it("persists Stop when another window queued after this window stopped observing", async () => {
    const stopping = fixture(scope, [], true, true);
    const producing = fixture(scope, [], true, true);
    await Promise.all([stopping.owner.ready, producing.owner.ready]);
    producing.enqueue(dmMessage);
    await admitted();
    expect(stopping.queue.snapshot()).toEqual([]);
    await stopping.queue.pause("chat");
    producing.finish();
    await followUpStorage(scope).lockChat("chat", async () => {});
    expect(producing.send).not.toHaveBeenCalled();
    expect(savedPause(scope, "chat")).toBe(true);
  });

  it("keeps the saved pause if another window still has a waiting row", async () => {
    const first = fixture(scope, [], true, true);
    await first.owner.ready;
    const id = first.enqueue(dmMessage);
    await first.queue.pause("chat");
    const second = fixture(scope, [], true, true);
    await second.owner.ready;
    const remaining = second.enqueue({ ...dmMessage, text: "Still paused" });
    expect(first.queue.snapshot().map((row) => row.id)).toEqual([id]);
    first.queue.remove(id);
    await vi.waitFor(() => expect(followUpStorage(scope).has(id)).toBe(false));
    await followUpStorage(scope).lockChat("chat", async () => {});
    expect(followUpStorage(scope).has(remaining)).toBe(true);
    expect(savedPause(scope, "chat")).toBe(true);
  });

  it("keeps a restored successor held when the former owner's handoff is unresolved", async () => {
    const storage = followUpStorage(scope);
    storage.save({ ...dmMessage, id: "successor", createdAt: 2 });
    storage.claim("chat", {
      id: "first",
      message: "f".repeat(64),
      recipients: [agent],
      owner: "buzz-follow-up-window:closed",
    });
    writeSavedPause(scope, "chat");
    const restarted = fixture(scope, [], true, true);
    await restarted.owner.ready;
    restarted.finish();
    await restarted.queue.resume("chat");
    await storage.lockChat("chat", async () => {});
    expect(restarted.send).not.toHaveBeenCalled();
    expect(storage.has("successor")).toBe(true);
  });
});

describe("Stop pause review round", () => {
  it("keeps another window's next row paused after a row it was already sending at Stop", async () => {
    const sending = fixture(scope, [], true, true);
    await sending.owner.ready;
    sending.enqueue({ ...dmMessage, text: "First" });
    sending.enqueue({ ...dmMessage, text: "Second" });
    await admitted();
    const stopping = fixture(scope, [], true, true);
    await stopping.owner.ready;
    const gate = deferredVoid();
    const save = sending.save.getMockImplementation();
    sending.save.mockImplementation(async (...args) => {
      await gate.promise;
      return save?.(...args);
    });
    sending.finish();
    await vi.waitFor(() =>
      expect(sending.queue.snapshot()[0]?.sending).toBe(true),
    );
    // Accepted race (design §6): that row may still go out. The rows after
    // it must see the saved pause.
    const stopped = stopping.queue.pause("chat");
    gate.resolve();
    await stopped;
    expect(savedPause(scope, "chat")).toBe(true);
    const id = sending.send.mock.results[0]?.value as string;
    sending.work(id, "working");
    sending.work(id, "done");
    await followUpStorage(scope).lockChat("chat", async () => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sending.send).toHaveBeenCalledOnce();
    expect(
      followUpStorage(scope)
        .load()
        .map((row) => row.text),
    ).toEqual(["Second"]);
  });

  it("sees another window's row mid-handoff at Stop", async () => {
    const sending = fixture(scope, [], true, true);
    await sending.owner.ready;
    sending.enqueue({ ...dmMessage, text: "First" });
    sending.enqueue({ ...dmMessage, text: "Second" });
    await admitted();
    const stopping = fixture(scope, [], true, true);
    await stopping.owner.ready;
    const gate = deferredVoid();
    const save = sending.save.getMockImplementation();
    sending.save.mockImplementation(async (...args) => {
      await gate.promise;
      return save?.(...args);
    });
    sending.finish();
    await vi.waitFor(() =>
      expect(sending.queue.snapshot()[0]?.sending).toBe(true),
    );
    const stopped = stopping.queue.pause("chat");
    expect(stopping.queue.pauses().get("chat")).toEqual({
      sentBeforeStop: true,
    });
    gate.resolve();
    await stopped;
    expect(stopping.queue.pauses().get("chat")).toEqual({
      sentBeforeStop: true,
    });
  });

  it("holds another window's row still checking its recipients when Stop is pressed", async () => {
    const sending = fixture(scope, [], true, true);
    await sending.owner.ready;
    sending.enqueue({ ...dmMessage, text: "First" });
    sending.enqueue({ ...dmMessage, text: "Second" });
    await admitted();
    const stopping = fixture(scope, [], true, true);
    await stopping.owner.ready;
    const gate = deferredVoid();
    const refresh = sending.refresh.getMockImplementation();
    sending.refresh.mockImplementationOnce(async () => {
      await gate.promise;
      return refresh?.() as ReturnType<NonNullable<typeof refresh>>;
    });
    sending.finish();
    // The other window is still checking its first row's recipients.
    await vi.waitFor(() => expect(sending.refresh).toHaveBeenCalled());
    const stopped = stopping.queue.pause("chat");
    expect(stopping.queue.pauses().get("chat")).toEqual({});
    gate.resolve();
    await stopped;
    await releasesSettled(scope);
    // Design §6 accepts only a row already past those checks.
    expect(sending.send).not.toHaveBeenCalled();
    expect(sending.queue.pauses().has("chat")).toBe(true);
    expect(stopping.queue.pauses().get("chat")).toEqual({});
    expect(followUpStorage(scope).load()).toHaveLength(2);
  });

  it("puts a Send now still short of its handoff back in the paused queue at Stop", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    h.enqueue({ ...dmMessage, text: "First" });
    const second = h.enqueue({ ...dmMessage, text: "Correction" });
    const gate = deferredVoid();
    const refresh = h.refresh.getMockImplementation();
    h.refresh.mockImplementationOnce(async () => {
      await gate.promise;
      return refresh?.() as ReturnType<NonNullable<typeof refresh>>;
    });
    h.queue.sendNow(second);
    await vi.waitFor(() => expect(h.refresh).toHaveBeenCalled());
    void h.queue.pause("chat");
    expect(h.queue.pauses().get("chat")).toEqual({});
    gate.resolve();
    await followUpStorage(scope).lockChat("chat", async () => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.send).not.toHaveBeenCalled();
    expect(h.queue.snapshot().map((row) => row.text)).toEqual([
      "First",
      "Correction",
    ]);
    expect(h.queue.pauses().get("chat")).toEqual({});
    // A Send now after Stop still sends that one row.
    h.queue.sendNow(second);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    expect(h.send.mock.calls[0]?.[1]).toBe("Correction");
    expect(h.queue.pauses().has("chat")).toBe(true);
  });

  it("waits on the DM's agent, never the owner, when the owner mentions themselves", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    h.enqueue({ ...dmMessage, recipients: [viewer], text: "Note to self" });
    await admitted();
    h.enqueue({ ...dmMessage, text: "Next" });
    await admitted();
    expect(h.queue.snapshot()[0]?.recipients).toEqual([agent]);
    const restored = fixture(scope, [], false, true);
    expect(restored.queue.snapshot()[0]?.recipients).toEqual([agent]);
    h.finish();
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    const id = h.send.mock.results[0]?.value as string;
    h.work(id, "working");
    h.work(id, "done");
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    expect(h.send.mock.calls[1]?.[1]).toBe("Next");
  });

  it("resumes in a window with no composer mounted when another window resumes", async () => {
    // The resuming window never heard of the row, so only this one can send it.
    const other = fixture(scope, [], true, true);
    await other.owner.ready;
    const kept = fixture(scope, [], true, true);
    await kept.owner.ready;
    kept.enqueue(dmMessage);
    const unsubscribe = kept.queue.subscribe(() => {});
    await kept.queue.pause("chat");
    // Every composer unmounts.
    unsubscribe();
    await other.queue.resume("chat");
    expect(savedPause(scope, "chat")).toBe(false);
    window.dispatchEvent(new StorageEvent("storage"));
    expect(kept.queue.pauses().has("chat")).toBe(false);
    kept.finish();
    await vi.waitFor(() => expect(kept.send).toHaveBeenCalledOnce());
  });

  it("keeps a Resume it couldn't save in this window and says so", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    h.enqueue(dmMessage);
    await h.queue.pause("chat");
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    render(
      createElement(QueuedFollowUps, {
        session: h.session,
        channelId: "chat",
        disabled: false,
        focusComposer() {},
      }),
    );
    const request = navigator.locks.request.bind(navigator.locks);
    const failing = vi
      .spyOn(navigator.locks, "request")
      .mockImplementation(((name: string, ...rest: unknown[]) =>
        name.startsWith("buzz-follow-up-chat:")
          ? Promise.reject(new Error("Locks unavailable"))
          : (request as (...args: unknown[]) => Promise<unknown>)(
              name,
              ...rest,
            )) as typeof navigator.locks.request);
    fireEvent.click(screen.getByRole("button", { name: "Resume queue" }));
    await vi.waitFor(() =>
      expect(
        screen.getByText(
          "Queue resumed in this window only. Couldn’t save that, so other windows or a restart may keep it paused.",
        ),
      ).toBeTruthy(),
    );
    expect(savedPause(scope, "chat")).toBe(true);
    failing.mockRestore();
    h.finish();
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    expect(h.queue.pauses().has("chat")).toBe(false);
    expect(screen.queryByText(/paused after Stop/)).toBeNull();
  });

  it("honours another window's later Stop after a Resume this window couldn't save", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    h.enqueue(dmMessage);
    await h.queue.pause("chat");
    const request = navigator.locks.request.bind(navigator.locks);
    const failing = vi
      .spyOn(navigator.locks, "request")
      .mockImplementation(((name: string, ...rest: unknown[]) =>
        name.startsWith("buzz-follow-up-chat:")
          ? Promise.reject(new Error("Locks unavailable"))
          : (request as (...args: unknown[]) => Promise<unknown>)(
              name,
              ...rest,
            )) as typeof navigator.locks.request);
    await expect(h.queue.resume("chat")).rejects.toThrow("Locks unavailable");
    failing.mockRestore();
    expect(h.queue.pauses().has("chat")).toBe(false);
    // Another window presses Stop, and its storage event reaches this window.
    const other = fixture(scope, [], false, true);
    await other.owner.ready;
    await other.queue.pause("chat");
    window.dispatchEvent(pauseStorageEvent(scope));
    expect(h.queue.pauses().has("chat")).toBe(true);
    h.finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.send).not.toHaveBeenCalled();
  });
  const failChatLocks = () => {
    const request = navigator.locks.request.bind(navigator.locks);
    return vi
      .spyOn(navigator.locks, "request")
      .mockImplementation(((name: string, ...rest: unknown[]) =>
        name.startsWith("buzz-follow-up-chat:")
          ? Promise.reject(new Error("Locks unavailable"))
          : (request as (...args: unknown[]) => Promise<unknown>)(
              name,
              ...rest,
            )) as typeof navigator.locks.request);
  };

  it("holds automatic release after a failed Resume when another window's later Stop has no storage event yet", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    h.enqueue(dmMessage);
    await h.queue.pause("chat");
    const failing = failChatLocks();
    await expect(h.queue.resume("chat")).rejects.toThrow("Locks unavailable");
    failing.mockRestore();
    expect(h.queue.pauses().has("chat")).toBe(false);
    // Another window stops; its storage event never reaches this window.
    const other = fixture(scope, [], false, true);
    await other.owner.ready;
    await other.queue.pause("chat");
    h.finish();
    await releasesSettled(scope);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.queue.pauses().has("chat")).toBe(true);
    expect(h.queue.notices().get("chat")).toBeUndefined();
  });

  it("keeps a failed Resume through another window's ordinary enqueue", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    h.enqueue({ ...dmMessage, text: "First" });
    await h.queue.pause("chat");
    const failing = failChatLocks();
    await expect(h.queue.resume("chat")).rejects.toThrow("Locks unavailable");
    failing.mockRestore();
    const other = fixture(scope, [], false, true);
    await other.owner.ready;
    other.enqueue({ ...dmMessage, text: "Other" });
    await releasesSettled(scope);
    window.dispatchEvent(new StorageEvent("storage"));
    h.finish();
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    expect(h.send.mock.calls[0]?.[1]).toBe("First");
  });

  it("drops an earlier Send now after another window's Stop and Resume, and keeps queue order", async () => {
    const a = fixture(scope, [], false, true);
    await a.owner.ready;
    a.enqueue({ ...dmMessage, text: "First" });
    const correction = a.enqueue({ ...dmMessage, text: "Correction" });
    await admitted();
    const b = fixture(scope, [], false, true);
    await b.owner.ready;
    const gate = deferredVoid();
    const refresh = a.refresh.getMockImplementation();
    a.refresh.mockImplementationOnce(async () => {
      await gate.promise;
      return refresh?.() as ReturnType<NonNullable<typeof refresh>>;
    });
    a.queue.sendNow(correction);
    await vi.waitFor(() => expect(a.refresh).toHaveBeenCalled());
    // Both save before A's handoff takes the chat lock.
    const stopped = b.queue.pause("chat");
    const resumed = b.queue.resume("chat");
    gate.resolve();
    await Promise.all([stopped, resumed]);
    await releasesSettled(scope);
    // The agent is still busy: nothing jumps the queue.
    expect(a.send).not.toHaveBeenCalled();
    expect(
      followUpStorage(scope)
        .load()
        .map((row) => row.text),
    ).toEqual(["First", "Correction"]);
    window.dispatchEvent(new StorageEvent("storage"));
    a.finish();
    await vi.waitFor(() => expect(a.send).toHaveBeenCalledOnce());
    expect(a.send.mock.calls[0]?.[1]).toBe("First");
  });

  it("sends a Send now clicked after another window's saved Stop and keeps the rest paused", async () => {
    const a = fixture(scope, [], false, true);
    await a.owner.ready;
    a.enqueue({ ...dmMessage, text: "First" });
    const correction = a.enqueue({ ...dmMessage, text: "Correction" });
    await admitted();
    const b = fixture(scope, [], false, true);
    await b.owner.ready;
    await b.queue.pause("chat");
    a.queue.sendNow(correction);
    await vi.waitFor(() => expect(a.send).toHaveBeenCalledOnce());
    expect(a.send.mock.calls[0]?.[1]).toBe("Correction");
    expect(savedPause(scope, "chat")).toBe(true);
    expect(
      followUpStorage(scope)
        .load()
        .map((row) => row.text),
    ).toEqual(["First"]);
  });

  it("re-reads a row's saved text under the lock after its recipient checks", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    const id = h.enqueue({ ...dmMessage, text: "Draft" });
    const gate = deferredVoid();
    const refresh = h.refresh.getMockImplementation();
    h.refresh.mockImplementationOnce(async () => {
      await gate.promise;
      return refresh?.() as ReturnType<NonNullable<typeof refresh>>;
    });
    h.queue.sendNow(id);
    await vi.waitFor(() => expect(h.refresh).toHaveBeenCalled());
    // Another window saves an edit while this one checks recipients.
    const storage = followUpStorage(scope);
    const saved = storage.load()[0];
    if (!saved) throw new Error("Missing row");
    storage.save({ ...saved, text: "Edited" });
    gate.resolve();
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    expect(h.send.mock.calls[0]?.[1]).toBe("Edited");
  });

  it.each([
    ["the new row", "enqueue", true],
    ["the new row", "enqueue and Stop", true],
    ["the queue emptying", "enqueue", false],
    ["the queue emptying", "enqueue and Stop", true],
  ] as const)(
    "orders a new row and the queue emptying in another window by the chat lock: %s first (%s)",
    async (winner, race, held) => {
      const storage = followUpStorage(scope);
      // B opens before A queues, so only its own row and the saved record
      // tell it about the pause.
      const b = fixture(scope, [], false, true);
      await b.owner.ready;
      const a = fixture(scope, [], false, true);
      await a.owner.ready;
      const only = a.enqueue({ ...dmMessage, text: "Only" });
      await admitted();
      await a.queue.pause("chat");
      const gate = deferredVoid();
      const busy = storage.lockChat("chat", () => gate.promise);
      const empty = async () => {
        // A's last row leaves; its cleanup waits for the chat lock.
        void a.queue.remove(only);
        await new Promise((resolve) => setTimeout(resolve, 0));
      };
      if (winner === "the queue emptying") await empty();
      b.enqueue({ ...dmMessage, text: "New" });
      if (race === "enqueue and Stop") void b.queue.pause("chat");
      if (winner === "the new row") await empty();
      gate.resolve();
      await busy;
      await admitted();
      await releasesSettled(scope);
      b.finish();
      await releasesSettled(scope);
      expect(a.queue.snapshot()).toEqual([]);
      if (held) {
        expect(b.send).not.toHaveBeenCalled();
        expect(b.queue.pauses().has("chat")).toBe(true);
        expect(savedPause(scope, "chat")).toBe(true);
      } else {
        // The emptied queue ended the pause before the row read it.
        await vi.waitFor(() => expect(b.send).toHaveBeenCalledOnce());
        expect(storage.pauseState("chat")).toMatchObject({
          paused: false,
          generation: 1,
        });
      }
    },
  );

  it("refuses to edit a new row until its save takes the chat lock", async () => {
    const h = fixture(scope, [], true, true);
    await h.owner.ready;
    const gate = deferredVoid();
    const busy = followUpStorage(scope).lockChat("chat", () => gate.promise);
    const id = h.enqueue({ ...dmMessage, text: "New" });
    expect(() => h.queue.edit(id)).toThrow(
      "This message is still being queued. Try again.",
    );
    gate.resolve();
    await busy;
    await admitted();
    const lease = h.queue.edit(id);
    await lease.save("Edited");
    expect(followUpStorage(scope).load()[0]?.text).toBe("Edited");
  });

  it("warns about a message sent past Stop only when its handoff recorded one", async () => {
    const stopping = fixture(scope, [], true, true);
    await stopping.owner.ready;
    stopping.enqueue(dmMessage);
    await admitted();
    const storage = followUpStorage(scope);
    for (const message of [undefined, "f".repeat(64)]) {
      const held = deferredVoid();
      const busy = storage.lockChat("chat", () => held.promise);
      const stopped = stopping.queue.pause("chat");
      // Another window claims a row under the lock; its publish either threw
      // before recording a message, or recorded one.
      storage.claim("chat", {
        id: `other-${message ? "sent" : "claim"}`,
        recipients: [agent],
        owner: "buzz-follow-up-window:other",
        ...(message ? { message } : {}),
      });
      held.resolve();
      await busy;
      await stopped;
      expect(stopping.queue.pauses().get("chat")).toEqual(
        message ? { sentBeforeStop: true } : {},
      );
      await stopping.queue.resume("chat");
    }
  });

  it("keeps the went-out note visible after the chat's only row hands off", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const stopping = fixture(scope, [], true, true);
    await stopping.owner.ready;
    const only = stopping.enqueue(dmMessage);
    render(
      createElement(QueuedFollowUps, {
        session: stopping.session,
        channelId: "chat",
        disabled: false,
        focusComposer() {},
      }),
    );
    const storage = followUpStorage(scope);
    await releasesSettled(scope);
    const held = deferredVoid();
    const busy = storage.lockChat("chat", () => held.promise);
    const stopped = stopping.queue.pause("chat");
    // Another window, already past its checks, hands off the only row.
    storage.claim("chat", {
      id: only,
      message: "f".repeat(64),
      recipients: [agent],
      owner: "buzz-follow-up-window:other",
    });
    storage.remove(only);
    held.resolve();
    await busy;
    await stopped;
    act(() => {
      window.dispatchEvent(new StorageEvent("storage"));
    });
    await vi.waitFor(() => expect(stopping.queue.snapshot()).toEqual([]));
    await vi.waitFor(() =>
      expect(
        screen.getByText(
          "One queued message was already being sent when you pressed Stop and may still go out.",
        ),
      ).toBeTruthy(),
    );
  });

  it("retires the failed-Resume alert at a later Stop, and keeps it gone after another window's Resume", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    h.enqueue(dmMessage);
    await h.queue.pause("chat");
    render(
      createElement(QueuedFollowUps, {
        session: h.session,
        channelId: "chat",
        disabled: false,
        focusComposer() {},
      }),
    );
    const alert =
      "Queue resumed in this window only. Couldn’t save that, so other windows or a restart may keep it paused.";
    const failing = failChatLocks();
    fireEvent.click(screen.getByRole("button", { name: "Resume queue" }));
    await vi.waitFor(() => expect(screen.getByText(alert)).toBeTruthy());
    failing.mockRestore();
    await act(() => h.queue.pause("chat"));
    expect(screen.queryByText(alert)).toBeNull();
    const other = fixture(scope, [], false, true);
    await other.owner.ready;
    await other.queue.resume("chat");
    act(() => {
      window.dispatchEvent(new StorageEvent("storage"));
    });
    await releasesSettled(scope);
    expect(screen.queryByText(alert)).toBeNull();
  });
});

describe("Stop pause, chat-lock admission and recovery", () => {
  it("holds a row still validating after its old Outbox receipt disappeared", async () => {
    const a = fixture(scope, [], true, true);
    await a.owner.ready;
    const id = a.enqueue(dmMessage);
    await releasesSettled(scope);
    const entry = a.queue.snapshot().find((row) => row.id === id);
    if (!entry) throw new Error("Missing row");
    // Another window dismissed the old event. A still has its local ID
    // because receipt/removal notifications have not reached it.
    entry.deliveryId = "f".repeat(64);
    const b = fixture(scope, [], true, true);
    await b.owner.ready;
    const gate = deferredVoid();
    const refresh = a.refresh.getMockImplementation();
    a.refresh.mockImplementationOnce(async () => {
      await gate.promise;
      return refresh?.() as ReturnType<NonNullable<typeof refresh>>;
    });
    a.queue.sendNow(id);
    await vi.waitFor(() => expect(a.refresh).toHaveBeenCalled());
    const stopped = b.queue.pause("chat");
    gate.resolve();
    await stopped;
    await releasesSettled(scope);
    expect(a.send).not.toHaveBeenCalled();
    expect(followUpStorage(scope).has(id)).toBe(true);
  });

  it("tags a queued DM's agent when its profile isn't cached", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    h.coldProfiles();
    h.enqueue(dmMessage);
    await admitted();
    h.finish();
    await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
    const [event] = h.publish.mock.calls[0] as unknown as [
      { tags: string[][] },
    ];
    expect(event.tags).toContainEqual(["p", agent]);
  });

  it("clears the last Stop's note when a Stop finds no rows", async () => {
    const stopping = fixture(scope, [], true, true);
    await stopping.owner.ready;
    const only = stopping.enqueue(dmMessage);
    await admitted();
    const storage = followUpStorage(scope);
    await releasesSettled(scope);
    const held = deferredVoid();
    const busy = storage.lockChat("chat", () => held.promise);
    const stopped = stopping.queue.pause("chat");
    // Another window, already past its checks, hands off the only row.
    storage.claim("chat", {
      id: only,
      message: "f".repeat(64),
      recipients: [agent],
      owner: "buzz-follow-up-window:other",
    });
    storage.remove(only);
    held.resolve();
    await busy;
    await stopped;
    window.dispatchEvent(new StorageEvent("storage"));
    await vi.waitFor(() =>
      expect(stopping.queue.notices().get("chat")).toEqual({
        sentBeforeStop: true,
      }),
    );
    await stopping.queue.pause("chat");
    expect(stopping.queue.notices().get("chat")).toBeUndefined();
  });

  it("drops a Send now clicked before another window's Stop that saved ahead of this window's", async () => {
    const storage = followUpStorage(scope);
    const a = fixture(scope, [], false, true);
    await a.owner.ready;
    const id = a.enqueue(dmMessage);
    await admitted();
    const b = fixture(scope, [], false, true);
    await b.owner.ready;
    const gate = deferredVoid();
    const busy = storage.lockChat("chat", () => gate.promise);
    // B's Stop waits for the lock first; A's Stop waits behind it.
    const bStopped = b.queue.pause("chat");
    const aStopped = a.queue.pause("chat");
    // A's Send now, clicked before B's Stop is saved.
    a.queue.sendNow(id);
    gate.resolve();
    await busy;
    await bStopped;
    await aStopped;
    await releasesSettled(scope);
    a.finish();
    await releasesSettled(scope);
    expect(a.send).not.toHaveBeenCalled();
    expect(a.queue.snapshot().map((row) => row.id)).toEqual([id]);
  });

  it("clears the saved pause when the queue empties after a Resume this window couldn't save", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    const id = h.enqueue(dmMessage);
    await admitted();
    await h.queue.pause("chat");
    const request = navigator.locks.request.bind(navigator.locks);
    const failing = vi
      .spyOn(navigator.locks, "request")
      .mockImplementation(((name: string, ...rest: unknown[]) =>
        name.startsWith("buzz-follow-up-chat:")
          ? Promise.reject(new Error("Locks unavailable"))
          : (request as (...args: unknown[]) => Promise<unknown>)(
              name,
              ...rest,
            )) as typeof navigator.locks.request);
    await expect(h.queue.resume("chat")).rejects.toThrow("Locks unavailable");
    failing.mockRestore();
    expect(h.queue.notices().get("chat")).toEqual({ resumeUnsaved: true });
    expect(savedPause(scope, "chat")).toBe(true);
    await h.queue.remove(id);
    await releasesSettled(scope);
    expect(savedPause(scope, "chat")).toBe(false);
    expect(h.queue.notices().get("chat")).toBeUndefined();
  });

  it("keeps the alert for a Resume this window couldn't save after the last row leaves", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    const id = h.enqueue(dmMessage);
    await admitted();
    await h.queue.pause("chat");
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    render(
      createElement(QueuedFollowUps, {
        session: h.session,
        channelId: "chat",
        disabled: false,
        focusComposer() {},
      }),
    );
    const request = navigator.locks.request.bind(navigator.locks);
    vi.spyOn(navigator.locks, "request").mockImplementation(((
      name: string,
      ...rest: unknown[]
    ) =>
      name.startsWith("buzz-follow-up-chat:")
        ? Promise.reject(new Error("Locks unavailable"))
        : (request as (...args: unknown[]) => Promise<unknown>)(
            name,
            ...rest,
          )) as typeof navigator.locks.request);
    await act(async () => {
      await h.queue.resume("chat").catch(() => {});
    });
    // The pause could not be cleared either, so it is still saved.
    await act(async () => {
      await h.queue.remove(id);
    });
    await releasesSettled(scope).catch(() => {});
    expect(h.queue.snapshot()).toEqual([]);
    expect(savedPause(scope, "chat")).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain(
      "Queue resumed in this window only.",
    );
  });

  it("keeps the alert for a pause this window couldn't save after the last row leaves", async () => {
    const h = fixture(scope, [], false, true);
    await h.owner.ready;
    const id = h.enqueue(dmMessage);
    await admitted();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    render(
      createElement(QueuedFollowUps, {
        session: h.session,
        channelId: "chat",
        disabled: false,
        focusComposer() {},
      }),
    );
    const request = navigator.locks.request.bind(navigator.locks);
    vi.spyOn(navigator.locks, "request").mockImplementation(((
      name: string,
      ...rest: unknown[]
    ) =>
      name.startsWith("buzz-follow-up-chat:")
        ? Promise.reject(new Error("Locks unavailable"))
        : (request as (...args: unknown[]) => Promise<unknown>)(
            name,
            ...rest,
          )) as typeof navigator.locks.request);
    await act(async () => {
      await h.queue.pause("chat").catch(() => {});
    });
    await act(async () => {
      await h.queue.remove(id);
    });
    await releasesSettled(scope).catch(() => {});
    expect(h.queue.snapshot()).toEqual([]);
    expect(h.queue.pauses().get("chat")?.saveError).toBeDefined();
    expect(screen.getByRole("alert").textContent).toContain(
      "Queue paused in this window only.",
    );
  });

  it("reports a publication recorded after Stop for the row another window had already claimed", async () => {
    const stopping = fixture(scope, [], true, true);
    await stopping.owner.ready;
    stopping.enqueue(dmMessage);
    await admitted();
    const storage = followUpStorage(scope);
    await releasesSettled(scope);
    const claim = {
      id: "other",
      recipients: [agent],
      owner: "buzz-follow-up-window:other",
    };
    // Another window claimed its row and is publishing when Stop is pressed.
    storage.claim("chat", claim);
    const held = deferredVoid();
    const busy = storage.lockChat("chat", () => held.promise);
    const stopped = stopping.queue.pause("chat");
    storage.claim("chat", { ...claim, message: "f".repeat(64) });
    held.resolve();
    await busy;
    await stopped;
    expect(stopping.queue.pauses().get("chat")).toEqual({
      sentBeforeStop: true,
    });
  });
});

it("drops a row another window removed while this one held its lock before the handoff", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  const second = fixture();
  expect(second.queue.snapshot().map((row) => row.id)).toEqual([id]);
  await first.owner.ready;
  let reached!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const outbox = { ...first.owner.outbox };
  vi.spyOn(outbox, "recovery").mockImplementation(async () => {
    reached();
    await gate;
    return undefined;
  });
  Object.assign(first.session, { outbox });
  first.finish();
  await inFlight;
  const removed = second.queue.remove(id);
  open();
  await removed;
  await releasesSettled(scope);
  expect(first.send).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(second.queue.snapshot()).toEqual([]));
  expect(first.queue.snapshot()).toEqual([]);
  expect(followUpStorage(scope).has(id)).toBe(false);
  expect(followUpStorage(scope).removalRequested(id)).toBe(false);
});

it("tells the user a Remove came too late because another window already handed the message off", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  const second = fixture();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: second.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  await first.owner.ready;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  // The message is in the Outbox, but the row's cleanup fails: the row stays
  // with the message's delivery behind it.
  const outbox = { ...first.owner.outbox };
  vi.spyOn(outbox, "recover").mockImplementation(async () => {
    await gate;
    throw new Error("Could not clean up the queue");
  });
  Object.assign(first.session, { outbox });
  first.queue.sendNow(id);
  await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce());
  // This window has not heard of the handoff yet, so Remove is still enabled.
  expect(
    (
      screen.getByRole("button", {
        name: "Remove queued message",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(false);
  second.queue.remove(id);
  open();
  // The answer names the message it belongs to.
  expect((await screen.findByRole("status")).textContent).toBe(
    "“Remember this” Already sending, so it can’t be removed.",
  );
  expect(second.queue.snapshot().map((row) => row.id)).toEqual([id]);
  expect(followUpStorage(scope).has(id)).toBe(true);
  expect(followUpStorage(scope).removalRequested(id)).toBe(false);
  expect(first.send).toHaveBeenCalledOnce();
});

it("finishes a Remove another window saved and never completed", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  // The other window saved its Remove and closed before it took the lock.
  followUpStorage(scope).requestRemoval(id);
  window.dispatchEvent(new StorageEvent("storage"));
  await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
  expect(followUpStorage(scope).has(id)).toBe(false);
  expect(followUpStorage(scope).removalRequested(id)).toBe(false);
  first.finish();
  await releasesSettled(scope);
  expect(first.send).not.toHaveBeenCalled();
});

it("says a Remove came too late after another window's send cleans up its row", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  const second = fixture();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: second.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  await first.owner.ready;
  // The first window's send waits in the outbox while the second's Remove
  // is clicked: the message is already handed off.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const outbox = { ...first.owner.outbox };
  const recover = outbox.recover.bind(outbox);
  vi.spyOn(outbox, "recover").mockImplementation(async (...args) => {
    await gate;
    return recover(...args);
  });
  Object.assign(first.session, { outbox });
  first.queue.sendNow(id);
  await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce());
  const remove = screen.getByRole("button", { name: "Remove queued message" });
  expect((remove as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(remove);
  open();
  // The send lands and the row's normal cleanup removes it everywhere.
  await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
  await vi.waitFor(() => expect(second.queue.snapshot()).toEqual([]));
  expect(followUpStorage(scope).has(id)).toBe(false);
  expect(first.publish).toHaveBeenCalledOnce();
  // The click was not silent, and its answer outlives the row.
  expect(
    (await screen.findByText("Already sending, so it can’t be removed."))
      .closest("[role]")
      ?.getAttribute("role"),
  ).toBe("status");
});

it("says a Remove from a stale window found its row no longer queued after the send cleaned up", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  const second = fixture();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: second.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  await first.owner.ready;
  // The first window's send waits in the outbox while the second's Remove
  // is clicked: the message is already handed off.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const outbox = { ...first.owner.outbox };
  const recover = outbox.recover.bind(outbox);
  vi.spyOn(outbox, "recover").mockImplementation(async (...args) => {
    await gate;
    return recover(...args);
  });
  Object.assign(first.session, { outbox });
  first.queue.sendNow(id);
  await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce());
  const remove = screen.getByRole("button", { name: "Remove queued message" });
  expect((remove as HTMLButtonElement).disabled).toBe(false);
  open();
  // The send lands and the row's normal cleanup removes it everywhere.
  await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
  expect(followUpStorage(scope).has(id)).toBe(false);
  expect(first.publish).toHaveBeenCalledOnce();
  expect(second.queue.snapshot().map((row) => row.id)).toEqual([id]);
  expect(remove.isConnected).toBe(true);
  fireEvent.click(remove);
  await vi.waitFor(() => expect(second.queue.snapshot()).toEqual([]));
  // The click was not silent, and its answer outlives the row. Once the
  // receipt is gone this window cannot tell a send from a Remove elsewhere,
  // so the note is neutral.
  expect(
    (await screen.findByText("This message is no longer queued."))
      .closest("[role]")
      ?.getAttribute("role"),
  ).toBe("status");
  expect(screen.queryByText("Already sending, so it can’t be removed.")).toBe(
    null,
  );
});

it("says a stale window's Remove came too late when the outbox still holds the send", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  const second = fixture();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: second.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  await first.owner.ready;
  // The first window's send waits in the outbox while the second's Remove
  // is clicked: the message is already handed off.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const outbox = { ...first.owner.outbox };
  const recover = outbox.recover.bind(outbox);
  vi.spyOn(outbox, "recover").mockImplementation(async (...args) => {
    await gate;
    return recover(...args);
  });
  Object.assign(first.session, { outbox });
  first.queue.sendNow(id);
  await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce());
  const remove = screen.getByRole("button", { name: "Remove queued message" });
  expect((remove as HTMLButtonElement).disabled).toBe(false);
  open();
  // The send lands and the row's normal cleanup removes it everywhere.
  await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
  expect(followUpStorage(scope).has(id)).toBe(false);
  expect(first.publish).toHaveBeenCalledOnce();
  expect(second.queue.snapshot().map((row) => row.id)).toEqual([id]);
  expect(remove.isConnected).toBe(true);
  // This window's outbox still holds the send's receipt, so it knows.
  const receipt = (await first.owner.outbox.recovery(
    followUpRecovery(id).key,
  )) ?? { event: { id: "sent" } };
  Object.assign(second.session, {
    outbox: { ...second.session.outbox, recovery: async () => receipt },
  });
  fireEvent.click(remove);
  await vi.waitFor(() => expect(second.queue.snapshot()).toEqual([]));
  expect(
    (await screen.findByText("Already sending, so it can’t be removed."))
      .closest("[role]")
      ?.getAttribute("role"),
  ).toBe("status");
  expect(screen.queryByText("This message is no longer queued.")).toBe(null);
});

it("reports the outcome of a second stale Remove after a previous Remove was too late", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  const nextId = first.enqueue();
  await admitted();
  const second = fixture();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: second.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  await first.owner.ready;
  // The first window's send waits in the outbox while the second's Remove
  // is clicked: the message is already handed off.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const outbox = { ...first.owner.outbox };
  const recover = outbox.recover.bind(outbox);
  vi.spyOn(outbox, "recover").mockImplementation(async (...args) => {
    await gate;
    return recover(...args);
  });
  Object.assign(first.session, { outbox });
  first.queue.sendNow(id);
  await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce());
  const remove = screen.getAllByRole("button", {
    name: "Remove queued message",
  })[0] as HTMLButtonElement;
  expect((remove as HTMLButtonElement).disabled).toBe(false);
  open();
  // The send lands and the row's normal cleanup removes it everywhere.
  await vi.waitFor(() =>
    expect(first.queue.snapshot().map((row) => row.id)).toEqual([nextId]),
  );
  expect(followUpStorage(scope).has(id)).toBe(false);
  expect(first.publish).toHaveBeenCalledOnce();
  expect(second.queue.snapshot().map((row) => row.id)).toEqual([id, nextId]);
  expect(remove.isConnected).toBe(true);
  // This window's outbox still holds the send's receipt, so it knows.
  const receipt = (await first.owner.outbox.recovery(
    followUpRecovery(id).key,
  )) ?? { event: { id: "sent" } };
  Object.assign(second.session, {
    outbox: {
      ...second.session.outbox,
      recovery: async (key: string) =>
        key === followUpRecovery(id).key ? receipt : undefined,
    },
  });
  fireEvent.click(remove);
  await vi.waitFor(() =>
    expect(second.queue.snapshot().map((row) => row.id)).toEqual([nextId]),
  );
  expect(
    (await screen.findByText("Already sending, so it can’t be removed."))
      .closest("[role]")
      ?.getAttribute("role"),
  ).toBe("status");
  await first.queue.remove(nextId);
  expect(followUpStorage(scope).has(nextId)).toBe(false);
  expect(first.publish).toHaveBeenCalledOnce();
  expect(second.queue.snapshot().map((row) => row.id)).toEqual([nextId]);
  fireEvent.click(
    screen.getByRole("button", { name: "Remove queued message" }),
  );
  await vi.waitFor(() => expect(second.queue.snapshot()).toEqual([]));
  expect(
    (await screen.findByText("This message is no longer queued."))
      .closest("[role]")
      ?.getAttribute("role"),
  ).toBe("status");
  expect(screen.queryByText("Already sending, so it can’t be removed.")).toBe(
    null,
  );
});

it("reports a late Remove when cleanup occurs between the existence and sending reads", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  const second = fixture();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: second.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  await first.owner.ready;
  // The first window's send waits in the outbox while the second's Remove
  // is clicked: the message is already handed off.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const outbox = { ...first.owner.outbox };
  const recover = outbox.recover.bind(outbox);
  vi.spyOn(outbox, "recover").mockImplementation(async (...args) => {
    await gate;
    return recover(...args);
  });
  Object.assign(first.session, { outbox });
  first.queue.sendNow(id);
  await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce());
  const remove = screen.getByRole("button", { name: "Remove queued message" });
  expect((remove as HTMLButtonElement).disabled).toBe(false);
  const rowKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  const getItem = Storage.prototype.getItem;
  const read = vi
    .spyOn(Storage.prototype, "getItem")
    .mockImplementation(function (this: Storage, key: string) {
      const value = getItem.call(this, key);
      if (key === rowKey) {
        read.mockRestore();
        // Window B observes the row, then window A clears its queue record
        // before B's second read. A still owns the row lock.
        expect(JSON.parse(value ?? "null")?.sending).toBe(true);
        this.removeItem(rowKey);
        open();
      }
      return value;
    });
  fireEvent.click(remove);
  await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
  await vi.waitFor(() => expect(second.queue.snapshot()).toEqual([]));
  expect(followUpStorage(scope).has(id)).toBe(false);
  expect(first.publish).toHaveBeenCalledOnce();
  // The click was not silent, and its answer outlives the row. Once the
  // receipt is gone this window cannot tell a send from a Remove elsewhere,
  // so the note is neutral.
  expect(screen.getByRole("status")).toBeTruthy();
});

it("reports an overlapping Remove while another window claims the still-queued row", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  const second = fixture();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: second.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  const remove = screen.getByRole("button", { name: "Remove queued message" });
  const handoffKey = `buzz-view.v1:${JSON.stringify([scope, "follow-up-handoff:chat"])}`;
  const setItem = Storage.prototype.setItem;
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key: string, value: string) {
      setItem.call(this, key, value);
      if (key === handoffKey) {
        write.mockRestore();
        // Window A passed its last check. Window B sees the row before A
        // writes the row's sending flag and transfers it to the Outbox.
        expect(followUpStorage(scope).isSending(id)).toBe(false);
        fireEvent.click(remove);
        expect(followUpStorage(scope).removalRequested(id)).toBe(true);
      }
    });
  first.queue.sendNow(id);
  await vi.waitFor(() => expect(first.publish).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(second.queue.snapshot()).toEqual([]));
  expect(followUpStorage(scope).has(id)).toBe(false);
  expect(screen.getByRole("status")).toBeTruthy();
});

it("keeps both distinct Remove outcomes when both rows settle within one render", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  // Distinct subjects, so each answer can be checked against its own row.
  const nextId = first.enqueue({ ...message, text: "Second thought" });
  await admitted();
  const second = fixture();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: second.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  await first.owner.ready;
  // The first window's send waits in the outbox while the second's Remove
  // is clicked: the message is already handed off.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const outbox = { ...first.owner.outbox };
  const recover = outbox.recover.bind(outbox);
  vi.spyOn(outbox, "recover").mockImplementation(async (...args) => {
    await gate;
    return recover(...args);
  });
  Object.assign(first.session, { outbox });
  first.queue.sendNow(id);
  await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce());
  const remove = screen.getAllByRole("button", {
    name: "Remove queued message",
  })[0] as HTMLButtonElement;
  expect((remove as HTMLButtonElement).disabled).toBe(false);
  open();
  // The send lands and the row's normal cleanup removes it everywhere.
  await vi.waitFor(() =>
    expect(first.queue.snapshot().map((row) => row.id)).toEqual([nextId]),
  );
  expect(followUpStorage(scope).has(id)).toBe(false);
  expect(first.publish).toHaveBeenCalledOnce();
  expect(second.queue.snapshot().map((row) => row.id)).toEqual([id, nextId]);
  expect(remove.isConnected).toBe(true);
  // This window's outbox still holds the send's receipt, so it knows.
  const receipt = (await first.owner.outbox.recovery(
    followUpRecovery(id).key,
  )) ?? { event: { id: "sent" } };
  let settleOutcomes!: () => void;
  const pendingOutcomes = new Promise<void>((resolve) => {
    settleOutcomes = resolve;
  });
  const recoverOutcome = vi.fn(async (key: string) => {
    await pendingOutcomes;
    return key === followUpRecovery(id).key ? receipt : undefined;
  });
  Object.assign(second.session, {
    outbox: {
      ...second.session.outbox,
      recovery: recoverOutcome,
    },
  });
  await first.queue.remove(nextId);
  expect(followUpStorage(scope).has(nextId)).toBe(false);
  expect(first.publish).toHaveBeenCalledOnce();
  const [firstRemove, nextRemove] = screen.getAllByRole("button", {
    name: "Remove queued message",
  }) as [HTMLButtonElement, HTMLButtonElement];
  fireEvent.click(firstRemove);
  await vi.waitFor(() =>
    expect(recoverOutcome).toHaveBeenCalledWith(followUpRecovery(id).key),
  );
  fireEvent.click(nextRemove);
  await vi.waitFor(() =>
    expect(recoverOutcome).toHaveBeenCalledWith(followUpRecovery(nextId).key),
  );
  await act(async () => {
    settleOutcomes();
    await vi.waitFor(() => expect(second.queue.snapshot()).toEqual([]));
  });
  expect(
    screen
      .getByText("This message is no longer queued.")
      .closest("[role=status]")?.textContent,
  ).toContain("Second thought");
  expect(
    screen
      .getByText("Already sending, so it can’t be removed.")
      .closest("[role=status]")?.textContent,
  ).toContain("Remember this");
});

it("distinguishes two attachment-only Remove outcomes", async () => {
  const first = fixture();
  const attachment = {
    name: "notes.txt",
    url: `https://relay.example/media/${"b".repeat(64)}.txt`,
    type: "text/plain",
    size: 32,
    sha256: "b".repeat(64),
  };
  const id = first.enqueue({ ...message, text: "", attachments: [attachment] });
  await admitted();
  const nextId = first.enqueue({
    ...message,
    text: "",
    attachments: [{ ...attachment, name: "agenda.txt" }],
  });
  await admitted();
  const second = fixture();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: second.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  await first.owner.ready;
  // The first window's send waits in the outbox while the second's Remove
  // is clicked: the message is already handed off.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const outbox = { ...first.owner.outbox };
  const recover = outbox.recover.bind(outbox);
  vi.spyOn(outbox, "recover").mockImplementation(async (...args) => {
    await gate;
    return recover(...args);
  });
  Object.assign(first.session, { outbox });
  first.queue.sendNow(id);
  await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce());
  const remove = screen.getAllByRole("button", {
    name: "Remove queued message",
  })[0] as HTMLButtonElement;
  expect((remove as HTMLButtonElement).disabled).toBe(false);
  open();
  // The send lands and the row's normal cleanup removes it everywhere.
  await vi.waitFor(() =>
    expect(first.queue.snapshot().map((row) => row.id)).toEqual([nextId]),
  );
  expect(followUpStorage(scope).has(id)).toBe(false);
  expect(first.publish).toHaveBeenCalledOnce();
  expect(second.queue.snapshot().map((row) => row.id)).toEqual([id, nextId]);
  expect(remove.isConnected).toBe(true);
  // This window's outbox still holds the send's receipt, so it knows.
  const receipt = (await first.owner.outbox.recovery(
    followUpRecovery(id).key,
  )) ?? { event: { id: "sent" } };
  let settleOutcomes!: () => void;
  const pendingOutcomes = new Promise<void>((resolve) => {
    settleOutcomes = resolve;
  });
  const recoverOutcome = vi.fn(async (key: string) => {
    await pendingOutcomes;
    return key === followUpRecovery(id).key ? receipt : undefined;
  });
  Object.assign(second.session, {
    outbox: {
      ...second.session.outbox,
      recovery: recoverOutcome,
    },
  });
  await first.queue.remove(nextId);
  expect(followUpStorage(scope).has(nextId)).toBe(false);
  expect(first.publish).toHaveBeenCalledOnce();
  const [firstRemove, nextRemove] = screen.getAllByRole("button", {
    name: "Remove queued message",
  }) as [HTMLButtonElement, HTMLButtonElement];
  fireEvent.click(firstRemove);
  await vi.waitFor(() =>
    expect(recoverOutcome).toHaveBeenCalledWith(followUpRecovery(id).key),
  );
  fireEvent.click(nextRemove);
  await vi.waitFor(() =>
    expect(recoverOutcome).toHaveBeenCalledWith(followUpRecovery(nextId).key),
  );
  await act(async () => {
    settleOutcomes();
    await vi.waitFor(() => expect(second.queue.snapshot()).toEqual([]));
  });
  expect(
    screen
      .getByText("This message is no longer queued.")
      .closest("[role=status]")?.textContent,
  ).toContain("agenda.txt");
  expect(
    screen
      .getByText("Already sending, so it can’t be removed.")
      .closest("[role=status]")?.textContent,
  ).toContain("notes.txt");
});

it("reports the overlapping Remove even if a third window clicks the stale row", async () => {
  const first = fixture();
  const id = first.enqueue();
  await admitted();
  const second = fixture();
  const third = fixture();
  const storage = followUpStorage(scope);
  const outbox = { ...first.owner.outbox };
  const recover = outbox.recover.bind(outbox);
  let thirdRequested = false;
  vi.spyOn(outbox, "recover").mockImplementation(async (...args) => {
    const result = await recover(...args);
    // Normal send cleanup removed the row and B's request. C's stale view
    // is still clickable while A holds the row lock.
    expect(storage.has(id)).toBe(false);
    expect(storage.removalRequested(id)).toBe(false);
    expect(third.queue.snapshot().map(({ id }) => id)).toEqual([id]);
    third.queue.remove(id);
    expect(storage.removalRequested(id)).toBe(true);
    thirdRequested = true;
    return result;
  });
  Object.assign(first.session, { outbox });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: second.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  const remove = screen.getByRole("button", { name: "Remove queued message" });
  const handoffKey = `buzz-view.v1:${JSON.stringify([scope, "follow-up-handoff:chat"])}`;
  const setItem = Storage.prototype.setItem;
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key: string, value: string) {
      setItem.call(this, key, value);
      if (key === handoffKey) {
        write.mockRestore();
        // Window A passed its last check. Window B sees the row before A
        // writes the row's sending flag and transfers it to the Outbox.
        expect(followUpStorage(scope).isSending(id)).toBe(false);
        fireEvent.click(remove);
        expect(followUpStorage(scope).removalRequested(id)).toBe(true);
      }
    });
  first.queue.sendNow(id);
  await vi.waitFor(() => expect(first.publish).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(second.queue.snapshot()).toEqual([]));
  expect(followUpStorage(scope).has(id)).toBe(false);
  await vi.waitFor(() => expect(third.queue.snapshot()).toEqual([]));
  expect(thirdRequested).toBe(true);
  expect(screen.getByRole("status")).toBeTruthy();
});

it("names both files when attachment-only Remove outcomes settle together", async () => {
  const first = fixture();
  const file = {
    url: `https://relay.example/media/${"b".repeat(64)}.txt`,
    type: "text/plain",
    size: 32,
    sha256: "b".repeat(64),
  };
  const id = first.enqueue({
    ...message,
    text: "",
    attachments: [{ ...file, name: "agenda.txt" }],
  });
  await admitted();
  const nextId = first.enqueue({
    ...message,
    text: "",
    attachments: [{ ...file, name: "notes.txt" }],
  });
  await admitted();
  const second = fixture();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: second.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  await first.owner.ready;
  // The first window's send waits in the outbox while the second's Remove
  // is clicked: the message is already handed off.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const outbox = { ...first.owner.outbox };
  const recover = outbox.recover.bind(outbox);
  vi.spyOn(outbox, "recover").mockImplementation(async (...args) => {
    await gate;
    return recover(...args);
  });
  Object.assign(first.session, { outbox });
  first.queue.sendNow(id);
  await vi.waitFor(() => expect(first.send).toHaveBeenCalledOnce());
  const remove = screen.getAllByRole("button", {
    name: "Remove queued message",
  })[0] as HTMLButtonElement;
  expect((remove as HTMLButtonElement).disabled).toBe(false);
  open();
  // The send lands and the row's normal cleanup removes it everywhere.
  await vi.waitFor(() =>
    expect(first.queue.snapshot().map((row) => row.id)).toEqual([nextId]),
  );
  expect(followUpStorage(scope).has(id)).toBe(false);
  expect(first.publish).toHaveBeenCalledOnce();
  expect(second.queue.snapshot().map((row) => row.id)).toEqual([id, nextId]);
  expect(remove.isConnected).toBe(true);
  // This window's outbox still holds the send's receipt, so it knows.
  const receipt = (await first.owner.outbox.recovery(
    followUpRecovery(id).key,
  )) ?? { event: { id: "sent" } };
  let settleOutcomes!: () => void;
  const pendingOutcomes = new Promise<void>((resolve) => {
    settleOutcomes = resolve;
  });
  const recoverOutcome = vi.fn(async (key: string) => {
    await pendingOutcomes;
    return key === followUpRecovery(id).key ? receipt : undefined;
  });
  Object.assign(second.session, {
    outbox: {
      ...second.session.outbox,
      recovery: recoverOutcome,
    },
  });
  await first.queue.remove(nextId);
  expect(followUpStorage(scope).has(nextId)).toBe(false);
  expect(first.publish).toHaveBeenCalledOnce();
  const [firstRemove, nextRemove] = screen.getAllByRole("button", {
    name: "Remove queued message",
  }) as [HTMLButtonElement, HTMLButtonElement];
  fireEvent.click(firstRemove);
  await vi.waitFor(() =>
    expect(recoverOutcome).toHaveBeenCalledWith(followUpRecovery(id).key),
  );
  fireEvent.click(nextRemove);
  await vi.waitFor(() =>
    expect(recoverOutcome).toHaveBeenCalledWith(followUpRecovery(nextId).key),
  );
  await act(async () => {
    settleOutcomes();
    await vi.waitFor(() => expect(second.queue.snapshot()).toEqual([]));
  });
  expect(
    screen
      .getByText("This message is no longer queued.")
      .closest("[role=status]")?.textContent,
  ).toContain("notes.txt");
  expect(
    screen
      .getByText("Already sending, so it can’t be removed.")
      .closest("[role=status]")?.textContent,
  ).toContain("agenda.txt");
});

it("keeps an attachment queued under a workspace hold when a turn starts during admission", async () => {
  const h = fixture();
  h.finish();
  const release = h.queue.hold("chat");
  const gate = deferredVoid();
  const storage = followUpStorage(scope);
  const busy = storage.lockChat("chat", () => gate.promise);
  const id = h.enqueue({
    ...message,
    attachments: [
      {
        name: "notes.txt",
        url: `https://relay.example/media/${"b".repeat(64)}.txt`,
        type: "text/plain",
        size: 32,
        sha256: "b".repeat(64),
      },
    ],
  });
  expect(h.admission()).toBeInstanceOf(Promise);
  h.work("new-turn", "working");
  gate.resolve();
  await busy;
  await admitted();
  expect(storage.has(id)).toBe(true);
  expect(h.send).not.toHaveBeenCalled();

  h.work("new-turn", "done");
  await releasesSettled(scope);
  expect(h.send).not.toHaveBeenCalled();
  expect(storage.has(id)).toBe(true);

  release();
  await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
});

it("sends an attachment from a confirmed view of an idle held chat once admission finishes", async () => {
  const h = fixture();
  h.finish();
  const release = h.queue.hold("chat");
  const gate = deferredVoid();
  const storage = followUpStorage(scope);
  const busy = storage.lockChat("chat", () => gate.promise);
  h.enqueue({
    ...message,
    attachments: [
      {
        name: "notes.txt",
        url: `https://relay.example/media/${"b".repeat(64)}.txt`,
        type: "text/plain",
        size: 32,
        sha256: "b".repeat(64),
      },
    ],
  });
  expect(h.admission()).toBeInstanceOf(Promise);
  gate.resolve();
  await busy;
  await admitted();
  // Nothing was queued before it and no turn started: the hold doesn't keep it.
  await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
  release();
  await releasesSettled(scope);
  expect(h.publish).toHaveBeenCalledOnce();
});

it("holds later automatic rows while a live owner's earlier send is unfinished, then lets them follow", async () => {
  const storage = followUpStorage(scope);
  const firstWindow = fixture(scope, [], true, true);
  await firstWindow.owner.ready;
  const relay = deferredVoid();
  const accepted: string[] = [];
  firstWindow.publish.mockImplementationOnce(async () => {
    await relay.promise;
    accepted.push("first");
  });
  const first = firstWindow.enqueue({ ...dmMessage, text: "first" });
  await admitted();
  firstWindow.finish();
  await vi.waitFor(() => expect(firstWindow.publish).toHaveBeenCalledOnce());
  await releasesSettled(scope);
  expect(storage.has(first)).toBe(false);
  expect(accepted).toEqual([]);

  const secondWindow = fixture(scope, [], true, true);
  await secondWindow.owner.ready;
  const second = secondWindow.enqueue({ ...dmMessage, text: "second" });
  const third = secondWindow.enqueue({ ...dmMessage, text: "third" });
  await admitted();
  secondWindow.finish();
  await releasesSettled(scope);
  expect(secondWindow.send).not.toHaveBeenCalled();

  secondWindow.queue.sendNow(second);
  await vi.waitFor(() => expect(secondWindow.publish).toHaveBeenCalledOnce());
  const sent = secondWindow.send.mock.results[0]?.value as string;
  secondWindow.work(sent, "working");
  secondWindow.work(sent, "done");
  await releasesSettled(scope);
  expect(accepted).toEqual([]);
  expect(secondWindow.publish).toHaveBeenCalledOnce();
  expect(storage.has(third)).toBe(true);

  relay.resolve();
  await vi.waitFor(() => expect(accepted).toEqual(["first"]));
  // Once that earlier work finishes, the row behind it follows on its own.
  firstWindow.work(firstWindow.send.mock.results[0]?.value as string, "done");
  await releasesSettled(scope);
  // The browser tells the second window about the first one's write.
  window.dispatchEvent(new StorageEvent("storage"));
  await vi.waitFor(() => expect(storage.has(third)).toBe(false));
  expect(secondWindow.publish).toHaveBeenCalledTimes(2);
  expect(secondWindow.send.mock.calls.map((call) => call[1])).toEqual([
    "second",
    "third",
  ]);
  expect(storage.held(third)).toBe(false);
});

it("never publishes a queued row after its edited content was accepted by a gate", async () => {
  const h = fixture();
  const id = h.enqueue();
  await admitted();
  const storage = followUpStorage(scope);
  const edit = h.queue.edit(id);
  const rowKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  const remove = Storage.prototype.removeItem;
  const fault = vi
    .spyOn(Storage.prototype, "removeItem")
    .mockImplementation(function (this: Storage, key: string) {
      if (key === rowKey) throw new Error("queue storage unavailable");
      return remove.call(this, key);
    });
  const gate = vi.fn((text: string) => {
    h.session.messages.send("chat", text, [agent], []);
    return true;
  });
  try {
    await edit.save("Edited version", gate).catch(() => {});
  } finally {
    fault.mockRestore();
  }
  // The user leaves the editor after the failed save. The gate already owns
  // the edited message, so the old queued version must never go out as well.
  edit.cancel();
  h.finish();
  await releasesSettled(scope);
  const submitted = h.send.mock.calls.map((call) => call[1]);
  if (submitted.includes("Edited version"))
    expect(submitted).toEqual(["Edited version"]);
  else if (submitted.length) expect(submitted).toEqual([message.text]);
  else expect(storage.has(id)).toBe(true);
});

it("does not offer a gate-owned row to Send now after reopening", async () => {
  const h = fixture();
  const id = h.enqueue();
  await admitted();
  const edit = h.queue.edit(id);
  const rowKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  const remove = Storage.prototype.removeItem;
  const fault = vi
    .spyOn(Storage.prototype, "removeItem")
    .mockImplementation(function (this: Storage, key: string) {
      if (key === rowKey) throw new Error("queue storage unavailable");
      return remove.call(this, key);
    });
  const gate = vi.fn((text: string) => {
    h.session.messages.send("chat", text, [agent], []);
    return true;
  });
  try {
    await edit.save("Edited version", gate).catch(() => {});
  } finally {
    fault.mockRestore();
  }
  expect(h.send.mock.calls.map((call) => call[1])).toEqual(["Edited version"]);
  edit.cancel();
  const reopened = fixture();
  await reopened.owner.ready;
  reopened.finish();
  reopened.queue.sendNow(id);
  await releasesSettled(scope);
  expect(reopened.send.mock.calls.map((call) => call[1])).toEqual([]);
});

it.each(["cleanup failure", "cleanup and hold write failure"])(
  "keeps a gate-owned original from publishing in another window after %s",
  async (failure) => {
    const other = fixture(scope, [], true);
    const id = other.enqueue();
    await admitted();
    const editor = fixture(scope, [], true);
    await Promise.all([editor.owner.ready, other.owner.ready]);
    const edit = editor.queue.edit(id);
    const storage = followUpStorage(scope);
    const rowKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
    const remove = Storage.prototype.removeItem;
    const fault = vi
      .spyOn(Storage.prototype, "removeItem")
      .mockImplementation(function (this: Storage, key: string) {
        if (key === rowKey) throw new Error("queue storage unavailable");
        return remove.call(this, key);
      });
    const full =
      failure === "cleanup and hold write failure"
        ? failNewKeys("follow-up-held")
        : undefined;
    try {
      await edit
        .save("Edited version", (text) => {
          editor.session.messages.send("chat", text, [agent], []);
          return true;
        })
        .catch(() => {});
    } finally {
      fault.mockRestore();
      full?.mockRestore();
    }
    edit.cancel();
    if (failure === "cleanup failure") {
      window.dispatchEvent(new StorageEvent("storage"));
      if (storage.has(id)) other.queue.sendNow(id);
    } else {
      other.finish();
    }
    await releasesSettled(scope);
    const submitted = [editor, other].flatMap(({ send }) =>
      send.mock.calls.map((call) => call[1]),
    );
    if (submitted.includes("Edited version"))
      expect(submitted).toEqual(["Edited version"]);
    else if (submitted.length) expect(submitted).toEqual([message.text]);
    else expect(storage.has(id)).toBe(true);
  },
);

it("honors a pending Remove before a queued edit can transfer delivery to a gate", async () => {
  const other = fixture(scope, [], true);
  const id = other.enqueue();
  await admitted();
  const editor = fixture(scope, [], true);
  await Promise.all([editor.owner.ready, other.owner.ready]);
  const edit = editor.queue.edit(id);
  const storage = followUpStorage(scope);
  const open = deferredVoid();
  const busy = storage.lock(id, () => open.promise);
  const save = edit.save("Edited version", (text) => {
    editor.session.messages.send("chat", text, [agent], []);
    return true;
  });
  other.queue.remove(id);
  expect(storage.removalRequested(id)).toBe(true);
  open.resolve();
  await busy;
  await save.catch(() => {});
  await vi.waitFor(() => expect(storage.has(id)).toBe(false));
  expect(editor.send).not.toHaveBeenCalled();
  expect(other.send).not.toHaveBeenCalled();
});

it("keeps an allowed edit retryable when its longer text can't be saved", async () => {
  const h = fixture();
  const id = h.enqueue();
  await admitted();
  const edit = h.queue.edit(id);
  const rowKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  const set = Storage.prototype.setItem;
  const fault = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === rowKey && value.includes("A much longer edited version"))
        throw new Error("queue storage full");
      return set.call(this, key, value);
    });
  const gate = vi.fn((_text: string) => false);
  let error: unknown;
  try {
    await edit.save("A much longer edited version", gate).catch((reason) => {
      error = reason;
    });
  } finally {
    fault.mockRestore();
  }
  // The gate allowed it, the text didn't fit, and the original isn't left
  // marked as handed off.
  expect(error).toBeInstanceOf(Error);
  expect(gate).toHaveBeenCalledOnce();
  expect(followUpStorage(scope).load()[0]).toMatchObject({
    id,
    text: "Remember this",
  });
  expect(followUpStorage(scope).load()[0]?.sending).toBeFalsy();
  // A shorter retry still edits the original.
  await edit.save("Shorter", gate);
  expect(followUpStorage(scope).load()[0]).toMatchObject({
    id,
    text: "Shorter",
  });
  expect(followUpStorage(scope).load()[0]?.sending).toBeFalsy();
});

it("hands nothing to a gate when the row can't first be marked as handed off", async () => {
  const h = fixture();
  const id = h.enqueue();
  await admitted();
  const edit = h.queue.edit(id);
  const rowKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  const set = Storage.prototype.setItem;
  const fault = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === rowKey) throw new Error("queue storage full");
      return set.call(this, key, value);
    });
  const gate = vi.fn((_text: string) => true);
  let error: unknown;
  try {
    await edit.save("Edited version", gate).catch((reason) => {
      error = reason;
    });
  } finally {
    fault.mockRestore();
  }
  // The edit is still open, and the gate never saw it.
  expect(error).toBeInstanceOf(Error);
  expect(gate).not.toHaveBeenCalled();
  expect(followUpStorage(scope).has(id)).toBe(true);
  // It can be saved once storage works again.
  await edit.save("Edited version", (_text) => false);
  expect(followUpStorage(scope).load()[0]?.text).toBe("Edited version");
});

it("lets the user retry an allowed queued edit whose larger text did not fit", async () => {
  const h = fixture(scope, [], true);
  const id = h.enqueue();
  await admitted();
  const edit = h.queue.edit(id);
  const storage = followUpStorage(scope);
  const rowKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  const enlarged = "Longer edit ".repeat(500);
  const write = Storage.prototype.setItem;
  const quota = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === rowKey && value.includes(enlarged))
        throw new DOMException(
          "The quota has been exceeded.",
          "QuotaExceededError",
        );
      return write.call(this, key, value);
    });
  const allow = vi.fn(() => false);
  try {
    await expect(edit.save(enlarged, allow)).rejects.toThrow(/Could not save/);
  } finally {
    quota.mockRestore();
  }
  expect(allow).toHaveBeenCalledOnce();
  await edit.save("Short retry", allow);
  expect(storage.load().find((row) => row.id === id)?.text).toBe("Short retry");
  h.finish();
  await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
  expect(h.send.mock.calls.map((call) => call[1])).toEqual(["Short retry"]);
});

it.each([
  ["allows", false],
  ["refuses", { refuse: "Not in this chat." }],
] as const)(
  "lets a queued edit retry if the row write fails after a gate %s it",
  async (_answer, verdict) => {
    const h = fixture();
    const id = h.enqueue();
    await admitted();
    const edit = h.queue.edit(id);
    const rowKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
    const setItem = Storage.prototype.setItem;
    let failWrite = false;
    const fault = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(function (this: Storage, key: string, value: string) {
        if (key === rowKey && failWrite) {
          failWrite = false;
          throw new Error("Transient storage failure");
        }
        return setItem.call(this, key, value);
      });
    const decide = () => {
      failWrite = true;
      return verdict;
    };
    let error: unknown;
    try {
      await edit.save("Edited version", decide).catch((reason) => {
        error = reason;
      });
    } finally {
      fault.mockRestore();
    }
    expect(error).toBeInstanceOf(Error);
    await edit.save("Edited version", () => false);
    h.finish();
    await releasesSettled(scope);
    expect(h.send.mock.calls.map((call) => call[1])).toEqual([
      "Edited version",
    ]);
  },
);

it("sends the original when an edit is cancelled after its row write failed", async () => {
  const h = fixture();
  const id = h.enqueue();
  await admitted();
  const edit = h.queue.edit(id);
  const rowKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  const setItem = Storage.prototype.setItem;
  let failWrite = false;
  const fault = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === rowKey && failWrite) {
        failWrite = false;
        throw new Error("Transient storage failure");
      }
      return setItem.call(this, key, value);
    });
  const refuse = () => {
    failWrite = true;
    return { refuse: "Not in this chat." };
  };
  try {
    await expect(edit.save("Edited version", refuse)).rejects.toThrow(
      "Could not save the queued message.",
    );
  } finally {
    fault.mockRestore();
  }
  // The handed-off mark is still on the row; cancelling puts it back.
  expect(followUpStorage(scope).load()[0]?.sending).toBe(true);
  edit.cancel();
  await vi.waitFor(() =>
    expect(followUpStorage(scope).load()[0]?.sending).toBeUndefined(),
  );
  h.finish();
  await releasesSettled(scope);
  expect(h.send.mock.calls.map((call) => call[1])).toEqual(["Remember this"]);
});

it("makes the original sendable when storage recovers after cancelling a refused edit", async () => {
  const h = fixture(scope, [], true);
  const id = h.enqueue();
  await admitted();
  const storage = followUpStorage(scope);
  const edit = h.queue.edit(id);
  const key = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  let consulted = false;
  const write = Storage.prototype.setItem;
  const outage = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, name: string, value: string) {
      if (name === key && consulted)
        throw new Error("queue storage unavailable");
      return write.call(this, name, value);
    });
  try {
    await expect(
      edit.save("An edit", () => {
        consulted = true;
        return { refuse: "Refused." };
      }),
    ).rejects.toThrow();
    edit.cancel();
    await storage.lock(id, async () => {});
  } finally {
    outage.mockRestore();
  }
  h.finish();
  await releasesSettled(scope);
  if (!h.send.mock.calls.length) h.queue.sendNow(id);
  await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
  expect(h.send.mock.calls.map((call) => call[1])).toEqual([message.text]);
});

it("recovers the queued original when storage recovers after cancelling", async () => {
  const h = fixture();
  const id = h.enqueue();
  await admitted();
  const edit = h.queue.edit(id);
  const rowKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  const setItem = Storage.prototype.setItem;
  let failWrite = false;
  const fault = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === rowKey && failWrite) {
        throw new Error("Transient storage failure");
      }
      return setItem.call(this, key, value);
    });
  const refuse = () => {
    failWrite = true;
    return { refuse: "Not in this chat." };
  };
  try {
    let error: unknown;
    await edit.save("Edited version", refuse).catch((reason) => {
      error = reason;
    });
    expect(error).toBeInstanceOf(Error);
    edit.cancel();
    await followUpStorage(scope).lock(id, async () => {});
  } finally {
    fault.mockRestore();
  }
  h.finish();
  h.queue.sendNow(id);
  await releasesSettled(scope);
  expect(h.send.mock.calls.map((call) => call[1])).toEqual(["Remember this"]);
});

it("edits the original again after a cancel left its mark while storage was failing", async () => {
  const h = fixture();
  const id = h.enqueue();
  await admitted();
  const edit = h.queue.edit(id);
  const rowKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  const setItem = Storage.prototype.setItem;
  let failWrite = false;
  const fault = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === rowKey && failWrite)
        throw new Error("Transient storage failure");
      return setItem.call(this, key, value);
    });
  try {
    await expect(
      edit.save("Edited version", () => {
        failWrite = true;
        return { refuse: "Not in this chat." };
      }),
    ).rejects.toThrow();
    edit.cancel();
    await followUpStorage(scope).lock(id, async () => {});
  } finally {
    fault.mockRestore();
  }
  // Still marked in storage, so other windows won't send it meanwhile.
  expect(followUpStorage(scope).load()[0]?.sending).toBe(true);
  await h.queue.edit(id).save("Second try", () => false);
  expect(followUpStorage(scope).load()[0]).toMatchObject({
    id,
    text: "Second try",
  });
  expect(followUpStorage(scope).load()[0]?.sending).toBeUndefined();
  h.finish();
  await releasesSettled(scope);
  expect(h.send.mock.calls.map((call) => call[1])).toEqual(["Second try"]);
});

it("shows a recoverable error while storage still fails after a cancelled edit, then sends once", async () => {
  const h = fixture(scope, [], true);
  const id = h.enqueue();
  await admitted();
  const edit = h.queue.edit(id);
  const rowKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  const setItem = Storage.prototype.setItem;
  let failing = false;
  const fault = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === rowKey && failing)
        throw new Error("Transient storage failure");
      return setItem.call(this, key, value);
    });
  try {
    await expect(
      edit.save("Edited version", () => {
        failing = true;
        return { refuse: "Not in this chat." };
      }),
    ).rejects.toThrow();
    edit.cancel();
    await followUpStorage(scope).lock(id, async () => {});
    // The turn ends while storage still fails: the row stays queued, with
    // the failure shown beside its Send now, and nothing is sent.
    h.finish();
    await releasesSettled(scope);
    await vi.waitFor(() =>
      expect(h.queue.snapshot()[0]?.error).toBe(
        "Could not save queued message delivery. Try again.",
      ),
    );
    expect(h.send).not.toHaveBeenCalled();
    expect(followUpStorage(scope).load()[0]?.sending).toBe(true);
  } finally {
    fault.mockRestore();
  }
  h.queue.sendNow(id);
  await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
  expect(h.send.mock.calls.map((call) => call[1])).toEqual([message.text]);
});

it("keeps a cancelled edit's recovery when its row can't be read during the cancel", async () => {
  const h = fixture(scope, [], true);
  const id = h.enqueue();
  await admitted();
  const edit = h.queue.edit(id);
  const rowKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  const setItem = Storage.prototype.setItem;
  const getItem = Storage.prototype.getItem;
  let writes = false;
  let reads = false;
  const writeFault = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === rowKey && writes) throw new Error("Transient write failure");
      return setItem.call(this, key, value);
    });
  const readFault = vi
    .spyOn(Storage.prototype, "getItem")
    .mockImplementation(function (this: Storage, key: string) {
      if (key === rowKey && reads) throw new Error("Transient read failure");
      return getItem.call(this, key);
    });
  try {
    await expect(
      edit.save("Edited version", () => {
        writes = true;
        return { refuse: "Not in this chat." };
      }),
    ).rejects.toThrow();
    // The row can't be read while the cancel tries to clear its mark.
    reads = true;
    edit.cancel();
    await followUpStorage(scope).lock(id, async () => {});
  } finally {
    readFault.mockRestore();
    writeFault.mockRestore();
  }
  expect(followUpStorage(scope).load()[0]?.sending).toBe(true);
  h.finish();
  await releasesSettled(scope);
  if (!h.send.mock.calls.length) h.queue.sendNow(id);
  await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
  expect(h.send.mock.calls.map((call) => call[1])).toEqual([message.text]);
});

it("recovers a refused edit after a transient read error while cancelling", async () => {
  const h = fixture(scope, [], true);
  const id = h.enqueue();
  await admitted();
  const storage = followUpStorage(scope);
  const edit = h.queue.edit(id);
  const key = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  const write = Storage.prototype.setItem;
  let failRollback = false;
  const outage = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, name: string, value: string) {
      if (name === key && failRollback)
        throw new Error("queue write unavailable");
      return write.call(this, name, value);
    });
  try {
    await expect(
      edit.save("An edit", () => {
        failRollback = true;
        return { refuse: "Refused." };
      }),
    ).rejects.toThrow();
  } finally {
    outage.mockRestore();
  }
  expect(storage.isSending(id)).toBe(true);
  const read = Storage.prototype.getItem;
  let failedRead = false;
  const unavailable = vi
    .spyOn(Storage.prototype, "getItem")
    .mockImplementation(function (this: Storage, name: string) {
      if (name === key && !failedRead) {
        failedRead = true;
        throw new Error("queue read unavailable");
      }
      return read.call(this, name);
    });
  try {
    edit.cancel();
    await storage.lock(id, async () => {});
  } finally {
    unavailable.mockRestore();
  }
  h.queue.sendNow(id);
  await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
  expect(h.send.mock.calls.map((call) => call[1])).toEqual([message.text]);
});

it("keeps a cancelled edit's recovery when its row reads back undecodable during the cancel", async () => {
  const h = fixture(scope, [], true);
  const id = h.enqueue();
  await admitted();
  const storage = followUpStorage(scope);
  const edit = h.queue.edit(id);
  const key = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  const write = Storage.prototype.setItem;
  let failRollback = false;
  const outage = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, name: string, value: string) {
      if (name === key && failRollback)
        throw new Error("queue write unavailable");
      return write.call(this, name, value);
    });
  try {
    await expect(
      edit.save("An edit", () => {
        failRollback = true;
        return { refuse: "Refused." };
      }),
    ).rejects.toThrow();
  } finally {
    outage.mockRestore();
  }
  expect(storage.isSending(id)).toBe(true);
  // The row is still saved, but one read during the cancel gets a value
  // this build can't decode: that is no sign the row is gone.
  const read = Storage.prototype.getItem;
  let garbled = false;
  const undecodable = vi
    .spyOn(Storage.prototype, "getItem")
    .mockImplementation(function (this: Storage, name: string) {
      if (name === key && !garbled) {
        garbled = true;
        return "{not a queued message";
      }
      return read.call(this, name);
    });
  try {
    edit.cancel();
    await storage.lock(id, async () => {});
  } finally {
    undecodable.mockRestore();
  }
  expect(garbled).toBe(true);
  h.queue.sendNow(id);
  await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
  expect(h.send.mock.calls.map((call) => call[1])).toEqual([message.text]);
  expect(h.queue.notices().get("chat")).toBeUndefined();
});

it("removes a row whose saved record can't be decoded without saying it was gone or sent", async () => {
  const h = fixture();
  const id = h.enqueue();
  await admitted();
  const key = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  localStorage.setItem(key, JSON.stringify({ id, text: 42 }));
  h.queue.remove(id);
  await vi.waitFor(() => expect(h.queue.snapshot()).toEqual([]));
  expect(h.queue.notices().get("chat")).toBeUndefined();
  expect(localStorage.getItem(key)).toBeNull();
  h.finish();
  await releasesSettled(scope);
  expect(h.send).not.toHaveBeenCalled();
});

it("waits for local discovery to say an agent can be messaged before it releases a queued DM row", async () => {
  const h = fixture(scope, [], false, true);
  // The relay library lists the agent, but local discovery is still loading.
  h.choices(false, [agent]);
  h.enqueue({ ...dmMessage });
  await admitted();
  h.finish();
  await releasesSettled(scope);
  expect(h.send).not.toHaveBeenCalled();
  expect(h.queue.snapshot()[0]?.error).toBeUndefined();
  // Discovery finishes and marks the agent as one the viewer manages.
  h.ownership({ managed: true });
  await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
  expect(h.queue.snapshot()).toEqual([]);
});

it("keeps a row it can't read when the outbox holds its send, and says the Remove came too late", async () => {
  const h = fixture();
  const id = h.enqueue();
  await admitted();
  const key = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
  const garbled = "{not a queued message";
  localStorage.setItem(key, garbled);
  // The outbox still holds the send this row's record would have named.
  Object.assign(h.session, {
    outbox: {
      ...h.session.outbox,
      recovery: async () => ({ event: { id: "sent" } }),
    },
  });
  h.queue.remove(id);
  await vi.waitFor(() =>
    expect(h.queue.notices().get("chat")?.removals).toEqual([
      expect.objectContaining({ outcome: "sent" }),
    ]),
  );
  expect(localStorage.getItem(key)).toBe(garbled);
  expect(h.queue.snapshot().map((row) => row.id)).toEqual([id]);
});

describe("with both release switches off", () => {
  // As this build ships: it reads every record, and writes none that the
  // current Stable build can't read.
  beforeEach(() => {
    followUpRelease.durableIntents = false;
    followUpRelease.agentDmQueue = false;
  });

  it("leaves queued rows alone at Stop and saves no pause", async () => {
    const h = fixture();
    h.enqueue();
    await admitted();
    await queuePause(h.session)("chat");
    expect(h.queue.pauses().has("chat")).toBe(false);
    expect(savedPause(scope, "chat")).toBe(false);
    h.finish();
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
  });

  it("still keeps a row stopped by a newer build's saved pause, and sends it once on Send now", async () => {
    const storage = followUpStorage(scope);
    storage.save({ ...dmMessage, id: "restored", createdAt: 1 });
    writeSavedPause(scope, "chat");
    const restarted = fixture(scope, [], false, true);
    await restarted.owner.ready;
    restarted.finish();
    await releasesSettled(scope);
    expect(restarted.send).not.toHaveBeenCalled();
    restarted.queue.sendNow("restored");
    await vi.waitFor(() => expect(restarted.send).toHaveBeenCalledOnce());
    await releasesSettled(scope);
    expect(restarted.send).toHaveBeenCalledOnce();
  });

  it("holds later rows in this window only when Send now replaces an unresolved hand-off", async () => {
    const storage = followUpStorage(scope);
    storage.save({ ...dmMessage, id: "second", createdAt: 2 });
    storage.save({ ...dmMessage, id: "third", createdAt: 3 });
    storage.claim("chat", {
      id: "first",
      message: "f".repeat(64),
      recipients: [agent],
      owner: "buzz-follow-up-window:closed",
    });
    const restarted = fixture(scope, [], true, true);
    await restarted.owner.ready;
    restarted.finish();
    restarted.queue.sendNow("second");
    await vi.waitFor(() =>
      expect(restarted.queue.snapshot().map((row) => row.id)).toEqual([
        "third",
      ]),
    );
    // Nothing is saved for the hold; this window still waits for its Send.
    expect(storage.held("third")).toBe(false);
    const sent = restarted.send.mock.results[0]?.value as string;
    restarted.work(sent, "done");
    await storage.lockChat("chat", async () => {});
    expect(restarted.send).toHaveBeenCalledOnce();
    restarted.queue.sendNow("third");
    await vi.waitFor(() => expect(restarted.send).toHaveBeenCalledTimes(2));
  });

  it("holds later rows instead of carrying a live window's hand-off when Send now goes past it", async () => {
    const storage = followUpStorage(scope);
    const b = fixture(scope, [], true, true);
    await b.owner.ready;
    b.enqueue({ ...dmMessage, text: "first" });
    await admitted();
    b.finish();
    await vi.waitFor(() => expect(b.send).toHaveBeenCalledOnce());
    const first = b.send.mock.results[0]?.value as string;
    const a = fixture(scope, [], true, true);
    await a.owner.ready;
    const second = a.enqueue({ ...dmMessage, text: "second" });
    const third = a.enqueue({ ...dmMessage, text: "third" });
    await admitted();
    a.finish();
    await releasesSettled(scope);
    a.queue.sendNow(second);
    await vi.waitFor(() => expect(a.send).toHaveBeenCalledOnce());
    // No evidence the current Stable build ignores is written.
    expect(storage.handoff("chat")?.after).toBeUndefined();
    expect(storage.held(third)).toBe(false);
    const sent = a.send.mock.results[0]?.value as string;
    b.work(first, "done");
    a.work(sent, "working");
    a.work(sent, "done");
    await storage.lockChat("chat", async () => {});
    expect(a.send).toHaveBeenCalledOnce();
    a.queue.sendNow(third);
    await vi.waitFor(() => expect(a.send).toHaveBeenCalledTimes(2));
    expect(a.send.mock.calls[1]?.[1]).toBe("third");
  });

  it("still waits for an earlier hand-off a newer build carried", async () => {
    const storage = followUpStorage(scope);
    const firstWindow = fixture(scope, [], true, true);
    await firstWindow.owner.ready;
    const relay = deferredVoid();
    firstWindow.publish.mockImplementationOnce(async () => {
      await relay.promise;
    });
    firstWindow.enqueue({ ...dmMessage, text: "first" });
    await admitted();
    firstWindow.finish();
    await vi.waitFor(() => expect(firstWindow.publish).toHaveBeenCalledOnce());
    await releasesSettled(scope);
    const secondWindow = fixture(scope, [], true, true);
    await secondWindow.owner.ready;
    const second = secondWindow.enqueue({ ...dmMessage, text: "second" });
    const third = secondWindow.enqueue({ ...dmMessage, text: "third" });
    await admitted();
    secondWindow.finish();
    await releasesSettled(scope);
    // A newer build's Send now carries the first window's live hand-off...
    followUpRelease.durableIntents = true;
    secondWindow.queue.sendNow(second);
    await vi.waitFor(() => expect(secondWindow.publish).toHaveBeenCalledOnce());
    expect(storage.handoff("chat")?.after?.length).toBe(1);
    // ...and this build still waits for it.
    followUpRelease.durableIntents = false;
    const sent = secondWindow.send.mock.results[0]?.value as string;
    secondWindow.work(sent, "working");
    secondWindow.work(sent, "done");
    await releasesSettled(scope);
    expect(secondWindow.publish).toHaveBeenCalledOnce();
    expect(storage.has(third)).toBe(true);
    relay.resolve();
    firstWindow.work(firstWindow.send.mock.results[0]?.value as string, "done");
    await releasesSettled(scope);
    window.dispatchEvent(new StorageEvent("storage"));
    await vi.waitFor(() => expect(storage.has(third)).toBe(false));
    expect(secondWindow.send.mock.calls.map((call) => call[1])).toEqual([
      "second",
      "third",
    ]);
  });

  it("keeps an earlier pending hand-off when its reread fails during Send now", async () => {
    const storage = followUpStorage(scope);
    const earlier = "f".repeat(64);
    const middle = "e".repeat(64);
    storage.claim("chat", {
      id: "middle",
      message: middle,
      recipients: [agent],
      complete: true,
      after: [
        {
          id: "earlier",
          message: earlier,
          owner: await storage.owner(),
          recipients: [agent],
        },
      ],
    });
    const h = fixture();
    const selected = h.enqueue({ ...message, text: "Send this now" });
    const later = h.enqueue({ ...message, text: "Keep this queued" });
    await admitted();
    h.finish();
    await releasesSettled(scope);
    expect(h.publish).not.toHaveBeenCalled();

    const key = `buzz-view.v1:${JSON.stringify([scope, "follow-up-handoff:chat"])}`;
    const initial = localStorage.getItem(key);
    const read = Storage.prototype.getItem;
    let sendStarted = false;
    let failed = false;
    const outage = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(function (this: Storage, name: string) {
        const value = read.call(this, name);
        if (name === key && value === initial && sendStarted && !failed) {
          failed = true;
          throw new Error("temporary ordering read error");
        }
        return value;
      });
    try {
      h.queue.sendNow(selected, () => {
        sendStarted = true;
      });
      await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
      await releasesSettled(scope);
    } finally {
      outage.mockRestore();
    }
    expect(sendStarted).toBe(true);
    const sent = h.send.mock.results[0]?.value as string;
    h.work(sent, "done");
    await releasesSettled(scope);
    expect(h.publish).toHaveBeenCalledOnce();
    expect(storage.has(later)).toBe(true);
    h.work(earlier, "done");
    await vi.waitFor(() => expect(h.publish).toHaveBeenCalledTimes(2));
    expect(h.send.mock.calls.map((call) => call[1])).toEqual([
      "Send this now",
      "Keep this queued",
    ]);
  });

  it("holds rows behind an unresolved hand-off at Resume without saving the hold", async () => {
    const storage = followUpStorage(scope);
    storage.save({ ...dmMessage, id: "second", createdAt: 2 });
    storage.save({ ...dmMessage, id: "third", createdAt: 3 });
    storage.claim("chat", {
      id: "first",
      message: "f".repeat(64),
      recipients: [agent],
      owner: "buzz-follow-up-window:closed",
    });
    writeSavedPause(scope, "chat");
    const restarted = fixture(scope, [], true, true);
    await restarted.owner.ready;
    restarted.finish();
    await restarted.queue.resume("chat");
    await storage.lockChat("chat", async () => {});
    expect(restarted.send).not.toHaveBeenCalled();
    expect(restarted.queue.snapshot()[0]?.error).toContain(
      "earlier queued message",
    );
    expect(storage.held("second")).toBe(false);
    expect(storage.held("third")).toBe(false);
  });

  it("removes a row once another holder of its lock lets go, without saving a Remove request", async () => {
    const first = fixture();
    const id = first.enqueue();
    await admitted();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const holder = followUpStorage(scope).lock(id, () => gate);
    first.queue.remove(id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(followUpStorage(scope).removalRequested(id)).toBe(false);
    open();
    await holder;
    await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
    expect(followUpStorage(scope).has(id)).toBe(false);
    first.finish();
    await releasesSettled(scope);
    expect(first.send).not.toHaveBeenCalled();
  });

  it("still finishes a Remove a newer build saved and never completed", async () => {
    const first = fixture();
    const id = first.enqueue();
    await admitted();
    followUpStorage(scope).requestRemoval(id);
    window.dispatchEvent(new StorageEvent("storage"));
    await vi.waitFor(() => expect(first.queue.snapshot()).toEqual([]));
    expect(followUpStorage(scope).has(id)).toBe(false);
    first.finish();
    await releasesSettled(scope);
    expect(first.send).not.toHaveBeenCalled();
  });

  it("queues an ordinary Solo row without creating a pause record", async () => {
    const h = fixture();
    const id = h.enqueue();
    await admitted();
    expect(followUpStorage(scope).has(id)).toBe(true);
    expect(
      localStorage.getItem(
        `buzz-view.v1:${JSON.stringify([scope, "follow-up-pause:chat"])}`,
      ),
    ).toBeNull();
  });

  it("queues when storage can save the row but cannot write a new pause record", async () => {
    const h = fixture();
    const write = Storage.prototype.setItem;
    const pauseKey = `buzz-view.v1:${JSON.stringify([scope, "follow-up-pause:chat"])}`;
    const outage = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(function (
        this: Storage,
        name: string,
        value: string,
      ) {
        if (name === pauseKey)
          throw new DOMException("Storage quota", "QuotaExceededError");
        return write.call(this, name, value);
      });
    try {
      const id = h.enqueue();
      await admitted();
      expect(followUpStorage(scope).has(id)).toBe(true);
    } finally {
      outage.mockRestore();
    }
  });

  it("keeps a newer window's pending Remove when this window can't read the row", async () => {
    const h = fixture();
    const id = h.enqueue();
    await admitted();
    const storage = followUpStorage(scope);
    storage.requestRemoval(id);
    const key = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
    const read = Storage.prototype.getItem;
    let failed = false;
    const outage = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(function (this: Storage, name: string) {
        if (name === key && !failed) {
          failed = true;
          throw new Error("temporary queue read error");
        }
        return read.call(this, name);
      });
    try {
      h.queue.remove(id);
      await vi.waitFor(() =>
        expect(h.queue.snapshot()[0]?.error).toContain(
          "storage is unavailable",
        ),
      );
    } finally {
      outage.mockRestore();
    }
    expect(failed).toBe(true);
    h.queue.sendNow(id);
    await releasesSettled(scope);
    expect(h.send).not.toHaveBeenCalled();
    expect(storage.has(id)).toBe(false);
  });

  it("does not publish the original of a plugin-owned edit if the mark read fails", async () => {
    const other = fixture(scope, [], true);
    const id = other.enqueue();
    await admitted();
    const editor = fixture(scope, [], true);
    await Promise.all([editor.owner.ready, other.owner.ready]);
    const refreshing = deferredVoid();
    const membership = deferredVoid();
    const refresh = other.refresh.getMockImplementation();
    if (!refresh) throw new Error("Expected a membership refresh fixture.");
    other.refresh.mockImplementationOnce(async () => {
      refreshing.resolve();
      await membership.promise;
      return refresh();
    });
    other.finish();
    await refreshing.promise;
    const edit = editor.queue.edit(id);
    const key = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
    const remove = Storage.prototype.removeItem;
    const cleanupFailure = vi
      .spyOn(Storage.prototype, "removeItem")
      .mockImplementation(function (this: Storage, name: string) {
        if (name === key) throw new Error("queue cleanup unavailable");
        return remove.call(this, name);
      });
    try {
      await expect(
        edit.save("Edited version", (text) => {
          editor.session.messages.send("chat", text, [agent], []);
          return true;
        }),
      ).rejects.toThrow();
    } finally {
      cleanupFailure.mockRestore();
      edit.cancel();
    }
    await vi.waitFor(() => expect(editor.publish).toHaveBeenCalledOnce());

    const reached = deferredVoid();
    const resume = deferredVoid();
    const outbox = { ...other.owner.outbox };
    vi.spyOn(outbox, "recovery").mockImplementation(async () => {
      reached.resolve();
      await resume.promise;
      return undefined;
    });
    Object.assign(other.session, { outbox });
    membership.resolve();
    await reached.promise;
    const read = Storage.prototype.getItem;
    let failed = false;
    const outage = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(function (this: Storage, name: string) {
        if (name === key && !failed) {
          failed = true;
          throw new Error("temporary queue mark read error");
        }
        return read.call(this, name);
      });
    try {
      resume.resolve();
      await releasesSettled(scope);
      expect(failed).toBe(true);
      expect(other.publish).not.toHaveBeenCalled();
      expect(followUpStorage(scope).isSending(id)).toBe(true);
    } finally {
      outage.mockRestore();
    }
  });

  it("does not publish when a pending Remove cannot be read at handoff", async () => {
    const h = fixture();
    const id = h.enqueue();
    await admitted();
    await h.owner.ready;
    const reached = deferredVoid();
    const resume = deferredVoid();
    const outbox = { ...h.owner.outbox };
    vi.spyOn(outbox, "recovery").mockImplementation(async () => {
      reached.resolve();
      await resume.promise;
      return undefined;
    });
    Object.assign(h.session, { outbox });
    h.finish();
    await reached.promise;

    const storage = followUpStorage(scope);
    storage.requestRemoval(id);
    const key = `buzz-view.v1:${JSON.stringify([scope, `follow-up-removed:${id}`])}`;
    const read = Storage.prototype.getItem;
    let failed = false;
    const outage = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(function (this: Storage, name: string) {
        if (name === key && !failed) {
          failed = true;
          throw new Error("temporary Remove request read error");
        }
        return read.call(this, name);
      });
    try {
      resume.resolve();
      await releasesSettled(scope);
      expect(failed).toBe(true);
      expect(h.publish).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
      expect(storage.removalRequested(id)).toBe(true);
    } finally {
      outage.mockRestore();
    }

    window.dispatchEvent(new StorageEvent("storage"));
    await vi.waitFor(() => expect(storage.has(id)).toBe(false));
    expect(h.publish).not.toHaveBeenCalled();
  });

  it("keeps a newer build's carried handoff when the current handoff is abandoned", async () => {
    const latest = "e".repeat(64);
    const earlier = "f".repeat(64);
    const storage = followUpStorage(scope);
    storage.claim("chat", {
      id: "latest",
      message: latest,
      recipients: [agent],
      after: [
        {
          id: "earlier",
          message: earlier,
          owner: await storage.owner(),
          recipients: [agent],
        },
      ],
    });
    const recovering = fixture();
    recovering.queue.pauseAfter(agent, { [latest]: "chat" });
    await storage.lockChat("chat", async () => {});
    const next = fixture();
    next.enqueue();
    await admitted();
    next.finish();
    await releasesSettled(scope);
    expect(next.send).not.toHaveBeenCalled();
    next.work(earlier, "done");
    await vi.waitFor(() => expect(next.send).toHaveBeenCalledOnce());
  });

  it("releases later rows once the runner abandons an earlier handoff a newer build's marker carries", async () => {
    const latest = "e".repeat(64);
    const earlier = "f".repeat(64);
    const storage = followUpStorage(scope);
    storage.claim("chat", {
      id: "latest",
      message: latest,
      recipients: [agent],
      complete: true,
      after: [
        {
          id: "earlier",
          message: earlier,
          owner: await storage.owner(),
          recipients: [agent],
        },
      ],
    });
    const recovering = fixture();
    recovering.queue.pauseAfter(agent, { [earlier]: "chat" });
    await storage.lockChat("chat", async () => {});
    // The abandoned request no longer rides along in the marker.
    expect(storage.handoff("chat")?.after).toBeUndefined();
    const next = fixture();
    next.enqueue();
    await admitted();
    next.finish();
    await vi.waitFor(() => expect(next.send).toHaveBeenCalledOnce());
  });

  it("publishes nothing and keeps the row queued with an error when its chat's pause record can't be read", async () => {
    const h = fixture();
    const id = h.enqueue();
    await admitted();
    // A record this build can't decode is not "no pause".
    localStorage.setItem(
      `buzz-view.v1:${JSON.stringify([scope, "follow-up-pause:chat"])}`,
      "{not a pause record",
    );
    h.finish();
    await vi.waitFor(() =>
      expect(h.queue.snapshot()[0]?.error).toBe(
        "The queue pause is unavailable. Try again.",
      ),
    );
    await releasesSettled(scope);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
    expect(followUpStorage(scope).has(id)).toBe(true);
  });

  it("sends a later row once, after Send now's row, when another window resumes a newer build's Solo pause", async () => {
    const storage = followUpStorage(scope);
    storage.save({ ...message, id: "row1", text: "First", createdAt: 1 });
    storage.save({ ...message, id: "row2", text: "Second", createdAt: 2 });
    writeSavedPause(scope, "chat");
    const reloaded = fixture(scope, [], true);
    const peer = fixture(scope, [], true);
    await Promise.all([reloaded.owner.ready, peer.owner.ready]);
    reloaded.queue.sendNow("row1");
    await vi.waitFor(() => expect(reloaded.send).toHaveBeenCalledOnce());
    const sent = reloaded.send.mock.results[0]?.value as string;
    // The peer sees row 1 go, so its row 2 waits for its own Send...
    window.dispatchEvent(new StorageEvent("storage"));
    await releasesSettled(scope);
    // ...and its Resume reaches this window, which keeps no such row.
    await peer.queue.resume("chat");
    // The row Resume can't release says why it waits for a Send.
    expect(peer.queue.snapshot()[0]).toMatchObject({
      id: "row2",
      restored: true,
      predecessorRemoved: true,
    });
    window.dispatchEvent(pauseStorageEvent(scope));
    expect(reloaded.queue.pauses().has("chat")).toBe(false);
    reloaded.work(sent, "working");
    reloaded.work(sent, "done");
    reloaded.finish();
    await vi.waitFor(() => expect(reloaded.send).toHaveBeenCalledTimes(2));
    await releasesSettled(scope);
    expect(reloaded.send.mock.calls.map((call) => call[1])).toEqual([
      "First",
      "Second",
    ]);
    expect(peer.send).not.toHaveBeenCalled();
  });
});

describe("release review of saved delivery decisions", () => {
  beforeEach(() => {
    followUpRelease.agentDmQueue = false;
    followUpRelease.durableIntents = false;
  });

  it.each(["automatic", "Send now", "plugin edit", "held automatic"] as const)(
    "honors a readable saved decision before %s",
    async (action) => exerciseSavedDecision(action, false),
  );

  it.each(["automatic", "Send now", "plugin edit", "held automatic"] as const)(
    "honors the saved decision after one failed intent-key read before %s",
    async (action) => exerciseSavedDecision(action, true),
  );

  async function exerciseSavedDecision(
    action: "automatic" | "Send now" | "plugin edit" | "held automatic",
    failOnce: boolean,
  ) {
    const h = fixture(scope, [], true);
    await h.owner.ready;
    const id = h.enqueue({ ...message, text: "Original from the Solo queue" });
    await admitted();
    const storage = followUpStorage(scope);
    const edit = action === "plugin edit" ? h.queue.edit(id) : undefined;
    const hold = action === "held automatic";
    if (hold) storage.hold(id);
    else storage.requestRemoval(id);
    const key = `buzz-view.v1:${JSON.stringify([scope, (hold ? "follow-up-held:" : "follow-up-removed:") + id])}`;
    expect(localStorage.getItem(key)).toBe("true");
    const read = Storage.prototype.getItem;
    let failed = false;
    const fault = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(function (this: Storage, name) {
        if (failOnce && !failed && name === key) {
          failed = true;
          throw new Error("temporary storage read error");
        }
        return read.call(this, name);
      });
    const plugin = vi.fn((text: string) => {
      h.session.messages.send("chat", text, [agent], []);
      return true;
    });
    try {
      if (edit) await edit.save("Edited by the plugin", plugin).catch(() => {});
      else if (action === "Send now") h.queue.sendNow(id);
      else h.finish();
      await releasesSettled(scope);
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      fault.mockRestore();
    }
    expect(failed).toBe(failOnce);
    const publications = () =>
      (h.publish.mock.calls as unknown as [{ content: string }][]).map(
        ([event]) => event.content,
      );
    expect(publications()).toEqual([]);
    expect(plugin).not.toHaveBeenCalled();
    if (edit) edit.cancel();
    window.dispatchEvent(new StorageEvent("storage"));
    await releasesSettled(scope);
    if (hold) {
      expect(storage.has(id)).toBe(true);
      h.queue.sendNow(id);
      await vi.waitFor(() =>
        expect(publications()).toEqual(["Original from the Solo queue"]),
      );
    } else {
      await vi.waitFor(() => expect(storage.has(id)).toBe(false));
      expect(publications()).toEqual([]);
    }
  }

  it("sends only the plugin's edit when a default-off Remove races a plugin that took it", async () => {
    const other = fixture(scope, [], true);
    await other.owner.ready;
    const id = other.enqueue({
      ...message,
      text: "Original from the Solo queue",
    });
    await admitted();
    const editor = fixture(scope, [], true);
    await editor.owner.ready;
    const edit = editor.queue.edit(id);
    const storage = followUpStorage(scope);
    const open = deferredVoid();
    const holder = storage.lock(id, () => open.promise);
    const save = edit.save("Edited by the plugin", (text) => {
      editor.session.messages.send("chat", text, [agent], []);
      return true;
    });
    other.queue.remove(id);
    expect(storage.removalRequested(id)).toBe(false);
    open.resolve();
    await holder;
    await save;
    await vi.waitFor(() => expect(storage.has(id)).toBe(false));
    other.finish();
    editor.finish();
    await releasesSettled(scope);
    const events = editor.publish.mock.calls as unknown as [
      { content: string },
    ][];
    expect(events.map(([event]) => event.content)).toEqual([
      "Edited by the plugin",
    ]);
    expect(other.publish).not.toHaveBeenCalled();
  });
});

it.each([false, true])(
  "offers a safe visible retry when the saved hold cannot be read (saved hold: %s)",
  async (savedHold) => {
    followUpRelease.durableIntents = false;
    const h = fixture(scope, [], true);
    await h.owner.ready;
    const id = h.enqueue({
      ...message,
      text: "Retry after a hold read failure",
    });
    await admitted();
    const storage = followUpStorage(scope);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    render(
      createElement(QueuedFollowUps, {
        session: h.session,
        channelId: "chat",
        disabled: false,
        focusComposer() {},
      }),
    );
    if (savedHold) storage.hold(id);
    const key = `buzz-view.v1:${JSON.stringify([scope, `follow-up-held:${id}`])}`;
    const read = Storage.prototype.getItem;
    let failures = 0;
    const fault = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(function (this: Storage, name) {
        if (name === key && failures === 0) {
          failures++;
          throw new Error("temporary held read error");
        }
        return read.call(this, name);
      });
    try {
      act(() => h.finish());
      await releasesSettled(scope);
      expect(failures).toBe(1);
      expect(h.publish).not.toHaveBeenCalled();
      // The alert names the storage failure, not an earlier message.
      const alert = (await screen.findByRole("alert")).textContent;
      expect(alert).toContain(
        "could not read this queued message's saved state",
      );
      expect(alert).not.toMatch(/earlier/);
    } finally {
      fault.mockRestore();
    }
    act(() => window.dispatchEvent(new StorageEvent("storage")));
    await releasesSettled(scope);
    expect(h.publish).not.toHaveBeenCalled();
    const retry = screen.getByRole("button", { name: "Send now" });
    expect((retry as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(retry);
    await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
  },
);

it("keeps the earlier-message alert for a readable saved hold", async () => {
  followUpRelease.durableIntents = false;
  const h = fixture(scope, [], true);
  await h.owner.ready;
  const id = h.enqueue({ ...message, text: "Held behind an earlier send" });
  await admitted();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  render(
    createElement(QueuedFollowUps, {
      session: h.session,
      channelId: "chat",
      disabled: false,
      focusComposer() {},
    }),
  );
  followUpStorage(scope).hold(id);
  act(() => h.finish());
  await releasesSettled(scope);
  expect(h.publish).not.toHaveBeenCalled();
  expect((await screen.findByRole("alert")).textContent).toContain(
    "An earlier queued message may not have finished sending",
  );
});

describe("keeping a newer build's order when forwarding its recovered queue", () => {
  beforeEach(() => {
    followUpRelease.durableIntents = false;
    followUpRelease.agentDmQueue = false;
  });
  /**
   * What two windows leave behind with the switches on: the first message's
   * relay delivery is pending or accepted, its turn is unfinished, and a Send
   * now of the second message carries it in the hand-off's `after`, with the
   * third row still saved. The records come from this build's own writer.
   */
  async function writtenWithSwitchesOn(accepted: boolean) {
    followUpRelease.durableIntents = true;
    const earlier = fixture(scope, [], true);
    await earlier.owner.ready;
    const relay = deferredVoid();
    earlier.publish.mockImplementationOnce(async () => {
      await relay.promise;
    });
    earlier.enqueue({ ...message, text: "first" });
    await admitted();
    earlier.finish();
    await vi.waitFor(() => expect(earlier.publish).toHaveBeenCalledOnce());
    await releasesSettled(scope);
    const later = fixture(scope, [], true);
    await later.owner.ready;
    const second = later.enqueue({ ...message, text: "second" });
    const third = later.enqueue({ ...message, text: "third" });
    await admitted();
    later.finish();
    await releasesSettled(scope);
    later.queue.sendNow(second);
    await vi.waitFor(() => expect(later.publish).toHaveBeenCalledOnce());
    if (accepted) {
      // The relay took the first message and its row was cleaned up.
      relay.resolve();
      await vi.waitFor(() =>
        expect(
          earlier.saved().find((item) => item.event.content === "first")
            ?.acknowledged,
        ).toBe(true),
      );
    }
    await releasesSettled(scope);
    const capture = {
      view: Object.fromEntries(
        Object.keys(localStorage).map((key) => [
          key,
          localStorage.getItem(key) ?? "",
        ]),
      ),
      outbox: structuredClone(journals.get(scope) ?? []),
      id: third,
      recovered: later.send.mock.results[0]?.value as string,
      firstEvent: earlier.send.mock.results[0]?.value as string,
    };
    // Close both windows, as the restart does, and keep only the records.
    earlier.dispose();
    later.dispose();
    earlier.owner.dispose();
    later.owner.dispose();
    localStorage.clear();
    followUpRelease.durableIntents = false;
    return capture;
  }
  for (const captured of ["pending", "accepted"] as const)
    it.each(["healthy", "reread fails"])(
      `keeps the fourth row queued after the third finishes, earlier relay ${captured}, %s`,
      async (mode) => {
        const dump = await writtenWithSwitchesOn(captured === "accepted");
        for (const [key, value] of Object.entries(dump.view))
          localStorage.setItem(key, value);
        const store = followUpStorage(scope);
        const h = fixture(scope, structuredClone(dump.outbox) as never, true);
        await h.owner.ready;
        h.finish();
        h.queue.resumeAfter(agent, { [dump.recovered]: "chat" });
        h.work(dump.recovered, "working");
        await releasesSettled(scope);
        h.work(dump.recovered, "done");
        await vi.waitFor(() =>
          expect(store.handoff("chat")?.complete).toBe(true),
        );
        expect(store.handoff("chat")?.after?.map((p) => p.message)).toContain(
          dump.firstEvent,
        );
        const fourth = h.enqueue({ ...message, text: "fourth" });
        await admitted();
        await releasesSettled(scope);
        expect(h.publish).not.toHaveBeenCalled();
        const key = `buzz-view.v1:${JSON.stringify([scope, "follow-up-handoff:chat"])}`;
        const oldMarker = localStorage.getItem(key);
        const read = Storage.prototype.getItem;
        let armed = false;
        let failed = false;
        const fault = vi
          .spyOn(Storage.prototype, "getItem")
          .mockImplementation(function (this: Storage, name) {
            const value = read.call(this, name);
            if (
              mode === "reread fails" &&
              armed &&
              !failed &&
              name === key &&
              value === oldMarker
            ) {
              failed = true;
              throw new Error("temporary handoff read error");
            }
            return value;
          });
        try {
          h.queue.sendNow(dump.id, () => {
            armed = true;
          });
          await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
          await releasesSettled(scope);
        } finally {
          fault.mockRestore();
        }
        expect(armed).toBe(true);
        // The fault arms only for a reread of the old marker after the send
        // starts; a queue that reuses the marker read under the lock never makes it.
        expect(
          store.handoff("chat")?.after?.map((p) => p.message) ?? [],
        ).toContain(dump.firstEvent);
        const sent = h.send.mock.results[0]?.value as string;
        h.work(sent, "working");
        h.work(sent, "done");
        await releasesSettled(scope);
        const publications = (
          h.publish.mock.calls as unknown as [{ content: string }][]
        ).map(([event]) => event.content);
        expect(publications).toEqual(["third"]);
        expect(store.has(fourth)).toBe(true);
      },
    );
});

it.each(["readable", "one failed read"] as const)(
  "restores an already accepted row with a %s hold record without reporting non-delivery",
  async (mode) => {
    followUpRelease.durableIntents = false;
    followUpRelease.agentDmQueue = false;
    const writer = fixture(scope, [], true);
    await writer.owner.ready;
    const id = writer.enqueue({
      ...message,
      text: "The relay already accepted this message.",
    });
    await admitted();
    const rowKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up:${id}`])}`;
    const holdKey = `buzz-view.v1:${JSON.stringify([scope, `follow-up-held:${id}`])}`;
    const removeItem = Storage.prototype.removeItem;
    const cleanupFailure = vi
      .spyOn(Storage.prototype, "removeItem")
      .mockImplementation(function (this: Storage, key) {
        if (key === rowKey) throw new Error("Queue cleanup interrupted");
        return removeItem.call(this, key);
      });
    try {
      writer.queue.sendNow(id);
      await vi.waitFor(() =>
        expect(writer.queue.snapshot()[0]?.error).toBe(
          "Queue cleanup interrupted",
        ),
      );
      await vi.waitFor(() =>
        expect(
          writer.saved().find((item) => item.recovery?.value === id)?.delivery,
        ).toBe("accepted"),
      );
      expect(writer.publish).toHaveBeenCalledOnce();
    } finally {
      cleanupFailure.mockRestore();
    }
    const persistedReceipt = writer
      .saved()
      .find((item) => item.recovery?.value === id);
    if (!persistedReceipt) throw new Error("The accepted row left no receipt");
    expect(persistedReceipt.delivery).toBe("accepted");
    // The hold an earlier Send now saved for this row, which restore reads.
    followUpStorage(scope).hold(id);
    expect(localStorage.getItem(holdKey)).not.toBeNull();
    const getItem = Storage.prototype.getItem;
    let failed = false;
    const fault = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(function (this: Storage, name) {
        if (mode === "one failed read" && name === holdKey && !failed) {
          failed = true;
          throw new Error("Transient hold read error");
        }
        return getItem.call(this, name);
      });
    try {
      const restarted = fixture(scope, writer.saved(), true);
      await restarted.owner.ready;
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe() {}
          disconnect() {}
        },
      );
      render(
        createElement(QueuedFollowUps, {
          session: restarted.session,
          channelId: "chat",
          disabled: false,
          focusComposer() {},
        }),
      );
      await releasesSettled(scope);
      expect(failed).toBe(mode === "one failed read");
      const alerts = screen.queryAllByRole("alert").map((p) => p.textContent);
      const saved = persistedReceipt;
      const retry = screen.getByRole("button", {
        name: "Send now",
      }) as HTMLButtonElement;
      const recovered = restarted.owner.outbox
        .snapshot()
        .find((item) => item.event.id === saved.event.id);
      expect(recovered?.recovery?.value).toBe(id);
      fireEvent.click(retry);
      await vi.waitFor(() =>
        expect(followUpStorage(scope).has(id)).toBe(false),
      );
      await releasesSettled(scope);
      const events = (
        writer.publish.mock.calls as unknown as [{ content: string }][]
      ).map(([event]) => event.content);
      // The relay took it once; Send now clears the row without a second send.
      expect(events).toEqual(["The relay already accepted this message."]);
      expect(restarted.publish).not.toHaveBeenCalled();
      expect(alerts.join(" ")).not.toMatch(/did not send it/i);
      if (failed)
        expect(alerts.join(" ")).toContain(
          "Check the conversation before choosing Send now.",
        );
      // A readable hold restores the row held, waiting for its own Send.
      else
        expect(alerts.join(" ")).toContain(
          "Check the conversation, then Send when ready.",
        );
    } finally {
      fault.mockRestore();
    }
  },
);
