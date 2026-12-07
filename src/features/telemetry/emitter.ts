import type {
  RequestInfo,
  TelemetryTopics,
  TraceContext,
  TraceContextProvider,
} from "./events.ts";

type Entry<T> = { active: boolean; listener: (event: T) => void };
/** v00 W3C context only: reject zero IDs, extensions, uppercase and CR/LF. */
export function validTraceContext(value: unknown): TraceContext | undefined {
  if (!value || typeof value !== "object") return;
  const { traceparent, correlationId } = value as TraceContext;
  if (
    traceparent !== undefined &&
    (typeof traceparent !== "string" ||
      !/^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f]{2}$/.test(
        traceparent,
      ))
  )
    return;
  if (
    correlationId !== undefined &&
    (typeof correlationId !== "string" ||
      !/^[A-Za-z0-9._-]{1,128}$/.test(correlationId))
  )
    return;
  if (!traceparent && !correlationId) return;
  return Object.freeze({
    ...(traceparent ? { traceparent } : {}),
    ...(correlationId ? { correlationId } : {}),
  });
}

export function createTelemetryEmitter() {
  const topics: {
    [K in keyof TelemetryTopics]: Set<Entry<TelemetryTopics[K]>>;
  } = {
    requests: new Set(),
    livePhase: new Set(),
    ui: new Set(),
    search: new Set(),
  };
  const revisions: Record<keyof TelemetryTopics, number> = {
    requests: 0,
    livePhase: 0,
    ui: 0,
    search: 0,
  };
  const providers = new Set<
    Entry<RequestInfo> & { provider: TraceContextProvider }
  >();
  return {
    hasListeners(topic: keyof TelemetryTopics) {
      return topics[topic].size > 0;
    },
    revision(topic: keyof TelemetryTopics) {
      return revisions[topic];
    },
    requestsActive() {
      return topics.requests.size > 0 || providers.size > 0;
    },
    subscribe<K extends keyof TelemetryTopics>(
      topic: K,
      listener: (event: TelemetryTopics[K]) => void,
    ) {
      const entries: Set<Entry<TelemetryTopics[K]>> = topics[topic];
      const entry = { active: true, listener };
      entries.add(entry);
      revisions[topic]++;
      return () => {
        if (!entry.active) return;
        entry.active = false;
        entries.delete(entry);
        revisions[topic]++;
      };
    },
    /** Snapshot identities, not callbacks alone: disposed/replaced consumers cannot receive old work. */
    capture<K extends keyof TelemetryTopics>(topic: K) {
      const entries: Set<Entry<TelemetryTopics[K]>> = topics[topic];
      if (!entries.size) return;
      const captured = [...entries];
      return (payload: TelemetryTopics[K]) => {
        if (!captured.some((entry) => entry.active)) return;
        Object.freeze(payload);
        for (const entry of captured) {
          if (!entry.active) continue;
          try {
            entry.listener(payload);
          } catch {
            /* Telemetry must not break the operation. */
          }
        }
      };
    },
    registerTraceContextProvider(provider: TraceContextProvider) {
      const entry = { active: true, provider, listener: () => {} };
      providers.add(entry);
      return () => {
        entry.active = false;
        providers.delete(entry);
      };
    },
    traceContext(request: RequestInfo) {
      if (!providers.size) return;
      const input = Object.freeze(request);
      for (const entry of [...providers]) {
        if (!entry.active) continue;
        try {
          const context = validTraceContext(entry.provider(input));
          if (context && entry.active) return context;
        } catch {
          /* Invalid/throwing providers fail open; the next provider may win. */
        }
      }
    },
  };
}
export type TelemetryEmitter = ReturnType<typeof createTelemetryEmitter>;
export const telemetryEmitter = createTelemetryEmitter();
