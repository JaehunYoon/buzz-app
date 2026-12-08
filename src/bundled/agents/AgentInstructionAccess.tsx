import { useRef, useState } from "react";
import type { Agent, Agents } from "../../features/agents/service";
import type { InstructionAccess } from "../../features/agents/instruction-access";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { Select } from "../../shared/design-system/ui/Select";
import { formatPublicKey } from "../../shared/identity/public-key";
import { AgentShareRecipients, type ShareTarget } from "./AgentShareRecipients";

const options = [
  {
    label: "Instruction access",
    options: [
      { value: "owner-only", label: "Only me (default)" },
      { value: "anyone", label: "Anyone" },
      { value: "allowlist", label: "Selected people" },
    ],
  },
];

export function AgentInstructionAccess({
  agent,
  agents,
}: {
  agent: Agent;
  agents: Agents;
}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState("owner-only");
  const [chosen, setChosen] = useState<ShareTarget[]>([]);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLElement>(null);
  const access = agents.instructionAccess?.(agent.key) ?? "owner-only";
  const selected = typeof access === "string" ? access : "allowlist";
  const session = agents.relay(agent.key)?.snapshot().session;
  const save = async () => {
    if (!agents.setInstructionAccess) return;
    setSaving(true);
    try {
      const policy: InstructionAccess =
        mode === "allowlist"
          ? chosen.map((item) => item.id)
          : mode === "anyone"
            ? "anyone"
            : "owner-only";
      await agents.setInstructionAccess(agent.key, policy);
      setOpen(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <PreferenceRow
        title="Who can send instructions"
        subtitle={
          options[0]?.options.find((item) => item.value === selected)?.label
        }
        trailing={
          <Button
            size="compact"
            variant="outline"
            aria-label="Edit who can send instructions"
            disabled={!session}
            onClick={() => {
              setMode(selected);
              setChosen(
                typeof access === "string"
                  ? []
                  : access.map((id) => ({
                      kind: "person",
                      id,
                      name:
                        session?.profiles.snapshot().get(id)?.name ||
                        formatPublicKey(id) ||
                        id,
                    })),
              );
              setQuery("");
              setError("");
              setOpen(true);
            }}
          >
            Edit
          </Button>
        }
      />
      {open && session && (
        <Dialog
          open
          title="Who can send instructions"
          description="Choose who can mention this agent in channels in this community on this device. Direct messages keep their existing access."
          preventClose={saving}
          onOpenChange={setOpen}
          actions={
            <>
              <Button disabled={saving} onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={saving || (mode === "allowlist" && !chosen.length)}
                onClick={save}
              >
                Save changes
              </Button>
            </>
          }
        >
          <div className="grid gap-3">
            <Select
              label="Instruction access"
              value={mode}
              groups={options}
              disabled={saving}
              onValueChange={setMode}
            />
            {mode !== "owner-only" && (
              <p>
                People you allow can use this agent’s files, accounts, and
                connected tools.
              </p>
            )}
            {mode === "allowlist" && (
              <AgentShareRecipients
                peopleOnly
                session={session}
                query={query}
                chosen={chosen}
                sends={0}
                disabled={saving}
                inputRef={inputRef}
                onQueryChange={setQuery}
                onChange={setChosen}
              />
            )}
            {error && <p role="alert">{error}</p>}
          </div>
        </Dialog>
      )}
    </>
  );
}
