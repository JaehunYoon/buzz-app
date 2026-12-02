// Layer 1: Geometry, Keyed Height Cache, Pure Estimator & Top-Level Projection
export {
  ThreadHeightCache,
  normalizeWidthBucket,
  type CacheableHeightEntry,
  type HeightSeed,
  type ThreadHeightStore,
} from "./height-cache";
export {
  PrefixSumTree,
  VirtualListLayout,
  computeMountedIndices,
  type IndexRange,
  type LayoutItem,
  type LayoutUpdateOptions,
} from "./geometry";
export {
  computeOwnerSig,
  estimateThreadItemHeight,
  volatileThreadItem,
  type ThreadItemShape,
} from "./height-estimator";
export {
  projectThreadReplyItems,
  type ProjectThreadReplyItemsOptions,
  type ThreadReplyItem,
  type ThreadReplyProjection,
} from "./reply-items";

// Layer 2: Single-Owner Scroll Controller, State Machine & 3 Browser Exceptions
export {
  captureLandmark,
  contentSelector,
  findLandmark,
  intersectsViewport,
  landmarkOffset,
  messageElement,
  ownerElement,
  scrollCover,
  type Landmark,
  type ReadingPlace,
} from "./landmark";
export {
  nearShiftEdge,
  solveScrollTransition,
  type ScrollTransitionInput,
  type ScrollTransitionResult,
  type ThreadScrollMode,
  type UnreadLineGeometry,
} from "./solve-scroll-transition";
export {
  watchBrowserExceptions,
  watchScrollMotion,
  type ActiveMediaSource,
  type BrowserExceptionsReader,
  type BrowserExceptionsSnapshot,
} from "./browser-exceptions";
export {
  watchThreadMeasurements,
  type ThreadMeasurementsWatcher,
} from "./measurements";
export {
  ThreadScrollController,
  type MountedVirtualItem,
  type ScrollAlign,
  type ThreadCommitOptions,
  type ThreadLayoutModel,
  type ThreadScrollControllerOptions,
  type ThreadVirtualSnapshot,
} from "./scroll-controller";

// Layer 3: Thin React Adapter & ARIA Helpers
export {
  ThreadVirtualList,
  VIRTUAL_ITEM_ARIA_PROPS,
  getVirtualItemProps,
  threadReplyLayoutItem,
  useThreadOwnerLabels,
  useThreadVirtualShellState,
  useThreadVirtualWindow,
  useThreadVirtualizer,
  useTypographyEnvKey,
  type ThreadVirtualListProps,
  type ThreadVirtualShellState,
  type ThreadVirtualizerCacheScope,
  type ThreadVirtualizerHandle,
  type UseThreadVirtualizerOptions,
  type VirtualItemDomProps,
} from "./use-thread-virtualizer";
