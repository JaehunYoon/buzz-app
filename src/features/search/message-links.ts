import { parseBuzzLink } from "../navigation/buzz-links";
import {
  bareHostParts,
  messageLinkParts,
} from "../messages/message-link-parts";
import { isLiteralMarkdownContext } from "../messages/markdown-preparation";
import { MAX_MARKDOWN_LENGTH, safeLinkUrl } from "../relay/message-content";
import { parseCommonMark, type MarkdownNode } from "../markdown/parse-cache";

/** Whether `node`, or text inside it, is something a message draws as a link. */
function hasLink(node: MarkdownNode): boolean {
  if (node.type === "link")
    return (
      !!node.url &&
      (!!safeLinkUrl(node.url) || parseBuzzLink(node.url) !== null)
    );
  // Code, images, HTML and link definitions are drawn as written.
  if (isLiteralMarkdownContext(node.type)) return false;
  if (node.type === "text")
    return (
      !!node.value &&
      (messageLinkParts(node.value).some((part) => part.url) ||
        bareHostParts(node.value).some((part) => part.url))
    );
  return !!node.children?.some(hasLink);
}

/**
 * Whether a message body draws a link: a `[label](url)`, `<url>`, a bare
 * `https://` or `buzz://` URL, or a host such as `example.com/page`. Text in
 * code is not a link, as it is not in the message. A body too long to render
 * as Markdown shows as plain text, so it has none.
 */
export function messageHasLink(content: string): boolean {
  if (content.length > MAX_MARKDOWN_LENGTH) return false;
  const scan = parseCommonMark(content);
  return !scan.tooDeep && hasLink(scan.tree);
}
