import { describe, expect, it } from "vitest";
import { resolveBindings, type BindingRow, type KeyBinding } from "./bindings";

const goTo: KeyBinding = { key: "d", mod: true };
const focus: KeyBinding = { key: "l", mod: true };
const home: KeyBinding = { key: "h", mod: true };
const other: KeyBinding = { key: "p", mod: true };
const resolve = (rows: BindingRow[], saved: Record<string, unknown>) =>
  resolveBindings(rows, (key) => saved[key] as never);

describe("resolveBindings", () => {
  it("leaves a default someone assigned to another action to that action", () => {
    // A new action's default Ctrl+D that a saved shortcut already uses stays
    // with the saved one, and the new one is unbound.
    const resolved = resolve(
      [
        { key: "go-to-plugins", defaults: [goTo], yields: true },
        { key: "focus-composer", defaults: [focus] },
      ],
      { "focus-composer": [goTo] },
    );
    expect(resolved.get("focus-composer")).toEqual({ effective: [goTo] });
    expect(resolved.get("go-to-plugins")).toEqual({ effective: [] });
  });

  it("a reset host action gets its default back even when a plugin action saved it", () => {
    // Rebind Search, give its freed chord to a plugin action, then reset
    // Search: Search answers to its default again, listed as shared.
    const resolved = resolve(
      [
        { key: "search", defaults: [focus] },
        { key: "go-to-plugins", defaults: [goTo], yields: true },
        { key: "plugin/action", defaults: [other] },
      ],
      { "plugin/action": [focus] },
    );
    expect(resolved.get("search")).toEqual({ effective: [focus] });
    expect(resolved.get("plugin/action")).toEqual({ effective: [focus] });
    expect(resolved.get("go-to-plugins")).toEqual({ effective: [goTo] });
  });

  it("lists a plugin default someone assigned elsewhere as shared, for them to settle", () => {
    const resolved = resolve(
      [
        { key: "saved", defaults: [focus] },
        { key: "plugin/action", defaults: [home] },
      ],
      { saved: [home] },
    );
    expect(resolved.get("plugin/action")).toEqual({ effective: [home] });
    expect(resolved.get("saved")).toEqual({ effective: [home] });
  });

  it("keeps the free aliases of a default when another action holds one", () => {
    const resolved = resolve(
      [
        { key: "search", defaults: [focus, home], yields: true },
        { key: "b", defaults: [other] },
      ],
      { b: [home] },
    );
    expect(resolved.get("search")).toEqual({ effective: [focus] });
  });

  it("a field-local override and a global default never take each other's chord", () => {
    const resolved = resolve(
      [
        { key: "global", defaults: [focus], yields: true },
        { key: "field", defaults: [home], local: true },
      ],
      { field: [focus] },
    );
    expect(resolved.get("global")).toEqual({ effective: [focus] });
    expect(resolved.get("field")).toEqual({ effective: [focus] });
  });

  it("gives a row with no override its defaults", () => {
    const resolved = resolve([{ key: "a", defaults: [focus, home] }], {});
    expect(resolved.get("a")).toEqual({ effective: [focus, home] });
  });

  it("applies an override, even over another row's default", () => {
    const resolved = resolve(
      [
        { key: "a", defaults: [focus] },
        { key: "b", defaults: [home] },
      ],
      { a: [other], b: [focus] },
    );
    expect(resolved.get("a")).toEqual({ effective: [other] });
    expect(resolved.get("b")).toEqual({ effective: [focus] });
  });

  it.each([
    ["a bare binding", { key: "d", mod: true }],
    ["an empty list", []],
    ["a string", "⌘D"],
    ["a list with a malformed binding", [{ key: 5 }]],
    ["null", null],
  ])("gives a row whose override is %s its defaults", (_name, saved) => {
    const resolved = resolve([{ key: "a", defaults: [focus] }], { a: saved });
    expect(resolved.get("a")).toEqual({ effective: [focus] });
  });

  it("never mutates the saved overrides or the rows", () => {
    const saved = { a: [goTo] };
    const rows: BindingRow[] = [{ key: "a", defaults: [focus] }];
    const before = JSON.stringify({ saved, rows });
    resolve(rows, saved);
    expect(JSON.stringify({ saved, rows })).toBe(before);
  });
});
