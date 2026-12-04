import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  PERSON_PROMPT_RE,
  AUTHOR_PROMPT_RE,
  CHANNEL_PROMPT_RE,
  isChannelUuid,
  isHexPubkey,
  isViewerHandle,
  normalizeFromHandle,
  normalizeInChannel,
  operatorMatches,
  parseAuthorKindFilter,
  parseSearchOperators,
  searchTextSyntax,
} from "./parseSearchOperators";

const conformance = JSON.parse(
  readFileSync(
    new URL("./search-operators.fixtures.json", import.meta.url),
    "utf8",
  ),
) as {
  now: string;
  cases: {
    name: string;
    query: string;
    text: string;
    from: string | null;
    in: string | null;
    since: string | null;
    until: string | null;
    fullText: boolean;
    positive: boolean;
  }[];
};
/** A fixture's zone-less local time, in unix seconds. */
const localSeconds = (time: string | null) =>
  time === null ? null : Math.floor(new Date(time).getTime() / 1000);

it.each(conformance.cases)("conforms to the portable grammar: $name", (row) => {
  const parsed = parseSearchOperators(row.query, new Date(conformance.now));
  const { text, from, in: inValue, since, until } = parsed;
  expect({
    text,
    from,
    in: inValue,
    since,
    until,
    ...searchTextSyntax(parsed.text),
  }).toEqual({
    text: row.text,
    from: row.from,
    in: row.in,
    since: localSeconds(row.since),
    until: localSeconds(row.until),
    fullText: row.fullText,
    positive: row.positive,
  });
});

it("recognizes me as the viewer, in any case, with or without @", () => {
  for (const value of ["me", "@me", "ME", "@Me"])
    assert.equal(isViewerHandle(value), true);
  for (const value of ["meg", "@m", "", "@"])
    assert.equal(isViewerHandle(value), false);
});

/** What a query with no operators parses to, apart from its text. */
const noOperators = {
  from: null,
  in: null,
  to: null,
  is: [],
  has: [],
  since: null,
  until: null,
  invalidDates: [],
};

const assert = {
  equal: (actual: unknown, expected: unknown) =>
    expect(actual).toEqual(expected),
  deepEqual: (actual: unknown, expected: unknown) =>
    expect(actual).toEqual(expected),
};

it("leaves plain text unchanged", () => {
  assert.deepEqual(parseSearchOperators("  deploy  "), {
    text: "deploy",
    ...noOperators,
  });
});

it("extracts from / in / after / before and keeps remaining FTS text", () => {
  const parsed = parseSearchOperators(
    "deploy from:deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef in:#general after:2024-01-15 before:2024-02-01 status",
  );
  assert.equal(parsed.text, "deploy status");
  assert.equal(
    parsed.from,
    "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
  );
  assert.equal(parsed.in, "#general");
  assert.equal(
    parsed.since,
    Math.floor(new Date(2024, 0, 15).getTime() / 1000),
  );
  assert.equal(
    parsed.until,
    Math.floor(new Date(2024, 1, 1).getTime() / 1000) - 1,
  );
});

it("before: excludes the named day's exact local midnight", () => {
  const localMidnight = Math.floor(new Date(2024, 1, 1).getTime() / 1000);
  const parsed = parseSearchOperators("deploy before:2024-02-01");

  assert.equal(parsed.until, localMidnight - 1);
  // The relay keeps events where `created_at <= until`, so a message stamped
  // exactly at midnight must fail that predicate.
  assert.equal(localMidnight <= (parsed.until ?? 0), false);
});

it("keeps invalid date operators in the FTS text", () => {
  const parsed = parseSearchOperators("notes after:soon before:later");
  assert.equal(parsed.text, "notes after:soon before:later");
  assert.equal(parsed.since, null);
  assert.equal(parsed.until, null);
});

it("later operators of the same kind win", () => {
  const parsed = parseSearchOperators(
    "from:@alice from:@bob in:one in:two after:2024-01-01 after:2024-03-01",
  );
  assert.equal(parsed.from, "@bob");
  assert.equal(parsed.in, "two");
  assert.equal(parsed.since, Math.floor(new Date(2024, 2, 1).getTime() / 1000));
  assert.equal(parsed.text, "");
});

it("rejects impossible calendar dates", () => {
  const parsed = parseSearchOperators("x after:2024-02-30");
  assert.equal(parsed.since, null);
  assert.equal(parsed.text, "x after:2024-02-30");
});

it("does not treat hyphen or slash adjacent tokens as operators", () => {
  assert.deepEqual(parseSearchOperators("built-in:react hooks"), {
    text: "built-in:react hooks",
    ...noOperators,
  });
  assert.deepEqual(parseSearchOperators("sign-in:flow broken"), {
    text: "sign-in:flow broken",
    ...noOperators,
  });
  assert.deepEqual(parseSearchOperators("https://x.com/in:foo"), {
    text: "https://x.com/in:foo",
    ...noOperators,
  });
});

it("strips trailing punctuation from operator values", () => {
  const parsed = parseSearchOperators("deploy in:general, from:@alice.");
  assert.equal(parsed.in, "general");
  assert.equal(parsed.from, "@alice");
  assert.equal(parsed.text, "deploy");
});

it("helpers recognize hex pubkeys and channel uuids", () => {
  assert.equal(
    isHexPubkey(
      "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    ),
    true,
  );
  assert.equal(isHexPubkey("npub1abc"), false);
  assert.equal(isChannelUuid("11111111-1111-1111-1111-111111111111"), true);
  assert.equal(normalizeFromHandle("@alice"), "alice");
  assert.equal(normalizeInChannel("#general"), "general");
  assert.equal(normalizeInChannel("@alice"), "@alice");
  assert.equal(normalizeInChannel("@"), "");
  assert.equal(parseAuthorKindFilter("people"), "people");
  assert.equal(parseAuthorKindFilter("PEOPLE"), "people");
  assert.equal(parseAuthorKindFilter("@people"), undefined);
  assert.equal(parseAuthorKindFilter("me"), undefined);
  assert.equal(parseAuthorKindFilter("agents"), "agents");
  assert.equal(parseAuthorKindFilter("agent"), "agents");
  assert.equal(parseAuthorKindFilter("AGENTS"), "agents");
  assert.equal(parseAuthorKindFilter("@agents"), undefined);
  assert.equal(parseAuthorKindFilter("@agent"), undefined);
});

it.each([
  ["2025-03-31T12:00:00", "1m", "2025-02-28T00:00:00"],
  ["2024-03-31T12:00:00", "1m", "2024-02-29T00:00:00"],
  ["2025-01-31T12:00:00", "2m", "2024-11-30T00:00:00"],
  ["2024-02-29T12:00:00", "1y", "2023-02-28T00:00:00"],
  ["2025-03-31T12:00:00", "7d", "2025-03-24T00:00:00"],
])(
  "on %s, during:%s starts on the target month's day, or its last day",
  (now, period, since) => {
    expect(
      parseSearchOperators(`notes during:${period}`, new Date(now)).since,
    ).toBe(localSeconds(since));
  },
);

it("reads a space after from:, in: or to: before an @name or #channel", () => {
  const parsed = parseSearchOperators(
    "deploy from: @alice in: #general to: @bob",
  );
  assert.equal(parsed.from, "@alice");
  assert.equal(parsed.in, "#general");
  assert.equal(parsed.to, "@bob");
  assert.equal(parsed.text, "deploy");
});

it("leaves a spaced operator without an @name or #channel as text", () => {
  // Only a complete @name or #channel is joined; `from:` alone names nobody.
  for (const query of ["from: alice", "from: @", 'from: "alice"'])
    assert.equal(parseSearchOperators(query).from, null);
  assert.equal(parseSearchOperators("from: alice").text, "from: alice");
});

it("does not read a spaced operator inside quotes", () => {
  const parsed = parseSearchOperators('"from: @alice" deploy');
  assert.equal(parsed.from, null);
  assert.equal(parsed.text, '"from: @alice" deploy');
});

it("opens the person picker on a spaced from: or to:", () => {
  for (const [query, token, value] of [
    ["deploy from: @al", "from: @", "al"],
    ["to:@al", "to:@", "al"],
    ["in: @al", "in: @", "al"],

    // The sign alone opens it, as in the unspaced from:@ and in:@.
    ["deploy from: @", "from: @", ""],

    ["to: @", "to: @", ""],

    ["in: @", "in: @", ""],
  ] as const) {
    const match = operatorMatches(query, PERSON_PROMPT_RE).at(-1);
    assert.equal([match?.[1], match?.[2]], [token, value]);
  }
  assert.equal(operatorMatches("in: #gen", PERSON_PROMPT_RE).length, 0);
});

it("opens the channel and author pickers on a spaced in: # or from: @", () => {
  const channel = operatorMatches("deploy in: #", CHANNEL_PROMPT_RE).at(-1);
  assert.equal([channel?.[1], channel?.[2]], ["#", ""]);
  assert.equal(operatorMatches("in: @", CHANNEL_PROMPT_RE).length, 0);
  const author = operatorMatches("deploy from: @", AUTHOR_PROMPT_RE).at(-1);
  assert.equal([author?.[1], author?.[2]], ["@", ""]);
});

it("reads to:, is: and has:, and the last to: wins", () => {
  const parsed = parseSearchOperators(
    "notes to:@alice to:@bob is:dm is:thread has:link",
  );
  assert.equal(parsed.to, "@bob");
  assert.deepEqual(parsed.is, ["dm", "thread"]);
  assert.deepEqual(parsed.has, ["link"]);
  assert.equal(parsed.text, "notes");
});

it("reads is: and has: values in any case, once each", () => {
  const parsed = parseSearchOperators("IS:DM is:dm Has:Link");
  assert.deepEqual(parsed.is, ["dm"]);
  assert.deepEqual(parsed.has, ["link"]);
});

it("keeps is: and has: values it does not read as text", () => {
  const parsed = parseSearchOperators("notes is:saved has:image has:");
  assert.equal(parsed.text, "notes is:saved has:image has:");
  assert.deepEqual(parsed.is, []);
  assert.deepEqual(parsed.has, []);
});

it("lists date operators it cannot read, and keeps them as text", () => {
  const parsed = parseSearchOperators("notes after:soon, during:2025");
  assert.equal(parsed.text, "notes after:soon,");
  assert.deepEqual(parsed.invalidDates, ["after:soon"]);
});
