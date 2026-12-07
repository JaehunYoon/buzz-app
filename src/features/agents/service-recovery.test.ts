import { SessionControls } from "../agent-harness/session-control";
import { codexWakeKey, keyedStoreKey } from "../agent-harness/codex-wake-key";
import { bundledOwner } from "../../plugins/provenance";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentIdentity } from "./native";
import type { AgentType, Delivery } from "./service";
import { fileStore, type AgentStore } from "./state";
import {
  readSavedRecord,
  recordKey,
  setAttention,
  TIMER_RETRY_FENCES_PREFIX,
  writeRecord,
} from "./store";
import {
  WAKE_PREFIX,
  WakeLedger,
  stateOf,
  wakeId,
  type WakeRecord,
} from "./wake-ledger";
import type { TimerWatch } from "./attention";
import { memoryStorage, sharedFiles } from "./test-fakes";
import { bot, channel, event, viewer } from "./service-testing";

import {
  chat,
  deferred,
  deploy,
  echo,
  runnerGate,
  settle,
  setup,
  showAttention,
  type Config,
} from "./service-fixture";

beforeEach(() => vi.useRealTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Agent storage whose saves of keys a rule picks wait on it or fail. */
function gated(base: AgentStore = memoryStorage()) {
  let rule: ((key: string) => Promise<void> | void) | undefined;
  const store: AgentStore = {
    ...base,
    set: async (key, value) => {
      await rule?.(key);
      await base.set(key, value);
    },
    add: async (key, value) => {
      await rule?.(key);
      return base.add(key, value);
    },
  };
  return {
    store,
    base,
    when: (next: typeof rule) => {
      rule = next;
    },
  };
}
/** What the next start finds after a crash: storage as it was saved. */
function crashed(from: AgentStore) {
  const next = memoryStorage();
  for (const key of from.keys()) next.setItem(key, from.get(key) ?? "");
  return next;
}
const wakeStates = async (storage: AgentStore) =>
  (await new WakeLedger(storage).load(bot)).map((entry) => ({
    occurrence: entry.record?.occurrence,
    state: stateOf(entry),
  }));

describe("saved wakes", () => {
  const wake = {
    channel,
    root: "e".repeat(64),
    text: "Check current work",
    occurrence: "check:pr-1",
  };
  const guard = { current: () => true, recover: true as const };
  const never = () => new Promise<void>(() => {});
  type Answer = NonNullable<AgentType<Config>["run"]>;
  const declined: Answer = async (d) => {
    await d.dispatching?.({ payload: "input" });
    d.dropWake?.("unsupported");
  };
  /** A harness that marks its handoff and settles it by its receipt, one
   * whose turn ending proves it, and one that does not resume. */
  const tiers = {
    keyed: {
      wakeReceipts: true as const,
      deliver: (async (d) => {
        if (await d.dispatching?.({ payload: "input", session: "s" }))
          d.received?.({ turnId: "t" });
      }) as Answer,
    },
    resumes: { resumes: true, deliver: (() => {}) as Answer },
    plain: { deliver: (() => {}) as Answer },
  };
  const start = (
    tier: keyof typeof tiers,
    storage: AgentStore,
    answer = tiers[tier].deliver,
  ) => {
    const { deliver: _, ...options } = tiers[tier];
    return setup({
      storage,
      identities: [echo],
      supportsGuardedWake: true,
      answer,
      ...options,
    });
  };

  it.each(["matching", "mismatched", "loading", "denied"] as const)(
    "reconciles a saved dispatch only when authorized and its receipt matches (%s)",
    async (access) => {
      const matched = access === "matching" || access === "loading";
      const binding = { payload: "original input", session: "original thread" };
      const first = await start("keyed", memoryStorage(), async (delivery) => {
        await delivery.dispatching?.(binding);
        delivery.workingUntil(never());
      });
      void first.plugin.agents.wake(bot, wake, guard);
      await vi.waitFor(() =>
        expect(wakeStates(first.storage)).resolves.toEqual([
          { occurrence: wake.occurrence, state: "dispatching" },
        ]),
      );
      const storage = crashed(first.storage);
      await first.ctx.fiber.dispose();
      if (access === "loading") vi.useFakeTimers();
      const second = await setup({
        storage,
        starting: access === "loading",
        pluginActive: (_id, revision) =>
          access !== "denied" || revision !== "one",
        revision: access === "denied" ? "two" : "one",
        identities: [echo],
        supportsGuardedWake: true,
        wakeReceipts: true,
        reconcilesKeyedWake: true,
        answer: async (delivery) => {
          expect(delivery.recoveringWake).toEqual(binding);
          expect(await delivery.dispatching?.(binding)).toBe(false);
          if (matched) delivery.received?.({ turnId: "original turn" });
          else delivery.dropWake?.("refused");
        },
      });
      try {
        if (access === "loading") {
          await vi.advanceTimersByTimeAsync(0);
          expect(second.run).not.toHaveBeenCalled();
          await expect(wakeStates(storage)).resolves.toEqual([
            { occurrence: wake.occurrence, state: "dispatching" },
          ]);
          second.settleStartup();
          await vi.advanceTimersByTimeAsync(5_000);
        }
        await vi.waitFor(() =>
          expect(wakeStates(storage)).resolves.toEqual([
            {
              occurrence: wake.occurrence,
              state: matched ? "completed" : "interrupted",
            },
          ]),
        );
        expect(second.run).toHaveBeenCalledTimes(access === "denied" ? 0 : 1);
        if (!matched)
          expect(second.service.interruptedWakes(bot)).toMatchObject([
            { occurrence: wake.occurrence, uncertain: true },
          ]);
        if (access === "denied") return;
        await expect(
          second.plugin.agents.wake(bot, wake, guard),
        ).resolves.toEqual(
          matched
            ? { status: "delivered" }
            : { status: "dropped", reason: "interrupted" },
        );
        expect(second.run).toHaveBeenCalledOnce();
      } finally {
        await second.ctx.fiber.dispose();
        if (access === "loading") vi.useRealTimers();
      }
    },
  );

  it("uses the new provider for a mention queued during retype with a pending wake write", async () => {
    vi.useFakeTimers();
    const { store, when } = gated();
    const ledger = new WakeLedger(store);
    const now = Date.now();
    const saved = await ledger.prepare({
      v: 1,
      agent: bot,
      plugin: "reminders",
      pluginRevision: "one",
      recover: true,
      occurrence: wake.occurrence,
      text: wake.text,
      route: { channel, root: wake.root },
      anchor: { id: "e".repeat(64), at: now },
      at: now,
    });
    if ("conflict" in saved) throw new Error(saved.conflict);
    await ledger.claim(bot, saved.id, "nonce", {
      payload: "input",
      session: "thread",
    });
    const f = await setup({
      storage: store,
      starting: true,
      pluginActive: (id) => id !== "reminders",
      identities: [echo],
      supportsGuardedWake: true,
      wakeReceipts: true,
      reconcilesKeyedWake: true,
    });
    const writing = runnerGate();
    const held = runnerGate();
    const claiming = runnerGate();
    const claimed = runnerGate<boolean>();
    const replacement = vi.fn(async () => {});
    f.plugin.agents.register({
      id: "replacement",
      title: "Replacement",
      defaults: () => ({ config: {} }),
      run: replacement,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      when((key) => {
        if (!key.endsWith(".outcome")) return;
        writing.resolve();
        return held.promise;
      });
      f.settleStartup();
      await vi.advanceTimersByTimeAsync(5_000);
      await writing.promise;
      f.native.claim.mockImplementationOnce(() => {
        claiming.resolve();
        return claimed.promise;
      });
      const retyping = f.service.retype(bot, "example/replacement");
      await claiming.promise;
      f.emit({
        events: [
          event("while-writing", {
            pubkey: viewer,
            tags: [
              ["h", channel],
              ["p", bot],
            ],
          }),
        ],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.run).not.toHaveBeenCalled();
      expect(replacement).not.toHaveBeenCalled();
      claimed.resolve(true);
      await retyping;
      await vi.advanceTimersByTimeAsync(0);
      expect(f.run).not.toHaveBeenCalled();
      expect(replacement).toHaveBeenCalledOnce();
    } finally {
      claimed.resolve(true);
      held.resolve();
      await f.ctx.fiber.dispose();
      vi.useRealTimers();
    }
  });

  it("reconciles saved dispatches that do not fit in the initial queue", async () => {
    const storage = memoryStorage();
    const ledger = new WakeLedger(storage);
    const binding = { payload: "input", session: "thread" };
    const now = Date.now();
    const outstanding = 33;
    for (let index = 0; index < outstanding; index++) {
      const saved = await ledger.prepare({
        v: 1,
        agent: bot,
        plugin: "example",
        pluginRevision: "one",
        recover: true,
        occurrence: `check:${index}`,
        text: wake.text,
        route: { channel, root: wake.root },
        anchor: { id: index.toString(16).padStart(64, "0"), at: now },
        at: now,
      });
      if ("conflict" in saved) throw new Error(saved.conflict);
      await ledger.claim(bot, saved.id, "nonce", binding);
    }
    const recovered = await setup({
      storage: crashed(storage),
      identities: [echo],
      supportsGuardedWake: true,
      wakeReceipts: true,
      reconcilesKeyedWake: true,
      answer: async (delivery) => {
        expect(delivery.recoveringWake).toEqual(binding);
        expect(await delivery.dispatching?.(binding)).toBe(false);
        delivery.received?.({ turnId: "original turn" });
      },
    });
    try {
      await vi.waitFor(async () => {
        const states = await wakeStates(recovered.storage);
        expect(states).toHaveLength(outstanding);
        expect(new Set(states.map(({ state }) => state))).toEqual(
          new Set(["completed"]),
        );
      });
      expect(recovered.run).toHaveBeenCalledTimes(outstanding);
      expect(recovered.service.interruptedWakes(bot)).toEqual([]);
    } finally {
      await recovered.ctx.fiber.dispose();
    }
  });

  it("rejects a non-string occurrence before saving a wake", async () => {
    const f = await start("keyed", memoryStorage());
    const invalid = { ...wake, occurrence: 123 } as unknown as typeof wake;
    expect(() => f.plugin.agents.wake(bot, invalid, guard)).toThrow(
      "A wake's occurrence",
    );
    expect(f.run).not.toHaveBeenCalled();
    expect(await wakeStates(f.storage)).toEqual([]);
    await f.ctx.fiber.dispose();
  });

  it.each([false, true])(
    "keeps a saved wake's original time on resubmission (restart: %s)",
    async (restart) => {
      vi.useFakeTimers();
      const storage = gated();
      storage.when((key) => {
        if (key.endsWith(".claim")) throw new Error("Disk full");
      });
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const first = await start("keyed", storage.store);
      const options = { current: () => true };
      await expect(
        first.plugin.agents.wake(bot, wake, options),
      ).resolves.toEqual({
        status: "dropped",
        reason: "pending",
      });
      expect(first.run.mock.calls[0]?.[0].trigger).not.toHaveProperty(
        "recoveredPrepared",
      );
      const firstTrigger = first.run.mock.calls[0]?.[0].trigger;
      if (firstTrigger?.type !== "plugin")
        throw new Error("Expected a plugin wake");
      vi.setSystemTime(Date.now() + 1_000);
      storage.when(undefined);
      const secondStore = restart ? crashed(storage.base) : undefined;
      if (restart) await first.ctx.fiber.dispose();
      const second = secondStore ? await start("keyed", secondStore) : first;
      await vi.advanceTimersByTimeAsync(0);
      expect(second.run).toHaveBeenCalledTimes(restart ? 0 : 1);
      await expect(
        second.plugin.agents.wake(bot, wake, guard),
      ).resolves.toEqual({
        status: "delivered",
      });
      expect(second.run.mock.calls.at(-1)?.[0].trigger).toMatchObject({
        recoveredPrepared: true,
        id: firstTrigger.id,
        at: firstTrigger.at,
      });
      await second.ctx.fiber.dispose();
    },
  );

  it("recovers a prepared wake explicitly authorized on resubmission", async () => {
    const storage = gated();
    storage.when((key) => {
      if (key.endsWith(".claim")) throw new Error("Disk full");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await start("keyed", storage.store);
    const pending = { status: "dropped", reason: "pending" };
    await expect(
      first.plugin.agents.wake(bot, wake, { current: () => true }),
    ).resolves.toEqual(pending);
    await expect(first.plugin.agents.wake(bot, wake, guard)).resolves.toEqual(
      pending,
    );
    const saved = crashed(storage.base);
    await first.ctx.fiber.dispose();

    const next = await start("keyed", saved);
    await vi.waitFor(() =>
      expect(wakeStates(next.storage)).resolves.toEqual([
        { occurrence: wake.occurrence, state: "completed" },
      ]),
    );
    expect(next.run).toHaveBeenCalledOnce();
    await next.ctx.fiber.dispose();
  });

  describe.each(Object.keys(tiers) as (keyof typeof tiers)[])(
    "with a %s harness",
    (tier) => {
      it("saves nothing and sends nothing when the record can't be saved, then delivers a resend once", async () => {
        const { store, base, when } = gated();
        when((key) => {
          if (key.startsWith(WAKE_PREFIX)) throw new Error("Disk full");
        });
        const first = await start(tier, store);
        await expect(
          first.plugin.agents.wake(bot, wake, guard),
        ).resolves.toEqual({
          status: "dropped",
          reason: "pending",
        });
        expect(first.run).not.toHaveBeenCalled();
        await first.ctx.fiber.dispose();
        const second = await start(tier, crashed(base));
        await settle();
        expect(second.run).not.toHaveBeenCalled();
        await expect(
          second.plugin.agents.wake(bot, wake, guard),
        ).resolves.toEqual({
          status: "delivered",
        });
        expect(second.run).toHaveBeenCalledOnce();
        await expect(wakeStates(second.storage)).resolves.toEqual([
          { occurrence: "check:pr-1", state: "completed" },
        ]);
        await second.ctx.fiber.dispose();
      });

      it("sends nothing when the handoff mark can't be saved, and sends it once after a crash before the mark", async () => {
        const { store, base, when } = gated();
        when((key) => {
          if (key.endsWith(".claim")) throw new Error("Disk full");
        });
        const first = await start(tier, store);
        await expect(
          first.plugin.agents.wake(bot, wake, guard),
        ).resolves.toEqual({
          status: "dropped",
          reason: "pending",
        });
        // A type without receipts is never called; a keyed one sends nothing.
        expect(first.run.mock.calls.length).toBe(tier === "keyed" ? 1 : 0);
        await expect(wakeStates(base)).resolves.toEqual([
          { occurrence: "check:pr-1", state: "prepared" },
        ]);
        await first.ctx.fiber.dispose();
        const second = await start(tier, crashed(base));
        await vi.waitFor(() =>
          expect(wakeStates(second.storage)).resolves.toEqual([
            { occurrence: "check:pr-1", state: "completed" },
          ]),
        );
        expect(second.run).toHaveBeenCalledOnce();
        expect(second.run.mock.calls[0]?.[0].trigger).toMatchObject({
          type: "plugin",
          channel,
          root: wake.root,
          text: wake.text,
        });
        // The plugin's resend finds it delivered.
        await expect(
          second.plugin.agents.wake(bot, wake, guard),
        ).resolves.toEqual({
          status: "delivered",
        });
        expect(second.run).toHaveBeenCalledOnce();
        await second.ctx.fiber.dispose();
      });

      it("shows an uncertain handoff after restart and refuses to resend it", async () => {
        const first = await start(tier, memoryStorage(), async (d) => {
          if (tier === "keyed") await d.dispatching?.({ payload: "input" });
          d.workingUntil(never());
        });
        void first.plugin.agents.wake(bot, wake, guard);
        await vi.waitFor(() =>
          expect(wakeStates(first.storage)).resolves.toEqual([
            { occurrence: "check:pr-1", state: "dispatching" },
          ]),
        );
        const storage = crashed(first.storage);
        await first.ctx.fiber.dispose();
        if (tier === "keyed") {
          const ledger = new WakeLedger(storage);
          const [parent] = await ledger.load(bot);
          if (!parent?.record) throw new Error("Missing wake");
          await ledger.prepare({
            ...parent.record,
            occurrence: `retry:${wake.occurrence}`,
            retryOf: parent.id,
          });
        }
        const second = await start(tier, storage);
        await vi.waitFor(() =>
          expect(
            second.service.snapshot().interrupted.map((a) => a.name),
          ).toEqual(["Echo"]),
        );
        expect(second.run).not.toHaveBeenCalled();
        const [interrupted] = second.service.interruptedWakes(bot);
        expect(interrupted).toMatchObject({
          occurrence: "check:pr-1",
          plugin: "example",
          channel,
          root: wake.root,
          uncertain: true,
        });
        await expect(
          second.plugin.agents.wake(bot, wake, guard),
        ).resolves.toEqual({
          status: "dropped",
          reason: "interrupted",
        });
        await expect(
          second.service.retryInterruptedWake(bot, interrupted?.id ?? ""),
        ).rejects.toThrow("Delivery uncertain");
        second.service.resumeInterrupted();
        await settle();
        expect(second.run).not.toHaveBeenCalled();
        await second.ctx.fiber.dispose();
      });
    },
  );

  it("keeps a saved receipt across a crash mid-turn, sends nothing again by itself, and shows its turn as unfinished, apart from interrupted wakes", async () => {
    const first = await start("keyed", memoryStorage(), async (d) => {
      if (await d.dispatching?.({ payload: "input" })) d.received?.();
      d.workingUntil(never());
    });
    await expect(first.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "delivered",
    });
    const storage = crashed(first.storage);
    await first.ctx.fiber.dispose();
    const ledger = new WakeLedger(storage);
    const [entry] = await ledger.load(bot);
    if (!entry?.record) throw new Error("Expected the saved wake");
    const another = await ledger.prepare({
      ...entry.record,
      occurrence: "another",
      anchor: { id: "b".repeat(64), at: Date.now() },
    });
    if ("conflict" in another) throw new Error(another.conflict);
    await ledger.claim(bot, another.entry.id, "nonce", { payload: "another" });
    await ledger.interrupt(bot, another.entry.id);
    const second = await start("keyed", storage);
    await vi.waitFor(() =>
      expect(second.service.snapshot().interrupted.map((a) => a.name)).toEqual([
        "Echo",
      ]),
    );
    expect(second.service.interruptedWakes(bot)).toMatchObject([
      { occurrence: "another" },
    ]);
    const [unfinished] = second.service.unfinishedWakes(bot);
    expect(unfinished).toMatchObject({
      occurrence: "check:pr-1",
      channel,
      root: wake.root,
    });
    second.service.resumeInterrupted();
    await settle();
    expect(second.service.unfinishedWakes(bot)).toEqual([unfinished]);
    await expect(second.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "delivered",
    });
    await settle();
    expect(second.run).not.toHaveBeenCalled();
    // An explicit retry is one new occurrence on the saved route.
    const before = second.service.snapshot();
    await second.service.retryInterruptedWake(bot, unfinished?.id ?? "");
    expect(second.service.snapshot().interrupted).toEqual(before.interrupted);
    expect(second.service.snapshot()).not.toBe(before);
    expect(second.service.unfinishedWakes(bot)).toEqual([]);
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
    expect(second.run.mock.calls[0]?.[0].trigger).toMatchObject({
      channel,
      root: wake.root,
      occurrence: "retry:check:pr-1",
      retryOf: unfinished?.id,
    });
    await expect(wakeStates(second.storage)).resolves.toEqual(
      expect.arrayContaining([{ occurrence: "check:pr-1", state: "accepted" }]),
    );
    await second.ctx.fiber.dispose();
  });

  it("admits work after custody returns while a recovery notice write is pending", async () => {
    vi.useFakeTimers();
    const disk = sharedFiles().open();
    const first = await start("keyed", disk, async (delivery) => {
      await delivery.dispatching?.({ payload: "input" });
      delivery.workingUntil(never());
    });
    void first.plugin.agents.wake(bot, wake, guard);
    await vi.waitFor(() =>
      expect(wakeStates(disk)).resolves.toEqual([
        { occurrence: wake.occurrence, state: "dispatching" },
      ]),
    );
    const saved = crashed(disk);
    await first.ctx.fiber.dispose();
    const writing = runnerGate();
    const release = runnerGate();
    const storage = fileStore(
      new Map(),
      saved.set,
      async (key, value) => {
        if (key.endsWith(".outcome")) {
          writing.resolve();
          await release.promise;
        }
        return saved.add(key, value);
      },
      saved.read,
      saved.scan,
    );
    const next = await start("keyed", storage);
    try {
      await vi.advanceTimersByTimeAsync(0);
      await writing.promise;
      next.native.claim.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(next.service.canDeliverMention(bot)).toBe(false);
      next.native.claim.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(next.service.canDeliverMention(bot)).toBe(true);
      next.emit({
        events: [
          event("after-custody-returns", {
            pubkey: viewer,
            tags: [
              ["h", channel],
              ["p", bot],
            ],
          }),
        ],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        next.run.mock.calls.map(([delivery]) => delivery.trigger.type),
      ).toEqual(["mention"]);
      release.resolve();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(next.service.interruptedWakes(bot)).toMatchObject([
        { occurrence: wake.occurrence, uncertain: true },
      ]);
    } finally {
      release.resolve();
      await next.ctx.fiber.dispose();
    }
  });

  it.each(["dispatching", "accepted"] as const)(
    "admits a mention while a recovered %s wake's notice write stalls",
    async (state) => {
      const first = await start("keyed", memoryStorage(), async (delivery) => {
        if (
          (await delivery.dispatching?.({ payload: "input" })) &&
          state === "accepted"
        )
          delivery.received?.();
        delivery.workingUntil(never());
      });
      void first.plugin.agents.wake(bot, wake, guard);
      await vi.waitFor(() =>
        expect(wakeStates(first.storage)).resolves.toEqual([
          { occurrence: wake.occurrence, state },
        ]),
      );
      const { store, when } = gated(crashed(first.storage));
      await first.ctx.fiber.dispose();
      const started = runnerGate();
      const release = runnerGate();
      const part = state === "accepted" ? ".left" : ".outcome";
      const writes = vi.fn();
      when((key) => {
        if (!key.endsWith(part)) return;
        writes();
        started.resolve();
        return release.promise;
      });
      const next = await start("keyed", store);
      try {
        await started.promise;
        next.emit({
          events: [
            event("during-wake-recovery", {
              pubkey: viewer,
              tags: [
                ["h", channel],
                ["p", bot],
              ],
            }),
          ],
        });
        await vi.waitFor(() => expect(next.run).toHaveBeenCalledOnce());
        expect(next.run.mock.calls[0]?.[0].trigger.type).toBe("mention");
        expect(writes).toHaveBeenCalledOnce();
        release.resolve();
        await vi.waitFor(() =>
          expect(
            state === "accepted"
              ? next.service.unfinishedWakes(bot)
              : next.service.interruptedWakes(bot),
          ).toMatchObject([{ occurrence: wake.occurrence }]),
        );
        expect(next.run).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        await next.ctx.fiber.dispose();
      }
    },
  );

  it.each([false, true])(
    "reconciles a receipt saved while recovery marks the wake interrupted (completed %s)",
    async (completed) => {
      const first = await start("keyed", memoryStorage(), async (delivery) => {
        await delivery.dispatching?.({ payload: "input" });
        delivery.workingUntil(never());
      });
      void first.plugin.agents.wake(bot, wake, guard);
      await vi.waitFor(() =>
        expect(wakeStates(first.storage)).resolves.toEqual([
          { occurrence: wake.occurrence, state: "dispatching" },
        ]),
      );
      const { base, store, when } = gated(crashed(first.storage));
      await first.ctx.fiber.dispose();
      const writer = new WakeLedger(base);
      const [saved] = await writer.load(bot);
      if (!saved) throw new Error("Expected the saved wake");
      const written = deferred<void>();
      when(async (key) => {
        if (!key.endsWith(`${saved.id}.outcome`)) return;
        when(undefined);
        await writer.accept(bot, saved.id);
        if (completed) await writer.complete(bot, saved.id);
        written.resolve();
      });
      const second = await start("keyed", store);
      try {
        await written.promise;
        await settle();
        expect(second.service.interruptedWakes(bot)).toEqual([]);
        expect(
          second.service.unfinishedWakes(bot).map((entry) => entry.id),
        ).toEqual(completed ? [] : [saved.id]);
        expect(
          base.keys().some((key) => key.endsWith(`${saved.id}.left`)),
        ).toBe(!completed);
        expect(second.run).not.toHaveBeenCalled();
      } finally {
        await second.ctx.fiber.dispose();
      }
    },
  );

  it.each(["dispatching", "accepted"] as const)(
    "recovers later prepared wakes while retrying a failed %s recovery write",
    async (state) => {
      vi.useFakeTimers();
      const first = await start("keyed", memoryStorage(), async (delivery) => {
        if (await delivery.dispatching?.({ payload: "input" })) {
          if (state === "accepted") delivery.received?.();
          delivery.workingUntil(never());
        }
      });
      void first.plugin.agents.wake(bot, wake, guard);
      await vi.waitFor(() =>
        expect(wakeStates(first.storage)).resolves.toEqual([
          { occurrence: wake.occurrence, state },
        ]),
      );
      const { base, store, when } = gated(crashed(first.storage));
      await first.ctx.fiber.dispose();
      const ledger = new WakeLedger(base);
      const [blocked] = await ledger.load(bot);
      if (!blocked?.record) throw new Error("Expected the saved wake");
      const another = await ledger.prepare({
        ...blocked.record,
        occurrence: "another",
        anchor: { id: "b".repeat(64), at: Date.now() },
      });
      if ("conflict" in another) throw new Error(another.conflict);
      const part = state === "dispatching" ? "outcome" : "left";
      when((key) => {
        if (key.endsWith(`${blocked.id}.${part}`))
          throw new Error("Unreadable recovery key");
      });
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const second = await start("keyed", store);
      await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
      expect(second.run.mock.calls[0]?.[0].trigger).toMatchObject({
        occurrence: "another",
      });
      when(undefined);
      await vi.advanceTimersByTimeAsync(5_000);
      if (state === "dispatching")
        expect(second.service.interruptedWakes(bot)).toMatchObject([
          { occurrence: wake.occurrence },
        ]);
      else
        expect(second.service.unfinishedWakes(bot)).toMatchObject([
          { occurrence: wake.occurrence },
        ]);
      expect(second.run).toHaveBeenCalledOnce();
      await second.ctx.fiber.dispose();
    },
  );

  it("recovers an uncertain wake when its plugin resends during the initial ledger read", async () => {
    const first = await start("keyed", memoryStorage(), async (d) => {
      await d.dispatching?.({ payload: "input" });
      d.workingUntil(never());
    });
    void first.plugin.agents.wake(bot, wake, guard);
    await vi.waitFor(() =>
      expect(wakeStates(first.storage)).resolves.toEqual([
        { occurrence: wake.occurrence, state: "dispatching" },
      ]),
    );
    const base = crashed(first.storage);
    await first.ctx.fiber.dispose();

    const reading = runnerGate();
    let firstScan = true;
    const second = await start("keyed", {
      ...base,
      scan: async (prefix) => {
        if (firstScan && prefix.startsWith(WAKE_PREFIX)) {
          firstScan = false;
          await reading.promise;
        }
        return base.scan(prefix);
      },
    });
    await vi.waitFor(() => expect(firstScan).toBe(false));
    await expect(second.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "dropped",
      reason: "pending",
    });
    reading.resolve();
    await vi.waitFor(() =>
      expect(second.service.interruptedWakes(bot)).toMatchObject([
        { occurrence: wake.occurrence },
      ]),
    );
    expect(second.run).not.toHaveBeenCalled();
    await second.ctx.fiber.dispose();
  });

  it("recovers a wake left by the intervening holder after taking custody again", async () => {
    vi.useFakeTimers();
    const files = sharedFiles();
    const first = await start("plain", files.open());
    await vi.advanceTimersByTimeAsync(5_000);
    first.native.claim.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(5_000);

    const { store, when } = gated(files.open());
    when((key) => {
      if (key.endsWith(".claim")) throw new Error("Disk full");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const second = await start("plain", store);
    await expect(second.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "dropped",
      reason: "pending",
    });
    await expect(wakeStates(files.open())).resolves.toEqual([
      { occurrence: wake.occurrence, state: "prepared" },
    ]);
    await second.ctx.fiber.dispose();

    first.native.claim.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
    await expect(wakeStates(files.open())).resolves.toEqual([
      { occurrence: wake.occurrence, state: "completed" },
    ]);
    await first.ctx.fiber.dispose();
  });

  it("discovers a wake published after the new holder's first scan", async () => {
    vi.useFakeTimers();
    const files = sharedFiles();
    const { store, when } = gated(files.open());
    const first = await start("keyed", store);
    const writing = runnerGate();
    const finished = runnerGate();
    when((key) => {
      if (!key.startsWith(WAKE_PREFIX)) return;
      writing.resolve();
      return finished.promise;
    });
    const submitted = first.plugin.agents.wake(bot, wake, guard);
    await writing.promise;
    first.native.claim.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(5_000);

    const scanned = runnerGate();
    const reader = files.open();
    const second = await start("keyed", {
      ...reader,
      async scan(prefix) {
        const saved = await reader.scan(prefix);
        if (prefix.startsWith(WAKE_PREFIX)) scanned.resolve();
        return saved;
      },
    });
    await scanned.promise;
    expect(second.run).not.toHaveBeenCalled();
    when(undefined);
    finished.resolve();
    await submitted;
    await expect(wakeStates(reader)).resolves.toEqual([
      { occurrence: wake.occurrence, state: "prepared" },
    ]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.run).not.toHaveBeenCalled();
    expect(second.run).toHaveBeenCalledOnce();
    await expect(wakeStates(reader)).resolves.toEqual([
      { occurrence: wake.occurrence, state: "completed" },
    ]);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(second.run).toHaveBeenCalledOnce();
    await second.ctx.fiber.dispose();
    await first.ctx.fiber.dispose();
  });

  it("delivers a mention while another agent's wake save is stalled", async () => {
    vi.useFakeTimers();
    const other = "b".repeat(64);
    const files = sharedFiles();
    const disk = files.open();
    const writing = runnerGate();
    const release = runnerGate();
    const storage = fileStore(
      new Map(),
      async (key, value) => {
        if (key.startsWith(`${WAKE_PREFIX}${other}:`)) {
          writing.resolve();
          await release.promise;
        }
        await disk.set(key, value);
      },
      undefined,
      disk.read,
      disk.scan,
    );
    const f = await start("keyed", storage);
    const ledger = new WakeLedger(storage);
    const now = Date.now();
    await vi.advanceTimersByTimeAsync(0);
    const pending = ledger.prepare({
      v: 1,
      agent: other,
      plugin: "example",
      occurrence: wake.occurrence,
      text: wake.text,
      route: { channel, root: wake.root },
      anchor: { id: "e".repeat(64), at: now },
      at: now,
    });
    try {
      await writing.promise;
      await vi.advanceTimersByTimeAsync(35_000);
      f.emit({
        events: [
          event("while-wake-save-stalls", {
            pubkey: viewer,
            tags: [
              ["h", channel],
              ["p", bot],
            ],
          }),
        ],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.run).toHaveBeenCalledOnce();
      expect(f.run.mock.calls[0]?.[0].trigger.type).toBe("mention");
    } finally {
      release.resolve();
      await pending;
      await f.ctx.fiber.dispose();
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "does not retry a wake completed by the previous holder (after discovery: %s)",
    async (discover) => {
      vi.useFakeTimers();
      const files = sharedFiles();
      const first = await start("keyed", files.open(), async (d) => {
        if (!(await d.dispatching?.({ payload: "input" }))) return;
        d.received?.();
        d.workingUntil(never());
      });
      await first.plugin.agents.wake(bot, wake, guard);
      await first.ctx.fiber.dispose();

      const second = await start("keyed", files.open());
      await vi.waitFor(() =>
        expect(second.service.unfinishedWakes(bot)).toHaveLength(1),
      );
      const [unfinished] = second.service.unfinishedWakes(bot);
      if (!unfinished) throw new Error("Expected an unfinished wake");
      const oldHolder = new WakeLedger(files.open());
      await oldHolder.load(bot);
      await oldHolder.complete(bot, unfinished.id);
      if (discover) {
        await vi.advanceTimersByTimeAsync(35_000);
        expect(second.service.unfinishedWakes(bot)).toEqual([]);
      }
      await expect(
        second.service.retryInterruptedWake(bot, unfinished.id),
      ).rejects.toThrow("That wake is not interrupted, or was retried");
      expect(second.service.unfinishedWakes(bot)).toEqual([]);
      expect(second.run).not.toHaveBeenCalled();
      await second.ctx.fiber.dispose();
    },
  );

  it("shares a durable discovery scan and skips already completed wakes", async () => {
    vi.useFakeTimers();
    const files = sharedFiles();
    const reader = files.open();
    const scan = vi.fn(reader.scan);
    const ledger = new WakeLedger({ ...reader, scan });
    const record = {
      v: 1 as const,
      agent: bot,
      plugin: "example",
      occurrence: wake.occurrence,
      text: wake.text,
      route: { channel, root: wake.root },
      anchor: { id: "e".repeat(64), at: Date.now() },
      at: Date.now(),
    };
    const saved = await ledger.prepare(record);
    if ("conflict" in saved) throw new Error(saved.conflict);
    await ledger.claim(bot, saved.id, "nonce", { payload: "old" });
    await ledger.accept(bot, saved.id);
    await ledger.complete(bot, saved.id);
    await Promise.all([ledger.discover(bot), ledger.discover("b".repeat(64))]);
    expect(scan).toHaveBeenCalledExactlyOnceWith(
      WAKE_PREFIX,
      [`${WAKE_PREFIX}${bot}:${saved.id}`],
      expect.any(Object),
    );
    const writer = new WakeLedger(files.open());
    const next = await writer.prepare({ ...record, occurrence: "new" });
    if ("conflict" in next) throw new Error(next.conflict);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(ledger.discover(bot)).resolves.toMatchObject([
      { id: next.id, record: { occurrence: "new" } },
    ]);
    expect(scan).toHaveBeenCalledTimes(2);
    const kept = ledger.entry(bot, saved.id);
    expect(kept && stateOf(kept)).toBe("completed");
  });

  it("updates a saved wake notice when custody changes", async () => {
    vi.useFakeTimers();
    const f = await start("keyed", sharedFiles().open(), async (d) => {
      if (await d.dispatching?.({ payload: "input" })) d.dropWake?.("refused");
    });
    await f.plugin.agents.wake(bot, wake, guard);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.snapshot().interrupted).toHaveLength(1);
    f.native.claim.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.service.snapshot().interrupted).toEqual([]);
    f.native.claim.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.service.snapshot().interrupted).toHaveLength(1);
    await f.ctx.fiber.dispose();
  });

  it("keeps a queued admission visible as delivered but unfinished", async () => {
    vi.useFakeTimers();
    const { store, when } = gated();
    const f = await start("keyed", store, async (d) => {
      if (!(await d.dispatching?.({ payload: "input" }))) return;
      d.received?.({ turnId: "queued" });
      d.dropWake?.("pending");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    when((key) => {
      if (key.endsWith(".left")) throw new Error("Disk full");
    });
    await expect(f.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "delivered",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.unfinishedWakes(bot)).toHaveLength(0);
    when(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.run).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(f.service.unfinishedWakes(bot)).toHaveLength(1),
    );
    await expect(wakeStates(f.storage)).resolves.toEqual([
      { occurrence: wake.occurrence, state: "accepted" },
    ]);
    await f.ctx.fiber.dispose();
  });

  it("keeps a confirmed refusal retryable after outcome storage recovers", async () => {
    vi.useFakeTimers();
    const { store, when } = gated();
    let first = true;
    const f = await start("keyed", store, async (d) => {
      if (!(await d.dispatching?.({ payload: "input" }))) return;
      if (first) {
        first = false;
        d.dropWake?.("refused");
      } else d.received?.();
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    when((key) => {
      if (key.endsWith(".outcome")) throw new Error("Disk full");
    });
    await expect(f.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "dropped",
      reason: "pending",
    });
    when(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    const [interrupted] = f.service.interruptedWakes(bot);
    if (!interrupted) throw new Error("Expected an interrupted wake");
    expect(interrupted.uncertain).toBeUndefined();
    await f.service.retryInterruptedWake(bot, interrupted.id);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    await expect(f.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "dropped",
      reason: "interrupted",
    });
    await f.ctx.fiber.dispose();
  });

  it("does not acknowledge a wake the fallback harness ignored", async () => {
    const f = await start("plain", memoryStorage(), (d) => d.ignored?.());
    await expect(f.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "dropped",
      reason: "interrupted",
    });
    await expect(wakeStates(f.storage)).resolves.toEqual([
      { occurrence: wake.occurrence, state: "interrupted" },
    ]);
    await f.ctx.fiber.dispose();
  });

  it("reads the saved outcome on resend without scanning other occurrences", async () => {
    const base = memoryStorage();
    let allowScans = true;
    const f = await start("keyed", {
      ...base,
      scan: async (prefix) => {
        if (!allowScans)
          throw new Error("Resend must read only its occurrence");
        return base.scan(prefix);
      },
    });
    await expect(f.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "delivered",
    });
    allowScans = false;
    await expect(f.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "delivered",
    });
    expect(f.run).toHaveBeenCalledOnce();
    await f.ctx.fiber.dispose();
  });

  it("does not report delivery when interruption won the receipt write", async () => {
    const { store, base, when } = gated();
    const f = await start("keyed", store);
    when((key) => {
      if (key.endsWith(".outcome"))
        return base
          .add(key, JSON.stringify({ state: "interrupted", at: Date.now() }))
          .then(() => {});
    });

    await expect(f.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "dropped",
      reason: "interrupted",
    });
    await expect(wakeStates(base)).resolves.toEqual([
      { occurrence: wake.occurrence, state: "interrupted" },
    ]);
    await f.ctx.fiber.dispose();
  });

  it("persists a delayed wake receipt after a temporary storage failure without resending", async () => {
    vi.useFakeTimers();
    const { store, base, when } = gated();
    const f = await start("keyed", store);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let failures = 0;
    when((key) => {
      if (failures < 3 && key.endsWith(".outcome")) {
        failures++;
        throw new Error("Disk full");
      }
    });
    const initial = f.plugin.agents.wake(bot, wake, guard);
    await vi.advanceTimersByTimeAsync(0);
    await expect(initial).resolves.toEqual({
      status: "dropped",
      reason: "pending",
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(failures).toBe(3);
    expect(f.service.interruptedWakes(bot)).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(f.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "delivered",
    });
    await vi.waitFor(() =>
      expect(wakeStates(base)).resolves.toEqual([
        { occurrence: wake.occurrence, state: "completed" },
      ]),
    );
    expect(f.run).toHaveBeenCalledOnce();
    await f.ctx.fiber.dispose();
  });

  it("saves a receipt after storage recovers while the delivered turn is running", async () => {
    vi.useFakeTimers();
    const { store, base, when } = gated();
    const turn = runnerGate();
    const f = await start("keyed", store, async (d) => {
      if (!(await d.dispatching?.({ payload: "input" }))) return;
      d.received?.({ turnId: "t" });
      await turn.promise;
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    when((key) => {
      if (key.endsWith(".outcome")) throw new Error("Disk full");
    });
    const delivered = f.plugin.agents.wake(bot, wake, guard);
    await vi.advanceTimersByTimeAsync(0);
    await expect(wakeStates(base)).resolves.toEqual([
      { occurrence: wake.occurrence, state: "dispatching" },
    ]);
    when(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(delivered).resolves.toEqual({ status: "delivered" });
    await expect(wakeStates(base)).resolves.toEqual([
      { occurrence: wake.occurrence, state: "accepted" },
    ]);
    turn.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await expect(wakeStates(base)).resolves.toEqual([
      { occurrence: wake.occurrence, state: "completed" },
    ]);
    expect(f.run).toHaveBeenCalledOnce();
    await f.ctx.fiber.dispose();
  });

  it("reconciles a wake claim whose save acknowledgement was lost", async () => {
    const base = memoryStorage();
    let lost = false;
    const store: AgentStore = {
      ...base,
      add: async (key, value) => {
        const held = await base.add(key, value);
        if (!lost && key.endsWith(".claim")) {
          lost = true;
          throw new Error("Claim acknowledgement was lost");
        }
        return held;
      },
    };
    const f = await start("keyed", store);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(f.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "delivered",
    });
    expect(lost).toBe(true);
    await vi.waitFor(() =>
      expect(wakeStates(base)).resolves.toEqual([
        { occurrence: wake.occurrence, state: "completed" },
      ]),
    );
    expect(f.run).toHaveBeenCalledOnce();
    await f.ctx.fiber.dispose();
  });

  it("recovers a prepared plugin wake when shutdown interrupts harness setup", async () => {
    vi.useFakeTimers();
    const store = memoryStorage();
    const preparing = runnerGate();
    const first = await start("keyed", store, async () => preparing.promise);
    const original = first.plugin.agents.wake(bot, wake, guard);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.run).toHaveBeenCalledOnce();
    await first.ctx.fiber.dispose();
    preparing.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await original;
    await expect(wakeStates(store)).resolves.toEqual([
      { occurrence: wake.occurrence, state: "prepared" },
    ]);
    const restarted = await start("keyed", crashed(store));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(restarted.run).toHaveBeenCalledOnce();
    await restarted.ctx.fiber.dispose();
  });

  it("shows an uncertain wake after an interruption write fails", async () => {
    vi.useFakeTimers();
    const { store, when } = gated();
    const f = await start("keyed", store, async (d) => {
      await d.dispatching?.({ payload: "input" });
      throw new Error("The harness stopped before reporting a receipt");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let failed = false;
    when((key) => {
      if (!failed && key.endsWith(".outcome")) {
        failed = true;
        throw new Error("Disk full");
      }
    });
    const outcome = f.plugin.agents.wake(bot, wake, guard);
    await vi.advanceTimersByTimeAsync(0);
    await expect(outcome).resolves.toEqual({
      status: "dropped",
      reason: "pending",
    });
    expect(failed).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.service.interruptedWakes(bot)).toMatchObject([
      { uncertain: true },
    ]);
    expect(f.run).toHaveBeenCalledOnce();
    await f.ctx.fiber.dispose();
  });

  it("settles a wake whose harness changes while its claim is being saved", async () => {
    const { store, when } = gated();
    const gate = runnerGate();
    const writing = runnerGate();
    when((key) => {
      if (!key.endsWith(".claim")) return;
      writing.resolve();
      return gate.promise;
    });
    const identities: AgentIdentity[] = [echo];
    const sent = vi.fn();
    const f = await setup({
      storage: store,
      identities,
      supportsGuardedWake: true,
      wakeReceipts: true,
      answer: async (d) => {
        if (await d.dispatching?.({ payload: "input" })) sent();
      },
    });
    f.plugin.agents.register({
      id: "replacement",
      title: "Replacement",
      defaults: () => ({ config: {} }),
      run: async () => {},
    });
    const outcome = f.plugin.agents.wake(bot, wake, guard);
    await writing.promise;
    identities[0] = { ...echo, type: "example/replacement" };
    await f.service.refresh();
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.type).toBe("example/replacement"),
    );
    gate.resolve();
    await outcome;
    await vi.waitFor(() =>
      expect(f.service.interruptedWakes(bot)).toHaveLength(1),
    );
    expect(sent).not.toHaveBeenCalled();
    await f.ctx.fiber.dispose();
  });

  it("records a permanent conflict reported by a recovered harness", async () => {
    const { store, base, when } = gated();
    when((key) => {
      if (key.endsWith(".claim")) throw new Error("Disk full");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await start("keyed", store);
    await first.plugin.agents.wake(bot, wake, guard);
    const storage = crashed(base);
    await first.ctx.fiber.dispose();

    const second = await start("keyed", storage, (d) => {
      d.dropWake?.("conflict");
    });
    await vi.waitFor(() =>
      expect(wakeStates(storage)).resolves.toEqual([
        { occurrence: "check:pr-1", state: "conflict" },
      ]),
    );
    await expect(second.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "dropped",
      reason: "conflict",
    });
    await second.ctx.fiber.dispose();
  });

  it("cancels a recoverable wake when a stale resubmission omits the opt-in", async () => {
    const { store, base, when } = gated();
    const f = await start("keyed", store);
    when((key) => {
      if (key.endsWith(".claim")) throw new Error("Disk full");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(f.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "dropped",
      reason: "pending",
    });
    when(undefined);
    await expect(
      f.plugin.agents.wake(bot, wake, {
        current: () => false,
      }),
    ).resolves.toEqual({ status: "dropped", reason: "stale" });
    await expect(wakeStates(base)).resolves.toEqual([
      { occurrence: wake.occurrence, state: "cancelled" },
    ]);
    const storage = crashed(base);
    await f.ctx.fiber.dispose();
    const restarted = await start("keyed", storage);
    await expect(
      restarted.plugin.agents.wake(bot, wake, guard),
    ).resolves.toEqual({
      status: "dropped",
      reason: "stale",
    });
    expect(restarted.run).not.toHaveBeenCalled();
    await restarted.ctx.fiber.dispose();
  });

  it("waits for a fresh plugin guard before recovering an occurrence by default", async () => {
    const { store, base, when } = gated();
    const first = await start("keyed", store);
    const waitingForClaim = runnerGate();
    when((key) =>
      key.endsWith(".claim") ? waitingForClaim.promise : undefined,
    );
    void first.plugin.agents.wake(bot, wake, { current: () => true });
    await vi.waitFor(() =>
      expect(wakeStates(base)).resolves.toEqual([
        { occurrence: wake.occurrence, state: "prepared" },
      ]),
    );
    const storage = crashed(base);
    await first.ctx.fiber.dispose();

    const second = await start("keyed", storage);
    await settle();
    expect(await wakeStates(storage)).toEqual([
      { occurrence: wake.occurrence, state: "prepared" },
    ]);
    expect(second.run).not.toHaveBeenCalled();
    await expect(
      second.plugin.agents.wake(bot, wake, {
        current: () => true,
      }),
    ).resolves.toEqual({ status: "delivered" });
    expect(second.run).toHaveBeenCalledOnce();
    waitingForClaim.resolve();
    await second.ctx.fiber.dispose();
  });

  it.each(["disabled", "updated"] as const)(
    "checks authorization when a saved wake's plugin is %s",
    async (change) => {
      const { store, base, when } = gated();
      const first = await start("plain", store);
      const source = Object.freeze({ id: "reminders", revision: "one" });
      const plugin = first.ctx.extend({ pluginOwner: source });
      vi.spyOn(console, "warn").mockImplementation(() => {});
      when((key) => {
        if (key.endsWith(".claim")) throw new Error("Disk full");
      });
      await expect(plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
        status: "dropped",
        reason: "pending",
      });
      const storage = crashed(base);
      await first.ctx.fiber.dispose();
      const second = await setup({
        storage,
        identities: [echo],
        supportsGuardedWake: true,
        pluginActive: (id, revision) =>
          id !== source.id ||
          (change === "updated" &&
            (revision === undefined || revision === "two")),
      });
      await settle();
      await vi.waitFor(async () =>
        expect(await wakeStates(storage)).toEqual([
          {
            occurrence: wake.occurrence,
            state: change === "updated" ? "prepared" : "cancelled",
          },
        ]),
      );
      expect(second.run).not.toHaveBeenCalled();
      if (change === "updated") {
        await expect(
          second.ctx
            .extend({ pluginOwner: source })
            .agents.wake(bot, wake, guard),
        ).resolves.toEqual({ status: "dropped", reason: "unavailable" });
        const current = vi.fn(guard.current);
        await expect(
          second.ctx
            .extend({ pluginOwner: { ...source, revision: "two" } })
            .agents.wake(bot, wake, { ...guard, current }),
        ).resolves.toEqual({ status: "delivered" });
        expect(current).toHaveBeenCalled();
        expect(second.run).toHaveBeenCalledOnce();
      }
      await second.ctx.fiber.dispose();
    },
  );

  it.each([
    "startup error",
    "return before claiming",
    "unavailable before claiming",
    "refusal before claiming",
  ] as const)(
    "recovers a prepared plugin wake after a temporary %s",
    async (failure) => {
      vi.useFakeTimers();
      const first = await start("keyed", memoryStorage(), async (d) => {
        d.dropWake?.("pending");
      });
      await first.plugin.agents.wake(bot, wake, guard);
      const storage = crashed(first.storage);
      await first.ctx.fiber.dispose();
      let fail = true;
      const second = await start("keyed", storage, async (d) => {
        if (fail) {
          if (failure === "startup error")
            throw new Error("Harness is starting");
          if (failure === "unavailable before claiming")
            d.dropWake?.("unavailable");
          if (failure === "refusal before claiming") d.ignored?.();
          return;
        }
        if (await d.dispatching?.({ payload: "input" })) d.received?.();
      });
      await vi.advanceTimersByTimeAsync(0);
      await expect(wakeStates(storage)).resolves.toEqual([
        { occurrence: wake.occurrence, state: "prepared" },
      ]);
      fail = false;
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(wakeStates(storage)).resolves.toEqual([
        { occurrence: wake.occurrence, state: "completed" },
      ]);
      expect(second.run).toHaveBeenCalledTimes(2);
      await second.ctx.fiber.dispose();
    },
  );

  it.each(["admission", "provider setup", "model selection"] as const)(
    "does not replay a recovered plugin wake stopped during %s",
    async (mode) => {
      vi.useFakeTimers();
      const first = await start("keyed", memoryStorage(), async (delivery) => {
        delivery.dropWake?.("pending");
      });
      await first.plugin.agents.wake(bot, wake, guard);
      const storage = crashed(first.storage);
      await first.ctx.fiber.dispose();

      const controls = new SessionControls(() => {});
      const pending = runnerGate();
      const blocked = controls.deliver(
        "community",
        () => pending.promise,
        true,
      );
      const sent = vi.fn();
      const stopped = runnerGate();
      const send = async (delivery: Delivery) => {
        if (!(await delivery.dispatching?.({ payload: "input" }))) return;
        sent();
        delivery.received?.();
      };
      let attempts = 0;
      const select = vi.fn(({ signal }: { signal: AbortSignal }) => {
        if (attempts > 1) return Promise.resolve({ model: "deep" });
        return new Promise<undefined>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        );
      });
      const second = await setup({
        storage,
        identities: [echo],
        supportsGuardedWake: true,
        wakeReceipts: true,
        starting: true,
        currentModel: mode === "model selection" ? "route:auto" : "fast",
        answer: async (delivery) => {
          if (++attempts > 1) return send(delivery);
          if (mode === "admission")
            return controls.admit("community", delivery, send);
          if (mode === "model selection") {
            await delivery.route?.();
            return;
          }
          delivery.interruptible?.(async () => stopped.resolve());
          delivery.workingUntil(
            stopped.promise.then(async () => {
              await pending.promise;
              return { ok: true };
            }),
          );
        },
      });
      if (mode === "model selection")
        second.ctx
          .extend({
            pluginOwner: bundledOwner(
              Object.freeze({ id: "org.example", revision: "bundled" }),
            ),
          })
          .agents.registerModelRouter({
            id: "router",
            routes: () => ({ routes: [{ id: "auto", label: "Auto" }] }),
            select,
          });
      second.settleStartup();
      try {
        await vi.advanceTimersByTimeAsync(0);
        if (mode === "model selection") expect(select).toHaveBeenCalledOnce();
        const work = second.activity.reader.work().find((row) => row.stoppable);
        if (!work)
          throw new Error("Expected a stoppable recovered plugin wake");
        await second.activity.reader.interrupt?.(work);
        await expect(wakeStates(storage)).resolves.toEqual([
          { occurrence: wake.occurrence, state: "cancelled" },
        ]);
        pending.resolve();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(sent).not.toHaveBeenCalled();
        await expect(wakeStates(storage)).resolves.toEqual([
          { occurrence: wake.occurrence, state: "cancelled" },
        ]);
      } finally {
        stopped.resolve();
        pending.resolve();
        await blocked.done;
        await second.ctx.fiber.dispose();
      }
    },
  );

  it("parks a recovered plugin wake after repeated setup failures until the owner retries", async () => {
    vi.useFakeTimers();
    const first = await start("keyed", memoryStorage(), async (d) => {
      d.dropWake?.("pending");
    });
    await first.plugin.agents.wake(bot, wake, guard);
    const storage = crashed(first.storage);
    await first.ctx.fiber.dispose();
    let unavailable = true;
    const second = await start("keyed", storage, async (d) => {
      if (unavailable) throw new Error("Harness storage is unavailable");
      if (await d.dispatching?.({ payload: "input" })) d.received?.();
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(second.run).toHaveBeenCalledTimes(2);
    await expect(wakeStates(storage)).resolves.toEqual([
      { occurrence: wake.occurrence, state: "interrupted" },
    ]);
    const [notice] = second.service.interruptedWakes(bot);
    if (!notice) throw new Error("Expected a retryable wake");
    unavailable = false;
    await second.service.retryInterruptedWake(bot, notice.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(second.run).toHaveBeenCalledTimes(3);
    await second.ctx.fiber.dispose();
  });

  it("cancels a saved wake if the new provider cannot take guarded wakes", async () => {
    const first = await start("keyed", memoryStorage(), async (d) => {
      d.dropWake?.("pending");
    });
    await first.plugin.agents.wake(bot, wake, guard);
    const storage = crashed(first.storage);
    await first.ctx.fiber.dispose();
    const second = await setup({ storage, identities: [echo] });
    await vi.waitFor(async () =>
      expect(await wakeStates(storage)).toEqual([
        { occurrence: wake.occurrence, state: "cancelled" },
      ]),
    );
    expect(second.run).not.toHaveBeenCalled();
    await second.ctx.fiber.dispose();
  });

  it("cancels a queued owner retry when the replacement provider cannot take guarded wakes", async () => {
    const f = await start("keyed", memoryStorage(), declined);
    const replacement = vi.fn(async () => {});
    f.plugin.agents.register({
      id: "replacement",
      title: "Replacement",
      defaults: () => ({ config: {} }),
      run: replacement,
    });
    await f.plugin.agents.wake(bot, wake, guard);
    const [parent] = f.service.interruptedWakes(bot);
    if (!parent) throw new Error("Expected a known failed wake");
    const entering = runnerGate();
    const changing = runnerGate();
    const persistType = f.native.setType.getMockImplementation();
    f.native.setType.mockImplementationOnce(async (...args) => {
      entering.resolve();
      await changing.promise;
      return persistType?.(...args);
    });
    const retype = f.service.retype(bot, "example/replacement");
    try {
      await entering.promise;
      await f.service.retryInterruptedWake(bot, parent.id);
      expect(await wakeStates(f.storage)).toContainEqual({
        occurrence: `retry:${wake.occurrence}`,
        state: "prepared",
      });
      changing.resolve();
      await retype;
      await vi.waitFor(async () =>
        expect(await wakeStates(f.storage)).toContainEqual({
          occurrence: `retry:${wake.occurrence}`,
          state: "cancelled",
        }),
      );
      expect(replacement).not.toHaveBeenCalled();
      expect(f.service.interruptedWakes(bot)).toMatchObject([
        { id: parent.id },
      ]);
    } finally {
      changing.resolve();
      await retype.catch(() => {});
      await f.ctx.fiber.dispose();
    }
  });

  it("restores the parent's Retry after a denied saved wake cancellation is saved", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { store, when } = gated();
    let enabled = true;
    const source = { id: "reminders", revision: "one" };
    const f = await setup({
      storage: store,
      identities: [echo],
      supportsGuardedWake: true,
      wakeReceipts: true,
      pluginActive: (id) => id !== source.id || enabled,
      answer: async (d) => {
        if (await d.dispatching?.({ payload: "input" }))
          d.dropWake?.("refused");
      },
    });
    await f.ctx.extend({ pluginOwner: source }).agents.wake(bot, wake, guard);
    const [parent] = f.service.interruptedWakes(bot);
    if (!parent) throw new Error("Expected a known failed wake");
    enabled = false;
    when((key) => {
      if (key.endsWith(".claim")) throw new Error("Disk full");
    });
    await f.service.retryInterruptedWake(bot, parent.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.interruptedWakes(bot)).toEqual([]);
    when(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.service.interruptedWakes(bot)).toMatchObject([{ id: parent.id }]);
    expect(f.run).toHaveBeenCalledOnce();
    await f.ctx.fiber.dispose();
  });

  it("retains a stale cancellation of a prepared plugin wake while storage is down", async () => {
    vi.useFakeTimers();
    const { store, when } = gated();
    const f = await start("keyed", store, async (d) => {
      d.dropWake?.("pending");
    });
    await f.plugin.agents.wake(bot, wake, guard);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    when((key) => {
      if (key.endsWith(".claim")) throw new Error("Disk full");
    });
    await expect(
      f.plugin.agents.wake(bot, wake, { ...guard, current: () => false }),
    ).resolves.toMatchObject({ reason: "pending" });
    await expect(f.plugin.agents.wake(bot, wake, guard)).resolves.toMatchObject(
      { reason: "pending" },
    );
    expect(f.run).toHaveBeenCalledOnce();
    when(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    const storage = crashed(store);
    await f.ctx.fiber.dispose();
    const restarted = await start("keyed", storage);
    await expect(wakeStates(storage)).resolves.toEqual([
      { occurrence: wake.occurrence, state: "cancelled" },
    ]);
    expect(restarted.run).not.toHaveBeenCalled();
    await restarted.ctx.fiber.dispose();
  });

  it.each(["recovery", "owner retry", "claimed recovery"] as const)(
    "preserves the active plugin revision for %s after reauthorization",
    async (mode) => {
      vi.useFakeTimers();
      const claimed = mode === "claimed recovery";
      const binding = { payload: "original input", session: "original thread" };
      const first = await start("keyed", memoryStorage(), async (d) => {
        d.dropWake?.("pending");
      });
      const source = { id: "reminders", revision: "one" };
      const current = { ...source, revision: "two" };
      await first.ctx
        .extend({ pluginOwner: source })
        .agents.wake(bot, wake, claimed ? { current: guard.current } : guard);
      const storage = crashed(first.storage);
      await first.ctx.fiber.dispose();
      const pluginActive = (id?: string, revision?: string) =>
        id !== source.id ||
        revision === undefined ||
        revision === current.revision;
      const second = await setup({
        storage,
        identities: [echo],
        supportsGuardedWake: true,
        pluginActive,
        wakeReceipts: true,
        answer: async (d) => {
          if (claimed) {
            await d.dispatching?.(binding);
            d.workingUntil(never());
          } else d.dropWake?.("pending");
        },
      });
      expect(second.run).not.toHaveBeenCalled();
      const resubmitted = second.ctx
        .extend({ pluginOwner: current })
        .agents.wake(bot, wake, guard);
      if (claimed) {
        await vi.waitFor(() =>
          expect(wakeStates(storage)).resolves.toEqual([
            { occurrence: wake.occurrence, state: "dispatching" },
          ]),
        );
        const [entry] = await new WakeLedger(storage).load(bot);
        expect(entry?.authorization?.revision).toBe(current.revision);
        expect(entry?.record).not.toHaveProperty("recover");
      } else {
        await expect(resubmitted).resolves.toEqual({
          status: "dropped",
          reason: "pending",
        });
      }
      const saved = crashed(storage);
      await second.ctx.fiber.dispose();
      let attempts = 0;
      const third = await setup({
        storage: saved,
        identities: [echo],
        supportsGuardedWake: true,
        pluginActive,
        wakeReceipts: true,
        reconcilesKeyedWake: claimed ? true : undefined,
        answer: async (d) => {
          attempts++;
          if (claimed) {
            expect(d.recoveringWake).toEqual(binding);
            expect(await d.dispatching?.(binding)).toBe(false);
            d.received?.({ turnId: "original turn" });
            return;
          }
          if (attempts === 1 && mode === "recovery") {
            d.dropWake?.("pending");
            return;
          }
          if (!(await d.dispatching?.({ payload: "input" }))) return;
          if (attempts === 1) d.dropWake?.("refused");
          else d.received?.();
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      if (mode === "owner retry") {
        const [interrupted] = third.service.interruptedWakes(bot);
        if (!interrupted) throw new Error("Expected a known failed wake");
        await third.service.retryInterruptedWake(bot, interrupted.id);
        await vi.waitFor(async () =>
          expect(
            (await wakeStates(saved)).map(({ state }) => state).sort(),
          ).toEqual(["completed", "interrupted"]),
        );
      } else {
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.waitFor(() =>
          expect(wakeStates(saved)).resolves.toEqual([
            { occurrence: wake.occurrence, state: "completed" },
          ]),
        );
      }
      expect(third.run).toHaveBeenCalledTimes(claimed ? 1 : 2);
      await third.ctx.fiber.dispose();
    },
  );

  it("retries a refused wake under the plugin revision that resubmitted it without recovery opt-in", async () => {
    vi.useFakeTimers();
    const source = { id: "reminders", revision: "one" };
    const current = { ...source, revision: "two" };
    const options = { current: () => true };
    const first = await start("keyed", memoryStorage(), (d) => {
      d.dropWake?.("pending");
    });
    await first.ctx
      .extend({ pluginOwner: source })
      .agents.wake(bot, wake, options);
    const storage = crashed(first.storage);
    await first.ctx.fiber.dispose();
    const pluginActive = (id?: string, revision?: string) =>
      id !== source.id ||
      revision === undefined ||
      revision === current.revision;
    const second = await setup({
      storage,
      identities: [echo],
      supportsGuardedWake: true,
      pluginActive,
      wakeReceipts: true,
      answer: async (d) => {
        if (await d.dispatching?.({ payload: "input" }))
          d.dropWake?.("refused");
      },
    });
    expect(second.run).not.toHaveBeenCalled();
    await expect(
      second.ctx
        .extend({ pluginOwner: current })
        .agents.wake(bot, wake, options),
    ).resolves.toEqual({ status: "dropped", reason: "interrupted" });
    const saved = crashed(storage);
    await second.ctx.fiber.dispose();
    const third = await setup({
      storage: saved,
      identities: [echo],
      supportsGuardedWake: true,
      pluginActive,
      wakeReceipts: true,
      answer: tiers.keyed.deliver,
    });
    await vi.waitFor(() =>
      expect(third.service.interruptedWakes(bot)).toHaveLength(1),
    );
    expect(third.run).not.toHaveBeenCalled();
    const [interrupted] = third.service.interruptedWakes(bot);
    if (!interrupted) throw new Error("Expected a known failed wake");
    await third.service.retryInterruptedWake(bot, interrupted.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(third.run).toHaveBeenCalledOnce();
    expect(third.service.interruptedWakes(bot)).toEqual([]);
    await third.ctx.fiber.dispose();
  });

  it("keeps a cancelled queued plugin wake cancelled after restart", async () => {
    vi.useFakeTimers();
    const { store, when } = gated();
    const running = runnerGate();
    const first = await start("plain", store, () => running.promise);
    first.plugin.agents.wake(bot, { channel, text: "Hold the lane" });
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
    const abort = new AbortController();
    const queued = first.plugin.agents.wake(bot, wake, {
      ...guard,
      signal: abort.signal,
    });
    await vi.waitFor(() =>
      expect(wakeStates(first.storage)).resolves.toEqual([
        { occurrence: wake.occurrence, state: "prepared" },
      ]),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    when((key) => {
      if (key.endsWith(".claim")) throw new Error("Disk full");
    });
    abort.abort();
    await expect(queued).resolves.toEqual({
      status: "dropped",
      reason: "pending",
    });
    await expect(first.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "dropped",
      reason: "pending",
    });
    when(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await wakeStates(first.storage)).toEqual([
      { occurrence: wake.occurrence, state: "cancelled" },
    ]);
    const storage = crashed(first.storage);
    running.resolve();
    await first.ctx.fiber.dispose();
    const second = await start("plain", storage);
    await expect(second.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "dropped",
      reason: "stale",
    });
    expect(second.run).not.toHaveBeenCalled();
    await second.ctx.fiber.dispose();
  });

  it("answers a resend after completion from what was saved, across a restart", async () => {
    const first = await start("plain", memoryStorage());
    await expect(first.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "delivered",
    });
    const storage = crashed(first.storage);
    await first.ctx.fiber.dispose();
    const second = await start("plain", storage);
    await expect(second.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "delivered",
    });
    expect(first.run).toHaveBeenCalledOnce();
    expect(second.run).not.toHaveBeenCalled();
    await second.ctx.fiber.dispose();
  });

  it("keeps a completed plugin wake idempotent after its payload ages out", async () => {
    vi.useFakeTimers();
    const first = await start("keyed", memoryStorage());
    await first.plugin.agents.wake(bot, wake, guard);
    await vi.waitFor(() =>
      expect(wakeStates(first.storage)).resolves.toEqual([
        { occurrence: wake.occurrence, state: "completed" },
      ]),
    );
    const storage = crashed(first.storage);
    await first.ctx.fiber.dispose();
    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
    const second = await start("keyed", storage);
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(second.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "delivered",
    });
    expect(second.run).not.toHaveBeenCalled();
    await expect(
      second.plugin.agents.wake(bot, { ...wake, text: "Other" }, guard),
    ).resolves.toEqual({ status: "dropped", reason: "conflict" });
    await second.ctx.fiber.dispose();
  });

  it("retries independently of a plugin occurrence with the same display name", async () => {
    const first = await start("keyed", memoryStorage(), declined);
    void first.plugin.agents.wake(bot, wake, guard);
    await vi.waitFor(() =>
      expect(wakeStates(first.storage)).resolves.toEqual([
        { occurrence: wake.occurrence, state: "interrupted" },
      ]),
    );
    const storage = crashed(first.storage);
    await first.ctx.fiber.dispose();

    const second = await start("keyed", storage);
    await vi.waitFor(() =>
      expect(second.service.interruptedWakes(bot)).toHaveLength(1),
    );
    const [parent] = second.service.interruptedWakes(bot);
    if (!parent) throw new Error("Expected an interrupted wake");
    await expect(
      second.plugin.agents.wake(
        bot,
        {
          ...wake,
          text: "An independent reminder",
          occurrence: `retry:${wake.occurrence}`,
        },
        guard,
      ),
    ).resolves.toEqual({ status: "delivered" });

    await second.service.retryInterruptedWake(bot, parent.id);
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledTimes(2));
    expect(second.run.mock.calls[1]?.[0].trigger).toMatchObject({
      type: "plugin",
      text: wake.text,
      retryOf: parent.id,
    });
    await second.ctx.fiber.dispose();
  });

  it("keeps an interrupted parent hidden after its completed retry ages out", async () => {
    vi.useFakeTimers();
    const first = await start("keyed", memoryStorage(), declined);
    void first.plugin.agents.wake(bot, wake, guard);
    await vi.waitFor(() =>
      expect(wakeStates(first.storage)).resolves.toEqual([
        { occurrence: wake.occurrence, state: "interrupted" },
      ]),
    );
    const storage = crashed(first.storage);
    await first.ctx.fiber.dispose();
    const second = await start("keyed", storage);
    await vi.waitFor(() =>
      expect(second.service.interruptedWakes(bot)).toHaveLength(1),
    );
    const [parent] = second.service.interruptedWakes(bot);
    if (!parent) throw new Error("Expected an interrupted wake");
    await second.service.retryInterruptedWake(bot, parent.id);
    await vi.waitFor(() =>
      expect(wakeStates(storage)).resolves.toContainEqual({
        occurrence: `retry:${wake.occurrence}`,
        state: "completed",
      }),
    );
    await second.ctx.fiber.dispose();

    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
    const third = await start("keyed", crashed(storage));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(third.service.interruptedWakes(bot)).toEqual([]);
    expect(third.run).not.toHaveBeenCalled();
    expect(Object.keys(await third.storage.scan(WAKE_PREFIX))).toHaveLength(2);
    await expect(third.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "dropped",
      reason: "interrupted",
    });
    await third.ctx.fiber.dispose();
  });

  it("keeps an old interrupted wake retryable when its prepared retry is cancelled", async () => {
    const ledger = new WakeLedger(memoryStorage());
    const now = Date.now();
    const record = {
      v: 1 as const,
      agent: bot,
      occurrence: wake.occurrence,
      anchor: { id: "a".repeat(64), at: now },
      route: { channel },
      plugin: "example",
      text: wake.text,
      at: now,
    };
    const parent = wakeId(bot, record.occurrence, record.plugin);
    await ledger.prepare(record);
    await ledger.claim(bot, parent, "nonce", { payload: wake.text });
    await ledger.interrupt(bot, parent);
    const retry = await ledger.prepare({
      ...record,
      retryOf: parent,
      occurrence: `retry:${record.occurrence}`,
    });
    if ("conflict" in retry) throw new Error(retry.conflict);
    await ledger.prune(bot, now + 8 * 24 * 60 * 60 * 1_000);
    await ledger.cancel(bot, retry.entry.id, "unavailable");
    expect(ledger.interrupted(bot)).toMatchObject([{ id: parent, record }]);
  });

  it.each([
    "claim failure",
    "failed startup",
    "access refused",
    "stopped",
    "stopped without provider flag",
  ] as const)(
    "keeps owner plugin retries actionable after %s",
    async (failure) => {
      const source = Object.freeze({ id: "reminders", revision: "one" });
      const first = await start("keyed", memoryStorage(), declined);
      void first.ctx
        .extend({ pluginOwner: source })
        .agents.wake(bot, wake, guard);
      await vi.waitFor(() =>
        expect(wakeStates(first.storage)).resolves.toEqual([
          { occurrence: wake.occurrence, state: "interrupted" },
        ]),
      );
      const { store, when } = gated(crashed(first.storage));
      await first.ctx.fiber.dispose();
      let active = failure !== "access refused";
      const startup = vi.fn();
      const stopped = runnerGate();
      const stop =
        failure === "stopped" || failure === "stopped without provider flag";
      const sent = vi.fn();
      const second = await setup({
        storage: store,
        identities: [echo],
        supportsGuardedWake: true,
        wakeReceipts: true,
        pluginActive: (id) => id !== source.id || active,
        answer: async (d) => {
          startup();
          if (stop && startup.mock.calls.length === 1) {
            d.interruptible?.(async () => stopped.resolve());
            d.workingUntil(
              stopped.promise.then(() =>
                failure === "stopped"
                  ? { ok: false, stopped: true }
                  : { ok: true },
              ),
            );
            return;
          }
          if (failure === "failed startup" && startup.mock.calls.length === 1)
            throw new Error("Could not save the session");
          if (!(await d.dispatching?.({ payload: "input" }))) return;
          sent();
          d.received?.();
        },
      });
      await vi.waitFor(() =>
        expect(second.service.interruptedWakes(bot)).toHaveLength(1),
      );
      const parent = second.service.interruptedWakes(bot)[0];
      if (!parent) throw new Error("Expected the interrupted reminder");
      const claimWarning =
        failure === "claim failure"
          ? vi.spyOn(console, "warn").mockImplementation(() => {})
          : undefined;
      if (claimWarning) {
        when((key) => {
          if (key.endsWith(".claim")) throw new Error("Disk full");
        });
      }
      await second.service.retryInterruptedWake(bot, parent.id);
      if (failure === "failed startup")
        await vi.waitFor(() => expect(startup).toHaveBeenCalledOnce());
      if (stop) {
        const work = await vi.waitFor(() => {
          const row = second.activity.reader
            .work()
            .find((row) => row.stoppable);
          if (!row) throw new Error("Expected Stop during plugin retry");
          return row;
        });
        await second.activity.reader.interrupt?.(work);
      }
      if (claimWarning) {
        await vi.waitFor(() =>
          expect(claimWarning).toHaveBeenCalledWith(
            expect.stringContaining("was not marked as handing over"),
            new Error("Disk full"),
          ),
        );
      }
      await vi.waitFor(() =>
        expect(wakeStates(store)).resolves.toContainEqual({
          occurrence: `retry:${wake.occurrence}`,
          state:
            failure === "access refused" || stop ? "cancelled" : "prepared",
        }),
      );
      expect(sent).not.toHaveBeenCalled();
      when(undefined);
      if (failure === "access refused" || stop) {
        expect(second.service.interruptedWakes(bot)).toHaveLength(1);
        active = true;
        await second.service.retryInterruptedWake(bot, parent.id);
      }
      await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce(), {
        timeout: 6_000,
      });
      await vi.waitFor(() =>
        expect(second.service.interruptedWakes(bot)).toEqual([]),
      );
      await second.ctx.fiber.dispose();
    },
  );

  it("compacts an aged transport payload while the same host keeps running", async () => {
    vi.useFakeTimers();
    const first = await start("keyed", memoryStorage(), async (d) => {
      if (
        await d.dispatching?.({ payload: "large-transport-marker".repeat(100) })
      )
        d.received?.();
    });
    await first.plugin.agents.wake(bot, wake, guard);
    await vi.waitFor(() =>
      expect(wakeStates(first.storage)).resolves.toEqual([
        { occurrence: wake.occurrence, state: "completed" },
      ]),
    );
    const id = wakeId(bot, wake.occurrence, "example");
    const transport = keyedStoreKey(bot, codexWakeKey(id));
    await first.storage.set(transport, "transport payload");
    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(first.storage.get(transport)).toBeNull();
    const saved = await first.storage.scan(WAKE_PREFIX);
    expect(Object.values(saved).join("")).not.toContain(
      "large-transport-marker",
    );
    await expect(
      first.plugin.agents.wake(bot, wake, { current: () => true }),
    ).resolves.toEqual({
      status: "delivered",
    });
    expect(first.run).toHaveBeenCalledOnce();
    await first.ctx.fiber.dispose();
  });

  it("does not authorize a delayed plugin claim after another holder compacts it", async () => {
    const files = sharedFiles();
    const { store, when } = gated(files.open());
    const first = new WakeLedger(store);
    const now = Date.now();
    const saved = await first.prepare({
      v: 1,
      agent: bot,
      plugin: "example",
      occurrence: wake.occurrence,
      text: wake.text,
      route: { channel, root: wake.root },
      anchor: { id: "e".repeat(64), at: now },
      at: now,
    });
    if ("conflict" in saved) throw new Error(saved.conflict);
    const entered = runnerGate();
    const pending = runnerGate();
    when(async (key) => {
      if (!key.endsWith(".claim")) return;
      entered.resolve();
      await pending.promise;
    });
    const claim = first.claim(bot, saved.id, "old", { payload: "input" });
    try {
      await entered.promise;
      const second = new WakeLedger(files.open());
      await second.load(bot);
      await expect(
        second.claim(bot, saved.id, "new", { payload: "input" }),
      ).resolves.toBe(true);
      await second.accept(bot, saved.id);
      await second.complete(bot, saved.id);
      await second.prune(bot, now + 8 * 24 * 60 * 60 * 1000);
      expect(files.disk.has(`${WAKE_PREFIX}${bot}:${saved.id}.claim`)).toBe(
        false,
      );
    } finally {
      pending.resolve();
    }
    await expect(claim).resolves.toBe(false);
    await expect(wakeStates(files.open())).resolves.toEqual([
      { occurrence: undefined, state: "completed" },
    ]);
  });

  it("admits a resumable mention while another agent's wake is being compacted", async () => {
    const files = sharedFiles();
    const disk = files.open();
    const writing = runnerGate();
    const release = runnerGate();
    const other = "b".repeat(64);
    const storage = fileStore(
      new Map(),
      async (key, value) => {
        if (key.startsWith(`${WAKE_PREFIX}${other}:`)) {
          writing.resolve();
          await release.promise;
        }
        await disk.set(key, value);
      },
      disk.add,
      disk.read,
      disk.scan,
    );
    const f = await start("resumes", storage);
    const ledger = new WakeLedger(storage);
    const now = Date.now();
    const saved = await ledger.prepare({
      v: 1,
      agent: other,
      plugin: "example",
      occurrence: wake.occurrence,
      text: wake.text,
      route: { channel, root: wake.root },
      anchor: { id: "e".repeat(64), at: now },
      at: now,
    });
    if ("conflict" in saved) throw new Error(saved.conflict);
    await ledger.claim(other, saved.id, "nonce", { payload: "input" });
    await ledger.accept(other, saved.id);
    await ledger.complete(other, saved.id);
    const pruning = ledger.prune(other, now + 8 * 24 * 60 * 60 * 1000);
    try {
      await writing.promise;
      f.emit({
        events: [
          event("while-compacting", {
            pubkey: viewer,
            tags: [
              ["h", channel],
              ["p", bot],
            ],
          }),
        ],
      });
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      expect(f.run.mock.calls[0]?.[0].trigger.type).toBe("mention");
    } finally {
      release.resolve();
      await pruning;
      await f.ctx.fiber.dispose();
    }
  });

  it("keeps the delivered outcome when compaction stops before deleting the claim", async () => {
    vi.useFakeTimers();
    const first = await start("keyed", memoryStorage());
    await first.plugin.agents.wake(bot, wake, guard);
    await vi.waitFor(() =>
      expect(wakeStates(first.storage)).resolves.toEqual([
        { occurrence: wake.occurrence, state: "completed" },
      ]),
    );
    await first.ctx.fiber.dispose();
    const base = crashed(first.storage);
    const storage: AgentStore = {
      ...base,
      set: async (key, value) => {
        if (key.endsWith(".claim") && value === null)
          throw new Error("Interrupted compaction");
        await base.set(key, value);
      },
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
    const second = await start("keyed", storage);
    await vi.advanceTimersByTimeAsync(5_000);
    const { id } = (await new WakeLedger(base).load(bot))[0] ?? {};
    if (!id) throw new Error("Expected a compacted wake");
    expect(base.get(`${WAKE_PREFIX}${bot}:${id}.claim`)).not.toBeNull();
    expect(Object.values(await base.scan(WAKE_PREFIX)).join("")).toContain(
      '"terminal":"completed"',
    );
    await second.ctx.fiber.dispose();

    const third = await start("keyed", crashed(base));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(Object.keys(await third.storage.scan(WAKE_PREFIX))).toHaveLength(1);
    await expect(third.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
      status: "delivered",
    });
    expect(third.run).not.toHaveBeenCalled();
    await third.ctx.fiber.dispose();
  });

  it("delivers concurrent identical wakes once and refuses one with other text as a conflict", async () => {
    const f = await start("plain", memoryStorage());
    const [one, two] = await Promise.all([
      f.plugin.agents.wake(bot, wake, guard),
      f.plugin.agents.wake(bot, wake, guard),
    ]);
    expect([one, two]).toEqual(
      expect.arrayContaining([
        { status: "delivered" },
        { status: "dropped", reason: "pending" },
      ]),
    );
    await expect(
      f.plugin.agents.wake(bot, { ...wake, text: "Other" }, guard),
    ).resolves.toEqual({ status: "dropped", reason: "conflict" });
    expect(f.run).toHaveBeenCalledOnce();
    await f.ctx.fiber.dispose();
  });

  it("sends nothing for an occurrence whose record is corrupt or from a newer app", async () => {
    const storage = memoryStorage();
    const id = wakeId(bot, "check:pr-1", "example");
    const f = await start("plain", storage);
    for (const text of ["{not json", JSON.stringify({ v: 2, agent: bot })]) {
      storage.setItem(`${WAKE_PREFIX}${bot}:${id}`, text);
      await expect(f.plugin.agents.wake(bot, wake, guard)).resolves.toEqual({
        status: "dropped",
        reason: "pending",
      });
    }
    expect(f.run).not.toHaveBeenCalled();
    await f.ctx.fiber.dispose();
  });

  it("lets only the copy holding the agent recover a wake another left before its mark, and sends it once", async () => {
    const files = sharedFiles();
    const a = gated(files.open());
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    a.when((key) => (key.endsWith(".claim") ? held : undefined));
    const first = await start("plain", a.store);
    const outcome = first.plugin.agents.wake(bot, wake, guard);
    await vi.waitFor(() => expect(files.disk.size).toBeGreaterThan(0));
    // Another copy that doesn't hold the agent recovers nothing.
    const other = await setup({
      storage: files.open(),
      identities: [echo],
      supportsGuardedWake: true,
    });
    other.native.claim.mockResolvedValue(false);
    await settle();
    expect(other.run).not.toHaveBeenCalled();
    await other.ctx.fiber.dispose();
    // The holder quits before its mark; the next holder sends it once.
    await first.ctx.fiber.dispose();
    const next = await start("plain", files.open());
    await vi.waitFor(() => expect(next.run).toHaveBeenCalledOnce());
    // The first copy's late mark loses to the dispatch on disk.
    release();
    await expect(outcome).resolves.toMatchObject({ status: "dropped" });
    expect(first.run).not.toHaveBeenCalled();
    await next.ctx.fiber.dispose();
  });
});

describe("saved timer occurrences", () => {
  const timer = (changes: Partial<TimerWatch> = {}) =>
    ({
      type: "timer",
      interest_id: "default",
      prompt: "check in",
      enabled: true,
      interval_secs: 60,
      armed_at: 1_000,
      max_occurrences: 10,
      expires_at: null,
      ...changes,
    }) as TimerWatch;
  const states = async (storage: AgentStore) =>
    (await wakeStates(storage)).map(({ state }) => state);
  const compactedTimers = async (storage: AgentStore, count = 1) => {
    const saved = await storage.scan(WAKE_PREFIX);
    const markers = Object.values(saved).map((value) => JSON.parse(value));
    expect(markers).toHaveLength(count);
    for (const marker of markers) {
      expect(marker).toMatchObject({
        terminal: "completed",
        timer: { occurrence: { slug: "watch/tick" } },
      });
      expect(marker.timer.occurrence).not.toHaveProperty("content");
    }
  };
  const armed = async (
    storage: AgentStore,
    answer?: AgentType<Config>["run"],
    changes?: Partial<TimerWatch>,
  ) => {
    const f = await setup({
      storage,
      identities: [echo],
      ...(answer ? { answer, wakeReceipts: true as const } : {}),
    });
    await f.service.save(bot, { attention: { "watch/tick": timer(changes) } });
    return f;
  };
  /** A harness that marks its handoff, waits for `gate`, then sends. */
  const receipted = (gate: Promise<void>, sent: string[], markFirst = false) =>
    (async (d: Delivery<Config>) => {
      const prompt = d.trigger.type === "timer" ? d.trigger.timer.prompt : "";
      if (markFirst && !(await d.dispatching?.({ payload: prompt }))) return;
      await gate;
      if (!markFirst && !(await d.dispatching?.({ payload: prompt }))) return;
      sent.push(prompt);
      d.received?.();
    }) as AgentType<Config>["run"];

  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));

  it.each(["refused", "unknown", "standalone receipts only"] as const)(
    "settles a saved standalone timer from its submission evidence (%s)",
    async (mode) => {
      let attempts = 0;
      const f = await setup({
        identities: [echo],
        wakeReceipts: mode === "standalone receipts only" ? undefined : true,
        standaloneWakeReceipts: true,
        runOnce: async ({ delivery, prompt }) => {
          const input = await prompt();
          if (!input) throw new Error("Expected a claimed prompt");
          if (++attempts === 1 && mode !== "standalone receipts only") {
            if (mode === "refused") delivery.dropWake?.("refused");
            return { ok: true };
          }
          delivery.received?.();
          return { ok: true };
        },
      });
      await f.service.save(bot, {
        attention: { "watch/tick": timer({ max_occurrences: 1 }) },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      if (mode === "standalone receipts only") {
        expect(attempts).toBe(1);
        expect(f.service.interruptedWakes(bot)).toEqual([]);
        await expect(states(f.storage)).resolves.toEqual(["completed"]);
        await f.ctx.fiber.dispose();
        return;
      }
      const [entry] = f.service.interruptedWakes(bot);
      expect(entry?.uncertain).toBe(mode === "unknown" ? true : undefined);
      await expect(states(f.storage)).resolves.toEqual(["interrupted"]);
      if (mode === "refused" && entry) {
        await f.service.retryInterruptedWake(bot, entry.id);
        await vi.advanceTimersByTimeAsync(0);
        expect(attempts).toBe(2);
        expect(f.service.interruptedWakes(bot)).toEqual([]);
        expect((await states(f.storage)).sort()).toEqual([
          "completed",
          "interrupted",
        ]);
      }
      await f.ctx.fiber.dispose();
    },
  );

  it("offers Retry when a timer edit prevents a claimed standalone handoff", async () => {
    const { store, when } = gated();
    let claiming = false;
    const release = runnerGate();
    const sent: string[] = [];
    const f = await setup({
      storage: store,
      identities: [echo],
      runOnce: async ({ prompt }) => {
        const input = await prompt();
        if (input !== undefined) sent.push(input);
        return { ok: true };
      },
    });
    await f.service.save(bot, {
      attention: { "watch/tick": timer({ max_occurrences: 1 }) },
    });
    when((key) => {
      if (!key.endsWith(".claim")) return;
      claiming = true;
      return release.promise;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(claiming).toBe(true);
    const saving = f.service.save(bot, {
      attention: {
        "watch/tick": timer({ max_occurrences: 1, prompt: "edited" }),
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    when(undefined);
    release.resolve();
    await saving;
    await vi.advanceTimersByTimeAsync(0);

    expect(sent).toEqual([]);
    await expect(states(store)).resolves.toEqual(["interrupted"]);
    const [entry] = f.service.interruptedWakes(bot);
    if (!entry) throw new Error("Expected a retryable reminder");
    expect(entry.uncertain).toBeUndefined();
    await f.service.retryInterruptedWake(bot, entry.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([expect.stringContaining("check in")]);
    expect(f.service.interruptedWakes(bot)).toEqual([]);
    await f.ctx.fiber.dispose();
  });

  it("offers Retry when standalone session startup reports undelivered after claiming the prompt", async () => {
    let attempts = 0;
    const f = await setup({
      identities: [echo],
      wakeReceipts: true,
      runOnce: async ({ prompt }) => {
        expect(await prompt()).toContain("check in");
        return ++attempts === 1
          ? {
              ok: false,
              error: "Session startup failed",
              undelivered: true as const,
            }
          : { ok: true };
      },
    });
    await f.service.save(bot, {
      attention: { "watch/tick": timer({ max_occurrences: 1 }) },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const [entry] = f.service.interruptedWakes(bot);
    expect(attempts).toBe(1);
    expect(entry?.uncertain).toBeUndefined();
    if (!entry) throw new Error("Expected a retryable reminder");
    await f.service.retryInterruptedWake(bot, entry.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(2);
    expect(f.service.interruptedWakes(bot)).toEqual([]);
    await f.ctx.fiber.dispose();
  });

  it.each(["browser", "native"] as const)(
    "compacts completed saved timer payloads promptly on %s storage",
    async (kind) => {
      const store =
        kind === "native"
          ? sharedFiles().open()
          : { ...memoryStorage(), compactCompletedWakes: true as const };
      const f = await armed(store);
      await f.service.save(bot, {
        attention: {
          "watch/tick": timer({ prompt: "large reminder ".repeat(500) }),
        },
      });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(f.run).toHaveBeenCalledTimes(5);
      await compactedTimers(store, store.compareAndSwap ? 1 : 5);
      expect(f.service.find(bot)?.timers["watch/tick"]?.used).toBe(5);
      await f.ctx.fiber.dispose();
    },
  );

  it.each([false, true])(
    "does not repeat a compacted saved timer after taking custody (read fails: %s)",
    async (readFails) => {
      const files = sharedFiles();
      const first = await armed(files.open());
      const stale = files.open();
      let fail = false;
      const second = await setup({
        storage: {
          ...stale,
          async read(key, options) {
            if (fail && key.startsWith("buzz.agent.v1:")) {
              fail = false;
              throw new Error("Timer state not readable yet");
            }
            return stale.read(key, options);
          },
        },
        identities: [echo],
      });
      second.native.claim.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(first.run).toHaveBeenCalledOnce();
      expect(second.run).not.toHaveBeenCalled();
      await compactedTimers(stale);
      await first.ctx.fiber.dispose();

      fail = readFails;
      vi.spyOn(console, "warn").mockImplementation(() => {});
      second.native.claim.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(fail).toBe(false);
      expect(second.run).not.toHaveBeenCalled();
      expect(second.service.find(bot)?.timers["watch/tick"]).toMatchObject({
        used: 1,
        nextDue: 1_120,
      });
      await vi.advanceTimersByTimeAsync(45_000);
      expect(second.run).toHaveBeenCalledOnce();
      expect(second.service.find(bot)?.timers["watch/tick"]?.used).toBe(2);
      await second.ctx.fiber.dispose();
    },
  );

  it("does not repeat a compacted timer after a takeover between custody checks", async () => {
    const files = sharedFiles();
    const first = await armed(files.open());
    await vi.advanceTimersByTimeAsync(50_000);
    const resumed = runnerGate<boolean>();
    first.native.claim.mockImplementation(() => resumed.promise);
    await vi.advanceTimersByTimeAsync(10_000);
    const second = await setup({ storage: files.open(), identities: [echo] });
    try {
      try {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(first.run).not.toHaveBeenCalled();
        expect(second.run).toHaveBeenCalledOnce();
        await compactedTimers(second.storage);
      } finally {
        await second.ctx.fiber.dispose();
      }

      resumed.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(first.run).not.toHaveBeenCalled();
      expect(first.service.find(bot)?.timers["watch/tick"]?.used).toBe(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(first.run).toHaveBeenCalledOnce();
    } finally {
      resumed.resolve(true);
      await first.ctx.fiber.dispose();
    }
  });

  it.each(["new", "legacy"] as const)(
    "allows a legacy restart with the same armed time to reset a %s timer's budget",
    async (original) => {
      const files = sharedFiles();
      const key = `buzz.agent.v1:${bot}`;
      let first = await armed(files.open(), undefined, { max_occurrences: 2 });
      if (original === "legacy") {
        await first.ctx.fiber.dispose();
        const disk = files.open();
        const saved = JSON.parse(disk.get(key) ?? "{}");
        saved.timers["watch/tick"] = {
          armedAt: 1_000,
          nextDue: 1_060,
          used: 0,
        };
        await disk.set(key, JSON.stringify(saved));
        first = await setup({ storage: files.open(), identities: [echo] });
      }
      await vi.advanceTimersByTimeAsync(60_000);
      await compactedTimers(first.storage);
      const disk = files.open();
      const saved = JSON.parse(disk.get(key) ?? "{}");
      expect(saved.timers["watch/tick"].used).toBe(1);
      saved.timers["watch/tick"] = { armedAt: 1_000, nextDue: 1_060, used: 0 };
      saved.attention["watch/tick"].modifiedAt = 1_060;
      await first.ctx.fiber.dispose();
      await disk.set(key, JSON.stringify(saved));
      const next = await setup({ storage: disk, identities: [echo] });
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(next.run).toHaveBeenCalledOnce();
        expect(next.service.find(bot)?.timers["watch/tick"]?.used).toBe(1);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(next.run).toHaveBeenCalledTimes(2);
      } finally {
        await next.ctx.fiber.dispose();
      }
    },
  );

  it("recovers healthy timers while a prepared timer's checkpoint cannot be read", async () => {
    const files = sharedFiles();
    const disk = files.open();
    let checkpoint: string | undefined;
    const blocked = runnerGate();
    const first = await armed(
      {
        ...disk,
        read(key) {
          if (key.includes(":timer-")) checkpoint = key;
          return disk.read(key);
        },
      },
      receipted(blocked.promise, []),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(checkpoint).toBeDefined();
    await expect(states(first.storage)).resolves.toEqual(["prepared"]);
    await first.service.save(bot, {
      attention: {
        "watch/healthy": timer({ armed_at: 1_060, prompt: "healthy" }),
      },
    });
    await first.ctx.fiber.dispose();
    blocked.resolve();
    let readable = false;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sent: string[] = [];
    const next = await setup({
      storage: {
        ...disk,
        async read(key) {
          if (!readable && key === checkpoint) throw new Error("Read failed");
          return disk.read(key);
        },
      },
      identities: [echo],
      answer: receipted(Promise.resolve(), sent),
      wakeReceipts: true,
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent).toEqual(["healthy"]);
      readable = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent).toEqual(["healthy", "check in"]);
    } finally {
      await next.ctx.fiber.dispose();
    }
  });

  it("retries a failed refresh of a timer covered by a checkpoint", async () => {
    const disk = sharedFiles().open();
    let checkpoint: string | undefined;
    const blocked = runnerGate();
    const first = await armed(
      {
        ...disk,
        read(key) {
          if (key.includes(":timer-")) checkpoint = key;
          return disk.read(key);
        },
      },
      receipted(blocked.promise, []),
      { max_occurrences: 1 },
    );
    await vi.advanceTimersByTimeAsync(60_000);
    const [entry] = await new WakeLedger(disk).load(bot);
    const record = entry?.record;
    if (!checkpoint || !record || !("timer" in record))
      throw new Error("Expected a timer wake");
    const { id } = entry;
    const checkpointKey = checkpoint;
    await first.service.save(bot, {
      attention: {
        "watch/healthy": timer({ armed_at: 1_060, prompt: "healthy" }),
      },
    });
    await first.ctx.fiber.dispose();
    blocked.resolve();

    let readable = false;
    let refreshFailures = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sent: string[] = [];
    const next = await setup({
      storage: {
        ...disk,
        async read(key) {
          if (!readable && key === checkpointKey)
            throw new Error("Checkpoint read failed");
          if (
            readable &&
            key === `${WAKE_PREFIX}${bot}:${id}` &&
            refreshFailures === 0
          ) {
            refreshFailures++;
            throw new Error("Occurrence refresh failed");
          }
          return disk.read(key);
        },
      },
      identities: [echo],
      answer: receipted(Promise.resolve(), sent),
      wakeReceipts: true,
    });
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("timer checkpoint"),
        new Error("Checkpoint read failed"),
      );
      await disk.add(
        checkpointKey,
        JSON.stringify({
          v: record.v,
          request: id,
          terminal: "completed",
          timer: { occurrence: record.timer, reservationId: record.anchor.id },
        }),
      );
      readable = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(refreshFailures).toBe(1);
      expect(sent).toEqual([]);
      expect(
        (await new WakeLedger(disk).load(bot)).find((wake) => wake.id === id)
          ?.claim,
      ).toMatchObject({ state: "cancelled" });
      await vi.advanceTimersByTimeAsync(50_000);
      expect(sent).toEqual(["healthy"]);
    } finally {
      await next.ctx.fiber.dispose();
    }
  });

  it("keeps the old timer producer from claiming after takeover and compaction", async () => {
    const files = sharedFiles();
    const delayed = gated(files.open());
    const claim = runnerGate();
    const earlier: string[] = [];
    const later: string[] = [];
    delayed.when((key) => (key.endsWith(".claim") ? claim.promise : undefined));
    const first = await armed(
      delayed.store,
      receipted(Promise.resolve(), earlier),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await states(delayed.store)).toEqual(["prepared"]);
    const second = await setup({
      storage: files.open(),
      identities: [echo],
      answer: receipted(Promise.resolve(), later),
      wakeReceipts: true,
    });
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(later).toEqual(["check in"]);
      await compactedTimers(second.storage);
      claim.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(earlier).toEqual([]);
      expect(later).toEqual(["check in"]);
      await compactedTimers(second.storage);
    } finally {
      claim.resolve();
      await first.ctx.fiber.dispose();
      await second.ctx.fiber.dispose();
    }
  });

  it("does not repeat a compacted timer after an unrelated stale settings write", async () => {
    const files = sharedFiles();
    const disk = files.open();
    let firstReservation: WakeRecord | undefined;
    const holder = await armed({
      ...disk,
      async add(key, value) {
        if (key.startsWith(WAKE_PREFIX) && /:[0-9a-f]{64}$/.test(key))
          firstReservation ??= JSON.parse(value) as WakeRecord;
        return disk.add(key, value);
      },
    });
    const stale = await setup({ storage: files.open(), identities: [echo] });
    stale.native.claim.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(holder.run).toHaveBeenCalledTimes(3);
    expect(holder.service.find(bot)?.timers["watch/tick"]?.used).toBe(3);
    await compactedTimers(holder.storage);
    if (!firstReservation) throw new Error("Expected the first reservation");
    const replay = await new WakeLedger(files.open()).prepare(firstReservation);
    expect(replay).toMatchObject({
      created: false,
      checkpoint: { occurrence: { n: 3 } },
    });
    expect(replay).not.toHaveProperty("entry.tombstone");
    expect(replay).not.toHaveProperty("entry.record");
    expect(stale.run).not.toHaveBeenCalled();
    expect(stale.service.find(bot)?.timers["watch/tick"]?.used ?? 0).toBe(0);

    await stale.service.save(bot, { attention: chat });
    await stale.ctx.fiber.dispose();
    await holder.ctx.fiber.dispose();
    const reopened = await setup({ storage: files.open(), identities: [echo] });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reopened.run).not.toHaveBeenCalled();
    expect(reopened.service.find(bot)?.timers["watch/tick"]?.used).toBe(3);
    await vi.advanceTimersByTimeAsync(55_000);
    expect(reopened.run).toHaveBeenCalledOnce();
    expect(reopened.service.find(bot)?.timers["watch/tick"]?.used).toBe(4);
    await reopened.ctx.fiber.dispose();
  });

  it("persists a revert to the local snapshot after refreshing the timer holder's record", async () => {
    const files = sharedFiles();
    const first = await armed(files.open());
    const secondStorage = files.open();
    const second = await setup({ storage: secondStorage, identities: [echo] });
    second.native.claim.mockResolvedValue(false);
    await first.service.save(bot, {
      config: { reply: "Updated by the holder" },
    });
    await first.ctx.fiber.dispose();
    await vi.advanceTimersByTimeAsync(5_000);
    second.native.claim.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(second.service.find(bot)?.config).toEqual({
      reply: "Updated by the holder",
    });
    await second.service.save(bot, { config: { reply: "ok" } });
    await second.ctx.fiber.dispose();

    const reopened = await setup({ storage: files.open(), identities: [echo] });
    expect(reopened.service.find(bot)?.config).toEqual({ reply: "ok" });
    await reopened.ctx.fiber.dispose();
  });

  it.each(["ledger entry", "timer progress"] as const)(
    "does not resend a timer when a custody scan races compaction (stale %s)",
    async (stale) => {
      const files = sharedFiles();
      const writer = files.open();
      let scannedBeforeCompaction: Record<string, string> = {};
      const first = await armed({
        ...writer,
        async add(key, value) {
          const kept = await writer.add(key, value);
          if (key.startsWith(WAKE_PREFIX) && /:[0-9a-f]{64}$/.test(key))
            scannedBeforeCompaction = { [key]: kept };
          return kept;
        },
      });
      const beforeCompletion = files.open();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(first.run).toHaveBeenCalledOnce();
      expect(Object.keys(scannedBeforeCompaction)).toHaveLength(1);
      await compactedTimers(writer);
      await first.ctx.fiber.dispose();

      const reader = files.open();
      let readLedger = false;
      const second = await setup({
        identities: [echo],
        storage: {
          ...reader,
          async read(key, options) {
            if (
              stale === "timer progress" &&
              !readLedger &&
              key.startsWith("buzz.agent.v1:")
            )
              return beforeCompletion.get(key);
            return reader.read(key, options);
          },
          async scan(prefix) {
            const saved = await reader.scan(prefix);
            if (!prefix.startsWith(WAKE_PREFIX)) return saved;
            readLedger = true;
            if (stale === "timer progress") return saved;
            const scanned = { ...saved, ...scannedBeforeCompaction };
            scannedBeforeCompaction = {};
            return scanned;
          },
        },
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(second.run).not.toHaveBeenCalled();
      await compactedTimers(reader);
      await vi.advanceTimersByTimeAsync(55_000);
      expect(second.run).toHaveBeenCalledOnce();
      await second.ctx.fiber.dispose();
    },
  );

  it.each([false, true])(
    "does not replay a compacted timer after a delayed revision (write result lost: %s)",
    async (lostWriteResult) => {
      const files = sharedFiles();
      const writer = files.open();
      const handoff = runnerGate();
      const sent: string[] = [];
      const first = await armed(writer, receipted(handoff.promise, sent));
      await vi.advanceTimersByTimeAsync(60_000);
      const editing = gated(files.open());
      const editor = new WakeLedger({
        ...editing.store,
        async set(key, value) {
          await editing.store.set(key, value);
          if (value !== null && lostWriteResult)
            throw new Error("Write result lost");
        },
      });
      const [entry] = await editor.load(bot);
      if (!entry) throw new Error("Expected a prepared timer");
      const writing = runnerGate();
      const finishEdit = runnerGate();
      editing.when(() => {
        writing.resolve();
        return finishEdit.promise;
      });
      const edited = editor.revise(bot, entry.id, {
        timer: timer({ prompt: "Revised reminder" }),
      });
      await writing.promise;
      handoff.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual(["check in"]);
      await compactedTimers(writer);
      await first.ctx.fiber.dispose();

      finishEdit.resolve();
      if (lostWriteResult)
        await expect(edited).rejects.toThrow("Write result lost");
      else await edited;
      const reader = files.open();
      const second = await setup({ storage: reader, identities: [echo] });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(second.run).not.toHaveBeenCalled();
      await compactedTimers(reader);
      await vi.advanceTimersByTimeAsync(55_000);
      expect(second.run).toHaveBeenCalledOnce();
      await second.ctx.fiber.dispose();
    },
  );

  it.each([false, true])(
    "does not repeat a late reservation after another holder counts it (older writer: %s)",
    async (olderWriter) => {
      const files = sharedFiles();
      const { store, when } = gated(files.open());
      const pending = runnerGate();
      const saving = vi.fn();
      const first = await armed(store);
      when((key) => {
        if (!key.startsWith(WAKE_PREFIX)) return;
        saving();
        return pending.promise;
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(saving).toHaveBeenCalledOnce();
      await first.ctx.fiber.dispose();
      const second = await setup({ storage: files.open(), identities: [echo] });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(second.run).toHaveBeenCalledOnce();
      await compactedTimers(files.open());
      await second.ctx.fiber.dispose();

      if (olderWriter) {
        const store = files.open();
        const [marker] = Object.keys(await store.scan(WAKE_PREFIX));
        if (!marker) throw new Error("Expected the compacted timer marker");
        await store.set(marker, null);
        const key = `buzz.agent.v1:${bot}`;
        const record = JSON.parse((await store.read(key)) ?? "null");
        delete record.timers["watch/tick"].reservationId;
        await store.set(key, JSON.stringify(record));
      }
      pending.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await expect(states(files.open())).resolves.toEqual([
        olderWriter ? "prepared" : "completed",
      ]);
      const third = await setup({ storage: files.open(), identities: [echo] });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(third.run).not.toHaveBeenCalled();
      const notices = third.service.interruptedWakes(bot);
      if (olderWriter) {
        expect(notices).toHaveLength(1);
        const [notice] = notices;
        if (!notice) throw new Error("Expected an uncertain delivery notice");
        expect(notice.uncertain).toBe(true);
        await expect(
          third.service.retryInterruptedWake(bot, notice.id),
        ).rejects.toThrow("Delivery uncertain");
      } else {
        expect(notices).toEqual([]);
      }
      await vi.advanceTimersByTimeAsync(50_000);
      expect(third.run).toHaveBeenCalledOnce();
      expect(third.service.interruptedWakes(bot)).toEqual(notices);
      await third.ctx.fiber.dispose();
    },
  );

  it("coalesces timer intervals missed while saving a reservation", async () => {
    const { store, when } = gated();
    const reservation = runnerGate();
    const f = await armed(store, async (d) => {
      if (await d.dispatching?.({ payload: "check in" })) d.received?.();
    });
    when(async (key) => {
      if (key.startsWith(WAKE_PREFIX) && /:[a-f0-9]{64}$/.test(key))
        await reservation.promise;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.run).not.toHaveBeenCalled();
    vi.setSystemTime(1_190_000);
    reservation.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.service.find(bot)?.timers["watch/tick"]).toMatchObject({
      used: 1,
      nextDue: 1_250,
    });
    await f.ctx.fiber.dispose();
  });

  it("runs another Interest's timer while saving earlier timer progress", async () => {
    const { store, when } = gated(sharedFiles().open());
    const saving = runnerGate();
    const firstTurn = runnerGate();
    const started = vi.fn();
    const sent: string[] = [];
    const f = await armed(store, async (delivery) => {
      if (delivery.trigger.type !== "timer") return;
      const { slug } = delivery.trigger;
      if (slug === "watch/tick") await firstTurn.promise;
      if (await delivery.dispatching?.({ payload: slug })) {
        sent.push(slug);
        delivery.received?.();
      }
    });
    await f.service.save(bot, {
      attention: {
        "interest/other": { type: "interest", instructions: "Other" },
        "watch/other": timer({
          interest_id: "other",
          interval_secs: 61,
          expires_at: 1_066,
        }),
      },
    });
    when((key) => {
      if (key.startsWith("buzz.agent.v1:")) {
        started();
        return saving.promise;
      }
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(started).toHaveBeenCalledOnce();
      expect(f.run).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5_100);
      expect(sent).toEqual(["watch/other"]);
    } finally {
      saving.resolve();
      firstTurn.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await f.ctx.fiber.dispose();
    }
  });

  it("runs a saved timer in a separate Interest when the oldest reservation cannot save", async () => {
    const base = memoryStorage();
    const store: AgentStore = {
      ...base,
      async add(key, value) {
        if (
          key.startsWith(WAKE_PREFIX) &&
          value.includes('"slug":"watch/tick"')
        )
          throw new Error("Disk full");
        return base.add(key, value);
      },
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = await armed(store);
    await f.service.save(bot, {
      attention: {
        "interest/other": { type: "interest", instructions: "Other" },
        "watch/other": timer({
          interest_id: "other",
          interval_secs: 61,
          expires_at: 1_066,
        }),
      },
    });
    await vi.advanceTimersByTimeAsync(65_000);
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.run.mock.calls[0]?.[0].trigger).toMatchObject({
      slug: "watch/other",
    });
    await f.ctx.fiber.dispose();
  });

  it("runs mentions and a separate Interest while a saved timer reservation is pending", async () => {
    const base = memoryStorage();
    const saving = runnerGate();
    const started = vi.fn();
    const f = await armed({
      ...base,
      async add(key, value) {
        if (
          key.startsWith(WAKE_PREFIX) &&
          value.includes('"slug":"watch/tick"')
        ) {
          started();
          await saving.promise;
        }
        return base.add(key, value);
      },
    });
    await f.service.save(bot, {
      attention: {
        "interest/other": { type: "interest", instructions: "Other" },
        "watch/other": timer({
          interest_id: "other",
          interval_secs: 61,
          expires_at: 1_066,
        }),
      },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(started).toHaveBeenCalledOnce();
    const mention = event("while-saving", {
      pubkey: viewer,
      tags: [
        ["h", channel],
        ["p", bot],
      ],
    });
    f.emit({ events: [mention] });
    await vi.advanceTimersByTimeAsync(5_000);
    const runs = () =>
      f.run.mock.calls.map(([{ trigger }]) =>
        trigger.type === "timer" ? trigger.slug : trigger.type,
      );
    expect(runs()).toEqual(["mention", "watch/other"]);
    expect(started).toHaveBeenCalledOnce();
    saving.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs()).toEqual(["mention", "watch/other", "watch/tick"]);
    await f.ctx.fiber.dispose();
  });

  it("settles a saved timer claim found on retry after a lost acknowledgement and read", async () => {
    const base = memoryStorage();
    let loseRead = false;
    let loseWrite = true;
    const store: AgentStore = {
      ...base,
      async add(key, value) {
        const held = await base.add(key, value);
        if (loseWrite && key.endsWith(".claim")) {
          loseWrite = false;
          loseRead = true;
          throw new Error("Claim acknowledgement was lost");
        }
        return held;
      },
      async read(key) {
        if (loseRead && key.endsWith(".claim")) {
          loseRead = false;
          throw new Error("Claim read failed");
        }
        return base.read(key);
      },
    };
    const received = vi.fn();
    const f = await armed(store, async (d) => {
      if (await d.dispatching?.({ payload: "check in" })) {
        received();
        d.received?.();
      }
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.run).toHaveBeenCalledOnce();
    await expect(states(base)).resolves.toEqual(["dispatching"]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(received).not.toHaveBeenCalled();
    expect(f.service.interruptedWakes(bot)).toMatchObject([
      { uncertain: true },
    ]);
    await f.ctx.fiber.dispose();
  });

  it("cancels a saved timer reserved before Attention was hidden and shown", async () => {
    const { store, when } = gated();
    const f = await armed(store);
    const saving = runnerGate();
    when((key) => (key.startsWith(WAKE_PREFIX) ? saving.promise : undefined));
    await vi.advanceTimersByTimeAsync(60_000);
    await f.watching?.dispose();
    await vi.advanceTimersByTimeAsync(0);
    await showAttention(f.ctx, "two");
    when(undefined);
    saving.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await expect(states(store)).resolves.toEqual(["cancelled"]);
    expect(f.run).not.toHaveBeenCalled();
    await f.ctx.fiber.dispose();
  });

  it.each([false, true])(
    "preserves a one-shot budget cancelled before counting (restart: %s)",
    async (restart) => {
      const { store, when } = gated();
      const f = await armed(store);
      const pause = (paused: boolean) =>
        f.service.save(bot, {
          attention: {
            "interest/default": {
              type: "interest",
              instructions: "Check in",
              paused,
            },
          },
        });
      await f.service.save(bot, {
        attention: { "watch/tick": timer({ max_occurrences: 1 }) },
      });
      const saving = runnerGate();
      when((key) => (key.startsWith(WAKE_PREFIX) ? saving.promise : undefined));
      await vi.advanceTimersByTimeAsync(60_000);
      await pause(true);
      when(undefined);
      saving.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await expect(states(store)).resolves.toEqual(["cancelled"]);
      expect(f.service.find(bot)?.timers["watch/tick"]?.used).toBe(0);
      await pause(false);
      let active = f;
      if (restart) {
        await f.ctx.fiber.dispose();
        active = await setup({ storage: crashed(store), identities: [echo] });
      }
      await vi.advanceTimersByTimeAsync(10_000);
      expect(active.run).toHaveBeenCalledOnce();
      expect(active.run.mock.calls[0]?.[0].trigger).toMatchObject({
        type: "timer",
        spent: true,
      });
      expect(active.service.find(bot)?.attention["watch/tick"]).toBeUndefined();
      await active.ctx.fiber.dispose();
    },
  );

  it("waits for Attention shutdown when recovery discovers a timer after the hide sweep", async () => {
    const handingOff = runnerGate();
    const first = await armed(
      memoryStorage(),
      receipted(handingOff.promise, []),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    const saved = crashed(first.storage);
    await expect(states(saved)).resolves.toEqual(["prepared"]);
    await first.ctx.fiber.dispose();
    handingOff.resolve();

    const scanned = runnerGate();
    const finishScan = runnerGate();
    const cancellation = runnerGate();
    const finishCancellation = runnerGate();
    let holdCancellation = false;
    const second = await setup({
      identities: [echo],
      storage: {
        ...saved,
        async scan(prefix) {
          if (prefix.startsWith(WAKE_PREFIX)) {
            scanned.resolve();
            await finishScan.promise;
          }
          return saved.scan(prefix);
        },
        async set(key, value) {
          if (holdCancellation && key === `buzz.agent.v1:${bot}`) {
            cancellation.resolve();
            await finishCancellation.promise;
          }
          return saved.set(key, value);
        },
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    await scanned.promise;
    holdCancellation = true;
    await second.watching?.dispose();
    await vi.advanceTimersByTimeAsync(0);
    await cancellation.promise;
    await showAttention(second.ctx, "two");
    finishScan.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(second.run).not.toHaveBeenCalled();
    holdCancellation = false;
    finishCancellation.resolve();
    await vi.advanceTimersByTimeAsync(55_000);
    expect(second.run).toHaveBeenCalledOnce();
    await second.ctx.fiber.dispose();
  });

  it("retries cancellation of a saved timer when its Interest is paused during reservation", async () => {
    const { store, when } = gated();
    const f = await armed(store);
    const saving = runnerGate();
    const pause = (paused: boolean) =>
      f.service.save(bot, {
        attention: {
          "interest/default": {
            type: "interest",
            instructions: "Check in",
            paused,
          },
        },
      });
    when((key) => (key.startsWith(WAKE_PREFIX) ? saving.promise : undefined));
    await vi.advanceTimersByTimeAsync(60_000);
    await pause(true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const cancel = vi.fn(() => {
      throw new Error("Disk full");
    });
    when((key) => {
      if (key.endsWith(".claim")) cancel();
    });
    saving.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledOnce();
    await expect(states(store)).resolves.toEqual(["prepared"]);
    await pause(false);
    when(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await states(store)).sort()).toEqual(["cancelled", "completed"]);
    expect(f.run).toHaveBeenCalledOnce();
    await f.ctx.fiber.dispose();
  });

  it.each(["Interest pause", "Attention hidden"])(
    "does not recover a timer after %s when its cancellation could not be saved",
    async (kind) => {
      const { store, when } = gated();
      const running = runnerGate();
      const f = await armed(store, async (delivery) => {
        await running.promise;
        if (await delivery.dispatching?.({ payload: "check in" }))
          delivery.received?.();
      });
      const pause = (paused: boolean) =>
        f.service.save(bot, {
          attention: {
            "interest/default": {
              type: "interest",
              instructions: "Check in",
              paused,
            },
          },
        });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.service.find(bot)?.timers["watch/tick"]?.used).toBe(1);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      when((key) => {
        if (key.endsWith(".claim")) throw new Error("Disk full");
      });
      if (kind === "Interest pause") {
        await pause(true);
        await pause(false);
      } else {
        await f.watching?.dispose();
        await vi.advanceTimersByTimeAsync(0);
        await showAttention(f.ctx, "two");
      }
      const persisted = crashed(store);
      await expect(states(persisted)).resolves.toEqual(["prepared"]);
      running.resolve();
      await f.ctx.fiber.dispose();

      const reopened = await setup({ storage: persisted, identities: [echo] });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(reopened.run).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(55_000);
      expect(reopened.run).toHaveBeenCalledOnce();
      await reopened.ctx.fiber.dispose();
    },
  );

  it.each([
    "expiry",
    "later expiry",
    "delayed receipt",
    "delayed completion",
  ] as const)("removes a completed final timer after %s", async (scenario) => {
    const { store, base, when } = gated();
    const turn = runnerGate();
    const expires = scenario === "expiry" || scenario === "later expiry";
    const f = await armed(store, async (d) => {
      if (!(await d.dispatching?.({ payload: "check in" }))) return;
      d.received?.();
      await turn.promise;
    });
    await f.service.save(bot, {
      attention: {
        "watch/tick": timer({
          max_occurrences: expires ? null : 1,
          expires_at:
            scenario === "later expiry" ? 1_150 : expires ? 1_062 : null,
        }),
      },
    });
    if (!expires) {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const suffix = scenario === "delayed receipt" ? ".outcome" : ".done";
      when((key) => {
        if (key.endsWith(suffix)) throw new Error("Disk full");
      });
    }
    await vi.advanceTimersByTimeAsync(60_000);
    if (expires)
      vi.setSystemTime(scenario === "expiry" ? 1_062_000 : 1_180_000);
    turn.resolve();
    await vi.advanceTimersByTimeAsync(0);
    if (!expires) {
      expect(f.service.find(bot)?.attention["watch/tick"]).toBeDefined();
      when(undefined);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    await expect(states(base)).resolves.toEqual(["completed"]);
    expect(f.service.find(bot)?.attention["watch/tick"]).toBeUndefined();
    expect(f.service.find(bot)?.timers["watch/tick"]).toBeUndefined();
    expect(f.run).toHaveBeenCalledOnce();
    await f.ctx.fiber.dispose();
  });

  it("keeps the final occurrence queued when an earlier receipt saves late", async () => {
    const { store, when } = gated();
    const finalTurn = runnerGate();
    let attempts = 0;
    const f = await armed(store, async (d) => {
      if (++attempts === 2) await finalTurn.promise;
      if (await d.dispatching?.({ payload: "check in" })) d.received?.();
    });
    const slug = "watch/tick";
    await f.service.save(bot, {
      attention: { [slug]: timer({ max_occurrences: 2 }) },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    when((key) => {
      if (key.endsWith(".outcome")) throw new Error("Disk full");
    });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.run).toHaveBeenCalledTimes(2);
    expect(f.service.find(bot)?.timers[slug]?.used).toBe(2);
    when(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(states(store)).resolves.toEqual(["completed", "prepared"]);
    expect(f.service.find(bot)?.attention[slug]).toBeDefined();
    finalTurn.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await expect(states(store)).resolves.toEqual(["completed", "completed"]);
    expect(f.service.find(bot)?.attention[slug]).toBeUndefined();
    await f.ctx.fiber.dispose();
  });

  it("counts and runs nothing while its occurrence can't be saved, then runs it once", async () => {
    const { store, when } = gated();
    const f = await armed(store);
    let failing = true;
    when((key) => {
      if (failing && key.startsWith(WAKE_PREFIX)) throw new Error("Disk full");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.service.find(bot)?.timers["watch/tick"]).toMatchObject({
      used: 0,
    });
    failing = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.service.find(bot)?.timers["watch/tick"]).toMatchObject({
      used: 1,
    });
    await f.ctx.fiber.dispose();
  });

  it("restores lost progress for an overdue claim", async () => {
    const { store, base, when } = gated();
    const hold = new Promise<void>(() => {});
    const first = await armed(store, receipted(hold, [], true));
    when((key) => (key.startsWith("buzz.agent.v1:") ? hold : undefined));
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(states(base)).resolves.toEqual(["dispatching"]);
    const storage = crashed(base);
    await first.ctx.fiber.dispose();
    vi.setSystemTime(1_240_000);
    const second = await setup({ storage, identities: [echo] });
    await vi.advanceTimersByTimeAsync(0);
    await expect(states(storage)).resolves.toEqual(["interrupted"]);
    expect(second.service.find(bot)?.timers["watch/tick"]).toMatchObject({
      used: 1,
      nextDue: 1_300,
    });
    expect(second.run).not.toHaveBeenCalled();
    await second.ctx.fiber.dispose();
  });

  it("keeps a restarted timer's budget when its previous reservation is saved late", async () => {
    const { store, when } = gated();
    const f = await armed(store);
    await f.service.save(bot, {
      attention: { "watch/tick": timer({ max_occurrences: 1 }) },
    });
    const saving = runnerGate();
    when((key) => (key.startsWith(WAKE_PREFIX) ? saving.promise : undefined));
    await vi.advanceTimersByTimeAsync(60_000);

    when(undefined);
    await f.service.save(bot, {
      attention: { "watch/tick": timer({ max_occurrences: 1 }) },
      restart: ["watch/tick"],
    });
    saving.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.find(bot)?.timers["watch/tick"]?.used ?? 0).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.run).toHaveBeenCalledOnce();
    expect((await states(store)).sort()).toEqual(["cancelled", "completed"]);
    await f.ctx.fiber.dispose();
  });

  it("keeps a restarted timer's budget when its previous wake is still being read", async () => {
    const first = await armed(memoryStorage(), async (d) => {
      await d.dispatching?.({ payload: "input" });
      d.workingUntil(new Promise(() => {}));
    });
    await first.service.save(bot, {
      attention: { "watch/tick": timer({ max_occurrences: 1 }) },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(states(first.storage)).resolves.toEqual(["dispatching"]);
    const base = crashed(first.storage);
    await first.ctx.fiber.dispose();
    const reading = runnerGate();
    const scanning = runnerGate();
    const second = await setup({
      identities: [echo],
      storage: {
        ...base,
        scan: async (prefix) => {
          if (prefix.startsWith(WAKE_PREFIX)) {
            scanning.resolve();
            await reading.promise;
          }
          return base.scan(prefix);
        },
      },
    });
    await scanning.promise;
    await second.service.save(bot, {
      attention: { "watch/tick": timer({ max_occurrences: 1 }) },
      restart: ["watch/tick"],
    });
    reading.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(second.service.find(bot)?.timers["watch/tick"]?.used ?? 0).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(second.run).toHaveBeenCalledOnce();
    expect((await states(base)).sort()).toEqual(["completed", "interrupted"]);
    await second.ctx.fiber.dispose();
  });

  it("uses the new prompt when a one-shot timer is edited during reservation", async () => {
    const { store, when } = gated();
    const f = await armed(store);
    const settings = timer({ max_occurrences: 1 });
    await f.service.save(bot, { attention: { "watch/tick": settings } });
    const saving = runnerGate();
    when((key) => (key.startsWith(WAKE_PREFIX) ? saving.promise : undefined));
    await vi.advanceTimersByTimeAsync(60_000);
    when(undefined);
    await f.service.save(bot, {
      attention: { "watch/tick": { ...settings, prompt: "Edited prompt" } },
    });
    saving.resolve();
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    expect(f.run.mock.calls[0]?.[0].trigger).toMatchObject({
      type: "timer",
      timer: { prompt: "Edited prompt" },
    });
    await expect(states(store)).resolves.toEqual(["completed"]);
    await f.ctx.fiber.dispose();
  });

  it("runs a recovered edited timer once storage can save its wake revision", async () => {
    const initial = gated();
    const prompting = runnerGate();
    const first = await armed(initial.store, async (d) => {
      await prompting.promise;
      await d.dispatching?.({ payload: "input" });
    });
    await first.service.save(bot, {
      attention: { "watch/tick": timer({ max_occurrences: 1 }) },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.run).toHaveBeenCalledOnce();

    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rejectRevision = (key: string) => {
      if (key.startsWith(WAKE_PREFIX) && key.endsWith(".revision"))
        throw new Error("Disk full");
    };
    initial.when(rejectRevision);
    await first.service.save(bot, {
      attention: {
        "watch/tick": timer({ max_occurrences: 1, prompt: "Edited prompt" }),
      },
    });
    const storage = crashed(initial.base);
    await first.ctx.fiber.dispose();
    prompting.resolve();

    const restarted = gated(storage);
    restarted.when(rejectRevision);
    const second = await setup({
      storage: restarted.store,
      identities: [echo],
    });
    await vi.waitFor(() =>
      expect(warning).toHaveBeenCalledWith(
        "An edited timer's wake was not saved",
        expect.any(Error),
      ),
    );
    expect(second.run).not.toHaveBeenCalled();
    restarted.when(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
    expect(second.run.mock.calls[0]?.[0].trigger).toMatchObject({
      timer: { prompt: "Edited prompt" },
    });
    await expect(states(storage)).resolves.toEqual(["completed"]);
    await second.ctx.fiber.dispose();
  });

  it("leaves a claimed timer interrupted when Buzz stops during its turn", async () => {
    const storage = memoryStorage();
    const f = await armed(storage);
    const finishing = runnerGate();
    f.run.mockImplementation(() => finishing.promise);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(states(storage)).resolves.toEqual(["dispatching"]);

    await f.ctx.fiber.dispose();
    await vi.advanceTimersByTimeAsync(0);
    await expect(states(storage)).resolves.toEqual(["interrupted"]);
    finishing.resolve();
  });

  it.each([
    "edited",
    "expired",
    "removed",
    "Interest edited",
    "concurrently edited",
  ] as const)(
    "retries a %s timer with a new wake ID and its original conversation and content",
    async (change) => {
      const { store: storage, when } = gated();
      const identities: AgentIdentity[] = [];
      const claiming = runnerGate();
      const first = await setup({
        storage,
        identities,
        wakeReceipts: true,
        answer: async (d) => {
          if (change === "concurrently edited") await claiming.promise;
          if (await d.dispatching?.({ payload: "input" }))
            d.dropWake?.("refused");
        },
      });
      await first.service.create({ type: "example/echo", name: "Echo" });
      await first.service.save(bot, {
        attention: {
          "watch/tick": timer({ channel, expires_at: 1_120 }),
          "interest/default": {
            type: "interest",
            instructions: "Original Interest",
          },
        },
      });
      const saving = runnerGate();
      if (change === "Interest edited")
        when((key) =>
          key.startsWith(WAKE_PREFIX) ? saving.promise : undefined,
        );
      await vi.advanceTimersByTimeAsync(60_000);
      if (change === "Interest edited") {
        when(undefined);
        await first.service.save(bot, {
          attention: {
            "interest/default": {
              type: "interest",
              instructions: "Updated Interest",
            },
          },
        });
        saving.resolve();
      }
      await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
      if (change === "concurrently edited") {
        const editing = gated(storage);
        const editor = new WakeLedger(editing.store);
        const [entry] = await editor.load(bot);
        if (!entry) throw new Error("Expected the saved timer");
        const writing = runnerGate();
        const finishEdit = runnerGate();
        editing.when((key) => {
          if (!key.startsWith(WAKE_PREFIX)) return;
          writing.resolve();
          return finishEdit.promise;
        });
        const edited = editor.revise(bot, entry.id, {
          timer: timer({ channel: "edited-channel", prompt: "Edited prompt" }),
        });
        await writing.promise;
        claiming.resolve();
        await vi.waitFor(async () =>
          expect(await states(storage)).toEqual(["interrupted"]),
        );
        finishEdit.resolve();
        await edited;
      }
      await expect(states(storage)).resolves.toEqual(["interrupted"]);
      const original = first.run.mock.calls[0]?.[0].trigger;
      const saved = crashed(storage);
      await first.ctx.fiber.dispose();

      const second = await setup({ storage: saved, identities });
      await vi.waitFor(() =>
        expect(second.service.interruptedWakes(bot)).toHaveLength(1),
      );
      const [interrupted] = second.service.interruptedWakes(bot);
      if (!interrupted) throw new Error("Expected an interrupted timer");
      if (change === "expired") vi.setSystemTime(1_120_000);
      else if (change !== "Interest edited" && change !== "concurrently edited")
        await second.service.save(bot, {
          attention: {
            "watch/tick":
              change === "removed" ? null : timer({ prompt: "Edited prompt" }),
          },
        });
      await second.service.retryInterruptedWake(bot, interrupted.id);
      await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
      const retry = second.run.mock.calls[0]?.[0].trigger;
      expect(original).toMatchObject({ type: "attention", channel });
      expect(retry).toMatchObject({ type: "attention", channel });
      if (retry?.type !== "attention" || original?.type !== "attention")
        throw new Error("Expected two conversation timer wakes");
      expect(retry.id).not.toBe(original.id);
      expect(original.text).toContain("Prompt: check in");
      expect(retry.text).toContain("Prompt: check in");
      if (change === "Interest edited") {
        expect(original.text).toContain("Updated Interest");
        expect(retry.text).toContain("Updated Interest");
      }
      await second.ctx.fiber.dispose();
    },
  );

  it.each(["unchanged", "edited", "rearmed"] as const)(
    "removes a spent timer after retry only when its schedule remains unchanged (%s)",
    async (change) => {
      let refuse = true;
      const f = await armed(memoryStorage(), async (d) => {
        if (!(await d.dispatching?.({ payload: "input" }))) return;
        if (refuse) d.dropWake?.("refused");
        else d.received?.();
      });
      const slug = "watch/tick";
      await f.service.save(bot, {
        attention: { [slug]: timer({ max_occurrences: 1 }) },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      const [interrupted] = f.service.interruptedWakes(bot);
      if (!interrupted) throw new Error("Expected a refused timer");
      if (change !== "unchanged")
        await f.service.save(bot, {
          attention: {
            [slug]: timer({
              max_occurrences: 1,
              ...(change === "edited"
                ? { prompt: "New prompt" }
                : { armed_at: 1_060 }),
            }),
          },
          ...(change === "rearmed" ? { restart: [slug] } : {}),
        });
      refuse = false;
      await f.service.retryInterruptedWake(bot, interrupted.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.run).toHaveBeenCalledTimes(2);
      expect(!!f.service.find(bot)?.attention[slug]).toBe(
        change !== "unchanged",
      );
      await f.ctx.fiber.dispose();
    },
  );

  it("retains the final timer until its dispatch claim succeeds", async () => {
    const { store, base, when } = gated();
    const sent: string[] = [];
    const first = await armed(store, receipted(Promise.resolve(), sent));
    await first.service.save(bot, {
      attention: { "watch/tick": timer({ max_occurrences: 1 }) },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    when((key) => {
      if (key.endsWith(".claim")) throw new Error("Disk full");
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([]);
    await expect(states(base)).resolves.toEqual(["prepared"]);

    when(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toEqual(["check in"]);
    await expect(states(base)).resolves.toEqual(["completed"]);
    expect(first.service.find(bot)?.attention["watch/tick"]).toBeUndefined();
    await first.ctx.fiber.dispose();
  });

  it("keeps an overdue second timer occurrence behind a failed dispatch claim", async () => {
    const { store, when } = gated();
    const failing = runnerGate();
    const first = runnerGate();
    const delivered: number[] = [];
    let attempts = 0;
    const f = await armed(store, async (d) => {
      const attempt = ++attempts;
      if (await d.dispatching?.({ payload: "check in" })) {
        delivered.push(attempt);
        d.received?.();
      }
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    when(async (key) => {
      if (key.endsWith(".claim") && attempts === 1) {
        first.resolve();
        await failing.promise;
        throw new Error("Disk full");
      }
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await first.promise;
    await vi.advanceTimersByTimeAsync(60_000);
    failing.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toEqual([]);
    expect(attempts).toBe(1);
    await expect(states(store)).resolves.toEqual(["prepared"]);

    when(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(delivered).toEqual([2]);
    await expect(states(store)).resolves.toEqual(["completed"]);
    expect(f.service.find(bot)?.timers["watch/tick"]?.used).toBe(1);
    await f.ctx.fiber.dispose();
  });

  it("recovers a counted, unclaimed timer after its runner shuts down", async () => {
    const store = memoryStorage();
    const ran = runnerGate();
    const first = await armed(store, async () => ran.promise);
    await first.service.save(bot, {
      attention: { "watch/tick": timer({ max_occurrences: 1 }) },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.run).toHaveBeenCalledOnce();
    await expect(states(store)).resolves.toEqual(["prepared"]);
    await first.ctx.fiber.dispose();
    await vi.advanceTimersByTimeAsync(0);
    ran.resolve();

    const second = await setup({ storage: crashed(store), identities: [echo] });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(second.run).toHaveBeenCalledOnce();
    await second.ctx.fiber.dispose();
  });

  it.each([false, true])(
    "offers Retry when a recovered one-shot timer cannot open its harness (explicit refusal: %s)",
    async (refused) => {
      const store = memoryStorage();
      const ran = runnerGate();
      const first = await armed(store, async () => ran.promise);
      await first.service.save(bot, {
        attention: { "watch/tick": timer({ max_occurrences: 1 }) },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(states(store)).resolves.toEqual(["prepared"]);
      await first.ctx.fiber.dispose();
      ran.resolve();

      const sent = vi.fn();
      const attempted = vi.fn();
      let open = false;
      const second = await setup({
        storage: crashed(store),
        identities: [echo],
        wakeReceipts: true,
        standaloneWakeReceipts: true,
        runOnce: async ({ delivery, prompt }) => {
          attempted();
          if (!open) {
            if (refused) delivery.dropWake?.("refused");
            return { ok: false, error: "Cannot open the harness" };
          }
          const input = await prompt();
          if (input) {
            sent(input);
            delivery.received?.();
          }
          return { ok: true };
        },
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent).not.toHaveBeenCalled();
      expect(second.service.interruptedWakes(bot)).toHaveLength(1);
      const [notice] = second.service.interruptedWakes(bot);
      if (!notice) throw new Error("Expected a retryable wake");
      expect(notice.uncertain).toBeUndefined();

      attempted.mockClear();
      await second.service.retryInterruptedWake(bot, notice.id);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(attempted).toHaveBeenCalledTimes(refused ? 1 : 2);
      expect(sent).not.toHaveBeenCalled();
      const [stillInterrupted] = second.service.interruptedWakes(bot);
      expect(second.service.interruptedWakes(bot)).toHaveLength(1);
      if (!stillInterrupted) throw new Error("Expected a retryable wake");
      expect(stillInterrupted.uncertain).toBeUndefined();

      open = true;
      await second.service.retryInterruptedWake(bot, stillInterrupted.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveBeenCalledOnce();
      expect(second.service.interruptedWakes(bot)).toEqual([]);
      await second.ctx.fiber.dispose();
    },
  );

  it.each([
    "clean",
    "failed",
    "admission",
    "session-wide admission",
    "cancellation save fails",
  ] as const)(
    "does not replay a manually retried channel timer stopped before handoff (%s)",
    async (mode) => {
      const { store, when } = gated();
      const stopped = runnerGate();
      const admitted = vi.fn(async () => {});
      const controls = new SessionControls(() => {});
      const admission =
        mode === "admission" || mode === "session-wide admission";
      if (admission)
        void controls.deliver("community", () => stopped.promise, true).done;
      const sent = vi.fn();
      let attempts = 0;
      const f = await armed(store, async (delivery) => {
        if (++attempts === 2) {
          if (admission) return controls.admit("community", delivery, admitted);
          delivery.interruptible?.(async () => stopped.resolve());
          delivery.workingUntil(
            stopped.promise.then(() =>
              mode === "clean" ? { ok: true } : { ok: false, stopped: true },
            ),
          );
          return;
        }
        if (!(await delivery.dispatching?.({ payload: "check in" }))) return;
        if (attempts === 1) delivery.dropWake?.("refused");
        else {
          sent();
          delivery.received?.();
        }
      });
      try {
        await f.service.save(bot, {
          attention: { "watch/tick": timer({ channel, max_occurrences: 1 }) },
        });
        await vi.advanceTimersByTimeAsync(60_000);
        const [notice] = f.service.interruptedWakes(bot);
        if (!notice) throw new Error("Expected a refused timer");
        await f.service.retryInterruptedWake(bot, notice.id);
        await vi.advanceTimersByTimeAsync(0);
        const work = f.activity.reader.work().find((row) => row.stoppable);
        if (!work) throw new Error("Expected the retry to offer Stop");
        if (mode === "cancellation save fails") {
          vi.spyOn(console, "warn").mockImplementation(() => {});
          when((key) => {
            if (key.endsWith(".claim")) throw new Error("Disk unavailable");
          });
        }
        if (mode === "session-wide admission") controls.interrupt("community");
        else await f.activity.reader.interrupt?.(work);
        if (admission) stopped.resolve();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(sent).not.toHaveBeenCalled();
        when(undefined);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(f.run).toHaveBeenCalledTimes(2);
        expect(admitted).not.toHaveBeenCalled();
        expect(sent).not.toHaveBeenCalled();
        expect(f.service.interruptedWakes(bot)).toMatchObject([
          { id: notice.id },
        ]);
      } finally {
        stopped.resolve();
        await f.ctx.fiber.dispose();
      }
    },
  );

  it("keeps a standalone timer retry cancelled when Interrupt stops its admission", async () => {
    const controls = new SessionControls(() => {});
    const blocked = runnerGate();
    const admitting = runnerGate();
    const sent = vi.fn();
    let attempts = 0;
    const f = await setup({
      identities: [echo],
      wakeReceipts: true,
      standaloneWakeReceipts: true,
      runOnce: async ({ delivery, prompt, signal }) => {
        if (++attempts === 1) {
          if (await prompt()) delivery.dropWake?.("refused");
          return { ok: false, error: "The harness refused the prompt" };
        }
        const next = controls.wake("community", signal, async () => {
          if (await prompt()) {
            sent();
            delivery.received?.();
          }
          return { ok: true };
        });
        admitting.resolve();
        return next;
      },
    });
    const earlier = controls.deliver("community", () => blocked.promise, true);
    try {
      await f.service.save(bot, {
        attention: { "watch/tick": timer({ max_occurrences: 1 }) },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      const [notice] = f.service.interruptedWakes(bot);
      if (!notice) throw new Error("Expected a refused standalone timer");
      await f.service.retryInterruptedWake(bot, notice.id);
      await vi.advanceTimersByTimeAsync(0);
      await admitting.promise;
      controls.interrupt("community");
      blocked.resolve();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sent).not.toHaveBeenCalled();
      expect(attempts).toBe(2);
      expect(f.service.interruptedWakes(bot)).toMatchObject([
        { id: notice.id },
      ]);
    } finally {
      blocked.resolve();
      await earlier.done;
      await f.ctx.fiber.dispose();
    }
  });

  it.each([
    "Interest edit",
    "config edit",
    "failed edit",
    "failed progress",
  ] as const)(
    "voids a live timer retry after merging another copy's saved cancellation during a %s",
    async (change) => {
      const disk = sharedFiles();
      const { store, when } = gated(disk.open());
      const preparing = runnerGate();
      const background = runnerGate();
      const sent = vi.fn();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let attempts = 0;
      let gatedAnchor: string | undefined;
      let onFenceRead: (() => Promise<void>) | undefined;
      const active = await armed(
        {
          ...store,
          read: async (key, options) => {
            if (
              key.startsWith(TIMER_RETRY_FENCES_PREFIX) &&
              !options &&
              onFenceRead
            ) {
              const beforeRead = onFenceRead;
              onFenceRead = undefined;
              await beforeRead();
            }
            return store.read(key, options);
          },
        },
        async (delivery) => {
          const attempt = ++attempts;
          if (attempt > 2) {
            await background.promise;
            return;
          }
          if (attempt === 2) {
            if (delivery.trigger.type === "attention")
              gatedAnchor = delivery.trigger.id;
            await preparing.promise;
          }
          if (!(await delivery.dispatching?.({ payload: "check in" }))) return;
          if (attempt === 1) delivery.dropWake?.("refused");
          else {
            if (attempt === 2) sent();
            delivery.received?.();
          }
        },
      );
      try {
        await active.service.save(bot, {
          attention: {
            "watch/tick": timer({ channel, max_occurrences: 1 }),
            ...(change === "failed progress" && {
              "interest/other": {
                type: "interest",
                instructions: "Other work",
              },
              "watch/other": timer({
                channel,
                interval_secs: 120,
                interest_id: "other",
                max_occurrences: 2,
              }),
            }),
          },
        });
        await vi.advanceTimersByTimeAsync(60_000);
        const [notice] = active.service.interruptedWakes(bot);
        if (!notice) throw new Error("Expected a refused timer");
        await active.service.retryInterruptedWake(bot, notice.id);
        await vi.advanceTimersByTimeAsync(0);
        expect(attempts).toBe(2);

        const other = disk.open();
        const retry = (await new WakeLedger(other).load(bot)).find(
          ({ record }) => record?.retryOf === notice.id,
        );
        if (!retry) throw new Error("Expected a prepared retry");
        expect(retry.record?.anchor.id).toBe(gatedAnchor);
        expect(stateOf(retry)).toBe("prepared");
        const cancel = async () => {
          const saved = await readSavedRecord(other, bot);
          const interest = saved?.attention["interest/default"]?.value;
          if (!saved || interest?.type !== "interest")
            throw new Error("Expected the timer's saved Interest");
          const paused = setAttention(saved, "interest/default", {
            ...interest,
            paused: true,
          });
          await writeRecord(other, paused, saved);
          await writeRecord(
            other,
            setAttention(paused, "interest/default", interest),
            paused,
          );
        };
        const error = new Error("Settings write failed");
        const fail = vi.fn((key: string) => {
          if (key === recordKey(bot)) throw error;
        });
        if (change === "failed progress") {
          let progressRejected = false;
          warn.mockImplementation((_, failure) => {
            if (failure !== error) return;
            progressRejected = true;
            queueMicrotask(() => preparing.resolve());
          });
          onFenceRead = cancel;
          when(fail);
          await vi.advanceTimersByTimeAsync(60_000);
          expect(onFenceRead).toBeUndefined();
          expect(fail).toHaveBeenCalledWith(recordKey(bot));
          expect(progressRejected).toBe(true);
          expect(
            (await readSavedRecord(other, bot))?.timers?.["watch/other"]
              ?.used ?? 0,
          ).toBe(0);
        } else {
          await cancel();
          if (change === "failed edit") {
            when(fail);
            await expect(
              active.service.save(bot, { config: { reply: "updated" } }),
            ).rejects.toThrow(error);
            expect(
              (await readSavedRecord(other, bot))?.config,
            ).not.toMatchObject({ reply: "updated" });
          } else {
            await active.service.save(
              bot,
              change === "config edit"
                ? { config: { reply: "updated" } }
                : {
                    attention: {
                      "interest/other": {
                        type: "interest",
                        instructions: "Other work",
                      },
                    },
                  },
            );
          }
        }
        preparing.resolve();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(sent).not.toHaveBeenCalled();
        const settled = (await new WakeLedger(other).load(bot)).find(
          ({ id }) => id === retry.id,
        );
        expect(settled && stateOf(settled)).toBe("cancelled");
        expect(active.service.interruptedWakes(bot)).toContainEqual(
          expect.objectContaining({ id: notice.id }),
        );
      } finally {
        preparing.resolve();
        background.resolve();
        await active.ctx.fiber.dispose();
        warn.mockRestore();
      }
    },
  );

  it.each([
    "Attention",
    "legacy Attention",
    "Interest",
    "removed timer Interest",
  ] as const)(
    "voids a pending timer retry after restart when its cancellation write failed (%s)",
    async (setting) => {
      const { base, store, when } = gated();
      const preparing = runnerGate();
      let attempts = 0;
      const first = await armed(store, async (delivery) => {
        if (++attempts === 2) await preparing.promise;
        if (await delivery.dispatching?.({ payload: "check in" }))
          delivery.dropWake?.("refused");
      });
      await first.service.save(bot, {
        attention: { "watch/tick": timer({ channel }) },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      const [notice] = first.service.interruptedWakes(bot);
      if (!notice) throw new Error("Expected a refused timer");
      if (setting === "removed timer Interest")
        await first.service.save(bot, { attention: { "watch/tick": null } });
      await first.service.retryInterruptedWake(bot, notice.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(first.run).toHaveBeenCalledTimes(2);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      when((key) => {
        if (key.endsWith(".claim"))
          throw new Error("Cancellation write failed");
      });
      const interest =
        first.service.find(bot)?.attention["interest/default"]?.value;
      if (interest?.type !== "interest")
        throw new Error("Expected the timer's Interest");
      if (setting === "Interest" || setting === "removed timer Interest") {
        await first.service.save(bot, {
          attention: { "interest/default": { ...interest, paused: true } },
        });
        if (setting === "removed timer Interest")
          await first.service.save(bot, {
            attention: { "interest/default": interest },
          });
      } else {
        await first.watching?.dispose();
        await vi.advanceTimersByTimeAsync(0);
        expect(
          first.service.find(bot)?.timers["watch/tick"]?.cancellationId,
        ).toBeTruthy();
        await showAttention(first.ctx, "two");
      }
      await expect(states(base)).resolves.toEqual(
        expect.arrayContaining(["prepared", "interrupted"]),
      );
      const saved = crashed(base);
      if (setting === "legacy Attention") {
        const key = `buzz.agent.v1:${bot}`;
        const settings = saved.get(key);
        if (!settings) throw new Error("Expected saved settings");
        const { timerRetryCancellationId: _, ...olderSettings } =
          JSON.parse(settings);
        await saved.set(key, JSON.stringify(olderSettings));
        const records = await saved.scan(WAKE_PREFIX);
        for (const [key, value] of Object.entries(records)) {
          const {
            timerRetryCancellationId,
            timerRetryInterestPauseId: _,
            ...olderWake
          } = JSON.parse(value);
          if (timerRetryCancellationId !== undefined)
            await saved.set(key, JSON.stringify(olderWake));
        }
      }
      await first.ctx.fiber.dispose();
      preparing.resolve();

      const sent: string[] = [];
      const next = await setup({
        storage: saved,
        identities: [echo],
        wakeReceipts: true,
        answer: receipted(Promise.resolve(), sent),
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent).toEqual([]);
      expect(next.service.interruptedWakes(bot)).toMatchObject([
        { id: notice.id },
      ]);
      if (setting === "Interest") {
        await expect(
          next.service.retryInterruptedWake(bot, notice.id),
        ).rejects.toThrow(/resume the interest/i);
        await next.service.save(bot, {
          attention: { "interest/default": interest },
        });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(sent).toEqual([]);
      }
      await next.service.retryInterruptedWake(bot, notice.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent).toHaveLength(1);
      await next.ctx.fiber.dispose();
    },
  );

  it.each([
    ["Attention off/on", "setup"],
    ["Attention off/on", "claim"],
    ["Interest pause/resume", "setup"],
    ["Interest pause/resume", "claim"],
  ] as const)(
    "voids a pending timer retry across %s (%s)",
    async (cycle, phase) => {
      const { store, when } = gated();
      const pending = runnerGate();
      const release = runnerGate();
      const sent = vi.fn();
      let attempts = 0;
      const f = await armed(store, async (delivery) => {
        const attempt = ++attempts;
        if (attempt === 2 && phase === "setup") {
          pending.resolve();
          await release.promise;
        }
        if (!(await delivery.dispatching?.({ payload: "check in" }))) return;
        if (attempt === 1) delivery.dropWake?.("refused");
        else {
          sent();
          delivery.received?.();
        }
      });
      try {
        await f.service.save(bot, {
          attention: { "watch/tick": timer({ channel, max_occurrences: 1 }) },
        });
        await vi.advanceTimersByTimeAsync(60_000);
        const [notice] = f.service.interruptedWakes(bot);
        if (!notice) throw new Error("Expected a refused timer");
        if (phase === "claim") {
          when((key) => {
            if (!key.endsWith(".claim")) return;
            pending.resolve();
            return release.promise;
          });
        }
        await f.service.retryInterruptedWake(bot, notice.id);
        await vi.advanceTimersByTimeAsync(0);
        await pending.promise;
        expect(f.run).toHaveBeenCalledTimes(2);

        if (cycle === "Attention off/on") {
          await f.watching?.dispose();
          expect(f.service.find(bot)?.attentionEnabled).toBe(false);
          await showAttention(f.ctx, "two");
          expect(f.service.find(bot)?.attentionEnabled).toBe(true);
        } else {
          const interest = f.service.find(bot)?.attention["interest/default"];
          if (interest?.value.type !== "interest")
            throw new Error("Expected the timer's Interest");
          const pausing = f.service.save(bot, {
            attention: {
              "interest/default": { ...interest.value, paused: true },
            },
          });
          await vi.advanceTimersByTimeAsync(0);
          if (phase === "claim") {
            when(undefined);
            release.resolve();
          }
          await pausing;
          await f.service.save(bot, {
            attention: { "interest/default": interest.value },
          });
        }
        when(undefined);
        release.resolve();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(f.run).toHaveBeenCalledTimes(2);
        expect(sent).not.toHaveBeenCalled();
        const [remaining] = f.service.interruptedWakes(bot);
        expect(f.service.interruptedWakes(bot)).toHaveLength(1);
        if (!remaining) throw new Error("Expected a retryable notice");
        expect(remaining.uncertain).toBeUndefined();
        if (phase === "setup") expect(remaining.id).toBe(notice.id);

        await f.service.retryInterruptedWake(bot, remaining.id);
        await vi.advanceTimersByTimeAsync(0);
        expect(sent).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(sent).toHaveBeenCalledOnce();
      } finally {
        when(undefined);
        release.resolve();
        await f.ctx.fiber.dispose();
      }
    },
  );

  it.each([false, true])(
    "leaves a counted, unclaimed timer prepared after custody loss (reclaimed: %s)",
    async (reclaimed) => {
      const store = memoryStorage();
      const preparing = runnerGate();
      const sent: string[] = [];
      const f = await armed(store, receipted(preparing.promise, sent));
      await f.service.save(bot, {
        attention: { "watch/tick": timer({ max_occurrences: 1 }) },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.run).toHaveBeenCalledOnce();
      await expect(states(store)).resolves.toEqual(["prepared"]);
      f.native.claim.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(5_000);
      if (reclaimed) {
        f.native.claim.mockResolvedValue(true);
        await vi.advanceTimersByTimeAsync(5_000);
      }
      preparing.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual([]);
      await expect(states(store)).resolves.toEqual(["prepared"]);
      f.native.claim.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent).toEqual(["check in"]);
      await expect(states(store)).resolves.toEqual(["completed"]);
      await f.ctx.fiber.dispose();
    },
  );

  it("reserves only one timer occurrence while watch work exhausts the rate limit", async () => {
    let disposing = false;
    const f = await setup({
      identities: [echo],
      pluginDisposing: () => disposing,
    });
    await f.service.save(bot, {
      attention: { "watch/tick": timer({ interval_secs: 5 }) },
      restart: ["watch/tick"],
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let index = 0; index < 60; index++) {
      f.emit({ events: [deploy(`limit${index}x`)] });
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(f.run).toHaveBeenCalledTimes(60);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(states(f.storage)).resolves.toEqual(["prepared"]);
    expect(f.run).toHaveBeenCalledTimes(60);
    disposing = true;
    await f.watching?.dispose();
    await vi.advanceTimersByTimeAsync(0);
    await expect(states(f.storage)).resolves.toEqual(["prepared"]);
    await f.ctx.fiber.dispose();
  });

  it.each([
    "the same holder",
    "a fresh process",
    "a fresh process awaiting the roster",
    "a legacy timer on the same holder",
    "a destination edit on the same holder",
  ] as const)(
    "sends an occurrence whose save was kept but not acknowledged with its saved trigger and schedule, from %s",
    async (path) => {
      const awaitingRoster = path === "a fresh process awaiting the roster";
      const base = memoryStorage();
      let lost = true;
      const store: AgentStore = {
        ...base,
        add: async (key, value) => {
          const kept = await base.add(key, value);
          if (
            lost &&
            key.startsWith(WAKE_PREFIX) &&
            /:[0-9a-f]{64}$/.test(key)
          ) {
            lost = false;
            throw new Error("The save's answer was lost");
          }
          return kept;
        },
      };
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const identities: AgentIdentity[] = [];
      let first = await setup({ storage: store, identities });
      await first.service.create({ type: "example/echo", name: "Echo" });
      await first.service.save(bot, {
        attention: {
          "watch/tick": timer({ channel, max_occurrences: null }),
        },
      });
      if (path === "a legacy timer on the same holder") {
        const key = `buzz.agent.v1:${bot}`;
        const record = JSON.parse(base.get(key) ?? "null");
        delete record.timers["watch/tick"].generation;
        base.setItem(key, JSON.stringify(record));
        await first.ctx.fiber.dispose();
        first = await setup({ storage: store, identities });
      }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lost).toBe(false);
      expect(first.run).not.toHaveBeenCalled();
      const [saved] = await new WakeLedger(base).load(bot);
      const record = saved?.record;
      if (!record || !("timer" in record)) throw new Error("Expected a timer");
      if (path === "a destination edit on the same holder") {
        await first.service.save(bot, {
          attention: {
            "watch/tick": timer({ prompt: "Edited", max_occurrences: null }),
          },
        });
        await vi.advanceTimersByTimeAsync(20_000);
        await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
        expect(first.run.mock.calls[0]?.[0].trigger).toMatchObject({
          type: "timer",
          timer: { prompt: "Edited" },
        });
        expect(first.service.find(bot)?.timers["watch/tick"]).toMatchObject({
          used: 1,
        });
        await expect(states(base)).resolves.toEqual(["completed"]);
        await first.ctx.fiber.dispose();
        return;
      }
      let f = first;
      if (
        path === "a fresh process" ||
        path === "a fresh process awaiting the roster"
      ) {
        const storage = crashed(base);
        await first.ctx.fiber.dispose();
        vi.advanceTimersByTime(20_000);
        f = await setup({
          storage,
          identities,
          cachedChannels: awaitingRoster ? [channel] : [],
        });
        if (awaitingRoster) {
          await vi.advanceTimersByTimeAsync(5_000);
          expect(f.run).not.toHaveBeenCalled();
          await expect(states(storage)).resolves.toEqual(["prepared"]);
          f.confirm(channel, [viewer, bot]);
          await vi.advanceTimersByTimeAsync(5_000);
        }
      } else await vi.advanceTimersByTimeAsync(20_000);
      // Whichever pass finds it, before the next occurrence is due.
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      expect(f.run.mock.calls[0]?.[0].trigger).toMatchObject({
        type: "attention",
        channel,
        topLevel: true,
        id: record.anchor.id,
        at: record.anchor.at,
      });
      expect(f.service.find(bot)?.timers["watch/tick"]).toMatchObject({
        used: 1,
        nextDue: record.timer.nextDue,
      });
      await f.ctx.fiber.dispose();
    },
  );

  it.each([
    ["at start", true],
    ["only later", false],
  ] as const)(
    "recovers an occurrence saved before its count, once, counting it once, with Attention shown %s",
    async (_when, shown) => {
      const { store, base, when } = gated();
      const first = await armed(store);
      // A crash after the occurrence is saved, before its count or its mark.
      when((key) =>
        key.startsWith("buzz.agent.v1:") || key.endsWith(".claim")
          ? new Promise(() => {})
          : undefined,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(first.run).not.toHaveBeenCalled();
      await expect(states(base)).resolves.toEqual(["prepared"]);
      const storage = crashed(base);
      await first.ctx.fiber.dispose();
      const second = await setup({
        storage,
        identities: [echo],
        attention: shown,
      });
      if (!shown) {
        // It waits for Attention, rather than being voided while it is off.
        await vi.advanceTimersByTimeAsync(10_000);
        expect(second.run).not.toHaveBeenCalled();
        await expect(states(storage)).resolves.toEqual(["prepared"]);
        await showAttention(second.ctx, "two");
        // Timers start at the next tick once Attention is shown.
        await vi.advanceTimersByTimeAsync(5_000);
      }
      await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
      expect(second.service.find(bot)?.timers["watch/tick"]).toMatchObject({
        used: 1,
      });
      // The next occurrence is the schedule's, not the recovered one again.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(second.run).toHaveBeenCalledOnce();
      await second.ctx.fiber.dispose();
    },
  );

  it("parks an occurrence its Interest had no room for, and runs it once there is", async () => {
    const { store, when } = gated();
    const f = await armed(store);
    const saving = runnerGate();
    when((key) => (key.startsWith(WAKE_PREFIX) ? saving.promise : undefined));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    // While the occurrence is being saved, watch work fills its Interest.
    f.emit({
      events: Array.from({ length: 8 }, (_, i) => deploy(`full${i}`)),
    });
    when(undefined);
    saving.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    const timers = () =>
      f.run.mock.calls.filter(([{ trigger }]) => trigger.type === "timer");
    await vi.waitFor(() => expect(timers()).toHaveLength(1));
    expect(f.run.mock.calls.map(([{ trigger }]) => trigger.type)).toEqual([
      ...Array(8).fill("watch"),
      "timer",
    ]);
    await expect(states(store)).resolves.not.toContain("prepared");
    expect(f.service.find(bot)?.timers["watch/tick"]).toMatchObject({
      used: 1,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(timers()).toHaveLength(1);
    await f.ctx.fiber.dispose();
  });

  it("keeps a queued timer when the host loses custody", async () => {
    const { store, when } = gated();
    const f = await armed(store);
    const saving = runnerGate();
    const working = runnerGate();
    f.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "watch") await working.promise;
    });
    when((key) => (key.startsWith(WAKE_PREFIX) ? saving.promise : undefined));
    await vi.advanceTimersByTimeAsync(60_000);
    f.emit({ events: [deploy("working")] });
    when(undefined);
    saving.resolve();
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    await expect(states(store)).resolves.toEqual(["prepared"]);
    f.native.claim.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(states(store)).resolves.toEqual(["prepared"]);

    f.native.claim.mockResolvedValue(true);
    working.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(states(store)).resolves.toEqual(["completed"]);
    expect(f.run.mock.calls.map(([{ trigger }]) => trigger.type)).toEqual([
      "watch",
      "timer",
    ]);
    await f.ctx.fiber.dispose();
  });

  it("voids a queued timer when Attention is hidden and shown again", async () => {
    const { store, when } = gated();
    const f = await armed(store);
    const saving = runnerGate();
    const working = runnerGate();
    f.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "watch") await working.promise;
    });
    when((key) => (key.startsWith(WAKE_PREFIX) ? saving.promise : undefined));
    await vi.advanceTimersByTimeAsync(60_000);
    f.emit({ events: [deploy("working")] });
    when(undefined);
    saving.resolve();
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    await expect(states(store)).resolves.toEqual(["prepared"]);

    vi.spyOn(console, "warn").mockImplementation(() => {});
    when((key) => {
      if (key.endsWith(".claim")) throw new Error("Disk full");
    });
    await f.watching?.dispose();
    await vi.advanceTimersByTimeAsync(0);
    await expect(states(store)).resolves.toEqual(["prepared"]);
    await showAttention(f.ctx, "two");
    working.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.run).toHaveBeenCalledOnce();
    when(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(states(store)).resolves.toEqual(["cancelled"]);
    expect(f.run.mock.calls.map(([{ trigger }]) => trigger.type)).toEqual([
      "watch",
    ]);
    const saved = crashed(store);
    await f.ctx.fiber.dispose();
    const restarted = await setup({ storage: saved, identities: [echo] });
    await vi.advanceTimersByTimeAsync(0);
    expect(restarted.run).not.toHaveBeenCalled();
    await restarted.ctx.fiber.dispose();
  });

  it("voids a timer parked behind a full Interest when Attention is hidden", async () => {
    const { store, when } = gated();
    const f = await armed(store);
    const saving = runnerGate();
    const claiming = runnerGate();
    when((key) => (key.startsWith(WAKE_PREFIX) ? saving.promise : undefined));
    await vi.advanceTimersByTimeAsync(60_000);
    f.emit({ events: Array.from({ length: 8 }, (_, i) => deploy(`full${i}`)) });
    await vi.advanceTimersByTimeAsync(0);
    f.native.claim.mockImplementation(async () => {
      await claiming.promise;
      return true;
    });
    when(undefined);
    saving.resolve();
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.timers["watch/tick"]?.used).toBe(1),
    );
    await expect(states(store)).resolves.toEqual(["prepared"]);
    expect(f.run).not.toHaveBeenCalled();

    await f.watching?.dispose();
    await vi.advanceTimersByTimeAsync(0);
    await showAttention(f.ctx, "two");
    claiming.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(states(store)).resolves.toEqual(["cancelled"]);
    expect(f.run).not.toHaveBeenCalled();
    await f.ctx.fiber.dispose();
  });

  it.each([false, true])(
    "cancels a queued occurrence above the edited timer limit (cancel fails first: %s)",
    async (failsFirst) => {
      const { store, when } = gated();
      const f = await armed(store);
      await vi.advanceTimersByTimeAsync(60_000);
      const saving = runnerGate();
      const working = runnerGate();
      f.run.mockImplementation(async ({ trigger }) => {
        if (trigger.type === "watch") await working.promise;
      });
      when((key) => (key.startsWith(WAKE_PREFIX) ? saving.promise : undefined));
      await vi.advanceTimersByTimeAsync(60_000);
      f.emit({ events: [deploy("working")] });
      when(undefined);
      saving.resolve();
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
      await expect(states(store)).resolves.toEqual(["completed", "prepared"]);

      if (failsFirst) {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        when((key) => {
          if (key.endsWith(".claim")) throw new Error("Disk full");
        });
      }
      await f.service.save(bot, {
        attention: { "watch/tick": timer({ max_occurrences: 1 }) },
      });
      if (failsFirst) {
        await expect(states(store)).resolves.toEqual(["completed", "prepared"]);
        await f.service.save(bot, {
          attention: { "watch/tick": timer() },
        });
      }
      working.resolve();
      await vi.advanceTimersByTimeAsync(0);
      when(undefined);
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await states(store)).sort()).toEqual(["cancelled", "completed"]);
      expect(f.run.mock.calls.map(([{ trigger }]) => trigger.type)).toEqual([
        "timer",
        "watch",
      ]);
      await f.ctx.fiber.dispose();
    },
  );

  it("retries cancellation when an original timer exits without claiming delivery", async () => {
    const { store, when } = gated();
    const f = await armed(store, async () => {});
    await f.service.save(bot, {
      attention: { "watch/tick": timer({ max_occurrences: 1 }) },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    when((key) => {
      if (key.endsWith(".claim")) throw new Error("Disk full");
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(states(store)).resolves.toEqual(["prepared"]);
    expect(f.run).toHaveBeenCalledOnce();

    when(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(states(store)).resolves.toEqual(["cancelled"]);
    expect(f.run).toHaveBeenCalledOnce();
    await f.ctx.fiber.dispose();
  });

  it("sends the edited timer prompt when the first wake revision write fails", async () => {
    const { store, when } = gated();
    const promptReady = runnerGate();
    const sent: string[] = [];
    const f = await armed(store, async (d) => {
      const prompt = d.trigger.type === "timer" ? d.trigger.timer.prompt : "";
      await promptReady.promise;
      if (!(await d.dispatching?.({ payload: prompt }))) return;
      sent.push(prompt);
      d.received?.();
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());

    vi.spyOn(console, "warn").mockImplementation(() => {});
    let revisionFailed = false;
    when((key) => {
      if (
        !revisionFailed &&
        key.startsWith(WAKE_PREFIX) &&
        key.endsWith(".revision")
      ) {
        revisionFailed = true;
        throw new Error("Wake revision write failed");
      }
    });
    await f.service.save(bot, {
      attention: { "watch/tick": timer({ prompt: "Check the new plan" }) },
    });
    expect(revisionFailed).toBe(true);
    promptReady.resolve();
    await vi.waitFor(() => expect(sent).toEqual(["Check the new plan"]));
    await expect(states(store)).resolves.toEqual(["completed"]);
    await f.ctx.fiber.dispose();
  });

  it("keeps a counted queued one-shot eligible when its edited revision cannot be saved yet", async () => {
    const { store, when } = gated();
    const sent: string[] = [];
    const working = runnerGate();
    const f = await armed(store, async (d) => {
      if (d.trigger.type === "watch") return working.promise;
      if (d.trigger.type !== "timer") return;
      const { prompt } = d.trigger.timer;
      if (!(await d.dispatching?.({ payload: prompt }))) return;
      sent.push(prompt);
      d.received?.();
    });
    await f.service.save(bot, {
      attention: { "watch/tick": timer({ max_occurrences: 1 }) },
    });
    const saving = runnerGate();
    when((key) => (key.startsWith(WAKE_PREFIX) ? saving.promise : undefined));
    await vi.advanceTimersByTimeAsync(60_000);
    f.emit({ events: [deploy("holds-interest")] });
    when(undefined);
    saving.resolve();
    await vi.waitFor(() =>
      expect(f.run.mock.calls[0]?.[0].trigger.type).toBe("watch"),
    );
    expect(f.service.find(bot)?.timers["watch/tick"]?.used).toBe(1);

    vi.spyOn(console, "warn").mockImplementation(() => {});
    when((key) => {
      if (key.startsWith(WAKE_PREFIX) && key.endsWith(".revision"))
        throw new Error("Revision write failed");
    });
    await f.service.save(bot, {
      attention: {
        "watch/tick": timer({ max_occurrences: 1, prompt: "Edited" }),
      },
    });
    working.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(states(store)).resolves.toEqual(["prepared"]);
    expect(sent).toEqual([]);
    when(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(sent).toEqual(["Edited"]));
    await expect(states(store)).resolves.toEqual(["completed"]);
    await f.ctx.fiber.dispose();
  });

  it("uses the edited occurrence limit for a queued timer's final notice", async () => {
    const { store, when } = gated();
    const working = runnerGate();
    const f = await armed(store);
    f.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "watch") await working.promise;
    });
    const saving = runnerGate();
    when((key) => (key.startsWith(WAKE_PREFIX) ? saving.promise : undefined));
    await vi.advanceTimersByTimeAsync(60_000);
    f.emit({ events: [deploy("holds-interest")] });
    when(undefined);
    saving.resolve();
    await vi.waitFor(() =>
      expect(f.run.mock.calls[0]?.[0].trigger.type).toBe("watch"),
    );
    await expect(states(store)).resolves.toEqual(["prepared"]);
    await f.service.save(bot, {
      attention: { "watch/tick": timer({ max_occurrences: 1 }) },
    });
    working.resolve();
    await vi.waitFor(() =>
      expect(f.run.mock.calls[1]?.[0].trigger).toMatchObject({
        type: "timer",
        spent: true,
      }),
    );
    await expect(states(store)).resolves.toEqual(["completed"]);
    await f.ctx.fiber.dispose();
  });

  it("keeps timer dedup until its count is saved and resumes interrupted pruning", async () => {
    const storage = memoryStorage();
    const first = await armed(storage);
    const key = `buzz.agent.v1:${bot}`;
    const uncounted = storage.get(key);
    if (!uncounted) throw new Error("Expected a saved timer");
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(states(storage)).resolves.toEqual(["completed"]);
    const counted = storage.get(key);
    if (!counted || counted === uncounted)
      throw new Error("Expected the durable count");
    await first.ctx.fiber.dispose();
    await storage.set(key, uncounted);

    const now = Date.now() + 8 * 24 * 60 * 60 * 1000;
    const { store, when } = gated(storage);
    const ledger = new WakeLedger(store);
    await ledger.load(bot);
    await ledger.prune(bot, now);
    await expect(states(storage)).resolves.toEqual(["completed"]);
    await storage.set(key, counted);
    when((part) => {
      if (part.endsWith(".outcome")) throw new Error("Cleanup stopped");
    });
    await expect(ledger.prune(bot, now)).rejects.toThrow("Cleanup stopped");
    const saved = crashed(storage);
    const restarted = new WakeLedger(saved);
    const [entry] = await restarted.load(bot);
    expect(entry?.tombstone).toMatchObject({
      terminal: "completed",
      timer: { occurrence: { slug: "watch/tick", n: 1 } },
    });
    await restarted.prune(bot, now);
    await compactedTimers(saved);
  });

  it("admits new turns while an old timer occurrence is being archived", async () => {
    const first = await armed(memoryStorage());
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(states(first.storage)).resolves.toEqual(["completed"]);
    const [entry] = await new WakeLedger(first.storage).load(bot);
    if (!entry) throw new Error("Expected an archived timer");
    const { store, when } = gated(crashed(first.storage));
    await first.ctx.fiber.dispose();
    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1_000);
    const archiving = runnerGate();
    const release = runnerGate();
    when((key) => {
      if (key !== `${WAKE_PREFIX}${bot}:${entry.id}`) return;
      archiving.resolve();
      return release.promise;
    });
    const second = await setup({ storage: store, identities: [echo] });
    await archiving.promise;
    try {
      await second.plugin.agents.wake(bot, { channel, text: "New work" });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        second.run.mock.calls.some(([d]) => d.trigger.type === "plugin"),
      ).toBe(true);
    } finally {
      release.resolve();
      await second.ctx.fiber.dispose();
    }
  });

  it("recovers an occurrence behind watch work that fills its Interest, once", async () => {
    const { store, base, when } = gated();
    const first = await armed(store);
    when((key) =>
      key.startsWith("buzz.agent.v1:") || key.endsWith(".claim")
        ? new Promise(() => {})
        : undefined,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(states(base)).resolves.toEqual(["prepared"]);
    const storage = crashed(base);
    await first.ctx.fiber.dispose();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const restarted = gated(storage);
    const holding = runnerGate();
    restarted.when((key) =>
      key.endsWith(".claim") ? holding.promise : undefined,
    );
    const second = await setup({
      storage: restarted.store,
      identities: [echo],
    });
    // Watch work fills its Interest while this copy takes the agent back.
    second.emit({
      events: Array.from({ length: 8 }, (_, i) => deploy(`busy${i}`)),
    });
    restarted.when(undefined);
    holding.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    const timers = () =>
      second.run.mock.calls.filter(([{ trigger }]) => trigger.type === "timer");
    await vi.waitFor(() => expect(timers()).toHaveLength(1));
    expect(second.run.mock.calls.map(([{ trigger }]) => trigger.type)).toEqual([
      ...Array(8).fill("watch"),
      "timer",
    ]);
    await expect(states(storage)).resolves.not.toContain("prepared");
    expect(second.service.find(bot)?.timers["watch/tick"]).toMatchObject({
      used: 1,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(timers()).toHaveLength(1);
    await second.ctx.fiber.dispose();
  });

  it("keeps a moved timer queued until its new Interest is free", async () => {
    const { store, when } = gated();
    const f = await armed(store);
    await f.service.save(bot, {
      attention: {
        "interest/release": { type: "interest", instructions: "Release" },
        "watch/release": {
          type: "event",
          interest_id: "release",
          enabled: true,
          since: 1,
          channels: [channel],
          kinds: [9],
          tags: { t: ["release"] },
        },
      },
    });
    const original = runnerGate();
    const destination = runnerGate();
    f.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "watch")
        await (trigger.watch.interest_id === "release" ? destination : original)
          .promise;
    });
    const saving = runnerGate();
    when((key) => (key.startsWith(WAKE_PREFIX) ? saving.promise : undefined));
    await vi.advanceTimersByTimeAsync(60_000);
    f.emit({
      events: [
        deploy("change-of-interest"),
        event("release-in-progress", {
          tags: [
            ["h", channel],
            ["t", "release"],
          ],
        }),
      ],
    });
    when(undefined);
    saving.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.run.mock.calls.map(([d]) => d.trigger.type)).toEqual([
      "watch",
      "watch",
    ]);
    await expect(states(store)).resolves.toEqual(["prepared"]);

    await f.service.save(bot, {
      attention: { "watch/tick": timer({ interest_id: "release" }) },
    });
    original.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.run.mock.calls.map(([d]) => d.trigger.type)).toEqual([
      "watch",
      "watch",
    ]);

    destination.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    const timers = f.run.mock.calls.filter(([d]) => d.trigger.type === "timer");
    expect(timers).toHaveLength(1);
    expect(timers[0]?.[0].trigger).toMatchObject({
      timer: { interest_id: "release" },
      interest: { instructions: "Release" },
    });
    await f.ctx.fiber.dispose();
  });

  it.each([true, false])(
    "recovers one overdue timer occurrence unless it expired (%s)",
    async (expired) => {
      const { store, base, when } = gated();
      const first = await armed(store);
      if (expired) {
        await first.service.save(bot, {
          attention: { "watch/tick": timer({ expires_at: 1_070 }) },
        });
      }
      const hold = new Promise<void>(() => {});
      when((key) => (key.endsWith(".claim") ? hold : undefined));
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(states(base)).resolves.toEqual(["prepared"]);
      const storage = crashed(base);
      await first.ctx.fiber.dispose();
      vi.setSystemTime(1_240_000);

      const second = await setup({ storage, identities: [echo] });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(states(storage)).resolves.toEqual([
        expired ? "cancelled" : "completed",
      ]);
      expect(second.run).toHaveBeenCalledTimes(expired ? 0 : 1);
      if (!expired) {
        expect(second.service.find(bot)?.timers["watch/tick"]).toMatchObject({
          used: 1,
          nextDue: 1_300,
        });
      }
      await second.ctx.fiber.dispose();
    },
  );

  it("keeps a completed reminder complete across a restart", async () => {
    const first = await setup({ storage: memoryStorage(), identities: [echo] });
    await first.service.save(bot, {
      attention: { "watch/tick": timer({ max_occurrences: 1 }) },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.run).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(first.service.find(bot)?.attention["watch/tick"]).toBeUndefined(),
    );
    const storage = crashed(first.storage);
    await first.ctx.fiber.dispose();
    const second = await setup({ storage, identities: [echo] });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(second.run).not.toHaveBeenCalled();
    await expect(states(storage)).resolves.toEqual(["completed"]);
    await second.ctx.fiber.dispose();
  });

  it("runs a restarted timer's occurrence at the same armed_at and count as a new one", async () => {
    const f = await armed(memoryStorage());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.run).toHaveBeenCalledOnce();
    await f.service.save(bot, {
      attention: { "watch/tick": timer() },
      restart: ["watch/tick"],
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.run).toHaveBeenCalledTimes(2);
    await expect(states(f.storage)).resolves.toEqual([
      "completed",
      "completed",
    ]);
    await f.ctx.fiber.dispose();
  });

  it.each([
    ["the cancel wins", false, 0],
    ["the dispatch wins", true, 1],
  ] as const)(
    "settles a disable racing the final dispatch: when %s",
    async (_name, markFirst, transports) => {
      let release = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      const sent: string[] = [];
      const f = await armed(memoryStorage(), receipted(gate, sent, markFirst));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.run).toHaveBeenCalledOnce();
      await f.service.save(bot, {
        attention: { "watch/tick": timer({ enabled: false }) },
      });
      release();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(sent).toHaveLength(transports);
      expect(f.run).toHaveBeenCalledOnce();
      await expect(states(f.storage)).resolves.toEqual([
        markFirst ? "completed" : "cancelled",
      ]);
      await f.ctx.fiber.dispose();
    },
  );

  it.each([
    ["a disable", { enabled: false }, ["check in"]],
    ["an edit", { prompt: "check again" }, ["check in"]],
  ] as const)(
    "leaves a waiting occurrence as it was when %s of its timer can't be saved",
    async (_name, change, expected) => {
      let release = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      const sent: string[] = [];
      const { store, base, when } = gated();
      const f = await armed(store, receipted(gate, sent));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.run).toHaveBeenCalledOnce();
      when((key) => {
        if (key.startsWith("buzz.agent.v1:")) throw new Error("Disk full");
      });
      await expect(
        f.service.save(bot, { attention: { "watch/tick": timer(change) } }),
      ).rejects.toThrow("Disk full");
      when(undefined);
      await expect(states(base)).resolves.toEqual(["prepared"]);
      expect(f.service.find(bot)?.attention["watch/tick"]?.value).toEqual(
        timer(),
      );
      release();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toEqual(expected);
      await expect(states(base)).resolves.toEqual(["completed"]);
      await f.ctx.fiber.dispose();
    },
  );

  it("keeps an occurrence void after disabling and reenabling a timer whose cancel could not be saved", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sent: string[] = [];
    const { store, base, when } = gated();
    const f = await armed(store, receipted(gate, sent));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.run).toHaveBeenCalledOnce();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let failed = 0;
    when((key) => {
      if (key.startsWith(WAKE_PREFIX) && !failed++)
        throw new Error("Disk full");
    });
    await f.service.save(bot, {
      attention: { "watch/tick": timer({ enabled: false }) },
    });
    expect(failed).toBe(1);
    await expect(states(base)).resolves.toEqual(["prepared"]);
    await f.service.save(bot, { attention: { "watch/tick": timer() } });
    release();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toEqual([]);
    expect(f.run).toHaveBeenCalledOnce();
    await expect(states(base)).resolves.not.toContain("completed");
    await f.ctx.fiber.dispose();
  });

  it("does not send an occurrence whose timer's disable is saving as it hands over", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sent: string[] = [];
    const base = memoryStorage();
    const written = runnerGate();
    let holding = false;
    const store: AgentStore = {
      ...base,
      set: async (key, value) => {
        await base.set(key, value);
        if (holding && key.startsWith("buzz.agent.v1:")) await written.promise;
      },
    };
    const f = await armed(store, receipted(gate, sent));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.run).toHaveBeenCalledOnce();
    holding = true;
    const saving = f.service.save(bot, {
      attention: { "watch/tick": timer({ enabled: false }) },
    });
    await vi.advanceTimersByTimeAsync(0);
    // The disable is written but its save has not returned.
    release();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toEqual([]);
    written.resolve();
    await saving;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sent).toEqual([]);
    expect(f.run).toHaveBeenCalledOnce();
    await expect(states(base)).resolves.toEqual(["cancelled"]);
    await f.ctx.fiber.dispose();
  });

  it.each([
    ["re-enabled", timer()],
    ["rearmed", timer({ armed_at: 2_000 })],
  ] as const)(
    "never sends a waiting occurrence cancelled while its Interest was full, once its timer is %s",
    async (_name, after) => {
      const { store, when } = gated();
      const f = await armed(store);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const busy = runnerGate();
      f.run.mockImplementation(async (d: Delivery<Config>) => {
        if (d.trigger.type === "watch") await busy.promise;
      });
      const saving = runnerGate();
      when((key) => (key.startsWith(WAKE_PREFIX) ? saving.promise : undefined));
      await vi.advanceTimersByTimeAsync(60_000);
      // While the occurrence is being saved, one watch turn starts and eight
      // wait, filling its Interest.
      f.emit({
        events: Array.from({ length: 9 }, (_, i) => deploy(`full${i}`)),
      });
      when(undefined);
      saving.resolve();
      await vi.advanceTimersByTimeAsync(1_000);
      const timers = () =>
        f.run.mock.calls.filter(([{ trigger }]) => trigger.type === "timer");
      expect(timers()).toHaveLength(0);
      await expect(states(f.storage)).resolves.toEqual(["prepared"]);
      await f.service.save(bot, {
        attention: { "watch/tick": timer({ enabled: false }) },
      });
      await expect(states(f.storage)).resolves.toEqual(["cancelled"]);
      await f.service.save(bot, { attention: { "watch/tick": after } });
      busy.resolve();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(timers()).toHaveLength(0);
      await expect(states(f.storage)).resolves.toEqual(["cancelled"]);
      await f.ctx.fiber.dispose();
    },
  );

  it("sends an occurrence edited before its handoff as edited, once, counting it once", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sent: string[] = [];
    const f = await armed(memoryStorage(), receipted(gate, sent));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.run).toHaveBeenCalledOnce();
    await f.service.save(bot, {
      attention: { "watch/tick": timer({ prompt: "check again" }) },
    });
    release();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toEqual(["check again"]);
    expect(f.service.find(bot)?.timers["watch/tick"]).toMatchObject({
      used: 1,
    });
    await expect(states(f.storage)).resolves.toEqual(["completed"]);
    await f.ctx.fiber.dispose();
  });
});
