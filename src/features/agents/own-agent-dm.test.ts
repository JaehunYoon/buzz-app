import { describe, expect, it } from "vitest";
import { ownAgentDm, ownAgentDmPending } from "./own-agent-dm";

describe("ownAgentDm", () => {
  const viewer = "v".repeat(64);
  const agent = "a".repeat(64);
  const dm = (members: string[], channelType = "dm") => ({
    channelType,
    members,
  });
  const choices = (choice?: { managed?: boolean; messageable?: boolean }) => ({
    selectable: choice
      ? [{ pubkey: agent, name: "Agent", ...choice }]
      : ([] as { pubkey: string }[]),
  });
  it.each([
    ["an owned local agent", { managed: true }, agent],
    ["an owned hosted agent", { managed: false, messageable: true }, agent],
    ["another owner's catalog agent", { managed: false }, undefined],
    ["an archived or deleting agent", undefined, undefined],
  ] as const)("in a DM with %s", (_label, choice, expected) => {
    expect(
      ownAgentDm(
        dm([viewer, agent]),
        viewer,
        choices(choice) as Parameters<typeof ownAgentDm>[2],
      ),
    ).toBe(expected);
  });
  it("refuses a group DM, a Solo chat, someone else's DM and no viewer", () => {
    const owned = choices({ managed: true }) as Parameters<
      typeof ownAgentDm
    >[2];
    expect(ownAgentDm(dm([viewer, agent, "c".repeat(64)]), viewer, owned)).toBe(
      undefined,
    );
    expect(ownAgentDm(dm([viewer, agent], "solo"), viewer, owned)).toBe(
      undefined,
    );
    expect(ownAgentDm(dm(["c".repeat(64), agent]), viewer, owned)).toBe(
      undefined,
    );
    expect(ownAgentDm(dm([viewer, agent]), undefined, owned)).toBe(undefined);
    expect(
      ownAgentDm({ ...dm([viewer, agent]), archived: true }, viewer, owned),
    ).toBe(undefined);
  });
});

describe("ownAgentDmPending", () => {
  const viewer = "v".repeat(64);
  const other = "a".repeat(64);
  const dm = { channelType: "dm", members: [viewer, other] };
  const loading = { pending: true, selectable: [] as { pubkey: string }[] };
  const pending = (
    channel: Parameters<typeof ownAgentDmPending>[0],
    choices: Pick<Parameters<typeof ownAgentDmPending>[2], "pending"> & {
      complete?: boolean;
      error?: string;
      selectable: { pubkey: string; managed?: boolean }[];
    },
    profiles: Parameters<typeof ownAgentDmPending>[3] = new Map(),
    metadata: (pubkey: string) => boolean = () => false,
  ) =>
    ownAgentDmPending(
      channel,
      viewer,
      choices as unknown as Parameters<typeof ownAgentDmPending>[2],
      profiles,
      metadata,
    );
  it("waits while discovery runs and the other member is not a known person", () => {
    expect(pending(dm, loading)).toBe(true);
    expect(
      pending(dm, loading, new Map([[other, { isAgent: true }]]), () => true),
    ).toBe(true);
  });
  it("does not take a name that arrives before the profile for a person", () => {
    // A verified name can be shown before the kind-0 profile loads.
    expect(pending(dm, loading, new Map([[other, {}]]))).toBe(true);
    expect(pending(dm, loading, new Map([[other, {}]]), () => true)).toBe(
      false,
    );
  });
  it("does not wait for a person, once discovery ends, or for another kind of chat", () => {
    expect(pending(dm, loading, new Map([[other, {}]]), () => true)).toBe(
      false,
    );
    expect(pending(dm, { ...loading, pending: false })).toBe(false);
    expect(pending({ ...dm, channelType: "solo" }, loading)).toBe(false);
    expect(
      pending({ ...dm, members: [viewer, other, "c".repeat(64)] }, loading),
    ).toBe(false);
    expect(pending({ ...dm, archived: true }, loading)).toBe(false);
    expect(pending(undefined, loading)).toBe(false);
  });
  it("keeps waiting when discovery ended with an error and found no agent", () => {
    const failed = {
      pending: false,
      complete: false,
      error: "Could not load agents.",
      selectable: [] as { pubkey: string }[],
    };
    expect(pending(dm, failed)).toBe(true);
    // A known person, or a loaded agent list that simply lacks it, is decided.
    expect(pending(dm, failed, new Map([[other, {}]]), () => true)).toBe(false);
    expect(pending(dm, { ...failed, complete: true })).toBe(false);
  });
  it("is decided once the agent is the viewer's", () => {
    expect(
      pending(dm, {
        pending: true,
        selectable: [{ pubkey: other, managed: true }],
      }),
    ).toBe(false);
  });
});
