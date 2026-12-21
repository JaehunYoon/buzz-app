import { useSyncExternalStore } from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { pendingMentionAccess } from "./mention-review";
import type { Agents } from "./types";

export function MentionAccessReview({ agents }: { agents: Agents }) {
  const request = useSyncExternalStore(agents.subscribe, () =>
    pendingMentionAccess(agents),
  );
  if (!request) return null;
  const profiles = agents
    .relay(request.key)
    ?.snapshot()
    .session?.profiles.snapshot();
  return (
    <Dialog
      open
      title="Allow channel requests?"
      description={`${request.plugin} wants to change who can instruct ${request.agent} in ${request.community} on this device.`}
      onOpenChange={(open) => {
        if (!open) request.decide(false);
      }}
      actions={
        <>
          <Button onClick={() => request.decide(false)}>Cancel</Button>
          <Button variant="primary" onClick={() => request.decide(true)}>
            Allow requests
          </Button>
        </>
      }
    >
      <div className="grid gap-3 text-body-sm">
        {request.senders === "members" ? (
          <p>
            Anyone in a channel with this agent can give it work by mentioning
            it.
          </p>
        ) : (
          <>
            <p>
              These people can give the agent work by mentioning it in a shared
              channel.
            </p>
            <ul>
              {request.senders.map((key) => (
                <li className="break-all" key={key}>
                  {profiles?.get(key)?.name} {key}
                </li>
              ))}
            </ul>
          </>
        )}
        <p>
          They can ask the agent to use its files, accounts and connected tools
          without your approval for each action. This replaces any previous
          channel access grant.
        </p>
      </div>
    </Dialog>
  );
}
