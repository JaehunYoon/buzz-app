import { invoke, isTauri } from "@tauri-apps/api/core";
import type { ClaudeAuthPolicyV1 } from "./auth-contract";
import { readClaudeAuthStatus } from "./auth-status";
import type { ClaudeLaunch, Spawn } from "./claude";
import type { ClaudeNative } from "./native";

type Connection = Readonly<{ account?: string }>;
type Review = NonNullable<ClaudeLaunch["review"]>;

export class DistributorClaudeAuth {
  private probe: Promise<Connection | undefined> | undefined;
  private eligible: boolean | undefined;
  private lastAnswer: boolean | undefined;
  private readonly listeners = new Set<() => void>();

  readonly signIn: (
    run: (id: string, args: readonly string[], label: string) => Promise<void>,
  ) => Promise<void>;

  readonly Settings = undefined;

  constructor(
    private readonly policy: ClaudeAuthPolicyV1,
    private readonly spawn: Spawn | undefined,
    private readonly native: Pick<ClaudeNative, "reviewHome"> | undefined,
  ) {
    this.eligible = spawn ? undefined : false;
    this.signIn = (run) =>
      policy.signIn((args, label) => run("claude", args, label));
  }

  get attentionLabel() {
    return this.policy.attentionLabel;
  }
  get needs() {
    return this.policy.needs;
  }
  get usesOwnSetup() {
    return this.lastAnswer === true;
  }
  get protectedEligible() {
    return this.eligible;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  check() {
    const spawn = this.spawn;
    if (!spawn) return Promise.resolve(undefined);
    this.eligible = undefined;
    const probe = readClaudeAuthStatus(spawn)
      .then((status) => {
        const connection = this.policy.connection(status);
        if (this.probe === probe) {
          const eligible = !!connection;
          const changed =
            this.lastAnswer !== undefined && this.lastAnswer !== eligible;
          this.eligible = this.lastAnswer = eligible;
          if (changed) for (const listener of this.listeners) listener();
        }
        return connection;
      })
      .catch((error: unknown) => {
        if (this.probe === probe) this.probe = undefined;
        throw error;
      });
    this.probe = probe;
    return probe;
  }

  async protectedReady() {
    if (this.eligible !== undefined) return this.eligible;
    let probe = this.probe ?? this.check();
    const unknown = () => undefined;
    await probe.catch(unknown);
    while (this.probe && this.probe !== probe) {
      probe = this.probe;
      await probe.catch(unknown);
    }
    if (this.eligible === undefined)
      throw new Error("Claude couldn't say whether it is set up");
    return this.eligible;
  }

  // The distributor uses Claude's sign-in for agents. The separate review
  // credential is selected only when ClaudeSetup starts a review.
  authorize(spawn: Spawn, _required?: boolean) {
    return spawn;
  }

  has(): Promise<boolean> {
    return this.native && isTauri()
      ? invoke("claude_review_credential_status")
      : Promise.resolve(false);
  }

  async saveReviewCredential(value: string, signal?: AbortSignal) {
    if (!this.native || !isTauri())
      throw new Error("Claude reviews need the desktop app");
    signal?.throwIfAborted();
    await invoke("claude_review_credential_set", { value });
  }

  // The legacy overlay calls save() through ClaudeSetup. Keep that shape
  // until distributors can drop the overlay for all supported revisions.
  async save(value: string, signal?: AbortSignal) {
    await this.saveReviewCredential(value, signal);
    return "Saved the Claude review credential.";
  }

  async review(): Promise<Review> {
    if (!(await this.has()) || !this.native)
      throw new Error(this.policy.reviewNeeds);
    return {
      home: await this.native.reviewHome(),
      env: {},
      secret: "claude-review-oauth-token",
    };
  }

  explain(error: string) {
    return this.policy.explain?.(error) ?? error;
  }
  explainTurn(error: string, settings: string) {
    return this.policy.explain?.(error, settings) ?? error;
  }
}
