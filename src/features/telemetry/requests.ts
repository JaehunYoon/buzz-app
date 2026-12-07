import { telemetryEmitter, type TelemetryEmitter } from "./emitter.ts";
import type { RequestInfo, RequestOutcome, TraceContext } from "./events.ts";

export function traceHeaders(
  context: TraceContext | undefined,
): Record<string, string> | undefined {
  if (!context) return;
  return {
    ...(context.traceparent ? { traceparent: context.traceparent } : {}),
    ...(context.correlationId
      ? { "x-buzz-correlation-id": context.correlationId }
      : {}),
  };
}
export function requestFailure(error: unknown): RequestOutcome {
  const name = error instanceof Error ? error.name : "";
  return name === "TimeoutError"
    ? "timeout"
    : name === "AbortError"
      ? "aborted"
      : "network";
}
export function httpOutcome(status: number): RequestOutcome {
  return status === 429
    ? "rate_limited"
    : status >= 500
      ? "http_5xx"
      : status >= 400
        ? "network"
        : "ok";
}
export function startRequest(
  info: RequestInfo,
  emitter: TelemetryEmitter = telemetryEmitter,
  supportsTrace = true,
) {
  const context = supportsTrace ? emitter.traceContext(info) : undefined;
  const emit = emitter.capture("requests");
  if (!context && !emit) return;
  const started = emit ? performance.now() : 0;
  let finished = false;
  return {
    context,
    finish(outcome: RequestOutcome, bytes = 0) {
      if (finished || !emit) return;
      finished = true;
      emit({
        ...info,
        version: 1,
        type: "request",
        durationMs: Math.max(0, Math.round(performance.now() - started)),
        bytes,
        outcome,
        ...(context ? { traceContext: context } : {}),
      });
    },
  };
}

/** No paths, filters, query strings or error text escape in an event. */
export function requestOperation(path: string): RequestInfo["operation"] {
  if (/(?:search)/.test(path)) return "search";
  if (/(?:query|snapshot|channel-activity)$/.test(path)) return "query";
  if (/(?:events|publish)$/.test(path)) return "publish";
  if (/(?:upload|media)/.test(path)) return "media";
  return "other";
}
