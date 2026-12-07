// The production Bestie tab, Self-review host and Attention Interest row
// side by side, over the production agents service (./self-review-io.ts):
// each switch and menu saves through it, and both panels read the agent back
// from it. The model is a stand-in that is never called.
import { useRef, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { bestieTab } from "../../src/bundled/bestie/BestieTab";
import { memory, withFeature } from "../../src/bundled/bestie/features";
import { startSelfReview } from "../../src/bundled/bestie/self-review-host";
import { createAttentionComponents } from "../../src/bundled/watching/Tab";
import "../../src/shared/styles/globals.css";
import { relay, start } from "./self-review-io";

const SLUG = "interest/bestie-self-review";
const { service, key, bestie, attention } = await start(
  withFeature("Be brief.", memory, true),
);
// Nothing here opens another view.
const navigation = { open: async () => {} } as never;
// Claude with a saved API key, as far as Self-review can tell.
const completion = {
  modelChoices: async () => [
    { runtime: "buzz.claude-code", models: [{ id: "fixture" }] },
  ],
  complete: async () => {
    throw new Error("Unexpected model call");
  },
};
const review = startSelfReview(
  relay,
  bestie,
  completion as never,
  new AbortController().signal,
);
const Tab = bestieTab(
  relay,
  bestie,
  navigation,
  { has: () => false, subscribe: () => () => {} },
  review,
).component;
const { Interest } = createAttentionComponents({
  relay,
  agents: attention,
  navigation,
});
// What the spec reads besides the screen: the Interest the service saved, and
// whether Self-review counts as on.
const agent = () => {
  const found = service.find(key);
  if (!found) throw new Error("The agent is gone");
  return found;
};
Object.assign(window, {
  selfReview: () => ({
    interest: agent().attention[SLUG]?.value ?? null,
    enabled: review.enabled(agent()),
  }),
});

function Settings() {
  useSyncExternalStore(
    (listener) => service.subscribe(listener),
    () => service.snapshot(),
  );
  const current = agent();
  const focus = useRef<HTMLElement>(null);
  const interest = current.attention[SLUG];
  const session = relay.snapshot().session;
  return (
    <main style={{ display: "grid", gridTemplateColumns: "1fr 1fr" }}>
      <section aria-label="Bestie settings" className="grid gap-6 p-4">
        <Tab agent={current} />
      </section>
      <section aria-label="Attention settings" className="p-4">
        {interest && session && (
          <Interest
            object={interest}
            agent={current}
            subscriptions={[]}
            name={(pubkey: string) => pubkey}
            find={() => undefined}
            returnFocus={focus as never}
            session={session}
            scope={relay.snapshot().scope ?? ""}
          />
        )}
      </section>
    </main>
  );
}
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<Settings />);
