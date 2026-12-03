/**
 * Queued follow-up records that the current Stable build can't read yet.
 * This build reads all of them, so a later build can turn the writes on once
 * a Stable release contains this reader (AGENTS.md, Beta → Stable). Until
 * then each switch is off and the queue behaves as before for that record.
 */
export const followUpRelease = {
  /**
   * Saved intents another window or a restart must honor: a Stop's pause, a
   * hold on later rows after Send now, a pending Remove, and a Send now that
   * keeps an earlier live hand-off's evidence instead of holding later rows.
   */
  durableIntents: false,
  /** Messages to the viewer's own agent in a DM queue as in a Solo chat. */
  agentDmQueue: false,
};
