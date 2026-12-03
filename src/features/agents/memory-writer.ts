// How a plugin tool's memory write reaches native as that plugin. Only the
// app's own dispatch of an added tool passes a writer, the plugin that
// registered the tool as the app recorded it, and only through here: the
// handles plugins get to act as an agent carry none, so no plugin can name
// another. This is attribution inside one trust domain, not protection
// against hostile code in the same page: see `native.ts` for what native
// checks and what it can't.
import type { AgentKey } from "./membership";
import type { RelayEvent } from "../relay/events";

type RememberAs = (
  agent: AgentKey,
  writer: string,
  slug: string,
  body: string | null,
  after: number,
) => Promise<RelayEvent>;

let host: RememberAs | undefined;

/** The agents service takes writes as a plugin while it runs. */
export function writeMemoryAs(remember: RememberAs | undefined) {
  host = remember;
}

export function rememberAs(...args: Parameters<RememberAs>) {
  if (!host) throw new Error("Memory can't be written as a plugin here");
  return host(...args);
}
