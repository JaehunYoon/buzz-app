import { useSyncExternalStore } from "react";
import type { Contribution } from "../../plugins/contributions";
import type { ChannelMessage } from "../relay/contracts";
import type { ContributionReader, GutterMark } from "./contracts";
import { ContributionBoundary, contributionKey } from "./ContributionBoundary";
import { ThreadIcon } from "../../shared/design-system/icons";

const empty: readonly Contribution<GutterMark>[] = [];
const noSubscribe = () => () => {};
const noMarks = () => empty;

export function useGutterMarks(
  registry: ContributionReader<GutterMark> | undefined,
) {
  return useSyncExternalStore(
    registry?.subscribe ?? noSubscribe,
    registry?.snapshot ?? noMarks,
    noMarks,
  );
}

/** Optional matchers cannot hide a message or prevent another match. */
export function matchingGutterMark(
  entries: readonly Contribution<GutterMark>[],
  message: ChannelMessage,
) {
  return entries.find((entry) => {
    try {
      return entry.matches(message);
    } catch {
      return false;
    }
  });
}

type Mark = Contribution<GutterMark> | undefined;
export function GutterMarkBadge({ mark }: { mark: Mark }) {
  if (!mark) return <ThreadIcon />;
  return (
    <ContributionBoundary key={contributionKey(mark)} fallback={<ThreadIcon />}>
      <mark.badge />
    </ContributionBoundary>
  );
}

export function GutterMarkPreview({
  mark,
  message,
}: {
  mark: Mark;
  message: ChannelMessage;
}) {
  if (!mark?.preview) return null;
  return (
    <ContributionBoundary
      key={`${contributionKey(mark)}:${message.id}`}
      fallback={null}
    >
      <mark.preview message={message} />
    </ContributionBoundary>
  );
}
