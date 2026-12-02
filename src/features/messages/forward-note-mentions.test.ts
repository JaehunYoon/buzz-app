import { expect, it } from "vitest";
import { literalNote } from "../relay/forwarded-message";
import {
  mentionQuery,
  noteCandidates,
  noteMentions,
  placeMention,
  shiftMentions,
} from "./forward-note-mentions";

const sam = { pubkey: "1".repeat(64), name: "Sam" };
const samLee = { pubkey: "2".repeat(64), name: "Sam Lee" };
const otherSamLee = { pubkey: "4".repeat(64), name: "Sam Lee" };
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

it("ties each label to the person picked there, through later edits", () => {
  let state = placeMention("@sa", [], { start: 0, query: "sa" }, samLee);
  expect(state.note).toBe("@Sam Lee ");
  const typed = `${state.note}and @sa`;
  let placed = shiftMentions(state.note, typed, state.placed);
  state = placeMention(typed, placed, { start: 13, query: "sa" }, otherSamLee);
  expect(state.note).toBe("@Sam Lee and @Sam Lee ");
  // Deleting the first label keeps the second person, now earlier in the note.
  const edited = state.note.slice(9);
  placed = shiftMentions(state.note, edited, state.placed);
  expect(noteMentions(edited, placed)).toEqual([
    { ...otherSamLee, start: 4, end: 12 },
  ]);
  // Typing inside a label drops it.
  expect(shiftMentions(edited, "and @Sam XLee ", placed)).toEqual([]);
  // Typing before it moves it.
  expect(shiftMentions(edited, `Hi ${edited}`, placed)[0]?.start).toBe(7);
});

it("escapes the note except the labels at picked positions", () => {
  expect(
    literalNote(" @Sam.Lee: see *this* and @Sam.Lee ", [{ start: 1, end: 9 }]),
  ).toBe("@Sam.Lee: see \\*this\\* and @Sam\\.Lee");
});
