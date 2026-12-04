import { FfmpegInstall } from "../../features/messages/FfmpegInstall";
import { UploadError } from "../../features/relay/attachments";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import type { GuardedAddRecoverySnapshot } from "../../features/relay/emoji-directory";
import type {
  CustomEmojiCreatorProps,
  CustomEmojiCreatorsService,
} from "../../features/custom-emoji/creators";
import { validEmojiPreview } from "../../features/custom-emoji/preview-file";
import { useRelayConnection } from "../../features/relay/react";
import {
  normalizeShortcode,
  suggestShortcode,
} from "../../features/relay/emoji";
import { prepareAttachment } from "../../features/messages/prepare-attachment";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { SmileyIcon, TrashIcon } from "../../shared/design-system/icons";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { SearchField } from "../../shared/design-system/ui/SearchField";
import { Field } from "../../shared/design-system/ui/Field";
import { Header, InlineHeader } from "../../shared/design-system/ui/Header";
import { Input } from "../../shared/design-system/ui/Input";
import { InputGroup } from "../../shared/design-system/ui/InputGroup";
import { Tabs } from "../../shared/design-system/ui/Tabs";
import { ToastNotice } from "../../shared/design-system/ui/Toast";
import { OwnedContribution } from "../../plugins/OwnedContribution";
import { CustomEmoji } from "./CustomEmoji";
import styles from "./Emoji.module.css";

const message = (reason: unknown, fallback: string) =>
  reason instanceof Error && reason.message ? reason.message : fallback;

type Creators = Pick<CustomEmojiCreatorsService, "snapshot" | "subscribe">;
type Creator = ReturnType<Creators["snapshot"]>[number];
type SelectedImage = Readonly<
  | { kind: "upload"; url: string; filename: string }
  | { kind: "generated"; file: File }
>;
type GeneratedReceipt = {
  image: Extract<SelectedImage, { kind: "generated" }>;
  session: RelaySession;
  url: string;
  unconfirmed?: PendingRecovery | undefined;
};
type PendingRecovery = Extract<
  GuardedAddRecoverySnapshot,
  { shortcode: string }
>;
type CreatorVisit = {
  creator: Creator;
  controller: AbortController;
  props: CustomEmojiCreatorProps;
  escape?: (() => boolean) | undefined;
};
const noSubscription = () => () => {};
const noRecovery = () => undefined;
const isPendingRemoval = (state: object) =>
  "operation" in state && state.operation === "remove";

const knownUploadFailure = (reason: unknown) =>
  reason instanceof UploadError &&
  ["denied", "size", "capacity", "metadata", "rejected"].includes(reason.code);

function SelectedPreview({ url }: { url: string }) {
  return (
    <span className={styles.emojiPreview}>
      <img alt="Selected custom emoji preview" src={url} draggable={false} />
    </span>
  );
}

function GeneratedPreview({ file }: { file: File }) {
  const [url, setUrl] = useState<string>();
  useLayoutEffect(() => {
    const url = URL.createObjectURL(file);
    setUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return url ? <SelectedPreview url={url} /> : null;
}

/** Desktop's custom emoji card: each member adds to their own kind-30030 set. */
export function CustomEmojiSettings({
  relay,
  active,
  creators,
}: {
  relay: RelayData;
  active(): boolean;
  creators?: Creators | undefined;
}) {
  const connection = useRelayConnection(relay);
  return (
    <section aria-labelledby="custom-emoji-settings-title">
      <Header
        id="custom-emoji-settings-title"
        title="Custom emoji"
        subtitle={
          <>
            Share custom emoji on this relay. Use <code>:name:</code> in
            messages and reactions.
          </>
        }
      />
      {connection.status === "ready" && (
        <Editor
          key={`${connection.scope}:${connection.viewer}:${connection.generation}`}
          session={connection.session}
          scoped={!!connection.scope && !!connection.viewer}
          creators={
            connection.scope && connection.viewer ? creators : undefined
          }
          active={() => {
            const next = relay.snapshot();
            return (
              active() &&
              next.status === "ready" &&
              next.session === connection.session &&
              next.scope === connection.scope &&
              next.viewer === connection.viewer &&
              next.generation === connection.generation
            );
          }}
        />
      )}
    </section>
  );
}

function Editor({
  session,
  scoped,
  active,
  creators,
}: {
  session: RelaySession;
  scoped: boolean;
  active(): boolean;
  creators?: Creators | undefined;
}) {
  const catalog = useSyncExternalStore(
    session.emoji.subscribe,
    session.emoji.snapshot,
  );
  const { add, upload, remove } = session.emoji;
  const recovery = scoped ? session.emoji.guardedEmojiEdits : undefined;
  const recoveryState = useSyncExternalStore(
    recovery?.subscribe ?? noSubscription,
    recovery?.snapshot ?? noRecovery,
  );
  const pendingRecovery =
    recoveryState?.status === "unconfirmed" ? recoveryState : undefined;
  const canSaveGenerated = recoveryState?.status === "ready";
  const writesPaused =
    recoveryState?.status === "adding" ||
    recoveryState?.status === "unconfirmed";
  const canAuthor = Boolean(add && upload);
  const [tab, setTab] = useState<"add" | "mine" | "community">(
    canAuthor ? "add" : "mine",
  );
  const [query, setQuery] = useState("");
  const [removing, setRemoving] = useState<string>();
  const [removeError, setRemoveError] = useState("");
  const [removed, setRemoved] = useState<string>();
  const browseRef = useRef<HTMLFieldSetElement>(null);
  const removeFocus = useRef<HTMLButtonElement | null>(null);
  const [name, setName] = useState("");
  const [image, setImage] = useState<SelectedImage>();
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | File>("");
  const [added, setAdded] = useState<{ shortcode: string; hidden: boolean }>();
  const [hiddenSavedName, setHiddenSavedName] = useState<string>();
  const [checking, setChecking] = useState(false);
  const [superseded, setSuperseded] = useState(false);
  const [checkError, setCheckError] = useState<{
    pending: PendingRecovery;
    message: string;
  }>();
  const input = useRef<HTMLInputElement>(null);
  const uploadButton = useRef<HTMLButtonElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const creatorButton = useRef<HTMLButtonElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const getCreator = useCallback(() => creators?.snapshot()[0], [creators]);
  const creator = useSyncExternalStore(
    creators?.subscribe ?? noSubscription,
    getCreator,
  );
  const creatorRef = useRef<CreatorVisit | undefined>(undefined);
  const [creatorVisit, setCreatorVisit] = useState<CreatorVisit>();
  const [confirmReplacement, setConfirmReplacement] = useState(false);
  const accepted = useRef(false);
  const closeCreator = useCallback(() => {
    const visit = creatorRef.current;
    creatorRef.current = undefined;
    visit?.controller.abort();
    setCreatorVisit(undefined);
  }, []);
  useLayoutEffect(() => {
    if (creatorVisit && creatorVisit.creator !== creator) closeCreator();
  }, [creatorVisit, creator, closeCreator]);
  useLayoutEffect(
    () => () => {
      creatorRef.current?.controller.abort();
      creatorRef.current = undefined;
    },
    [],
  );
  const pendingFocus = useRef(false);
  const focusMine = useRef(false);
  const actionsRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    return () => {
      if (node.contains(document.activeElement)) pendingFocus.current = true;
    };
  }, []);
  const uploadRef = useCallback((node: HTMLButtonElement | null) => {
    uploadButton.current = node;
    if (!node) return;
    return () => {
      if (node === document.activeElement) pendingFocus.current = true;
    };
  }, []);
  useLayoutEffect(() => {
    // Upload, Clear, Save, and the empty-state action replace focused controls.
    // Focus Upload after it mounts/enables; ordinary tab switches keep tab focus.
    if (pendingFocus.current) uploadButton.current?.focus();
    pendingFocus.current = false;
    if (focusMine.current && browseRef.current) {
      browseRef.current.focus();
      focusMine.current = false;
    }
    const trigger = removeFocus.current;
    if (trigger && !removing) {
      if (
        document.activeElement === document.body ||
        document.activeElement === trigger
      )
        (trigger.isConnected ? trigger : browseRef.current)?.focus();
      removeFocus.current = null;
    }
  });
  const nameRef = useRef(name);
  nameRef.current = name;
  const uploadController = useRef<AbortController | null>(null);
  const saveController = useRef<AbortController | null>(null);
  const checkController = useRef<AbortController | null>(null);
  const receipt = useRef<GeneratedReceipt | null>(null);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      uploadController.current?.abort();
      saveController.current?.abort();
      checkController.current?.abort();
    };
  }, []);
  useEffect(() => void session.emoji.ensure(), [session]);
  const live = () => mounted.current && active();
  const normalized = normalizeShortcode(name);
  const nameInvalid = name.trim().length > 0 && !normalized;
  const hasName = (shortcode: string) =>
    hiddenSavedName === shortcode ||
    session.emoji
      .snapshot()
      .mine.some((entry) => entry.shortcode === shortcode);
  const replacing =
    !!normalized &&
    catalog.mine.some((entry) => entry.shortcode === normalized);
  const savedName = !!normalized && normalized === hiddenSavedName;
  const canSubmit =
    !!add &&
    !!normalized &&
    !!image &&
    (image.kind === "upload" ||
      (canSaveGenerated && !replacing && !savedName)) &&
    !writesPaused &&
    !uploading &&
    !saving &&
    !checking &&
    !removing;

  function openCreator() {
    if (
      !creator ||
      !canAuthor ||
      !live() ||
      creatorRef.current ||
      uploadController.current ||
      saveController.current ||
      uploading ||
      saving ||
      removing
    )
      return;
    const controller = new AbortController();
    let accepting = false;
    const current = () =>
      creatorRef.current === visit &&
      !controller.signal.aborted &&
      live() &&
      creators?.snapshot()[0] === creator;
    const visit: CreatorVisit = {
      creator,
      controller,
      props: {
        signal: controller.signal,
        cancel() {
          if (current()) closeCreator();
        },
        registerEscapeHandler(handler) {
          if (current()) visit.escape = handler;
          return () => {
            if (visit.escape === handler) visit.escape = undefined;
          };
        },
        async accept(file) {
          if (!current() || accepting) return false;
          accepting = true;
          const valid = await validEmojiPreview(file);
          accepting = false;
          if (!valid || !current()) return false;
          accepted.current = true;
          closeCreator();
          receipt.current = null;
          setImage({ kind: "generated", file });
          setError("");
          const suggested = suggestShortcode(file.name);
          if (suggested && !nameRef.current.trim()) setName(suggested);
          return true;
        },
      },
    };
    accepted.current = false;
    creatorRef.current = visit;
    setConfirmReplacement(!!image);
    setCreatorVisit(visit);
  }

  async function choose(file: File) {
    if (
      !upload ||
      uploadController.current ||
      saveController.current ||
      uploading ||
      saving ||
      removing ||
      creatorRef.current ||
      !live()
    )
      return;
    const controller = new AbortController();
    uploadController.current = controller;
    setUploading(true);
    setError("");
    try {
      if (!file.type.startsWith("image/"))
        throw new Error("Choose an image file for custom emoji.");
      const prepared = await prepareAttachment(file, controller.signal);
      const result = await upload(prepared, controller.signal);
      if (!live()) return;
      if (!result.type.startsWith("image/"))
        throw new Error("Choose an image file for custom emoji.");
      receipt.current = null;
      setImage({ kind: "upload", url: result.url, filename: file.name });
      const suggested = suggestShortcode(file.name);
      if (suggested && !nameRef.current.trim()) setName(suggested);
    } catch (reason) {
      if (!controller.signal.aborted && live())
        setError(
          reason instanceof UploadError && reason.code === "ffmpeg"
            ? file
            : message(reason, "Failed to upload emoji image."),
        );
    } finally {
      if (uploadController.current === controller)
        uploadController.current = null;
      if (live()) setUploading(false);
    }
  }

  function isOwnEmojiVisible(shortcode: string, url?: string) {
    const latest = session.emoji.snapshot();
    return (
      latest.status === "ready" &&
      latest.mine.some(
        (entry) =>
          entry.shortcode === shortcode &&
          (url === undefined || entry.url === url),
      )
    );
  }

  function announceAdd(shortcode: string, hidden = false) {
    setAdded({ shortcode, hidden });
    if (hidden) setHiddenSavedName(shortcode);
  }

  function finishSave(shortcode: string, generatedUrl?: string) {
    // The scoped write can succeed while the shared display is incomplete.
    if (
      generatedUrl !== undefined &&
      !isOwnEmojiVisible(shortcode, generatedUrl)
    ) {
      announceAdd(shortcode, true);
      return;
    }
    receipt.current = null;
    setHiddenSavedName(undefined);
    setName("");
    setImage(undefined);
    setError("");
    announceAdd(shortcode);
    if (generatedUrl !== undefined) {
      focusMine.current = true;
      setTab("mine");
    } else if (document.activeElement === document.body) {
      // Disabling Save during publication can move focus to the document.
      pendingFocus.current = true;
    }
  }

  async function save() {
    if (
      !add ||
      !image ||
      !normalized ||
      !canSubmit ||
      uploadController.current ||
      saveController.current ||
      checkController.current ||
      creatorRef.current ||
      !live()
    )
      return;
    const controller = new AbortController();
    saveController.current = controller;
    const current = () => live() && !controller.signal.aborted;
    setSaving(true);
    setError("");
    setAdded(undefined);
    setCheckError(undefined);
    let submitted: GeneratedReceipt | undefined;
    try {
      let stored: string;
      if (image.kind === "upload") {
        stored = await add(normalized, image.url);
      } else {
        if (!upload || !recovery || recovery.snapshot().status !== "ready")
          return;
        if (hasName(normalized)) return;
        let staged = receipt.current;
        if (staged?.image !== image || staged.session !== session) {
          const prepared = await prepareAttachment(
            image.file,
            controller.signal,
            true,
          );
          if (!(await validEmojiPreview(prepared)))
            throw new Error("Choose a valid PNG or GIF for this emoji.");
          if (
            !current() ||
            recovery.snapshot().status !== "ready" ||
            hasName(normalized)
          )
            return;
          try {
            const result = await upload(prepared, controller.signal);
            if (!current()) return;
            if (result.type !== prepared.type || result.size !== prepared.size)
              throw new UploadError("invalid");
            staged = { image, session, url: result.url };
            receipt.current = staged;
          } catch (reason) {
            if (knownUploadFailure(reason)) throw reason;
            throw new Error(
              "The image upload could not be confirmed. Saving again may upload another copy.",
            );
          }
        }
        if (recovery.snapshot().status !== "ready" || hasName(normalized))
          return;
        submitted = staged;
        submitted.unconfirmed = undefined;
        stored = await recovery.add(normalized, staged.url);
      }
      if (!current()) return;
      finishSave(stored, submitted?.url);
    } catch (reason) {
      if (!current()) return;
      const code = (reason as { code?: string } | null)?.code;
      const held = recovery?.snapshot();
      if (
        code === "emoji_add_unconfirmed" &&
        submitted &&
        held?.status === "unconfirmed" &&
        held.shortcode === normalized &&
        !isPendingRemoval(held)
      )
        submitted.unconfirmed = held;
      if (
        code !== "emoji_add_unconfirmed" ||
        recovery?.snapshot().status !== "unconfirmed"
      )
        setError(message(reason, "Failed to add emoji."));
    } finally {
      if (saveController.current === controller) saveController.current = null;
      if (live()) setSaving(false);
    }
  }

  async function checkSave(pending: PendingRecovery) {
    if (
      !recovery ||
      checkController.current ||
      !live() ||
      (pending.intentId === undefined && recovery.snapshot() !== pending)
    )
      return;
    const controller = new AbortController();
    const checkingRemoval = isPendingRemoval(pending);
    const change = checkingRemoval ? "removal" : "save";
    checkController.current = controller;
    setChecking(true);
    setCheckError(undefined);
    setSuperseded(false);
    try {
      const result =
        pending.intentId === undefined
          ? await recovery.check(controller.signal)
          : await recovery.check(controller.signal, pending.intentId);
      if (!live() || controller.signal.aborted) return;
      if (result === "superseded") {
        const staged = receipt.current;
        if (
          staged?.session === session &&
          (staged.unconfirmed === pending ||
            (pending.intentId !== undefined &&
              staged.unconfirmed?.intentId === pending.intentId))
        )
          staged.unconfirmed = undefined;
        setSuperseded(true);
        return;
      }
      if (result !== "confirmed") {
        setCheckError({
          pending,
          message: `The ${change} is still unconfirmed. Check again later.`,
        });
        return;
      }
      if (checkingRemoval) {
        setHiddenSavedName((old) =>
          old === pending.shortcode ? undefined : old,
        );
        setRemoved(pending.shortcode);
        return;
      }
      const staged = receipt.current;
      // The host can hold another window's save for the same name.
      if (
        staged?.unconfirmed?.shortcode === pending.shortcode &&
        staged.unconfirmed.intentId === pending.intentId &&
        staged.session === session
      ) {
        staged.unconfirmed = undefined;
        if (
          !creatorRef.current &&
          !uploadController.current &&
          normalizeShortcode(nameRef.current) === pending.shortcode &&
          session.emoji
            .snapshot()
            .mine.some(
              (entry) =>
                entry.shortcode === pending.shortcode &&
                entry.url === staged.url,
            )
        ) {
          finishSave(pending.shortcode, staged.url);
          return;
        }
      }
      announceAdd(pending.shortcode, !isOwnEmojiVisible(pending.shortcode));
    } catch {
      if (live() && !controller.signal.aborted)
        setCheckError({
          pending,
          message: `Couldn’t check the ${change}. Check again later.`,
        });
    } finally {
      if (checkController.current === controller)
        checkController.current = null;
      if (live()) setChecking(false);
    }
  }

  async function removeEmoji(shortcode: string, trigger: HTMLButtonElement) {
    if (
      !remove ||
      removing ||
      saving ||
      saveController.current ||
      writesPaused ||
      !live()
    )
      return;
    if (document.activeElement === trigger) removeFocus.current = trigger;
    setRemoving(shortcode);
    setRemoveError("");
    setRemoved(undefined);
    try {
      await remove(shortcode);
      if (live()) {
        setHiddenSavedName((old) => (old === shortcode ? undefined : old));
        setRemoved(shortcode);
      }
    } catch (reason) {
      if (live() && recovery?.snapshot().status !== "unconfirmed")
        setRemoveError(message(reason, "Failed to remove emoji."));
    } finally {
      if (live()) setRemoving(undefined);
    }
  }

  const preview = image?.kind === "upload" && session.media(image.url);
  const creatorAction = creator && (
    <Button
      ref={creatorButton}
      disabled={uploading || saving || !!removing}
      onClick={openCreator}
    >
      {creator.label}
    </Button>
  );
  const uploadError =
    error instanceof File ? (
      <FfmpegInstall
        file={error}
        disabled={uploading || saving || !!removing}
        retry={() => void choose(error)}
      />
    ) : (
      error && (
        <p role="alert" className="error">
          {error}
        </p>
      )
    );
  const uploadAction = (
    <Button
      ref={uploadRef}
      loading={uploading}
      disabled={saving || !!removing}
      onClick={() => input.current?.click()}
    >
      {uploading
        ? "Uploading…"
        : image
          ? "Choose different image"
          : "Upload image"}
    </Button>
  );
  const addPanel = canAuthor ? (
    <form
      aria-label="Add emoji"
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (image?.kind === "upload" && canSubmit) {
          saveButton.current?.focus();
          void save();
        }
      }}
    >
      <input
        ref={input}
        type="file"
        className="sr-only"
        tabIndex={-1}
        aria-label="Upload image"
        accept="image/gif,image/png,image/jpeg,image/webp"
        disabled={uploading || saving}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void choose(file);
        }}
      />
      {image ? (
        <SettingsGroup layout="form">
          <div className="grid gap-2">
            <InlineHeader title="Selected image" />
            <div className="flex flex-wrap items-center gap-3">
              {image.kind === "generated" ? (
                <GeneratedPreview file={image.file} />
              ) : (
                preview && <SelectedPreview url={preview} />
              )}
              <div className="grid min-w-0 gap-2">
                <p className="truncate text-body-sm">
                  {image.kind === "generated"
                    ? image.file.name
                    : image.filename}
                </p>
                <div className="flex flex-wrap gap-2">
                  {uploadAction}
                  {creatorAction}
                </div>
              </div>
            </div>
          </div>
          <Field
            label="Give it a name"
            description="Type this name between colons in messages and reactions."
            error={
              nameInvalid
                ? "Use only letters, numbers, hyphen, or underscore."
                : image.kind === "generated" && replacing && !savedName
                  ? "You already have an emoji with this name. Choose another name."
                  : undefined
            }
          >
            <InputGroup leading=":" trailing=":">
              <Input
                ref={nameInput}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder="party-parrot"
                value={name}
                disabled={saving}
                onChange={(event) => {
                  if (saveController.current) return;
                  setName(event.target.value);
                  if (receipt.current) receipt.current.unconfirmed = undefined;
                  if (image.kind === "generated") setError("");
                }}
              />
            </InputGroup>
          </Field>
          {image.kind === "upload" && !nameInvalid && replacing && (
            <p className="text-body-sm text-muted">
              You already have :{normalized}: — saving will replace its image.
            </p>
          )}
          {image.kind === "generated" && savedName && (
            <p className="text-body-sm text-muted" role="status">
              You saved :{normalized}:. Choose another name to save a new emoji.
            </p>
          )}
          {image.kind === "generated" && !canSaveGenerated && !writesPaused && (
            <p className="text-body-sm text-muted" role="status">
              {recoveryState?.status === "loading"
                ? "Checking whether you can save emoji…"
                : "Saving generated emoji is unavailable on this connection."}
            </p>
          )}
          {uploadError}
          {image && (
            <div
              ref={actionsRef}
              className="mt-2 flex flex-wrap items-center justify-end gap-3"
            >
              <Button
                disabled={uploading || saving}
                onClick={() => {
                  if (saveController.current) return;
                  receipt.current = null;
                  setName("");
                  setImage(undefined);
                  setError("");
                }}
              >
                Clear
              </Button>
              <Button
                ref={saveButton}
                type={image.kind === "generated" ? "button" : "submit"}
                onClick={
                  image.kind === "generated" ? () => void save() : undefined
                }
                variant="primary"
                loading={saving}
                disabled={!canSubmit}
              >
                {saving ? "Saving…" : "Save emoji"}
              </Button>
            </div>
          )}
        </SettingsGroup>
      ) : (
        <EmptyState
          icon={<SmileyIcon />}
          title="Upload an image"
          description="Upload a GIF, PNG, JPEG, or WebP. Square images work best."
          action={
            creatorAction ? (
              <div className="flex flex-wrap gap-2">
                {uploadAction}
                {creatorAction}
              </div>
            ) : (
              uploadAction
            )
          }
        />
      )}
      {!image && uploadError}
    </form>
  ) : null;
  const ownShortcodes = new Set(catalog.mine.map((emoji) => emoji.shortcode));
  const community = catalog.entries.filter(
    (emoji) => !ownShortcodes.has(emoji.shortcode),
  );
  const needle = query
    .trim()
    .toLowerCase()
    .replace(/^:+|:+$/g, "");
  function browsePanel(view: "mine" | "community") {
    const showingCommunity = view === "community";
    const entries = showingCommunity
      ? community.filter((emoji) => emoji.shortcode.includes(needle))
      : catalog.mine;
    return (
      <fieldset
        ref={showingCommunity ? undefined : browseRef}
        tabIndex={-1}
        aria-label={showingCommunity ? "Community emoji" : "My emojis"}
        className="grid min-w-0 gap-2"
      >
        {showingCommunity && (
          <div className={styles.emojiBrowseControls}>
            <SearchField value={query} onValueChange={setQuery} />
          </div>
        )}
        {!showingCommunity && removeError && (
          <p role="alert" className="error">
            {removeError}
          </p>
        )}
        {catalog.error && (
          <>
            <p role="alert">{catalog.error}</p>
            <Button onClick={() => void session.emoji.refresh()}>
              Retry emoji
            </Button>
          </>
        )}
        {catalog.status === "error" ? null : catalog.status !== "ready" ? (
          <p className="text-body-sm text-muted">Loading…</p>
        ) : !entries.length ? (
          showingCommunity ? (
            <EmptyState
              icon={<SmileyIcon />}
              title="No results"
              description={null}
            />
          ) : (
            <EmptyState
              icon={<SmileyIcon />}
              title="No emojis yet"
              description="Add an image to use in messages and reactions."
              action={
                canAuthor && (
                  <Button
                    onClick={() => {
                      pendingFocus.current = true;
                      setTab("add");
                    }}
                  >
                    Add emoji
                  </Button>
                )
              }
            />
          )
        ) : (
          <SettingsGroup>
            <ul className="grid gap-2 py-3">
              {entries.map((emoji) => (
                <li key={emoji.shortcode} className="flex items-center gap-3">
                  <CustomEmoji emoji={emoji} media={session.media} />
                  <span className="min-w-0 flex-1 truncate text-body-sm">
                    :{emoji.shortcode}:
                  </span>
                  {!showingCommunity && remove && (
                    <IconButton
                      aria-label={`Remove :${emoji.shortcode}:`}
                      icon={<TrashIcon aria-hidden="true" />}
                      loading={removing === emoji.shortcode}
                      disabled={!!removing || saving || writesPaused}
                      onClick={(event) =>
                        void removeEmoji(emoji.shortcode, event.currentTarget)
                      }
                    />
                  )}
                </li>
              ))}
            </ul>
          </SettingsGroup>
        )}
      </fieldset>
    );
  }
  const checkingRemoval = pendingRecovery && isPendingRemoval(pendingRecovery);
  return (
    <>
      {pendingRecovery && (
        <div className="mb-4 grid justify-items-start gap-2">
          <p role="status" className="text-body-sm">
            Buzz couldn’t confirm that :{pendingRecovery.shortcode}: was{" "}
            {checkingRemoval ? "removed" : "added"}. Check the{" "}
            {checkingRemoval ? "removal" : "save"} before changing My emojis.
          </p>
          {checkError?.pending === pendingRecovery && (
            <p role="alert" className="error">
              {checkError.message}
            </p>
          )}
          <Button
            loading={checking}
            onClick={() => void checkSave(pendingRecovery)}
          >
            {checking
              ? "Checking…"
              : checkingRemoval
                ? "Check removal"
                : "Check save"}
          </Button>
        </div>
      )}
      <Tabs
        label="Custom emoji"
        variant="panel"
        value={tab}
        onValueChange={(next) => {
          if (next !== "add" && creatorRef.current) closeCreator();
          setTab(next);
        }}
        items={[
          ...(canAuthor ? [{ value: "add" as const, label: "Add emoji" }] : []),
          {
            value: "mine",
            label: catalog.mine.length
              ? `My emojis (${catalog.mine.length})`
              : "My emojis",
          },
          {
            value: "community",
            label: `Community emoji (${community.length})`,
          },
        ]}
        renderPanel={(value) =>
          value === "add" ? addPanel : browsePanel(value)
        }
      />
      <Dialog
        open={!!creatorVisit && creatorVisit.creator === creator}
        onOpenChange={(open) => {
          if (!open) closeCreator();
        }}
        title={confirmReplacement ? "Replace selected image?" : creator?.label}
        description={
          confirmReplacement
            ? "Using a generated emoji will replace the selected image."
            : undefined
        }
        onEscape={() => creatorRef.current?.escape?.() ?? false}
        finalFocus={() =>
          accepted.current ? nameInput.current : creatorButton.current
        }
        actions={
          confirmReplacement ? (
            <>
              <Button onClick={closeCreator}>Cancel</Button>
              <Button
                variant="primary"
                onClick={() => setConfirmReplacement(false)}
              >
                Continue
              </Button>
            </>
          ) : undefined
        }
      >
        {!confirmReplacement &&
          creators &&
          creatorVisit &&
          creatorVisit.creator === creator && (
            <OwnedContribution
              entry={creatorVisit.creator}
              registry={creators}
              fallback={<p role="alert">The emoji editor is unavailable.</p>}
            >
              {(entry) => <entry.component {...creatorVisit.props} />}
            </OwnedContribution>
          )}
      </Dialog>
      {added && (
        <ToastNotice
          title={`Added :${added.shortcode}:`}
          {...(added.hidden
            ? { description: "My emojis can’t show this save right now." }
            : {})}
          tone="success"
          timeout={5000}
          onDismiss={() => setAdded(undefined)}
        />
      )}
      {removed && (
        <ToastNotice
          title={`Removed :${removed}:`}
          tone="success"
          timeout={5000}
          onDismiss={() => setRemoved(undefined)}
        />
      )}
      {superseded && (
        <ToastNotice
          title="A newer emoji edit took precedence."
          tone="info"
          timeout={5000}
          onDismiss={() => setSuperseded(false)}
        />
      )}
    </>
  );
}
