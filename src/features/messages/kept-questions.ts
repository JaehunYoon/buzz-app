import {
  clearView,
  viewRevision,
  viewScopePurgeToken,
  writeView,
} from "../../shared/view-state";
import type { DraftPicks } from "./ComposerModels";
import { type MentionDraft, mentionDraft } from "./mention-draft";

/** A question a refused Solo chat could not give back to its draft, because
 * the draft holds something newer. It is kept on this device under that
 * draft's key, so leaving, coming back, a new connection or a restart finds
 * it, until it is put back, copied or discarded. Its model and effort picks
 * stay with it. */
export type KeptQuestion = {
  id: string;
  agent: string;
  draft: MentionDraft;
  picks?: DraftPicks | undefined;
  /** The reply in its thread the question was aimed at, which comes back with
   * it. */
  aimedAt?: string | undefined;
  /** The page that is still handing this question on (starting its chat, or
   * waiting in the queue), which shows it as nothing yet. Any other page, or a
   * restart, shows it as a question that wasn't sent. Taking it out of this
   * list, by putting it back or discarding it, withdraws it from that page. */
  pending?: string | undefined;
};
export const noKept: readonly KeptQuestion[] = [];
export const keptViewKey = (draftKey: string) => `kept-questions:${draftKey}`;
export const keptListeners = new Set<() => void>();
/** Questions that could not be saved on this device, kept for this page only,
 * with the scope's purge token at the time: leaving the community purges its
 * device data, and what was only in memory must not outlive that. */
const keptUnsaved = new Map<
  string,
  { purge: string | null | undefined; kept: readonly KeptQuestion[] }
>();
/** The last parse of each saved list, so a snapshot is stable until it changes. */
const keptParsed = new Map<
  string,
  { revision: string | null | undefined; kept: readonly KeptQuestion[] }
>();
export function parseKept(revision: string | null | undefined) {
  if (!revision) return noKept;
  try {
    const list: unknown = JSON.parse(revision);
    if (!Array.isArray(list)) return noKept;
    const kept = list.flatMap((item: unknown): KeptQuestion[] => {
      if (!item || typeof item !== "object") return [];
      const { id, agent, draft, picks, aimedAt, pending } = item as Record<
        string,
        unknown
      >;
      if (typeof id !== "string" || typeof agent !== "string") return [];
      return [
        {
          id,
          agent,
          draft: mentionDraft(draft),
          ...(picks && typeof picks === "object"
            ? { picks: picks as DraftPicks }
            : {}),
          ...(typeof aimedAt === "string" && aimedAt ? { aimedAt } : {}),
          ...(typeof pending === "string" && pending ? { pending } : {}),
        },
      ];
    });
    return kept.length ? kept : noKept;
  } catch {
    return noKept;
  }
}
export function keptAt(scope: string, draftKey: string) {
  const id = `${scope}\n${draftKey}`;
  const unsaved = keptUnsaved.get(id);
  if (unsaved) {
    if (unsaved.purge === viewScopePurgeToken(scope)) return unsaved.kept;
    keptUnsaved.delete(id);
  }
  const revision = viewRevision(scope, keptViewKey(draftKey));
  const parsed = keptParsed.get(id);
  if (parsed && parsed.revision === revision) return parsed.kept;
  const kept = parseKept(revision);
  keptParsed.set(id, { revision, kept });
  return kept;
}
function forgetKept(scope: string, draftKey: string) {
  try {
    clearView(scope, keptViewKey(draftKey));
    return true;
  } catch {
    return false;
  }
}
export function keepQuestions(
  scope: string,
  draftKey: string,
  change: (kept: readonly KeptQuestion[]) => readonly KeptQuestion[],
) {
  const next = change(keptAt(scope, draftKey));
  const id = `${scope}\n${draftKey}`;
  const saved = next.length
    ? writeView(scope, keptViewKey(draftKey), next)
    : forgetKept(scope, draftKey);
  // What storage refused stays here, over whatever it still holds.
  if (saved) keptUnsaved.delete(id);
  else keptUnsaved.set(id, { purge: viewScopePurgeToken(scope), kept: next });
  for (const listener of keptListeners) listener();
  return saved;
}
