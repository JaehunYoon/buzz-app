import {
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { ActionLabel } from "../../shared/ActionLabel";
import { CheckIcon } from "../../shared/design-system/icons";
import { motionMs } from "../../shared/design-system/tokens/motion";
import { Button } from "../../shared/design-system/ui/Button";
import styles from "./ComposerNotice.module.css";

type Tone = "success" | "error" | "info";
type Action = {
  label: string;
  /** Shown in the button, with a check, once the action works: "Removed". */
  done: string;
  /** May return a promise; the note shows `done` once it settles. */
  onClick(): unknown;
  /** The note's words if the action fails. */
  failed(error: unknown): string;
  timeout?: number;
};
type Notice = {
  key: number;
  title: string;
  tone: Tone;
  action?: Action | undefined;
};
type Phase = "entering" | "open" | "leaving";
type Result = "none" | "pending" | "done";
type Shown = Notice & { phase: Phase; result: Result };

export type ComposerNotify = (
  title: string,
  tone: Tone,
  action?: Action | undefined,
) => void;

const QUIET_MS = 4000;
// How long a note stays to show its action worked.
const DONE_MS = 3000;
// The fallback for when no transition ends waits this long past the exit.
const LEAVE_SLACK_MS = 100;
// A pull past this share of the note's height, or a flick, sends it away. A
// flick is quick and travels at least a little, so a tap that slips stays.
const SWIPE_SHARE = 0.4;
const FLICK_PX_PER_MS = 0.5;
const FLICK_MIN_PX = 8;

/**
 * A quiet, one-line note about what the last send did in this conversation.
 * It rises from behind the composer's top edge and slides back down. A newer
 * note waits for the current one to slide down; a failure is never skipped.
 * Hover or focus holds it open.
 * Its action reports in its own button, and the note stays a moment to show
 * it. Dragging it down or pressing Escape sends it away.
 */
export function useComposerNotice() {
  // The note on screen carries its own phase and action result, so a late
  // result can only ever change the note it came from.
  const [notice, setNotice] = useState<Shown>();
  const [held, setHeld] = useState(false);
  const [drag, setDrag] = useState<number>();
  const next = useRef(0);
  const shown = useRef(false);
  // Notes asked for while another is up wait for it to slide down.
  const pending = useRef<Notice[]>([]);
  // The note on screen as of the last render, for results that arrive later.
  const visible = useRef(notice);
  useEffect(() => {
    visible.current = notice;
  }, [notice]);
  const pull = useRef<{ id: number; y: number; at: number; height: number }>(
    undefined,
  );

  const leave = useCallback(
    (keep?: (note: Shown) => boolean) =>
      setNotice((note) =>
        note && !keep?.(note) ? { ...note, phase: "leaving" } : note,
      ),
    [],
  );
  const show = useCallback<ComposerNotify>(
    (title, tone, action) => {
      next.current += 1;
      const note = { key: next.current, title, tone, action };
      if (shown.current) {
        const errors = pending.current.filter((item) => item.tone === "error");
        const rest = pending.current.filter((item) => item.tone !== "error");
        // Failures go first and are never replaced; a newer note replaces one
        // still waiting.
        pending.current =
          tone === "error" ? [...errors, note, ...rest] : [...errors, note];
        // A failure on screen stays its full time, so it can be read.
        leave((current) => current.tone === "error");
        return;
      }
      shown.current = true;
      setNotice({ ...note, phase: "entering", result: "none" });
    },
    [leave],
  );
  const dismiss = useCallback(() => {
    pull.current = undefined;
    setDrag(undefined);
    leave();
  }, [leave]);
  const finish = useCallback(() => {
    const [note, ...rest] = pending.current;
    pending.current = rest;
    shown.current = !!note;
    setNotice(note && { ...note, phase: "entering", result: "none" });
  }, []);

  const key = notice?.key;
  const phase = notice?.phase;
  const result = notice?.result;

  // Entering → open after a frame, so the rise transitions from below.
  useEffect(() => {
    if (key === undefined || phase !== "entering") return;
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() =>
        setNotice((note) =>
          note?.key === key && note.phase === "entering"
            ? { ...note, phase: "open" }
            : note,
        ),
      );
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [key, phase]);

  // Leaves on its own unless someone is hovering, focused inside or dragging
  // it, or its action is still running.
  const timeout = notice?.action ? (notice.action.timeout ?? 8000) : QUIET_MS;
  useEffect(() => {
    if (key === undefined || phase !== "open" || held) return;
    if (result === "pending" || drag !== undefined) return;
    const timer = setTimeout(dismiss, result === "done" ? DONE_MS : timeout);
    return () => clearTimeout(timer);
  }, [key, phase, held, result, drag, timeout, dismiss]);

  useEffect(() => {
    if (phase !== "leaving") return;
    const timer = setTimeout(finish, motionMs("leavingSmall") + LEAVE_SLACK_MS);
    return () => clearTimeout(timer);
  }, [phase, finish]);

  function act(note: Shown, action: Action) {
    if (note.result !== "none") return;
    setHeld(false);
    const update = (change: Partial<Shown>) =>
      setNotice((current) =>
        current?.key === note.key ? { ...current, ...change } : current,
      );
    update({ result: "pending" });
    Promise.resolve()
      .then(() => action.onClick())
      .then(
        // A success shows only on its own note; once that has gone, there is
        // nothing left to report.
        () => update({ result: "done" }),
        (error: unknown) => {
          const title = action.failed(error);
          const current = visible.current;
          // A failure is never dropped: unless its note is still up and not
          // on its way out, it gets a full turn as a note of its own.
          if (current?.key !== note.key || current.phase === "leaving") {
            show(title, "error");
            return;
          }
          update({ title, tone: "error", action: undefined, result: "none" });
        },
      );
  }

  function release(event: PointerEvent<HTMLDivElement>) {
    const start = pull.current;
    if (!start || start.id !== event.pointerId) return;
    pull.current = undefined;
    const distance = Math.max(0, event.clientY - start.y);
    const speed = distance / Math.max(1, event.timeStamp - start.at);
    if (
      distance > start.height * SWIPE_SHARE ||
      (distance >= FLICK_MIN_PX && speed > FLICK_PX_PER_MS)
    )
      dismiss();
    else setDrag(undefined);
  }

  const action = notice?.action;
  const element = (
    <div className={styles.anchor} data-composer-notice-anchor="">
      {/* Always mounted, so a new note is announced. */}
      <div
        role="status"
        aria-live="polite"
        aria-label="Send updates"
        className={styles.live}
        onPointerEnter={() => setHeld(true)}
        onPointerLeave={() => setHeld(false)}
        onFocus={() => setHeld(true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget))
            setHeld(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && notice && phase === "open") {
            event.stopPropagation();
            dismiss();
          }
        }}
        onTransitionEnd={(event) => {
          if (
            phase === "leaving" &&
            event.target instanceof HTMLElement &&
            event.target.dataset.composerNotice !== undefined &&
            event.propertyName === "transform"
          )
            finish();
        }}
      >
        {notice ? (
          <div
            key={notice.key}
            className={styles.notice}
            data-phase={phase}
            data-tone={notice.tone}
            data-dragging={drag === undefined ? undefined : ""}
            data-composer-notice=""
            style={
              drag === undefined
                ? undefined
                : { transform: `translateY(${drag}px)` }
            }
            onPointerDown={(event) => {
              if (phase !== "open" || event.button !== 0) return;
              if ((event.target as Element).closest("button")) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              pull.current = {
                id: event.pointerId,
                y: event.clientY,
                at: event.timeStamp,
                height: event.currentTarget.offsetHeight,
              };
              setDrag(0);
            }}
            onPointerMove={(event) => {
              const start = pull.current;
              if (!start || start.id !== event.pointerId) return;
              setDrag(Math.max(0, event.clientY - start.y));
            }}
            onPointerUp={release}
            onPointerCancel={() => {
              pull.current = undefined;
              setDrag(undefined);
            }}
          >
            <span className={`${styles.title} text-body-sm`}>
              {notice.title}
            </span>
            {action && (phase !== "leaving" || result === "done") ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => act(notice, action)}
              >
                <ActionLabel
                  label={action.label}
                  done={action.done}
                  result={
                    result === "done"
                      ? { Icon: CheckIcon, text: action.done }
                      : undefined
                  }
                />
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );

  return { show, element };
}
