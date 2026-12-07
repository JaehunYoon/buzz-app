import type { AudioSettingsState } from "../../features/huddle/audio-settings";
import type {
  HuddleRoutingOption,
  HuddleSnapshot,
} from "../../features/huddle/service";
import { Button } from "../../shared/design-system/ui/Button";
import { Switch } from "../../shared/design-system/ui/Switch";
import { GearIcon } from "../../shared/design-system/icons";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Select } from "../../shared/design-system/ui/Select";
import {
  PopoverRoot,
  PopoverTrigger,
  PopoverPopup,
  PopoverTitle,
} from "../../shared/design-system/ui/Popover";

export function HuddleAudioSettings({
  state,
  compact = false,
  quiet = false,
  refresh,
  select,
  routing,
  setRouting,
  transcriptionEnabled,
  transcriptionAvailable,
  setTranscription,
}: {
  state: AudioSettingsState | undefined;
  compact?: boolean;
  quiet?: boolean;
  routing?: HuddleSnapshot["routing"];
  setRouting(option: HuddleRoutingOption, enabled: boolean): void;
  transcriptionEnabled?: boolean | undefined;
  transcriptionAvailable?: boolean | undefined;
  setTranscription?(enabled: boolean): void;
  refresh(): void;
  select(kind: "input" | "output", id: string): void;
}) {
  return (
    <PopoverRoot>
      <PopoverTrigger
        render={
          <IconButton
            size={compact ? "toolbar" : "large"}
            shape={compact ? "control" : "round"}
            variant={compact || quiet ? "ghost" : "subtle"}
            aria-label="Audio settings"
            title="Audio settings"
            icon={
              <GearIcon
                size={compact ? 16 : 22}
                className={quiet ? "text-secondary" : undefined}
              />
            }
          />
        }
      />
      <PopoverPopup align="start" size="compact">
        <div className="flex flex-col gap-3">
          <PopoverTitle>Audio settings</PopoverTitle>
          {setTranscription && (
            <Switch
              label="Transcription"
              checked={transcriptionEnabled === true}
              disabled={!transcriptionAvailable}
              onCheckedChange={setTranscription}
            />
          )}
          {routing && (
            <>
              <Switch
                label="Direct audio with local agents"
                checked={routing.directAudio}
                onCheckedChange={(enabled) =>
                  setRouting("directAudio", enabled)
                }
              />
              <Switch
                label="Let agents hear each other"
                checked={routing.agentCrossTalk}
                onCheckedChange={(enabled) =>
                  setRouting("agentCrossTalk", enabled)
                }
              />
              <Switch
                label="Show partial transcripts"
                checked={routing.liveTranscript}
                onCheckedChange={(enabled) =>
                  setRouting("liveTranscript", enabled)
                }
              />
            </>
          )}
          {state ? (
            <>
              {(["input", "output"] as const).map((kind) => {
                const devices = kind === "input" ? state.inputs : state.outputs;
                const selected = state[kind];
                const unavailable =
                  selected && !devices.some((device) => device.id === selected);
                return (
                  <Select
                    key={kind}
                    label={kind === "input" ? "Microphone" : "Speakers"}
                    variant="field"
                    value={selected}
                    readOnly={state.busy}
                    disabled={kind === "output" && !state.outputSupported}
                    description={
                      kind === "output" && !state.outputSupported
                        ? "Uses your system’s selected speakers."
                        : undefined
                    }
                    groups={[
                      {
                        label: "",
                        options: [
                          { value: "", label: "System default" },
                          ...devices.map((device) => ({
                            value: device.id,
                            label: device.label,
                          })),
                          ...(unavailable
                            ? [
                                {
                                  value: selected,
                                  label: "Unavailable device",
                                  disabled: true,
                                },
                              ]
                            : []),
                        ],
                      },
                    ]}
                    onValueChange={(id) => select(kind, id)}
                  />
                );
              })}
              {state.busy && (
                <p role="status" className="text-caption text-secondary">
                  Switching device…
                </p>
              )}
              {state.error && (
                <>
                  <p role="alert" className="text-caption text-secondary">
                    {state.error}
                  </p>
                  <Button size="sm" onClick={refresh}>
                    Refresh audio devices
                  </Button>
                </>
              )}
            </>
          ) : (
            <p role="status" className="text-body-sm text-secondary">
              Audio settings aren’t available for this call.
            </p>
          )}
        </div>
      </PopoverPopup>
    </PopoverRoot>
  );
}
