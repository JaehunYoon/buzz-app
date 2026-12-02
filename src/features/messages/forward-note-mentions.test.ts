import { expect, it } from "vitest";
import { literalNote } from "../relay/forwarded-message";
import {
  mentionQuery,
  noteCandidates,
  noteMentions,
} from "./forward-note-mentions";

const sam = { pubkey: "1".repeat(64), name: "Sam" };
const samLee = { pubkey: "2".repeat(64), name: "Sam Lee" };
const avery = { pubkey: "3".repeat(64), name: "Avery Chen" };

it("reads the @word before the caret, not an email address", () => {
  expect(mentionQuery("hi @sa", 6)).toEqual({ start: 3, query: "sa" });
  expect(mentionQuery("@", 1)).toEqual({ start: 0, query: "" });
  expect(mentionQuery("me@sa", 5)).toBeUndefined();
  expect(mentionQuery("hi @sa there", 12)).toBeUndefined();
});

it("ranks names that start with the query before later words", () => {
  expect(noteCandidates([avery, samLee, sam], "")).toHaveLength(3);
  expect(noteCandidates([avery, samLee, sam], "ch")).toEqual([avery]);
  expect(noteCandidates([samLee, avery, sam], "sa")).toEqual([sam, samLee]);
});

it("keeps only picked people the note still names, preferring longer names", () => {
  expect(noteMentions("ask @Sam Lee", [sam, samLee])).toEqual([samLee]);
  expect(noteMentions("@Sam and @Sam Lee", [sam, samLee])).toEqual([
    samLee,
    sam,
  ]);
  expect(noteMentions("@Samuel", [sam])).toEqual([]);
  expect(noteMentions("x@Sam", [sam])).toEqual([]);
});

it("escapes the note except the mention labels", () => {
  expect(literalNote("@Sam.Lee: see *this*", ["Sam.Lee"])).toBe(
    "@Sam.Lee: see \\*this\\*",
  );
});
