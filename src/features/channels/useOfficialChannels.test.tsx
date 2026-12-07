// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { OfficialChannels } from "../relay/contracts";
import { useOfficialChannels } from "./useOfficialChannels";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("refreshes previews only while Official Search is active and aborts on close", async () => {
  vi.useFakeTimers();
  const snapshot: OfficialChannels = {
    status: "complete",
    channels: [
      {
        id: "preview",
        name: "Preview",
        readOnly: true,
        viewerMembership: { pubkey: "viewer", joined: false },
      },
    ],
  };
  const refresh = vi.fn(async (_signal: AbortSignal) => {});
  const channels = {
    officialChannels: () => snapshot,
    readOfficial: vi.fn(async () => snapshot),
    refreshOfficialPreviews: refresh,
  };
  const { rerender } = renderHook(
    ({ active }) => useOfficialChannels(channels, active),
    { initialProps: { active: false } },
  );
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(refresh).not.toHaveBeenCalled();

  rerender({ active: true });
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(refresh).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(refresh).toHaveBeenCalledTimes(2);
  const signal = refresh.mock.calls[1]?.[0];
  expect(signal?.aborted).toBe(false);

  rerender({ active: false });
  expect(signal?.aborted).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("aborts a manual Official retry when Search leaves the Official view", async () => {
  const snapshot: OfficialChannels = { status: "stale", channels: [] };
  const readOfficial = vi.fn(
    async (_options: { signal?: AbortSignal }) => snapshot,
  );
  readOfficial.mockRejectedValueOnce(new Error("offline"));
  const channels = { officialChannels: () => snapshot, readOfficial };
  const { result, rerender } = renderHook(
    ({ active }) => useOfficialChannels(channels, active),
    { initialProps: { active: true } },
  );
  await act(async () => result.current.retry());
  expect(readOfficial).toHaveBeenCalledTimes(2);
  const first = readOfficial.mock.calls[0]?.[0].signal;
  const retry = readOfficial.mock.calls[1]?.[0].signal;
  expect(first?.aborted).toBe(true);
  expect(retry?.aborted).toBe(false);

  rerender({ active: false });
  expect(retry?.aborted).toBe(true);
  expect(readOfficial).toHaveBeenCalledTimes(2);
});
