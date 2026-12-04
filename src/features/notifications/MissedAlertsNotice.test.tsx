// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { PluginRuntime } from "../../plugins/runtime";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { provideNavigation } from "../navigation/service";
import { MissedAlertsNotice } from "./MissedAlertsNotice";
import { NotificationsService } from "./service";

// The toast's swipe handling captures the pointer, which jsdom lacks.
HTMLElement.prototype.setPointerCapture ??= () => {};

const contexts: Context[] = [];
afterEach(async () => {
  cleanup();
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
  localStorage.clear();
});

async function deniedAlert() {
  const ctx = new Context();
  contexts.push(ctx);
  const runtime = new PluginRuntime(ctx, async () => ({ apply() {} }));
  ctx.effect(() => () => runtime.dispose());
  const openSettings = vi.fn(async () => {});
  const service = new NotificationsService(
    ctx,
    provideNavigation(ctx).navigation,
    {
      label: "Test",
      permission: async () => "denied",
      requestPermission: async () => "denied",
      openSettings,
      show: vi.fn(async () => {}),
      dispose() {},
    },
  );
  service.selectViewer("a".repeat(64));
  render(<MissedAlertsNotice notifications={service} />, {
    wrapper: ToastProvider,
  });
  await service.admit(
    "mention",
    "Mentions",
    { sourceKey: "missed", target: { version: 1, kind: "settings" } },
    () => true,
    () => true,
  );
  return { service, openSettings };
}

it("sends a denied alert's owner to System Settings", async () => {
  const { openSettings } = await deniedAlert();
  await userEvent
    .setup()
    .click(await screen.findByRole("button", { name: "Open System Settings" }));
  expect(openSettings).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(
      screen.queryByText("Notifications are off for Buzz"),
    ).not.toBeInTheDocument(),
  );
});

it("turns desktop alerts off for an owner who doesn't want them", async () => {
  const { service } = await deniedAlert();
  await userEvent
    .setup()
    .click(
      await screen.findByRole("button", { name: "Turn off desktop alerts" }),
    );
  expect(service.snapshot().preferences.enabled).toBe(false);
  await waitFor(() =>
    expect(
      screen.queryByText("Notifications are off for Buzz"),
    ).not.toBeInTheDocument(),
  );
});
