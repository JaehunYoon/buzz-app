import type { RelaySession } from "../relay/session";

export const MARKDOWN_IMAGE_LIMIT = 50;

export type MarkdownImageOptions = {
  session?: Pick<RelaySession, "media"> | undefined;
};
