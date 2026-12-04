import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import {
  ARTIFACT_KIND,
  artifactOp,
  readHead,
  type SnapshotRead,
} from "../../features/agents/agent-config-artifacts";
import {
  managesCommunity,
  type RosterReader,
  readRoster,
} from "../../features/communities/roster";
import type { RelayWriter } from "../../features/relay/transport";

// A community's owners and admins decide which shared plugins its store shows.
// A decision is a NIP-AR artifact in the channel the plugin's repository is
// bound to, so it has the repository's audience. The relay takes one from
// anyone who can post there; it counts only when the relay's own member list
// says its author is an owner or admin.

export const APPROVAL_TYPE = "buzz.plugin.approval";
const MAX_CHANNELS = 100;
const MAX_DECISIONS = 500;
const MAX_README = 4000;

export type DecisionState = "approved" | "declined";
/** What a decision covers: one commit of one plugin folder, with the manifest
 * fields a listing shows, so the store lists what was approved even after the
 * repository moves on. */
export type Decided = Readonly<{
  owner: string;
  dtag: string;
  folder: string;
  branch: string;
  commit: string;
  manifest: Readonly<Record<string, unknown>>;
  readme: string | null;
}>;
export type Decision = Decided &
  Readonly<{ state: DecisionState; by: string; channel: string; at: number }>;

type Event = Readonly<{
  pubkey: string;
  kind: number;
  created_at: number;
  content?: string;
  tags: readonly (readonly string[])[];
}>;
export type ApprovalSession = Readonly<{
  relayAuthor?: string | undefined;
  read(
    filters: readonly object[],
    settings?: object,
  ): Promise<readonly Event[]>;
  snapshotRead?: SnapshotRead | undefined;
  configArtifactWriter?: RelayWriter | undefined;
}>;

const tag = (event: Event, name: string) =>
  event.tags.find((entry) => entry[0] === name)?.[1];
export const decisionKey = (owner: string, dtag: string, folder: string) =>
  `${owner}/${dtag}/${folder}`;

/** The manifest fields a listing is built from. */
export function listed(manifest: string): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(manifest) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return Object.fromEntries(
      ["id", "name", "description", "discovery", "host"]
        .filter((key) => raw[key] !== undefined)
        .map((key) => [key, raw[key]]),
    );
  } catch {
    return null;
  }
}

/** Who may decide here: the owners and admins on the relay-signed member
 * list. Empty when the community publishes none or it can't be verified. */
export async function managers(
  session: ApprovalSession,
  signal?: AbortSignal,
): Promise<Set<string>> {
  try {
    const roster = await readRoster(session as RosterReader, signal);
    return new Set(
      (roster ?? [])
        .filter((member) => managesCommunity(member.role))
        .map((member) => member.pubkey),
    );
  } catch {
    return new Set();
  }
}

/** The newest decision an owner or admin made for each plugin, by
 * `decisionKey`. `channels` maps each announced repository, as `owner/dtag`,
 * to the channel it is bound to: a decision counts only in that channel. */
export async function decisions(
  session: ApprovalSession,
  channels: ReadonlyMap<string, string>,
  deciders: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<Map<string, Decision>> {
  const found = new Map<string, Decision>();
  const homes = [...new Set(channels.values())].slice(0, MAX_CHANNELS);
  if (!session.snapshotRead || !homes.length || !deciders.size) return found;
  let events: readonly Event[];
  try {
    events = await session.snapshotRead(
      [
        {
          kinds: [ARTIFACT_KIND],
          "#h": homes,
          "#type": [APPROVAL_TYPE],
          artifact: "current",
          limit: MAX_DECISIONS,
        } as never,
      ],
      { signal },
    );
  } catch {
    return found;
  }
  for (const event of events) {
    if (
      event.kind !== ARTIFACT_KIND ||
      tag(event, "type") !== APPROVAL_TYPE ||
      !deciders.has(event.pubkey)
    )
      continue;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(event.content ?? "") as Record<string, unknown>;
    } catch {
      continue;
    }
    const { state, owner, dtag, folder, branch, commit, manifest, readme } =
      body ?? {};
    if (
      body?.version !== 1 ||
      (state !== "approved" && state !== "declined") ||
      typeof owner !== "string" ||
      typeof dtag !== "string" ||
      typeof folder !== "string" ||
      typeof branch !== "string" ||
      typeof commit !== "string" ||
      !manifest ||
      typeof manifest !== "object" ||
      Array.isArray(manifest)
    )
      continue;
    const channel = tag(event, "h");
    if (!channel || channels.get(`${owner}/${dtag}`) !== channel) continue;
    const key = decisionKey(owner, dtag, folder);
    if ((found.get(key)?.at ?? -1) >= event.created_at) continue;
    found.set(key, {
      state,
      owner,
      dtag,
      folder,
      branch,
      commit,
      manifest: manifest as Record<string, unknown>,
      readme: typeof readme === "string" ? readme.slice(0, MAX_README) : null,
      by: event.pubkey,
      channel,
      at: event.created_at,
    });
  }
  return found;
}

/** NIP-AR's standard derived identity, so every client names a plugin's
 * decision the same way. */
export function decisionId(channel: string, key: string) {
  const hash = sha256(
    utf8ToBytes(`nip-ar-artifact\0${channel}\0${APPROVAL_TYPE}\0${key}`),
  ).slice(0, 16);
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x80;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Records an owner's or admin's decision on one version of a plugin,
 * replacing whatever was recorded for that plugin before. */
export async function decide(
  session: ApprovalSession,
  channel: string,
  title: string,
  state: DecisionState,
  version: Decided,
  signal = AbortSignal.timeout(20_000),
) {
  const read = session.snapshotRead;
  const writer = session.configArtifactWriter;
  if (!read || !writer)
    throw new Error("This community connection can't save store decisions.");
  const d = decisionId(
    channel,
    decisionKey(version.owner, version.dtag, version.folder),
  );
  const head = await readHead(read, channel, d, signal);
  const op = !head
    ? "create"
    : artifactOp(head) === "delete"
      ? "restore"
      : "update";
  const event = await writer.sign(
    {
      kind: ARTIFACT_KIND,
      created_at: Math.floor(Date.now() / 1000),
      content: JSON.stringify({
        version: 1,
        state,
        ...version,
        readme: version.readme?.slice(0, MAX_README) ?? null,
      }),
      tags: [
        ["ar", "1"],
        ["d", d],
        ["h", channel],
        ["type", APPROVAL_TYPE],
        ["title", title.trim().slice(0, 120) || "Plugin"],
        ["op", op],
        ...(head ? [["prev", head.id]] : []),
      ],
    },
    signal,
  );
  await writer.publish(event, signal);
}
