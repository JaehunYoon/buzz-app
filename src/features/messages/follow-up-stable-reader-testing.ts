import { forwardReference } from "./forward-clipboard";
import { readView } from "../../shared/view-state";
import { isUploadedAttachment } from "../relay/attachments";
import { messageTokenTags } from "./message-tokens";
import type { SavedFollowUp } from "./follow-up-storage";

/**
 * How the Stable release (v1.0.11) reads saved follow-ups, copied from its
 * `followUpStorage(scope).load()` and `valid()` in follow-up-storage.ts. A
 * record it accepts is restored as an ordinary queued message and sent by its
 * rules; one under the `follow-up:` prefix that it rejects makes `load()`
 * throw for the whole queue. Tests run what this build saves through it.
 */
export function stableLoadFollowUps(scope: string): SavedFollowUp[] {
  const prefix = "follow-up:";
  const records: SavedFollowUp[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const storageKey = localStorage.key(i);
    if (!storageKey?.startsWith("buzz-view.v1:")) continue;
    let pair: unknown;
    try {
      pair = JSON.parse(storageKey.slice("buzz-view.v1:".length));
    } catch {
      continue;
    }
    if (
      !Array.isArray(pair) ||
      pair[0] !== scope ||
      typeof pair[1] !== "string" ||
      !pair[1].startsWith(prefix)
    )
      continue;
    const value = readView<unknown>(scope, pair[1], null);
    if (!stableValid(value) || pair[1] !== prefix + value.id)
      throw new Error(
        "A saved queued message could not be read. Its saved copy has been kept.",
      );
    records.push(value);
  }
  return records.sort(
    (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );
}

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function stableValid(value: unknown): value is SavedFollowUp {
  if (!value || typeof value !== "object") return false;
  const v = value as SavedFollowUp;
  try {
    if (v.tokens !== undefined) {
      if (!Array.isArray(v.tokens)) return false;
      messageTokenTags(v.tokens);
    }
  } catch {
    return false;
  }
  return (
    typeof v.id === "string" &&
    typeof v.channelId === "string" &&
    typeof v.text === "string" &&
    (v.forward === undefined || !!forwardReference(v.forward)) &&
    (v.sending === undefined || v.sending === true) &&
    Number.isFinite(v.createdAt) &&
    strings(v.recipients) &&
    (v.explicitRecipientIds === undefined ||
      (strings(v.explicitRecipientIds) &&
        v.explicitRecipientIds.length <= 32 &&
        v.explicitRecipientIds.every((id) => v.recipients.includes(id)))) &&
    strings(v.references) &&
    Array.isArray(v.attachments) &&
    v.attachments.every(isUploadedAttachment) &&
    !!v.picks &&
    typeof v.picks === "object" &&
    !Array.isArray(v.picks) &&
    Object.values(v.picks).every(
      (pick) =>
        pick &&
        (pick.model === undefined || typeof pick.model === "string") &&
        (pick.effort === undefined || typeof pick.effort === "string"),
    )
  );
}
