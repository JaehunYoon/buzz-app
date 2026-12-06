// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { createRef } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, onTestFinished, test } from "vitest";
import { SidebarList } from "./SidebarList";

afterEach(cleanup);

test("the sidebar list fades only the edges with rows scrolled past them", () => {
  const ref = createRef<HTMLElement>();
  render(
    <SidebarList navigation={{ label: "Conversations", ref }}>
      <span>Row</span>
    </SidebarList>,
  );
  const list = screen.getByRole("navigation", { name: "Conversations" });
  expect(ref.current).toBe(list);
  expect(list).toHaveAttribute("data-scroll-fade", "scrolled");
  // At rest with nothing past either edge, the list stays crisp.
  expect(list).not.toHaveAttribute("data-overflow-start");
  expect(list).not.toHaveAttribute("data-overflow-end");
  Object.defineProperty(list, "scrollHeight", { value: 300 });
  Object.defineProperty(list, "clientHeight", { value: 100 });
  fireEvent.scroll(list);
  expect(list).not.toHaveAttribute("data-overflow-start");
  expect(list).toHaveAttribute("data-overflow-end");
  list.scrollTop = 200;
  fireEvent.scroll(list);
  expect(list).toHaveAttribute("data-overflow-start");
  expect(list).not.toHaveAttribute("data-overflow-end");
});

test("the sidebar list is measured once a frame, not on mount or once a change", async () => {
  let height = 100;
  let reads = 0;
  // Counts reads from the first commit on, before the list element exists.
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get: () => {
      reads++;
      return height;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 100,
  });
  onTestFinished(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
    Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  });
  const { rerender } = render(
    <SidebarList navigation={{ label: "Conversations" }}>
      <span>Row 0</span>
    </SidebarList>,
  );
  const list = screen.getByRole("navigation", { name: "Conversations" });
  expect(reads).toBe(0);
  for (let rows = 1; rows <= 5; rows++) {
    height = 100 + rows * 40;
    rerender(
      <SidebarList navigation={{ label: "Conversations" }}>
        {Array.from({ length: rows + 1 }, (_, i) => `Row ${i}`).map((name) => (
          <span key={name}>{name}</span>
        ))}
      </SidebarList>,
    );
    // Each change is delivered before the next one, as after separate commits.
    await Promise.resolve();
  }
  expect(reads).toBe(0);
  await new Promise(requestAnimationFrame);
  expect(reads).toBe(1);
  expect(list).toHaveAttribute("data-overflow-end");
});
