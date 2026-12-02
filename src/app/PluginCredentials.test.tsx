// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type {
  EntryOutcome,
  SavedCredentials,
  StatusInvalidated,
} from "../features/host/secrets";
import { PluginCredentials } from "./PluginCredentials";

const slot = (id: string, label: string) => ({
  id,
  label,
  origins: ["https://api.example.test"],
  header: "authorization",
  scheme: "Bearer",
});
afterEach(cleanup);
const BUSY = "Saved plugin credentials are in use; try again in a moment";

const VIEWER = "a".repeat(64);

/** Native's credential commands, and its status invalidations as the main
 * window's listeners would receive them. */
function credentials(status: SavedCredentials["status"]) {
  const listeners = new Set<(notice: StatusInvalidated) => void>();
  const native = {
    status: vi.fn(status),
    open: vi.fn(async (): Promise<EntryOutcome> => null),
    clear: vi.fn(async () => {}),
    reset: vi.fn(async () => {}),
    observeStatus: vi.fn(async (on: (notice: StatusInvalidated) => void) => {
      listeners.add(on);
      return () => listeners.delete(on);
    }),
  };
  const notify = (notice: Partial<StatusInvalidated> = {}) =>
    act(async () => {
      for (const on of listeners)
        on({
          viewer: VIEWER,
          id: "example.keys",
          revision: "one",
          slot: "api",
          ...notice,
        });
    });
  return Object.assign(native, { listeners, notify }) as typeof native &
    SavedCredentials & { listeners: typeof listeners; notify: typeof notify };
}
const row = (label: string) =>
  screen.getByText(label).closest(".buzz-preference-row") as HTMLElement;

it("shows each declared credential's state and never reports a failure as not set", async () => {
  const user = userEvent.setup();
  const answers: Record<string, () => Promise<"saved" | "missing">> = {
    api: async () => "saved",
    backup: () => Promise.reject(BUSY),
    old: async () => "missing",
  };
  const native = credentials(async ({ slot }) => {
    const answer = answers[slot];
    if (!answer) throw new Error(`Undeclared ${slot}`);
    return answer();
  });
  render(
    <PluginCredentials
      id="example.keys"
      revision="one"
      slots={[
        slot("api", "API key"),
        slot("backup", "Backup key"),
        slot("old", "Old key"),
      ]}
      viewer={VIEWER}
      credentials={native}
      onRevealed={() => {}}
    />,
  );
  expect(screen.getByText("Not used by requests yet.")).toBeVisible();
  expect(await within(row("API key")).findByText("Saved")).toBeVisible();
  expect(await within(row("Backup key")).findByText(BUSY)).toBeVisible();
  expect(await within(row("Old key")).findByText("Not set")).toBeVisible();
  expect(
    within(row("Backup key")).queryByRole("button", { name: /Set|Clear/ }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: "Clear Old key" })).toBeNull();

  await user.click(screen.getByRole("button", { name: "Clear API key" }));
  expect(native.clear).toHaveBeenCalledExactlyOnceWith({
    id: "example.keys",
    revision: "one",
    slot: "api",
  });
  expect(native.status).toHaveBeenCalledWith({
    id: "example.keys",
    revision: "one",
    slot: "api",
    viewer: VIEWER,
  });
  await user.click(screen.getByRole("button", { name: "Set Old key" }));
  expect(native.open).toHaveBeenCalledExactlyOnceWith({
    id: "example.keys",
    revision: "one",
    slot: "old",
  });

  answers.backup = async () => "missing";
  await user.click(
    within(row("Backup key")).getByRole("button", { name: "Try again" }),
  );
  expect(await within(row("Backup key")).findByText("Not set")).toBeVisible();
  expect(screen.queryByRole("button", { name: /Reset/ })).toBeNull();
});

it("offers Reset only for an unreadable credential, after confirming it covers this identity", async () => {
  const user = userEvent.setup();
  let state: "unreadable" | "missing" = "unreadable";
  const native = credentials(async () => state);
  render(
    <PluginCredentials
      id="example.keys"
      revision="one"
      slots={[slot("api", "API key")]}
      viewer={VIEWER}
      credentials={native}
      onRevealed={() => {}}
    />,
  );
  expect(await screen.findByText("Can’t be read")).toBeVisible();
  expect(within(row("API key")).queryByRole("button")).toBeNull();

  await user.click(
    screen.getByRole("button", { name: "Reset saved credentials" }),
  );
  const dialog = screen.getByRole("alertdialog");
  expect(dialog).toHaveTextContent(
    "this identity’s saved plugin credentials across its profiles",
  );
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(native.reset).not.toHaveBeenCalled();

  state = "missing";
  await user.click(
    screen.getByRole("button", { name: "Reset saved credentials" }),
  );
  await user.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Reset",
    }),
  );
  expect(native.reset).toHaveBeenCalledOnce();
  expect(await screen.findByText("Not set")).toBeVisible();
});

it("reads again only for its own identity, plugin revision and declared slots, never on focus", async () => {
  const native = credentials(async () => "missing");
  const view = (revision: string, ready = true) => (
    <PluginCredentials
      id="example.keys"
      revision={revision}
      slots={[slot("api", "API key")]}
      viewer={ready ? VIEWER : undefined}
      credentials={native}
      onRevealed={() => {}}
    />
  );
  const { rerender, unmount } = render(view("one"));
  expect(await screen.findByText("Not set")).toBeVisible();
  // Listening began before the first read.
  expect(native.observeStatus.mock.invocationCallOrder[0]).toBeLessThan(
    native.status.mock.invocationCallOrder[0] ?? 0,
  );
  native.status.mockClear();
  fireEvent.focus(window);
  await native.notify({ viewer: "b".repeat(64) });
  await native.notify({ id: "example.other" });
  await native.notify({ revision: "two" });
  await native.notify({ slot: "undeclared" });
  expect(native.status).not.toHaveBeenCalled();
  native.status.mockResolvedValueOnce("saved");
  await native.notify();
  expect(await screen.findByText("Saved")).toBeVisible();
  expect(native.status).toHaveBeenCalledOnce();

  // A new revision listens anew; the old pass's late answer is dropped.
  let late!: (state: "saved") => void;
  native.status.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        late = resolve;
      }),
  );
  rerender(view("two"));
  await waitFor(() =>
    expect(native.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ revision: "two" }),
    ),
  );
  rerender(view("three"));
  expect(await screen.findByText("Not set")).toBeVisible();
  await act(async () => late("saved"));
  expect(screen.getByText("Not set")).toBeVisible();
  expect(native.listeners.size).toBe(1);
  // Without a ready identity nothing is read or listened for.
  native.status.mockClear();
  rerender(view("three", false));
  expect(await screen.findByText("Set up your identity first")).toBeVisible();
  expect(native.listeners.size).toBe(0);
  expect(native.status).not.toHaveBeenCalled();
  unmount();
  expect(native.listeners.size).toBe(0);
});

it("stops listening when it unmounts before listening begins, and says when it can't listen", async () => {
  const native = credentials(async () => "missing");
  let ready!: () => void;
  native.observeStatus.mockImplementationOnce(async (on) => {
    await new Promise<void>((resolve) => {
      ready = resolve;
    });
    native.listeners.add(on);
    return () => native.listeners.delete(on);
  });
  const view = (
    <PluginCredentials
      id="example.keys"
      revision="one"
      slots={[slot("api", "API key")]}
      viewer={VIEWER}
      credentials={native}
      onRevealed={() => {}}
    />
  );
  const { unmount } = render(view);
  unmount();
  await act(async () => ready());
  expect(native.listeners.size).toBe(0);
  expect(native.status).not.toHaveBeenCalled();

  // A refused listener still reads once, and says changes won't show.
  native.observeStatus.mockRejectedValueOnce("No event channel");
  render(view);
  expect(await screen.findByText("Not set")).toBeVisible();
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("No event channel");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(native.listeners.size).toBe(1);
});

it("reads one credential at a time and folds repeated notices into one more read", async () => {
  const pending: Array<{
    revision: string;
    slot: string;
    answer(state: "saved"): void;
  }> = [];
  const native = credentials(
    ({ revision, slot }) =>
      new Promise((answer) => {
        pending.push({ revision, slot, answer });
      }),
  );
  const slots = Array.from({ length: 16 }, (_, n) =>
    slot(`key${n}`, `Key ${n}`),
  );
  const view = (revision: string) => (
    <PluginCredentials
      id="example.keys"
      revision={revision}
      slots={slots}
      viewer={VIEWER}
      credentials={native}
      onRevealed={() => {}}
    />
  );
  const { rerender } = render(view("one"));
  const answerNext = async () => {
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending.shift()?.answer("saved"));
  };
  await answerNext();
  // key1 is being read: a notice for it then asks for one more read of it,
  // and repeated notices for key5 fold into its one pending read.
  await waitFor(() => expect(pending[0]?.slot).toBe("key1"));
  await native.notify({ slot: "key1" });
  for (let i = 0; i < 5; i++) await native.notify({ slot: "key5" });
  for (const _ of slots.slice(1)) await answerNext();
  await answerNext();
  expect(pending).toHaveLength(0);
  expect(screen.getAllByText("Saved")).toHaveLength(16);
  expect(native.status.mock.calls.map(([{ slot }]) => slot)).toEqual([
    ...slots.map((s) => s.id),
    "key1",
  ]);

  // Showing another revision stops the old pass's reads.
  await native.notify({ slot: "key2" });
  expect(pending.map((p) => p.revision)).toEqual(["one"]);
  rerender(view("two"));
  await act(async () => pending.shift()?.answer("saved"));
  await waitFor(() =>
    expect(pending.map((p) => [p.revision, p.slot])).toEqual([["two", "key0"]]),
  );
  expect(screen.queryByText("Saved")).toBeNull();
});

it("keeps an action's failure beside the status it reads again afterwards", async () => {
  const user = userEvent.setup();
  let state: "saved" | "missing" = "saved";
  const native = credentials(async () => state);
  const UNSURE =
    "Buzz couldn't confirm the result in time; check the credential's status";
  native.clear.mockImplementationOnce(async () => {
    state = "missing";
    throw UNSURE;
  });
  render(
    <PluginCredentials
      id="example.keys"
      revision="one"
      slots={[slot("api", "API key")]}
      viewer={VIEWER}
      credentials={native}
      onRevealed={() => {}}
    />,
  );
  await user.click(
    await screen.findByRole("button", { name: "Clear API key" }),
  );
  expect(
    await within(row("API key")).findByText(`${UNSURE} · Not set`),
  ).toBeVisible();
  // A later notice reads again without hiding that failure.
  await native.notify();
  expect(within(row("API key")).getByText(`${UNSURE} · Not set`)).toBeVisible();
  // A form's own failure shows the same way, then the next action clears it.
  native.open.mockRejectedValueOnce("This form is no longer open");
  await user.click(screen.getByRole("button", { name: "Set API key" }));
  expect(
    await within(row("API key")).findByText(
      "This form is no longer open · Not set",
    ),
  ).toBeVisible();
  native.open.mockResolvedValueOnce("cancelled");
  await user.click(screen.getByRole("button", { name: "Set API key" }));
  expect(await within(row("API key")).findByText("Not set")).toBeVisible();
});
