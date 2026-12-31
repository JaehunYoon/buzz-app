// What sharing an agent or a team has in common: send a copy to people or a
// channel, or export it as a card or a JSON file.
import { isTauri } from "@tauri-apps/api/core";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { bundledPoster } from "../../features/agents/avatar-packs";
import { downloadNativeFile } from "../../features/messages/native-download";
import type { UploadedAttachment } from "../../features/relay/attachments";
import type { RelaySession } from "../../features/relay/session";
import { avatarSource } from "../../shared/avatar-source";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import {
  MenuNote,
  MenuRadioGroup,
  MenuRadioItem,
} from "../../shared/design-system/ui/Menu";
import { SplitButton } from "../../shared/design-system/ui/SplitButton";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { AgentCardPreview } from "./AgentCardPreview";
import styles from "./AgentShareDialog.module.css";
import {
  AgentShareRecipients,
  type ShareTarget,
  useTargetNames,
} from "./AgentShareRecipients";

type ShareNoun = "agent" | "team";
/** A drawn card, before its setup is put in it. */
export type CardArt = Readonly<{
  bytes: Uint8Array<ArrayBuffer>;
  accentColor: string;
  portrait?: string | undefined;
}>;

const WORDS = {
  agent: {
    card: "an agent card",
    title: "Agent card",
    note: "An agent card is an image that holds the agent’s setup, so anyone can add it to Buzz.",
    share: "Everyone gets their own copy. Later changes won’t sync.",
    export: (name: string) =>
      `Anyone with this card can add ${name}, instructions and settings included. Memories and chats stay with you.`,
  },
  team: {
    card: "a team card",
    title: "Team card",
    note: "A team card is an image that holds the setup of the team and its agents, so anyone can add them to Buzz.",
    share:
      "Everyone gets their own copy of the team and its agents, instructions included. Later changes won’t sync.",
    export: (name: string) =>
      `Anyone with this card can add ${name} and its agents, instructions and settings included. Memories and chats stay with you.`,
  },
} as const;

export const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
/** What went wrong in a sentence of its own. */
const errorText = (error: unknown) => {
  const text = message(error);
  return /[.!?]$/.test(text) ? text : `${text}.`;
};

/** How long export waits for the picture, which keeps the dialog open. */
export const ARTWORK_MS = 5000;

/** An agent's picture, decoded. Missing, unreadable or slow artwork is left
 * out. */
export async function loadPicture(
  picture: string | undefined,
  session: RelaySession,
) {
  const source = avatarSource(picture);
  // Pack art is read from the app's own copy; other pictures go through the
  // session's media path.
  const src = source?.startsWith("data:")
    ? source
    : source && (bundledPoster(source) ?? session.media(source));
  if (!src) return undefined;
  const image = new Image();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    image.crossOrigin = "anonymous";
    image.src = src;
    await Promise.race([
      image.decode(),
      new Promise((_, reject) => {
        timer = setTimeout(reject, ARTWORK_MS);
      }),
    ]);
    return image;
  } catch {
    // Stops a load still in flight.
    image.src = "";
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** A plain, bounded file name on every desktop, where Windows reserves device
 * names such as `CON` whatever the extension. */
function fileName(name: string, noun: ShareNoun, format: string) {
  const stem = name.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 64);
  const plain = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)
    ? `${stem}-${noun}`
    : stem;
  return `${plain}.${noun}.${format}`;
}

/** Desktop saves natively and says where; a browser downloads the file to
 * wherever its settings say. */
async function saveFile(file: Blob, name: string): Promise<string | undefined> {
  if (isTauri()) return downloadNativeFile(file, name);
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // WebKit may still be reading the blob when click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The outbox's durable name for one copy sent to one person or
 * channel, so a retry, even after a reload, finds that message again rather
 * than sending another. An edit makes a different copy. */
async function shareRecovery(
  source: string,
  target: ShareTarget,
  copy: string,
) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(copy),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return {
    key: `${source}:${target.id}:${hex.slice(0, 40)}`,
    value: "1",
  };
}

/** Names in a sentence: "Ana", "Ana and #design", "Ana, Ben and Cy". */
const sentence = (all: string[]) => {
  const last = all.pop() ?? "";
  return all.length ? `${all.join(", ")} and ${last}` : last;
};

export function ShareDialog({
  noun,
  name,
  source,
  content,
  artKey,
  file,
  art,
  refused,
  session,
  done,
  children,
  onClose,
}: {
  noun: ShareNoun;
  name: string;
  /** Names what is shared in the outbox, such as `agent-share:<pubkey>`. */
  source: string;
  /** The copy as text, which an edit changes; undefined while refused. */
  content: string | undefined;
  /** What else the card draws; a change draws it again. */
  artKey?: string | undefined;
  /** The copy as each file; undefined while refused. */
  file:
    | { png(artwork?: Uint8Array<ArrayBuffer>): Blob; json(): Blob }
    | undefined;
  /** Draws the card; undefined where it can't be drawn. */
  art(): Promise<CardArt | undefined>;
  /** Why it can't be shared, or "". */
  refused: string;
  session: RelaySession;
  /** What Done does before it closes; without it, Done only closes. */
  done?: { run(): void; loading: boolean; busy: boolean } | undefined;
  /** More below the recipients, told while a send or export runs. */
  children?: ((busy: boolean) => ReactNode) | undefined;
  onClose(): void;
}) {
  const words = { ...WORDS[noun], export: WORDS[noun].export(name) };
  const notify = useToastNotification();
  const [pending, setPending] = useState<"export" | "send">();
  const [error, setError] = useState("");
  const [format, setFormat] = useState<"png" | "json">("png");
  // Export shows the card it will save before saving it.
  const [previewing, setPreviewing] = useState(false);
  const [card, setCard] = useState<(CardArt & { url: string }) | "failed">();
  const [targets, setTargets] = useState<ShareTarget[]>([]);
  // Results are named when delivery settles, by the verification then.
  const label = useTargetNames(session, targets);
  const targetName = useRef(label);
  targetName.current = label;
  const names = (chosen: readonly ShareTarget[]) =>
    sentence(chosen.map(targetName.current));
  // Each finished send lists who is still chosen first again.
  const [sends, setSends] = useState(0);
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A changed copy or picture is drawn again.
  useEffect(() => setCard(undefined), [content, artKey]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Drawn once per copy and picture, not again whenever its record re-renders.
  useEffect(() => {
    if (!previewing || card) return;
    let live = true;
    void art().then((drawn) => {
      if (!live) return;
      setCard(
        drawn
          ? {
              ...drawn,
              url: URL.createObjectURL(
                new Blob([drawn.bytes], { type: "image/png" }),
              ),
            }
          : "failed",
      );
    });
    return () => {
      live = false;
    };
  }, [previewing, card, content, artKey]);
  useEffect(
    () => () => {
      if (card && card !== "failed") URL.revokeObjectURL(card.url);
    },
    [card],
  );
  const backButton = useRef<HTMLButtonElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const preview = (open: boolean) => {
    setPreviewing(open);
    setError("");
    // Save waits for the card, so Back holds focus until it is drawn.
    requestAnimationFrame(() => (open ? backButton : search).current?.focus());
  };
  const ready = !!card && card !== "failed";
  useEffect(() => {
    if (ready && document.activeElement === backButton.current)
      saveButton.current?.focus();
  }, [ready]);
  const save = async (as: "png" | "json") => {
    if (pending || !file) return;
    setPending("export");
    setError("");
    try {
      // The card saved is the one shown.
      // A card that couldn't be drawn still saves its setup, without artwork.
      const snapshot =
        as === "png"
          ? card && file.png(ready ? card.bytes : undefined)
          : file.json();
      if (!snapshot) return;
      const path = await saveFile(snapshot, fileName(name, noun, as));
      notify(
        `${as === "png" ? `Saved ${words.card} for` : "Saved"} ${name}${path ? ` to ${path}` : ""}.`,
        "success",
      );
      if (as === "png") preview(false);
    } catch (reason) {
      setError(`Couldn’t export ${name}. ${message(reason)}`);
    } finally {
      setPending(undefined);
    }
  };
  const primary = useRef<HTMLButtonElement>(null);
  const upload = useRef<{ content: string; file: UploadedAttachment }>(
    undefined,
  );
  const sending = useRef<AbortController>(null);
  useEffect(() => () => sending.current?.abort(), []);
  const send = async () => {
    if (pending || !file || content === undefined || !targets.length) return;
    const uploads = session.attachments;
    const outbox = session.outbox;
    if (!uploads || !outbox) {
      setError(`This community can’t send ${noun}s in messages.`);
      return;
    }
    const controller = new AbortController();
    sending.current = controller;
    const { signal } = controller;
    setPending("send");
    setError("");
    const failed: ShareTarget[] = [];
    const reasons = new Set<string>();
    for (const target of targets) {
      try {
        const recovery = await shareRecovery(source, target, content);
        await outbox.ready();
        signal.throwIfAborted();
        // A message the outbox still holds for this copy is confirmed, and
        // retried there if need be, rather than sent again.
        const earlier = outbox
          .snapshot()
          .find((item) => item.recovery?.key === recovery.key)?.event;
        let message = earlier && {
          id: earlier.id,
          channel: earlier.tags.find(([name]) => name === "h")?.[1] ?? "",
        };
        if (!message) {
          if (target.kind === "person" && !session.directMessages.available)
            throw new Error("Direct messages aren’t available here.");
          // A person gets it in a direct message; a channel, in the channel.
          const channel =
            target.kind === "channel"
              ? target.id
              : await session.directMessages.open([target.id], signal);
          // One upload serves every message of this copy: community media
          // isn't scoped to a conversation.
          let copy = upload.current;
          if (!copy || copy.content !== content)
            upload.current = copy = {
              content,
              file: await uploads.upload(
                new File(
                  [file.png((await art())?.bytes)],
                  fileName(name, noun, "png"),
                  { type: "image/png" },
                ),
                channel,
                signal,
              ),
            };
          message = {
            channel,
            id: session.messages.send(
              channel,
              `Here’s a copy of my ${noun}, ${name}. Choose the card to add it to your ${noun}s.`,
              [],
              [copy.file],
              recovery,
            ),
          };
        }
        await session.directMessages.delivered(
          message.id,
          message.channel,
          signal,
        );
        // Delivered: the outbox may let the message go.
        await outbox.acknowledge(message.id);
      } catch (error) {
        if (signal.aborted) return;
        failed.push(target);
        reasons.add(errorText(error));
      }
    }
    if (signal.aborted) return;
    setPending(undefined);
    const delivered = targets.filter((target) => !failed.includes(target));
    if (delivered.length)
      notify(`Sent ${name} to ${names(delivered)}.`, "success");
    // What it couldn't reach stays chosen, to try again.
    setTargets(failed);
    setSends((count) => count + 1);
    // A search hides Chosen; clear it so who it couldn't reach shows.
    if (failed.length) setQuery("");
    if (failed.length)
      setError(
        `Couldn’t send to ${names(failed)}. ${reasons.size === 1 ? [...reasons][0] : "Try again."}`,
      );
    // Send gives way to Done once everyone is reached; focus follows it.
    requestAnimationFrame(() => primary.current?.focus());
  };
  const busy = !!pending || !!done?.busy;
  return (
    <Dialog
      open
      footerGap="compact"
      title={previewing ? `Export ${name}` : `Share ${name}`}
      description={previewing ? words.export : words.share}
      // Keep the same frame across steps so entering and leaving the card
      // does not resize the dialog during its crossfade.
      size="default"
      height="stable-tall"
      bodyLayout="flex"
      initialFocus={search}
      preventClose={busy}
      step={
        previewing ? { key: "export", scale: 1 } : { key: "share", scale: 1 }
      }
      onOpenChange={(open) => {
        // Dismissing the preview goes back to sharing.
        if (!open) previewing ? preview(false) : onClose();
      }}
      leadingActions={
        !previewing && (
          <SplitButton
            aria-label={`Export ${name} as ${format === "png" ? words.card : "a JSON file"}`}
            menuLabel="Choose an export format"
            loading={pending === "export"}
            disabled={busy || !file}
            onClick={() =>
              format === "png" ? preview(true) : void save(format)
            }
            menu={
              <>
                <MenuNote>{words.note}</MenuNote>
                <MenuRadioGroup
                  value={format}
                  onValueChange={(value: string) =>
                    setFormat(value as "png" | "json")
                  }
                >
                  <MenuRadioItem value="png" closeOnClick>
                    {words.title}
                  </MenuRadioItem>
                  <MenuRadioItem value="json" closeOnClick>
                    JSON file
                  </MenuRadioItem>
                </MenuRadioGroup>
              </>
            }
          >
            {format === "png" ? `Export ${noun} card` : "Export JSON"}
          </SplitButton>
        )
      }
      actions={
        previewing ? (
          <>
            <Button
              ref={backButton}
              disabled={busy}
              onClick={() => preview(false)}
            >
              Back
            </Button>
            <Button
              ref={saveButton}
              variant="prominent"
              loading={pending === "export"}
              disabled={busy || !card || !file}
              onClick={() => void save("png")}
            >
              Save card
            </Button>
          </>
        ) : targets.length ? (
          <Button
            ref={primary}
            variant="prominent"
            loading={pending === "send"}
            disabled={busy || !file}
            onClick={() => void send()}
          >
            {`Send to ${targets.length}`}
          </Button>
        ) : (
          <Button
            ref={primary}
            variant="prominent"
            loading={!!done?.loading}
            disabled={busy}
            onClick={done?.run ?? onClose}
          >
            Done
          </Button>
        )
      }
    >
      {previewing ? (
        <div className={styles.preview}>
          <LoadingRegion
            pending={!card}
            label="Drawing the card…"
            feedback={
              // A save can still fail after a card couldn’t be drawn, and an
              // agent can stop being shareable while previewed; say each.
              refused || card === "failed" || error ? (
                <div className="grid gap-1">
                  {refused && (
                    <p role="alert" className="m-0 text-body-sm text-danger">
                      {name} can’t be shared. {refused}
                    </p>
                  )}
                  {card === "failed" && (
                    <p role="alert" className="m-0 text-body-sm text-danger">
                      Couldn’t draw the card. Saving still keeps the {noun}’s
                      setup.{" "}
                      <Button
                        size="sm"
                        onClick={() => {
                          // Try again leaves while the card is drawn again.
                          backButton.current?.focus();
                          setCard(undefined);
                        }}
                      >
                        Try again
                      </Button>
                    </p>
                  )}
                  {error && (
                    <p role="alert" className="m-0 text-body-sm text-danger">
                      {error}
                    </p>
                  )}
                </div>
              ) : undefined
            }
          >
            <AgentCardPreview
              portrait={ready ? card.portrait : undefined}
              accentColor={ready ? card.accentColor : undefined}
              src={ready ? card.url : undefined}
              alt={`${name}’s ${noun} card`}
            />
          </LoadingRegion>
        </div>
      ) : (
        <div className={styles.layout}>
          {refused && (
            <p role="alert" className="m-0 text-body-sm text-danger">
              {name} can’t be shared. {refused}
            </p>
          )}
          <AgentShareRecipients
            session={session}
            query={query}
            chosen={targets}
            sends={sends}
            disabled={busy || !file}
            inputRef={search}
            onQueryChange={setQuery}
            onChange={(next) => {
              setTargets(next);
              setError("");
            }}
          />
          {error && (
            <p role="alert" className="m-0 text-body-sm text-danger">
              {error}
            </p>
          )}
          {children?.(!!pending)}
        </div>
      )}
    </Dialog>
  );
}
