import { expect } from "./playwright-test.mjs";

// The virtualized list reports every loaded top-level reply, including items
// outside the mounted pixel window.
export const expectThreadOwners = (history, count) =>
  expect(history.locator("ol[data-total-top-level]")).toHaveAttribute(
    "data-total-top-level",
    String(count),
  );
