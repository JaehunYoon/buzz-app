import { avatarSource } from "../../shared/avatar-source";
import type { EventData } from "../relay/events";
import { text } from "./agent-share";
import {
  AGENT_CATALOG_KIND,
  type Body,
  object,
  type TEAM_CATALOG_KIND,
  validCatalogEnvelope,
} from "./catalog-envelope";
import { sharedModel } from "./synced-route";

export type SharedAgent = {
  /** `owner:d`, unique per publisher and catalog slug. */
  id: string;
  name: string;
  owner: string;
  picture?: string;
  model: string;
  runtime?: string;
  provider?: string;
  instructions: string;
};

/** The agent a catalog body describes, a team's member or one on its own. */
export function catalogAgent(body: Body): Omit<SharedAgent, "id" | "owner"> {
  const picture = avatarSource(body.avatar_url);
  const runtime = text(body.runtime);
  const provider = text(body.provider);
  return {
    name: text(body.display_name),
    ...(picture?.startsWith("https:") && { picture }),
    model: sharedModel(text(body.model), body.model_route),
    ...(runtime && { runtime }),
    ...(provider && { provider }),
    instructions:
      typeof body.system_prompt === "string" ? body.system_prompt : "",
  };
}

/** What a community's catalog events of `kind` currently share, by
 * `owner:d`. NIP-33 picks the head per (owner, d) first, so an unshared or
 * invalid replacement hides older shared heads rather than reviving them. */
export function sharedHeads(
  events: readonly EventData[],
  kind: typeof AGENT_CATALOG_KIND | typeof TEAM_CATALOG_KIND,
) {
  const heads = new Map<string, EventData>();
  for (const event of [...events].sort(
    (a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1),
  )) {
    const d = event.tags.filter((tag) => tag[0] === "d");
    if (event.kind !== kind || d.length !== 1 || !d[0]?.[1]) continue;
    const key = `${event.pubkey}:${d[0][1]}`;
    if (!heads.has(key)) heads.set(key, event);
  }
  return [...heads].flatMap(([id, event]) => {
    const body = object(event.content);
    return body &&
      validCatalogEnvelope(event) &&
      event.tags.some((tag) => tag[0] === "shared")
      ? [{ id, owner: event.pubkey, body }]
      : [];
  });
}

/** The agents a community's catalog events currently share, by name. */
export const sharedAgents = (events: readonly EventData[]): SharedAgent[] =>
  sharedHeads(events, AGENT_CATALOG_KIND)
    .map(({ id, owner, body }) => ({ id, owner, ...catalogAgent(body) }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
