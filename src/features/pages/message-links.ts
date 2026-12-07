import type { Context } from "@deepseek-ai/cordis";
import { relayOrigin } from "../communities/destination";
import {
  parseOpenTarget,
  type NavigationScope,
  type OpenTarget,
} from "../navigation/targets";
import type {
  MessagePageLink,
  Page,
  PagesReader,
  RegisteredPage,
} from "./service";

type PageTarget = Extract<OpenTarget, { kind: "page" }>;
type Hit = Readonly<{
  channelId: string;
  messageId: string;
  threadRootId?: string;
}>;
export type RelatedMessagePage = Readonly<{
  key: string;
  label: string;
  target: PageTarget;
}>;
type PageContract = { page: Page; revision: string };
type Entry = RelatedMessagePage & {
  pluginId: string;
  revision: string;
  scope: NavigationScope;
  channelId: string;
  threadRootId?: string;
  contract: PageContract;
  destination: string;
};
// Duplicate bindings share one destination; a conflict needs only two live
// destinations. Group by page contract so stale pages cannot hide a live one.
type ProviderBindings = Map<PageContract, Map<string, Set<Entry>>>;
type BindingBucket = Map<string, ProviderBindings>;
type ChannelBindings = {
  conversation: BindingBucket;
  threads: Map<string, BindingBucket>;
};
export type MessageLinksReader = Readonly<{
  subscribe(listener: () => void): () => void;
  snapshot(): number;
  available(): boolean;
  match(scope: NavigationScope, hit: Hit): readonly RelatedMessagePage[];
  activate(
    link: RelatedMessagePage,
    scope: NavigationScope,
    hit: Hit,
  ): PageTarget | undefined;
}>;

// Host-only readers are not properties of the plugin-facing pages service.
const readers = new WeakMap<PagesReader, MessageLinksReader>();
export const messageLinksFor = (pages: PagesReader | undefined) =>
  pages && readers.get(pages);
const scopeKey = (scope: NavigationScope) => {
  try {
    return JSON.stringify([
      scope.viewer.toLowerCase(),
      relayOrigin(scope.communityOrigin),
    ]);
  } catch {
    return "";
  }
};

export function installMessageLinks(pages: PagesReader, root: Context) {
  const contracts = new Map<string, PageContract>();
  const entries = new Map<string, Entry>();
  const disposers = new WeakMap<Entry, () => void>();
  const index = new Map<string, Map<string, ChannelBindings>>();
  const listeners = new Set<() => void>();
  let version = 0;
  let queued = false;
  const changed = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      version++;
      for (const listener of listeners) listener();
    });
  };
  root.effect(() => pages.subscribe(changed));
  const remove = (entry: Entry) => {
    if (entries.get(entry.key) !== entry) return;
    entries.delete(entry.key);
    const key = scopeKey(entry.scope);
    const channels = index.get(key);
    const channel = channels?.get(entry.channelId);
    const bucket =
      entry.threadRootId === undefined
        ? channel?.conversation
        : channel?.threads.get(entry.threadRootId);
    const provider = bucket?.get(entry.pluginId);
    const destinations = provider?.get(entry.contract);
    const duplicates = destinations?.get(entry.destination);
    duplicates?.delete(entry);
    if (!duplicates?.size) destinations?.delete(entry.destination);
    if (!destinations?.size) provider?.delete(entry.contract);
    if (!provider?.size) bucket?.delete(entry.pluginId);
    if (entry.threadRootId !== undefined && !bucket?.size)
      channel?.threads.delete(entry.threadRootId);
    if (!channel?.conversation.size && !channel?.threads.size)
      channels?.delete(entry.channelId);
    if (!channels?.size) index.delete(key);
    changed();
  };
  let pageSnapshot: readonly RegisteredPage[] | undefined;
  let livePages = new Map<string, RegisteredPage>();
  const livePage = (entry: Entry) => {
    const current = pages.snapshot();
    if (current !== pageSnapshot) {
      pageSnapshot = current;
      livePages = new Map(current.map((page) => [page.key, page]));
    }
    const key = `${entry.pluginId}/${entry.target.pageId}`;
    const page = livePages.get(key);
    return (
      root.pluginStatus.isActive(entry.pluginId, entry.revision) &&
      contracts.get(key) === entry.contract &&
      page?.revision === entry.revision &&
      page
    );
  };
  const winner = (provider: ProviderBindings | undefined) => {
    let best: Entry | undefined;
    for (const destinations of provider?.values() ?? []) {
      const first = destinations.values().next().value?.values().next().value;
      if (!first || !livePage(first)) continue;
      for (const duplicates of destinations.values()) {
        const entry = duplicates.values().next().value;
        if (!entry) continue;
        if (best && best.destination !== entry.destination) return false;
        best ??= entry;
      }
    }
    return best;
  };
  const matches = (scope: NavigationScope, hit: Hit) => {
    const channel = index.get(scopeKey(scope))?.get(hit.channelId);
    const conversation = channel?.conversation;
    const thread = channel?.threads.get(hit.threadRootId ?? hit.messageId);
    return [
      ...new Set([...(conversation?.keys() ?? []), ...(thread?.keys() ?? [])]),
    ]
      .flatMap((pluginId) => {
        // A conflicting exact-thread destination suppresses this provider,
        // rather than falling back to its whole-conversation destination.
        const best =
          winner(thread?.get(pluginId)) ?? winner(conversation?.get(pluginId));
        return best ? [best] : [];
      })
      .sort((a, b) => a.key.localeCompare(b.key));
  };
  readers.set(pages, {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => version,
    available: () => entries.size > 0,
    match: matches,
    activate(link, scope, hit) {
      const entry = entries.get(link.key);
      if (entry !== link || !matches(scope, hit).includes(entry))
        return undefined;
      const page = livePage(entry) || undefined;
      try {
        if (
          entry.target.route &&
          (!page?.route ||
            entry.target.route.version !== page.route.version ||
            !page.route.validate(entry.target.route.params))
        )
          return undefined;
      } catch {
        return undefined;
      }
      // Validation is plugin code and may synchronously revoke this binding.
      return entries.get(entry.key) === entry &&
        matches(scope, hit).includes(entry)
        ? entry.target
        : undefined;
    },
  });
  return {
    rememberPage(ctx: Context, page: Page) {
      const owner = ctx.pluginOwner;
      if (!owner) return;
      const key = `${owner.id}/${page.id}`;
      const contract = { page, revision: owner.revision };
      ctx.effect(() => {
        contracts.set(key, contract);
        return () => {
          if (contracts.get(key) === contract) contracts.delete(key);
        };
      });
    },
    register(ctx: Context, link: MessagePageLink) {
      const owner = ctx.pluginOwner;
      if (!owner) throw new Error("Only a plugin can register message links");
      const { id, label, channelId, threadRootId, scope, target } = link;
      if (
        typeof id !== "string" ||
        !/^[a-z0-9][a-z0-9._-]*$/.test(id) ||
        typeof label !== "string" ||
        !label.trim() ||
        label.length > 200 ||
        /[\r\n]/.test(label) ||
        (threadRootId !== undefined && !/^[a-f0-9]{64}$/.test(threadRootId))
      )
        throw new Error("Invalid message page link");
      const conversation = parseOpenTarget({
        version: 1,
        kind: "conversation",
        scope,
        channelId,
      });
      const parsed = parseOpenTarget(target);
      if (
        conversation.kind !== "conversation" ||
        parsed.kind !== "page" ||
        parsed.join ||
        parsed.pluginId !== owner.id ||
        !parsed.scope ||
        scopeKey(parsed.scope) !== scopeKey(conversation.scope)
      )
        throw new Error(
          "Message links need a same-scope page owned by their plugin",
        );
      const contract = contracts.get(`${owner.id}/${parsed.pageId}`);
      if (
        !contract ||
        contract.revision !== owner.revision ||
        (parsed.route &&
          (!contract.page.route ||
            contract.page.route.version !== parsed.route.version ||
            !contract.page.route.validate(parsed.route.params)))
      )
        throw new Error("Message link page or route is unavailable");
      const entry: Entry = Object.freeze({
        key: `${owner.id}/${id}`,
        pluginId: owner.id,
        revision: owner.revision,
        scope: conversation.scope,
        channelId: conversation.channelId,
        ...(threadRootId !== undefined ? { threadRootId } : {}),
        label: label.trim(),
        target: parsed,
        contract,
        // parseOpenTarget already copies and canonically sorts JSON params.
        destination: JSON.stringify(parsed),
      });
      const dispose = ctx.effect(() => {
        const previous = entries.get(entry.key);
        // Release the replaced scope effect too, not only its index entry.
        if (previous) disposers.get(previous)?.();
        entries.set(entry.key, entry);
        const key = scopeKey(entry.scope);
        let channels = index.get(key);
        if (!channels) {
          channels = new Map();
          index.set(key, channels);
        }
        let channel = channels.get(entry.channelId);
        if (!channel) {
          channel = { conversation: new Map(), threads: new Map() };
          channels.set(entry.channelId, channel);
        }
        let bucket = channel.conversation;
        if (entry.threadRootId !== undefined) {
          const existing = channel.threads.get(entry.threadRootId);
          bucket = existing ?? new Map();
          if (!existing) channel.threads.set(entry.threadRootId, bucket);
        }
        let provider = bucket.get(entry.pluginId);
        if (!provider) {
          provider = new Map();
          bucket.set(entry.pluginId, provider);
        }
        let destinations = provider.get(entry.contract);
        if (!destinations) {
          destinations = new Map();
          provider.set(entry.contract, destinations);
        }
        let duplicates = destinations.get(entry.destination);
        if (!duplicates) {
          duplicates = new Set();
          destinations.set(entry.destination, duplicates);
        }
        duplicates.add(entry);
        changed();
        return () => remove(entry);
      });
      const revoke = () => {
        void dispose();
      };
      disposers.set(entry, revoke);
      return revoke;
    },
  };
}
