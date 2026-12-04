// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Communities } from "../../features/communities/service";
import type {
  NavigationOpenOptions,
  NavigationSnapshot,
  OpenAttempt,
  OpenResult,
} from "../../features/navigation/controller";
import type { RegisteredPage } from "../../features/pages/service";
import type { RelaySession } from "../../features/relay/session";
import { createShortcutBindings } from "../../features/shortcuts/preferences";
import { ShortcutsService } from "../../features/shortcuts/service";
import {
  BESTIE_PAGE,
  BestieConversationContext,
  bestieFocusRequests,
} from "./bestie-context";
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

let attempts = 0;
const attemptFor = (key: string): OpenAttempt => {
  attempts += 1;
  return {
    id: `attempt-${attempts}`,
    entry: {
      id: `entry-${attempts}`,
      target: { version: 1, kind: "page", pluginId: key, pageId: key },
    } as OpenAttempt["entry"],
    signal: new AbortController().signal,
  };
};
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

type Open = {
  key: string;
  options: Pick<NavigationOpenOptions, "focus" | "onAttempt"> | undefined;
  attempt: OpenAttempt;
  settle(result: OpenResult): Promise<void>;
};

function setup({
  pages = [BESTIE, REMINDERS, WORKFLOWS],
  desktop = true,
  platform = "Linux x86_64",
  conversation,
  hidden = false,
  collapsed = false,
  extra,
}: {
  pages?: readonly RegisteredPage[];
  desktop?: boolean;
  platform?: string;
  conversation?: { session: RelaySession; channelId: string };
  /** The sidebar starts hidden; ⌘D shows it. */
  hidden?: boolean;
  /** The Plugins card starts collapsed; ⌘D expands it. */
  collapsed?: boolean;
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
  const communities = {
    subscribe: () => () => {},
    // Snapshots are immutable, as the service's are.
    snapshot: () => ({ ...client }),
    relay: { subscribe: () => () => {}, snapshot: () => relay },
  } as unknown as Communities;
  let current = attemptFor("start");
  const navigation = {
    snapshot: () => ({ attempt: current }) as NavigationSnapshot,
  };
  const opens: Open[] = [];
  const onSelect = vi.fn(
    (
      key: string,
      options?: Pick<NavigationOpenOptions, "focus" | "onAttempt">,
    ) => {
      const attempt = attemptFor(key);
      current = attempt;
      const result = deferred<OpenResult>();
      options?.onAttempt?.({ attempt, result: result.promise });
      opens.push({
        key,
        options,
        attempt,
        settle: async (settled) => {
          await act(async () => result.resolve(settled));
        },
      });
      return result.promise;
    },
  );
  const reveal = vi.fn(() => {
    setShown(true);
    return () => setShown(false);
  });
  const allPlugins = vi.fn();
  let setShown: (shown: boolean) => void = () => {};
  function Harness() {
    const [shown, show] = useState(!hidden);
    setShown = show;
    const [open, setOpen] = useState(!collapsed);
    const pluginKeys = usePluginKeys({
      shortcuts,
      communities,
      navigation,
      pages,
      onSelect,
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
            onClick={() => setOpen((was) => !was)}
          >
            Plugins
          </button>
          <div id="plugins-card" hidden={!open}>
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
          </div>
        </div>
        <main id="main-content" tabIndex={-1}>
          <textarea aria-label="Bestie composer" />
        </main>
        {extra}
      </>
    );
  }
  const { unmount } = render(
    <BestieConversationContext value={conversation}>
      <Harness />
    </BestieConversationContext>,
  );
  const row = (name: string) => screen.getByRole("button", { name });
  const draft = screen.getByRole("textbox", { name: "Draft" });
  return {
    shortcuts,
    bindings,
    client,
    opens,
    onSelect,
    reveal,
    allPlugins,
    row,
    draft,
    unmount,
    main: () => document.getElementById("main-content"),
    composer: () => screen.getByRole("textbox", { name: "Bestie composer" }),
    supersede: () => {
      current = attemptFor("elsewhere");
    },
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
  bestieFocusRequests.clear();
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
  expect(onSelect).toHaveBeenCalledWith(REMINDERS.key, {
    focus: "content",
    onAttempt: expect.any(Function),
  });
  expect(numbers()).toEqual([]);
});

it("Return and a second ⌘D open the focused row once", () => {
  const { row, draft, onSelect } = setup();
  draft.focus();
  ctrlD();
  press("ArrowDown");
  press("Enter", { code: "Enter" });
  expect(onSelect).toHaveBeenCalledOnce();
  expect(onSelect).toHaveBeenCalledWith(REMINDERS.key, expect.anything());
  onSelect.mockClear();
  draft.focus();
  ctrlD();
  act(() => row("Workflows").focus());
  ctrlD();
  expect(onSelect).toHaveBeenCalledOnce();
  expect(onSelect).toHaveBeenCalledWith(WORKFLOWS.key, expect.anything());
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
  const { row, onSelect } = setup();
  act(() => row("Reminders").focus());
  expect(press("Enter", { code: "Enter" }).defaultPrevented).toBe(false);
  expect(onSelect).not.toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ focus: "content" }),
  );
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
  expect(onSelect).toHaveBeenCalledWith(WORKFLOWS.key, expect.anything());
});

it("Tab, a click, focus leaving the list or the window losing focus ends the keys quietly", () => {
  const { row, draft } = setup();
  draft.focus();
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

it("a page that doesn't take focus gets the main content focused after it opens", async () => {
  const { draft, opens, main } = setup();
  draft.focus();
  ctrlD();
  press("2");
  // Pending: the row keeps focus.
  expect(document.activeElement?.closest("[data-page-key]")).not.toBeNull();
  await opens[0]?.settle({ status: "opened" });
  expect(main()).toHaveFocus();
});

it("a page that focused its own control keeps it", async () => {
  const { draft, opens, main } = setup();
  draft.focus();
  ctrlD();
  press("2");
  const own = document.createElement("button");
  main()?.append(own);
  act(() => own.focus());
  await opens[0]?.settle({ status: "opened" });
  expect(own).toHaveFocus();
});

it("a slow page still gets the main content once it opens", async () => {
  vi.useFakeTimers();
  const { draft, opens, main } = setup();
  draft.focus();
  ctrlD();
  press("2");
  act(() => vi.advanceTimersByTime(5000));
  await opens[0]?.settle({ status: "opened" });
  expect(main()).toHaveFocus();
});

it("a click during the open cancels the fallback", async () => {
  const { draft, opens, main } = setup();
  draft.focus();
  ctrlD();
  press("2");
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerdown"));
  });
  await opens[0]?.settle({ status: "opened" });
  expect(main()).not.toHaveFocus();
});

it.each([
  ["failed", { status: "failed", reason: "unavailable" }, false],
  ["cancelled", { status: "cancelled" }, false],
  ["superseded", { status: "opened" }, true],
] as const)(
  "a %s open runs no fallback and leaves focus alone",
  async (_, result, supersede) => {
    const env = setup();
    env.draft.focus();
    ctrlD();
    press("2");
    const focused = document.activeElement;
    if (supersede) env.supersede();
    await env.opens[0]?.settle(result as OpenResult);
    expect(focused).toHaveFocus();
  },
);

it("with a Bestie DM, Bestie opens preserving focus and posts the composer request for its own attempt", async () => {
  const session = {} as RelaySession;
  const env = setup({ conversation: { session, channelId: "dm" } });
  for (const open of [
    () => ctrlD(),
    () => press("Enter", { code: "Enter" }),
    () => press("1"),
  ]) {
    env.onSelect.mockClear();
    env.draft.focus();
    ctrlD();
    open();
    expect(env.onSelect).toHaveBeenCalledOnce();
    expect(env.onSelect).toHaveBeenCalledWith(BESTIE_PAGE, {
      focus: "preserve",
      onAttempt: expect.any(Function),
    });
  }
  const last = env.opens.at(-1);
  await last?.settle({ status: "opened" });
  expect(bestieFocusRequests.snapshot()).toMatchObject({
    attempt: last?.attempt,
    session,
    channelId: "dm",
  });
});

it("a composer that takes the handoff keeps focus", async () => {
  const env = setup({
    conversation: { session: {} as RelaySession, channelId: "dm" },
  });
  env.draft.focus();
  ctrlD();
  ctrlD();
  await env.opens[0]?.settle({ status: "opened" });
  const request = bestieFocusRequests.snapshot();
  act(() => env.composer().focus());
  act(() => bestieFocusRequests.clear(request));
  expect(env.composer()).toHaveFocus();
});

it("the shell moving focus from a closing drawer to the main content keeps the Bestie handoff", async () => {
  const env = setup({
    conversation: { session: {} as RelaySession, channelId: "dm" },
  });
  env.draft.focus();
  ctrlD();
  ctrlD();
  act(() => env.main()?.focus());
  await env.opens[0]?.settle({ status: "opened" });
  const request = bestieFocusRequests.snapshot();
  expect(request?.cancelled()).toBe(false);
  act(() => env.composer().focus());
  act(() => bestieFocusRequests.clear(request));
  expect(env.composer()).toHaveFocus();
});

it("a Bestie handoff that ends without the composer focuses the main content", async () => {
  const env = setup({
    conversation: { session: {} as RelaySession, channelId: "dm" },
  });
  env.draft.focus();
  ctrlD();
  ctrlD();
  await env.opens[0]?.settle({ status: "opened" });
  expect(env.row("Bestie")).toHaveFocus();
  // Bestie dropped the request: its editor wasn't mounted, or a check failed.
  act(() => bestieFocusRequests.clear());
  expect(env.main()).toHaveFocus();
});

it("a Bestie handoff that expires still puts focus in the main content", async () => {
  vi.useFakeTimers();
  const env = setup({
    conversation: { session: {} as RelaySession, channelId: "dm" },
  });
  env.draft.focus();
  ctrlD();
  ctrlD();
  await env.opens[0]?.settle({ status: "opened" });
  expect(bestieFocusRequests.snapshot()).toBeDefined();
  await act(async () => vi.advanceTimersByTime(5000));
  expect(bestieFocusRequests.snapshot()).toBeUndefined();
  expect(env.main()).toHaveFocus();
});

it("a click after a Bestie press cancels the composer and the fallback", async () => {
  const env = setup({
    conversation: { session: {} as RelaySession, channelId: "dm" },
  });
  env.draft.focus();
  ctrlD();
  ctrlD();
  await env.opens[0]?.settle({ status: "opened" });
  const request = bestieFocusRequests.snapshot();
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerdown"));
  });
  expect(request?.cancelled()).toBe(true);
  act(() => bestieFocusRequests.clear(request));
  expect(env.main()).not.toHaveFocus();
});

it("without a Bestie DM, Bestie opens like any page and the main content takes focus", async () => {
  const { draft, opens, onSelect, main } = setup();
  draft.focus();
  ctrlD();
  ctrlD();
  expect(onSelect).toHaveBeenCalledWith(BESTIE_PAGE, {
    focus: "content",
    onAttempt: expect.any(Function),
  });
  await opens[0]?.settle({ status: "opened" });
  expect(bestieFocusRequests.snapshot()).toBeUndefined();
  expect(main()).toHaveFocus();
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

/**
 * Window and document listeners added since the call and not removed, and any
 * removed again after they were already gone.
 */
const watchListeners = () => {
  const live = new Set<string>();
  const added = new Set<string>();
  const again: string[] = [];
  const ids = new Map<unknown, number>();
  const id = (listener: unknown) => {
    if (!ids.has(listener)) ids.set(listener, ids.size);
    return ids.get(listener);
  };
  const capture = (options: unknown) =>
    typeof options === "boolean"
      ? options
      : !!(options as { capture?: boolean })?.capture;
  for (const target of [window, document]) {
    const name = target === window ? "window" : "document";
    const add = target.addEventListener.bind(target);
    const remove = target.removeEventListener.bind(target);
    vi.spyOn(target, "addEventListener").mockImplementation(
      (type, listener, options) => {
        const key = `${name} ${type} ${id(listener)} ${capture(options)}`;
        live.add(key);
        added.add(key);
        add(type, listener, options);
      },
    );
    vi.spyOn(target, "removeEventListener").mockImplementation(
      (type, listener, options) => {
        const key = `${name} ${type} ${id(listener)} ${capture(options)}`;
        if (added.has(key) && !live.has(key)) again.push(key);
        live.delete(key);
        remove(type, listener, options);
      },
    );
  }
  return Object.assign(() => [...live], { again: () => [...again] });
};

/** Lookups in the document from here on. */
const watchLookups = () => {
  const lookups = [
    vi.spyOn(document, "querySelector"),
    vi.spyOn(document, "querySelectorAll"),
    vi.spyOn(document, "getElementById"),
  ];
  return () => lookups.reduce((count, spy) => count + spy.mock.calls.length, 0);
};

it("a press waiting on its open lets go when the shell unmounts, and focus stays where the new view leaves it", async () => {
  vi.useFakeTimers();
  const env = setup();
  env.draft.focus();
  ctrlD();
  const leaked = watchListeners();
  press("2");
  expect(leaked()).not.toEqual([]);
  env.unmount();
  expect(leaked()).toEqual([]);
  // The new view puts focus nowhere in particular.
  render(<main id="main-content" tabIndex={-1} />);
  const lookups = watchLookups();
  await env.opens[0]?.settle({ status: "opened" });
  await act(async () => vi.advanceTimersByTime(5000));
  expect(document.body).toHaveFocus();
  expect(lookups()).toBe(0);
});

it("a press waiting for a collapsed card lets go when the shell unmounts and shows nothing after", async () => {
  const env = setup({ collapsed: true });
  env.draft.focus();
  const leaked = watchListeners();
  ctrlD();
  expect(leaked()).not.toEqual([]);
  env.unmount();
  expect(leaked()).toEqual([]);
  const lookups = watchLookups();
  await frames(4);
  expect(lookups()).toBe(0);
  expect(env.reveal).not.toHaveBeenCalled();
  expect(env.onSelect).not.toHaveBeenCalled();
});

it("a Bestie request already posted goes with the shell, with its timer and abort listener", async () => {
  vi.useFakeTimers();
  const env = setup({
    conversation: { session: {} as RelaySession, channelId: "dm" },
  });
  env.draft.focus();
  ctrlD();
  // Timers the press and its request don't own.
  const before = vi.getTimerCount();
  ctrlD();
  const open = env.opens.at(-1);
  const removed = vi.spyOn(
    open?.attempt.signal as AbortSignal,
    "removeEventListener",
  );
  await open?.settle({ status: "opened" });
  expect(bestieFocusRequests.snapshot()?.attempt).toBe(open?.attempt);
  env.unmount();
  expect(bestieFocusRequests.snapshot()).toBeUndefined();
  expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
  expect(vi.getTimerCount()).toBe(before);
});

it("an open that settles without an attempt lets go of its press when the press runs out", async () => {
  vi.useFakeTimers();
  const env = setup();
  env.draft.focus();
  ctrlD();
  env.onSelect.mockImplementationOnce(() =>
    Promise.resolve({ status: "cancelled" } as const),
  );
  const leaked = watchListeners();
  press("2");
  expect(env.onSelect).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTime(5000));
  expect(leaked()).toEqual([]);
  env.unmount();
  // Nothing was left to retire: no listener is removed a second time.
  expect(leaked.again()).toEqual([]);
});

it("a press that ran out before the shell unmounted leaves the document alone when its open settles", async () => {
  vi.useFakeTimers();
  const env = setup();
  env.draft.focus();
  ctrlD();
  const leaked = watchListeners();
  press("2");
  await act(async () => vi.advanceTimersByTime(5000));
  expect(leaked()).toEqual([]);
  env.unmount();
  render(<main id="main-content" tabIndex={-1} />);
  const lookups = watchLookups();
  await env.opens[0]?.settle({ status: "opened" });
  expect(lookups()).toBe(0);
  expect(leaked.again()).toEqual([]);
  expect(document.body).toHaveFocus();
});
