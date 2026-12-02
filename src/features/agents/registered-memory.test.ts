import { describe, expect, it } from "vitest";
import { fakeMemoryRelay, memoryStorage, sharedFiles } from "./test-fakes";
import {
  claimMemoryNamespace,
  clearRegisteredMemory,
  pluginMemoryUnresolved,
  registeredClaims,
  type MemoryCleanup,
} from "./registered-memory";
import type { AgentStore } from "./store";

describe("claimMemoryNamespace", () => {
  it("gives each plugin the namespace its own id names", async () => {
    const store: AgentStore = memoryStorage();
    expect(await claimMemoryNamespace(store, "ngoodger.private-tables")).toBe(
      "mem/ngoodger_private-tables",
    );
    expect(await claimMemoryNamespace(store, "ngoodger.private-tables")).toBe(
      "mem/ngoodger_private-tables",
    );
    expect(await claimMemoryNamespace(store, "ngoodger-private.tables")).toBe(
      "mem/ngoodger-private_tables",
    );
    for (const bad of ["x".repeat(65), "a_b", "A.b", "a..b", "1a"])
      await expect(claimMemoryNamespace(store, bad)).rejects.toThrow(
        "has no memory namespace",
      );
    expect(await registeredClaims(store)).toEqual([
      {
        namespace: "mem/ngoodger-private_tables",
        plugin: "ngoodger-private.tables",
      },
      {
        namespace: "mem/ngoodger_private-tables",
        plugin: "ngoodger.private-tables",
      },
    ]);
  });

  it("counts another program's saved claims, and none its plugin id doesn't name", async () => {
    const { disk, open } = sharedFiles();
    const other = open();
    const here = open();
    await claimMemoryNamespace(other, "ngoodger.private-tables");
    disk.set(
      "buzz.agents.registered-memory.v1:mem/tables",
      "ngoodger.private-tables",
    );
    disk.set("buzz.agents.registered-memory.v1:mem/tasks", "someone.else");
    disk.set("buzz.agents.registered-memory.v1:mem/a_b", "a_b");
    expect(here.keys()).toEqual([]);
    expect(await registeredClaims(here)).toEqual([
      {
        namespace: "mem/ngoodger_private-tables",
        plugin: "ngoodger.private-tables",
      },
    ]);
  });
});

it("refuses a claim another program saved for a different owner", async () => {
  const { disk, open } = sharedFiles({
    "buzz.agents.registered-memory.v1:mem/ngoodger_private-tables": "forged",
  });
  await expect(
    claimMemoryNamespace(open(), "ngoodger.private-tables"),
  ).rejects.toThrow("is claimed by another plugin");
  expect(
    disk.get("buzz.agents.registered-memory.v1:mem/ngoodger_private-tables"),
  ).toBe("forged");
});

const PLUGIN = "ngoodger.private-tables";
const NS = "mem/ngoodger_private-tables";
const claims = [{ namespace: NS, plugin: PLUGIN }];
const signal = () => new AbortController().signal;

type Fixture = ReturnType<typeof fixture>;
function fixture(
  options: {
    lands?: boolean;
    reply?: boolean;
    crash?: boolean;
    beforeLanding?: () => void;
    afterFirstList?: (relay: ReturnType<typeof fakeMemoryRelay>) => void;
  } = {},
) {
  const relay = fakeMemoryRelay();
  let lists = 0;
  const behaviour = { ...options };
  const cleanup: MemoryCleanup = {
    claims,
    journal: async () => [...relay.journal],
    list: async () => {
      const listing = relay.listing();
      if (!lists++) behaviour.afterFirstList?.(relay);
      return listing;
    },
    tombstone: async (slug, head, after) =>
      relay.tombstone(slug, head, after, behaviour),
  };
  return { relay, cleanup, behaviour };
}
const run = (f: Fixture) => clearRegisteredMemory(f.cleanup, signal());
const live = (f: Fixture) => [...f.relay.heads].filter(([, h]) => h.body);

describe("clearRegisteredMemory", () => {
  it("deletes nothing from a partial listing", async () => {
    const f = fixture();
    f.relay.write(`${NS}/a/0`, "x", 10, "accepted", PLUGIN);
    await expect(
      clearRegisteredMemory(
        {
          ...f.cleanup,
          list: async () => ({ ...f.relay.listing(), partial: true }),
        },
        signal(),
      ),
    ).rejects.toThrow("could not be listed completely");
    expect(f.relay.sent).toEqual([]);
    expect(live(f)).toHaveLength(1);
  });

  it("deletes each plugin write by its exact revision, newer than every write at the slug", async () => {
    const f = fixture();
    f.relay.write(`${NS}/a/0`, "one", 10, "accepted", PLUGIN);
    f.relay.write(`${NS}/a/0`, "two", 12, "accepted", PLUGIN);
    f.relay.write(`${NS}/b/0`, "other", 5, "accepted", PLUGIN);
    f.relay.write("mem/elsewhere/0", "mine", 5, "accepted");
    await run(f);
    expect(live(f).map(([slug]) => slug)).toEqual(["mem/elsewhere/0"]);
    expect(f.relay.heads.get(`${NS}/a/0`)?.at).toBe(13);
    expect(f.relay.sent).toHaveLength(2);
  });

  it("(a) keeps a legacy row, and the key, when the managed write with its body was refused", async () => {
    const f = fixture();
    f.relay.deleteAt(`${NS}/x`, 1);
    f.relay.heads.set(`${NS}/legacy/x`, { id: "L", at: 9, body: "{}" });
    f.relay.write(`${NS}/legacy/x`, "{}", 20, "refused", PLUGIN);
    f.relay.write(`${NS}/projects/0`, "{}", 10, "accepted", PLUGIN);
    await expect(run(f)).rejects.toThrow(
      "1 plugin memory entries (mem/ngoodger_private-tables/legacy/x) weren't written by their plugin's tools",
    );
    expect(f.relay.sent).toEqual([]);
    expect(f.relay.heads.get(`${NS}/legacy/x`)?.id).toBe("L");
    expect(f.relay.heads.get(`${NS}/projects/0`)?.body).toBe("{}");
  });

  it("keeps an entry another plugin or no plugin's tool wrote, whatever the journal names", async () => {
    const f = fixture();
    f.relay.write(`${NS}/a/0`, "x", 10, "accepted", "someone.else");
    f.relay.write(`${NS}/b/0`, "x", 10, "accepted");
    await expect(run(f)).rejects.toThrow("2 plugin memory entries");
    expect(f.relay.sent).toEqual([]);
  });

  it("(b) keeps the key while a write may still land, and a retried Delete deletes it once it does", async () => {
    const f = fixture({
      afterFirstList: (relay) => relay.land("w1"),
    });
    f.relay.write(`${NS}/a/0`, "x", 10, "late", PLUGIN);
    // Landing after the first read leaves the entry the deletion didn't read.
    await expect(run(f)).rejects.toThrow("changed while it was being deleted");
    expect(f.relay.sent).toEqual([]);
    expect(live(f)).toHaveLength(1);
    await run(f);
    expect(live(f)).toEqual([]);
  });

  describe("(c) a tombstone whose receipt is lost, with a write accepted late", () => {
    it("lands first: the write that follows is older and never shows", async () => {
      const f = fixture({ reply: false });
      const write = f.relay.write(`${NS}/a/0`, "x", 10, "late", PLUGIN);
      await expect(run(f)).rejects.toThrow("unconfirmed");
      f.relay.land(write);
      expect(live(f)).toEqual([]);
      f.behaviour.reply = true;
      await run(f);
      expect(f.relay.sent).toHaveLength(1);
    });

    it("lands after the write: a newer deletion covers it", async () => {
      const f = fixture({ reply: false });
      const write = f.relay.write(`${NS}/a/0`, "x", 10, "late", PLUGIN);
      f.behaviour.beforeLanding = () => f.relay.land(write);
      await expect(run(f)).rejects.toThrow("unconfirmed");
      expect(f.relay.heads.get(`${NS}/a/0`)?.body).toBeNull();
      Object.assign(f.behaviour, { reply: true, beforeLanding: undefined });
      await run(f);
      expect(f.relay.sent).toHaveLength(1);
    });

    it("never lands: the same event is sent again once the write shows", async () => {
      const f = fixture({ lands: false, reply: false });
      const write = f.relay.write(`${NS}/a/0`, "x", 10, "late", PLUGIN);
      await expect(run(f)).rejects.toThrow("unconfirmed");
      f.relay.land(write);
      Object.assign(f.behaviour, { lands: true, reply: true });
      await run(f);
      expect(f.relay.sent).toHaveLength(2);
      expect(new Set(f.relay.sent).size).toBe(1);
      expect(live(f)).toEqual([]);
    });

    it("a deletion no newer than the write does not settle it", async () => {
      const f = fixture();
      f.relay.write(`${NS}/a/0`, "x", 10, "late", PLUGIN);
      f.relay.deleteAt(`${NS}/a/0`, 10);
      expect(
        pluginMemoryUnresolved(claims, f.relay.journal, f.relay.listing()),
      ).toBe(1);
      await run(f);
      expect(f.relay.sent).toHaveLength(1);
      expect(f.relay.heads.get(`${NS}/a/0`)?.at).toBe(11);
      f.relay.heads.set(`${NS}/a/0`, { id: "x", at: 12, body: null });
      expect(
        pluginMemoryUnresolved(claims, f.relay.journal, f.relay.listing()),
      ).toBe(0);
    });
  });

  describe("a crash after a write was journaled, before it was sent", () => {
    it("(a) publishes a barrier tombstone, resent as it was if the app stops before sending it", async () => {
      const f = fixture({ crash: true });
      f.relay.write(`${NS}/a/0`, "x", 10, "crash", PLUGIN);
      await expect(run(f)).rejects.toThrow("stopped before sending");
      const [signed] = f.relay.journal.filter((w) => w.kind === "tombstone");
      expect(f.relay.sent).toEqual([]);
      f.behaviour.crash = false;
      await run(f);
      expect(f.relay.sent).toEqual([signed?.eventId]);
      expect(
        f.relay.journal.filter((w) => w.kind === "tombstone"),
      ).toHaveLength(1);
    });

    it("(b) sends no tombstone where a write nothing claimed may still land, and shows it once it does", async () => {
      const f = fixture();
      f.relay.write(`${NS}/a/0`, "x", 10, "crash", PLUGIN);
      const before = f.relay.write(`${NS}/a/0`, "legacy", 11, "late");
      await expect(run(f)).rejects.toThrow(
        "1 memory writes in plugin memory (mem/ngoodger_private-tables/a/0) have no known outcome",
      );
      expect(f.relay.sent).toEqual([]);
      f.relay.land(before);
      await expect(run(f)).rejects.toThrow(
        "weren't written by their plugin's tools",
      );
      expect(f.relay.sent).toEqual([]);
      expect(f.relay.heads.get(`${NS}/a/0`)?.body).toBe("legacy");
    });

    it("sends no tombstone for a write admitted before the claim, even with nothing listed", async () => {
      const f = fixture();
      f.relay.write(`${NS}/a/0`, "x", 10, "lost");
      await expect(run(f)).rejects.toThrow("no known outcome");
      expect(f.relay.sent).toEqual([]);
    });

    it("a deletion newer than a write nothing claimed settles it, as it can no longer land", async () => {
      const f = fixture();
      f.relay.write(`${NS}/a/0`, "x", 10, "lost");
      f.relay.deleteAt(`${NS}/a/0`, 11);
      await run(f);
      expect(f.relay.sent).toEqual([]);
    });
  });
});
