import { routesGeneration, subscribeRoutes } from "./model-routes";
import { onAutomatic } from "./recommended";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type { ChannelQueries } from "../relay/contracts";
import type { ChannelChoice } from "./attention";
import type { Agents, Models, SessionPlace, SessionState } from "./service";

const noSubscribe = () => () => {};
const none = () => undefined;

/** The selected community's agents and the registered types. */
export function useAgents(agents: Agents) {
  const snapshot = useSyncExternalStore(
    agents.subscribe,
    agents.snapshot,
    agents.snapshot,
  );
  const types = useSyncExternalStore(
    agents.subscribe,
    agents.types,
    agents.types,
  );
  return { snapshot, types };
}

/** Agents' snapshot, or undefined without it. */
export function useAgentsSnapshot(agents: Agents | undefined) {
  const subscribe = agents?.subscribe ?? noSubscribe;
  const snapshot = agents?.snapshot ?? none;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
const noTeams: readonly never[] = Object.freeze([]);
/** The owner's teams on this device, or none without Agents. */
export const useTeams = (agents: Agents | undefined) =>
  useAgentsSnapshot(agents)?.teams ?? noTeams;

/** The agent at `pubkey`, with its type when that is registered. A saved
 * agent whose type plugin is disabled or reloading is still an agent. */
export function useAgent(agents: Agents | undefined, pubkey: string) {
  const subscribe = agents?.subscribe ?? noSubscribe;
  const agent = useSyncExternalStore(
    subscribe,
    agents ? () => agents.find(pubkey) : none,
    agents ? () => agents.find(pubkey) : none,
  );
  const type = useSyncExternalStore(
    subscribe,
    agents && agent
      ? () => agents.types().find((type) => type.key === agent.type)
      : none,
    none,
  );
  return agent ? { agent, type } : undefined;
}

const EMPTY_TYPES = [] as const;
const noTypes = () => EMPTY_TYPES;

/** The state of the targeted harness sessions. Any compaction blocks a send
 * to those targets; ordinary active turns keep accepting steering. */
export function useSessionState(
  agents: Agents | undefined,
  pubkeys: readonly string[],
  place: SessionPlace,
): SessionState {
  const subscribe = useSessionSubscription(agents);
  return useSyncExternalStore(
    subscribe,
    () => {
      // The selected community's agents, by their membership there.
      const states = pubkeys.map((pubkey) => {
        const key = agents?.find(pubkey)?.key;
        return (key && agents?.sessionState(key, place)) || "unavailable";
      });
      if (states.includes("compacting")) return "compacting";
      if (states.includes("active")) return "active";
      return states.length && states.every((state) => state === "idle")
        ? "idle"
        : "unavailable";
    },
    () => "unavailable",
  );
}

type ActiveSessions = ReadonlyMap<string, readonly string[]>;
const noSessions: ActiveSessions = new Map();
const noActiveSessions = () => noSessions;

/** One shared view of `Agents.activeSessions` per Agents: it subscribes to
 * the agents and each type's sessions once however many rows read it, and
 * recomputes once per change. Its snapshot keeps its identity until the
 * sessions differ. */
function activeSessionStore(agents: Agents) {
  const listeners = new Set<() => void>();
  const watching = new Map<unknown, () => void>();
  let stopAgents: (() => void) | undefined;
  let current: ActiveSessions = noSessions;
  let key = "";
  let stale = true;
  const changed = () => {
    stale = true;
    for (const listener of listeners) listener();
  };
  const watch = () => {
    const types = agents.types();
    for (const [type, stop] of watching)
      if (!types.includes(type as (typeof types)[number])) {
        stop();
        watching.delete(type);
      }
    for (const type of types)
      if (type.sessionControls && !watching.has(type))
        watching.set(type, type.sessionControls.subscribe(changed));
  };
  const snapshot = () => {
    if (!stale && listeners.size) return current;
    stale = false;
    const next = [...agents.activeSessions()]
      .map(([channel, pubkeys]) => [channel, [...pubkeys].sort()] as const)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const nextKey = JSON.stringify(next);
    if (nextKey !== key) {
      key = nextKey;
      current = new Map(next);
    }
    return current;
  };
  const subscribe = (listener: () => void) => {
    if (!listeners.size) {
      stopAgents = agents.subscribe(() => {
        watch();
        changed();
      });
      watch();
      stale = true;
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size) return;
      stopAgents?.();
      stopAgents = undefined;
      for (const stop of watching.values()) stop();
      watching.clear();
    };
  };
  return { subscribe, snapshot };
}
const activeSessionStores = new WeakMap<
  Agents,
  ReturnType<typeof activeSessionStore>
>();
function activeSessionsOf(agents: Agents | undefined) {
  if (!agents) return undefined;
  let store = activeSessionStores.get(agents);
  if (!store) {
    store = activeSessionStore(agents);
    activeSessionStores.set(agents, store);
  }
  return store;
}

/** The selected community's channels where one of the viewer's agents has an
 * active harness session, each with those agents' pubkeys, sorted. A session
 * outlives the turn a request started: background tasks, such as subagents
 * and shells, and the turns they start keep it active with no request of its
 * own. A thread's session counts for its channel, and a community-wide
 * session for none. */
export function useActiveSessions(agents: Agents | undefined): ActiveSessions {
  const store = activeSessionsOf(agents);
  return useSyncExternalStore(
    store?.subscribe ?? noSubscribe,
    store?.snapshot ?? noActiveSessions,
    noActiveSessions,
  );
}

/** The pubkeys of the agents with an active session in the channel, sorted,
 * read from the same shared view as `useActiveSessions`. */
export function useActiveSessionAgents(
  agents: Agents | undefined,
  channelId: string,
): readonly string[] {
  const store = activeSessionsOf(agents);
  const active = useSyncExternalStore(
    store?.subscribe ?? noSubscribe,
    () => store?.snapshot().get(channelId)?.join(",") ?? "",
    () => "",
  );
  return useMemo(() => (active ? active.split(",") : []), [active]);
}

/** Calls `listener` when agents, or any type's sessions, change. */
function useSessionSubscription(agents: Agents | undefined) {
  const types = useSyncExternalStore(
    agents?.subscribe ?? noSubscribe,
    agents?.types ?? noTypes,
    noTypes,
  );
  return useCallback(
    (listener: () => void) => {
      const stops = [
        agents?.subscribe(listener),
        ...types.map((type) => type.sessionControls?.subscribe(listener)),
      ];
      return () => {
        for (const stop of stops) stop?.();
      };
    },
    [agents, types],
  );
}

/** The app's Agents, for surfaces such as the composer that plugins do not own. */
export const AgentsContext = createContext<Agents | undefined>(undefined);

export const MentionModelsContext = createContext<
  | ((pubkeys: readonly string[]) => Promise<readonly MentionModelChoice[]>)
  | undefined
>(undefined);

export type MentionModelChoice = Models &
  Readonly<{
    pubkey: string;
    name: string;
    loading?: boolean;
    failed?: boolean;
    /** Its type offers immediate controls for sessions of this scope. */
    session?: "thread" | "channel" | "community";
    /** On Automatic (Recommended): only its session controls are offered. */
    automatic?: true;
  }>;
/** Model catalogs and session actions for the viewer's mentioned agents.
 * A single model still validates saved picks even when no control is needed. */
export function useMentionModels(
  pubkeys: readonly string[],
  retry = 0,
): readonly MentionModelChoice[] {
  const remote = useContext(MentionModelsContext);
  const agents = useContext(AgentsContext);
  const subscribe = agents?.subscribe ?? noSubscribe;
  const snapshot = useSyncExternalStore(
    subscribe,
    agents ? agents.snapshot : none,
    none,
  );
  const types = useSyncExternalStore(
    subscribe,
    agents ? agents.types : none,
    none,
  );
  // A plugin that adds, changes or removes a model route lists again, so
  // only routes that run are offered. The previous list stays meanwhile.
  const routes = useSyncExternalStore(
    subscribeRoutes,
    routesGeneration,
    routesGeneration,
  );
  const key = [...new Set(pubkeys)].join(":");
  const [resolved, setResolved] = useState<{
    remote: typeof remote;
    snapshot: typeof snapshot;
    types: typeof types;
    key: string;
    retry: number;
    choices: readonly MentionModelChoice[];
  }>();
  useEffect(() => {
    void routes;
    let current = true;
    void (
      remote
        ? remote(key ? key.split(":") : []).catch(() => [])
        : Promise.all(
            key
              .split(":")
              .map(async (pubkey): Promise<MentionModelChoice[]> => {
                const agent = snapshot?.agents.find(
                  (item) => item.pubkey === pubkey,
                );
                const type =
                  agent && types?.find((item) => item.key === agent.type);
                if (!agent || !type) return [];
                const session = type.sessionControls?.scope(agent);
                // It runs on the recommendation: no model or effort to pick,
                // only its session controls, if any.
                if (onAutomatic(agent.config, type.id))
                  return session
                    ? [
                        {
                          pubkey,
                          name: agent.name,
                          current: "",
                          models: [],
                          automatic: true,
                          session,
                        },
                      ]
                    : [];
                let found: Models = { current: "", models: [] };
                let failed = false;
                try {
                  if (type.models) found = await type.models(agent);
                } catch (error) {
                  failed = true;
                  console.warn(
                    `Agent type ${type.key} could not list its models`,
                    error,
                  );
                }
                return failed || type.models || found.models.length || session
                  ? [
                      {
                        pubkey,
                        name: agent.name,
                        ...found,
                        ...(failed ? { failed } : {}),
                        ...(session ? { session } : {}),
                      },
                    ]
                  : [];
              }),
          ).then((choices) => choices.flat())
    ).then((choices) => {
      if (current)
        setResolved({ remote, snapshot, types, key, retry, choices });
    });
    return () => {
      current = false;
    };
  }, [snapshot, types, key, remote, retry, routes]);
  // Never offer a previous agent/config's choices while the new lookup settles.
  return resolved?.remote === remote &&
    resolved?.snapshot === snapshot &&
    resolved?.types === types &&
    resolved?.key === key &&
    resolved?.retry === retry
    ? resolved.choices
    : key.split(":").flatMap((pubkey) => {
        const agent = snapshot?.agents.find((item) => item.pubkey === pubkey);
        const type = agent && types?.find((item) => item.key === agent.type);
        const session = agent && type?.sessionControls?.scope(agent);
        return agent && (type?.models || session)
          ? [
              {
                pubkey,
                name: agent.name,
                current: "",
                models: [],
                loading: true,
                ...(session ? { session } : {}),
              },
            ]
          : [];
      });
}

const noList = () => undefined;
/** Channels a watch can be scoped to, by name, from the viewer's joined roster. */
export function useChannelChoices(
  queries: ChannelQueries | undefined,
): readonly ChannelChoice[] {
  useEffect(() => queries?.ensureList(), [queries]);
  const list = useSyncExternalStore(
    queries?.subscribeList ?? noSubscribe,
    queries?.list ?? noList,
    queries?.list ?? noList,
  );
  return useMemo(
    () =>
      (list?.channels ?? [])
        .filter((channel) => !channel.readOnly)
        .map(({ id, name }) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [list],
  );
}
