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

const named = (note: string, name: string) => {
  const label = `@${name}`;
  for (
    let at = note.indexOf(label);
    at >= 0;
    at = note.indexOf(label, at + 1)
  ) {
    const before = note[at - 1];
    const after = note[at + label.length];
    if (
      (before === undefined || /\s/u.test(before)) &&
      (after === undefined || !/[\p{L}\p{N}_]/u.test(after))
    )
      return at;
  }
  return -1;
};

/** The picked people the note still names, once each. Longer names win, so
 * "@Sam Lee" isn't also read as "@Sam". */
export function noteMentions(
  note: string,
  picked: readonly NoteMention[],
): NoteMention[] {
  const kept: NoteMention[] = [];
  let rest = note;
  for (const person of [...picked].sort(
    (a, b) => b.name.length - a.name.length,
  )) {
    const at = named(rest, person.name);
    if (at < 0) continue;
    if (!kept.some((item) => item.pubkey === person.pubkey)) kept.push(person);
    rest = `${rest.slice(0, at)}${" ".repeat(person.name.length + 1)}${rest.slice(at + person.name.length + 1)}`;
  }
  return kept;
}
