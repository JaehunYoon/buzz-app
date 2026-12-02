// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { memo, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { DetailsState } from "./DetailsMessage";
import {
  createRowDisclosureStore,
  MessageRowDisclosureProvider,
  useAgentsRowDisclosure,
  useDetailsRowDisclosure,
  useRelayedRowDisclosure,
} from "./row-disclosures";

afterEach(() => {
  cleanup();
});

const DisclosureProbe = memo(function DisclosureProbe({
  messageId,
  onRender,
  kept,
}: {
  messageId: string;
  onRender?: () => void;
  kept?: Map<string, DetailsState>;
}) {
  onRender?.();
  const [agentsOpen, setAgentsOpen] = useAgentsRowDisclosure(messageId);
  const [relayedOpen, setRelayedOpen] = useRelayedRowDisclosure(messageId);
  const [details, setDetails] = useDetailsRowDisclosure(messageId, kept);
  return (
    <section aria-label={`Row ${messageId}`}>
      <button
        type="button"
        aria-expanded={agentsOpen}
        onClick={() => setAgentsOpen(!agentsOpen)}
      >
        Toggle agents {messageId}
      </button>
      <button
        type="button"
        aria-expanded={relayedOpen}
        onClick={() => setRelayedOpen(!relayedOpen)}
      >
        Toggle relayed {messageId}
      </button>
      <button
        type="button"
        aria-expanded={details?.toggled ?? false}
        onClick={() =>
          setDetails({
            toggled: !(details?.toggled ?? false),
            wasLatest: details?.wasLatest ?? false,
          })
        }
      >
        Toggle details {messageId}
      </button>
    </section>
  );
});

it("persists all three disclosure kinds across row unmount and remount", () => {
  const store = createRowDisclosureStore();
  function Harness() {
    const [mounted, setMounted] = useState(true);
    return (
      <MessageRowDisclosureProvider store={store}>
        <button type="button" onClick={() => setMounted((value) => !value)}>
          Toggle mount
        </button>
        {mounted && <DisclosureProbe messageId="m1" />}
      </MessageRowDisclosureProvider>
    );
  }

  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "Toggle agents m1" }));
  fireEvent.click(screen.getByRole("button", { name: "Toggle relayed m1" }));
  fireEvent.click(screen.getByRole("button", { name: "Toggle details m1" }));

  expect(
    screen.getByRole("button", { name: "Toggle agents m1" }),
  ).toHaveAttribute("aria-expanded", "true");
  expect(
    screen.getByRole("button", { name: "Toggle relayed m1" }),
  ).toHaveAttribute("aria-expanded", "true");
  expect(
    screen.getByRole("button", { name: "Toggle details m1" }),
  ).toHaveAttribute("aria-expanded", "true");

  // Evict the row from the DOM, then remount it.
  fireEvent.click(screen.getByRole("button", { name: "Toggle mount" }));
  expect(screen.queryByRole("button", { name: "Toggle agents m1" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Toggle mount" }));

  expect(
    screen.getByRole("button", { name: "Toggle agents m1" }),
  ).toHaveAttribute("aria-expanded", "true");
  expect(
    screen.getByRole("button", { name: "Toggle relayed m1" }),
  ).toHaveAttribute("aria-expanded", "true");
  expect(
    screen.getByRole("button", { name: "Toggle details m1" }),
  ).toHaveAttribute("aria-expanded", "true");
});

it("subscribes narrowly per messageId so toggling one row never re-renders sibling rows or the list", () => {
  const store = createRowDisclosureStore();
  const listRenders = vi.fn();
  const rowARenders = vi.fn();
  const rowBRenders = vi.fn();

  function List() {
    listRenders();
    return (
      <MessageRowDisclosureProvider store={store}>
        <DisclosureProbe messageId="row-a" onRender={rowARenders} />
        <DisclosureProbe messageId="row-b" onRender={rowBRenders} />
      </MessageRowDisclosureProvider>
    );
  }

  render(<List />);
  expect(listRenders).toHaveBeenCalledTimes(1);
  expect(rowARenders).toHaveBeenCalledTimes(1);
  expect(rowBRenders).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "Toggle agents row-a" }));
  fireEvent.click(screen.getByRole("button", { name: "Toggle relayed row-a" }));
  fireEvent.click(screen.getByRole("button", { name: "Toggle details row-a" }));

  expect(rowARenders).toHaveBeenCalledTimes(4);
  expect(rowBRenders).toHaveBeenCalledTimes(1);
  expect(listRenders).toHaveBeenCalledTimes(1);
});

it("notifies transitions only when a disclosure state actually changes", () => {
  const transitions: string[] = [];
  const store = createRowDisclosureStore({
    onToggle: (id, kind) => transitions.push(`${id}:${kind}`),
  });
  let notifications = 0;
  const unsubscribe = store.subscribe("m1", () => {
    notifications++;
  });

  try {
    render(
      <MessageRowDisclosureProvider store={store}>
        <DisclosureProbe messageId="m1" />
      </MessageRowDisclosureProvider>,
    );

    // No-op writes matching initial state neither notify subscribers nor emit transitions.
    store.setAgentsExpanded("m1", false);
    store.setRelayedExpanded("m1", false);
    expect(notifications).toBe(0);
    expect(transitions).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Toggle agents m1" }));
    store.setAgentsExpanded("m1", true);
    fireEvent.click(screen.getByRole("button", { name: "Toggle relayed m1" }));
    fireEvent.click(screen.getByRole("button", { name: "Toggle details m1" }));
    store.setDetails("m1", { toggled: true, wasLatest: false });
    store.setDetails("m1", { toggled: true, wasLatest: true });

    expect(
      screen.getByRole("button", { name: "Toggle agents m1" }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("button", { name: "Toggle relayed m1" }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("button", { name: "Toggle details m1" }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(notifications).toBe(4);
    expect(transitions).toEqual([
      "m1:agents",
      "m1:relayed",
      "m1:details",
      "m1:details",
    ]);
  } finally {
    unsubscribe();
  }
});

it("falls back to local state and optional kept map outside a provider", () => {
  const kept = new Map<string, DetailsState>();
  const view = render(<DisclosureProbe messageId="standalone" kept={kept} />);

  fireEvent.click(
    screen.getByRole("button", { name: "Toggle agents standalone" }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Toggle relayed standalone" }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Toggle details standalone" }),
  );

  expect(
    screen.getByRole("button", { name: "Toggle agents standalone" }),
  ).toHaveAttribute("aria-expanded", "true");
  expect(
    screen.getByRole("button", { name: "Toggle relayed standalone" }),
  ).toHaveAttribute("aria-expanded", "true");
  expect(
    screen.getByRole("button", { name: "Toggle details standalone" }),
  ).toHaveAttribute("aria-expanded", "true");

  // Unmounting resets local-only disclosures, while the optional kept map
  // retains details state for non-provider callers.
  view.unmount();
  render(<DisclosureProbe messageId="standalone" kept={kept} />);
  expect(
    screen.getByRole("button", { name: "Toggle agents standalone" }),
  ).toHaveAttribute("aria-expanded", "false");
  expect(
    screen.getByRole("button", { name: "Toggle relayed standalone" }),
  ).toHaveAttribute("aria-expanded", "false");
  expect(
    screen.getByRole("button", { name: "Toggle details standalone" }),
  ).toHaveAttribute("aria-expanded", "true");
});
