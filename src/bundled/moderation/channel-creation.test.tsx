// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { communityRequest } from "../../features/communities/api";
import { readPublicRelayInfo } from "../../features/communities/community-icon";
import { saveChannelCreation, useChannelCreation } from "./channel-creation";

vi.mock("../../features/communities/api", () => ({
  communityRequest: vi.fn(),
}));
vi.mock("../../features/communities/community-icon", () => ({
  readPublicRelayInfo: vi.fn(),
}));

const readInfo = vi.mocked(readPublicRelayInfo);
const settings = vi.mocked(communityRequest);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("can retry a failed policy read without sending a settings command", async () => {
  readInfo
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ channel_creation: "members" });
  const { result } = renderHook(() => useChannelCreation("offline.example"));
  await waitFor(() => expect(result.current.readError).toBeDefined());
  await act(async () => {
    await result.current.retry();
  });
  expect(result.current.policy).toBe("members");
  expect(result.current.readError).toBeUndefined();
  expect(settings).not.toHaveBeenCalled();
});

it("revalidates a changed policy while the creation controls stay mounted", async () => {
  vi.useFakeTimers();
  readInfo
    .mockResolvedValueOnce({ channel_creation: "maintainers" })
    .mockResolvedValueOnce({ channel_creation: "members" });
  const { result } = renderHook(() => useChannelCreation("expiry.example"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(result.current.policy).toBe("maintainers");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5 * 60_000);
  });
  expect(result.current.policy).toBe("members");
});

it("confirms an accepted setting with a read started after any older request", async () => {
  let finishOlder!: (info: Record<string, unknown>) => void;
  const older = new Promise<Record<string, unknown>>((resolve) => {
    finishOlder = resolve;
  });
  readInfo
    .mockResolvedValueOnce({ channel_creation: "members" })
    .mockReturnValueOnce(older)
    .mockResolvedValueOnce({ channel_creation: "maintainers" });
  settings.mockResolvedValueOnce({ accepted: true });
  const community = "write-race.example";
  const { result } = renderHook(() => useChannelCreation(community));
  await waitFor(() => expect(result.current.policy).toBe("members"));
  let done: Promise<void> | undefined;
  await act(async () => {
    void result.current.retry();
    done = saveChannelCreation(community, "maintainers");
  });
  expect(readInfo).toHaveBeenCalledTimes(2);
  await act(async () => {
    finishOlder({ channel_creation: "members" });
    await done;
  });
  expect(readInfo).toHaveBeenCalledTimes(3);
  expect(result.current.policy).toBe("maintainers");
});
