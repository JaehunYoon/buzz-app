import type { ChannelMessage } from "../relay/contracts";
import { plainText } from "../markdown/plain-text";

/** Content eligibility is shared by the ordinary title row and the gutter.
 * Renderer claims and whether threads can open are decided by the caller. */
export function isThreadTitleLine(
  row: ChannelMessage,
  startsThreads = true,
): boolean {
  return (
    !!row.threadTitle &&
    !/[\r\n]/.test(row.content.trim()) &&
    !!plainText(row.content, { limit: 280 }) &&
    !row.threadRootId &&
    (startsThreads || row.replyCount > 0) &&
    row.delivery !== "failed" &&
    row.delivery !== "unknown" &&
    !!row.content.trim() &&
    !row.attachments.length &&
    !row.forward &&
    !row.diff &&
    !row.agentEnvelope &&
    !row.pluginRequest &&
    !row.audience &&
    !row.workflowOwnerId &&
    !row.membership &&
    !row.huddle
  );
}
