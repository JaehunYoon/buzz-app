import { useToastClearance } from "../../shared/design-system/ui/Toast";
import { ActivityNavigationProvider } from "./ActivityNavigation";
import { PageNavigation } from "./PageNavigation";
import {
  PLUGIN_KEYS_HINT,
  PLUGIN_KEYS_HINT_ID,
  usePluginKeys,
} from "./PluginKeys";
import {
  navigationOwner,
  listsInSidebar,
  pinnedPages,
  legacySidebarAvailable,
} from "./presentation";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type Ref,
} from "react";
import { isApplePlatform } from "../../features/shortcuts/format";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { SidebarIcon } from "../../shared/design-system/icons";
import { isTauri } from "@tauri-apps/api/core";
import type { SettingsCards } from "../../features/settings/service";
import type { RegisteredPage } from "../../features/pages/service";
import type { AccountActionsService } from "../../features/account-actions/service";
import type { Communities } from "../../features/communities/service";
import type { CommunityUnreads } from "../../features/notifications/community-unread";
import type { FederatedIdentity } from "../../features/federated-identity/service";
import type { JoinRequest } from "../../features/communities/invite-intent";
import type { JoinReports } from "../../features/communities/CommunityDialog";
import type { OpenTarget } from "../../features/navigation/targets";
import {
  CommunityPicker,
  OpenCommunitySwitcher,
} from "../../features/communities/CommunityPicker";
import { ProfileButton } from "./ProfileButton";
import { CommunityShortcuts } from "./CommunityShortcuts";
import { MarkAllReadShortcut } from "./MarkAllReadShortcut";
import type { Appearance } from "../../shared/theme/service";
import { PageSearch, type SearchServices } from "./PageSearch";
import { FindInPage } from "./FindInPage";
import { BestieNavigationProvider } from "./BestieNavigation";
import type { NavigationOpenOptions } from "../../features/navigation/controller";
import { PanelFrame } from "../../features/panels/PanelFrame";
import { useRelayConnection } from "../../features/relay/react";
import { macTitleBarDragHandlers } from "./title-bar";
import { hasIntegratedWindowControls, WindowControls } from "./WindowControls";

const macDesktop = isTauri() && /Mac/i.test(navigator.platform);
const titleBarDragProps = macDesktop ? macTitleBarDragHandlers : {};

export function AppShell(props: ComponentProps<typeof AppShellContent>) {
  return (
    <BestieNavigationProvider
      pages={props.pages}
      relay={props.communities.relay}
    >
      <ActivityNavigationProvider
        pages={props.pages}
        relay={props.communities.relay}
      >
        <AppShellContent {...props} />
      </ActivityNavigationProvider>
    </BestieNavigationProvider>
  );
}

function AppShellContent({
  pages,
  selected,
  navigationAttempt,
  onSelect,
  tone,
  workspace,
  workspaceRef,
  sidebar,
  sidebarAvailable,
  communities,
  communityUnreads,
  invite,
  joinVisit,
  onJoin,
  joinReports,
  onInviteClose,
  settingsCards,
  federatedIdentity,
  accountActions,
  appearance,
  pluginRecommendations = 0,
  searchServices,
  navigationControls,
  onCommunitySelect,
  onOpenTarget,
  launchers,
  backdrop,
  companion,
  creationAction,
  creationInSidebar = true,
  pluginPins,
  allPlugins,
  children,
}: {
  pages: readonly RegisteredPage[];
  selected: string;
  navigationAttempt: string;
  onSelect: (
    key: string,
    options?: Pick<NavigationOpenOptions, "focus"> & { section?: string },
  ) => void;
  tone: string;
  workspace?: boolean;
  /** Centered modal frame below window chrome. */
  workspaceRef?: Ref<HTMLDivElement>;
  sidebar?: (pages: ReactNode, creationAction: ReactNode) => ReactNode;
  /** Plugin ids pinned to the Plugins card, in order; undefined lists every page. */
  pluginPins?: readonly string[] | undefined;
  /** The Plugins card's last row, which opens every plugin. */
  allPlugins?: ReactNode;
  sidebarAvailable?: boolean;
  communities: Communities;
  /** Unread for communities other than the selected one, on the switcher. */
  communityUnreads?: CommunityUnreads | undefined;
  invite?: (JoinRequest & { requestId: string }) | undefined;
  joinVisit?: string | undefined;
  onJoin?: (() => void) | undefined;
  /** The open join dialog's reports to the app: writes and the typed address. */
  joinReports?: JoinReports | undefined;
  onInviteClose?: ((requestId: string) => void) | undefined;
  settingsCards?: SettingsCards | undefined;
  federatedIdentity?: FederatedIdentity | undefined;
  accountActions: AccountActionsService;
  appearance: Appearance;
  /** Managed plugin recommendations awaiting review, pointed out beside Plugins. */
  pluginRecommendations?: number;
  searchServices?: SearchServices;
  navigationControls?: ReactNode;
  onCommunitySelect?: (id: string | null) => void;
  /** Community menu destinations, opened through the host's navigation. */
  onOpenTarget?: (target: OpenTarget) => void;
  launchers?: ReactNode;
  /** Plugin-painted layers behind the shell; absent by default. */
  backdrop?: ReactNode;
  companion?: ReactNode;
  creationAction?: (
    open: boolean,
    onOpenChange: (open: boolean) => void,
    triggerContainer: HTMLElement | null,
  ) => ReactNode;
  creationInSidebar?: boolean;
  children: ReactNode;
}) {
  const header = useRef<HTMLElement>(null);
  useToastClearance(header);
  const historyRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = header.current;
    const history = historyRef.current;
    const actions = actionsRef.current;
    const search = searchRef.current;
    if (!element || !history || !actions || !search) return;
    const measure = () => {
      // Equal wings keep Search centered even when the native controls or launchers differ.
      const wing = Math.max(history.offsetWidth, actions.offsetWidth);
      const style = getComputedStyle(element);
      const available =
        element.clientWidth -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight);
      const searchStyle = getComputedStyle(search);
      const controls =
        history.offsetWidth +
        actions.offsetWidth +
        2 * parseFloat(style.columnGap);
      element.dataset.searchFluid = String(
        available < controls + parseFloat(searchStyle.maxWidth),
      );
      element.style.setProperty("--shell-header-wing", `${wing}px`);
      element.dataset.searchWrapped = String(
        available < controls + parseFloat(searchStyle.minWidth),
      );
    };
    // Header wrapping resizes the workspace below it. Apply it outside resize
    // delivery so timeline observers do not receive a second layout mid-cycle.
    let frame: number | undefined;
    const observer = new ResizeObserver(() => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = undefined;
        measure();
      });
    });
    for (const target of [element, history, actions]) observer.observe(target);
    measure();
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, []);
  const fillsWorkspace = workspace || selected === "settings";
  const [creationContainer, setCreationContainer] =
    useState<HTMLDivElement | null>(null);
  const [creationOpen, setCreationOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const openSwitcher = useCallback(() => setSwitcherOpen(true), []);
  const connection = useRelayConnection(communities.relay);
  const owner = navigationOwner(pages, selected);
  const hasNavigation =
    sidebarAvailable ?? legacySidebarAvailable(pages, selected);
  const [narrow, setNarrow] = useState(
    () => window.matchMedia("(max-width: 650px)").matches,
  );
  useEffect(() => {
    const query = window.matchMedia("(max-width: 650px)");
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const collapsibleSidebar =
    hasNavigation ||
    selected === "settings" ||
    pages.some(
      (page) => page.key === selected && (page.primary || !!page.sidebar),
    );
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [navigationOpen, setNavigationOpen] = useState(false);
  const navigationToggle = useRef<HTMLButtonElement>(null);
  const visibleSidebar =
    hasNavigation && (narrow ? navigationOpen : sidebarOpen);
  const shown = useRef({ sidebarOpen, navigationOpen, narrow });
  shown.current = { sidebarOpen, navigationOpen, narrow };
  // Counts every other change to the wide sidebar and to the narrow drawer
  // apart, so a reveal's restore can tell whether something has changed the
  // one it showed since.
  const sidebarChanges = useRef({ sidebar: 0, navigation: 0 });
  const revealSidebar = useCallback(() => {
    // Only the current layout's state changes: a narrow window shows the
    // drawer, and the wide sidebar keeps its own choice.
    const before = shown.current;
    if (before.narrow) setNavigationOpen(true);
    else setSidebarOpen(true);
    const layout = before.narrow ? "navigation" : "sidebar";
    const revealed = sidebarChanges.current[layout];
    return () => {
      // A later change keeps its effect: New opened the sidebar, or the
      // sidebar was hidden and shown again by hand.
      if (sidebarChanges.current[layout] !== revealed) return;
      if (before.narrow) setNavigationOpen(before.navigationOpen);
      else setSidebarOpen(before.sidebarOpen);
    };
  }, []);
  const creationInNavigation = !!creationAction && creationInSidebar;
  useEffect(
    () =>
      searchServices?.shortcuts.registerHost({
        id: "new",
        title: "Open New menu",
        binding: { key: "n", mod: true },
        order: 75,
        allowInEditable: true,
        when: () =>
          hasNavigation &&
          !!creationAction &&
          !!creationContainer?.querySelector("button:not(:disabled)") &&
          (isApplePlatform(navigator.platform) ||
            !document.activeElement?.closest(".xterm")),
        run: () => {
          sidebarChanges.current.sidebar += 1;
          sidebarChanges.current.navigation += 1;
          setSidebarOpen(true);
          setNavigationOpen(true);
          setCreationOpen(true);
        },
      }),
    [searchServices, creationAction, creationContainer, hasNavigation],
  );
  const toggleLabel = narrow
    ? navigationOpen
      ? "Hide navigation"
      : "Show navigation"
    : `${sidebarOpen ? "Hide" : "Show"} sidebar`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only a navigation attempt closes the drawer.
  useEffect(() => {
    // Focus left in the closing drawer moves to the page; focus the page
    // already took stays.
    if (
      navigationOpen &&
      navigationToggle.current?.getClientRects().length &&
      document
        .getElementById("shell-navigation")
        ?.contains(document.activeElement)
    ) {
      document.getElementById("main-content")?.focus({ preventScroll: true });
    }
    sidebarChanges.current.navigation += 1;
    setNavigationOpen(false);
  }, [navigationAttempt]);
  // Toggling the sidebar changes only this shell's own state. Keep the
  // navigation element stable across those renders so React skips the whole
  // sidebar subtree instead of re-rendering every row on each click.
  // Sidebars retain their documented app-link and creation slots.
  const sidebarPages = useMemo(
    () => pinnedPages(pages.filter(listsInSidebar), pluginPins, selected),
    [pages, pluginPins, selected],
  );
  const pluginKeys = usePluginKeys({
    shortcuts: searchServices?.shortcuts,
    communities,
    pages: sidebarPages,
    // A hidden sidebar or closed drawer is shown first, as Open New menu does.
    reveal: hasNavigation && sidebar ? revealSidebar : undefined,
  });
  const navigation = useMemo(() => {
    const content = sidebar
      ? sidebar(
          (sidebarPages.length > 0 || !!allPlugins) && (
            <nav aria-label="Pages" className="shell-pages">
              <PageNavigation
                pages={sidebarPages}
                selected={selected}
                onSelect={onSelect}
                previews
                pluginKeys={pluginKeys}
              />
              {allPlugins}
              {pluginKeys.active && (
                <span id={PLUGIN_KEYS_HINT_ID} hidden>
                  {PLUGIN_KEYS_HINT}
                </span>
              )}
            </nav>
          ),
          creationInNavigation ? <div ref={setCreationContainer} /> : null,
        )
      : null;
    return content;
  }, [
    sidebarPages,
    selected,
    sidebar,
    onSelect,
    creationInNavigation,
    allPlugins,
    pluginKeys,
  ]);
  return (
    <div
      data-shell-tone={tone}
      className="shell-background flex h-dvh min-h-0 flex-col overflow-hidden text-ink"
    >
      {backdrop}
      {/* biome-ignore lint/a11y/useValidAnchor: A skip link navigates to a real fragment; enhance focus without replacing the app route hash. */}
      <a
        href="#main-content"
        onClick={(event) => {
          // Focus intent is not a navigation visit and must not replace the route hash.
          event.preventDefault();
          document.getElementById("main-content")?.focus();
        }}
        className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:rounded-lg focus:bg-surface focus:p-3"
      >
        Skip to content
      </a>
      <header
        ref={header}
        data-integrated-window-controls={
          hasIntegratedWindowControls() || undefined
        }
        data-buzz-window-drag={
          macDesktop || hasIntegratedWindowControls() || undefined
        }
        data-tauri-drag-region={macDesktop ? undefined : true}
        {...titleBarDragProps}
        className={`shell-header ${macDesktop ? "shell-header-mac" : ""}`}
      >
        <div
          ref={historyRef}
          className="shell-history"
          data-buzz-window-drag={
            macDesktop || hasIntegratedWindowControls() || undefined
          }
          data-tauri-drag-region={macDesktop ? undefined : true}
          {...titleBarDragProps}
        >
          {hasNavigation && (collapsibleSidebar || narrow) && (
            <IconButton
              hint="familiar"
              ref={navigationToggle}
              data-shell-sidebar-toggle=""
              data-highlight-expanded="false"
              type="button"
              variant="ghost"
              aria-label={toggleLabel}
              aria-expanded={visibleSidebar}
              aria-controls="shell-navigation"
              title={toggleLabel}
              onClick={() => {
                sidebarChanges.current[narrow ? "navigation" : "sidebar"] += 1;
                if (narrow) setNavigationOpen((open) => !open);
                else setSidebarOpen((open) => !open);
              }}
              icon={<SidebarIcon aria-hidden="true" size={16} />}
            />
          )}
          {navigationControls}
        </div>
        <div ref={searchRef} className="shell-menu-search">
          <PageSearch
            pages={pages}
            onSelect={onSelect}
            services={searchServices}
          />
          <FindInPage shortcuts={searchServices?.shortcuts} />
        </div>
        <div
          ref={actionsRef}
          className="shell-actions"
          data-tauri-drag-region={macDesktop ? undefined : true}
          {...titleBarDragProps}
        >
          <div className="shell-actions-fixed">
            {launchers}
            <CommunityPicker
              communities={communities}
              unreads={communityUnreads}
              invite={invite}
              joinVisit={joinVisit}
              onJoin={onJoin}
              joinReports={joinReports}
              onInviteClose={onInviteClose}
              settingsCards={settingsCards}
              federatedIdentity={federatedIdentity}
              onSelect={onCommunitySelect}
              onOpenTarget={onOpenTarget}
              open={switcherOpen}
              onOpenChange={setSwitcherOpen}
            />
            <ProfileButton
              communities={communities}
              accountActions={accountActions}
              settingsSelected={selected === "settings"}
              appearance={appearance}
              pluginRecommendations={pluginRecommendations}
              onSettings={(section) =>
                onSelect("settings", section ? { section } : undefined)
              }
            />
            <WindowControls />
          </div>
        </div>
      </header>

      <div className="shell-workspace">
        <div
          ref={workspaceRef}
          className="shell-dialog-frame"
          data-shell-dialog-frame=""
        />
        <div
          className={`shell-body ${selected === "settings" ? "shell-body-settings" : ""}`}
        >
          <div className="relative flex min-h-0 min-w-0 flex-1">
            <div className="shell-content">
              <div
                id="shell-navigation"
                hidden={!hasNavigation}
                className="shell-navigation"
                data-sidebar-collapsible={
                  (collapsibleSidebar && !narrow) || undefined
                }
                data-sidebar-open={visibleSidebar || undefined}
                aria-hidden={(collapsibleSidebar || narrow) && !visibleSidebar}
                inert={(collapsibleSidebar || narrow) && !visibleSidebar}
                data-expanded={navigationOpen}
                onKeyDown={(event) => {
                  if (
                    event.key === "Escape" &&
                    !event.shiftKey &&
                    navigationOpen &&
                    !event.defaultPrevented
                  ) {
                    // Closing the drawer consumes Escape, so it marks nothing read.
                    event.preventDefault();
                    sidebarChanges.current.navigation += 1;
                    setNavigationOpen(false);
                    navigationToggle.current?.focus();
                  }
                }}
              >
                <div className="shell-navigation-content">{navigation}</div>
              </div>
              <main
                id="main-content"
                tabIndex={-1}
                className="min-h-0 min-w-0 flex-1"
              >
                <PanelFrame scope={connection.scope} companion={companion}>
                  <div
                    id={`shell-page-${owner}`}
                    className={
                      fillsWorkspace
                        ? "buzz-tabs-panel h-full min-h-0"
                        : "buzz-tabs-panel h-full min-h-0 overflow-y-auto px-2 pt-10 pb-8 sm:px-4 sm:pt-14 sm:pb-10"
                    }
                  >
                    <div
                      className={
                        fillsWorkspace
                          ? "h-full min-h-0"
                          : "mx-auto w-full max-w-4xl"
                      }
                    >
                      <OpenCommunitySwitcher value={openSwitcher}>
                        {children}
                      </OpenCommunitySwitcher>
                    </div>
                  </div>
                </PanelFrame>
              </main>
            </div>
          </div>
        </div>
      </div>
      {creationAction?.(creationOpen, setCreationOpen, creationContainer)}
      {searchServices && (
        <>
          <MarkAllReadShortcut
            communities={communities}
            shortcuts={searchServices.shortcuts}
          />
          <CommunityShortcuts
            communities={communities}
            shortcuts={searchServices.shortcuts}
            onSelect={onCommunitySelect}
          />
        </>
      )}
    </div>
  );
}
