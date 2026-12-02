import { describe, expect, it, vi } from "vitest";
import { memoryStorage } from "./test-fakes";
import {
  clearRegisteredMemory,
  registerMemoryNamespace,
  registeredNamespaces,
} from "./registered-memory";
import type { AgentStore } from "./store";

const entry = (slug: string) => ({
  slug,
  body: "{}",
  eventId: slug,
  createdAt: 1,
});

describe("registerMemoryNamespace", () => {
  it("keeps a namespace for the first plugin that declares it", async () => {
    const store: AgentStore = memoryStorage();
    await registerMemoryNamespace(
      store,
      "ngoodger.private-tables",
      "mem/tables",
    );
    await registerMemoryNamespace(
      store,
      "ngoodger.private-tables",
      "mem/tables",
    );
    await expect(
      registerMemoryNamespace(store, "someone.else", "mem/tables"),
    ).rejects.toThrow("mem/tables belongs to another plugin");
    await expect(registerMemoryNamespace(store, "x", "core")).rejects.toThrow();
    await expect(
      registerMemoryNamespace(store, "x", "mem/a/b"),
    ).rejects.toThrow();
    expect(registeredNamespaces(store)).toEqual(["mem/tables"]);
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
