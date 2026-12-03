export const keyedStorePrefix = (agent: string) =>
  `buzz.codex.keyed-wake.v1:${agent}:`;

export const keyedStoreKey = (agent: string, key: string) =>
  `${keyedStorePrefix(agent)}${key}`;

export const codexWakeKey = (id: string) => `buzz-wake:${id}`;
