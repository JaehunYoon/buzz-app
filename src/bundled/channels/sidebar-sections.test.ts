import { expect, it } from "vitest";
import type { ChannelSummary } from "../../features/relay/contracts";
import { SIDEBAR_PAGES_SECTION } from "../../features/relay/sidebar-preferences";
import {
  mergeSidebarOrder,
  orderContributedSidebarSections,
  placeContributedSidebarCards,
  isChannelSectionKey,
  isEngaged,
  sidebarDropRowKinds,
  sidebarHome,
  sidebarSections,
  type Engagement,
} from "./sidebar-sections";

it("keeps contributed order stable and lets saved preferences lead", () => {
  const sections = [
    { key: "plugin/a" },
    { key: "plugin/b" },
    { key: "plugin/c" },
  ];
  expect(
    orderContributedSidebarSections(sections, ["plugin/c", "plugin/a"]).map(
      ({ key }) => key,
    ),
  ).toEqual(["plugin/c", "plugin/a", "plugin/b"]);
});

it("keeps plugin cards beside the built-in section they were placed after", () => {
  const builtIns = ["starred", "channels", "dms"];
  const order = (saved: readonly string[], shown = builtIns) => {
    const cards = orderContributedSidebarSections(
      [{ key: "plugin:a" }, { key: "plugin:b" }, { key: "plugin:c" }],
      saved,
    ).map(({ key }) => key);
    const placed = placeContributedSidebarCards(shown, cards, saved);
    return [
      ...shown.map((key, index) => ({ key, index })),
      ...cards.map((key) => ({ key, index: placed.get(key) ?? 0 })),
    ]
      .sort((a, b) => a.index - b.index)
      .map(({ key }) => key);
  };
  // Saved before cards could move among the built-ins: they all follow them.
  expect(order(["plugin:b", "plugin:a"])).toEqual([
    "starred",
    "channels",
    "dms",
    "plugin:b",
    "plugin:a",
    "plugin:c",
  ]);
  const saved = [
    "plugin:a",
    "starred",
    "plugin:b",
    "channels",
    "dms",
    "plugin:c",
  ];
  expect(order(saved)).toEqual(saved);
  // Another device moved Starred last: plugin:b stays right after it.
  expect(order(saved, ["channels", "dms", "starred"])).toEqual([
    "plugin:a",
    "channels",
    "dms",
    "starred",
    "plugin:b",
    "plugin:c",
  ]);
});

it("saves a moved card into the local order without losing hidden keys", () => {
  const builtIns = ["starred", "channels"];
  // An earlier version saved only plugin keys, here with a disabled one.
  const saved = ["plugin:a", "solo-region:x", "plugin:off", "plugin:b"];
  const next = mergeSidebarOrder(
    saved,
    ["plugin:b", "starred", "plugin:a", "channels"],
    builtIns,
  );
  expect(next).toEqual([
    "plugin:b",
    "starred",
    "plugin:a",
    "solo-region:x",
    "plugin:off",
    "channels",
  ]);
  expect(
    [
      ...placeContributedSidebarCards(
        builtIns,
        ["plugin:b", "plugin:a", "plugin:off"],
        next,
      ),
    ]
      .sort(([, a], [, b]) => a - b)
      .map(([key]) => key),
  ).toEqual(["plugin:b", "plugin:a", "plugin:off"]);
});

const row = (
  id: string,
  extra: Partial<ChannelSummary> = {},
): ChannelSummary => ({ id, name: id, ...extra });
it("identifies custom and general channel sections", () => {
  expect(isChannelSectionKey("channels")).toBe(true);
  expect(isChannelSectionKey("group:engineering")).toBe(true);
  expect(isChannelSectionKey("starred")).toBe(false);
  expect(isChannelSectionKey("forums")).toBe(false);
  expect(isChannelSectionKey("dms")).toBe(false);
});
it("allows every kind in Favorites and workspaces, named kinds in Chats, DMs in DMs and nothing in Shared with you", () => {
  for (const [key, kinds] of [
    ["starred", ["solo", "channel", "forum", "dm"]],
    ["group:work", ["solo", "channel", "forum", "dm"]],
    ["solo", ["solo", "channel", "forum"]],
    ["dms", ["dm"]],
    ["channels", []],
    ["forums", []],
  ] as const)
    expect(sidebarDropRowKinds(key)).toEqual(kinds);
  expect(isChannelSectionKey("starred")).toBe(false);
});
it("keeps Starred visible and lists only authorized starred rows", () => {
  expect(
    sidebarSections([]).find(({ key }) => key === "starred")?.rows,
  ).toEqual([]);
  const preferences = {
    sections: [],
    assignments: {},
    starred: ["alpha"],
    muted: [],
  };
  expect(
    sidebarSections([], preferences).find(({ key }) => key === "starred")?.rows,
  ).toEqual([]);
  expect(
    sidebarSections([row("alpha")], preferences).find(
      ({ key }) => key === "starred",
    )?.rows,
  ).toEqual([row("alpha")]);
});
it("intersects groups/stars with active authorized streams and movable DMs", () => {
  const roster = [
    row("star"),
    row("work"),
    row("other"),
    row("archived", { archived: true }),
    row("hidden", { hidden: true }),
    row("home-dm", { channelType: "dm" }),
    row("grouped-dm", { channelType: "dm", participants: ["a", "b"] }),
    row("starred-dm", { channelType: "dm" }),
    row("hidden-dm", { channelType: "dm" }),
    row("forum", { channelType: "forum" }),
    row("grouped-forum", { channelType: "forum" }),
    row("loose-forum", { channelType: "forum" }),
    row("solo", { channelType: "solo" }),
  ];
  const preferences = {
    sections: [{ id: "channels", name: "Channels", icon: ":party:", order: 0 }],
    assignments: {
      star: "channels",
      work: "channels",
      revoked: "channels",
      "grouped-dm": "channels",
      "grouped-forum": "channels",
      "starred-dm": "channels",
      "hidden-dm": "channels",
      other: "missing",
    },
    muted: [],
    starred: [
      "star",
      "archived",
      "hidden",
      "revoked",
      "starred-dm",
      "hidden-dm",
      "forum",
      "solo",
    ],
  };
  const project = (
    channels: readonly ChannelSummary[],
    hiddenDms: ReadonlySet<string> = new Set(),
  ) =>
    sidebarSections(channels, preferences, hiddenDms).map((section) => ({
      key: section.key,
      ids: section.rows.map((channel) => channel.id),
    }));
  const assertExactlyOnce = (
    projection: ReturnType<typeof project>,
    ids: readonly string[],
  ) => {
    const placements = projection.flatMap(({ key, ids: rowIds }) =>
      rowIds.map((id) => ({ id, key })),
    );
    for (const id of ids)
      expect(
        placements.filter((placement) => placement.id === id),
      ).toHaveLength(1);
  };
  const expectedProjection = [
    {
      key: "solo",
      ids: ["loose-forum", "other"],
    },
    { key: "starred", ids: ["forum", "solo", "star", "starred-dm"] },
    { key: "group:channels", ids: ["grouped-dm", "grouped-forum", "work"] },
    { key: "dms", ids: ["home-dm"] },
  ];
  expect(project(roster, new Set(["hidden-dm"]))).toEqual(expectedProjection);
  assertExactlyOnce(project(roster, new Set(["hidden-dm"])), [
    "home-dm",
    "grouped-dm",
    "starred-dm",
  ]);
  expect(
    sidebarSections(roster, preferences).find(
      ({ key }) => key === "group:channels",
    )?.icon,
  ).toBe(":party:");
  // Hidden conversations remain absent even when their saved placement is stale.
  const hiddenProjection = project(
    roster,
    new Set(["starred-dm", "hidden-dm"]),
  );
  const visibleAfterHide = hiddenProjection.flatMap(({ ids }) => ids);
  expect(visibleAfterHide).not.toContain("starred-dm");
  expect(visibleAfterHide).not.toContain("hidden-dm");
  expect(
    project(
      roster.filter((channel) => channel.id !== "starred-dm"),
      new Set(["hidden-dm"]),
    ).find(({ key }) => key === "starred")?.ids,
  ).toEqual(["forum", "solo", "star"]);
  // Shared with you shows only while it has something to triage.
  expect(sidebarSections([])).toEqual([
    { key: "solo", title: "Chats", icon: undefined, rows: [] },
    { key: "starred", title: "Favorites", icon: undefined, rows: [] },
    { key: "dms", title: "DMs", icon: undefined, rows: [] },
  ]);
  expect(
    sidebarSections(roster, undefined, new Set(["hidden-dm"])).flatMap(
      (section) => section.rows.map((channel) => channel.id),
    ),
  ).toEqual([
    // Chats holds every unfiled named conversation, forums included; DMs
    // follow in their own section.
    "forum",
    "grouped-forum",
    "loose-forum",
    "other",
    "solo",
    "star",
    "work",
    "grouped-dm",
    "home-dm",
    "starred-dm",
  ]);
});

it("sorts every section independently with deterministic inactive and tie fallbacks", () => {
  const roster = [
    row("z-id", { name: "same", lastActivityAt: 20 }),
    row("a-id", { name: "Same", lastActivityAt: 20 }),
    row("new", { name: "Zulu", lastActivityAt: 30 }),
    row("quiet-b", { name: "beta" }),
    row("quiet-a", { name: "Alpha" }),
    row("forum-old", {
      name: "Forum old",
      channelType: "forum",
      lastActivityAt: 5,
    }),
    row("forum-new", {
      name: "Forum new",
      channelType: "forum",
      lastActivityAt: 10,
    }),
  ];
  const preferences = {
    sections: [{ id: "work", name: "Work", order: 0 }],
    assignments: {
      "z-id": "work",
      "a-id": "work",
      new: "work",
      "quiet-b": "work",
      "quiet-a": "work",
    },
    starred: [],
    muted: [],
    sort: { "section:work": "recent" as const },
  };
  expect(
    sidebarSections(roster, preferences).map((section) => [
      section.key,
      section.rows.map((channel) => channel.id),
    ]),
  ).toEqual([
    ["solo", ["forum-new", "forum-old"]],
    ["starred", []],
    ["group:work", ["new", "a-id", "z-id", "quiet-a", "quiet-b"]],
    ["dms", []],
  ]);
  // Unsaved, a workspace or Favorites reads as A–Z.
  expect(
    sidebarSections(roster, {
      ...preferences,
      sort: {},
      starred: ["quiet-a", "quiet-b", "new"],
    })
      .find(({ key }) => key === "starred")
      ?.rows.map((channel) => channel.id),
  ).toEqual(["quiet-a", "quiet-b", "new"]);
  // Chats defaults to Recent, and A–Z only when chosen.
  const messages = (sort: Record<string, "recent" | "alpha">) =>
    sidebarSections(roster, { ...preferences, assignments: {}, sort })
      .find(({ key }) => key === "solo")
      ?.rows.map((channel) => channel.id);
  expect(messages({})).toEqual([
    "new",
    "a-id",
    "z-id",
    "forum-new",
    "forum-old",
    "quiet-a",
    "quiet-b",
  ]);
  expect(messages({ solo: "alpha" })).toEqual([
    "quiet-a",
    "quiet-b",
    "forum-new",
    "forum-old",
    "a-id",
    "z-id",
    "new",
  ]);
});
it("Recent places a chat without known activity by when it was created", () => {
  const solo = { channelType: "solo" as const };
  const roster = [
    row("talked", {
      ...solo,
      name: "Talked",
      createdAt: 5,
      lastActivityAt: 25,
    }),
    row("queued-earlier", {
      ...solo,
      name: "Queued earlier",
      createdAt: 40,
      lastActivityAt: 20,
    }),
    row("unknown", { ...solo, name: "Unknown" }),
    row("old-empty", { ...solo, name: "Old empty", createdAt: 10 }),
    row("just-started", { ...solo, name: "Just started", createdAt: 30 }),
  ];
  expect(
    sidebarSections(roster)
      .find(({ key }) => key === "solo")
      ?.rows.map((channel) => channel.id),
  ).toEqual([
    "queued-earlier",
    "just-started",
    "talked",
    "old-empty",
    "unknown",
  ]);
});
it("Star projection is exclusive and retains empty saved groups", () => {
  const channels = [row("alpha"), row("beta")];
  const saved = {
    sections: [{ id: "work", name: "Work", order: 0 }],
    assignments: { beta: "work" },
    starred: ["alpha", "beta"],
    muted: [],
  };
  const placements = (starred: string[]) =>
    sidebarSections(channels, { ...saved, starred }).map((section) => [
      section.key,
      section.rows.map((channel) => channel.id),
    ]);
  expect(placements(saved.starred)).toEqual([
    ["solo", []],
    ["starred", ["alpha", "beta"]],
    ["group:work", []],
    ["dms", []],
  ]);
  expect(placements(["alpha"])).toEqual([
    ["solo", []],
    ["starred", ["alpha"]],
    ["group:work", ["beta"]],
    ["dms", []],
  ]);
  expect(saved.assignments).toEqual({ beta: "work" });
});

it.each(["starred", "section:work", "solo"])(
  "%s sort affects only its own section",
  (key) => {
    // Chats defaults to Recent; Favorites and workspaces default to A–Z.
    const keys = ["starred", "section:work", "solo"];
    const flipped = key === "solo" ? "alpha" : "recent";
    const channels = keys.flatMap((_section, i) => [
      row(`a-${i}`, { name: "Alpha", lastActivityAt: 10 }),
      row(`z-${i}`, { name: "Zulu", lastActivityAt: 20 }),
    ]);
    const sections = sidebarSections(channels, {
      sections: [{ id: "work", name: "Work", order: 0 }],
      assignments: { "a-1": "work", "z-1": "work" },
      starred: ["a-0", "z-0"],
      muted: [],
      sort: { [key]: flipped },
    });
    const byName = ["Alpha", "Zulu"];
    const byRecent = ["Zulu", "Alpha"];
    expect(
      sections.map((section) => section.rows.map((row) => row.name)),
    ).toEqual([
      ...["solo", "starred", "group:work"].map((sectionKey) => {
        const own = sectionKey === "group:work" ? "section:work" : sectionKey;
        const base = own === "solo" ? byRecent : byName;
        return own === key ? [...base].reverse() : base;
      }),
      [],
    ]);
  },
);

it("keeps the Plugins section when only Solo chats show", () => {
  expect(
    sidebarSections(
      [],
      undefined,
      new Set(),
      true,
      new Set(),
      new Set(),
      true,
    ).map((section) => section.key),
  ).toEqual([SIDEBAR_PAGES_SECTION, "solo"]);
});

const me = "viewer";
const engagement = (extra: Partial<Engagement> = {}): Engagement => ({
  mine: new Set([me]),
  posted: new Set(),
  kept: new Set(),
  ...extra,
});
const shared = (id: string, extra: Partial<ChannelSummary> = {}) =>
  row(id, { channelType: "stream", creator: "someone", ...extra });

it.each([
  ["created by the viewer", row("c", { creator: me }), engagement(), true],
  [
    "created by one of the viewer's agents",
    row("c", { creator: "agent" }),
    engagement({ mine: new Set([me, "agent"]) }),
    true,
  ],
  ["with a creator not known yet", row("c"), engagement(), true],
  ["posted in", shared("c"), engagement({ posted: new Set(["c"]) }), true],
  ["kept", shared("c"), engagement({ kept: new Set(["c"]) }), true],
  ["added by someone else and untouched", shared("c"), engagement(), false],
  [
    "added by someone else while the posted read is pending",
    shared("c"),
    engagement({ posted: undefined }),
    true,
  ],
  ["without engagement data", shared("c"), undefined, true],
])("a conversation %s is engaged: %s", (_name, channel, state, engaged) => {
  expect(isEngaged(channel, state)).toBe(engaged);
});

it("homes named conversations by engagement and DMs in DMs", () => {
  expect(sidebarHome(shared("a"), engagement())).toBe("channels");
  expect(sidebarHome(shared("a", { channelType: "solo" }), engagement())).toBe(
    "channels",
  );
  expect(sidebarHome(shared("a", { channelType: "forum" }), engagement())).toBe(
    "channels",
  );
  expect(sidebarHome(shared("a"), engagement({ kept: new Set(["a"]) }))).toBe(
    "solo",
  );
  // A DM someone else started is still a DM.
  expect(sidebarHome(shared("a", { channelType: "dm" }), engagement())).toBe(
    "dms",
  );
});

it("lists Chats, DMs and Shared with you apart, and hides Shared with you when empty", () => {
  const roster = [
    shared("mine", { creator: me, lastActivityAt: 10 }),
    shared("replied", { lastActivityAt: 30 }),
    shared("kept", { lastActivityAt: 20 }),
    shared("new-to-me", { lastActivityAt: 40 }),
    shared("starred-untouched"),
    shared("filed-untouched"),
    shared("dm", { channelType: "dm" }),
  ];
  const preferences = {
    sections: [{ id: "work", name: "Work", order: 0 }],
    assignments: { "filed-untouched": "work" },
    starred: ["starred-untouched"],
    muted: [],
  };
  const lists = (state: Engagement) =>
    Object.fromEntries(
      sidebarSections(
        roster,
        preferences,
        new Set(),
        false,
        new Set(),
        new Set(),
        false,
        state,
      ).map(({ key, title, rows }) => [key, [title, rows.map(({ id }) => id)]]),
    );
  expect(
    lists(
      engagement({ posted: new Set(["replied"]), kept: new Set(["kept"]) }),
    ),
  ).toEqual({
    solo: ["Chats", ["replied", "kept", "mine"]],
    starred: ["Favorites", ["starred-untouched"]],
    "group:work": ["Work", ["filed-untouched"]],
    channels: ["Shared with you", ["new-to-me"]],
    dms: ["DMs", ["dm"]],
  });
  // Engaging empties the pile, which then leaves the sidebar.
  expect(
    lists(
      engagement({
        posted: new Set(["replied", "new-to-me"]),
        kept: new Set(["kept"]),
      }),
    ),
  ).not.toHaveProperty("channels");
});
