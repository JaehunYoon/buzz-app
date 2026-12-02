import type { ChannelSummary } from "../relay/contracts";
import type { RecipientChannel } from "./RecipientPicker";

/** A channel you can post a message in now: a settled stream or forum you
 * have joined, not a preview, huddle room or archive. */
export const postableChannel = (item: ChannelSummary) =>
  (item.channelType === "stream" || item.channelType === "forum") &&
  !item.huddle &&
  !item.metadataPending &&
  !item.pending &&
  !item.cached &&
  !item.readOnly &&
  !item.archived;

/** The facts a pick keeps of a channel. The summary's roster can exceed what
 * a send's recovery record may hold in a large channel, so only these stay. */
export const recipientChannel = (item: ChannelSummary): RecipientChannel => ({
  id: item.id,
  name: item.name,
  ...(item.private ? { private: true } : {}),
});
