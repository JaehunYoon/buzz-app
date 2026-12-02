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
    for (const bad of ["x".repeat(65), "a_b", "A.b", "a..b", "1a"])
      await expect(claimMemoryNamespace(store, bad)).rejects.toThrow(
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
    disk.set("buzz.agents.registered-memory.v1:mem/a_b", "a_b");
    expect(here.keys()).toEqual([]);
    expect(await registeredNamespaces(here)).toEqual([
      "mem/ngoodger_private-tables",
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
