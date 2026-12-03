import { expect, it } from "vitest";
import { messageHasLink } from "./message-links";

it.each([
  "docs at https://example.com/page today",
  "see [the docs](https://example.com/page)",
  "See [the docs][ref].\n\n[ref]: https://example.com/page",
  "See [REF].\n\n[ref]: https://example.com/page",
  "<https://example.com>",
  "read example.com/notes first",
  `buzz://message?channel=general&id=${"a".repeat(64)}`,
])("finds the link in %s", (content) => {
  expect(messageHasLink(content)).toBe(true);
});

it.each([
  "no links here",
  "mention main.rs and notes.md",
  "inline `https://example.com` code",
  "```\nhttps://example.com\n```",
  "![a diagram](https://example.com/a.png)",
  "[not a link](javascript:alert(1))",
  "https://user:pass@example.com",
  "See [the docs][missing].",
  "[unsafe][ref]\n\n[ref]: javascript:alert(1)",
  "[ref]: https://example.com/page",
])("has no link in %s", (content) => {
  expect(messageHasLink(content)).toBe(false);
});

it("finds a link beside code", () => {
  expect(messageHasLink("run `make` then open https://example.com")).toBe(true);
});
