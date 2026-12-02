// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const mediaUrl = `https://relay.test/media/${"a".repeat(64)}.mp4`;
const source = `buzz-media://localhost/${encodeURIComponent(mediaUrl)}`;

beforeEach(() => {
  vi.resetModules();
  vi.mocked(invoke).mockReset();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("waits for the native media listener and uses its cancellable stream", async () => {
  let resolve!: (base: string) => void;
  vi.mocked(invoke).mockReturnValue(
    new Promise<string>((ready) => {
      resolve = ready;
    }),
  );
  const { VoiceNoteCard } = await import("./VoiceNoteCard");
  const { container } = render(<VoiceNoteCard source={source} duration={3} />);
  expect(
    screen.getByRole("button", { name: "Play voice note" }),
  ).toBeDisabled();
  expect(container.querySelector("audio")).not.toHaveAttribute("src");
  resolve("http://127.0.0.1:4321/token/");
  await waitFor(() =>
    expect(container.querySelector("audio")).toHaveAttribute(
      "src",
      `http://127.0.0.1:4321/token/${encodeURIComponent(mediaUrl)}`,
    ),
  );
  expect(screen.getByRole("button", { name: "Play voice note" })).toBeEnabled();
});

it("keeps an unavailable uploaded draft removable without falling back to buzz-media", async () => {
  vi.mocked(invoke).mockResolvedValue(null);
  const { VoiceNoteCard } = await import("./VoiceNoteCard");
  const onRemove = vi.fn();
  const { container } = render(
    <VoiceNoteCard source={source} duration={3} onRemove={onRemove} />,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Audio unavailable",
  );
  expect(container.querySelector("audio")).not.toHaveAttribute("src");
  expect(
    screen.getByRole("button", { name: "Play voice note" }),
  ).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Remove voice note" }));
  expect(onRemove).toHaveBeenCalledOnce();
});

it("releases the global active media slot when cancelling a voice note while still loading", async () => {
  vi.mocked(invoke).mockResolvedValue("http://127.0.0.1:4321/token/");
  let rejectPlay!: (reason?: unknown) => void;
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectPlay = reject;
      }),
  );
  const { getActiveMedia, releaseMedia } = await import(
    "../../shared/audio-playback"
  );
  const { VoiceNoteCard } = await import("./VoiceNoteCard");
  const { container } = render(
    <VoiceNoteCard source={source} duration={3} messageId="msg-loading" />,
  );

  try {
    const play = await screen.findByRole("button", { name: "Play voice note" });
    await waitFor(() => expect(play).toBeEnabled());
    fireEvent.click(play);

    const audio = container.querySelector("audio");
    expect(audio).not.toBeNull();
    expect(getActiveMedia()).toEqual({
      element: audio,
      messageId: "msg-loading",
    });

    // Cancel while still loading (audio remains paused so no pause event fires).
    fireEvent.click(
      screen.getByRole("button", { name: "Cancel loading voice note" }),
    );
    expect(getActiveMedia()).toBeUndefined();
    rejectPlay(new Error("aborted"));
  } finally {
    releaseMedia(getActiveMedia()?.element ?? null);
  }
});

it("keeps the active media claim when retrying playback after an error triggers emptied on load()", async () => {
  vi.mocked(invoke).mockResolvedValue("http://127.0.0.1:4321/token/");
  const playSpy = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockRejectedValueOnce(new Error("decode failed"))
    .mockImplementationOnce(() => new Promise<void>(() => {}));
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    this.dispatchEvent(new Event("emptied"));
  });

  const { getActiveMedia, releaseMedia } = await import(
    "../../shared/audio-playback"
  );
  const { VoiceNoteCard } = await import("./VoiceNoteCard");
  const { container } = render(
    <VoiceNoteCard source={source} duration={3} messageId="msg-retry" />,
  );

  try {
    const play = await screen.findByRole("button", { name: "Play voice note" });
    await waitFor(() => expect(play).toBeEnabled());
    fireEvent.click(play);

    const retry = await screen.findByRole("button", {
      name: "Retry voice note",
    });
    expect(getActiveMedia()).toBeUndefined();

    fireEvent.click(retry);
    const audio = container.querySelector("audio");
    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(getActiveMedia()).toEqual({
      element: audio,
      messageId: "msg-retry",
    });
  } finally {
    releaseMedia(getActiveMedia()?.element ?? null);
  }
});
