import { useCallback, useEffect, useRef, useState } from "react";
import type {
  SavedCredentials,
  SecretSlot,
  SecretStatus,
} from "../features/host/secrets";
import { CredentialEntryButton } from "../features/host/CredentialEntryButton";
import { AlertDialog } from "../shared/design-system/ui/AlertDialog";
import { Button } from "../shared/design-system/ui/Button";
import { PreferenceRow } from "../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../shared/design-system/ui/SettingsGroup";
import styles from "./Settings.module.css";

const STATE: Record<SecretStatus, string> = {
  saved: "Saved",
  missing: "Not set",
  unreadable: "Can’t be read",
};
/** A slot's last status read and, separately, its last action's failure, so
 * a later read never hides an uncertain outcome. */
type Row = Readonly<{
  state?: SecretStatus;
  error?: string;
  action?: string | undefined;
}>;
/** One shown identity and plugin revision's status reads; `current` ends
 * with it. Slots are read one at a time, and a slot is taken off `dirty` as
 * its read starts, so a change during that read asks for one more. */
type Pass = {
  current: boolean;
  running: boolean;
  dirty: Set<string>;
  stop?: () => void;
};

function failure(reason: unknown) {
  return typeof reason === "string"
    ? reason
    : "Saved plugin credentials are unavailable";
}

/** A plugin's declared credentials: whether each is saved, and Set, Replace,
 * Clear or Reset. Values are entered only in native's own form. */
export function PluginCredentials({
  id,
  revision,
  slots,
  viewer,
  credentials,
  reveal,
  onRevealed,
}: {
  id: string;
  revision: string;
  slots: readonly SecretSlot[];
  /** The native identity whose credentials show; none until it is ready. */
  viewer: string | undefined;
  credentials: SavedCredentials;
  /** A slot a link asked to show, once. */
  reveal?: string | undefined;
  onRevealed(): void;
}) {
  const [rows, setRows] = useState<Readonly<Record<string, Row>>>({});
  const [working, setWorking] = useState<string>();
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetError, setResetError] = useState<string>();
  const [unobserved, setUnobserved] = useState<string>();
  const pass = useRef<Pass>(undefined);
  const slotIds = slots.map((slot) => slot.id).join("\n");

  // One slot at a time, so Settings never crowds out native's few workers.
  const read = useCallback(
    (run: Pass, changed: Iterable<string>) => {
      for (const slot of changed) run.dirty.add(slot);
      if (!run.current || run.running || !viewer) return;
      run.running = true;
      void (async () => {
        for (const slot of run.dirty) {
          run.dirty.delete(slot);
          let read: Row;
          try {
            read = {
              state: await credentials.status({ id, revision, slot, viewer }),
            };
          } catch (reason) {
            read = { error: failure(reason) };
          }
          if (!run.current) return;
          setRows((rows) => ({
            ...rows,
            [slot]: { ...read, action: rows[slot]?.action },
          }));
        }
        run.running = false;
      })();
    },
    [credentials, id, revision, viewer],
  );

  // Listen first, then read: a change before the read shows in it, and one
  // during or after it is noticed.
  const observe = useCallback(
    (run: Pass) => {
      if (!viewer) return;
      const declared = slotIds.split("\n");
      credentials
        .observeStatus((notice) => {
          if (
            notice.viewer === viewer &&
            notice.id === id &&
            notice.revision === revision &&
            declared.includes(notice.slot)
          )
            read(run, [notice.slot]);
        })
        .then(
          (unlisten) => {
            if (!run.current) return unlisten();
            run.stop = unlisten;
            setUnobserved(undefined);
          },
          (reason) => {
            if (run.current) setUnobserved(failure(reason));
          },
        )
        .finally(() => read(run, declared));
    },
    [credentials, id, revision, slotIds, viewer, read],
  );

  useEffect(() => {
    const run: Pass = { current: true, running: false, dirty: new Set() };
    pass.current = run;
    setRows({});
    setUnobserved(undefined);
    observe(run);
    return () => {
      run.current = false;
      run.stop?.();
    };
  }, [observe]);

  /** `slot` is where a failure shows; without one it is Reset's. Status is
   * read again however the action ends. */
  const act = async (
    key: string,
    slot: string | undefined,
    action: () => Promise<unknown>,
  ) => {
    const run = pass.current;
    setWorking(key);
    setResetError(undefined);
    if (slot !== undefined)
      setRows((rows) => ({
        ...rows,
        [slot]: { ...rows[slot], action: undefined },
      }));
    try {
      await action();
    } catch (reason) {
      if (!run?.current) return;
      const error = failure(reason);
      if (slot === undefined) setResetError(error);
      else
        setRows((rows) => ({
          ...rows,
          [slot]: { ...rows[slot], action: error },
        }));
    } finally {
      setWorking((now) => (now === key ? undefined : now));
      if (run?.current)
        read(run, slot === undefined ? slotIds.split("\n") : [slot]);
    }
  };

  const revealed = useRef<HTMLDivElement>(null);
  // The shown row stays focusable while it is mounted: dropping tabindex
  // from a focused element makes browsers move focus to the page body.
  const [focused, setFocused] = useState<string>();
  const revealedRow = reveal ? rows[reveal] : undefined;
  useEffect(() => {
    if (!reveal) return;
    // A slot the plugin no longer declares is ignored; a declared one is
    // shown once its row has loaded. The row itself takes focus, never one
    // of its actions, so a stray key press can't clear it.
    if (slots.some((slot) => slot.id === reveal)) {
      if (!revealedRow) return;
      setFocused(reveal);
      revealed.current?.scrollIntoView?.({ block: "nearest" });
      revealed.current?.focus({ preventScroll: true });
    }
    onRevealed();
  }, [reveal, revealedRow, slots, onRevealed]);

  const unreadable = slots.some(
    (slot) => rows[slot.id]?.state === "unreadable",
  );
  return (
    <section
      className={styles.pluginAsideSection}
      aria-labelledby="plugin-credentials-title"
    >
      <h3 id="plugin-credentials-title">Credentials</h3>
      <SettingsGroup>
        {slots.map((slot) => {
          const row = rows[slot.id];
          const target = { id, revision, slot: slot.id };
          return (
            <div
              key={slot.id}
              ref={slot.id === reveal ? revealed : undefined}
              tabIndex={
                slot.id === reveal || slot.id === focused ? -1 : undefined
              }
            >
              <PreferenceRow
                title={slot.label}
                subtitle={[
                  row?.action,
                  row?.error ??
                    (row?.state
                      ? STATE[row.state]
                      : viewer
                        ? "Checking…"
                        : "Set up your identity first"),
                ]
                  .filter(Boolean)
                  .join(" · ")}
                trailing={
                  row?.state && row.state !== "unreadable" ? (
                    <div className="flex gap-2">
                      {row.state === "saved" && (
                        <Button
                          size="sm"
                          disabled={!!working}
                          loading={working === `clear:${slot.id}`}
                          aria-label={`Clear ${slot.label}`}
                          onClick={() =>
                            void act(`clear:${slot.id}`, slot.id, () =>
                              credentials.clear(target),
                            )
                          }
                        >
                          Clear
                        </Button>
                      )}
                      <CredentialEntryButton
                        size="sm"
                        disabled={!!working}
                        aria-label={`${row.state === "saved" ? "Replace" : "Set"} ${slot.label}`}
                        onActivate={() =>
                          act(`open:${slot.id}`, slot.id, () =>
                            credentials.open(target),
                          )
                        }
                      >
                        {row.state === "saved" ? "Replace" : "Set"}
                      </CredentialEntryButton>
                    </div>
                  ) : row?.error && !row.state ? (
                    <Button
                      size="sm"
                      disabled={!!working}
                      onClick={() => {
                        const run = pass.current;
                        if (run) read(run, [slot.id]);
                      }}
                    >
                      Try again
                    </Button>
                  ) : null
                }
              />
            </div>
          );
        })}
      </SettingsGroup>
      {unobserved && (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="m-0 text-body-sm text-secondary">
            Changes from credential forms won’t show here: {unobserved}
          </p>
          <Button
            size="sm"
            onClick={() => {
              const run = pass.current;
              if (run) observe(run);
            }}
          >
            Try again
          </Button>
        </div>
      )}
      {(unreadable || resetError) && (
        <div className="flex flex-col items-start gap-2">
          {resetError && (
            <p role="alert" className="m-0 text-body-sm text-secondary">
              {resetError}
            </p>
          )}
          <Button
            size="sm"
            variant="destructive"
            disabled={!!working}
            onClick={() => setConfirmReset(true)}
          >
            Reset saved credentials
          </Button>
        </div>
      )}
      {confirmReset && (
        <AlertDialog
          title="Reset saved credentials?"
          description="Deletes this identity’s saved plugin credentials across its profiles in this build of Buzz. Other identities keep theirs."
          pending={working === "reset"}
          onClose={() => setConfirmReset(false)}
          actions={
            <>
              <Button
                disabled={working === "reset"}
                onClick={() => setConfirmReset(false)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                loading={working === "reset"}
                onClick={() =>
                  void act("reset", undefined, credentials.reset).then(() =>
                    setConfirmReset(false),
                  )
                }
              >
                Reset
              </Button>
            </>
          }
        />
      )}
    </section>
  );
}
