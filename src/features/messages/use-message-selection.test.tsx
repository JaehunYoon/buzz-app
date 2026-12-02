// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useEffect, useRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelMessage } from "../relay/contracts";
import { createRelaySession, type RelaySession } from "../relay/session";
import { keypair, metadata, roster, signed } from "../relay/testing";
import { MessageManagement } from "./MessageManagement";
import { MessageEditScope, useMessageEditScope } from "./MessageEditScope";
import { captureSelectedQuote, quoteSelection } from "./selection-quote";
import { moveMessageSelection, selectNewestMessage } from "./message-selection";
import {
  MessageSelection,
  useMessageSelection,
  type MessageSelectionOptions,
} from "./use-message-selection";

afterEach(cleanup);

const message = (id: string, createdAt: number, createdAtMs?: number) =>
  ({ id, createdAt, createdAtMs }) as ChannelMessage;

function List({
  rows,
  session = {} as RelaySession,
  conversationId = "room",
}: {
  rows: readonly ChannelMessage[];
  session?: RelaySession;
  conversationId?: string;
}) {
  const list = useRef<HTMLElement>(null);
  useMessageSelection(list, rows, session, conversationId);
  return (
    <section ref={list} aria-label="Messages">
      {rows.map((row) => (
        <div key={row.id} data-message-id={row.id}>
          <div data-layout="timeline">{row.id}</div>
        </div>
      ))}
    </section>
  );
}

function newestSelected(rows: readonly ChannelMessage[]) {
  const { getByRole } = render(<List rows={rows} />, { reactStrictMode: true });
  expect(selectNewestMessage(getByRole("region", { name: "Messages" }))).toBe(
    true,
  );
  return document.activeElement?.closest<HTMLElement>("[data-message-id]")
    ?.dataset.messageId;
}

it("selects the latest message of a same-second burst by send ms, then id", () => {
  expect(
    newestSelected([message("z", 100, 100_100), message("a", 100, 100_200)]),
  ).toBe("a");
  cleanup();
  expect(newestSelected([message("a", 100), message("b", 100)])).toBe("b");
});

it("keeps a managed quote through outbox settlement but rejects conversation and session replacement", async () => {
  const viewer = keypair(),
    relay = keypair();
  const events = [
    metadata(relay, "room", "Room"),
    roster(relay, "room", [viewer.pubkey]),
  ];
  let accept!: () => void;
  const publication = new Promise<void>((resolve) => {
    accept = resolve;
  });
  const publish = vi.fn(() => publication);
  const createOwner = () =>
    createRelaySession(
      {
        viewer: viewer.pubkey,
        relayAuthor: relay.pubkey,
        scope: "https://quote.test",
        media: () => undefined,
        query: async (filters) =>
          events.filter((event) =>
            filters.some((filter) => filter.kinds?.includes(event.kind)),
          ),
        writer: {
          kinds: [9],
          sign: async (template) => signed(viewer, template),
          publish,
        },
      },
      { outboxStorage: { load: () => [], save() {} } },
    );
  const first = createOwner(),
    replacement = createOwner();
  const insertQuote = vi.fn(() => true);
  const source = { ...message("a".repeat(64), 100), channelId: "room" };
  const rows = [source];
  function Draft() {
    const scope = useMessageEditScope();
    return (
      <textarea
        aria-label="Draft"
        ref={(input) => {
          if (scope) scope.input.current = input;
          if (input) Object.assign(input, { insertQuote });
        }}
      />
    );
  }
  function Surface({
    session,
    conversationId = "room",
  }: {
    session: RelaySession;
    conversationId?: string;
  }) {
    return (
      <MessageManagement
        session={session}
        channelId={conversationId}
        active={false}
      >
        <List rows={rows} session={session} conversationId={conversationId} />
        <Draft />
      </MessageManagement>
    );
  }
  try {
    first.session.channels.ensureList();
    await waitFor(() =>
      expect(first.session.channels.list().status).toBe("ready"),
    );
    const view = render(<Surface session={first.session} />, {
      reactStrictMode: true,
    });
    const element = view.getByRole("region", { name: "Messages" });
    const capture = () => {
      const range = document.createRange();
      range.selectNodeContents(element.querySelector("[data-layout]") as Node);
      document.getSelection()?.removeAllRanges();
      document.getSelection()?.addRange(range);
      const quote = captureSelectedQuote();
      expect(quote?.list.canQuote()).toBe(true);
      return quote;
    };
    const quote = capture();
    let id = "";
    act(() => {
      id = first.session.messages.send("room", "Unrelated send");
    });
    await waitFor(() => expect(publish).toHaveBeenCalledOnce());
    await act(async () => accept());
    await waitFor(() =>
      expect(
        first.session.outbox?.snapshot().find((item) => item.event.id === id)
          ?.delivery,
      ).toBe("accepted"),
    );
    expect(quoteSelection(quote)).toBe(true);
    expect(insertQuote).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(source.id),
      [`buzz://message?channel=room&id=${source.id}`],
    );
    const oldConversation = capture();
    view.rerender(<Surface session={first.session} conversationId="other" />);
    expect(element.isConnected).toBe(true);
    expect(quoteSelection(oldConversation)).toBe(false);
    const oldSession = capture();
    view.rerender(
      <Surface session={replacement.session} conversationId="other" />,
    );
    expect(replacement.session.scope).toBe(first.session.scope);
    expect(element.isConnected).toBe(true);
    expect(quoteSelection(oldSession)).toBe(false);
    expect(insertQuote).toHaveBeenCalledOnce();
  } finally {
    cleanup();
    document.getSelection()?.removeAllRanges();
    first.dispose();
    replacement.dispose();
  }
});

it("selects the latest message across seconds and skips membership notices", () => {
  const notice = {
    ...message("notice", 300),
    membership: {},
  } as ChannelMessage;
  expect(
    newestSelected([message("old", 100), message("new", 200), notice]),
  ).toBe("new");
});

it("wires logical display-order navigation and scrollNearest through React re-renders on async mount", async () => {
  const rows = [message("m1", 100), message("m2", 200), message("m3", 300)];
  const session = {} as RelaySession;
  const scrollNearest = vi.fn();

  function VirtualThread() {
    const list = useRef<HTMLElement>(null);
    const scope = useMessageEditScope();
    // Start scrolled to m1 only; m2 and m3 are unmounted offscreen.
    const [mounted, setMounted] = useState<string[]>(["m1"]);
    const pendingMount = useRef<{
      id: string;
      resolve: (row: HTMLElement | null) => void;
    } | null>(null);

    useEffect(() => {
      const request = pendingMount.current;
      if (!request) return;
      const row = list.current?.querySelector<HTMLElement>(
        `[data-message-id="${request.id}"]`,
      );
      if (row) {
        pendingMount.current = null;
        request.resolve(row);
      }
    });

    const options: MessageSelectionOptions = {
      navigation: {
        displayed: ["m1", "m2", "m3"],
        newest: "m3",
        mount(id) {
          const existing = list.current?.querySelector<HTMLElement>(
            `[data-message-id="${id}"]`,
          );
          if (existing) return existing;
          return new Promise<HTMLElement | null>((resolve) => {
            pendingMount.current = { id, resolve };
            setMounted((current) =>
              current.includes(id) ? current : [...current, id],
            );
          });
        },
      },
      scrollNearest,
    };

    return (
      <>
        <section
          ref={list}
          aria-label="Messages"
          onKeyDown={(event) => moveMessageSelection(event)}
        >
          {mounted.map((id) => (
            <div key={id} data-message-id={id}>
              <div data-layout="timeline">{id}</div>
            </div>
          ))}
        </section>
        <textarea
          aria-label="Composer"
          ref={(input) => {
            if (scope) scope.input.current = input;
          }}
        />
        <MessageSelection
          list={list}
          rows={rows}
          session={session}
          conversationId="room"
          navigation={options.navigation}
          scrollNearest={options.scrollNearest}
        />
      </>
    );
  }

  const { getByRole, getByLabelText } = render(
    <MessageEditScope>
      <VirtualThread />
    </MessageEditScope>,
    { reactStrictMode: true },
  );
  const list = getByRole("region", { name: "Messages" });
  const composer = getByLabelText("Composer");
  composer.focus();

  // Offscreen newest message returns true synchronously and mounts via React commit.
  let accepted = false;
  act(() => {
    accepted = selectNewestMessage(list);
  });
  expect(accepted).toBe(true);
  await waitFor(() =>
    expect(
      document.activeElement?.closest<HTMLElement>("[data-message-id]")?.dataset
        .messageId,
    ).toBe("m3"),
  );
  expect(scrollNearest).toHaveBeenCalledWith(
    list.querySelector('[data-message-id="m3"]'),
  );

  // ArrowUp mounts offscreen logical neighbor m2 (instead of jumping to mounted m1).
  fireEvent.keyDown(list, { key: "ArrowUp" });
  await waitFor(() =>
    expect(
      document.activeElement?.closest<HTMLElement>("[data-message-id]")?.dataset
        .messageId,
    ).toBe("m2"),
  );

  // ArrowDown steps to m3, then past the last logical item back to the composer.
  fireEvent.keyDown(list, { key: "ArrowDown" });
  expect(
    document.activeElement?.closest<HTMLElement>("[data-message-id]")?.dataset
      .messageId,
  ).toBe("m3");
  fireEvent.keyDown(list, { key: "ArrowDown" });
  expect(document.activeElement).toBe(composer);
});
