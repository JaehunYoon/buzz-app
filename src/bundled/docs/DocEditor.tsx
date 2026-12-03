import type {
  DocumentEditorHandle,
  DocumentEditorProps,
} from "../../plugins/author";
import type { RelaySession } from "../../features/relay/session";
import { MAX_DOC_BYTES } from "./model";
import { useDocImages, useDocsUi } from "./ui";

export type DocEditorHandle = DocumentEditorHandle;
export function DocEditor({
  session,
  channel,
  ...props
}: Omit<DocumentEditorProps, "maxLength" | "images"> & {
  session: RelaySession;
  channel?: string | undefined;
}) {
  const Editor = useDocsUi().conversation.DocumentEditor;
  const images = useDocImages(session, channel);
  return (
    <Editor
      {...props}
      maxLength={MAX_DOC_BYTES}
      images={images}
      label="Doc body"
      placeholder="Write your doc…"
    />
  );
}
