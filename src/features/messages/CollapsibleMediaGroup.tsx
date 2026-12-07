import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  CaretDownIcon,
  CaretRightIcon,
} from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import {
  type MediaSeek,
  mediaCollapsed,
  setMediaCollapsed,
  subscribeCollapsedMedia,
} from "./collapsed-media";
import styles from "./Messages.module.css";

export function CollapsibleMediaGroup({
  scope,
  groupKey,
  label,
  imageList,
  grid,
  seek,
  openOnSeek,
  children,
}: {
  scope: string | undefined;
  groupKey: string;
  label: string;
  imageList: boolean;
  grid: boolean;
  seek: MediaSeek | undefined;
  openOnSeek: boolean;
  children: (allowSeek: boolean) => ReactNode;
}) {
  const id = useId();
  const group = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const disclosure = useRef<HTMLDivElement>(null);
  const subscribe = useCallback(
    (notify: () => void) => subscribeCollapsedMedia(scope, notify),
    [scope],
  );
  const collapsed = useSyncExternalStore(
    subscribe,
    () => mediaCollapsed(scope, groupKey),
    () => false,
  );
  useEffect(() => {
    if (!seek || seek.retiredGroups.has(groupKey)) return;
    if (openOnSeek) setMediaCollapsed(scope, groupKey, false);
    else if (mediaCollapsed(scope, groupKey)) seek.retiredGroups.add(groupKey);
  }, [scope, groupKey, seek, openOnSeek]);
  useLayoutEffect(() => {
    const container = group.current;
    const images = list.current;
    const overlay = disclosure.current;
    if (collapsed || !container || !images || !overlay) return;
    if (typeof ResizeObserver === "undefined") return;

    // The first item can be smaller than an end-aligned group, and decoding
    // can resize it after the row has been laid out.
    let media: Element | null = null;
    const place = () => {
      const first = images.firstElementChild;
      if (media !== first) {
        if (media) resize.unobserve(media);
        if (first) resize.observe(first);
        media = first;
      }
      if (!media) return;
      const frame = container.getBoundingClientRect();
      const preview = media.getBoundingClientRect();
      const rtl = getComputedStyle(container).direction === "rtl";
      const start = rtl
        ? frame.right - preview.right
        : preview.left - frame.left;
      const geometry = {
        "--disclosure-media-start": `${start}px`,
        "--disclosure-media-top": `${preview.top - frame.top}px`,
        "--disclosure-media-width": `${preview.width}px`,
      };
      for (const [key, value] of Object.entries(geometry)) {
        if (overlay.style.getPropertyValue(key) !== value)
          overlay.style.setProperty(key, value);
      }
    };
    const resize = new ResizeObserver(place);
    const replacePreview = new MutationObserver(place);
    resize.observe(container);
    replacePreview.observe(images, { childList: true });
    place();
    return () => {
      resize.disconnect();
      replacePreview.disconnect();
    };
  }, [collapsed]);
  const groupLabel = label === "Image" ? "1 image" : label;
  const Caret = collapsed ? CaretRightIcon : CaretDownIcon;
  return (
    <div
      ref={group}
      className={styles.mediaGroup}
      data-collapsed={collapsed || undefined}
    >
      <div
        ref={disclosure}
        className={styles.mediaDisclosure}
        data-copy-text=""
      >
        <Button
          variant={collapsed ? "ghost" : "inverted"}
          size="inline"
          data-highlight-expanded="false"
          aria-expanded={!collapsed}
          aria-controls={id}
          onClick={() => {
            seek?.retiredGroups.add(groupKey);
            setMediaCollapsed(scope, groupKey, !collapsed);
          }}
        >
          <Caret size={14} aria-hidden="true" />
          <span className="truncate">
            {collapsed ? label : `Hide ${label.toLowerCase()}`}
          </span>
        </Button>
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: Groups related media rather than form fields. */}
      <div
        ref={list}
        id={id}
        role="group"
        aria-label={groupLabel}
        className={
          collapsed
            ? undefined
            : imageList
              ? `${styles.imageList} ${grid ? styles.imageGrid : ""}`
              : styles.mediaList
        }
        data-image-grid={(grid && !collapsed) || undefined}
        hidden={collapsed}
      >
        {!collapsed && children(!seek?.retiredGroups.has(groupKey))}
      </div>
    </div>
  );
}
