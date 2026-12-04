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
  const canAnswer = !!code.trim() && !disabled && !readOnly;
  const submitCode = () => {
    if (!canAnswer) return;
    void controls.answer(code);
    setCode("");
  };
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
    <div>
      <label>
        Example code
        <input
          disabled={disabled || readOnly}
          value={code}
          onChange={(event) => setCode(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            submitCode();
          }}
        />
      </label>
      <button type="button" disabled={!canAnswer} onClick={submitCode}>
        Continue
      </button>
      {variant === "compact" && (
        <button type="button" onClick={controls.cancel}>
          Cancel sign-in
        </button>
      )}
    </div>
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
