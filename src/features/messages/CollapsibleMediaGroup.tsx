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
import { placeMediaDisclosure } from "./place-media-disclosure";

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

    const row = container.closest<HTMLElement>(`.${styles.message}`);
    let toolbar: HTMLElement | null = null;
    const place = () => {
      const next =
        row?.querySelector<HTMLElement>("[data-message-actions]") ?? null;
      if (next !== toolbar) {
        if (toolbar) resize.unobserve(toolbar);
        actionPosition.disconnect();
        toolbar = next;
        if (toolbar) {
          resize.observe(toolbar);
          actionPosition.observe(toolbar, {
            attributes: true,
            attributeFilter: ["style"],
          });
        }
      }
      placeMediaDisclosure(container, images, overlay, row, toolbar);
    };
    const resize = new ResizeObserver(place);
    const actionPosition = new MutationObserver(place);
    let previews: Element[] = [];
    const refreshPreviews = () => {
      const next = Array.from(images.children);
      for (const preview of previews) {
        if (!next.includes(preview)) resize.unobserve(preview);
      }
      for (const preview of next) {
        if (!previews.includes(preview)) resize.observe(preview);
      }
      previews = next;
      place();
    };
    resize.observe(container);
    if (row) resize.observe(row);
    const mutations = new MutationObserver(refreshPreviews);
    mutations.observe(images, { childList: true, subtree: true });
    mutations.observe(overlay, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    // The floating action bar mounts on demand. Capture its toggle even
    // before the first toolbar element has been measured.
    row?.addEventListener("toggle", place, true);
    row?.addEventListener("animationend", place);
    const fonts = container.ownerDocument.fonts;
    fonts?.addEventListener("loadingdone", place);
    refreshPreviews();
    return () => {
      fonts?.removeEventListener("loadingdone", place);
      resize.disconnect();
      mutations.disconnect();
      actionPosition.disconnect();
      row?.removeEventListener("toggle", place, true);
      row?.removeEventListener("animationend", place);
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
