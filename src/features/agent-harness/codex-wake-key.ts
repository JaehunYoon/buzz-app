export const CODEX_KEYED_WAKE_PREFIX = "buzz.codex.keyed-wake.v1:";

export const keyedStorePrefix = (agent: string) =>
  `${CODEX_KEYED_WAKE_PREFIX}${agent}:`;

export const keyedStoreKey = (agent: string, key: string) =>
  `${keyedStorePrefix(agent)}${key}`;

export const codexWakeKey = (id: string) => `buzz-wake:${id}`;
