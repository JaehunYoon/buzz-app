import { rankTerms, type Field } from "./match";
import {
  matchPerson,
  matchTier,
  normalizeName,
  peopleSearch,
} from "./person-match";
import { searchOrder, type SearchUsage } from "./usage";
import { typedPublicKey } from "../../shared/identity/public-key";

export type PersonCandidate = {
  pubkey: string;
  /** The name shown, after namesake qualification. */
  label: string;
  /** The kind-0 handle, shown beside the label, when it differs from it. */
  username?: string | undefined;
  /** A community-verified full name, shown beside the label's detail. */
  fullName?: string | undefined;
  /** A managed agent's own name, matched but not shown, as in mentions. */
  agentName?: string | undefined;
  /** The profile name and handle the directory found this person by, matched
   * but not shown once a verified name replaces them. */
  profileNames?: readonly string[] | undefined;
  agent: boolean;
  /** peopleRelationships rank: lower is closer. */
  relationship: number;
  /** Search usage keys that lift this person: their own and their DM's. */
  usageKeys: readonly string[];
};

export const personKey = (pubkey: string) => `person:${pubkey}`;

/**
 * How well a person matches the typed text, or undefined. The shown label,
 * username and verified full name use the shared name rule (person-match). A
 * hidden agent or profile name ranks after every shown name (a hidden tier 0 is
 * 5, after the shown tiers 0 to 4), as `mentionMatch` ranks hidden aliases.
 */
function personMatch(
  person: PersonCandidate,
  folded: readonly string[] | undefined,
) {
  // Blank suggestions have no exact name; relationship and usage order them.
  if (!folded) return 1;
  const tier = (name: string | undefined) =>
    name === undefined ? undefined : matchTier(name, folded, peopleSearch);
  const shown = [
    tier(person.label),
    tier(person.username),
    tier(person.fullName),
  ].filter((value) => value !== undefined);
  if (shown.length) return Math.min(...shown);
  const hidden = [
    tier(person.agentName),
    ...(person.profileNames ?? []).map(tier),
  ].filter((value) => value !== undefined);
  return hidden.length ? 5 + Math.min(...hidden) : undefined;
}

const nameRule =
  (penalty: number): Field["match"] =>
  (name, text) => {
    const found = matchPerson(name, text, peopleSearch);
    return found && { rank: found.tier + penalty, positions: found.positions };
  };
const shownName = nameRule(0);
const hiddenName = nameRule(5);

/** A person's names as search fields, ranked as `personMatch` ranks them. The
 * shown label comes first, so it is the one underlined. */
export const personFields = (person: PersonCandidate): Field[] =>
  [
    { label: person.label, match: shownName },
    { label: person.username, match: shownName },
    { label: person.fullName, match: shownName },
    { label: person.agentName, match: hiddenName },
    ...(person.profileNames ?? []).map((label) => ({
      label,
      match: hiddenName,
    })),
  ].flatMap(({ label, match }) =>
    label === undefined ? [] : [{ label, match }],
  );

/**
 * Command-K order for people and agents, as New message orders recipients:
 * the shared search order (an exact name, then the earlier choice for this
 * text, then relationship bands lifted by usage). Ties keep the given order,
 * so callers list the directory's rows first, in the order the relay ranked
 * them. `score` is the same order without the band, on the scale channel and
 * page rows use, so a caller can place the whole group among other groups.
 * `rank` is the match alone: 0 equal, 1 a shown name starts with the text,
 * 2–3 a later word, 4 the words of a shown name in any order, 5 and up a
 * hidden name only.
 *
 * With `terms`, as in Command-K, text of several words that matches no name
 * whole also finds a person whose names hold every word, each by the name
 * rule, in any order and in a different word of those names. Those rows
 * follow every whole match (`rankTerms`).
 */
export function rankPeople<T extends PersonCandidate>(
  people: readonly T[],
  needle: string,
  usage: SearchUsage,
  picked: string | undefined,
  options?: { terms?: boolean },
) {
  // A pasted public key names its person exactly, though no name matches it.
  const key = typedPublicKey(needle);
  // Fold each text once, not once per person.
  const folds = new Map<string, readonly string[] | undefined>();
  const fold = (text: string) => {
    if (!folds.has(text))
      folds.set(text, text.trim() ? [...normalizeName(text)] : undefined);
    return folds.get(text);
  };
  const match = (person: T) =>
    options?.terms
      ? rankTerms(needle, personFields(person), (text) =>
          personMatch(person, fold(text)),
        )
      : personMatch(person, fold(needle));
  return people
    .flatMap((person) => {
      const rank = person.pubkey === key ? 0 : match(person);
      if (rank === undefined) return [];
      const row = {
        key: personKey(person.pubkey),
        rank,
        usageKeys: person.usageKeys,
      };
      return [
        {
          person,
          rank,
          order: searchOrder(usage, picked, {
            ...row,
            band: person.relationship,
          }),
          score: searchOrder(usage, picked, row),
        },
      ];
    })
    .sort((a, b) => a.order - b.order);
}
