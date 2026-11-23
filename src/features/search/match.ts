// Combining marks (the vowel sign in "की") belong to the letter before them.
const isWordChar = (char: string | undefined) =>
  /[\p{L}\p{M}\p{N}]/u.test(char ?? "");

/** One letter, with any marks on it ("q", or "की" with its vowel sign). */
const oneLetter = (word: string) =>
  [...word.replace(/\p{M}/gu, "")].length === 1;

/** How well a label matches typed text, best first. Ranks are whole numbers,
 * so callers can order them and add fractional tie-breaks. */
export const MatchRank = {
  exact: 0,
  prefix: 1,
  /** The text starts a later word. */
  wordStart: 2,
  substring: 3,
  /** Each letter continues a run that began at a word start ("tlp" in
   * "team-launch-planning"). With spaces, each typed word is one run, in
   * order, that starts a word or continues the previous typed word ("lat res"
   * in "latest-results", "git hub" in "github"), or the initials of the words
   * that come next ("team lp", "tlp notes" in "team-launch-planning-notes").
   * The first typed word's initials may start at any word ("lp notes"). */
  wordRuns: 4,
  /** Each typed word starts a word in the name, in any order ("team buzz" in
   * "buzz-hive-team"), or continues straight on from the previous typed word
   * ("react-native" in "reactnative"). Words split on spaces and punctuation. */
  words: 5,
  /** Typed letters only (no spaces or punctuation), in order: the first
   * starts a word, and each later letter stays in the previous letter's word
   * or starts a later one ("bzapp" in "buzz-app", "gnrl" in "general"). */
  inOrder: 6,
} as const;
export type MatchRank = (typeof MatchRank)[keyof typeof MatchRank];

/** How well a label matches typed text (`MatchRank`), or undefined for no
 * match. `positions` are the matched code points of the label, for
 * underlining. */
export function matchName(
  label: string,
  needle: string,
): { rank: MatchRank; positions: number[] } | undefined {
  const text = label.toLowerCase();
  const chars = [...text];
  // Lowercasing can change a label's length (İ → i̇). Rank it, but do not
  // underline positions that would land on the wrong letters.
  const aligned = chars.length === [...label].length;
  const found = (rank: MatchRank, positions: number[]) => ({
    rank,
    positions: aligned ? positions : [],
  });
  const run = (at: number, typed = needle) => {
    const from = [...text.slice(0, at)].length;
    return Array.from({ length: [...typed].length }, (_, n) => from + n);
  };
  if (text === needle) return found(MatchRank.exact, run(0));
  let substring: number | undefined;
  for (
    let at = text.indexOf(needle);
    at >= 0;
    at = text.indexOf(needle, at + 1)
  ) {
    if (at === 0) return found(MatchRank.prefix, run(0));
    if (!isWordChar(text[at - 1])) return found(MatchRank.wordStart, run(at));
    substring ??= at;
  }
  if (substring !== undefined)
    return found(MatchRank.substring, run(substring));
  // Spaces in typed text only separate words; they need not match. Each
  // typed word starts a word in the name or continues the previous one ("git
  // hub" in "github"). One typed word alone may also skip ahead to later
  // words ("tlp"); with several, each is a single run, so "lat ts" cannot
  // take "l" and "at" from different words. A run may step over spaces and
  // punctuation ("oncall handoff" in "on-call-handoff"). A typed word may
  // also be the initials of the words that come next (see `initials`).
  const letters: string[] = [];
  const typedStarts = new Set<number>();
  for (const word of needle.split(/\s+/).filter(Boolean)) {
    typedStarts.add(letters.length);
    for (const char of word) letters.push(char);
  }
  if (!letters.length) return undefined;
  const several = typedStarts.size > 1;
  const skipsAhead = !several;
  /** The next word start after chars[j]. */
  const nextWord = (j: number) => {
    do j += 1;
    while (
      j < chars.length &&
      !(isWordChar(chars[j]) && !isWordChar(chars[j - 1]))
    );
    return j;
  };
  // Word runs need the letters in order, so a name without them skips the
  // word-run search.
  let inOrder = 0;
  for (const char of chars) if (char === letters[inOrder]) inOrder += 1;
  // Where letters[i..] match from chars[j] on, with every run starting at a
  // word start, or undefined. `inRun` means the previous letter matched just
  // before chars[j], with only spaces or punctuation since.
  const failed = new Set<number>();
  // Positions come back last first, so each step appends instead of copying.
  const taking = (j: number, rest: number[] | undefined) => {
    rest?.push(j);
    return rest;
  };
  const takes = (i: number, j: number, inRun: boolean) =>
    chars[j] === letters[i] &&
    (inRun || ((skipsAhead || typedStarts.has(i)) && !isWordChar(chars[j - 1])))
      ? taking(j, after(i + 1, j))
      : undefined;
  const wordRuns = (
    i: number,
    j: number,
    inRun: boolean,
  ): number[] | undefined => {
    if (i === letters.length) return [];
    if (j >= chars.length) return undefined;
    const key = (i * (chars.length + 1) + j) * 2 + (inRun ? 1 : 0);
    if (failed.has(key)) return undefined;
    const result =
      takes(i, j, inRun) ?? wordRuns(i, j + 1, inRun && !isWordChar(chars[j]));
    if (!result) failed.add(key);
    return result;
  };
  // A typed word may instead be the initials of the words that come next
  // ("lp" after "team" in "team-launch-planning"): letters[i..] to the end of
  // their typed word lead the words from chars[j] on. A later typed word's
  // initials elsewhere in the name do not count, so "lat ts" cannot take "ts"
  // from "the shared" in "pick the latest message with the shared ordering".
  const initials = (i: number, j: number): number[] | undefined =>
    chars[j] === letters[i]
      ? taking(
          j,
          i + 1 === letters.length || typedStarts.has(i + 1)
            ? after(i + 1, j)
            : initials(i + 1, nextWord(j)),
        )
      : undefined;
  /** The rest of the match once letters[i - 1] matched chars[j]. */
  const after = (i: number, j: number): number[] | undefined =>
    wordRuns(i, j + 1, true) ??
    (typedStarts.has(i) ? initials(i, nextWord(j)) : undefined);
  // The first typed word may be the initials of any run of name words ("ny
  // city" in "new york city", "lp notes" in "team-launch-planning-notes").
  const firstInitials = () => {
    for (let j = nextWord(-1); j < chars.length; j = nextWord(j)) {
      const found = initials(0, j);
      if (found) return found;
    }
    return undefined;
  };
  const runs =
    inOrder === letters.length
      ? (wordRuns(0, 0, false) ?? (several ? firstInitials() : undefined))
      : undefined;
  if (runs) return found(MatchRank.wordRuns, runs.reverse());
  // Then each typed word must start a word in the name, in any order, or
  // continue the previous typed word ("react-native" in "reactnative").
  const words = needle.split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  const anyOrder = words.length ? anyOrderWords(text, words, run) : undefined;
  if (anyOrder) return found(MatchRank.words, anyOrder);
  // Last, letters in order within words (see `MatchRank.inOrder`).
  if (inOrder < letters.length || !/^[\p{L}\p{M}\p{N}]+$/u.test(needle))
    return undefined;
  const inWords = lettersInWords(chars, letters);
  return inWords && found(MatchRank.inOrder, inWords);
}

/** Where each typed word starts a word in `text`, in any order, or continues
 * the previous typed word (`MatchRank.words`): the matched code points, or
 * undefined. */
function anyOrderWords(
  text: string,
  words: string[],
  run: (at: number, typed: string) => number[],
): number[] | undefined {
  // Where each typed word can match: at a word start, or right after a match
  // of the previous typed word.
  const matches: { word: string; places: number[]; first: number }[] = [];
  for (const word of words) {
    // A one-letter word ("q" in "q&a", or "की" with its vowel sign) must end
    // where a name word ends, so "q" cannot match the start of "quality".
    const single = oneLetter(word);
    const before = matches.at(-1);
    const previousEnds = new Set(
      before?.places.map((at) => at + before.word.length),
    );
    const places: number[] = [];
    for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1))
      if (
        (previousEnds.has(at) || !isWordChar(text[at - 1])) &&
        (!single || !isWordChar(text[at + word.length]))
      )
        places.push(at);
    const [first] = places;
    if (first === undefined) return undefined;
    matches.push({ word, places, first });
  }
  // Underline from the last word back, so a word that continues the one
  // before it keeps the copy it continues.
  const positions = new Set<number>();
  let next: number | undefined;
  for (const { word, first } of matches.reverse()) {
    const at =
      next !== undefined && isWordChar(text[next - 1])
        ? next - word.length
        : first;
    for (const position of run(at, word)) positions.add(position);
    next = at;
  }
  return [...positions].sort((a, b) => a - b);
}

/** Where `letters` match `chars` in order, the first at a word start and
 * each later one in the previous letter's word or at a later word start
 * (`MatchRank.inOrder`): the matched code points, or undefined. */
function lettersInWords(chars: string[], letters: string[]) {
  // Each code point's word, counted from 1, or 0 between words.
  const word: number[] = [];
  let count = 0;
  chars.forEach((char, j) => {
    const inWord = isWordChar(char);
    if (inWord && !isWordChar(chars[j - 1])) count += 1;
    word.push(inWord ? count : 0);
  });
  const failed = new Set<number>();
  const from = (i: number, last: number): number[] | undefined => {
    if (i === letters.length) return [];
    const key = i * (chars.length + 1) + last + 1;
    if (failed.has(key)) return undefined;
    for (let j = last + 1; j < chars.length; j++) {
      if (chars[j] !== letters[i]) continue;
      const starts = word[j] !== 0 && word[j] !== word[j - 1];
      const stays = last >= 0 && word[j] !== 0 && word[j] === word[last];
      if (!starts && !stays) continue;
      const rest = from(i + 1, j);
      if (rest) {
        rest.push(j);
        return rest;
      }
    }
    failed.add(key);
    return undefined;
  };
  return from(0, -1)?.reverse();
}

export const matchRank = (label: string, needle: string) =>
  matchName(label, needle)?.rank;

/** The words of typed text. Each is a search term of its own. */
export const searchTerms = (needle: string) =>
  needle.split(/\s+/u).filter(Boolean);

/** Where the ranks of rows found only word by word begin: after every row
 * that matches the whole typed text, whatever its caller adds to that rank
 * (field penalties here; relationship bands, ten apart, in people search). */
export const TERMS_APART = 100;

/** One text a row can be found by, and its own rule for typed text: how well
 * that text matches a label, and the code points it covers. */
export type Field = {
  label: string;
  match: (
    label: string,
    text: string,
  ) => { rank: number; positions: number[] } | undefined;
};

/**
 * A field matched by the name rule (`matchName`). Text that is not the row's
 * own name takes a `cap`, the loosest rank that still matches, and a
 * `penalty` added to its rank. `rank` gives every match one rank instead.
 */
export const nameField = (
  label: string | undefined,
  options: { cap?: MatchRank; penalty?: number; rank?: number } = {},
): Field => ({
  label: label ?? "",
  match: (text, needle) => {
    const found = matchName(text, needle);
    return found && found.rank <= (options.cap ?? MatchRank.words)
      ? {
          rank: options.rank ?? found.rank + (options.penalty ?? 0),
          positions: found.positions,
        }
      : undefined;
  },
});

/** The best rank of one piece of text among a row's fields, else Infinity. */
const bestRank = (fields: readonly Field[]) => (text: string) =>
  Math.min(
    ...fields.map(({ label, match }) => match(label, text)?.rank ?? Infinity),
  );

/** Stands in for a code point another word holds. It is not a letter, so it
 * ends words as a separator does, and nothing typed matches it. */
const HELD = "\u0000";
/** How many places `placeTerms` tries for one row. A few typed words need a
 * handful. The bound is for text such as one letter typed many times. */
const PLACE_TRIES = 200;

type Place = {
  rank: number;
  field: number;
  positions: number[];
  fragments: string[];
};

/**
 * A place in the row for each typed word, no two in the same fragment, or
 * undefined. A fragment is a run of letters, marks and digits in one field:
 * "team-ops" has two, "quality" one. A word holds every fragment its match
 * touches, so initials hold each word they start. A word of one letter takes
 * only a place that starts a fragment. The result is the assignment whose
 * weakest word ranks best, from `from` up, and among those the one that keeps
 * each word in the earliest field that can hold it.
 */
function placeTerms(
  terms: readonly string[],
  fields: readonly Field[],
  from: number,
): { rank: number; places: Place[] } | undefined {
  const texts = fields.map(({ label, match }, field) => {
    // Lowercased as the rules compare it, so every match has its positions.
    const chars = [...label.toLowerCase()];
    let fragment = -1;
    return {
      match,
      chars,
      aligned: chars.length === [...label].length,
      fragments: chars.map((char, at) =>
        isWordChar(char)
          ? `${field}:${isWordChar(chars[at - 1]) ? fragment : ++fragment}`
          : undefined,
      ),
    };
  });
  let tries = PLACE_TRIES;
  // The next rank worth allowing: the best one a search turned down.
  let next = Infinity;
  // Each field's rule finds its best match in what is left of the label, so
  // the first field that matches within `limit` gives the word's place.
  const find = (term: string, closed: ReadonlySet<string>, limit: number) => {
    for (const [field, text] of texts.entries()) {
      const found = text.match(
        text.chars
          .map((char, at) =>
            closed.has(text.fragments[at] ?? "") ? HELD : char,
          )
          .join(""),
        term,
      );
      if (!found) continue;
      // One typed letter must start its fragment. A rule's best match is
      // inside a word only when no word of the field starts with the letter.
      if (
        oneLetter(term) &&
        isWordChar(text.chars[(found.positions[0] ?? 0) - 1])
      )
        continue;
      if (found.rank > limit) next = Math.min(next, found.rank);
      else
        return {
          rank: found.rank,
          field,
          positions: text.aligned ? found.positions : [],
          fragments: [
            ...new Set(
              found.positions.flatMap((at) => text.fragments[at] ?? []),
            ),
          ],
        };
    }
    return undefined;
  };
  // `taken` fragments hold earlier words. `avoid` holds the ones this word
  // gave up so that a later word could have them.
  const place = (
    index: number,
    taken: readonly string[],
    avoid: readonly string[],
    limit: number,
  ): Place[] | undefined => {
    const term = terms[index];
    if (term === undefined) return [];
    if (tries-- <= 0) return undefined;
    const here = find(term, new Set([...taken, ...avoid]), limit);
    if (!here) return undefined;
    const rest = place(index + 1, [...taken, ...here.fragments], [], limit);
    if (rest) return [here, ...rest];
    // Any other place that helps leaves one of these fragments free.
    for (const fragment of here.fragments) {
      const moved = place(index, taken, [...avoid, fragment], limit);
      if (moved) return moved;
    }
    return undefined;
  };
  for (let limit = from; Number.isFinite(limit); limit = next) {
    next = Infinity;
    const places = place(0, [], [], limit);
    if (places) return { rank: limit, places };
  }
  return undefined;
}

/**
 * A row's rank for typed text, or undefined. `fields` are the texts the row
 * can be found by, each with its own rule, cap and penalty. `rank` is the
 * row's rule for one piece of text, by default the best of its fields, and
 * undefined or Infinity for no match.
 *
 * The whole text is tried first, so a row it matches ranks as before. Failing
 * that, text of several words matches when every word does, in any order,
 * each in any of the row's fields and no two in the same fragment
 * (`placeTerms`): a typed space says the words are different words of the
 * row. Such a row ranks by its weakest word, `TERMS_APART` later. One word is
 * only ever the whole text.
 */
export function rankTerms(
  needle: string,
  fields: readonly Field[],
  rank: (text: string) => number | undefined = bestRank(fields),
): number | undefined {
  const found = (text: string) => {
    const value = rank(text);
    return value !== undefined && Number.isFinite(value) ? value : undefined;
  };
  const whole = found(needle);
  if (whole !== undefined) return whole;
  const terms = searchTerms(needle);
  if (terms.length < 2) return undefined;
  let weakest = 0;
  for (const term of terms) {
    const value = found(term);
    if (value === undefined) return undefined;
    weakest = Math.max(weakest, value);
  }
  const placed = placeTerms(terms, fields, weakest);
  return placed && TERMS_APART + placed.rank;
}

/**
 * The code points of a row's shown label, its first field, to underline for
 * typed text: where the whole text matches it or, failing that, the places
 * in it that the row's words were found through (`placeTerms`). A word placed
 * in another field underlines nothing, and a word no field holds is left out,
 * as when a chat is listed for its agent. A match looser than `cap` is not
 * underlined.
 */
export function matchedPositions(
  needle: string,
  fields: readonly Field[],
  cap = Infinity,
): number[] | undefined {
  const [shown] = fields;
  const whole = shown?.match(shown.label, needle);
  if (whole && whole.rank <= cap) return whole.positions;
  const terms = searchTerms(needle);
  if (terms.length < 2) return undefined;
  const rank = bestRank(fields);
  const held = terms.filter((term) => Number.isFinite(rank(term)));
  const placed = placeTerms(held, fields, Math.max(0, ...held.map(rank)));
  const positions = new Set(
    placed?.places.flatMap((place) =>
      place.field === 0 && place.rank <= cap ? place.positions : [],
    ),
  );
  return positions.size ? [...positions].sort((a, b) => a - b) : undefined;
}
