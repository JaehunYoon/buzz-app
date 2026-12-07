// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { communityRequest } from "../../features/communities/api";
import { readPublicRelayInfo } from "../../features/communities/community-icon";
import {
  saveChannelCreation,
  useChannelCreation,
  useSharedChannelCreation,
} from "./channel-creation";
import type { CommunityMembership, MembershipSnapshot } from "./membership";

vi.mock("../../features/communities/api", () => ({
  communityRequest: vi.fn(),
}));
vi.mock("../../features/communities/community-icon", () => ({
  readPublicRelayInfo: vi.fn(),
}));

const readInfo = vi.mocked(readPublicRelayInfo);
const settings = vi.mocked(communityRequest);

it("offers shared creation while a restricted community's roster is unavailable", async () => {
  readInfo.mockResolvedValue({ channel_creation: "maintainers" });
  const roster: MembershipSnapshot = {
    status: "ready",
    members: null,
    refreshing: false,
  };
  const membership = {
    snapshot: () => roster,
    subscribe: () => () => true,
    ensure: vi.fn(() => () => {}),
    refresh: vi.fn(async () => {}),
    dispose: vi.fn(),
  } satisfies CommunityMembership;
  const { result } = renderHook(() =>
    useSharedChannelCreation("missing-roster.example", membership),
  );
  await act(async () => {});
  expect(membership.ensure).toHaveBeenCalled();
  expect(result.current.allowed).toBe(true);
});

it("keeps shared creation available when the relay publishes no policy", async () => {
  readInfo.mockResolvedValue({});
  const { result } = renderHook(() => ({
    creation: useSharedChannelCreation("legacy-creation.example", undefined),
    discovery: useChannelCreation("legacy-creation.example"),
  }));
  await waitFor(() => expect(result.current.discovery.policy).toBe("members"));
  expect(result.current.creation.allowed).toBe(true);
  expect(result.current.discovery.supportsPolicyEdits).toBe(false);
});

it("loads a roster only while shared creation depends on the viewer's role", async () => {
  vi.useFakeTimers();
  readInfo
    .mockResolvedValueOnce({ channel_creation: "members" })
    .mockResolvedValueOnce({ channel_creation: "maintainers" })
    .mockResolvedValueOnce({ channel_creation: "members" });
  const release = vi.fn();
  const roster: MembershipSnapshot = {
    status: "ready",
    members: [{ pubkey: "a".repeat(64), role: "owner", grants: [] }],
    refreshing: false,
  };
  const membership = {
    snapshot: () => roster,
    subscribe: () => () => true,
    ensure: vi.fn(() => release),
    refresh: vi.fn(async () => {}),
    dispose: vi.fn(),
  } satisfies CommunityMembership;
  const { result } = renderHook(() =>
    useSharedChannelCreation("conditional-roster.example", membership),
  );
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(result.current.allowed).toBe(true);
  expect(membership.ensure).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(5 * 60_000));
  expect(result.current.allowed).toBe(false);
  expect(membership.ensure).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(5 * 60_000));
  expect(result.current.allowed).toBe(true);
  expect(release).toHaveBeenCalledTimes(1);
});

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
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ channel_creation: "members" });
  const { result } = renderHook(() => useChannelCreation("expiry.example"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(result.current.policy).toBe("maintainers");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5 * 60_000);
  });
  expect(result.current.policy).toBe("maintainers");
  expect(result.current.readError).toBeDefined();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5 * 60_000);
  });
  expect(result.current.policy).toBe("members");
  expect(result.current.readError).toBeUndefined();
});

it("revalidates creation policy after the wall clock moves backwards", async () => {
  vi.useFakeTimers();
  readInfo
    .mockResolvedValueOnce({ channel_creation: "maintainers" })
    .mockResolvedValueOnce({ channel_creation: "members" })
    .mockResolvedValueOnce({ channel_creation: "maintainers" });
  const { result } = renderHook(() =>
    useChannelCreation("clock-shift.example"),
  );
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(result.current.policy).toBe("maintainers");
  vi.setSystemTime(Date.now() - 60 * 60_000);
  await act(async () => vi.advanceTimersByTimeAsync(5 * 60_000));
  expect(result.current.policy).toBe("members");
  await act(async () => vi.advanceTimersByTimeAsync(5 * 60_000));
  expect(result.current.policy).toBe("maintainers");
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

it("keeps the verified restriction when a save readback omits policy", async () => {
  readInfo
    .mockResolvedValueOnce({ channel_creation: "maintainers" })
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ channel_creation: "members" });
  settings.mockResolvedValueOnce({ accepted: true });
  const community = "omitted-policy.example";
  const { result } = renderHook(() => useChannelCreation(community));
  await waitFor(() => expect(result.current.policy).toBe("maintainers"));

  await act(async () => {
    await expect(saveChannelCreation(community, "members")).rejects.toThrow(
      "its policy could not be refreshed",
    );
  });
  expect(result.current.policy).toBe("maintainers");
  expect(result.current.readError).toBeDefined();
  expect(result.current.supportsPolicyEdits).toBe(false);

  await act(async () => {
    await result.current.retry();
  });
  expect(result.current.policy).toBe("maintainers");
  expect(result.current.readError).toBeDefined();

  await act(async () => {
    await result.current.retry();
  });
  expect(result.current.policy).toBe("members");
  expect(result.current.readError).toBeUndefined();
  expect(result.current.supportsPolicyEdits).toBe(true);
});

it("reports an accepted save as unconfirmed when discovery reports the other policy", async () => {
  readInfo
    .mockResolvedValueOnce({ channel_creation: "members" })
    .mockResolvedValueOnce({ channel_creation: "members" });
  settings.mockResolvedValueOnce({ accepted: true });
  const community = "policy-propagation.example";
  const { result } = renderHook(() => useChannelCreation(community));
  await waitFor(() => expect(result.current.policy).toBe("members"));
  await act(async () => {
    await expect(saveChannelCreation(community, "maintainers")).rejects.toThrow(
      "has not reported the requested policy",
    );
  });
  expect(result.current.policy).toBe("members");
});
