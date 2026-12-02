// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getActiveMedia, releaseMedia } from "../../shared/audio-playback";
import type { ChannelMessage } from "../relay/contracts";
import { MediaAttachment } from "./MediaAttachment";
import { getLentMediaMessageIds } from "./MessageAttachments";
import { MessageRow } from "./MessageRow";

const setPaused = (video: HTMLMediaElement, paused: boolean) =>
  Object.defineProperty(video, "paused", { configurable: true, value: paused });

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    setPaused(this, false);
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    if (this.paused) return;
    setPaused(this, true);
    this.dispatchEvent(new Event("pause"));
  });
});

afterEach(() => {
  releaseMedia(getActiveMedia()?.element ?? null);
  cleanup();
  vi.restoreAllMocks();
});

const video = {
  kind: "video" as const,
  url: "https://files.test/demo.mp4",
  name: "demo.mp4",
};
const image = (name: string) => ({
  kind: "image" as const,
  url: `https://files.test/${name}.png`,
  name: `${name}.png`,
});
const file = {
  kind: "file" as const,
  url: "https://files.test/report.pdf",
  name: "report.pdf",
};
const audio = {
  kind: "audio" as const,
  url: "https://files.test/voice.mp3",
  name: "voice.mp3",
};
const media = (url: string) =>
  `/api/relay/media?url=${encodeURIComponent(url)}`;

function row(
  attachments: ChannelMessage["attachments"],
  props: Partial<Parameters<typeof MessageRow>[0]> = {},
) {
  return (
    <MessageRow
      row={{
        id: "root",
        channelId: "channel",
        authorId: "author",
        audience: "details",
        content: "Findings brief\n\nMore of the findings follow.",
        createdAt: 1,
        mentions: [],
        participants: [],
        attachments,
        reactions: [],
        replyCount: 0,
      }}
      profile={{ name: "author" }}
      media={media}
      onOpenLink={() => false}
      day={false}
      retry={undefined}
      {...props}
    />
  );
}

it("keeps a details message's attachments under it as it expands in place", () => {
  render(row([video, image("one"), file, audio]));
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByText("More of the findings follow.")).toBeInTheDocument();
  // The row's own list, once: nothing draws a second copy.
  expect(screen.getAllByRole("button", { name: "Play video" })).toHaveLength(1);
  expect(screen.getAllByText("report.pdf")).toHaveLength(1);
  expect(document.querySelectorAll("audio")).toHaveLength(1);
  expect(document.querySelectorAll('img[src*="one.png"]')).toHaveLength(1);
});

it("holds active playback and lent handoff identity while a reader borrows the row's video", () => {
  const chat = render(row([video]));
  const brief = document.querySelector("video");
  if (!brief) throw new Error("Missing brief video");
  fireEvent.click(screen.getByRole("button", { name: "Play video" }));
  expect(getActiveMedia()).toEqual({ element: brief, messageId: "root" });
  expect(getLentMediaMessageIds().has("root")).toBe(false);

  // The sheet over the composer draws the reader outside the row.
  const reader = render(
    <MediaAttachment
      attachment={video}
      media={media}
      handoff={{ messageId: "root", reader: true }}
    />,
  );
  // The reader shows the row's own player, which plays on and keeps the row's
  // lent handoff active even if playback pauses inside the reader.
  expect(reader.container.querySelector("video")).toBe(brief);
  expect(chat.container.contains(brief)).toBe(false);
  expect(brief.paused).toBe(false);
  expect(getLentMediaMessageIds().has("root")).toBe(true);
  act(() => brief.pause());
  expect(getActiveMedia()).toBeUndefined();
  expect(getLentMediaMessageIds().has("root")).toBe(true);

  act(() => {
    void brief.play();
  });
  reader.unmount();
  expect(chat.container.contains(brief)).toBe(true);
  expect(brief.paused).toBe(false);
  expect(getLentMediaMessageIds().has("root")).toBe(false);
  expect(getActiveMedia()).toEqual({ element: brief, messageId: "root" });
});

it("lends a reader the video the chat plays, with the message also shown as its thread's root", () => {
  const chat = render(row([video]));
  const played = chat.container.querySelector("video");
  if (!played) throw new Error("Missing brief video");
  // The thread's root draws the message as a second brief, newer than the
  // chat's.
  const thread = render(row([video]));
  fireEvent.click(
    within(chat.container).getByRole("button", { name: "Play video" }),
  );
  const open = () =>
    render(
      <MediaAttachment
        attachment={video}
        media={media}
        handoff={{ messageId: "root", reader: true }}
      />,
    );
  let reader = open();
  expect(reader.container.querySelector("video")).toBe(played);
  expect(played.paused).toBe(false);
  reader.unmount();
  expect(chat.container.contains(played)).toBe(true);

  // Closing the thread leaves the chat's brief to lend.
  thread.unmount();
  reader = open();
  expect(reader.container.querySelector("video")).toBe(played);
  expect(played.paused).toBe(false);
  reader.unmount();
  expect(chat.container.contains(played)).toBe(true);
});

it("opens the reader's media menu on a right-click of the video it borrows", () => {
  // In one tree, as the app draws the sheet over the composer, so React
  // routes the video's events by where it rendered it.
  const reader = (
    <MediaAttachment
      attachment={video}
      media={media}
      handoff={{ messageId: "root", reader: true }}
    />
  );
  const chat = render(<div>{row([video])}</div>);
  chat.rerender(
    <div>
      {row([video])}
      <section aria-label="Reader">{reader}</section>
    </div>,
  );
  const borrowed = screen
    .getByRole("region", { name: "Reader" })
    .querySelector("video");
  if (!borrowed) throw new Error("Missing borrowed video");
  fireEvent.contextMenu(borrowed, { clientX: 10, clientY: 10 });
  expect(
    screen.getByRole("menuitem", { name: "Copy video URL" }),
  ).toBeInTheDocument();
});

it("releases a plugin player's active media claim when MessageAttachments unmounts, without releasing a lent reader player", () => {
  const emptyList: never[] = [];
  const attachmentRenderers = [
    {
      key: "test-plugin:audio-card",
      pluginId: "test-plugin",
      revision: "1",
      id: "audio-card",
      title: "Audio card",
      matches: (item: ChannelMessage["attachments"][number]) =>
        item.kind === "audio",
      component: ({ source }: { source: string }) => (
        // biome-ignore lint/a11y/useMediaCaption: synthetic plugin media element in test.
        <audio src={source} controls />
      ),
    },
  ];
  const pluginExtensions = {
    tools: { snapshot: () => emptyList, subscribe: () => () => {} },
    inline: { snapshot: () => emptyList, subscribe: () => () => {} },
    attachments: {
      snapshot: () => attachmentRenderers,
      subscribe: () => () => {},
    },
  };

  const view = render(row([audio], { extensions: pluginExtensions }));
  const pluginAudio = view.container.querySelector("audio");
  if (!pluginAudio) throw new Error("Missing plugin audio");
  act(() => {
    void pluginAudio.play();
  });
  expect(getActiveMedia()).toEqual({
    element: pluginAudio,
    messageId: "root",
  });

  // Unmounting the whole row/MessageAttachments must immediately release the slot.
  view.unmount();
  expect(getActiveMedia()).toBeUndefined();

  // By contrast, unmounting a second MessageAttachments for the same message
  // (e.g. closing a thread whose root is also playing in the channel or borrowed
  // by a reader outside this list) keeps that active claim intact.
  const chat = render(row([video]));
  const threadRoot = render(row([video]));
  const brief = chat.container.querySelector("video");
  if (!brief) throw new Error("Missing brief video");
  fireEvent.click(
    within(chat.container).getByRole("button", { name: "Play video" }),
  );
  const reader = render(
    <MediaAttachment
      attachment={video}
      media={media}
      handoff={{ messageId: "root", reader: true }}
    />,
  );
  expect(reader.container.contains(brief)).toBe(true);
  expect(getActiveMedia()).toEqual({ element: brief, messageId: "root" });
  threadRoot.unmount();
  expect(getActiveMedia()).toEqual({ element: brief, messageId: "root" });
  reader.unmount();
  chat.unmount();
});
