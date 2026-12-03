// @vitest-environment jsdom
// has:link must agree with what a message draws: a body counts as having a
// link exactly when MessageMarkdown renders an anchor for it. Unsafe URLs
// (javascript:) are left out: the renderer draws them as an anchor that a
// plugin panel may claim at click time, and has:link counts only links that
// open (message-links.test.ts covers them).
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import type { ConversationExtensions } from "../conversation/contracts";
import { MessageMarkdown } from "../messages/MessageMarkdown";
import { messageHasLink } from "./message-links";

const none: never[] = [];
const empty = { snapshot: () => none, subscribe: () => () => {} };
const extensions = {
  tools: empty,
  inline: empty,
  codeBlocks: empty,
} as unknown as ConversationExtensions;

function drawsAnchor(content: string): boolean {
  const view = render(
    <MessageMarkdown
      row={{
        id: "message",
        channelId: "channel",
        authorId: "author",
        content,
        createdAt: 1,
        mentions: [],
        participants: [],
        attachments: [],
        reactions: [],
        replyCount: 0,
        emoji: [],
      }}
      media={() => undefined}
      onOpenLink={() => false}
      canOpenLink={() => true}
      participantProfiles={new Map()}
      extensions={extensions}
    />,
    { wrapper: ToastProvider },
  );
  const found = view.container.querySelector("a[href]") !== null;
  cleanup();
  return found;
}

afterEach(() => vi.restoreAllMocks());

it.each([
  "see [the docs](https://example.com/page)",
  "See [the docs][ref].\n\n[ref]: https://example.com/page",
  "See [ref].\n\n[ref]: https://example.com/page",
  "See [the docs][missing].",
  "[ref]: https://example.com/page",
  "docs at https://example.com/page today",
  "read example.com/notes first",
  "inline `https://example.com` code",
  "![a diagram](https://example.com/a.png)",
  "no links here",
])("has:link matches the rendered message for %j", (content) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(messageHasLink(content)).toBe(drawsAnchor(content));
});
