import { Context } from "@deepseek-ai/cordis";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createTelemetryEmitter, validTraceContext } from "./emitter";
import { TelemetryService } from "./service";
import { createChannelTiming } from "./ui";
import { startRequest, traceHeaders } from "./requests";

const info = {
  community: "https://relay.test",
  operation: "query",
  priority: "foreground",
} as const;
function required<T>(value: T | undefined): T {
  assert.exists(value);
  return value;
}
const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
afterEach(() => vi.restoreAllMocks());

it("owns forgetful plugin subscriptions AND trace providers, including manual detach and replacement", async () => {
  const root = new Context();
  const emitter = createTelemetryEmitter();
  new TelemetryService(root, emitter);
  const old = vi.fn(),
    replacement = vi.fn();
  const install = (listener: typeof old) =>
    root.plugin((ctx: Context) => {
      const telemetry = required(ctx.telemetry);
      telemetry.subscribe("requests", listener);
      telemetry.registerTraceContextProvider(() => ({ traceparent }));
    });
  const first = install(old);
  await first.await();
  const inFlight = required(startRequest(info, emitter));
  expect(inFlight.context).toEqual({ traceparent });
  await first.dispose(); // The consumer deliberately did not keep either disposer.
  expect(emitter.traceContext(info)).toBeUndefined();
  const next = install(replacement);
  await next.await();
  inFlight.finish("ok", 12);
  expect(old).not.toHaveBeenCalled();
  expect(replacement).not.toHaveBeenCalled();
  required(startRequest(info, emitter)).finish("ok", 13);
  expect(replacement).toHaveBeenCalledOnce();
  expect(Object.isFrozen(replacement.mock.calls[0]?.[0])).toBe(true);
  expect(Object.isFrozen(replacement.mock.calls[0]?.[0].traceContext)).toBe(
    true,
  );
  await root.fiber.dispose();
  expect(startRequest(info, emitter)).toBeUndefined();
});

it("is inert without consumers, and a trace-only provider adds no clock/timer work", () => {
  const emitter = createTelemetryEmitter();
  const clock = vi.spyOn(performance, "now");
  const timer = vi.spyOn(globalThis, "setTimeout");
  expect(startRequest(info, emitter)).toBeUndefined();
  expect(emitter.capture("ui")).toBeUndefined();
  expect(emitter.capture("livePhase")).toBeUndefined();
  const remove = emitter.registerTraceContextProvider(() => ({
    correlationId: "request-1",
  }));
  const request = required(startRequest(info, emitter));
  expect(traceHeaders(request.context)).toEqual({
    "x-buzz-correlation-id": "request-1",
  });
  request.finish("ok");
  remove();
  expect(clock).not.toHaveBeenCalled();
  expect(timer).not.toHaveBeenCalled();
  expect(traceHeaders(startRequest(info, emitter)?.context)).toBeUndefined();
});

it("fails open across throwing/invalid providers, takes the first valid winner, and isolates listener failures", () => {
  const emitter = createTelemetryEmitter();
  emitter.registerTraceContextProvider(() => {
    throw new Error("broken");
  });
  emitter.registerTraceContextProvider(() => ({
    correlationId: "bad\r\nheader",
  }));
  emitter.registerTraceContextProvider(() => ({
    traceparent,
    correlationId: "one",
  }));
  const later = vi.fn(() => ({ correlationId: "two" }));
  emitter.registerTraceContextProvider(later);
  emitter.subscribe("requests", () => {
    throw new Error("broken listener");
  });
  const good = vi.fn();
  emitter.subscribe("requests", good);
  const request = required(startRequest(info, emitter));
  expect(request.context).toEqual({ traceparent, correlationId: "one" });
  expect(later).not.toHaveBeenCalled();
  request.finish("rate_limited", 25);
  request.finish("ok", 99);
  expect(good).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ version: 1, bytes: 25, outcome: "rate_limited" }),
  );
});

it.each([
  {},
  { traceparent: `00-${"0".repeat(32)}-00f067aa0ba902b7-01` },
  { traceparent: traceparent.replace("00f067aa0ba902b7", "0000000000000000") },
  { traceparent: traceparent.toUpperCase() },
  { traceparent: `${traceparent}-extra` },
  { correlationId: "a".repeat(129) },
  { correlationId: "with space" },
  { correlationId: "\n" },
  { traceparent, correlationId: "bad\n" },
])("ignores malformed correlation context %j", (value) => {
  expect(validTraceContext(value)).toBeUndefined();
});

it("times only explicit click/keyboard intent through visible content, never mounts/routes or replacement subscribers", () => {
  const emitter = createTelemetryEmitter();
  const timing = createChannelTiming(emitter);
  const owner = {},
    other = {};
  const first = vi.fn(),
    next = vi.fn();
  const remove = emitter.subscribe("ui", first);
  const visible = vi.fn(() => true);
  timing.visible(owner, "a", visible, "ok"); // Mount alone.
  timing.intent(owner, "a"); // Route-only opening.
  timing.visible(owner, "a", visible, "ok");
  timing.intent(owner, "a", new Event("pointerenter"));
  timing.visible(owner, "a", visible, "ok");
  expect(first).not.toHaveBeenCalled();
  expect(visible).not.toHaveBeenCalled();
  timing.intent(owner, "a", Object.assign(new Event("click"), { detail: 1 }));
  timing.visible(other, "a", visible, "ok");
  timing.visible(owner, "a", () => false, "ok");
  expect(first).not.toHaveBeenCalled();
  timing.visible(owner, "a", visible, "ok");
  timing.visible(owner, "a", visible, "ok");
  expect(first).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      operation: "channel_open_to_visible_rows",
      trigger: "click",
      outcome: "ok",
    }),
  );
  timing.intent(owner, "a", new Event("keydown"));
  remove();
  emitter.subscribe("ui", next);
  timing.visible(owner, "a", visible, "ok");
  expect(next).not.toHaveBeenCalled();
  timing.intent(owner, "a", new Event("keydown"));
  timing.visible(owner, "a", visible, "empty");
  expect(next).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ trigger: "keyboard", outcome: "empty" }),
  );
});
