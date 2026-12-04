import type {
  DocumentEditorHandle,
  DocumentEditorProps,
} from "../../plugins/author";
import { DOCUMENT_DRAFT_LENGTH } from "../../features/markdown/document-profile";
import { useDocsUi } from "./ui";

export type DocEditorHandle = DocumentEditorHandle;
export function DocEditor(props: Omit<DocumentEditorProps, "maxLength">) {
  const Editor = useDocsUi().conversation.DocumentEditor;
  return (
    <Editor
      {...props}
      maxLength={DOCUMENT_DRAFT_LENGTH}
      allowOversizedDraft
      label="Doc body"
      placeholder="Write your doc…"
    />
  );
}
