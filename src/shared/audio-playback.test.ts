// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  claimAudio,
  claimMedia,
  getActiveMedia,
  releaseAudio,
  releaseMedia,
  subscribeActiveMedia,
} from "./audio-playback";

function createMediaElement<T extends "audio" | "video">(tag: T) {
  const element: HTMLMediaElement = document.createElement(tag);
  let paused = false;
  Object.defineProperty(element, "paused", {
    configurable: true,
    get: () => paused,
  });
  const pause = vi.spyOn(element, "pause").mockImplementation(() => {
    paused = true;
  });
  return {
    element: element as HTMLElementTagNameMap[T],
    pause,
    setPaused(next: boolean) {
      paused = next;
    },
  };
}

afterEach(() => {
  releaseMedia(getActiveMedia()?.element ?? null);
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

it("arbitrates a single active media slot across audio, video, and custom stoppers", () => {
  const audio = createMediaElement("audio");
  const video = createMediaElement("video");
  const voiceNote = createMediaElement("audio");
  const stopVoiceNote = vi.fn();

  claimAudio(audio.element, undefined, { messageId: "m-audio" });
  expect(getActiveMedia()).toEqual({
    element: audio.element,
    messageId: "m-audio",
  });

  // Claiming inline video pauses the active audio and takes over the slot.
  claimMedia(video.element, undefined, { messageId: "m-video" });
  expect(audio.pause).toHaveBeenCalledOnce();
  expect(getActiveMedia()).toEqual({
    element: video.element,
    messageId: "m-video",
  });

  // Claiming with a custom stop pauses the active video and uses the custom stop next.
  claimMedia(voiceNote.element, stopVoiceNote, { messageId: "m-voice" });
  expect(video.pause).toHaveBeenCalledOnce();
  expect(getActiveMedia()).toEqual({
    element: voiceNote.element,
    messageId: "m-voice",
  });

  // Re-claiming the same element without a new stop preserves its custom stopper.
  claimMedia(voiceNote.element);
  expect(stopVoiceNote).not.toHaveBeenCalled();

  audio.setPaused(false);
  claimMedia(audio.element, undefined, { messageId: "m-audio-2" });
  expect(stopVoiceNote).toHaveBeenCalledOnce();
  expect(voiceNote.pause).not.toHaveBeenCalled();
  expect(getActiveMedia()).toEqual({
    element: audio.element,
    messageId: "m-audio-2",
  });
});

it("resolves messageId from the nearest message ancestor unless explicitly overridden", () => {
  const row = document.createElement("div");
  row.dataset.messageId = "msg-42";
  const video = createMediaElement("video");
  row.append(video.element);
  document.body.append(row);

  claimMedia(video.element);
  expect(getActiveMedia()).toEqual({
    element: video.element,
    messageId: "msg-42",
  });

  // An explicit undefined messageId (such as a detached reader) opts out of ancestry lookup.
  claimMedia(video.element, undefined, { messageId: undefined });
  expect(getActiveMedia()).toEqual({
    element: video.element,
    messageId: undefined,
  });

  claimMedia(video.element, undefined, { messageId: "msg-explicit" });
  expect(getActiveMedia()).toEqual({
    element: video.element,
    messageId: "msg-explicit",
  });
});

it("releases only when the current owner releases and notifies subscribers on state changes", () => {
  const listener = vi.fn();
  const unsubscribe = subscribeActiveMedia(listener);
  const first = createMediaElement("audio");
  const second = createMediaElement("video");

  try {
    releaseMedia(null);
    releaseMedia(first.element);
    expect(listener).not.toHaveBeenCalled();

    claimAudio(first.element, undefined, { messageId: "m1" });
    expect(listener).toHaveBeenCalledTimes(1);

    // Identical re-claim emits no redundant notification.
    claimAudio(first.element, undefined, { messageId: "m1" });
    expect(listener).toHaveBeenCalledTimes(1);

    // Releasing a non-owner leaves the active slot intact.
    releaseMedia(second.element);
    expect(getActiveMedia()).toEqual({
      element: first.element,
      messageId: "m1",
    });
    expect(listener).toHaveBeenCalledTimes(1);

    // Updating metadata notifies subscribers.
    claimMedia(first.element, undefined, { messageId: "m1-updated" });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(getActiveMedia()?.messageId).toBe("m1-updated");

    // Releasing the active owner clears the slot immediately.
    releaseAudio(first.element);
    expect(getActiveMedia()).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(3);

    unsubscribe();
    claimMedia(second.element, undefined, { messageId: "m2" });
    expect(listener).toHaveBeenCalledTimes(3);
  } finally {
    unsubscribe();
  }
});
