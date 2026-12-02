/** A person the note names with "@", picked from the destination's members. */
export type NoteMention = Readonly<{ pubkey: string; name: string }>;

const trigger = /(?:^|\s)@([^\s@]{0,32})$/u;

/** The "@word" being typed just before the caret, if any. */
export function mentionQuery(note: string, caret: number) {
  const match = trigger.exec(note.slice(0, caret));
  if (!match) return undefined;
  const query = match[1] ?? "";
  return { start: caret - query.length - 1, query };
}

/** Members whose names start a word with the query, best first. */
export function noteCandidates(
  people: readonly NoteMention[],
  query: string,
  limit = 5,
): NoteMention[] {
  const wanted = query.toLocaleLowerCase();
  return people
    .map((person) => {
      const name = person.name.toLocaleLowerCase();
      const rank = name.startsWith(wanted)
        ? 0
        : name.split(/\s+/u).some((word) => word.startsWith(wanted))
          ? 1
          : -1;
      return { person, rank };
    })
    .filter(({ rank }) => rank >= 0)
    .sort(
      (a, b) => a.rank - b.rank || a.person.name.localeCompare(b.person.name),
    )
    .slice(0, limit)
    .map(({ person }) => person);
}

/** A picked mention and where its "@Name" label sits in the note. */
export type PlacedMention = NoteMention &
  Readonly<{ start: number; end: number }>;

const intact = (note: string, mention: PlacedMention) =>
  note.slice(mention.start, mention.end) === `@${mention.name}`;

/** Carries picked mentions across an edit: ones after it move with the text,
 * and ones it touches are dropped, so a label means only the person picked
 * there, even beside a namesake. */
export function shiftMentions(
  before: string,
  after: string,
  placed: readonly PlacedMention[],
): PlacedMention[] {
  let prefix = 0;
  const shortest = Math.min(before.length, after.length);
  while (prefix < shortest && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < shortest - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  )
    suffix++;
  const editEnd = before.length - suffix;
  const delta = after.length - before.length;
  return placed
    .flatMap((mention) => {
      if (mention.end <= prefix) return [mention];
      if (mention.start >= editEnd)
        return [
          {
            ...mention,
            start: mention.start + delta,
            end: mention.end + delta,
          },
        ];
      return [];
    })
    .filter((mention) => intact(after, mention));
}

/** Places a picked person over the "@query" being typed. */
export function placeMention(
  note: string,
  placed: readonly PlacedMention[],
  at: { start: number; query: string },
  person: NoteMention,
) {
  const label = `@${person.name} `;
  const next = `${note.slice(0, at.start)}${label}${note.slice(at.start + 1 + at.query.length)}`;
  const mention = {
    ...person,
    start: at.start,
    end: at.start + 1 + person.name.length,
  };
  return {
    note: next,
    caret: at.start + label.length,
    placed: [...shiftMentions(note, next, placed), mention].sort(
      (a, b) => a.start - b.start,
    ),
  };
}

/** The picked mentions still intact in the note, once per person. */
export function noteMentions(
  note: string,
  placed: readonly PlacedMention[],
): PlacedMention[] {
  return placed.filter((mention) => intact(note, mention));
}
