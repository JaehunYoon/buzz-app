import { parseBuzzLink } from "../navigation/buzz-links";
import {
  bareHostParts,
  messageLinkParts,
} from "../messages/message-link-parts";
import { isLiteralMarkdownContext } from "../messages/markdown-preparation";
import { MAX_MARKDOWN_LENGTH, safeLinkUrl } from "../relay/message-content";
import { parseCommonMark, type MarkdownNode } from "../markdown/parse-cache";

function drawsUrl(url: string | undefined): boolean {
  return !!url && (!!safeLinkUrl(url) || parseBuzzLink(url) !== null);
}

/** Whether `node`, or text inside it, is something a message draws as a link.
 * A reference link (`[label][ref]` with a `[ref]: url` definition) draws as a
 * link too, so it resolves through the message's definitions. */
function hasLink(
  node: MarkdownNode,
  definitions: Map<string, string>,
): boolean {
  if (node.type === "link") return drawsUrl(node.url);
  if (node.type === "linkReference")
    return (
      typeof node.identifier === "string" &&
      drawsUrl(definitions.get(node.identifier.toLowerCase()))
    );
  // Code, images, HTML and link definitions are drawn as written.
  if (isLiteralMarkdownContext(node.type)) return false;
  if (node.type === "text")
    return (
      !!node.value &&
      (messageLinkParts(node.value).some((part) => part.url) ||
        bareHostParts(node.value).some((part) => part.url))
    );
  return !!node.children?.some((child) => hasLink(child, definitions));
}

/**
 * Whether a message body draws a link: a `[label](url)`, a reference link
 * `[label][ref]` with its definition, `<url>`, a bare
 * `https://` or `buzz://` URL, or a host such as `example.com/page`. Text in
 * code is not a link, as it is not in the message. A body too long to render
 * as Markdown shows as plain text, so it has none.
 */
export function messageHasLink(content: string): boolean {
  if (content.length > MAX_MARKDOWN_LENGTH) return false;
  const scan = parseCommonMark(content);
  return !scan.tooDeep && hasLink(scan.tree, scan.definitions);
}
