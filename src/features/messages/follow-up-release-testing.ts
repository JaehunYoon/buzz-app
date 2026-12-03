import { afterEach, beforeEach } from "vitest";
import { followUpRelease } from "./follow-up-release";

/**
 * Turns both release switches on for each test in the calling file, for
 * tests of behavior that ships once a later build enables it, and off again
 * after each test.
 */
export function enableFollowUpRelease() {
  beforeEach(() => {
    followUpRelease.durableIntents = true;
    followUpRelease.agentDmQueue = true;
  });
  afterEach(() => {
    followUpRelease.durableIntents = false;
    followUpRelease.agentDmQueue = false;
  });
}
