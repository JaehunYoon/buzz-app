import { ClaudeAuth } from "./auth";
import type { DistributorClaudeAuth } from "./auth-distributor";
import type { Spawn } from "./claude";
import type { ClaudeNative } from "./native";

// Keep the default entry on auth.tsx during the transition for packagers
// that still use a source overlay.
export {
  leadsHarnesses,
  Missing,
  PROTECTED_NEEDS,
  refusedByBuzz,
  SignedIn,
  SignIn,
  SignIn as StandaloneSignIn,
} from "./auth";

export function createClaudeAuth(
  spawn: Spawn | undefined,
  native?: ClaudeNative,
): ClaudeAuth | DistributorClaudeAuth {
  return new ClaudeAuth(spawn, native);
}
