import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, getPublicKey } from "nostr-tools";
import { test, expect, stopRoutes } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";

const secret = new Uint8Array(32).fill(7);
const viewer = getPublicKey(secret);
const other = new Uint8Array(32).fill(8);
const coordinate = "buzz:custom-emoji";
const image = "https://example.org/emoji/party.png?media=exact";
const keptImage = "https://example.org/emoji/keep.png";
const initial = finalizeEvent(
  {
    kind: 30030,
    created_at: 1,
    content: "",
    tags: [
      ["d", coordinate],
      ["emoji", "keep", keptImage],
    ],
  },
  secret,
);

function ownSet(created_at, tags, author = secret) {
  return finalizeEvent({ kind: 30030, created_at, content: "", tags }, author);
}

// Source-only fixture isolates the storage + writer race from React, broker,
// uploads and background catalog reads. No credentials or external relay.
const journalTest = test.extend({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructured fixture argument.
  writerOrigin: async ({}, use) => {
    const server = await createServer({
      configFile: false,
      envFile: false,
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, strictPort: true },
    });
    try {
      await server.listen();
      await use(`http://127.0.0.1:${server.httpServer.address().port}`);
    } finally {
      await server.close();
    }
  },
});

async function attach(context, origin, wire, profile = {}) {
  const page = await context.newPage();
  if (profile.init) await page.addInitScript(profile.init);
  await page.route(`${origin}/emoji-journal-test`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Guarded emoji journal fixture</title>",
    }),
  );
  await page.exposeFunction("sourceEmojiRead", (filters, fresh) => {
    wire.reads.push({ filters, fresh });
    return wire.read;
  });
  await page.exposeFunction("sourceEmojiSign", (template) =>
    finalizeEvent(template, profile.key ?? secret),
  );
  await page.exposeFunction("sourceEmojiPublish", async (event) => {
    await wire.publish(event);
  });
  await page.goto(`${origin}/emoji-journal-test`);
  await page.evaluate(
    async ({ author, community }) => {
      const { createEmojiDirectory } = await import(
        "/src/features/relay/emoji-directory.ts"
      );
      const { purgeEmojiSaveJournal } = await import(
        "/src/features/relay/emoji-save-journal.ts"
      );
      const partition = `${community}:${author}`;
      const directory = createEmojiDirectory(
        {
          read: (filters, options) =>
            window.sourceEmojiRead(filters, options.fresh),
        },
        undefined,
        author,
        {
          partition,
          upload: async () => {
            throw new Error("Unexpected upload");
          },
          writer: {
            sign: window.sourceEmojiSign,
            publish: window.sourceEmojiPublish,
          },
        },
      );
      window.emojiWriter = directory.queries;
      window.disposeEmojiWriter = directory.dispose;
      window.purgeEmojiRecovery = () => purgeEmojiSaveJournal(partition);
    },
    {
      author: getPublicKey(profile.key ?? secret),
      community: profile.community ?? "https://relay.example.org",
    },
  );
  await expect
    .poll(() => snapshot(page))
    .not.toMatchObject({ status: "loading" });
  return page;
}

function snapshot(page) {
  return page.evaluate(() => window.emojiWriter.guardedEmojiEdits.snapshot());
}
function add(page, imageUrl = image, shortcode = "party") {
  return page.evaluate(
    async ({ url, name }) => {
      try {
        return await window.emojiWriter.guardedEmojiEdits.add(name, url);
      } catch (error) {
        return error.code ?? error.message;
      }
    },
    { url: imageUrl, name: shortcode },
  );
}
function check(page, intentId) {
  return page.evaluate(
    (expected) =>
      window.emojiWriter.guardedEmojiEdits.check(
        new AbortController().signal,
        expected,
      ),
    intentId,
  );
}
function defaultWire() {
  const wire = {
    read: [initial],
    reads: [],
    writes: [],
    async publish(event) {
      wire.writes.push(event);
      wire.read = [event];
    },
  };
  return wire;
}

journalTest(
  "keeps ordinary no-replace Add when only the durable write capability is unavailable",
  async ({ context, writerOrigin }) => {
    const wire = defaultWire();
    const page = await attach(context, writerOrigin, wire, {
      init: () => {
        Object.defineProperty(globalThis, "BroadcastChannel", {
          value: undefined,
          configurable: true,
        });
      },
    });
    expect(await snapshot(page)).toEqual({ status: "unavailable" });
    expect(await add(page)).toBe("emoji_add_recovery_unavailable");
    expect(wire.writes).toHaveLength(0);

    const noReplace = (name) =>
      page.evaluate(
        async ({ name, url }) => {
          try {
            return await window.emojiWriter.add(name, url, { replace: false });
          } catch (error) {
            return error.code;
          }
        },
        { name, url: image },
      );
    expect(await noReplace("party")).toBe("party");
    expect(await noReplace("party")).toBe("emoji_name_taken");
    await page.evaluate(() => window.emojiWriter.remove("party"));
    expect(wire.writes).toHaveLength(2);
    expect(wire.read[0].tags).toEqual([
      ["d", coordinate],
      ["emoji", "keep", keptImage],
    ]);
  },
);

journalTest(
  "admission waits for durable commit, and precommit failure sends nothing",
  async ({ context, writerOrigin }) => {
    const wire = defaultWire();
    const page = await attach(context, writerOrigin, wire);
    expect(await snapshot(page)).toEqual({ status: "ready" });
    expect(wire.reads).toHaveLength(0);
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        const request = put.call(this, value, key);
        if (this.name === "scopes" && value.pending) this.transaction.abort();
        return request;
      };
    });
    expect(await add(page)).toBe("emoji_add_recovery_unavailable");
    expect(wire.writes).toHaveLength(0);
    const reopened = await attach(context, writerOrigin, wire);
    expect(await snapshot(reopened)).toEqual({ status: "ready" });
    expect(await add(reopened)).toBe("party");
    expect(wire.writes).toHaveLength(1);
    expect(wire.writes[0].tags).toEqual([
      ["d", coordinate],
      ["emoji", "keep", keptImage],
      ["emoji", "party", image],
    ]);
    expect(await add(reopened, "https://example.org/other.png")).toBe(
      "emoji_name_taken",
    );
    expect(wire.writes).toHaveLength(1);
  },
);

for (const dispatched of [false, true])
  journalTest(
    `restores the same scoped hold after abrupt close ${dispatched ? "after relay acceptance" : "while the invoked publish is still pending"}`,
    async ({ context, writerOrigin }) => {
      const wire = defaultWire();
      const gate = Promise.withResolvers();
      const entered = Promise.withResolvers();
      wire.publish = async (event) => {
        if (dispatched) {
          wire.writes.push(event);
          wire.read = [event];
        }
        entered.resolve(event);
        await gate.promise;
      };
      const page = await attach(context, writerOrigin, wire);
      const pending = add(page).catch((error) => error);
      const attempted = await entered.promise;
      try {
        expect(await snapshot(page)).toEqual({
          status: "adding",
          shortcode: "party",
        });
        await stopRoutes(context);
        await page.close();
        await pending;
        const reopenReads = wire.reads.length;
        const reopened = await attach(context, writerOrigin, wire);
        expect(await snapshot(reopened)).toEqual({
          status: "unconfirmed",
          shortcode: "party",
          intentId: attempted.id,
        });
        expect(wire.reads).toHaveLength(reopenReads);
        expect(wire.writes).toHaveLength(dispatched ? 1 : 0);
        expect(await add(reopened, image, "other")).toBe(
          "emoji_add_unconfirmed",
        );
        const legacy = await reopened.evaluate(async (url) => {
          const attempt = async (run) => {
            try {
              await run();
            } catch (error) {
              return error.code;
            }
          };
          return [
            await attempt(() => window.emojiWriter.add("keep", url)),
            await attempt(() => window.emojiWriter.remove("keep")),
          ];
        }, keptImage);
        expect(legacy).toEqual([
          "emoji_add_unconfirmed",
          "emoji_add_unconfirmed",
        ]);
        expect(wire.reads).toHaveLength(reopenReads);

        // Another community and another viewer can hydrate without seeing this row.
        expect(
          await snapshot(
            await attach(context, writerOrigin, wire, {
              community: "https://other.example.org",
            }),
          ),
        ).toEqual({ status: "ready" });
        expect(
          await snapshot(
            await attach(context, writerOrigin, wire, { key: other }),
          ),
        ).toEqual({ status: "ready" });
        wire.read = [];
        expect(await check(reopened)).toBe("unconfirmed");
        expect(wire.reads.at(-1)).toEqual({
          fresh: true,
          filters: [
            {
              kinds: [30030],
              "#d": [coordinate],
              authors: [viewer],
              limit: 1,
              consistency: "strong",
            },
          ],
        });
        if (!dispatched) return;

        wire.read = [ownSet(attempted.created_at + 1, attempted.tags, other)];
        expect(await check(reopened)).toBe("unconfirmed");
        wire.read = [
          ownSet(attempted.created_at + 1, [
            ...attempted.tags,
            ["emoji", ":PARTY:", image],
          ]),
        ];
        expect(await check(reopened)).toBe("unconfirmed");
        wire.read = [attempted];
        expect(await check(reopened)).toBe("unconfirmed");
        const confirmed = ownSet(attempted.created_at + 3, attempted.tags);
        wire.read = [confirmed];
        expect(await check(reopened)).toBe("confirmed");
        expect(await snapshot(reopened)).toEqual({ status: "ready" });
        expect(wire.writes).toHaveLength(1);

        const third = await attach(context, writerOrigin, wire);
        wire.read = [initial];
        expect(await add(third, image, "later")).toBe(
          "emoji_add_recovery_unavailable",
        );
        expect(wire.writes).toHaveLength(1);
        wire.read = [confirmed];
        wire.publish = async (event) => {
          wire.writes.push(event);
        };
        expect(await add(third, image, "later")).toBe("later");
        expect(wire.writes[1].tags).toEqual([
          ...confirmed.tags,
          ["emoji", "later", image],
        ]);
      } finally {
        gate.resolve();
      }
    },
  );

journalTest(
  "same-profile windows serialize before read and retain an ambiguous send",
  async ({ context, writerOrigin }) => {
    const wire = defaultWire();
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    wire.publish = async (event) => {
      wire.writes.push(event);
      entered.resolve();
      await gate.promise;
      throw new Error("Connection dropped before the receipt");
    };
    const first = await attach(context, writerOrigin, wire);
    const second = await attach(context, writerOrigin, wire);
    const adding = add(first);
    await entered.promise;
    try {
      await expect
        .poll(() => snapshot(second))
        .toEqual({
          status: "unconfirmed",
          shortcode: "party",
          intentId: wire.writes[0].id,
        });
      const another = add(second, image, "other");
      // Web Locks observes the second call queued behind the first publish.
      await expect
        .poll(() =>
          second.evaluate(async () => {
            const lock = await navigator.locks.query();
            return lock.pending.filter(({ name }) =>
              name.startsWith("buzz-emoji-save-journal-v1:"),
            ).length;
          }),
        )
        .toBe(1);
      expect(wire.reads).toHaveLength(1);
      gate.resolve();
      expect(await adding).toBe("emoji_add_unconfirmed");
      expect(await another).toBe("emoji_add_unconfirmed");
      expect(wire.writes).toHaveLength(1);
    } finally {
      gate.resolve();
    }
  },
);

journalTest(
  "older browser facilities preserve legacy editing only from a readable empty journal",
  async ({ context, writerOrigin }) => {
    const wire = defaultWire();
    const withoutStrict = () =>
      Object.defineProperty(IDBTransaction.prototype, "durability", {
        get: () => undefined,
      });
    const legacy = await attach(context, writerOrigin, wire, {
      init: withoutStrict,
    });
    expect(await snapshot(legacy)).toEqual({ status: "unavailable" });
    expect(await add(legacy)).toBe("emoji_add_recovery_unavailable");
    expect(wire.reads).toHaveLength(0);
    await expect(
      legacy.evaluate((url) => window.emojiWriter.add("old-path", url), image),
    ).resolves.toBe("old-path");
    await expect(
      legacy.evaluate(() => window.emojiWriter.remove("old-path")),
    ).resolves.toBeUndefined();

    const current = await attach(context, writerOrigin, wire);
    wire.publish = async () => {
      throw new Error("Unknown delivery");
    };
    expect(await add(current)).toBe("emoji_add_unconfirmed");
    const reads = wire.reads.length;
    await expect(
      legacy.evaluate(() => window.emojiWriter.remove("keep")),
    ).rejects.toThrow(/unconfirmed/);
    const unreadable = await attach(context, writerOrigin, wire, {
      init: () =>
        Object.defineProperty(window, "indexedDB", {
          get: () => {
            throw new DOMException("Storage is blocked", "SecurityError");
          },
        }),
    });
    expect(await snapshot(unreadable)).toEqual({ status: "unavailable" });
    await expect(
      unreadable.evaluate(() => window.emojiWriter.remove("keep")),
    ).rejects.toThrow(/unavailable/);
    expect(wire.reads).toHaveLength(reads);
  },
);

for (const missing of ["IndexedDB", "Web Locks"])
  journalTest(
    `keeps legacy edits and purge when ${missing} is absent and protects known history`,
    async ({ context, writerOrigin }) => {
      const wire = defaultWire();
      const legacy = await attach(context, writerOrigin, wire, {
        init:
          missing === "IndexedDB"
            ? () =>
                Object.defineProperty(window, "indexedDB", { value: undefined })
            : () =>
                Object.defineProperty(navigator, "locks", { value: undefined }),
      });
      expect(await snapshot(legacy)).toEqual({ status: "unavailable" });
      await legacy.evaluate(() => window.purgeEmojiRecovery());
      expect(await add(legacy)).toBe("emoji_add_recovery_unavailable");
      const noReplace = (name) =>
        legacy.evaluate(
          async ({ name, url }) => {
            try {
              return await window.emojiWriter.add(name, url, {
                replace: false,
              });
            } catch (error) {
              return error.code;
            }
          },
          { name, url: image },
        );
      expect(await noReplace("keep")).toBe("emoji_name_taken");
      expect(await noReplace("legacy")).toBe("legacy");
      await legacy.evaluate(
        (url) => window.emojiWriter.add("legacy", url),
        keptImage,
      );
      await legacy.evaluate(() => window.emojiWriter.remove("legacy"));
      expect(wire.writes).toHaveLength(3);

      const current = await attach(context, writerOrigin, wire);
      wire.publish = async () => {
        throw new Error("Relay reply lost");
      };
      expect(await add(current)).toBe("emoji_add_unconfirmed");
      const reads = wire.reads.length;
      await expect(
        legacy.evaluate(() => window.emojiWriter.remove("keep")),
      ).rejects.toThrow(
        missing === "IndexedDB" ? /unavailable/ : /unconfirmed/,
      );
      expect(wire.reads).toHaveLength(reads);
      if (missing === "IndexedDB") {
        await expect(
          legacy.evaluate(() => window.purgeEmojiRecovery()),
        ).rejects.toThrow(/unavailable/);
        expect((await snapshot(current)).status).toBe("unconfirmed");
        const unreadable = await attach(context, writerOrigin, wire, {
          init: () => {
            Object.defineProperty(window, "indexedDB", { value: undefined });
            const get = Storage.prototype.getItem;
            Storage.prototype.getItem = function (key) {
              if (key.startsWith("buzz-emoji-save-journal-v1:"))
                throw new DOMException("Storage is blocked", "SecurityError");
              return get.call(this, key);
            };
          },
        });
        await expect(
          unreadable.evaluate(() => window.emojiWriter.remove("keep")),
        ).rejects.toThrow(/unavailable/);
        expect(wire.reads).toHaveLength(reads);
      } else {
        await legacy.evaluate(() => window.purgeEmojiRecovery());
        await expect.poll(() => snapshot(current)).toEqual({ status: "ready" });
      }
    },
  );

journalTest(
  "disposal after reservation and before publish releases that exact intent",
  async ({ context, writerOrigin }) => {
    const wire = defaultWire();
    const writer = await attach(context, writerOrigin, wire);
    const watcher = await attach(context, writerOrigin, wire);
    await writer.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        const request = put.call(this, value, key);
        if (this.name === "scopes" && value.pending) {
          const tx = this.transaction;
          const complete = tx.oncomplete;
          tx.oncomplete = (event) => {
            window.disposeEmojiWriter();
            complete.call(tx, event);
          };
        }
        return request;
      };
    });
    expect(await add(writer)).toBe("Failed to add emoji.");
    expect(wire.writes).toHaveLength(0);
    await expect.poll(() => snapshot(watcher)).toEqual({ status: "ready" });
    const reopened = await attach(context, writerOrigin, wire);
    expect(await snapshot(reopened)).toEqual({ status: "ready" });
    expect(await add(reopened)).toBe("party");
    expect(wire.writes).toHaveLength(1);
  },
);

for (const operation of ["add", "remove"])
  journalTest(
    `a strictly newer conflicting own set supersedes an unconfirmed ${operation}`,
    async ({ context, writerOrigin }) => {
      const wire = defaultWire();
      const writer = await attach(context, writerOrigin, wire, {
        init: () => {
          Date.now = () => 1_800_000_000_000;
        },
      });
      if (operation === "remove") expect(await add(writer)).toBe("party");
      wire.publish = async (event) => {
        wire.writes.push(event);
        throw new Error("Relay reply lost");
      };
      if (operation === "add") {
        expect(await add(writer)).toBe("emoji_add_unconfirmed");
      } else {
        await expect(
          writer.evaluate(() => window.emojiWriter.remove("keep")),
        ).rejects.toThrow(/unconfirmed/);
      }
      const attempted = wire.writes.at(-1);
      const publishes = wire.writes.length;
      const conflictingTags =
        operation === "remove"
          ? [...attempted.tags, ["emoji", "keep", keptImage]]
          : [...initial.tags, ["emoji", "party", keptImage]];
      let winner, loser;
      for (let ordinal = 0; ordinal < 32 && (!winner || !loser); ordinal++) {
        const rival = ownSet(attempted.created_at, [
          ...conflictingTags,
          ["emoji", `rival_${ordinal}`, image],
        ]);
        if (rival.id < attempted.id) winner ??= rival;
        else if (rival.id > attempted.id) loser ??= rival;
      }
      expect(winner).toBeDefined();
      expect(loser).toBeDefined();
      wire.read = [loser];
      expect(await check(writer, attempted.id)).toBe("unconfirmed");
      wire.read = [winner];
      expect(await check(writer, attempted.id)).toBe("superseded");
      expect(await snapshot(writer)).toEqual({ status: "ready" });
      expect(wire.writes).toHaveLength(publishes);

      const reopened = await attach(context, writerOrigin, wire);
      wire.read = [attempted];
      expect(await add(reopened, image, "later")).toBe(
        "emoji_add_recovery_unavailable",
      );
      expect(wire.writes).toHaveLength(publishes);
      wire.read = [winner];
      wire.publish = async (event) => {
        wire.writes.push(event);
      };
      expect(await add(reopened, image, "later")).toBe("later");
      expect(wire.writes.at(-1).tags).toEqual([
        ...winner.tags,
        ["emoji", "later", image],
      ]);
    },
  );

for (const operation of ["add", "remove"])
  journalTest(
    `acknowledged ordinary ${operation} survives a failed journal commit and browser restart`,
    async ({ browser, writerOrigin }) => {
      const profile = await mkdtemp(join(tmpdir(), "buzz-emoji-restart-"));
      const start = () =>
        browser.browserType().launchPersistentContext(profile);
      let context;
      async function close() {
        if (!context) return;
        const closing = context;
        context = undefined;
        await stopRoutes(closing);
        await closing.close();
      }
      const wire = defaultWire();
      const shortcode = operation === "add" ? "ordinary" : "keep";
      try {
        context = await start();
        const first = await attach(context, writerOrigin, wire);
        expect(await add(first)).toBe("party");
        const guardedBase = wire.writes[0];
        await first.evaluate(() => {
          window.emojiSettlementFailures = 0;
          const put = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function (value, key) {
            const request = put.call(this, value, key);
            if (
              this.name === "scopes" &&
              value.floor &&
              value.pending === null
            ) {
              window.emojiSettlementFailures++;
              this.transaction.abort();
            }
            return request;
          };
        });

        // The synthetic relay accepts the ordinary edit before its terminal
        // journal transaction fails. The caller still receives success.
        const result = await first.evaluate(
          async ({ operation, shortcode, image }) => {
            if (operation === "add")
              return window.emojiWriter.add(shortcode, image);
            await window.emojiWriter.remove(shortcode);
            return null;
          },
          { operation, shortcode, image },
        );
        expect(result).toBe(operation === "add" ? shortcode : null);
        expect(await first.evaluate(() => window.emojiSettlementFailures)).toBe(
          1,
        );
        const [_, acknowledged] = wire.writes;
        const held = {
          status: "unconfirmed",
          shortcode,
          intentId: acknowledged.id,
          ...(operation === "remove" ? { operation } : {}),
        };
        expect(await snapshot(first)).toEqual(held);
        expect(
          await first.evaluate(() =>
            window.emojiWriter
              .snapshot()
              .mine.map(({ shortcode }) => shortcode),
          ),
        ).toEqual(acknowledged.tags.slice(1).map((tag) => tag[1]));

        // Reopen with the same on-disk profile, and a new browser/session.
        await close();
        context = await start();
        wire.read = [guardedBase];
        const reads = wire.reads.length;
        const reopened = await attach(context, writerOrigin, wire);
        expect(await snapshot(reopened)).toEqual(held);
        expect(await add(reopened, image, "later")).toBe(
          "emoji_add_unconfirmed",
        );
        expect(wire.reads).toHaveLength(reads);
        expect(wire.writes).toHaveLength(2);

        // Even the requested state in an older signed event cannot settle it.
        wire.read = [ownSet(guardedBase.created_at, acknowledged.tags)];
        expect(await check(reopened)).toBe("unconfirmed");
        wire.read = [];
        expect(await check(reopened)).toBe("unconfirmed");
        wire.read = [acknowledged];
        expect(await check(reopened)).toBe("confirmed");
        expect(await snapshot(reopened)).toEqual({ status: "ready" });
        expect(wire.writes).toHaveLength(2);

        // The durable floor protects an otherwise ready fresh session.
        const fresh = await attach(context, writerOrigin, wire);
        wire.read = [guardedBase];
        expect(await add(fresh, image, "later")).toBe(
          "emoji_add_recovery_unavailable",
        );
        expect(wire.writes).toHaveLength(2);
        wire.read = [acknowledged];
        expect(await add(fresh, image, "later")).toBe("later");
        expect(wire.writes[2].tags).toEqual([
          ...acknowledged.tags,
          ["emoji", "later", image],
        ]);
      } finally {
        try {
          await close();
        } finally {
          await rm(profile, { recursive: true, force: true });
        }
      }
    },
  );

for (const operation of ["remove", "replace"])
  journalTest(
    `a stale Check cannot settle another window's ${operation} for the same emoji`,
    async ({ context, writerOrigin }) => {
      const wire = defaultWire();
      const publish = wire.publish;
      wire.publish = async (event) => {
        await publish(event);
        throw new Error("Connection dropped after relay acknowledgement");
      };
      const writer = await attach(context, writerOrigin, wire);
      expect(await add(writer)).toBe("emoji_add_unconfirmed");
      const original = wire.writes[0];
      const stale = await attach(context, writerOrigin, wire, {
        // Deterministically hold invalidation delivery to this tab while the
        // other tab replaces the journal row under the normal scope lock.
        init: () => {
          window.BroadcastChannel = class PausedBroadcastChannel extends (
            BroadcastChannel
          ) {
            set onmessage(_listener) {}
          };
        },
      });
      const visible = await snapshot(stale);
      expect(visible).toEqual({
        status: "unconfirmed",
        shortcode: "party",
        intentId: original.id,
      });
      expect(await check(writer, original.id)).toBe("confirmed");
      const replacement = "https://example.org/emoji/other.png";
      const mutation = writer.evaluate(
        async ({ operation, replacement }) => {
          try {
            if (operation === "remove")
              await window.emojiWriter.remove("party");
            else await window.emojiWriter.add("party", replacement);
          } catch (error) {
            return error.code;
          }
        },
        { operation, replacement },
      );
      expect(await mutation).toBe("emoji_add_unconfirmed");
      const later = wire.writes[1];
      expect(later.id).not.toBe(original.id);
      expect(await snapshot(stale)).toEqual(visible);
      const reads = wire.reads.length;
      // An explicit expected id protects a rendered stale button. A one-arg
      // caller likewise captures the currently observed intent on invocation.
      expect(
        await check(
          stale,
          operation === "remove" ? visible.intentId : undefined,
        ),
      ).toBe("unconfirmed");
      expect(await snapshot(stale)).toEqual({
        status: "unconfirmed",
        shortcode: "party",
        intentId: later.id,
        ...(operation === "remove" ? { operation } : {}),
      });
      // Even if hydration updated the host since the old UI was rendered,
      // the old id still cannot make Check adopt the replacement.
      expect(await check(stale, visible.intentId)).toBe("unconfirmed");
      expect(wire.reads).toHaveLength(reads);
      expect(wire.writes).toHaveLength(2);
      expect(await check(stale, later.id)).toBe("confirmed");
      expect(await snapshot(stale)).toEqual({ status: "ready" });
      expect(wire.reads).toHaveLength(reads + 1);
      expect(wire.writes).toHaveLength(2);
    },
  );
