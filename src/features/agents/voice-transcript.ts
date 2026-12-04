import { threadReplyTags } from "../relay/thread-reference";
import { MESSAGE_SOURCE_TAG } from "../relay/contracts";
import { unconfirmedAgentEvent, type AgentEventTemplate } from "./native";

type Draft = {
  text: string;
  paused?: boolean;
  finishing?: boolean;
  uncertainId?: string;
  sent?: string;
  id?: string;
  editAt?: number;
  pending?: Promise<void> | undefined;
};

/** A spoken line keeps the same original message through its final revision. */
export function streamVoiceTranscript(
  destination: Readonly<{
    channelId: string;
    root?: string;
    parentId?: string;
  }>,
  signal: AbortSignal,
  enabled: () => boolean,
  publish: (
    event: AgentEventTemplate,
  ) => Promise<{ id: string; created_at: number }>,
  hasOriginal: (id: string) => Promise<boolean>,
  discardAbsent?: (id: string) => Promise<void>,
) {
  const channelTag = ["h", destination.channelId];
  const start = (text: string) =>
    publish({
      kind: 9,
      content: text,
      tags: [
        channelTag,
        [MESSAGE_SOURCE_TAG, "huddle-transcript"],
        ...threadReplyTags(destination.root, destination.parentId),
      ],
    });
  let draft: Draft | undefined;
  const flush = (line: Draft, final = false): Promise<void> =>
    (line.pending ??= (async () => {
      const allowed = () =>
        !signal.aborted && (final || (!line.finishing && enabled()));
      while (allowed() && line.text.trim() && line.text !== line.sent) {
        // The relay resolves edit precedence at whole-second precision.
        if (line.editAt !== undefined) {
          const remaining = (line.editAt + 1) * 1000 - Date.now();
          if (remaining > 0)
            await new Promise((resolve) => setTimeout(resolve, remaining));
        }
        if (!allowed()) return;
        const text = line.text;
        if (line.id) {
          try {
            const edit = await publish({
              kind: 40003,
              content: text,
              tags: [channelTag, ["e", line.id]],
            });
            line.editAt = edit.created_at;
          } catch (error) {
            // The relay may have accepted this edit. Write the final text at
            // a later timestamp even if it matches the last confirmed text.
            delete line.sent;
            line.editAt = Math.max(
              line.editAt ?? 0,
              Math.floor(Date.now() / 1000),
            );
            throw error;
          }
        } else {
          try {
            line.id = (await start(text)).id;
          } catch (error) {
            const id = unconfirmedAgentEvent(error);
            if (id) line.uncertainId = id;
            throw error;
          }
        }
        line.sent = text;
      }
    })().finally(() => {
      line.pending = undefined;
    }));
  return {
    append(delta: string) {
      if (signal.aborted) return;
      draft ??= { text: "" };
      const line = draft;
      line.text += delta;
      if (!enabled() || line.paused || line.pending) return;
      void flush(line).catch((error: unknown) => {
        line.paused = true;
        if (!signal.aborted)
          console.warn("Huddle live transcript update failed", error);
      });
    },
    async finish(text: string) {
      const line = draft;
      draft = undefined;
      if (signal.aborted) return;
      const empty = !text.trim();
      if (!line) return empty ? undefined : (await start(text)).id;
      line.finishing = true;
      await line.pending?.catch(() => {});
      if (signal.aborted) return;
      if (line.uncertainId && (await hasOriginal(line.uncertainId))) {
        line.id = line.uncertainId;
      }
      if (signal.aborted) return;
      if (empty) {
        if (line.id)
          await publish({
            kind: 5,
            content: "",
            tags: [channelTag, ["e", line.id], ["k", "9"]],
          });
        else if (line.uncertainId) await discardAbsent?.(line.uncertainId);
        return;
      }
      line.text = text;
      await flush(line, true);
      if (!signal.aborted && line.sent === text) return line.id;
    },
  };
}
