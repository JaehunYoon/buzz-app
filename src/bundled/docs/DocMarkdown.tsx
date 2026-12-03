import type { RelaySession } from "../../features/relay/session";
import { parseDocUrl, type DocAddress } from "./model";
import { useDocImages, useDocsUi } from "./ui";
import readerStyles from "./DocsPage.module.css";

export function DocMarkdown({
  text,
  community,
  onOpen,
  session,
  channel,
  openLink,
}: {
  text: string;
  community: string;
  onOpen(address: DocAddress): void;
  session: RelaySession;
  channel: string;
  openLink?: ((url: string) => boolean) | undefined;
}) {
  const SafeMarkdown = useDocsUi().conversation.Markdown;
  const images = useDocImages(session, channel);
  return (
    <div className={readerStyles.markdown}>
      <SafeMarkdown
        content={text}
        scale="document"
        images={images}
        session={session}
        openLink={(url) => {
          const doc = parseDocUrl(url);
          if (doc?.community === community) {
            onOpen(doc);
            return true;
          }
          return openLink?.(url) ?? false;
        }}
      />
    </div>
  );
}
