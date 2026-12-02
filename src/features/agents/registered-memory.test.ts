import { describe, expect, it, vi } from "vitest";
import { memoryStorage, sharedFiles } from "./test-fakes";
import {
  claimMemoryNamespace,
  clearRegisteredMemory,
  registeredNamespaces,
} from "./registered-memory";
import type { AgentStore } from "./store";

const entry = (slug: string) => ({
  slug,
  body: "{}",
  eventId: slug,
  createdAt: 1,
});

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
    await expect(claimMemoryNamespace(store, "x".repeat(65))).rejects.toThrow(
      "has no memory namespace",
    );
    expect(await registeredNamespaces(store)).toEqual([
      "mem/ngoodger-private_tables",
      "mem/ngoodger_private-tables",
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
    expect(here.keys()).toEqual([]);
    expect(await registeredNamespaces(here)).toEqual([
      "mem/ngoodger_private-tables",
    ]);
  });
});

describe("clearRegisteredMemory", () => {
  it("deletes nothing from a partial listing", async () => {
    const remove = vi.fn(async () => {});
    await expect(
      clearRegisteredMemory(
        {
          namespaces: ["mem/tables"],
          list: async () => ({
            entries: [entry("mem/tables/a/0")],
            partial: true,
          }),
          remove,
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("could not be listed completely");
    expect(remove).not.toHaveBeenCalled();
  });

  it("fails while an entry survives its deletion", async () => {
    await expect(
      clearRegisteredMemory(
        {
          namespaces: ["mem/tables"],
          list: async () => ({
            entries: [entry("mem/tables/a/0"), entry("mem/tablesque/0")],
            partial: false,
          }),
          remove: async () => {},
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("1 plugin memory entries were not deleted");
  });
});
