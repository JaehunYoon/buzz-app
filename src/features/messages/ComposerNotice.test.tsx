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

it.each([
  ["a newer note, then the failure", true],
  ["the failure, then a newer note", false],
])(
  "keeps both when %s arrive while the note slides away",
  async (_, newerFirst) => {
    render(<Harness />);
    let refuse: (reason: unknown) => void = () => {};
    added(
      () =>
        new Promise((_, reject) => {
          refuse = reject;
        }),
    );
    await waitFor(() =>
      expect(
        screen.getByText("Added Scout to #design").closest("[data-phase]"),
      ).toHaveAttribute("data-phase", "open"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    // The removal is under way.
    await act(async () => {});
    const newer = () =>
      show("Added Ivy to #design", "success", {
        label: "Remove",
        done: "Removed",
        onClick: () => Promise.resolve(),
        failed: String,
      });
    if (newerFirst) act(newer);
    // Escape sends Scout's note away, so the failure lands mid-slide.
    else
      fireEvent.keyDown(screen.getByText("Added Scout to #design"), {
        key: "Escape",
      });
    await act(async () => refuse("Offline."));
    if (!newerFirst) act(newer);
    // The failure shows first, then the newer note.
    const failure = await screen.findByText("Couldn't remove Scout. Offline.");
    await waitFor(() =>
      expect(failure.closest("[data-phase]")).toHaveAttribute(
        "data-phase",
        "open",
      ),
    );
    fireEvent.keyDown(failure, { key: "Escape" });
    // Then the newer note comes up, created before the failure in one order,
    // and its own Remove works.
    const ivy = await screen.findByText("Added Ivy to #design");
    await waitFor(() =>
      expect(ivy.closest("[data-phase]")).toHaveAttribute("data-phase", "open"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(
      await screen.findByRole("button", { name: "Removed" }),
    ).toBeInTheDocument();
  },
);

it("doesn't cut a failure short for a newer note", async () => {
  render(<Harness />);
  added(() => Promise.reject("Offline."));
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  const failure = await screen.findByText("Couldn't remove Scout. Offline.");
  act(() => show("Added Ivy to #design", "success"));
  await act(async () => {});
  expect(failure).toBeInTheDocument();
  expect(failure.closest("[data-phase]")).not.toHaveAttribute(
    "data-phase",
    "leaving",
  );
});
