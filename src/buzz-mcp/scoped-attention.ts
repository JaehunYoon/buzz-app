import type { ScopedAttentionTurn } from "../features/agents/service";
import type { BuzzClient, Context } from "./client";
import { callSessionTool, sessionTools, type AddedTool } from "./session-tools";

export function scopedAttentionTools(
  turn: ScopedAttentionTurn,
  added: () => readonly AddedTool[],
) {
  const plugins = added().filter((tool) => !tool.operation);
  const approved = new Set(turn.approvedTools());
  const tools = sessionTools(plugins)
    .filter(({ name }) => approved.has(name))
    .map(({ load: _, ...tool }) => tool);
  const offered = new Set(tools.map(({ name }) => name));
  const destination = turn.destination;
  const context: Context = destination
    ? {
        channel: destination.channel,
        ...(destination.root && { root: destination.root }),
        ...(destination.topLevel && { topLevel: true }),
      }
    : {};
  return {
    tools,
    call(
      client: (check: () => void) => BuzzClient,
      name: string,
      args: Record<string, unknown>,
    ) {
      const plugin = plugins.find((tool) => tool.name === name);
      const check = () => {
        turn.signal.throwIfAborted();
        if (
          !turn.delivery.current() ||
          !offered.has(name) ||
          !turn.approvedTools().includes(name)
        )
          throw new Error("This tool is unavailable for this Interest.");
        if (plugin && !added().includes(plugin))
          throw new Error("This plugin tool is no longer available.");
      };
      return callSessionTool(
        () => {
          check();
          return client(check);
        },
        context,
        name,
        args,
        plugins,
      );
    },
  };
}
