import { claudeAuthV1 } from "#buzz-claude-auth-policy";
import type { ComponentProps } from "react";
import type * as stock from "./auth";
import type { ClaudeAuthControlsV1, ClaudeAuthPolicyV1 } from "./auth-contract";
import { DistributorClaudeAuth } from "./auth-distributor";
import type { Spawn } from "./claude";
import type { ClaudeNative } from "./native";
import type { ClaudeSetup } from "./setup";

const policy: ClaudeAuthPolicyV1 = claudeAuthV1;

export const leadsHarnesses = policy.leadsHarnesses ?? false;
export const PROTECTED_NEEDS = policy.protectedNeeds;
export const refusedByBuzz = (error: string) =>
  policy.refusedByBuzz?.(error) ?? false;

export const createClaudeAuth = (
  spawn: Spawn | undefined,
  native?: ClaudeNative,
) => new DistributorClaudeAuth(policy, spawn, native);

function controls(setup: ClaudeSetup): ClaudeAuthControlsV1 {
  return {
    subscribe: setup.subscribe,
    signingIn: () => setup.snapshot().running === "sign-in",
    startSignIn: () => setup.run("sign-in"),
    answer: (text) => setup.answer(text),
    cancel: () => {
      void setup.cancel();
    },
    refresh: () => setup.check(),
    saveReviewCredential: (value, signal) => {
      if (!(setup.auth instanceof DistributorClaudeAuth))
        throw new Error("The review credential is unavailable");
      return setup.auth.saveReviewCredential(value, signal);
    },
  };
}

export const SignIn = ({
  setup,
  ...props
}: ComponentProps<typeof stock.SignIn>) => (
  <policy.SignIn controls={controls(setup)} {...props} />
);

export const StandaloneSignIn = (props: ComponentProps<typeof SignIn>) => (
  <SignIn {...props} variant="compact" />
);

export const SignedIn = ({
  setup,
  ...props
}: ComponentProps<typeof stock.SignedIn>) =>
  policy.SignedIn ? (
    <policy.SignedIn controls={controls(setup)} {...props} />
  ) : null;

export const Missing = policy.Missing;
