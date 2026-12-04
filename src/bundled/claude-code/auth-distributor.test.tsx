// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSyncExternalStore } from "react";
import { afterEach, expect, it } from "vitest";
import { claudeAuthV1 } from "../../../tests/fixtures/claude-auth/policy";
import type {
  ClaudeAuthControlsV1,
  ClaudeSignInPropsV1,
} from "./auth-contract";
import { DistributorClaudeAuth } from "./auth-distributor";
import type { Spawn } from "./claude";

afterEach(cleanup);

it("retries a failed setup probe when checking protected readiness", async () => {
  let offline = true;
  const spawn: Spawn = async (_, options) => {
    if (offline) throw new Error("CLI unavailable");
    options?.onStdout?.(
      JSON.stringify({ loggedIn: true, account: "Example account" }),
    );
    return {
      write: async () => undefined,
      end: async () => undefined,
      kill: async () => undefined,
      exited: Promise.resolve(0),
    };
  };
  const auth = new DistributorClaudeAuth(claudeAuthV1, spawn, undefined);
  await expect(auth.check()).rejects.toThrow("CLI unavailable");
  expect(auth.protectedEligible).toBeUndefined();

  offline = false;
  await expect(auth.protectedReady()).resolves.toBe(true);
});

it("reports protected setup as unavailable without a native Claude process", async () => {
  const auth = new DistributorClaudeAuth(claudeAuthV1, undefined, undefined);
  await expect(auth.check()).resolves.toBeUndefined();
  expect(auth.protectedEligible).toBe(false);
  await expect(auth.protectedReady()).resolves.toBe(false);
});

it.each([undefined, "full", "dialog", "compact"] as const)(
  "uses one start and cancel control in the %s sign-in surface",
  async (variant) => {
    let signingIn = false;
    let answer: string | undefined;
    const listeners = new Set<() => void>();
    const update = (running: boolean) => {
      signingIn = running;
      for (const listener of listeners) listener();
    };
    const controls: ClaudeAuthControlsV1 = {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      signingIn: () => signingIn,
      startSignIn: async () => update(true),
      answer: async (code) => {
        answer = code;
      },
      cancel: () => update(false),
      refresh: async () => {},
      saveReviewCredential: async () => {},
    };
    const { SignIn } = claudeAuthV1;
    const props: ClaudeSignInPropsV1 = { controls, variant };
    function Surface() {
      const running = useSyncExternalStore(
        controls.subscribe,
        controls.signingIn,
      );
      return (
        <>
          {variant !== "compact" &&
            (running ? (
              <button type="button" onClick={controls.cancel}>
                Cancel sign-in
              </button>
            ) : (
              <button type="button" onClick={() => void controls.startSignIn()}>
                Sign in
              </button>
            ))}
          <SignIn {...props} />
        </>
      );
    }

    const user = userEvent.setup();
    render(<Surface />);
    await user.click(screen.getByRole("button", { name: /sign in|connect/i }));
    expect(
      screen.queryByRole("button", { name: /sign in|connect/i }),
    ).toBeNull();
    await user.type(
      screen.getByRole("textbox", { name: "Example code" }),
      "1234",
    );
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(answer).toBe("1234");
    await user.click(screen.getByRole("button", { name: "Cancel sign-in" }));
    expect(screen.queryByRole("textbox", { name: "Example code" })).toBeNull();
    expect(
      screen.getByRole("button", { name: /sign in|connect/i }),
    ).toBeVisible();
  },
);
