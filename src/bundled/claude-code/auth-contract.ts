// Build-time contract for a distributor's trusted Claude sign-in module.
import type { ComponentType, ReactNode } from "react";

export type ClaudeAuthControlsV1 = Readonly<{
  subscribe(listener: () => void): () => void;
  signingIn(): boolean;
  startSignIn(): Promise<void>;
  answer(text: string): Promise<void> | undefined;
  cancel(): void;
  refresh(): Promise<void>;
  saveReviewCredential(value: string, signal?: AbortSignal): Promise<void>;
}>;

export type ClaudeSignInPropsV1 = Readonly<{
  controls: ClaudeAuthControlsV1;
  disabled?: boolean | undefined;
  readOnly?: boolean | undefined;
  /** Compact provides the idle start button and inline cancel. Full (the
   * default) and dialog share the host's start and dismiss controls. Show
   * any inputs the CLI needs while controls.signingIn() is true. */
  variant?: "full" | "compact" | "dialog" | undefined;
  onSaved?: (() => void) | undefined;
  active?: (() => boolean) | undefined;
  onSavingChange?: ((saving: boolean) => void) | undefined;
  render?: ((form: ReactNode) => ReactNode) | undefined;
}>;

export type ClaudeAuthPolicyV1 = Readonly<{
  leadsHarnesses?: boolean;
  attentionLabel: string;
  needs: string;
  protectedNeeds: string;
  reviewNeeds: string;
  /** Interpret `claude auth status --json`. Throw if Claude could not answer. */
  connection(
    result: Readonly<{
      status: Readonly<Record<string, unknown>>;
      exitCode: number | null;
    }>,
  ): Readonly<{ account?: string }> | undefined;
  /** Run an interactive step on Buzz's managed Claude CLI. */
  signIn(
    run: (args: readonly string[], label: string) => Promise<void>,
  ): Promise<void>;
  explain?(error: string, settings?: string): string;
  refusedByBuzz?(error: string): boolean;
  /** Buzz can render this inside a form. Use a non-form container and
   * type="button" for auth actions. Prevent implicit form submission when
   * handling Enter in an auth input. */
  SignIn: ComponentType<ClaudeSignInPropsV1>;
  /** Buzz can render this inside a form. The same rules as SignIn apply here. */
  SignedIn?: ComponentType<{
    controls: ClaudeAuthControlsV1;
    onSaved?: (() => void) | undefined;
  }>;
  Missing: ComponentType<{ openSettings?: (() => void) | undefined }>;
}>;
