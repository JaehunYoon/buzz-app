// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import type { RelayEvent } from "../../features/relay/events";
import type { RelayData, RelaySnapshot } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import {
  createEmojiDirectory,
  type GuardedAddRecoverySnapshot,
} from "../../features/relay/emoji-directory";
import {
  CustomEmojiCreatorsService,
  type CustomEmojiCreatorProps,
} from "../../features/custom-emoji/creators";
import type { AttachmentUpload } from "../../features/relay/attachments";
import { pngChunks, walkGif } from "../../features/messages/image-metadata";
import { createRelaySession } from "../../features/relay/session";
import { UPLOAD_FAILURES, UploadError } from "../../features/relay/attachments";
import { PublishRejected } from "../../features/relay/outbox";
import { keypair, signed } from "../../features/relay/testing";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { PluginRuntime } from "../../plugins/runtime";
import { CustomEmojiSettings } from "./CustomEmojiSettings";

const viewer = keypair(),
  relayKey = keypair();
const origin = "https://relay.test";
const owners: { dispose(): void }[] = [];
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const owner of owners.splice(0)) owner.dispose();
});
/** One relay store shared across sessions so remounts prove persistence. */
function relayStore() {
  const stored: RelayEvent[] = [];
  const matches = (
    event: RelayEvent,
    filter: { kinds?: readonly number[]; authors?: readonly string[] },
  ) =>
    (!filter.kinds || filter.kinds.includes(event.kind)) &&
    (!filter.authors || filter.authors.includes(event.pubkey));
  const failures: Error[] = [];
  const readFailures: Error[] = [];
  let publicationGate: Promise<void> | undefined;
  return {
    stored,
    /** Queue a relay rejection for the next publish. */
    rejectNext(error: Error) {
      failures.push(error);
    },
    /** Queue a relay failure for the next kind-30030 read. */
    failNextRead(error: Error) {
      readFailures.push(error);
    },
    holdNextPublication(gate: Promise<void>) {
      publicationGate = gate;
    },
    connect(
      upload: AttachmentUpload | null = vi.fn(),
      kinds?: readonly number[],
      creators?: Parameters<typeof CustomEmojiSettings>[0]["creators"],
      modifyEmoji?: (emoji: RelaySession["emoji"]) => RelaySession["emoji"],
    ) {
      const owner = createRelaySession(
        {
          viewer: viewer.pubkey,
          relayAuthor: relayKey.pubkey,
          media: (url) => url,
          async query(filters) {
            const failure = filters.some((filter) =>
              filter.kinds?.includes(30030),
            )
              ? readFailures.shift()
              : undefined;
            if (failure) throw failure;
            return stored.filter((event) =>
              filters.some((filter) => matches(event, filter)),
            );
          },
          ...(upload ? { uploadAttachment: upload } : {}),
          writer: {
            ...(kinds ? { kinds } : {}),
            sign: async (template) => signed(viewer, template),
            async publish(event) {
              const gate = publicationGate;
              publicationGate = undefined;
              await gate;
              const failure = failures.shift();
              if (failure) throw failure;
              // NIP-33: the relay keeps only the latest set per coordinate.
              const old = stored.findIndex(
                (item) =>
                  item.kind === event.kind && item.pubkey === event.pubkey,
              );
              if (old >= 0) stored.splice(old, 1);
              stored.push(event);
            },
          },
        },
        { outboxStorage: { load: () => [], save() {} } },
      );
      owners.push(owner);
      const session = modifyEmoji
        ? { ...owner.session, emoji: modifyEmoji(owner.session.emoji) }
        : owner.session;
      let value: RelaySnapshot = {
        status: "ready",
        generation: 1,
        scope: `${origin}:${viewer.pubkey}`,
        viewer: viewer.pubkey,
        session,
      };
      const listeners = new Set<() => void>();
      const relay = {
        snapshot: () => value,
        subscribe(listener: () => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      } as unknown as RelayData;
      return Object.assign(
        render(
          <CustomEmojiSettings
            relay={relay}
            active={() => true}
            creators={creators}
          />,
          { wrapper: ToastProvider },
        ),
        {
          session,
          switchScope() {
            value = {
              ...value,
              scope: "https://other.test:viewer",
              generation: 2,
            };
            for (const listener of listeners) listener();
          },
        },
      );
    },
  };
}
const png = (name: string) => new File(["img"], name, { type: "image/png" });
const uploaded = (file: File) => ({
  name: file.name,
  url: `${origin}/media/${"a".repeat(64)}.png`,
  type: "image/png",
  size: file.size,
  sha256: "a".repeat(64),
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function creatorFixture() {
  let props: CustomEmojiCreatorProps | undefined;
  const entries = [
    {
      pluginId: "test.creator",
      revision: "test",
      id: "editor",
      key: "test.creator/editor",
      label: "Generate with AI",
      component(value: CustomEmojiCreatorProps) {
        props = value;
        return (
          <button type="button" onClick={value.cancel}>
            Cancel editor
          </button>
        );
      },
    },
  ];
  return {
    snapshot: () => entries,
    subscribe: () => () => {},
    props() {
      if (!props) throw new Error("Creator didn't mount");
      return props;
    },
  };
}

const previewPng = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const previewGif = Uint8Array.from(
  Buffer.from(
    "R0lGODlhAQABAIAAAAAAAP///yH/C05FVFNDQVBFMi4wAwEAAAAh+QQABQAAACwAAAAAAQABAAACAkQBADs=",
    "base64",
  ),
);
const saveButton = () => screen.getByRole("button", { name: "Save emoji" });

function guardedHost(
  initial: GuardedAddRecoverySnapshot = { status: "ready" },
) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const check =
    vi.fn<NonNullable<RelaySession["emoji"]["guardedEmojiEdits"]>["check"]>();
  const add =
    vi.fn<NonNullable<RelaySession["emoji"]["guardedEmojiEdits"]>["add"]>();
  return {
    add,
    check,
    replaceWithoutNotification(value: GuardedAddRecoverySnapshot) {
      snapshot = value;
    },
    update(value: GuardedAddRecoverySnapshot) {
      snapshot = value;
      for (const listener of listeners) listener();
    },
    modifyEmoji(emoji: RelaySession["emoji"]) {
      const localAdd = emoji.add;
      if (!localAdd) throw new Error("The fixture requires emoji authoring");
      add.mockImplementation((name, url) => localAdd(name, url));
      return {
        ...emoji,
        guardedEmojiEdits: {
          add,
          snapshot: () => snapshot,
          subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          check,
        },
      };
    },
  };
}

function boundedCatalog() {
  const own = emojiSet(viewer, ["existing"]);
  const pack = emojiSet(keypair(), ["community"]);
  const otherPack = (index: number): RelayEvent => ({
    ...pack,
    pubkey: index.toString(16).padStart(64, "0"),
  });
  // The directory receives already verified events and retains at most 500 authors.
  let events = [
    own,
    ...Array.from({ length: 499 }, (_, index) => otherPack(index + 1)),
  ];
  const directory = createEmojiDirectory(
    { read: async () => events },
    undefined,
    viewer.pubkey,
  );
  owners.push(directory);
  return {
    ...directory.queries,
    overflow: () => directory.accept([otherPack(500)]),
    acknowledge(shortcode: string, url: string) {
      const saved = signed(viewer, {
        kind: 30030,
        created_at: 2,
        content: "",
        tags: [...own.tags, ["emoji", shortcode, url]],
      });
      directory.accept([saved]);
      events = [saved];
      return shortcode;
    },
  };
}

async function stageGenerated(
  user: ReturnType<typeof userEvent.setup>,
  creator: ReturnType<typeof creatorFixture>,
  file: File,
) {
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = () => "blob:generated-preview";
      static revokeObjectURL = () => undefined;
    },
  );
  await user.click(screen.getByRole("button", { name: "Generate with AI" }));
  await screen.findByRole("dialog", { name: "Generate with AI" });
  await act(async () => expect(await creator.props().accept(file)).toBe(true));
  await screen.findByRole("textbox");
}

it("opens an external plugin creator and retires it when the plugin is disabled", async () => {
  const root = new Context();
  let signal: AbortSignal | undefined;
  const runtime = new PluginRuntime(root, async () => ({
    apply(ctx) {
      ctx.reflect.get("customEmojiCreators")?.register({
        id: "creator",
        label: "Create a sample emoji",
        component(props: CustomEmojiCreatorProps) {
          signal = props.signal;
          return (
            <button type="button" onClick={props.cancel}>
              Cancel sample
            </button>
          );
        },
      });
    },
  }));
  const service = new CustomEmojiCreatorsService(root);
  relayStore().connect(vi.fn(), undefined, service);
  const user = userEvent.setup();
  try {
    expect(
      screen.queryByRole("button", { name: "Create a sample emoji" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Upload image")).toBeEnabled();
    runtime.reconcile([
      {
        manifest: {
          id: "example.creator",
          name: "Sample creator",
          apiVersion: 1,
        },
        source: "external",
        enabled: true,
        revision: "installed",
        previous: null,
        reloadable: false,
        error: null,
      },
    ]);
    await user.click(
      await screen.findByRole("button", { name: "Create a sample emoji" }),
    );
    await screen.findByRole("dialog", { name: "Create a sample emoji" });
    expect(signal?.aborted).toBe(false);
    act(() => runtime.reconcile([]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(signal?.aborted).toBe(true);
    expect(
      screen.queryByRole("button", { name: "Create a sample emoji" }),
    ).not.toBeInTheDocument();
  } finally {
    await runtime.dispose();
  }
});

it("accepts creator files into local preview and blocks generated save without a guard", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  const creator = creatorFixture();
  const upload = vi.fn(async (file: File) => uploaded(file));
  const create = vi.fn(() => "blob:exact-preview");
  const revoke = vi.fn();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = create;
      static revokeObjectURL = revoke;
    },
  );
  store.connect(upload, undefined, creator);
  await user.click(screen.getByRole("button", { name: "Generate with AI" }));
  await screen.findByRole("dialog", { name: "Generate with AI" });
  const { accept, signal } = creator.props();
  const invalid = Object.assign(png("invalid.png"), {
    arrayBuffer: async () => new ArrayBuffer(3),
  });
  await act(async () => expect(await accept(invalid)).toBe(false));
  expect(screen.getByRole("dialog")).toBeVisible();
  expect(create).not.toHaveBeenCalled();
  const valid = Object.assign(
    new File([previewPng], "made.png", { type: "image/png" }),
    {
      arrayBuffer: async () => previewPng.buffer,
    },
  );
  await act(async () => {
    const results = await Promise.all([accept(valid), accept(valid)]);
    expect(results).toEqual([true, false]);
  });
  expect(signal.aborted).toBe(true);
  const name = screen.getByRole("textbox");
  await waitFor(() => expect(name).toHaveFocus());
  expect(name).toHaveValue("made");
  expect(
    screen.getByRole("img", { name: "Selected custom emoji preview" }),
  ).toHaveAttribute("src", "blob:exact-preview");
  expect(create).toHaveBeenCalledExactlyOnceWith(valid);
  expect(screen.getByRole("button", { name: "Save emoji" })).toBeDisabled();
  await user.keyboard("{Enter}");
  expect(upload).not.toHaveBeenCalled();
  expect(store.stored).toEqual([]);
  await user.click(screen.getByRole("button", { name: "Clear" }));
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:exact-preview");
});

it("uses one explicit click to save the submitted name and sanitized GIF, then opens My emojis", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  const creator = creatorFixture();
  const host = guardedHost();
  const started = deferred<File>();
  const reply = deferred<void>();
  const upload = vi.fn(async (file: File) => {
    started.resolve(file);
    await reply.promise;
    return { ...uploaded(file), type: file.type };
  });
  store.stored.push(emojiSet(viewer, ["twirl"]));
  const view = store.connect(upload, undefined, creator, host.modifyEmoji);
  await act(() => view.session.emoji.ensure());
  const frameOffset = previewGif.indexOf(0xf9) - 1;
  const frame = previewGif.slice(frameOffset, -1);
  const file = new File(
    [
      previewGif.slice(0, frameOffset),
      frame,
      new Uint8Array([0x21, 0xfe, 1, 65, 0]),
      frame,
      new Uint8Array([0x3b]),
    ],
    "twirl.gif",
    { type: "image/gif" },
  );
  await stageGenerated(user, creator, file);
  const name = screen.getByRole("textbox");
  expect(saveButton()).toBeDisabled();
  expect(
    screen.getByText(
      "You already have an emoji with this name. Choose another name.",
    ),
  ).toBeVisible();
  await user.clear(name);
  await user.type(name, " :Swirl: ");
  await user.keyboard("{Enter}");
  expect(upload).not.toHaveBeenCalled();
  const save = saveButton();
  act(() => {
    save.click();
    save.click();
  });
  try {
    const prepared = await started.promise;
    expect(name).toBeDisabled();
    expect(host.add).not.toHaveBeenCalled();
    const bytes = new Uint8Array(await prepared.arrayBuffer());
    expect(bytes).toEqual(
      Uint8Array.from([
        ...previewGif.slice(0, frameOffset),
        ...frame,
        ...frame,
        0x3b,
      ]),
    );
    const frames: Uint8Array[] = [];
    walkGif(bytes, (block, frame) => {
      if (frame) frames.push(block);
    });
    expect(frames).toHaveLength(2);
  } finally {
    reply.resolve();
  }
  await screen.findByText("Added :swirl:");
  expect(upload).toHaveBeenCalledTimes(1);
  expect(host.add).toHaveBeenCalledExactlyOnceWith(
    "swirl",
    expect.stringContaining("/media/"),
  );
  expect(screen.getByRole("tab", { name: "My emojis (2)" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.getByRole("group", { name: "My emojis" })).toHaveFocus();
  expect(screen.getByRole("img", { name: ":swirl:" })).toBeVisible();
});

it("keeps the PNG and reuses its cleaned upload receipt on a safe rename after rejection", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  const creator = creatorFixture();
  const host = guardedHost();
  const upload = vi.fn(async (file: File) => uploaded(file));
  store.connect(upload, undefined, creator, host.modifyEmoji);
  const privateTextChunk = new Uint8Array([
    0, 0, 0, 4, 116, 69, 88, 116, 65, 0, 88, 88, 0, 0, 0, 0,
  ]);
  await stageGenerated(
    user,
    creator,
    new File(
      [previewPng.slice(0, 33), privateTextChunk, previewPng.slice(33)],
      "made.png",
      { type: "image/png" },
    ),
  );
  host.add.mockRejectedValueOnce(new Error("Failed to add emoji."));
  await user.click(saveButton());
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Failed to add emoji.",
  );
  expect(
    screen.getByRole("img", { name: "Selected custom emoji preview" }),
  ).toBeVisible();
  const prepared = upload.mock.calls[0]?.[0];
  if (!prepared) throw new Error("Expected the explicit save to upload");
  const chunks = pngChunks(new Uint8Array(await prepared.arrayBuffer()));
  expect(chunks.map((chunk) => chunk.kind)).toEqual(["IHDR", "IDAT", "IEND"]);
  const name = screen.getByRole("textbox");
  await user.clear(name);
  await user.type(name, "saved");
  await user.click(saveButton());
  await screen.findByText("Added :saved:");
  expect(upload).toHaveBeenCalledTimes(1);
  expect(host.add.mock.calls).toEqual([
    ["made", uploaded(prepared).url],
    ["saved", uploaded(prepared).url],
  ]);
});

it("retains the draft and reports an uncertain upload separately from publication", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  const creator = creatorFixture();
  const host = guardedHost();
  const upload = vi
    .fn(async (file: File) => uploaded(file))
    .mockRejectedValueOnce(new Error("connection lost"));
  store.connect(upload, undefined, creator, host.modifyEmoji);
  await stageGenerated(
    user,
    creator,
    new File([previewPng], "made.png", { type: "image/png" }),
  );
  await user.click(saveButton());
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The image upload could not be confirmed.",
  );
  expect(host.add).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Check save" })).toBeNull();
  expect(screen.getByRole("textbox")).toHaveValue("made");
});

it("aborts an upload on scope change and discards a late receipt without adding", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  const creator = creatorFixture();
  const host = guardedHost();
  const started = deferred<AbortSignal>();
  const reply = deferred<void>();
  const upload = vi.fn(async (file: File, signal: AbortSignal) => {
    started.resolve(signal);
    await reply.promise;
    return uploaded(file);
  });
  const view = store.connect(upload, undefined, creator, host.modifyEmoji);
  await stageGenerated(
    user,
    creator,
    new File([previewPng], "made.png", { type: "image/png" }),
  );
  await user.click(saveButton());
  try {
    const signal = await started.promise;
    act(() => view.switchScope());
    expect(signal.aborted).toBe(true);
  } finally {
    await act(async () => reply.resolve());
  }
  expect(host.add).not.toHaveBeenCalled();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("restores a publication hold from the host and only checks it on explicit request", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  const creator = creatorFixture();
  const host = guardedHost({ status: "unconfirmed", shortcode: "earlier" });
  const upload = vi.fn(async (file: File) => uploaded(file));
  store.connect(upload, undefined, creator, host.modifyEmoji);
  expect(
    await screen.findByText(/couldn’t confirm that :earlier: was added/),
  ).toBeVisible();
  expect(host.check).not.toHaveBeenCalled();
  await stageGenerated(
    user,
    creator,
    new File([previewPng], "made.png", { type: "image/png" }),
  );
  expect(saveButton()).toBeDisabled();
  host.check.mockResolvedValueOnce("unconfirmed");
  await user.click(screen.getByRole("button", { name: "Check save" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The save is still unconfirmed.",
  );
  expect(saveButton()).toBeDisabled();
  host.check.mockImplementationOnce(async () => {
    host.update({ status: "ready" });
    return "confirmed";
  });
  await user.click(screen.getByRole("button", { name: "Check save" }));
  await screen.findByText("Added :earlier:");
  expect(host.check).toHaveBeenCalledTimes(2);
  expect(host.add).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
  expect(screen.getByRole("textbox")).toHaveValue("made");
  expect(saveButton()).toBeEnabled();
});

it.each(["matching", "renamed", "different receipt", "superseded"] as const)(
  "reconciles a lost generated Save reply with a %s draft",
  async (draft) => {
    const user = userEvent.setup();
    const store = relayStore();
    const creator = creatorFixture();
    const host = guardedHost();
    const upload = vi.fn(async (file: File) => uploaded(file));
    const view = store.connect(upload, undefined, creator, host.modifyEmoji);
    await stageGenerated(
      user,
      creator,
      new File([previewPng], "made.png", { type: "image/png" }),
    );
    host.add.mockImplementationOnce(async (name, url) => {
      store.stored.push(
        signed(viewer, {
          kind: 30030,
          created_at: 1,
          content: "",
          tags: [
            ["d", "buzz:custom-emoji"],
            [
              "emoji",
              name,
              draft === "different receipt" || draft === "superseded"
                ? `${origin}/media/other.png`
                : url,
            ],
          ],
        }),
      );
      host.update({
        status: "unconfirmed",
        shortcode: name,
        intentId: "original",
      });
      throw Object.assign(new Error("Save reply lost"), {
        code: "emoji_add_unconfirmed",
      });
    });
    await user.click(saveButton());
    const check = await screen.findByRole("button", { name: "Check save" });
    const nameInput = screen.getByRole("textbox");
    await waitFor(() => expect(nameInput).toBeEnabled());

    const checkStarted = deferred<void>();
    const finishCheck = deferred<void>();
    host.check.mockImplementationOnce(async () => {
      checkStarted.resolve();
      await finishCheck.promise;
      await view.session.emoji.refresh();
      host.update({ status: "ready" });
      return draft === "superseded" ? "superseded" : "confirmed";
    });
    await user.click(check);
    try {
      await checkStarted.promise;
      if (draft === "renamed") {
        await user.clear(nameInput);
        await user.type(nameInput, "edited");
      }
    } finally {
      finishCheck.resolve();
    }

    if (draft === "superseded") {
      await screen.findByText("A newer emoji edit took precedence.");
      expect(screen.queryByText("Added :made:")).toBeNull();
    } else {
      await screen.findByText("Added :made:");
    }
    if (draft === "matching") {
      expect(
        screen.getByRole("tab", { name: "My emojis (1)" }),
      ).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("group", { name: "My emojis" })).toHaveFocus();
      expect(screen.getByRole("img", { name: ":made:" })).toBeVisible();
      await user.click(screen.getByRole("tab", { name: "Add emoji" }));
      expect(screen.queryByRole("textbox")).toBeNull();
    } else {
      expect(screen.getByRole("tab", { name: "Add emoji" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(nameInput).toHaveValue(draft === "renamed" ? "edited" : "made");
      expect(
        screen.getByRole("img", { name: "Selected custom emoji preview" }),
      ).toBeVisible();
    }
    expect(host.check).toHaveBeenCalledTimes(1);
    expect(host.check).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      "original",
    );
    expect(host.add).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
  },
);

it.each(["removal", "newer save"] as const)(
  "binds a stale Check save to its rendered intent when replaced by a %s",
  async (change) => {
    const user = userEvent.setup();
    const store = relayStore();
    const creator = creatorFixture();
    const host = guardedHost();
    const upload = vi.fn(async (file: File) => uploaded(file));
    const view = store.connect(upload, undefined, creator, host.modifyEmoji);
    const original = {
      status: "unconfirmed",
      shortcode: "made",
      intentId: "original",
    } as const;
    const replacement = {
      ...original,
      intentId: "replacement",
      ...(change === "removal" ? { operation: "remove" as const } : {}),
    };
    await stageGenerated(
      user,
      creator,
      new File([previewPng], "made.png", { type: "image/png" }),
    );
    host.add.mockImplementationOnce(async () => {
      host.update(original);
      throw Object.assign(new Error("Save reply lost"), {
        code: "emoji_add_unconfirmed",
      });
    });
    await user.click(saveButton());
    const staleButton = await screen.findByRole("button", {
      name: "Check save",
    });
    await waitFor(() => expect(screen.getByRole("textbox")).toBeEnabled());
    host.check.mockImplementation(async (_signal, expectedId) => {
      if (expectedId === original.intentId) {
        host.update(replacement);
        return "unconfirmed";
      }
      if (change === "newer save") {
        const url = host.add.mock.calls[0]?.[1];
        if (!url) throw new Error("Expected the original upload receipt");
        store.stored.push(
          signed(viewer, {
            kind: 30030,
            created_at: 2,
            content: "",
            tags: [
              ["d", "buzz:custom-emoji"],
              ["emoji", "made", url],
            ],
          }),
        );
        await view.session.emoji.refresh();
      }
      host.update({ status: "ready" });
      return "confirmed";
    });

    // Another tab changed the hold before this tab received the notification.
    act(() => {
      host.replaceWithoutNotification(replacement);
      staleButton.click();
    });
    const checkLabel = change === "removal" ? "Check removal" : "Check save";
    const currentButton = await screen.findByRole("button", {
      name: checkLabel,
    });
    await waitFor(() => expect(currentButton).toBeEnabled());
    expect(host.check).toHaveBeenCalledExactlyOnceWith(
      expect.any(AbortSignal),
      original.intentId,
    );
    expect(screen.queryByText(/^(Added|Removed) :made:$/)).toBeNull();
    expect(screen.queryByText(/is still unconfirmed/)).toBeNull();

    await user.click(currentButton);
    const result = change === "removal" ? "Removed :made:" : "Added :made:";
    expect(await screen.findByText(result)).toBeVisible();
    expect(host.check).toHaveBeenNthCalledWith(
      2,
      expect.any(AbortSignal),
      replacement.intentId,
    );
    expect(screen.getByRole("tab", { name: "Add emoji" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("textbox")).toHaveValue("made");
    expect(host.add).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
  },
);

it("saves at the 500-set page limit while preventing an upload for a known duplicate", async () => {
  const user = userEvent.setup();
  const creator = creatorFixture();
  const host = guardedHost();
  const catalog = boundedCatalog();
  const upload = vi.fn(async (file: File) => uploaded(file));
  relayStore().connect(upload, undefined, creator, (emoji) => ({
    ...host.modifyEmoji(emoji),
    ...catalog,
  }));
  host.add.mockImplementation(async (name, url) =>
    catalog.acknowledge(name, url),
  );
  await act(() => catalog.ensure());
  expect(catalog.snapshot()).toMatchObject({
    status: "ready",
    error: expect.stringContaining("500-set read limit"),
  });
  await stageGenerated(
    user,
    creator,
    new File([previewPng], "existing.png", { type: "image/png" }),
  );
  expect(saveButton()).toBeDisabled();
  await user.click(saveButton());
  expect(upload).not.toHaveBeenCalled();

  const name = screen.getByRole("textbox");
  await user.clear(name);
  await user.type(name, "fresh");
  await user.click(saveButton());
  await screen.findByText("Added :fresh:");
  expect(screen.getByRole("tab", { name: "My emojis (2)" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.getByRole("img", { name: ":fresh:" })).toBeVisible();
  expect(upload).toHaveBeenCalledTimes(1);
});

it.each(["before Save", "during Save", "during Check"] as const)(
  "keeps an acknowledged generated image available when the projection overflows %s",
  async (when) => {
    const user = userEvent.setup();
    const creator = creatorFixture();
    const host = guardedHost();
    const catalog = boundedCatalog();
    const upload = vi.fn(async (file: File) => {
      if (when === "during Save") catalog.overflow();
      return uploaded(file);
    });
    relayStore().connect(upload, undefined, creator, (emoji) => ({
      ...host.modifyEmoji(emoji),
      ...catalog,
    }));
    host.add.mockImplementationOnce(async (name, url) => {
      if (when === "during Check") {
        host.check.mockImplementationOnce(async () => {
          catalog.overflow();
          catalog.acknowledge(name, url);
          host.update({ status: "ready" });
          return "confirmed";
        });
        host.update({ status: "unconfirmed", shortcode: name });
        throw Object.assign(new Error("Save reply lost"), {
          code: "emoji_add_unconfirmed",
        });
      }
      return catalog.acknowledge(name, url);
    });
    await act(() => catalog.ensure());
    if (when === "before Save") act(() => catalog.overflow());
    await stageGenerated(
      user,
      creator,
      new File([previewPng], "made.png", { type: "image/png" }),
    );
    expect(saveButton()).toBeEnabled();
    await user.click(saveButton());
    if (when === "during Check") {
      await user.click(
        await screen.findByRole("button", { name: "Check save" }),
      );
    }

    expect(await screen.findByText("Added :made:")).toBeVisible();
    expect(
      screen.getByText("My emojis can’t show this save right now."),
    ).toBeVisible();
    expect(catalog.snapshot()).toMatchObject({
      status: "error",
      mine: [],
      error: expect.stringContaining("budget"),
    });
    expect(screen.getByRole("tab", { name: "Add emoji" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const name = screen.getByRole("textbox");
    expect(name).toHaveValue("made");
    expect(
      screen.getByRole("img", { name: "Selected custom emoji preview" }),
    ).toBeVisible();
    expect(saveButton()).toBeDisabled();
    expect(host.add).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("tab", { name: "My emojis" }));
    await user.click(screen.getByRole("button", { name: "Retry emoji" }));
    expect(await screen.findByRole("img", { name: ":made:" })).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Add emoji" }));
    const restoredName = screen.getByRole("textbox");
    expect(restoredName).toHaveValue("made");
    await user.clear(restoredName);
    await user.type(restoredName, "fresh");
    expect(saveButton()).toBeEnabled();
    host.add.mockImplementationOnce(async (name, url) =>
      catalog.acknowledge(name, url),
    );
    await user.click(saveButton());
    await screen.findByText("Added :fresh:");
    expect(host.add).toHaveBeenCalledTimes(2);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(host.check).toHaveBeenCalledTimes(when === "during Check" ? 1 : 0);
  },
);

it("checks an unconfirmed removal without clearing a generated draft with that name", async () => {
  const user = userEvent.setup();
  const creator = creatorFixture();
  const pending = {
    status: "unconfirmed",
    shortcode: "made",
    operation: "remove",
  } as const;
  const host = guardedHost(pending);
  const upload = vi.fn(async (file: File) => uploaded(file));
  relayStore().connect(upload, undefined, creator, host.modifyEmoji);
  await stageGenerated(
    user,
    creator,
    new File([previewPng], "made.png", { type: "image/png" }),
  );
  expect(
    screen.getByText(/couldn’t confirm that :made: was removed/),
  ).toBeVisible();
  expect(saveButton()).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Check save" })).toBeNull();
  host.check.mockResolvedValueOnce("unconfirmed");
  await user.click(screen.getByRole("button", { name: "Check removal" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The removal is still unconfirmed.",
  );
  host.check.mockImplementationOnce(async () => {
    host.update({ status: "ready" });
    return "confirmed";
  });
  await user.click(screen.getByRole("button", { name: "Check removal" }));
  expect(await screen.findByText("Removed :made:")).toBeVisible();
  expect(screen.getByRole("textbox")).toHaveValue("made");
  expect(saveButton()).toBeEnabled();
  expect(upload).not.toHaveBeenCalled();
  expect(host.add).not.toHaveBeenCalled();
});

it("keeps a native draft on cancel and retires late creator results on scope change", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  const creator = creatorFixture();
  const upload = vi.fn(async (file: File) => uploaded(file));
  const view = store.connect(upload, undefined, creator);
  await user.upload(screen.getByLabelText("Upload image"), png("native.png"));
  const name = await screen.findByRole("textbox");
  await user.clear(name);
  await user.type(name, "my_draft");
  const trigger = screen.getByRole("button", { name: "Generate with AI" });
  await user.click(trigger);
  expect(
    screen.getByRole("dialog", { name: "Replace selected image?" }),
  ).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Continue" }));
  const first = creator.props();
  await user.click(screen.getByRole("button", { name: "Cancel editor" }));
  expect(first.signal.aborted).toBe(true);
  expect(name).toHaveValue("my_draft");
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(screen.getByRole("button", { name: "Save emoji" })).toBeEnabled();
  await user.click(trigger);
  await user.click(screen.getByRole("button", { name: "Continue" }));
  const next = creator.props();
  const loading = deferred<ArrayBuffer>();
  const pending = Object.assign(
    new File([previewPng], "late.png", { type: "image/png" }),
    {
      arrayBuffer: () => loading.promise,
    },
  );
  const result = next.accept(pending);
  act(() => view.switchScope());
  expect(next.signal.aborted).toBe(true);
  loading.resolve(previewPng.buffer);
  expect(await result).toBe(false);
  expect(
    screen.queryByRole("img", { name: "Selected custom emoji preview" }),
  ).not.toBeInTheDocument();
  expect(upload).toHaveBeenCalledTimes(1);
  expect(store.stored).toEqual([]);
});

it("uploads, suggests a name, saves to the viewer's set and survives a reload", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  const upload = vi.fn(async (file: File) => uploaded(file));
  const view = store.connect(upload);
  expect(screen.getByRole("tab", { name: "Add emoji" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Save emoji" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Clear" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("img", { name: "Selected custom emoji preview" }),
  ).not.toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: "My emojis" }));
  expect(await screen.findByText("No emojis yet")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Add emoji" }));
  expect(screen.getByRole("tab", { name: "Add emoji" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.getByRole("button", { name: "Upload image" })).toHaveFocus();
  await user.upload(
    screen.getByLabelText("Upload image"),
    png("Party Parrot.png"),
  );
  expect(
    await screen.findByRole("img", { name: "Selected custom emoji preview" }),
  ).toHaveAttribute("src", `${origin}/media/${"a".repeat(64)}.png`);
  expect(screen.getByRole("textbox")).toHaveValue("party_parrot");
  expect(
    screen.getByRole("button", { name: "Choose different image" }),
  ).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Save emoji" }));
  expect(await screen.findByText("Added :party_parrot:")).toBeVisible();
  expect(screen.getByText("My emojis (1)")).toBeVisible();
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Upload image" })).toHaveFocus();
  await user.click(screen.getByRole("tab", { name: "My emojis (1)" }));
  expect(screen.getByRole("img", { name: ":party_parrot:" })).toBeVisible();
  expect(store.stored[0]?.tags).toEqual([
    ["d", "buzz:custom-emoji"],
    ["emoji", "party_parrot", `${origin}/media/${"a".repeat(64)}.png`],
  ]);
  view.unmount();
  store.connect(upload);
  expect(await screen.findByText("My emojis (1)")).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "My emojis (1)" }));
  expect(screen.getByRole("img", { name: ":party_parrot:" })).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Add emoji" }));
  await user.upload(screen.getByLabelText("Upload image"), png("other.png"));
  await screen.findByRole("textbox");
  await user.clear(screen.getByRole("textbox"));
  await user.type(screen.getByRole("textbox"), "party_parrot");
  expect(
    await screen.findByText(
      "You already have :party_parrot: — saving will replace its image.",
    ),
  ).toBeVisible();
});

it("preserves drafts across tabs and name edits during replacement, then returns focus after Clear", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  const pending = deferred<ReturnType<typeof uploaded>>();
  const upload = vi
    .fn()
    .mockImplementationOnce(async (file: File) => uploaded(file))
    .mockImplementationOnce(() => pending.promise);
  store.connect(upload);
  await user.upload(screen.getByLabelText("Upload image"), png("first.png"));
  await screen.findByRole("textbox");
  await user.clear(screen.getByRole("textbox"));
  await user.type(screen.getByRole("textbox"), "custom_name");
  await user.click(screen.getByRole("tab", { name: "My emojis" }));
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: "Add emoji" }));
  expect(screen.getByRole("textbox")).toHaveValue("custom_name");
  await user.upload(
    screen.getByLabelText("Upload image"),
    png("replacement.png"),
  );
  try {
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    await user.type(screen.getByRole("textbox"), "_edited");
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save emoji" })).toBeDisabled();
  } finally {
    pending.resolve(uploaded(png("replacement.png")));
  }
  const clear = screen.getByRole("button", { name: "Clear" });
  await waitFor(() => expect(clear).toBeEnabled());
  expect(screen.getByRole("textbox")).toHaveValue("custom_name_edited");
  await user.click(clear);
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("img", { name: "Selected custom emoji preview" }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Upload image" })).toHaveFocus();
});

it("keeps upload focus when the setup card becomes the selected-image editor", async () => {
  const user = userEvent.setup();
  const pending = deferred<ReturnType<typeof uploaded>>();
  const upload = vi.fn(() => pending.promise);
  relayStore().connect(upload);
  await user.upload(screen.getByLabelText("Upload image"), png("wave.png"));
  try {
    await waitFor(() => expect(upload).toHaveBeenCalledOnce());
    const button = screen.getByRole("button", { name: "Uploading…" });
    button.focus();
    expect(button).toHaveFocus();
    expect(
      screen.getByRole("heading", { name: "Upload an image" }),
    ).toBeVisible();
  } finally {
    pending.resolve(uploaded(png("wave.png")));
  }
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Choose different image" }),
    ).toHaveFocus(),
  );
  expect(screen.queryByRole("heading", { name: "Upload an image" })).toBeNull();
  expect(screen.getByRole("textbox")).toHaveValue("wave");
});

it("keeps initial upload controls minimal and completes an upload across tab switches", async () => {
  const user = userEvent.setup();
  const pending = deferred<ReturnType<typeof uploaded>>();
  const upload = vi.fn(() => pending.promise);
  relayStore().connect(upload);
  await user.upload(screen.getByLabelText("Upload image"), png("wave.png"));
  try {
    await waitFor(() => expect(upload).toHaveBeenCalledOnce());
    expect(screen.getByRole("button", { name: "Uploading…" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Clear" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "My emojis" }));
  } finally {
    pending.resolve(uploaded(png("wave.png")));
  }
  await user.click(screen.getByRole("tab", { name: "Add emoji" }));
  expect(await screen.findByRole("textbox")).toHaveValue("wave");
  expect(screen.getByRole("button", { name: "Save emoji" })).toBeEnabled();
});

it("shows reference copy for invalid names, non-images and upload failures", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  const upload = vi
    .fn<(file: File) => Promise<ReturnType<typeof uploaded>>>()
    .mockRejectedValueOnce(new UploadError("rejected"))
    .mockImplementationOnce(async (file) => ({
      ...uploaded(file),
      type: "application/pdf",
    }))
    .mockImplementation(async (file) => uploaded(file));
  store.connect(upload);
  await user.upload(screen.getByLabelText("Upload image"), png("one.png"));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The server could not accept this file. Its format or metadata may not be supported.",
  );
  await user.upload(screen.getByLabelText("Upload image"), png("two.png"));
  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Choose an image file for custom emoji.",
    ),
  );
  expect(
    screen.queryByRole("img", { name: "Selected custom emoji preview" }),
  ).toBeNull();
  await user.upload(screen.getByLabelText("Upload image"), png("three.png"));
  await screen.findByRole("img", { name: "Selected custom emoji preview" });
  await user.clear(screen.getByRole("textbox"));
  await user.type(screen.getByRole("textbox"), "bad name");
  expect(
    screen.getByText("Use only letters, numbers, hyphen, or underscore."),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Save emoji" })).toBeDisabled();
  expect(store.stored).toEqual([]);
});

it("shows the failed save, keeps the draft and saves on retry", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  store.connect(vi.fn(async (file: File) => uploaded(file)));
  await user.upload(screen.getByLabelText("Upload image"), png("wave.png"));
  await screen.findByRole("img", { name: "Selected custom emoji preview" });
  store.rejectNext(new PublishRejected("blocked: no"));
  const save = screen.getByRole("button", { name: "Save emoji" });
  await user.click(save);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Failed to add emoji.",
  );
  expect(save).toBeEnabled();
  expect(screen.getByRole("textbox")).toHaveValue("wave");
  expect(store.stored).toEqual([]);
  const reply = deferred<void>();
  store.holdNextPublication(reply.promise);
  await user.click(save);
  // Some browsers blur the submit button when the pending save disables it.
  document.body.tabIndex = -1;
  document.body.focus();
  document.body.removeAttribute("tabindex");
  expect(document.body).toHaveFocus();
  reply.resolve();
  expect(await screen.findByText("Added :wave:")).toBeVisible();
  expect(screen.getByRole("button", { name: "Upload image" })).toHaveFocus();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(store.stored[0]?.tags).toContainEqual([
    "emoji",
    "wave",
    `${origin}/media/${"a".repeat(64)}.png`,
  ]);
});

it("shows the viewer's emoji but hides authoring without upload or kind-30030 writing", async () => {
  const store = relayStore();
  store.stored.push(
    signed(viewer, {
      kind: 30030,
      created_at: 1,
      content: "",
      tags: [
        ["d", "buzz:custom-emoji"],
        ["emoji", "mine", `${origin}/media/mine.png`],
      ],
    }),
  );
  const settled = async () => {
    expect(await screen.findByText("My emojis (1)")).toBeVisible();
    expect(screen.getByRole("img", { name: ":mine:" })).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("tab", { name: "Add emoji" })).toBeNull();
  };
  const view = store.connect(vi.fn(), [9]);
  await settled();
  expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
  expect(screen.queryByText("Add emoji")).toBeNull();
  expect(screen.queryByText(UPLOAD_FAILURES.unavailable)).toBeNull();
  view.unmount();
  store.connect(null);
  await settled();
  expect(screen.queryByLabelText("Upload image")).toBeNull();
  expect(screen.queryByText(UPLOAD_FAILURES.unavailable)).toBeNull();
});

it("shows an informational empty state when emoji authoring is unavailable", async () => {
  relayStore().connect(null);
  expect(
    await screen.findByRole("heading", { name: "No emojis yet" }),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Add emoji" })).toBeNull();
  expect(screen.queryByRole("tab", { name: "Add emoji" })).toBeNull();
});

function emojiSet(key = viewer, names = ["mine"]) {
  return signed(key, {
    kind: 30030,
    created_at: 1,
    content: "",
    tags: [
      ["d", "buzz:custom-emoji"],
      ...names.map((name) => ["emoji", name, `${origin}/media/${name}.png`]),
    ],
  });
}
it("removes owned emoji without an uploader, preserves other sets and stays removed after reload", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  const other = emojiSet(keypair(), ["community"]);
  store.stored.push(emojiSet(), other);
  const view = store.connect(null);
  const remove = await screen.findByRole("button", { name: "Remove :mine:" });
  await user.click(remove);
  expect(await screen.findByText("Removed :mine:")).toBeVisible();
  expect(screen.getByRole("heading", { name: "No emojis yet" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Remove :mine:" })).toBeNull();
  expect(store.stored).toContainEqual(other);
  expect(store.stored.find((e) => e.pubkey === viewer.pubkey)?.tags).toEqual([
    ["d", "buzz:custom-emoji"],
  ]);
  view.unmount();
  store.connect(null);
  expect(
    await screen.findByRole("heading", { name: "No emojis yet" }),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
});
it("disables removal while pending, keeps rejected emoji and permits retry", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  store.stored.push(emojiSet(viewer, ["mine", "keep"]));
  store.connect(null);
  const gate = deferred<void>();
  store.holdNextPublication(gate.promise);
  store.rejectNext(new PublishRejected("blocked: no"));
  const remove = await screen.findByRole("button", { name: "Remove :mine:" });
  await user.click(remove);
  try {
    await waitFor(() => expect(remove).toHaveAttribute("aria-busy", "true"));
    expect(remove).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Remove :keep:" }),
    ).toBeDisabled();
  } finally {
    gate.resolve();
  }
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Failed to remove emoji.",
  );
  expect(screen.getByRole("img", { name: ":mine:" })).toBeVisible();
  expect(remove).toBeEnabled();
  await user.click(remove);
  expect(await screen.findByText("Removed :mine:")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("img", { name: ":keep:" })).toBeVisible();
});
it("keeps a loaded collection listed beside a failed refresh until Retry recovers it", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  store.stored.push(emojiSet(keypair(), ["party_bee", "wave"]));
  const view = store.connect(null);
  await user.click(
    await screen.findByRole("tab", { name: "Community emoji (2)" }),
  );
  store.failNextRead(new Error("relay offline"));
  await act(() => view.session.emoji.refresh());
  expect(screen.getByRole("alert")).toHaveTextContent("relay offline");
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  await user.click(screen.getByRole("button", { name: "Retry emoji" }));
  // ensure() returns the retry's read while it is pending.
  await act(() => view.session.emoji.ensure());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
});
it("searches the read-only community collection, clears the query and handles no matches", async () => {
  const user = userEvent.setup();
  const store = relayStore();
  store.stored.push(
    emojiSet(),
    emojiSet(keypair(), ["party_bee", "wave", "mine"]),
  );
  store.connect(null);
  await user.click(
    await screen.findByRole("tab", { name: "Community emoji (2)" }),
  );
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
  const search = screen.getByRole("searchbox", { name: "Search" });
  await user.type(search, " :PARTY: ");
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByRole("img", { name: ":party_bee:" })).toBeVisible();
  await user.clear(search);
  await user.type(search, "unmatched");
  expect(screen.getByRole("heading", { name: "No results" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Clear search" }));
  expect(search).toHaveValue("");
  expect(search).toHaveFocus();
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(store.stored).toHaveLength(2);
});
