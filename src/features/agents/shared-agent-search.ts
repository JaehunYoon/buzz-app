// Finds shared agents and teams by name, then by who shared them, then by an
// agent's model or the names of a team's agents, then by what their
// instructions say. Instructions are long prompts, so a typed word there must
// start a word ("pr" finds "PR reviews", not "prompt"), and a plural also finds
// its singular ("expenses" finds "expense reports"). Names and creators match
// only as typed.
import { MatchRank, matchName } from "../search/match";
import type { SharedAgent } from "./shared-agents";
import type { SharedTeamListing } from "./team-catalog";

export type SharedAgentMatch = Readonly<{
  agent: SharedAgent;
  /** Lower is better; comparable across one search's results. */
  score: number;
  /** Code points of the agent's name that match, for underlining. */
  positions: readonly number[];
}>;

const Field = { name: 0, sharer: 1, details: 2, anywhere: 3 } as const;

const words = (text: string) => text.split(/\s+/).filter(Boolean);
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const startsAWord = (text: string, word: string) =>
  new RegExp(`(^|[^\\p{L}\\p{M}\\p{N}])${literal(word)}`, "u").test(text);
// The singulars a typed plural may stand for: "summaries" for "summary",
// "boxes" for "box", "expenses" for "expense". "es" goes only where English
// adds it, so "notes" isn't "not". Short words ("is", "us") stay as typed.
const singulars = (word: string) =>
  word.length < 4 || !word.endsWith("s")
    ? []
    : [
        ...(word.endsWith("ies") ? [`${word.slice(0, -3)}y`] : []),
        ...(/(s|x|z|ch|sh)es$/.test(word) ? [word.slice(0, -2)] : []),
        word.slice(0, -1),
      ];

type Found<T> = Readonly<{
  item: T;
  score: number;
  positions: readonly number[];
}>;

/** The items matching `query`, best first; every item, as given, when it is
 * blank. `read` says what of an item each field searches. */
function search<T>(
  items: readonly T[],
  query: string,
  read: (item: T) => {
    name: string;
    sharer: string | undefined;
    /** Short facts, each matched anywhere in it. */
    details: readonly string[];
    instructions: string;
  },
): Found<T>[] {
  const needle = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (!needle)
    return items.map((item, index) => ({ item, score: index, positions: [] }));
  const typed = words(needle);
  return items
    .flatMap((item) => {
      const { name, sharer, details, instructions } = read(item);
      const found = (field: number, positions: readonly number[] = []) => [
        { item, name, score: field, positions },
      ];
      const named = matchName(name, needle);
      if (named) return found(Field.name * 10 + named.rank, named.positions);
      const by = sharer ? matchName(sharer, needle) : undefined;
      if (by && by.rank <= MatchRank.words)
        return found(Field.sharer * 10 + by.rank);
      if (details.some((detail) => detail.toLowerCase().includes(needle)))
        return found(Field.details * 10);
      const text = [name, sharer, ...details, instructions]
        .filter(Boolean)
        .join("\n")
        .toLowerCase();
      const does = instructions.toLowerCase();
      return typed.every(
        (word) =>
          startsAWord(text, word) ||
          singulars(word).some((one) => startsAWord(does, one)),
      )
        ? found(Field.anywhere * 10)
        : [];
    })
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
}

/** The agents matching `query`, best first; every agent, as given, when it is
 * blank. `sharer` names an agent's publisher, when known. */
export const searchSharedAgents = (
  agents: readonly SharedAgent[],
  query: string,
  sharer: (pubkey: string) => string | undefined = () => undefined,
): SharedAgentMatch[] =>
  search(agents, query, (agent) => ({
    name: agent.name,
    sharer: sharer(agent.owner),
    details: [agent.model],
    instructions: agent.instructions,
  })).map(({ item, score, positions }) => ({ agent: item, score, positions }));

/** As `searchSharedAgents`, for teams: a team is also found by its agents'
 * names and by what their instructions say. */
export const searchSharedTeams = (
  listings: readonly SharedTeamListing[],
  query: string,
  sharer: (pubkey: string) => string | undefined = () => undefined,
) =>
  search(listings, query, ({ owner, team }) => ({
    name: team.name,
    sharer: sharer(owner),
    details: team.members.map((member) => member.name),
    instructions: [team, ...team.members]
      .map((each) => each.instructions)
      .join("\n"),
  })).map(({ item, positions }) => ({ listing: item, positions }));
