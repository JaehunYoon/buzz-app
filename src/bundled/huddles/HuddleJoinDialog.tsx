import { useRef, useState, useEffect } from "react";
import type { HuddleDestination } from "../../features/huddle/bridge";
import type {
  HuddleJoinTranscription,
  Huddles,
} from "../../features/huddle/service";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";

export function HuddleJoinDialog({
  policy,
  channelName,
  close,
  join,
}: {
  policy: HuddleJoinTranscription;
  channelName: string;
  close(): void;
  join(consent?: HuddleJoinTranscription): void;
}) {
  const without = useRef<HTMLButtonElement>(null);
  const destination =
    policy.mode === "room"
      ? "the private Huddle chat"
      : `the original conversation in ${channelName}`;
  return (
    <AlertDialog
      title="Join Huddle?"
      description={`The host suggests joining ${policy.defaultOn ? "with" : "without"} transcription. If you opt in, Buzz sends your microphone audio to your speech-to-text provider and posts your transcript to ${destination}.`}
      initialFocus={without}
      onClose={close}
      actions={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button
            ref={without}
            variant={policy.defaultOn ? "subtle" : "primary"}
            onClick={() => join()}
          >
            Join without transcription
          </Button>
          <Button
            variant={policy.defaultOn ? "primary" : "subtle"}
            onClick={() => join(policy)}
          >
            Join with transcription
          </Button>
        </>
      }
    />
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
    { onJoin, onClose }: { onJoin?(): void; onClose?(): void } = {},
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
        if (policy) setChoice({ target, destination, policy, join, close });
        else join();
      });
  };
  return {
    ask,
    dialog: choice?.target === target && (
      <HuddleJoinDialog
        policy={choice.policy}
        channelName={choice.destination.channelName}
        join={choice.join}
        close={choice.close}
      />
    ),
  };
}
