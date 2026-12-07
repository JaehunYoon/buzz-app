// Local-only diagnostic: ephemeral signed relay evidence, no account or live agent.
// Pollen, the viewer's own agent, is a Guest (Viewing only) in private #launch,
// so a send addressed to it offers "Ask in a Solo chat". The relay here answers
// a Solo create (kind 9007) with the chat its tags name, as a real relay does.
// Match the host entry: establish layer order before product component imports.
import "../../src/shared/styles/globals.css";
import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { Context } from "@deepseek-ai/cordis";
import { schnorr } from "@noble/curves/secp256k1.js";
import { getPublicKey } from "nostr-tools";
import { bytesToHex } from "nostr-tools/utils";
import { createRelaySession } from "../../src/features/relay/session";
import {
  keypair,
  signed,
  metadata,
  roster,
  message,
  bounds,
  summary,
  profile,
} from "../../src/features/relay/testing";
import { eventDto, type RelayEvent } from "../../src/features/relay/events";
import { PublishRejected } from "../../src/features/relay/outbox";
import type { LiveCallbacks } from "../../src/features/relay/live";
import { matchesEvent } from "../../src/features/relay/projection";
import { threadBinding } from "../../src/features/relay/thread-window";
import { agentAvatars } from "../../src/features/agents/avatar-packs";
import { localAgentsFixture } from "../../src/features/agents/local-testing";
import { setDefaultAgent } from "../../src/features/solo/default-agent";
import { useKeyboardFocusVisibility } from "../../src/shared/design-system/useKeyboardFocusVisibility";
import { PagesService } from "../../src/features/pages/service";
import { PanelsService } from "../../src/features/panels/service";
import { ConversationService } from "../../src/features/conversation/service";
import {
  provideNavigation,
  type PageNavigation,
} from "../../src/features/navigation/service";
import { ChannelsPage } from "../../src/bundled/channels/ChannelsPage";
import { PrimarySidebar } from "../../src/app/shell/sidebar-section-testing";
import { ChannelNavigationProvider } from "../../src/features/channel-navigation/ChannelNavigationState";
import { ToastProvider } from "../../src/shared/design-system/ui/Toast";
import { Button } from "../../src/shared/design-system/ui/Button";
import * as mentions from "../../src/bundled/mentions";
import { MESSAGE_TOKENS_TAG } from "../../src/features/messages/message-tokens";
import {
  composerSchema,
  projectComposerDocument,
} from "../../src/features/messages/composer-document";
import {
  composerTokenText,
  type ComposerToken,
} from "../../src/features/messages/composer-token";
import { writeView } from "../../src/shared/view-state";

const params = new URLSearchParams(location.search);
// `guest=outside`: Pollen isn't in #launch at all.
const outside = params.get("guest") === "outside";
// `guest=cold`: the app starts from #launch's saved membership, as on launch,
// and the relay answers for its roster only after "Confirm membership".
const cold = params.get("guest") === "cold";
// `guest=other`: Pollen is Viewing only in #launch, but someone else owns it.
const other = params.get("guest") === "other";
// `guest=forged`: Pollen's profile names the viewer as its owner, but the
// owner signature is someone else's, so the claim is false.
const forged = params.get("guest") === "forged";
// `refuse`: the relay refuses role changes, as for a viewer no longer an admin.
const refuse = params.has("refuse");
// `refuse-create`: the relay refuses to make a Solo chat (kind 9007).
// `refuse-create=held`: it answers only when the walk calls `refuseCreate()`.
const refuseCreate = params.has("refuse-create");
let releaseRefusal = () => {};
const refusal =
  params.get("refuse-create") === "held"
    ? new Promise<void>((resolve) => {
        releaseRefusal = resolve;
      })
    : undefined;
Object.assign(window, { refuseCreate: () => releaseRefusal() });
// `refuse-question`: the relay makes the Solo chat but refuses the question
// (kind 9) sent in it, until the walk calls `acceptQuestions()`.
const refuseQuestion = params.has("refuse-question");
let questionsAccepted = false;
Object.assign(window, {
  acceptQuestions: () => {
    questionsAccepted = true;
  },
});
// `files`: the composer can attach files; uploads never finish.
const files = params.has("files");
// `chips`: #launch's saved draft holds a skill and a folder chip.
const chips = params.has("chips");
let confirmMembership = () => {};
const confirmed = cold
  ? new Promise<void>((resolve) => {
      confirmMembership = resolve;
    })
  : undefined;

// `shared`: a second page of the same browser. The viewer, their agent, the
// channels and the Solo chat with the agent are fixed, so two pages share one
// account's saved questions, and the chat already exists on each page's relay.
const shared = params.has("shared");
// `gate`: a send gate plugin that takes Solo questions and saves each handle in
// its own browser storage, as a plugin that must remember it across a reload
// does. `releaseSaved()` sends what it saved.
const gate = params.has("gate");
const fixedKey = (fill: number) => {
  const secret = new Uint8Array(32).fill(fill);
  return { secret, pubkey: getPublicKey(secret) };
};
const viewer = shared ? fixedKey(21) : keypair(),
  authority = keypair(),
  agent = shared ? fixedKey(22) : keypair();
const origin = "https://guest-agent-solo-ask.example";
const launch = shared
    ? "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    : crypto.randomUUID(),
  design = shared
    ? "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    : crypto.randomUUID();
const soloChat = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const rootMessage = message(
  viewer,
  launch,
  "Should we launch on Thursday?",
  1_700_000_000,
);
const reply = message(
  viewer,
  launch,
  "Thursday works if the final review is complete. Morgan owns the checklist.",
  1_700_000_001,
  [["e", rootMessage.id, "", "reply"]],
);
const ownerSignature = bytesToHex(
  schnorr.sign(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(`nostr:agent-auth:${agent.pubkey}:`),
      ),
    ),
    (other || forged ? authority : viewer).secret,
  ),
);
const events: RelayEvent[] = [
  metadata(authority, launch, "launch", undefined, [
    ["private"],
    ["t", "stream"],
  ]),
  signed(authority, {
    kind: 39001,
    content: "",
    created_at: 1_700_000_000,
    tags: [
      ["d", launch],
      ["p", viewer.pubkey, "owner"],
    ],
  }),
  signed(authority, {
    kind: 39002,
    content: "",
    created_at: 1_700_000_000,
    tags: [
      ["d", launch],
      ["p", viewer.pubkey, "", "owner"],
      ...(outside ? [] : [["p", agent.pubkey, "", "guest"]]),
    ],
  }),
  metadata(authority, design, "design", undefined, [["t", "stream"]]),
  roster(authority, design, [viewer.pubkey]),
  rootMessage,
  reply,
  summary(authority, launch, rootMessage.id, {
    reply_count: 1,
    participants: [viewer.pubkey],
  }),
  profile(viewer, { name: "You" }),
  // Read through the relay's checks, as a relay read is, so its owner
  // attestation is verified.
  eventDto(
    signed(agent, {
      kind: 0,
      content: JSON.stringify({ name: "Pollen", bot: true }),
      created_at: 1_700_000_000,
      tags: [["auth", (other ? authority : viewer).pubkey, "", ownerSignature]],
    }),
  ),
];
const local = localAgentsFixture(
  other || forged
    ? []
    : [
        {
          pubkey: agent.pubkey,
          name: "Pollen",
          relayUrl: origin,
          owner: viewer.pubkey,
          picture: agentAvatars[1]?.url ?? "",
        },
      ],
);
const launchSaved = events.filter(
  (event) =>
    event.kind >= 39000 &&
    event.kind <= 39002 &&
    event.tags.some(([tag, value]) => tag === "d" && value === launch),
);
/** Messages the relay took in Solo chats, with their signed chips. */
const soloMessages: { channel: string; content: string; tokens?: string }[] =
  [];
Object.assign(window, { soloMessages });
/** Who each of those messages notifies, by its `p` tags. */
const soloRecipients: string[][] = [];
Object.assign(window, { soloRecipients });
/** Solo chats the relay has created, for the walk to count. */
const soloCreates: {
  id: string;
  name: string;
  about: string;
  members: string[];
  labels: string[];
}[] = [];
Object.assign(window, { soloCreates });
/** What the relay took in #launch, as the walk checks it: each message's
 * notified `p` keys and its `mention` references, and Pollen's place in the
 * signed roster. */
const launchPosts: {
  content: string;
  notified: string[];
  referenced: string[];
}[] = [];
Object.assign(window, {
  launchPosts,
  pollen: agent.pubkey,
  pollenRole: () =>
    events
      .find(
        (event) =>
          event.kind === 39002 &&
          event.tags.some(([tag, value]) => tag === "d" && value === launch),
      )
      ?.tags.find(
        ([tag, value]) => tag === "p" && value === agent.pubkey,
      )?.[3] ?? null,
});
let clock = 1_700_000_100;
/** The relay applies a kind 9000 to its signed roster. An agent with an
 * owner is stored as `bot`, the relay's ordinary role for agents. */
function grant(event: RelayEvent) {
  const [, id] = event.tags.find(([tag]) => tag === "h") ?? [];
  const [, key] = event.tags.find(([tag]) => tag === "p") ?? [];
  const [, role = "member"] = event.tags.find(([tag]) => tag === "role") ?? [];
  const at = events.findIndex(
    (item) =>
      item.kind === 39002 &&
      item.tags.some(([tag, value]) => tag === "d" && value === id),
  );
  const old = events[at];
  if (!old || !key) return;
  events[at] = signed(authority, {
    kind: 39002,
    content: "",
    created_at: clock++,
    tags: [
      ...old.tags.filter(([tag, value]) => !(tag === "p" && value === key)),
      ["p", key, "", role === "member" && key === agent.pubkey ? "bot" : role],
    ],
  });
}
/** The relay makes the chat a kind 9007 names: its creator owns it, and the
 * `p` members join in the create (agents as `bot`). */
function create(event: RelayEvent) {
  const id = event.tags.find(([tag]) => tag === "h")?.[1] ?? "";
  const name = event.tags.find(([tag]) => tag === "name")?.[1] ?? "";
  const members = event.tags.flatMap(([tag, value]) =>
    tag === "p" && value ? [value] : [],
  );
  const labels = event.tags.filter(([tag]) => tag === "t");
  const about = event.tags.find(([tag]) => tag === "about")?.[1] ?? "";
  soloCreates.push({
    id,
    name,
    about,
    members,
    labels: labels.map(([, label]) => label ?? ""),
  });
  events.push(
    metadata(authority, id, name, clock++, [
      ["private"],
      ["t", "stream"],
      ...labels,
      ["P", event.pubkey],
      ...(about ? [["about", about]] : []),
    ]),
    signed(authority, {
      kind: 39002,
      content: "",
      created_at: clock++,
      tags: [
        ["d", id],
        ["p", event.pubkey, "", "owner"],
        ...members.map((key) => ["p", key, "", "bot"]),
      ],
    }),
  );
}
if (shared && !params.has("new-solo-review")) {
  // The chat an earlier ask from #launch made, as the relay holds it.
  create(
    signed(viewer, {
      kind: 9007,
      content: "",
      created_at: 1_700_000_050,
      tags: [
        ["h", soloChat],
        ["name", "launch-ask-pollen"],
        [
          "about",
          `Questions for Pollen from #launch: buzz://channel/${launch}`,
        ],
        ["t", "buzz.solo"],
        ["t", `buzz.ask:${launch}`],
        ["p", agent.pubkey],
      ],
    }),
  );
  // Made before the walk began: not one the walk counts.
  soloCreates.pop();
}
let outboxRecords: Parameters<
  NonNullable<
    NonNullable<Parameters<typeof createRelaySession>[1]>["outboxStorage"]
  >["save"]
>[0] = [];
let live: LiveCallbacks | undefined;
const owner = createRelaySession(
  {
    viewer: viewer.pubkey,
    relayAuthor: authority.pubkey,
    scope: origin,
    channelIdentity: true,
    media: () => undefined,
    subscribe(callbacks) {
      live = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
    ...(files ? { uploadAttachment: () => new Promise<never>(() => {}) } : {}),
    query: async (filters) => {
      if (
        confirmed &&
        launchSaved.some((event) =>
          filters.some((filter) => matchesEvent(event, filter)),
        )
      )
        await confirmed;
      const found = events.filter((event) =>
        filters.some(
          (filter) =>
            matchesEvent(event, filter) ||
            // The chooser's directory search: name prefix, like the relay.
            (filter.search !== undefined &&
              event.kind === 0 &&
              matchesEvent(event, {
                ...filter,
                search: undefined,
                search_mode: undefined,
              }) &&
              String(JSON.parse(event.content).name ?? "")
                .toLowerCase()
                .startsWith(filter.search.toLowerCase())) ||
            (filter.include_summaries &&
              event.kind === 39005 &&
              event.tags.some(
                ([key, value]) =>
                  key === "h" && filter["#h"]?.includes(value ?? ""),
              )),
        ),
      );
      for (const filter of filters) {
        if (filter.thread_window) {
          found.push(
            signed(authority, {
              kind: 39007,
              content: JSON.stringify({
                version: 1,
                direction: "older",
                has_more: false,
                next_cursor: null,
              }),
              tags: [
                ["h", filter["#h"]?.[0] ?? ""],
                ["e", filter["#e"]?.[0] ?? ""],
                ["d", await threadBinding(filter, origin, viewer.pubkey)],
              ],
            }),
          );
        } else
          for (const id of filter["#h"] ?? [])
            if (filter.kinds?.includes(9))
              found.push(
                bounds(authority, id, "head", {
                  has_more: false,
                  next_cursor: null,
                }),
              );
      }
      return found;
    },
    // The members panel's role change, used by "Make member and send".
    memberAdministration: {
      sign: async (event) => signed(viewer, event),
      publish: async (event) => {
        if (refuse)
          throw new PublishRejected(
            "Only channel owners and admins can change roles.",
          );
        grant(event);
      },
    },
    writer: {
      // "Add to channel and send" publishes a kind 9000 here.
      kinds: [9, 9007, 9000],
      sign: async (event) => signed(viewer, event),
      publish: async (event) => {
        if (event.kind === 9000) {
          grant(event);
          return;
        }
        if (event.kind === 9007) {
          if (params.has("new-solo-review")) {
            await new Promise<void>((resolve) => {
              Object.assign(window, { confirmReviewChat: resolve });
            });
          }
          if (refuseCreate) {
            await refusal;
            throw new PublishRejected("Solo chats are off in this community.");
          }
          create(event);
        }
        const channel = event.tags.find(([tag]) => tag === "h")?.[1];
        if (
          event.kind === 9 &&
          (channel === soloChat ||
            soloCreates.some((chat) => chat.id === channel))
        ) {
          if (refuseQuestion && !questionsAccepted)
            throw new PublishRejected("restricted: Questions are paused.");
          soloRecipients.push(
            event.tags.flatMap(([tag, value]) =>
              tag === "p" && value ? [value] : [],
            ),
          );
          soloMessages.push({
            channel: channel ?? "",
            content: event.content,
            ...Object.fromEntries(
              event.tags
                .filter(([tag]) => tag === MESSAGE_TOKENS_TAG)
                .map(([, value]) => ["tokens", value]),
            ),
          });
        }
        if (event.kind === 9 && channel === launch)
          launchPosts.push({
            content: event.content,
            notified: event.tags.flatMap(([tag, value]) =>
              tag === "p" && value ? [value] : [],
            ),
            referenced: event.tags.flatMap(([tag, value]) =>
              tag === "mention" && value ? [value] : [],
            ),
          });
        events.push(event);
      },
    },
  },
  {
    agentChoices: local,
    // A gate hands a question on only once the Outbox has saved its entry,
    // so a page that has one keeps its Outbox in memory; the others need none.
    outboxStorage: gate
      ? {
          load: () => structuredClone(outboxRecords),
          save: (next) => {
            outboxRecords = structuredClone(next);
          },
        }
      : { load: () => [], save() {} },
    ...(cold
      ? {
          prepared: true,
          persistence: {
            // Startup restores the saved roster per channel, from the same
            // signed events discovery would have returned.
            roster: {
              author: async () => authority.pubkey,
              read: async (author: string) =>
                author === authority.pubkey ? launchSaved : undefined,
              write: async () => {},
              forgetBaseline() {},
            },
            readStartup: async () => ({}),
            read: async () => [],
            write: async () => {},
            remove: async () => {},
            retain: async () => {},
            clear: async () => {},
            close() {},
          },
        }
      : {}),
  },
);
if (cold) await owner.restore();
if (chips) {
  const chip = (semantic: ComposerToken) =>
    composerSchema.nodes.token.create({
      source: composerTokenText(semantic),
      semantic,
    });
  writeView(
    owner.session.scope,
    `draft:${launch}`,
    projectComposerDocument(
      composerSchema.nodes.doc.create(
        null,
        composerSchema.nodes.paragraph.create(null, [
          composerSchema.text("Use "),
          chip({
            kind: "skill",
            id: "/work/skills/review/SKILL.md",
            label: "review",
            target: agent.pubkey,
          }),
          composerSchema.text(" in "),
          chip({ kind: "folder", id: "/work/launch", label: "launch" }),
        ]),
      ),
    ).draft,
  );
}
live?.state({ status: "connected", routes: [] });
// The agent typing in the Solo chat an earlier ask made, until `agentDone()`: a
// question queued for it (the Queue preference) waits until the typing lapses.
let typingTimer: ReturnType<typeof setInterval> | undefined;
const typeOnce = () =>
  live?.receive([
    signed(agent, {
      kind: 20002,
      content: "",
      created_at: Math.floor(Date.now() / 1000),
      tags: [["h", soloChat]],
    }),
  ]);
Object.assign(window, {
  agentTyping: () => {
    typeOnce();
    clearInterval(typingTimer);
    typingTimer = setInterval(typeOnce, 2_000);
  },
  agentDone: () => clearInterval(typingTimer),
});
// Someone else's agent is never the viewer's Bestie.
if (!other && !forged) setDefaultAgent(owner.session.scope, agent.pubkey);
const snapshot = {
  status: "ready" as const,
  generation: 1,
  session: owner.session,
  scope: owner.session.scope,
  viewer: viewer.pubkey,
};
const relay = {
  snapshot: () => snapshot,
  subscribe: () => () => {},
  retry() {},
  disconnect() {},
  clearCache: async () => {},
};
const ctx = new Context();
ctx.provide("pluginStatus", {
  isActive: () => true,
  subscribe: () => () => {},
});
const panels = new PanelsService(ctx),
  pages = new PagesService(ctx),
  conversation = new ConversationService(ctx);
const navigation = provideNavigation(ctx);
ctx.provide("relay", relay);
if (gate) {
  // The plugin's own storage: a key only it uses. Buzz gives it only a handle.
  const storageKey = "fixture.team-notes.handles";
  const saved = (): string[] =>
    JSON.parse(localStorage.getItem(storageKey) ?? "[]");
  let release: ConversationService["releaseSoloAsk"] | undefined;
  await ctx
    .extend({ pluginOwner: { id: "fixture.team-notes", revision: "one" } })
    .plugin({
      name: "fixture-team-notes",
      inject: ["conversation"],
      apply(plugin: Context) {
        release = plugin.conversation.releaseSoloAsk.bind(plugin.conversation);
        plugin.conversation.registerSendGate({
          id: "team-notes",
          hold: () => false,
          soloAsks: {
            version: 1,
            hold(handoff) {
              localStorage.setItem(
                storageKey,
                JSON.stringify([...saved(), handoff.handle]),
              );
              return true;
            },
          },
        });
      },
    } as never)
    .await();
  Object.assign(window, {
    savedHandles: saved,
    /** Releases every handle this plugin saved, as it would after a reload. */
    releaseSaved: async () =>
      Promise.all(
        saved().map((handle) =>
          release?.(owner.session, handle).then(
            (id) => ({ id }),
            (error: unknown) => ({
              error: error instanceof Error ? error.message : String(error),
            }),
          ),
        ),
      ),
  });
}
// `held-replaced` (with `shared`): #launch's draft starts with one kept
// question that an earlier Send as a new message left kept after a refusal:
// replaced, no original to look up, so "Send as a new message" is offered for
// it. Seeded once per browser (a marker in its storage), so Put back, Discard
// and a reload don't bring it back. `window.heldQuestion` is its text.
if (params.has("held-replaced")) {
  const text = "Who is on call for the launch review?";
  Object.assign(window, { heldQuestion: text });
  const marker = "fixture.held-replaced.seeded";
  if (!localStorage.getItem(marker)) {
    localStorage.setItem(marker, "1");
    writeView(owner.session.scope, `kept-questions:draft:${launch}`, [
      {
        id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        agent: "Pollen",
        draft: { text, recipients: [] },
        held: {
          handle: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
          gate: "fixture.team-notes",
          gateName: "Team Notes",
          chat: soloChat,
          agent: agent.pubkey,
          text,
          picks: {},
          at: Date.now(),
          replaced: { from: "f".repeat(64), at: Date.now() },
        },
      },
    ]);
  }
}
// The real mention chooser (a host-owned feature).
await ctx
  .extend({ pluginOwner: { id: "buzz.mentions", revision: "fixture" } })
  .plugin(mentions)
  .await();
function Fixture() {
  useKeyboardFocusVisibility();
  const state = useSyncExternalStore(
    navigation.navigation.subscribe,
    navigation.navigation.snapshot,
  );
  const [request, setRequest] = useState<PageNavigation>();
  useLayoutEffect(() => {
    const next = navigation.request(state.attempt, {
      valid: () => true,
      subscribe: () => () => {},
    });
    setRequest(next.request);
    return next.dispose;
  }, [state.attempt]);
  const open = (channelId: string) =>
    void navigation.navigation.open({
      version: 1,
      kind: "conversation",
      scope: { communityOrigin: origin, viewer: viewer.pubkey },
      channelId,
    });
  return (
    <ToastProvider>
      <ChannelNavigationProvider relay={relay}>
        <div style={{ display: "flex", height: "100vh", minWidth: 0 }}>
          <PrimarySidebar
            relay={relay}
            navigator={navigation.navigation}
            target={state.attempt.entry.target}
          >
            {null}
          </PrimarySidebar>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex flex-wrap items-center gap-2 border-b border-standard p-2">
              <span className="text-caption text-secondary">
                Local fixture · synthetic conversation
              </span>
              <Button size="xs" onClick={() => open(launch)}>
                Launch channel
              </Button>
              <Button size="xs" onClick={() => open(design)}>
                Design channel
              </Button>
              {cold && (
                <Button size="xs" onClick={confirmMembership}>
                  Confirm membership
                </Button>
              )}
            </div>
            <div className="min-h-0 flex-1">
              <ChannelsPage
                relay={relay}
                panels={panels}
                pages={pages}
                navigator={navigation.navigation}
                navigation={request}
                extensions={conversation}
              />
            </div>
          </div>
        </div>
      </ChannelNavigationProvider>
    </ToastProvider>
  );
}
const element = document.getElementById("root");
if (element) createRoot(element).render(<Fixture />);
