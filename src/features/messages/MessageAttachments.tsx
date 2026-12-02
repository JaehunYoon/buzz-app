import {
  type SyntheticEvent,
  useCallback,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  claimMedia,
  getActiveMedia,
  releaseMedia,
  subscribeActiveMedia,
} from "../../shared/audio-playback";
import { AttachmentView } from "../conversation/AttachmentView";
import { useConversationPresentation } from "../conversation/ConversationPresentation";
import type { ConversationExtensions } from "../conversation/contracts";
import type { ChannelMessage } from "../relay/contracts";
import { safeMessageUrl } from "../relay/message-content";
import type { RelaySession } from "../relay/session";
import { AttachmentDownloadContext } from "./AttachmentDownloadContext";
import { attachmentGroups } from "./attachment-groups";
import { AttachmentImage } from "./AttachmentImage";
import { isNativeMediaSource, isProxySource } from "./attachment-source";
import { AudioAttachment } from "./AudioAttachment";
import { FileAttachment } from "./FileAttachment";
import { MediaAttachment, type MediaPlayback } from "./MediaAttachment";
import styles from "./Messages.module.css";
import { briefOf, quietBriefs } from "./live-media";

type Attachment = ChannelMessage["attachments"][number];
const none: readonly never[] = [];
const noSubscribe = () => () => {};

const lentCounts = new Map<string, number>();
let lentSnapshot: ReadonlySet<string> = new Set();
const lentListeners = new Set<() => void>();

function trackLentMedia(messageId: string, held: boolean) {
  const nextCount = (lentCounts.get(messageId) ?? 0) + (held ? 1 : -1);
  const had = lentCounts.has(messageId);
  if (nextCount > 0) lentCounts.set(messageId, nextCount);
  else lentCounts.delete(messageId);
  const has = lentCounts.has(messageId);
  if (had === has) return;
  lentSnapshot = new Set(lentCounts.keys());
  for (const listener of [...lentListeners]) listener();
}

/** Message ids whose brief player is currently borrowed by a details reader. */
export function getLentMediaMessageIds(): ReadonlySet<string> {
  return lentSnapshot;
}

export function subscribeLentMedia(listener: () => void): () => void {
  lentListeners.add(listener);
  return () => {
    lentListeners.delete(listener);
  };
}

let stopWatchingActiveMedia: (() => void) | undefined;

/** Releases an active player removed from its attachment list without a pause
 * event (e.g., third-party plugin players edited out, claimed, or collapsed). */
function watchActiveMediaRemoval(
  list: HTMLDivElement,
  target: HTMLMediaElement,
) {
  stopWatchingActiveMedia?.();
  if (typeof MutationObserver === "undefined") return;
  const disconnect = () => {
    observer.disconnect();
    unsubscribe();
    if (stopWatchingActiveMedia === disconnect) {
      stopWatchingActiveMedia = undefined;
    }
  };
  const observer = new MutationObserver(() => {
    if (getActiveMedia()?.element !== target) {
      disconnect();
      return;
    }
    if (!target.isConnected) {
      disconnect();
      releaseMedia(target);
    }
  });
  const unsubscribe = subscribeActiveMedia(() => {
    if (getActiveMedia()?.element !== target) disconnect();
  });
  observer.observe(list, { childList: true, subtree: true });
  stopWatchingActiveMedia = disconnect;
}

/** A message's attachments as its row lists them: grouped, without those a
 * message renderer claims, and which of them a plugin draws itself. */
export function useAttachmentGroups(
  row: ChannelMessage,
  extensions: ConversationExtensions | undefined,
  {
    claimed,
    gallery,
  }: {
    /** A message renderer draws it in its card. */
    claimed(attachment: Attachment): boolean;
    /** Whether the host opens a gallery. */
    gallery: boolean;
  },
) {
  // A plugin may draw an image itself, such as a shared agent's card; it
  // stands alone rather than joining the gallery around it.
  const attachmentRenderers = useSyncExternalStore(
    extensions?.attachments?.subscribe ?? noSubscribe,
    extensions?.attachments?.snapshot ?? (() => none),
    extensions?.attachments?.snapshot ?? (() => none),
  );
  const drawn = (attachment: Attachment) =>
    attachment.kind === "image" &&
    attachmentRenderers.some((renderer) => {
      try {
        return renderer.matches(attachment);
      } catch {
        return false;
      }
    });
  // Gallery-backed images and videos share a group, preserving sender order.
  return { ...attachmentGroups(row, { claimed, drawn, gallery }), drawn };
}

/** Every attachment of a message, grouped as a row groups them, for a reader
 * that opens from the message's id and has no row to ask. A message
 * renderer's claims don't count here: the reader draws the message's text and
 * never the renderer's card, so an attachment the card would draw is listed. */
export function useReaderAttachments(
  row: ChannelMessage,
  extensions: ConversationExtensions | undefined,
  gallery: boolean,
) {
  return useAttachmentGroups(row, extensions, {
    claimed: () => false,
    gallery,
  });
}

/** A message's attachments, as its row lists them under its text and as a
 * details message's reader lists them under the whole message: one list, so
 * the two cannot differ. */
export function MessageAttachments({
  row,
  groups,
  drawn,
  reader = false,
  session,
  extensions,
  media: attachmentMedia,
  onOpenLink,
  canOpenLink,
  cached = false,
  mode,
  seekTo,
  seekRequest,
  onPlayback,
  onOpenMediaReview,
}: {
  row: ChannelMessage;
  /** The groups to list, from `useAttachmentGroups`. */
  groups: readonly (readonly Attachment[])[];
  /** A plugin draws it itself. */
  drawn(attachment: Attachment): boolean;
  /** Listed in the reader of a details message rather than in its row. */
  reader?: boolean;
  session?: RelaySession | undefined;
  extensions?: ConversationExtensions | undefined;
  media(url: string, size?: "small"): string | undefined;
  onOpenLink(url: string): boolean;
  canOpenLink?: ((target: string) => boolean) | undefined;
  /** The channel is saved for offline reading. */
  cached?: boolean;
  mode?: "inline" | "thread" | undefined;
  seekTo?: number | undefined;
  seekRequest?: number | undefined;
  onPlayback?: ((playback: MediaPlayback) => void) | undefined;
  onOpenMediaReview?:
    | ((
        messageId: string,
        attachment: Attachment,
        seconds: number,
        hasComments?: boolean,
        attachments?: ChannelMessage["attachments"],
      ) => void)
    | undefined;
}) {
  // A details message's reader takes the playback of its videos and audio
  // clips over from its row, and hands it back. A gallery's tiles never play,
  // so they hand nothing.
  const handoff = reader
    ? { messageId: row.id, reader: true }
    : row.audience === "details"
      ? { messageId: row.id }
      : undefined;
  const handleLent = useCallback(
    (held: boolean) => trackLentMedia(row.id, held),
    [row.id],
  );
  const listRef = useRef<HTMLDivElement | null>(null);
  const setListRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node && listRef.current && !reader) {
        const active = getActiveMedia();
        if (
          active &&
          active.messageId === row.id &&
          (listRef.current.contains(active.element) ||
            !active.element.isConnected)
        ) {
          stopWatchingActiveMedia?.();
          releaseMedia(active.element);
        }
      }
      listRef.current = node;
    },
    [reader, row.id],
  );
  const onPlayMedia = (event: SyntheticEvent<HTMLDivElement>) => {
    if (reader) return;
    const target = event.target;
    if (
      !(target instanceof HTMLMediaElement) ||
      !event.currentTarget.contains(target)
    )
      return;
    claimMedia(target, undefined, { messageId: row.id });
    watchActiveMediaRemoval(event.currentTarget, target);
  };
  const onStopMedia = (event: SyntheticEvent<HTMLDivElement>) => {
    if (reader) return;
    const target = event.target;
    if (
      !(target instanceof HTMLMediaElement) ||
      !event.currentTarget.contains(target)
    )
      return;
    releaseMedia(target);
  };
  // What its players do not take over, a plugin's player in the row, stops:
  // nothing in the row plays on under a reader on screen.
  const active = useConversationPresentation();
  useLayoutEffect(() => {
    if (reader && active) quietBriefs(row.id);
  }, [reader, active, row.id]);
  if (!groups.length) return null;
  const ownerMessageId = reader ? undefined : row.id;
  return (
    <div
      className={styles.messageAttachments}
      data-message-attachments={reader ? undefined : true}
      {...(handoff && !reader ? { [briefOf]: row.id } : {})}
      ref={setListRef}
      onPlay={onPlayMedia}
      onPause={onStopMedia}
      onEnded={onStopMedia}
      onEmptied={onStopMedia}
      onError={onStopMedia}
    >
      {groups.map((group) => {
        const images = group[0]?.kind === "image" || group[0]?.kind === "video";
        const imageOnly = group.every((item) => item.kind === "image");
        const mediaLabel = imageOnly ? "images" : "photos and videos";
        const files = group[0]?.kind === "file";
        // Only collapse when the host can open the complete gallery.
        const collapsed = images && group.length > 4 && !!onOpenMediaReview;
        const previews = collapsed ? group.slice(0, 4) : group;
        const items = previews.map((attachment, index) => {
          const url = safeMessageUrl(attachment.url);
          if (!url) return null;
          const source = attachmentMedia(url);
          if (attachment.kind === "file") {
            const fallback = (
              <FileAttachment
                key={url}
                attachment={{ ...attachment, url }}
                source={source}
                onOpenLink={onOpenLink}
              />
            );
            return source && extensions?.attachments ? (
              <AttachmentView
                key={url}
                registry={extensions.attachments}
                attachment={{ ...attachment, url }}
                source={source}
                placement="message"
                message={row}
                FileCard={FileAttachment}
                fallback={fallback}
              />
            ) : (
              fallback
            );
          }
          if (attachment.kind === "audio") {
            if (
              source &&
              (isProxySource(source) || isNativeMediaSource(source))
            )
              return extensions?.attachments ? (
                <AttachmentDownloadContext key={url} value={true}>
                  <AttachmentView
                    registry={extensions.attachments}
                    attachment={{ ...attachment, url }}
                    source={source}
                    placement="message"
                    message={row}
                    fallback={
                      <AudioAttachment
                        attachment={{ ...attachment, url }}
                        source={source}
                        messageId={ownerMessageId}
                        {...(handoff
                          ? {
                              handoff,
                              ...(reader ? {} : { onLent: handleLent }),
                            }
                          : {})}
                      />
                    }
                  />
                </AttachmentDownloadContext>
              ) : (
                <AudioAttachment
                  key={url}
                  attachment={{ ...attachment, url }}
                  source={source}
                  messageId={ownerMessageId}
                  {...(handoff
                    ? {
                        handoff,
                        ...(reader ? {} : { onLent: handleLent }),
                      }
                    : {})}
                />
              );
            return (
              <FileAttachment
                key={url}
                attachment={{ ...attachment, url }}
                source={source}
                onOpenLink={onOpenLink}
              />
            );
          }
          if (attachment.kind === "image") {
            const small = attachmentMedia(url, "small");
            // Third-party URLs map to themselves: no thumbnail. JPEG
            // drops alpha, so these formats use the WebP variant.
            const alpha = /^(.+\/[0-9a-f]{64})\.(?:png|gif|webp|avif)$/.exec(
              url,
            );
            const thumbnail =
              small === source
                ? undefined
                : alpha
                  ? attachmentMedia(`${alpha[1]}.thumb.webp`)
                  : small;
            const image = (
              <AttachmentImage
                onOpenLink={
                  canOpenLink?.(attachment.url) ? onOpenLink : undefined
                }
                key={url}
                session={session}
                attachment={{ ...attachment, url }}
                source={source}
                thumbnail={thumbnail}
                cached={cached}
                compact={group.length >= 4}
                overlayCount={collapsed && index === 3 ? group.length - 3 : 0}
                label={
                  collapsed && index === 3
                    ? `View all ${group.length} ${mediaLabel}, starting at ${imageOnly ? "image" : "item"} 4`
                    : group.length > 1
                      ? `Open image ${index + 1} of ${group.length}`
                      : "Open image attachment"
                }
                {...(onOpenMediaReview
                  ? {
                      onOpenReview: (item, seconds) =>
                        onOpenMediaReview(
                          row.id,
                          item,
                          seconds,
                          row.replyCount > 0 ||
                            (!!row.threadRootId && row.threadRootId !== row.id),
                          row.attachments,
                        ),
                    }
                  : {})}
              />
            );
            return source && extensions?.attachments && drawn(attachment) ? (
              <AttachmentView
                key={url}
                registry={extensions.attachments}
                attachment={{ ...attachment, url }}
                source={source}
                placement="message"
                message={row}
                fallback={image}
              />
            ) : (
              image
            );
          }
          return (
            <MediaAttachment
              key={url}
              attachment={{ ...attachment, url }}
              media={attachmentMedia}
              messageId={ownerMessageId}
              compact={images && group.length >= 4 && !!onOpenMediaReview}
              overlayCount={collapsed && index === 3 ? group.length - 3 : 0}
              label={
                collapsed && index === 3
                  ? `View all ${group.length} ${mediaLabel}, starting at item 4`
                  : `Open video ${index + 1} of ${group.length}`
              }
              {...(mode ? { mode } : {})}
              {...(handoff
                ? {
                    handoff,
                    ...(reader ? {} : { onLent: handleLent }),
                  }
                : {})}
              {...(attachment.kind === "video" && seekTo !== undefined
                ? {
                    seekTo,
                    ...(seekRequest !== undefined ? { seekRequest } : {}),
                  }
                : {})}
              {...(onPlayback ? { onPlayback } : {})}
              {...(onOpenMediaReview
                ? {
                    onOpenReview: (item, seconds) =>
                      onOpenMediaReview(
                        row.id,
                        item,
                        seconds,
                        row.replyCount > 0 ||
                          (!!row.threadRootId && row.threadRootId !== row.id),
                        row.attachments,
                      ),
                  }
                : {})}
            />
          );
        });
        return images &&
          !(group[0] && drawn(group[0])) &&
          (imageOnly || group.length >= 4) ? (
          <div className={styles.imageGroup} key={group[0]?.url}>
            {/* biome-ignore lint/a11y/useSemanticElements: This labels related media links, not a fieldset of form controls. */}
            <div
              className={`${styles.imageList} ${group.length >= 4 ? styles.imageGrid : ""}`}
              data-image-grid={group.length >= 4 || undefined}
              role="group"
              aria-label={`${group.length} ${imageOnly ? (group.length === 1 ? "image" : "images") : "photos and videos"}`}
            >
              {items}
            </div>
          </div>
        ) : files ? (
          <div className={styles.fileGroup} key={group[0]?.url}>
            {/* A block each, so a copied selection puts every
                card on its own line. */}
            {items.map((item) => item && <div key={item.key}>{item}</div>)}
          </div>
        ) : (
          items
        );
      })}
    </div>
  );
}
