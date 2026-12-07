import { useRef, useState, useEffect } from "react";
import type { HuddleDestination } from "../../features/huddle/bridge";
import type {
  HuddleJoinTranscription,
  Huddles,
} from "../../features/huddle/service";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { Switch } from "../../shared/design-system/ui/Switch";

export function HuddleJoinDialog({
  policy,
  channelName,
  close,
  join,
  returnFocus,
}: {
  policy: HuddleJoinTranscription;
  channelName: string;
  close(): void;
  returnFocus?: HTMLElement | undefined;
  join(consent?: HuddleJoinTranscription): void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const [transcribe, setTranscribe] = useState(policy.defaultOn ?? false);
  const destination =
    policy.mode === "room"
      ? "the private Huddle chat"
      : `the original conversation in ${channelName}`;
  return (
    <AlertDialog
      title="Join Huddle?"
      description={`With transcription on, Buzz sends your microphone audio to your speech-to-text provider and posts your transcript to ${destination}.`}
      initialFocus={cancel}
      finalFocus={
        returnFocus &&
        (() => (returnFocus.isConnected ? returnFocus : undefined))
      }
      onClose={close}
      actions={
        <>
          <Button ref={cancel} onClick={close}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={() => join(transcribe ? policy : undefined)}
          >
            Join Huddle
          </Button>
        </>
      }
    >
      <Switch
        label="Transcribe my audio"
        checked={transcribe}
        onCheckedChange={setTranscribe}
      />
    </AlertDialog>
  );
}

export function useHuddleJoin(huddles: Huddles, target: string) {
  const lookup = useRef<
    { target: string; request: AbortController } | undefined
  >(undefined);
  const [choice, setChoice] = useState<{
    target: string;
    destination: HuddleDestination;
    policy: HuddleJoinTranscription;
    returnFocus?: HTMLElement | undefined;
    join(consent?: HuddleJoinTranscription): void;
    close(): void;
  }>();
  useEffect(() => {
    const pending = lookup.current;
    if (pending && pending.target !== target) pending.request.abort();
  }, [target]);
  useEffect(() => () => lookup.current?.request.abort(), []);
  const ask = (
    destination: HuddleDestination,
    room: string,
    available: () => boolean,
    {
      onJoin,
      onClose,
      returnFocus,
    }: {
      onJoin?(): void;
      onClose?(): void;
      returnFocus?: HTMLElement | undefined;
    } = {},
  ) => {
    lookup.current?.request.abort();
    const request = new AbortController();
    lookup.current = { target, request };
    setChoice(undefined);
    const close = () => {
      request.abort();
      setChoice(undefined);
      onClose?.();
    };
    const join = (consent?: HuddleJoinTranscription) => {
      if (request.signal.aborted) return;
      const allowed = available();
      close();
      if (!allowed) return;
      void huddles.join(destination, room, consent);
      onJoin?.();
    };
    void huddles
      .joinTranscription(destination, room, request.signal)
      .catch(() => undefined)
      .then((policy) => {
        if (request.signal.aborted) return;
        if (!available()) return close();
        if (policy)
          setChoice({ target, destination, policy, returnFocus, join, close });
        else join();
      });
  };
  return {
    ask,
    dialog: choice?.target === target && (
      <HuddleJoinDialog
        policy={choice.policy}
        channelName={choice.destination.channelName}
        returnFocus={choice.returnFocus}
        join={choice.join}
        close={choice.close}
      />
    ),
  };
}
