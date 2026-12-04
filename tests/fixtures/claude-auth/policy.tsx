import type { ClaudeAuthPolicyV1 } from "../../../src/bundled/claude-code/auth-contract";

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
  SignIn: ({ controls }) => (
    <button type="button" onClick={() => void controls.startSignIn()}>
      Connect Example
    </button>
  ),
  Missing: () => <p>Connect an Example account.</p>,
} satisfies ClaudeAuthPolicyV1;
