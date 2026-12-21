import { type Context, symbols } from "@deepseek-ai/cordis";
import type { MentionAccess } from "./instruction-access";
import type { AgentKey } from "./membership";
import type { Agents } from "./types";

type Proposal = Readonly<{
  key: AgentKey;
  agent: string;
  community: string;
  plugin: string;
  senders: MentionAccess;
}>;
type Review = Proposal & { decide(allow: boolean): void };

// Only the app can settle an owner's review. The plugin-facing service proxy
// exposes every property, including TypeScript private fields.
const pending = new WeakMap<object, Review>();
const original = (agents: Agents) =>
  (Reflect.get(agents, symbols.original) as object | undefined) ?? agents;
export const pendingMentionAccess = (agents: Agents) =>
  pending.get(original(agents));

export function reviewMentionAccess(
  agents: Agents,
  ctx: Context,
  proposal: Proposal,
  current: () => boolean,
  notify: () => void,
) {
  const service = original(agents);
  if (pending.has(service))
    throw new Error("A mention request is already open");
  return new Promise<boolean>((resolve) => {
    const review = {
      ...proposal,
      decide(allow: boolean) {
        if (pending.get(service) !== review) return;
        pending.delete(service);
        stop();
        unsubscribe();
        resolve(allow && current());
        notify();
      },
    };
    const recheck = () => {
      if (!current()) review.decide(false);
    };
    const stop = ctx.pluginStatus.subscribe(recheck);
    const unsubscribe = agents.subscribe(recheck);
    pending.set(service, review);
    notify();
  });
}
