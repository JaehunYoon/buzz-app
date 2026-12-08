// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useEffect, useState, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Communities } from "../../features/communities/service";
import type { RegisteredPage } from "../../features/pages/service";
import { createShortcutBindings } from "../../features/shortcuts/preferences";
import { ShortcutsService } from "../../features/shortcuts/service";
import { BESTIE_PAGE, BestieConversationContext } from "./bestie-context";
import { PageNavigation } from "./PageNavigation";
import {
  PLUGIN_KEYS_HINT,
  PLUGIN_KEYS_HINT_ID,
  usePluginKeys,
} from "./PluginKeys";
import { GO_TO_PLUGINS } from "./plugins-shortcut";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  isTauri: () => false,
}));

const page = (key: string, title = key): RegisteredPage => {
  const [pluginId = key, id = key] = key.split("/");
  return {
    key,
    pluginId,
    id,
    title,
    revision: "1",
    primary: true,
    component: () => null,
  };
};
const BESTIE = page(BESTIE_PAGE, "Bestie");
const REMINDERS = page("buzz.reminders/reminders", "Reminders");
const WORKFLOWS = page("buzz.workflows/workflows", "Workflows");
const PREVIEWED: RegisteredPage = {
  ...page("example.previewed/previewed", "Previewed"),
  preview: () => null,
};
const many = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    page(`example.app${index}/app`, `App ${index + 1}`),
  );

function setup({
  pages = [BESTIE, REMINDERS, WORKFLOWS],
  desktop = true,
  platform = "Linux x86_64",
  hidden = false,
  collapsed = false,
  list = true,
  extra,
}: {
  pages?: readonly RegisteredPage[];
  desktop?: boolean;
  platform?: string;
  /** The sidebar starts hidden; ⌘D shows it. */
  hidden?: boolean;
  /** The Plugins card starts collapsed; ⌘D expands it. */
  collapsed?: boolean;
  /** The sidebar has a Plugins list; a contributed one can leave it out. */
  list?: boolean;
  extra?: ReactNode;
} = {}) {
  const ctx = new Context();
  contexts.push(ctx);
  ctx.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const bindings = createShortcutBindings(window);
  const shortcuts = new ShortcutsService(ctx, window, bindings);
  const client = { viewer: "viewer", selected: "community" as string | null };
  const relay = { session: {} as object };
  const relayListeners = new Set<() => void>();
  const listeners = new Set<() => void>();
  const communities = {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // Snapshots are immutable, as the service's are.
    snapshot: () => ({ ...client }),
    relay: {
      subscribe: (listener: () => void) => {
        relayListeners.add(listener);
        return () => relayListeners.delete(listener);
      },
      snapshot: () => ({ ...relay }),
    },
  } as unknown as Communities;
  // The shell opens the page; the row then puts focus in the main content.
  const onSelect = vi.fn((_key: string) => {});
  const reveal = vi.fn(() => {
    setShown(true);
    return () => setShown(false);
  });
  const allPlugins = vi.fn();
  let setShown: (shown: boolean) => void = () => {};
  function Harness() {
    const [shown, show] = useState(!hidden);
    setShown = show;
    // The sidebar is keyed by community, so a switch renders a new list, and
    // each community keeps its own card open or collapsed.
    const [community, setCommunity] = useState(client.selected);
    useEffect(
      () => communities.subscribe(() => setCommunity(client.selected)),
      [],
    );
    const [openFor, setOpenFor] = useState<Record<string, boolean>>({});
    const open = openFor[community ?? ""] ?? !collapsed;
    const pluginKeys = usePluginKeys({
      shortcuts,
      communities,
      pages,
      reveal,
      desktop,
      platform,
    });
    return (
      <>
        <input aria-label="Draft" />
        <div data-testid="sidebar" hidden={!shown}>
          {/* The card header controls the region holding the list. */}
          <button
            type="button"
            aria-controls="plugins-card"
            onClick={() =>
              setOpenFor((was) => ({ ...was, [community ?? ""]: !open }))
            }
          >
            Plugins
          </button>
          <div id="plugins-card" hidden={!open} key={community}>
            {list && (
              <nav aria-label="Pages" className="shell-pages">
                {/* The DM's unread badge needs a real session; the keys don't. */}
                <BestieConversationContext value={undefined}>
                  <PageNavigation
                    pages={pages}
                    selected=""
                    onSelect={onSelect}
                    previews
                    pluginKeys={pluginKeys}
                  />
                </BestieConversationContext>
                <button
                  type="button"
                  className="navigation-item"
                  onClick={allPlugins}
                >
                  All plugins
                </button>
                {pluginKeys.active && (
                  <span id={PLUGIN_KEYS_HINT_ID} hidden>
                    {PLUGIN_KEYS_HINT}
                  </span>
                )}
              </nav>
            )}
          </div>
        </div>
        <main id="main-content" tabIndex={-1} />
        {extra}
      </>
    );
  }
  const { unmount } = render(<Harness />);
  const row = (name: string) => screen.getByRole("button", { name });
  const draft = screen.getByRole("textbox", { name: "Draft" });
  return {
    shortcuts,
    bindings,
    client,
    hideSidebar: () =>
      act(() => {
        window.dispatchEvent(new PointerEvent("pointerdown"));
        setShown(false);
      }),
    replaceSession: () =>
      act(() => {
        relay.session = {};
        for (const listener of relayListeners) listener();
      }),
    switchCommunity: () =>
      act(() => {
        client.selected = "other";
        for (const listener of listeners) listener();
      }),
    onSelect,
    reveal,
    allPlugins,
    row,
    draft,
    unmount,
    main: () => document.getElementById("main-content"),
  };
}

/** Ctrl+D off Apple, sent to the focused element as the dispatcher sees it. */
const ctrlD = (init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", {
    key: "d",
    code: "KeyD",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    (document.activeElement ?? document.body).dispatchEvent(event);
  });
  return event;
};
const press = (key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", {
    key,
    code: init.code ?? (key.length === 1 ? `Digit${key}` : key),
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    (document.activeElement ?? document.body).dispatchEvent(event);
  });
  return event;
};
const release = (key: string, code: string) => {
  const event = new KeyboardEvent("keyup", {
    key,
    code,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    (document.activeElement ?? document.body).dispatchEvent(event);
  });
  return event;
};
const numbers = () =>
  [...document.querySelectorAll(".shell-plugin-key")].map(
    (marker) => marker.textContent,
  );

const contexts: Context[] = [];
beforeEach(() => {
  // jsdom lays nothing out; a hidden element still reads as hidden.
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (
    this: Element,
  ) {
    return (this.closest("[hidden]") ? [] : [{}]) as unknown as DOMRectList;
  });
});
afterEach(async () => {
  cleanup();
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("⌘D focuses Bestie, numbers the first nine rows and describes the keys; nothing opens", () => {
  const { row, draft, onSelect } = setup({ pages: [BESTIE, ...many(9)] });
  draft.focus();
  expect(ctrlD().defaultPrevented).toBe(true);
  expect(row("Bestie")).toHaveFocus();
  expect(numbers()).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
  expect(row("Bestie")).toHaveAttribute("aria-keyshortcuts", "1");
  expect(row("App 8")).toHaveAttribute("aria-keyshortcuts", "9");
  // The tenth row is reached with the arrows only.
  expect(row("App 9")).not.toHaveAttribute("aria-keyshortcuts");
  expect(row("App 9")).not.toHaveAttribute("aria-describedby");
  expect(row("Bestie").getAttribute("aria-describedby")).toContain(
    PLUGIN_KEYS_HINT_ID,
  );
  expect(document.getElementById(PLUGIN_KEYS_HINT_ID)).toHaveTextContent(
    PLUGIN_KEYS_HINT,
  );
  expect(onSelect).not.toHaveBeenCalled();
});

it("without Bestie in the list, ⌘D starts on the first row", () => {
  const { row, draft } = setup({ pages: [REMINDERS, WORKFLOWS] });
  draft.focus();
  ctrlD();
  expect(row("Reminders")).toHaveFocus();
});

it("Up and Down move through every row, the All plugins row included, and wrap", () => {
  const { row, draft } = setup();
  draft.focus();
  ctrlD();
  press("ArrowDown");
  expect(row("Reminders")).toHaveFocus();
  press("ArrowDown");
  press("ArrowDown");
  expect(row("All plugins")).toHaveFocus();
  press("ArrowDown");
  expect(row("Bestie")).toHaveFocus();
  press("ArrowUp");
  expect(row("All plugins")).toHaveFocus();
  // Moving inside the list keeps the keys on.
  expect(numbers()).toHaveLength(3);
});

it("a digit opens the nth row, matched by its physical key", () => {
  const { draft, onSelect } = setup();
  draft.focus();
  ctrlD();
  // A non-US layout: the key is "#" but the physical key is Digit2.
  const event = press("#", { code: "Digit2" });
  expect(event.defaultPrevented).toBe(true);
  expect(onSelect).toHaveBeenCalledOnce();
  expect(onSelect).toHaveBeenCalledWith(REMINDERS.key);
  expect(numbers()).toEqual([]);
});

it("Return and a second ⌘D open the focused row once", () => {
  const { row, draft, onSelect } = setup();
  draft.focus();
  ctrlD();
  press("ArrowDown");
  press("Enter", { code: "Enter" });
  expect(onSelect).toHaveBeenCalledOnce();
  expect(onSelect).toHaveBeenCalledWith(REMINDERS.key);
  onSelect.mockClear();
  draft.focus();
  ctrlD();
  act(() => row("Workflows").focus());
  ctrlD();
  expect(onSelect).toHaveBeenCalledOnce();
  expect(onSelect).toHaveBeenCalledWith(WORKFLOWS.key);
});

it.each([
  ["⌘D", () => ctrlD()],
  ["Return", () => press("Enter", { code: "Enter" })],
  ["Space", () => press(" ", { code: "Space" })],
  ["its digit", () => press("1")],
])(
  "%s opens the row as its click does, once, with focus in the page",
  (_, open) => {
    const { draft, onSelect, main } = setup();
    draft.focus();
    ctrlD();
    open();
    expect(onSelect).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith(BESTIE_PAGE);
    expect(main()).toHaveFocus();
    expect(numbers()).toEqual([]);
  },
);

it("the first key or blur right after ⌘D already belongs to the keys", () => {
  const { draft, onSelect, main } = setup();
  draft.focus();
  // Both arrive before React commits the press.
  act(() => {
    ctrlD();
    press("Enter", { code: "Enter" });
  });
  expect(onSelect).toHaveBeenCalledOnce();
  expect(main()).toHaveFocus();

  draft.focus();
  act(() => {
    ctrlD();
    press("Escape", { code: "Escape" });
  });
  expect(draft).toHaveFocus();

  act(() => {
    ctrlD();
    window.dispatchEvent(new Event("blur"));
  });
  expect(numbers()).toEqual([]);
  // The rows' own keys are back.
  expect(press("1").defaultPrevented).toBe(false);
});

it("a second ⌘D on All plugins does what Return does there", () => {
  const { draft, onSelect, allPlugins, row } = setup();
  draft.focus();
  ctrlD();
  press("ArrowUp");
  expect(row("All plugins")).toHaveFocus();
  ctrlD();
  expect(allPlugins).toHaveBeenCalledOnce();
  expect(onSelect).not.toHaveBeenCalled();
  expect(numbers()).toEqual([]);
});

it("outside the keys a row's Return is its own", () => {
  const { row } = setup();
  act(() => row("Reminders").focus());
  expect(press("Enter", { code: "Enter" }).defaultPrevented).toBe(false);
});

it("Escape returns focus to where it was, or to the main content when that is gone", () => {
  const { row, draft, main } = setup();
  draft.focus();
  ctrlD();
  press("Escape", { code: "Escape" });
  expect(draft).toHaveFocus();
  expect(numbers()).toEqual([]);

  const field = document.createElement("input");
  document.body.append(field);
  field.focus();
  ctrlD();
  expect(row("Bestie")).toHaveFocus();
  field.remove();
  press("Escape", { code: "Escape" });
  expect(main()).toHaveFocus();
});

it("Escape does not return to a field in another community", () => {
  const { draft, client, main } = setup();
  draft.focus();
  ctrlD();
  client.selected = "other";
  press("Escape", { code: "Escape" });
  expect(main()).toHaveFocus();
});

it("the field Escape returns to gets neither its repeats nor its release", () => {
  const { draft } = setup();
  draft.focus();
  ctrlD();
  const heard = vi.fn();
  draft.addEventListener("keydown", heard);
  draft.addEventListener("keyup", heard);
  press("Escape", { code: "Escape" });
  expect(draft).toHaveFocus();
  expect(
    press("Escape", { code: "Escape", repeat: true }).defaultPrevented,
  ).toBe(true);
  expect(release("Escape", "Escape").defaultPrevented).toBe(true);
  expect(heard).not.toHaveBeenCalled();
  // Released: the field's next Escape is its own.
  press("Escape", { code: "Escape" });
  expect(heard).toHaveBeenCalledOnce();
});

it("a held ⌘D is one press: its repeats neither open the row nor leave the list", () => {
  const { row, draft, onSelect } = setup();
  draft.focus();
  ctrlD();
  for (let index = 0; index < 5; index += 1) ctrlD({ repeat: true });
  ctrlD({ repeat: true });
  expect(onSelect).not.toHaveBeenCalled();
  expect(row("Bestie")).toHaveFocus();
  expect(numbers()).toHaveLength(3);
});

it("a held digit or Return opens once; its repeats and release don't reach the row", () => {
  const { row, draft, onSelect } = setup();
  draft.focus();
  ctrlD();
  press("2");
  press("2", { repeat: true });
  press("2", { repeat: true });
  expect(onSelect).toHaveBeenCalledOnce();

  onSelect.mockClear();
  draft.focus();
  ctrlD();
  act(() => row("Reminders").focus());
  press("Enter", { code: "Enter" });
  const clicked = vi.fn();
  row("Reminders").addEventListener("keydown", clicked);
  row("Reminders").addEventListener("keyup", clicked);
  expect(press("Enter", { code: "Enter", repeat: true }).defaultPrevented).toBe(
    true,
  );
  expect(release("Enter", "Enter").defaultPrevented).toBe(true);
  expect(clicked).not.toHaveBeenCalled();
  expect(onSelect).toHaveBeenCalledOnce();
});

it("modified, composing and AltGraph keys fall through while the keys are on", () => {
  const { draft, onSelect } = setup();
  draft.focus();
  ctrlD();
  for (const init of [
    { metaKey: true },
    { altKey: true },
    { shiftKey: true },
    { isComposing: true },
    { keyCode: 229 },
  ])
    expect(press("2", init).defaultPrevented).toBe(false);
  const altGraph = new KeyboardEvent("keydown", {
    key: "2",
    code: "Digit2",
    bubbles: true,
    cancelable: true,
  });
  vi.spyOn(altGraph, "getModifierState").mockReturnValue(true);
  act(() => {
    document.activeElement?.dispatchEvent(altGraph);
  });
  expect(altGraph.defaultPrevented).toBe(false);
  expect(onSelect).not.toHaveBeenCalled();
  expect(numbers()).toHaveLength(3);
});

it("keypad digits open the nth row with Num Lock on; with it off the keypad still moves", () => {
  const { row, draft, onSelect } = setup();
  draft.focus();
  ctrlD();
  press("ArrowDown", { code: "Numpad2" });
  expect(onSelect).not.toHaveBeenCalled();
  expect(row("Reminders")).toHaveFocus();
  expect(press("3", { code: "Numpad3" }).defaultPrevented).toBe(true);
  expect(onSelect).toHaveBeenCalledWith(WORKFLOWS.key);
});

it("Tab, a click, focus leaving the list or the window losing focus ends the keys quietly", () => {
  const { row, draft } = setup();
  draft.focus();
  ctrlD();
  // Tab and Shift+Tab move on as usual, even to another row.
  expect(press("Tab", { code: "Tab" }).defaultPrevented).toBe(false);
  expect(numbers()).toEqual([]);
  ctrlD();
  expect(press("Tab", { code: "Tab", shiftKey: true }).defaultPrevented).toBe(
    false,
  );
  expect(numbers()).toEqual([]);
  expect(press("2").defaultPrevented).toBe(false);

  act(() => draft.focus());
  ctrlD();
  act(() => draft.focus());
  expect(numbers()).toEqual([]);
  expect(draft).toHaveFocus();

  ctrlD();
  act(() => {
    row("Reminders").dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true }),
    );
  });
  expect(numbers()).toEqual([]);

  act(() => draft.focus());
  ctrlD();
  act(() => {
    window.dispatchEvent(new Event("blur"));
  });
  expect(numbers()).toEqual([]);
});

const frames = async (count: number) => {
  for (let index = 0; index < count; index += 1)
    await act(
      () => new Promise((done) => requestAnimationFrame(() => done(undefined))),
    );
};

it("a hidden sidebar is shown, its Bestie row focused, and Escape hides it again", async () => {
  const { row, draft, reveal } = setup({ hidden: true });
  draft.focus();
  expect(ctrlD().defaultPrevented).toBe(true);
  expect(reveal).toHaveBeenCalledOnce();
  await frames(2);
  expect(row("Bestie")).toHaveFocus();
  expect(numbers()).toHaveLength(3);
  press("Escape", { code: "Escape" });
  expect(screen.getByTestId("sidebar")).not.toBeVisible();
  expect(draft).toHaveFocus();
});

it("a second ⌘D while a hidden sidebar shows joins the first: Escape hides it and goes back", async () => {
  const { row, draft, reveal, onSelect } = setup({ hidden: true });
  draft.focus();
  ctrlD();
  ctrlD();
  await frames(2);
  expect(reveal).toHaveBeenCalledOnce();
  expect(row("Bestie")).toHaveFocus();
  expect(onSelect).not.toHaveBeenCalled();
  press("Escape", { code: "Escape" });
  expect(screen.getByTestId("sidebar")).not.toBeVisible();
  expect(draft).toHaveFocus();
});

it("a fresh ⌘D after the scope changed takes over the sidebar the stale press showed: Escape hides it and goes back to the fresh press's field", async () => {
  const { row, draft, replaceSession } = setup({
    hidden: true,
    extra: <input aria-label="Other" />,
  });
  const other = screen.getByRole("textbox", { name: "Other" });
  draft.focus();
  ctrlD();
  replaceSession();
  act(() => other.focus());
  ctrlD();
  await frames(2);
  expect(row("Bestie")).toHaveFocus();
  press("Escape", { code: "Escape" });
  expect(screen.getByTestId("sidebar")).not.toBeVisible();
  expect(other).toHaveFocus();
});

it("a fresh ⌘D after the sidebar was hidden again shows it again; Escape hides it", async () => {
  const { row, draft, reveal, hideSidebar } = setup({ hidden: true });
  draft.focus();
  ctrlD();
  hideSidebar();
  ctrlD();
  await frames(2);
  expect(reveal).toHaveBeenCalledTimes(2);
  expect(row("Bestie")).toHaveFocus();
  press("Escape", { code: "Escape" });
  expect(screen.getByTestId("sidebar")).not.toBeVisible();
  expect(draft).toHaveFocus();
});

it("a fresh ⌘D in another community expands that community's collapsed card", async () => {
  const { row, draft, switchCommunity } = setup({ collapsed: true });
  draft.focus();
  ctrlD();
  // The first press expanded the old community's card; its rows are a frame
  // away when the community changes.
  switchCommunity();
  ctrlD();
  await frames(4);
  expect(row("Bestie")).toHaveFocus();
  expect(numbers()).toHaveLength(3);
});

it("Escape before the list shows hides the sidebar the press showed and keeps its release", async () => {
  const { draft } = setup({ hidden: true, collapsed: true });
  draft.focus();
  ctrlD();
  const heard = vi.fn();
  draft.addEventListener("keydown", heard);
  draft.addEventListener("keyup", heard);
  expect(press("Escape", { code: "Escape" }).defaultPrevented).toBe(true);
  await frames(4);
  expect(screen.getByTestId("sidebar")).not.toBeVisible();
  expect(numbers()).toEqual([]);
  expect(release("Escape", "Escape").defaultPrevented).toBe(true);
  expect(heard).not.toHaveBeenCalled();
  expect(draft).toHaveFocus();
  // Typing goes to the field again.
  expect(press("a", { code: "KeyA" }).defaultPrevented).toBe(false);
  expect(heard).toHaveBeenCalledOnce();
});

it("after a click while the list shows, Escape belongs to what has focus", async () => {
  const { draft } = setup({ hidden: true });
  draft.focus();
  ctrlD();
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerdown"));
  });
  expect(press("Escape", { code: "Escape" }).defaultPrevented).toBe(false);
  await frames(2);
  expect(numbers()).toEqual([]);
  expect(draft).toHaveFocus();
});

it.each([
  ["a click and focus elsewhere", "click"],
  ["the window losing focus", "blur"],
  ["a community change", "community"],
] as const)(
  "%s while a hidden sidebar shows cancels the press",
  async (_, how) => {
    const { draft, client } = setup({ hidden: true, collapsed: true });
    draft.focus();
    ctrlD();
    const other = document.createElement("input");
    document.body.append(other);
    act(() => {
      if (how === "click") {
        window.dispatchEvent(new PointerEvent("pointerdown"));
        other.focus();
      } else if (how === "blur") window.dispatchEvent(new Event("blur"));
      else client.selected = "other";
    });
    await frames(4);
    expect(document.activeElement).toBe(how === "click" ? other : draft);
    expect(numbers()).toEqual([]);
    // The sidebar the press showed goes with it.
    expect(screen.getByTestId("sidebar")).not.toBeVisible();
    other.remove();
  },
);

it.each([
  ["a collapsed Plugins card", { collapsed: true }],
  ["a collapsed card in a hidden sidebar", { collapsed: true, hidden: true }],
])("%s is expanded, then its Bestie row focused", async (_, options) => {
  const { row, draft } = setup(options);
  draft.focus();
  expect(ctrlD().defaultPrevented).toBe(true);
  await frames(4);
  expect(row("Bestie")).toHaveFocus();
  expect(numbers()).toHaveLength(3);
  // Typing goes back to the field after Escape.
  press("Escape", { code: "Escape" });
  expect(draft).toHaveFocus();
});

it("removing the focused row ends the keys, and ⌘D starts again", async () => {
  const { row, draft } = setup();
  draft.focus();
  ctrlD();
  act(() => row("Reminders").focus());
  // A focusout-less removal, as in WebKit; the observer runs a microtask later.
  await act(async () => {
    row("Reminders").remove();
  });
  expect(numbers()).toEqual([]);
  ctrlD();
  expect(row("Bestie")).toHaveFocus();
  expect(numbers().length).toBeGreaterThan(0);
});

it("switching community while the rows are numbered ends the keys; the new list's keys are its own", async () => {
  const { draft, row, onSelect, switchCommunity } = setup();
  draft.focus();
  ctrlD();
  expect(numbers()).toHaveLength(3);
  // The old list goes with its focused row and no focusout, as in WebKit.
  await act(async () => switchCommunity());
  expect(numbers()).toEqual([]);
  expect(document.querySelector("[aria-keyshortcuts]")).toBeNull();
  act(() => row("Reminders").focus());
  expect(press("1").defaultPrevented).toBe(false);
  expect(onSelect).not.toHaveBeenCalled();
});

it("a new relay session under the same rows ends the keys; the next digit is the row's own", () => {
  const { draft, row, onSelect, replaceSession } = setup();
  draft.focus();
  ctrlD();
  expect(row("Bestie")).toHaveFocus();
  replaceSession();
  expect(numbers()).toEqual([]);
  expect(press("2").defaultPrevented).toBe(false);
  expect(onSelect).not.toHaveBeenCalled();
});

it("a hidden sidebar without a Plugins list leaves ⌘D alone", async () => {
  const { draft, reveal } = setup({ hidden: true, list: false });
  draft.focus();
  expect(ctrlD().defaultPrevented).toBe(false);
  await frames(4);
  expect(reveal).not.toHaveBeenCalled();
  expect(screen.getByTestId("sidebar")).not.toBeVisible();
  expect(draft).toHaveFocus();
});

it("a row with a hover preview is numbered and described too", () => {
  const { row, draft } = setup({ pages: [BESTIE, REMINDERS, PREVIEWED] });
  draft.focus();
  ctrlD();
  expect(row("Previewed")).toHaveAttribute("aria-keyshortcuts", "3");
  expect(
    row("Previewed").getAttribute("aria-describedby")?.split(" "),
  ).toContain(PLUGIN_KEYS_HINT_ID);
});

it("browser builds register nothing", () => {
  const { shortcuts, draft, onSelect } = setup({ desktop: false });
  expect(shortcuts.hostSnapshot().map(({ id }) => id)).not.toContain(
    GO_TO_PLUGINS,
  );
  draft.focus();
  expect(ctrlD().defaultPrevented).toBe(false);
  expect(draft).toHaveFocus();
  expect(onSelect).not.toHaveBeenCalled();
});

it.each([
  ["off Apple, a shortcut saved on Ctrl+D", "Linux x86_64", { ctrlKey: true }],
  [
    "on a Mac, a shortcut saved on ⌘D",
    "MacIntel",
    { ctrlKey: false, metaKey: true },
  ],
])("%s before this version keeps it", (_, platform, chord) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  const { shortcuts, bindings, draft } = setup({ platform });
  const focusComposer = vi.fn();
  act(() => {
    shortcuts.registerHost({
      id: "focus-composer",
      title: "Focus message box",
      binding: { key: "l", mod: true },
      order: 10,
      allowInEditable: true,
      run: focusComposer,
    });
    bindings.set("focus-composer", { key: "d", mod: true });
  });
  draft.focus();
  ctrlD(chord);
  expect(focusComposer).toHaveBeenCalledTimes(1);
  expect(draft).toHaveFocus();
  expect(shortcuts.resolved().get(GO_TO_PLUGINS)?.effective).toEqual([]);
});

it("off Apple, a terminal keeps Ctrl+D", () => {
  const terminal = (
    <div className="xterm">
      <textarea aria-label="Terminal" />
    </div>
  );
  setup({ extra: terminal });
  const field = screen.getByRole("textbox", { name: "Terminal" });
  field.focus();
  expect(ctrlD().defaultPrevented).toBe(false);
  expect(field).toHaveFocus();
});

it("a press still showing the list lets go when the shell unmounts: the next view keeps its keys", async () => {
  const env = setup({ hidden: true, collapsed: true });
  env.draft.focus();
  ctrlD();
  env.unmount();
  // The next view has a Plugins list of its own and leaves focus alone.
  render(
    <nav aria-label="Pages" className="shell-pages">
      <button
        type="button"
        className="navigation-item"
        data-page-key={BESTIE_PAGE}
      >
        Bestie
      </button>
    </nav>,
  );
  await frames(4);
  expect(document.body).toHaveFocus();
  expect(press("Escape", { code: "Escape" }).defaultPrevented).toBe(false);
});
