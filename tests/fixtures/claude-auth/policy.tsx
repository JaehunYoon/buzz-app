import type {
  ClaudeAuthPolicyV1,
  ClaudeSignInPropsV1,
} from "#buzz-claude-auth-contract";
import { useState, useSyncExternalStore } from "react";

function SignIn({
  controls,
  disabled,
  readOnly,
  variant = "full",
}: ClaudeSignInPropsV1) {
  const signingIn = useSyncExternalStore(
    controls.subscribe,
    controls.signingIn,
  );
  const [code, setCode] = useState("");
  if (!signingIn) {
    return variant === "compact" ? (
      <button
        type="button"
        disabled={disabled || readOnly}
        onClick={() => void controls.startSignIn()}
      >
        Connect Example
      </button>
    ) : null;
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void controls.answer(code);
        setCode("");
      }}
    >
      <label>
        Example code
        <input
          disabled={disabled || readOnly}
          value={code}
          onChange={(event) => setCode(event.currentTarget.value)}
        />
      </label>
      <button type="submit" disabled={!code.trim() || disabled || readOnly}>
        Continue
      </button>
      {variant === "compact" && (
        <button type="button" onClick={controls.cancel}>
          Cancel sign-in
        </button>
      )}
    </form>
  );
}

export const claudeAuthV1 = {
  leadsHarnesses: true,
  attentionLabel: "Connect Example",
  needs: "needs an Example account",
  protectedNeeds: "Connect an Example account for protected agents.",
  reviewNeeds: "Save a credential for Example reviews.",
  connection: ({ status, exitCode }) => {
    if (exitCode === 1 && status.loggedIn === false) return undefined;
    if (
      exitCode === 0 &&
      status.loggedIn === true &&
      typeof status.account === "string"
    )
      return { account: status.account };
    throw new Error("Could not check the Example sign-in");
  },
  signIn: (run) => run(["auth", "login"], "Connect Example"),
  SignIn,
  Missing: () => <p>Connect an Example account.</p>,
} satisfies ClaudeAuthPolicyV1;
