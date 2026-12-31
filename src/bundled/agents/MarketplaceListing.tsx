// Lists an agent or a team in its community's Marketplace from its share dialog.
import { useEffect, useRef, useState } from "react";
import {
  catalogHead,
  isShared,
  type ListingAddress,
  publishShare,
} from "../../features/agents/agent-share";
import type { EventData } from "../../features/relay/events";
import type { RelaySession } from "../../features/relay/session";
import { Button } from "../../shared/design-system/ui/Button";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { SwitchPreferenceRow } from "../../shared/design-system/ui/SwitchPreferenceRow";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { message } from "./ShareDialog";

/** The dialog's Marketplace switch, and what its Done does. */
export function useMarketplaceListing({
  session,
  name,
  address,
  content,
  refused = "",
  note,
  onRecord,
  onView,
  onClose,
}: {
  session: RelaySession;
  name: string;
  /** Undefined until it is known. */
  address: ListingAddress | undefined;
  /** What publishing lists; undefined while it can't be listed. */
  content: string | undefined;
  /** Why it can't be listed, where the dialog doesn't say so already. */
  refused?: string | undefined;
  /** What publishing shows to whom. */
  note: string;
  /** Saves that it may be listed, before it is sent, or no longer is. */
  onRecord?: ((listed: boolean) => Promise<void>) | undefined;
  /** Opens the listing `head` as the Marketplace shows it. */
  onView?: ((head: EventData) => void) | undefined;
  onClose(): void;
}) {
  const { kind, owner = "", d } = address ?? {};
  const notify = useToastNotification();
  // `null` while the catalog is read; `undefined` once read with no head.
  const [head, setHead] = useState<EventData | undefined | null>(null);
  const [pending, setPending] = useState<"done" | "update">();
  // What the switch asks for; Done publishes or removes it.
  const [wanted, setWanted] = useState<boolean>();
  // The listing being published or removed, while the relay answers.
  const [listing, setListing] = useState<boolean>();
  const [failure, setFailure] = useState("");
  // The read failed; clearing it reads again.
  const [unread, setUnread] = useState(false);
  const attempt = useRef<AbortController>(null);
  useEffect(() => {
    if (unread || !kind || !d) return;
    const controller = new AbortController();
    attempt.current = controller;
    catalogHead(session, { kind, owner, d }, controller.signal).then(
      setHead,
      () => !controller.signal.aborted && setUnread(true),
    );
    return () => controller.abort();
  }, [session, kind, owner, d, unread]);
  const listed = isShared(head ?? undefined);
  const stale = !!head && listed && content !== head.content;
  /** Publishes or removes the listing; says whether the relay confirmed it. */
  const share = async (shared: boolean, via: "done" | "update") => {
    const signal = attempt.current?.signal;
    if (!address || head === null || pending || !signal) return false;
    setPending(via);
    setListing(shared);
    setFailure("");
    let reason = "Try again.";
    let sent: string | undefined;
    try {
      // Removing keeps what was shared, so it never depends on it still being
      // shareable.
      sent = !shared && head ? head.content : content;
      if (sent === undefined) throw new Error(refused || reason);
      if (shared) await onRecord?.(true);
      await publishShare(session, address, sent, shared, head, signal);
    } catch (error) {
      reason = message(error);
    }
    // An accepted publish can still lose to a newer head, and an unanswered
    // one may still have landed, so the relay says which head won. Until it
    // answers, the last head it confirmed stands.
    const next = await catalogHead(session, address, signal).catch(() => head);
    setPending(undefined);
    setListing(undefined);
    if (signal.aborted) return false;
    setHead(next);
    // An update to a listing leaves it listed whatever happened, so a
    // publish has landed only when the winning head is what it sent.
    if (shared ? isShared(next) && next?.content === sent : !isShared(next)) {
      // Left on record, it is only checked once more when the team goes.
      if (!shared) void onRecord?.(false).catch(() => {});
      notify(
        shared
          ? `Published ${name} to the Marketplace.`
          : `Removed ${name} from the Marketplace.`,
        "success",
        shared && next && onView
          ? { label: "View", onClick: () => onView(next) }
          : undefined,
      );
      return true;
    }
    // The switch keeps what was asked for, so Done tries again.
    setFailure(`Couldn’t ${shared ? "publish" : "remove"} ${name}. ${reason}`);
    return false;
  };
  const finish = async () => {
    if (wanted === undefined || wanted === listed) return onClose();
    if (await share(wanted, "done")) onClose();
  };
  return {
    done: {
      run: () => void finish(),
      loading: pending === "done",
      busy: !!pending,
    },
    controls: (busy: boolean) => (
      <div className="grid gap-2">
        <SettingsGroup>
          <SwitchPreferenceRow
            label={
              listed ? "Published to Marketplace" : "Publish to Marketplace"
            }
            description={
              unread
                ? "Couldn’t check the Marketplace."
                : head === null
                  ? "Checking the Marketplace…"
                  : listing !== undefined
                    ? listing
                      ? "Publishing…"
                      : "Removing…"
                    : refused ||
                      (stale
                        ? `Your latest changes aren’t in the Marketplace yet. ${note}`
                        : note)
            }
            checked={listing ?? wanted ?? listed}
            disabled={
              head === null ||
              unread ||
              busy ||
              !!pending ||
              (!listed && content === undefined)
            }
            onCheckedChange={(on) => {
              setWanted(on);
              setFailure("");
            }}
          />
        </SettingsGroup>
        {failure && (
          <p role="alert" className="m-0 text-body-sm text-danger">
            {failure}
          </p>
        )}
        {unread && (
          <Button size="sm" onClick={() => setUnread(false)}>
            Try again
          </Button>
        )}
        {stale && (wanted ?? listed) && (
          <Button
            size="sm"
            loading={pending === "update"}
            disabled={busy || !!pending || content === undefined}
            onClick={() => void share(true, "update")}
          >
            Update Marketplace
          </Button>
        )}
      </div>
    ),
  };
}
