import { clearView } from "../../shared/view-state";

/** Where this device keeps an agent's Dreaming update receipts, in one
 * community's view scope. */
export const receiptsKey = (agent: string) => `bestie.updates.v1:${agent}`;

/** Where builds before the view scope kept them:
 * `buzz.bestie.updates.v1:<scope>:<agent>`. Scopes may hold ":"; agent keys
 * never do. */
export const LEGACY_RECEIPTS = "buzz.bestie.updates.v1:";

/** The scope and agent of a key an earlier build kept receipts under. */
export function legacyReceiptsOf(key: string) {
  if (!key.startsWith(LEGACY_RECEIPTS)) return undefined;
  const rest = key.slice(LEGACY_RECEIPTS.length);
  const at = rest.lastIndexOf(":");
  return at < 0
    ? undefined
    : { scope: rest.slice(0, at), agent: rest.slice(at + 1) };
}

/** Removes the keys earlier builds kept receipts under in `scope`, for
 * `agent` or every agent, and throws if one stays. */
export function forgetLegacyReceipts(scope: string, agent?: string) {
  const keys: string[] = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    const legacy = key ? legacyReceiptsOf(key) : undefined;
    if (
      key &&
      legacy?.scope === scope &&
      (agent === undefined || legacy.agent === agent)
    )
      keys.push(key);
  }
  for (const key of keys) localStorage.removeItem(key);
  if (keys.some((key) => localStorage.getItem(key) !== null))
    throw new Error("A Bestie update record couldn't be removed.");
}

/** Forgets an agent's receipts in one community on this device, as when its
 * membership there is removed, and throws if they stay. They hold whole
 * Interests, steps and all. */
export function forgetAgentReceipts(scope: string, agent: string) {
  // Where there is no storage, nothing was saved.
  if (typeof localStorage === "undefined") return;
  clearView(scope, receiptsKey(agent));
  forgetLegacyReceipts(scope, agent);
}
