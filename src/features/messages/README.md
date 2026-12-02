# Message list architecture

Virtualized message lists (`ChannelTimeline` and virtualized thread views)
treat individual `MessageRow` instances as **ephemeral views**: rows
mount only while near the viewport and unmount freely once scrolled offscreen.
Do not add generic row-pinning props (`keepMounted`) or rely on row-local React
state, portalled dialogs, or row-mounted `<ToastNotice>` elements surviving
scroll.

## Lifted state & list-level hosts

State that must survive offscreen unmounting lives at the **list** boundary (not
the channel boundary, so an inline thread sheet sharing a root message ID with
its parent channel never collides):

- **List overlay slot ([`MessageListOverlay.tsx`](MessageListOverlay.tsx))**:
  Wrap each message list with `MessageListOverlayProvider` and render
  `<MessageListOverlaySlot />` as a sibling of the scroller. It hosts:
  - `ReportMessageDialog` (including draft state, retry, hidden-tab recovery,
    and confirmation toasts via `useToastNotification()`).
  - Plugin `MessageAction` dialogs (non-`menu` placements), with live row
    lookup, exact contribution-instance retirement, and a fresh
    `TargetOpenerProvider` bound to the list's view.
  - Fallback fullscreen `MediaViewer` modals for `AttachmentImage` and
    `MediaAttachment` on surfaces without `MediaReviewViewer`.
  - Standalone non-virtualized surfaces (Search, Huddles, etc.) omit the
    provider and fall back cleanly to local rendering.
- **Overlay close focus return (`resolveOverlayFinalFocus`)**:
  Closing an overlay respects Base UI's `useFinalFocusUnlessMoved` (if the user
  already moved focus elsewhere, focus stays there). Otherwise focus returns to
  the original trigger only if it is connected, visible, and inside the
  scroller's viewport; if the row scrolled into overscan or unmounted, focus
  moves to the list's scroller without jolt-scrolling back (or `false` when no
  scroller is available).
- **Height-changing row disclosures ([`row-disclosures.ts`](row-disclosures.ts))**:
  `MessageRowDisclosureProvider` + `createRowDisclosureStore` persist only the
  three disclosures that materially change row height (`agents`, `relayed`,
  `details`). Hooks (`useAgentsRowDisclosure`, `useRelayedRowDisclosure`,
  `useDetailsRowDisclosure`) subscribe narrowly per `messageId` via
  `useSyncExternalStore` so toggling one row never re-renders sibling rows or
  the list. Minor toggles (spoilers, link previews, forwarded-card expansion)
  stay ephemeral in the row.
- **Toasts**:
  Trigger row confirmations and copy/action errors imperatively through
  `useToastNotification()` (`ToastProvider`) instead of mounting `<ToastNotice>`
  inside a row.
- **Menus**:
  Right-click context menus stay one-per-list (`MessageContextMenus`). Hover
  action bars, modal `⋯` overflow menus, and reaction pickers stay anchored in
  `MessageRow`.

## Narrow browser-held DOM exceptions

A virtualized list may keep an offscreen row mounted **only** while the browser
holds a live DOM resource inside it:

1. **Native keyboard focus**: at most one focused row (or focused activity
   group) inside the scroller's DOM. Portalled popups rendered under a row are
   ignored so opening a menu into a lifted dialog never leaves a row pinned.
2. **Single-slot active inline media playback**:
   [`src/shared/audio-playback.ts`](../../shared/audio-playback.ts) arbitrates
   at most **one** playing `<audio>`/`<video>` element globally across inline
   audio (`AudioAttachment`), voice notes (`VoiceNoteCard`), inline video
   (`MediaAttachment`), and plugin media players. Claiming a new player pauses
   the previous one; pause, ended, error, emptied, or unmount releases the slot
   immediately. Active `live-media.ts` brief→reader DOM handoffs also hold the
   source row until the reader returns the element.
3. **Contiguous live text selection**: rows spanned by a non-collapsed DOM
   `Selection` intersecting the scroller stay mounted until the selection
   collapses or leaves the scroller.
