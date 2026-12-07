// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { useInputSince } from "./use-pending-request";

afterEach(cleanup);

function Opening({ opening }: { opening: string | undefined }) {
  return <output>{String(useInputSince(opening))}</output>;
}
const interrupted = () => screen.getByRole("status").textContent;

it("reports input that comes after an opening began, per opening", () => {
  const { rerender } = render(<Opening opening="opening-1" />);
  expect(interrupted()).toBe("false");
  fireEvent.pointerDown(document.body);
  expect(interrupted()).toBe("true");
  // A session rebinding the same opening keeps what the person did.
  rerender(<Opening opening="opening-1" />);
  expect(interrupted()).toBe("true");
  // A new opening starts clean, and a key press counts as input too.
  rerender(<Opening opening="opening-2" />);
  expect(interrupted()).toBe("false");
  fireEvent.keyDown(document.body, { key: "a" });
  expect(interrupted()).toBe("true");
});

it("ignores input before an opening and without one", () => {
  const { rerender } = render(<Opening opening={undefined} />);
  fireEvent.pointerDown(document.body);
  expect(interrupted()).toBe("false");
  rerender(<Opening opening="opening-1" />);
  expect(interrupted()).toBe("false");
});
