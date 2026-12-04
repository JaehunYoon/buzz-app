import { invoke, isTauri } from "@tauri-apps/api/core";
import { check, Update } from "@tauri-apps/plugin-updater";

export type UpdateChannel = { id: string; label: string };
export type UpdateChannelConfig = {
  channels: UpdateChannel[];
  default: string;
};
const CHANNEL_KEY = "buzz-update-channel.v1";

export type UpdateStatus =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "up-to-date" }
  | { state: "blocked"; version: string }
  | { state: "unavailable" }
  | { state: "available"; version: string }
  | { state: "downloading" }
  | { state: "installing" | "ready"; version: string; isOlder: boolean }
  /** Ready, and installs once local agents have been idle for `IDLE_QUIET_MS`. */
  | { state: "scheduled"; version: string; isOlder: boolean }
  | { state: "error"; message: string };

/** The subset of the Tauri updater handle this owner uses. */
export type UpdateHandle = {
  version: string;
  isOlder?: boolean;
  download(onEvent: undefined, options: { timeout: number }): Promise<void>;
  install(): Promise<void>;
  close(): Promise<void>;
};

type BlockedUpdate = { blocked: true; version: string };

export function blockedUpdateMessage(version: string) {
  return `Buzz can’t confirm that version ${version} will keep your Attention history. Check again for a compatible release.`;
}

export type UpdatePlatform = {
  desktop: boolean;
  channels?(): Promise<UpdateChannelConfig | null>;
  check(
    channel?: string,
    allowOlder?: boolean,
  ): Promise<UpdateHandle | BlockedUpdate | null>;
  relaunch(): Promise<void>;
};

/** Whether local agents are working, which a restart would interrupt. */
export type AgentWork = Readonly<{
  isWorking(): boolean;
  workingCount(): number;
  /** Called whenever `workingCount` changes. */
  subscribeWorking(listener: () => void): () => void;
}>;

export const BACKGROUND_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
// Native request deadlines, so a stalled server cannot pin a check or download.
// The updater does not carry the check timeout over to the download.
export const UPDATE_CHECK_TIMEOUT_MS = 30 * 1000;
export const UPDATE_DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
// Bridges the gap between a turn ending and the follow-up or reply it leads to.
export const IDLE_QUIET_MS = 60 * 1000;
// Neither a background nor a manual check replaces an update in progress.
const CHECK_BLOCKED_STATES = new Set<UpdateStatus["state"]>([
  "available",
  "downloading",
  "installing",
  "ready",
  "scheduled",
]);

const tauriPlatform: UpdatePlatform = {
  desktop: isTauri(),
  channels: () => invoke("update_channels"),
  check: async (channel, allowOlder) => {
    if (channel) {
      const metadata = await invoke<
        | (ConstructorParameters<typeof Update>[0] & { isOlder?: boolean })
        | BlockedUpdate
        | null
      >("update_channel_check", { channel, allowOlder });
      if (!metadata) return null;
      if ("blocked" in metadata) return metadata;
      const update = new Update(metadata);
      return metadata.isOlder
        ? Object.assign(update, { isOlder: true })
        : update;
    }
    return check({
      headers: { "Cache-Control": "no-cache" },
      timeout: UPDATE_CHECK_TIMEOUT_MS,
    });
  },
  // Restarts only after agent shutdown is confirmed, like Quit.
  relaunch: () => invoke("update_restart"),
};

/** SemVer precedence, ignoring build metadata; positive when `a` is newer. */
function compareVersions(a: string, b: string) {
  const parse = (version: string) => {
    const [core = "", pre] = (version.split("+")[0] ?? "").split(/-(.*)/);
    return [core.split("."), pre ? pre.split(".") : []] as const;
  };
  const [coreA, preA] = parse(a);
  const [coreB, preB] = parse(b);
  for (let i = 0; i < 3; i++) {
    const difference = Number(coreA[i] ?? 0) - Number(coreB[i] ?? 0);
    if (difference) return difference;
  }
  // A release outranks its prereleases.
  if (!preA.length || !preB.length) return preB.length - preA.length;
  for (let i = 0; i < Math.max(preA.length, preB.length); i++) {
    const x = preA[i];
    const y = preB[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const numericX = /^\d+$/.test(x);
    const numericY = /^\d+$/.test(y);
    if (numericX && numericY) return Number(x) - Number(y);
    if (numericX !== numericY) return numericX ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

const toErrorMessage = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

// Builds without updater configuration do not register the native plugin.
const isUpdaterUnavailable = (message: string) =>
  message.includes("plugin updater not found") ||
  message.includes("not initialized");

/** App-wide update lifecycle: background checks, download, install and relaunch.
 * Without `agentWork`, installing once agents are idle is not offered. */
export function createUpdates(
  platform: UpdatePlatform = tauriPlatform,
  host: Window | undefined = typeof window === "undefined" ? undefined : window,
  agentWork?: AgentWork,
) {
  let status: UpdateStatus = { state: "idle" };
  let channelsLoaded = false;
  let channelState = {
    channels: [] as UpdateChannel[],
    selected: "",
    error: null as string | null,
  };
  let revision = 0;
  let disposed = false;
  let update: UpdateHandle | null = null;
  let checkInFlight = false;
  let downloadInFlight = false;
  let installInFlight = false;
  let workDuringInstall = false;
  let manualResultRequested = false;
  let inlineViews = 0;
  let noticeRecovery = false;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const setStatus = (next: UpdateStatus) => {
    status = next;
    if (next.state !== "scheduled") clearTimeout(quietTimer);
    if (next.state === "ready") noticeRecovery = false;
    notify();
  };
  const setReady = (current: UpdateHandle) => {
    setStatus({
      state: "ready",
      version: current.version,
      isOlder: current.isOlder === true,
    });
  };

  /** Starts the quiet period over, or holds it while agents work. */
  const waitForQuiet = () => {
    clearTimeout(quietTimer);
    if (!agentWork || agentWork.isWorking()) return;
    quietTimer = setTimeout(() => {
      if (status.state !== "scheduled") return;
      // Work reports clear this timer, so this guards only a report that
      // never arrived; the next idle report starts the quiet period again.
      if (agentWork.isWorking()) {
        console.info("Update deferred: agents are working");
        return;
      }
      console.info("Installing the scheduled update: agents are idle");
      void install(status, true);
    }, IDLE_QUIET_MS);
  };
  const stopWork = agentWork?.subscribeWorking(() => {
    if (installInFlight) workDuringInstall = true;
    if (status.state === "scheduled") waitForQuiet();
    notify();
  });

  const closeUpdate = async () => {
    if (downloadInFlight || installInFlight || !update) return;
    const current = update;
    update = null;
    await current.close();
  };

  const download = async () => {
    const current = update;
    if (downloadInFlight || !current) return;
    downloadInFlight = true;
    try {
      setStatus({ state: "downloading" });
      await current.download(undefined, {
        timeout: UPDATE_DOWNLOAD_TIMEOUT_MS,
      });
      setReady(current);
    } catch (err) {
      setStatus({ state: "error", message: toErrorMessage(err) });
    } finally {
      downloadInFlight = false;
      if (disposed) await closeUpdate();
    }
  };

  const install = async (shown: UpdateStatus, whenIdle: boolean) => {
    const current = update;
    if (
      disposed ||
      installInFlight ||
      !current ||
      shown !== status ||
      (shown.state !== "ready" && shown.state !== "scheduled")
    )
      return;
    installInFlight = true;
    workDuringInstall = false;
    try {
      setStatus({
        state: "installing",
        version: shown.version,
        isOlder: shown.isOlder,
      });
      // Background checks pause while an update is ready. A replacement needs
      // its own install action so the version on the button stays accurate.
      if (!shown.isOlder) {
        const channel = channelState.selected;
        const latest = await (channel
          ? platform.check(channel, false)
          : platform.check(undefined)
        ).catch(() => null);
        if (latest && !("blocked" in latest)) {
          const downloaded =
            !disposed &&
            !latest.isOlder &&
            compareVersions(latest.version, current.version) > 0 &&
            (await latest
              .download(undefined, { timeout: UPDATE_DOWNLOAD_TIMEOUT_MS })
              .then(
                () => true,
                () => false,
              ));
          if (downloaded && !disposed) {
            update = latest;
            await current.close();
            if (disposed) return;
            if (shown.state === "scheduled") {
              // The owner asked for the update once agents are idle, whatever
              // its version, so the newer download keeps that schedule.
              setStatus({
                state: "scheduled",
                version: latest.version,
                isOlder: latest.isOlder === true,
              });
              waitForQuiet();
            } else setReady(latest);
            return;
          }
          await latest.close();
        }
      }
      if (disposed) return;
      // Work that started during the feed check was not seen by the quiet period.
      if (whenIdle && (workDuringInstall || agentWork?.isWorking())) {
        console.info("Update deferred: agents worked during the install check");
        setStatus({ ...shown, state: "scheduled" });
        waitForQuiet();
        return;
      }
      await current.install();
      update = null;
      await platform.relaunch();
    } catch (err) {
      noticeRecovery = true;
      setStatus({ state: "error", message: toErrorMessage(err) });
    } finally {
      installInFlight = false;
      if (disposed) await closeUpdate();
    }
  };

  const installAndRelaunch = (shown: UpdateStatus) => install(shown, false);

  const runCheck = async (background: boolean) => {
    if (disposed) return;
    if (!platform.desktop) {
      if (!background) setStatus({ state: "unavailable" });
      return;
    }
    if (checkInFlight) {
      if (!background) {
        manualResultRequested = true;
        setStatus({ state: "checking" });
      }
      return;
    }
    if (CHECK_BLOCKED_STATES.has(status.state)) return;

    checkInFlight = true;
    manualResultRequested = false;
    const started = revision;
    let backgroundChannelCheck = false;
    // A selected-feed background check cannot answer a request for an older release.
    const needsManualCheck = () =>
      manualResultRequested && (started !== revision || backgroundChannelCheck);
    try {
      await closeUpdate();
      if (disposed || started !== revision) return;
      if (!background) setStatus({ state: "checking" });
      if (!channelsLoaded) {
        const config = await platform.channels?.();
        if (disposed) return;
        channelsLoaded = true;
        if (config) {
          channelState = {
            channels: config.channels,
            selected: "",
            error: null,
          };
          try {
            const saved =
              host?.localStorage.getItem(CHANNEL_KEY) ?? config.default;
            if (config.channels.some((channel) => channel.id === saved))
              channelState.selected = saved;
            else
              channelState.error =
                "Your saved update channel is no longer supported. Choose a channel to resume updates.";
          } catch {
            channelState.error =
              "Your update channel could not be read. Choose a channel to resume updates.";
          }
          notify();
        }
      }
      if (channelState.channels.length && !channelState.selected) {
        setStatus({ state: "idle" });
        return;
      }
      const channel = channelState.selected;
      const allowOlder = !background || manualResultRequested;
      backgroundChannelCheck = Boolean(channel) && !allowOlder;
      const found = await (channel
        ? platform.check(channel, allowOlder)
        : platform.check(undefined));
      if (disposed || started !== revision || needsManualCheck()) {
        if (found && !("blocked" in found)) await found.close();
        return;
      }
      if (found && "blocked" in found) {
        setStatus({ state: "blocked", version: found.version });
      } else if (found) {
        update = found;
        setStatus({ state: "available", version: found.version });
        void download();
      } else if (!background || manualResultRequested) {
        setStatus({ state: "up-to-date" });
      }
    } catch (err) {
      if (disposed || started !== revision || needsManualCheck()) return;
      const message = toErrorMessage(err);
      if (!background || manualResultRequested || !channelsLoaded)
        setStatus(
          isUpdaterUnavailable(message)
            ? { state: "unavailable" }
            : { state: "error", message },
        );
    } finally {
      const recheck = !disposed && needsManualCheck();
      manualResultRequested = false;
      checkInFlight = false;
      if (recheck) void runCheck(false);
    }
  };

  void runCheck(true);
  const interval = setInterval(
    () => void runCheck(true),
    BACKGROUND_UPDATE_CHECK_INTERVAL_MS,
  );

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => status,
    channelSnapshot: () => channelState,
    selectChannel(id: string) {
      if (disposed || downloadInFlight || installInFlight) return;
      if (!channelState.channels.some((channel) => channel.id === id))
        throw new Error("Unsupported update channel");
      if (channelState.selected === id && !channelState.error) return;
      try {
        if (!host) throw new Error("Storage unavailable");
        host.localStorage.setItem(CHANNEL_KEY, id);
      } catch {
        channelState = {
          ...channelState,
          error:
            "The update channel could not be saved. Try again. Your channel has not changed.",
        };
        notify();
        return;
      }
      revision++;
      manualResultRequested = false;
      channelState = { ...channelState, selected: id, error: null };
      noticeRecovery = false;
      setStatus({ state: "idle" });
      const selectedRevision = revision;
      void closeUpdate().catch((error) => {
        if (
          !disposed &&
          selectedRevision === revision &&
          status.state === "idle"
        )
          setStatus({ state: "error", message: toErrorMessage(error) });
      });
    },
    /** Settings shows the same action inline; the toast yields while it is on screen. */
    showInline() {
      inlineViews++;
      notify();
      return () => {
        inlineViews--;
        notify();
      };
    },
    inlineVisible: () => inlineViews > 0,
    dismissNotice() {
      noticeRecovery = false;
      notify();
    },
    /** Keep failed installs and their retry results reachable outside Settings. */
    noticeRecovery: () => noticeRecovery,
    checkForUpdate: () => runCheck(false),
    installAndRelaunch,
    /** Whether `installWhenIdle` is offered: this app runs agents. */
    idleOptionAvailable: () => agentWork !== undefined,
    /** Local agents working now, which installing would interrupt. */
    workingCount: () => agentWork?.workingCount() ?? 0,
    /** Installs a ready update once agents have been idle for `IDLE_QUIET_MS`. */
    installWhenIdle() {
      if (!agentWork || status.state !== "ready") return;
      console.info(
        `Update scheduled for when agents are idle; ${agentWork.workingCount()} working`,
      );
      setStatus({ ...status, state: "scheduled" });
      waitForQuiet();
    },
    cancelScheduled() {
      if (status.state !== "scheduled") return;
      console.info(
        `Scheduled update cancelled; ${agentWork?.workingCount() ?? 0} working`,
      );
      setStatus({ ...status, state: "ready" });
    },
    dispose() {
      disposed = true;
      revision++;
      clearInterval(interval);
      clearTimeout(quietTimer);
      stopWork?.();
      void closeUpdate();
    },
  };
}

export type Updates = ReturnType<typeof createUpdates>;
