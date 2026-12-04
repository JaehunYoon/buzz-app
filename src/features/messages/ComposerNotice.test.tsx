// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { type ComposerNotify, useComposerNotice } from "./ComposerNotice";

afterEach(cleanup);

let show: ComposerNotify = () => {};
function Harness() {
  const notice = useComposerNotice();
  show = notice.show;
  return notice.element;
}

function added(onClick: () => unknown) {
  act(() =>
    show("Added Scout to #design", "success", {
      label: "Remove",
      done: "Removed",
      onClick,
      failed: (error) => `Couldn't remove Scout. ${String(error)}`,
    }),
  );
}

it("reports a worked action in its own button and keeps the note", async () => {
  render(<Harness />);
  added(() => Promise.resolve());
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  expect(
    await screen.findByRole("button", { name: "Removed" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent(
    "Added Scout to #design",
  );
});

it("says in words when the action fails", async () => {
  render(<Harness />);
  added(() => Promise.reject("Offline."));
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  expect(
    await screen.findByText("Couldn't remove Scout. Offline."),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it("leaves on Escape", async () => {
  render(<Harness />);
  added(() => undefined);
  const note = screen.getByText("Added Scout to #design");
  await waitFor(() =>
    expect(note.closest("[data-phase]")).toHaveAttribute("data-phase", "open"),
  );
  fireEvent.keyDown(note, { key: "Escape" });
  await waitFor(() =>
    expect(
      screen.queryByText("Added Scout to #design"),
    ).not.toBeInTheDocument(),
  );
});

it("still reports a failure after the note has gone", async () => {
  render(<Harness />);
  let refuse: (reason: unknown) => void = () => {};
  added(
    () =>
      new Promise((_, reject) => {
        refuse = reject;
      }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  // A newer note takes its place while the removal is still running.
  act(() => show("Added Ivy to #design", "success"));
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent(
      "Added Ivy to #design",
    ),
  );
  await act(async () => refuse("Offline."));
  // It waits its turn behind the newer note, then says what went wrong.
  const note = screen.getByText("Added Ivy to #design");
  fireEvent.keyDown(note, { key: "Escape" });
  expect(
    await screen.findByText("Couldn't remove Scout. Offline."),
  ).toBeInTheDocument();
});
