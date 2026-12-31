// A card someone shared as a picture in a message, an agent's or a team's:
// reading what it holds, and its frame in the message's preview rail, laid out
// wide in the large slot or as a small card, with an explicit action.
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { MAX_PNG_BYTES } from "../../features/agents/agent-share";
import type { AttachmentRendererProps } from "../../features/conversation/contracts";
import { SmallCard } from "../../features/messages/SmallCard";
import { Button } from "../../shared/design-system/ui/Button";
import {
  StillFrame,
  useStillFrame,
} from "../../shared/design-system/ui/StillFrame";
import cardStyles from "./AgentCard.module.css";
import styles from "./AgentCardAttachment.module.css";

/** What a card holds nothing in, as opposed to a read that failed. */
class NotACard extends Error {}

/** The card's bytes, refused past the card limit as they arrive: a message
 * shows its card unasked, so its sender can't make it read more. */
async function cardBytes(response: Response) {
  if (Number(response.headers.get("content-length")) > MAX_PNG_BYTES) {
    await response.body?.cancel();
    throw new NotACard();
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No body");
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Blob(chunks, { type: "image/png" });
    size += value.byteLength;
    if (size > MAX_PNG_BYTES) {
      await reader.cancel();
      throw new NotACard();
    }
    chunks.push(value);
  }
}

/** Reads the card at `source` with `read`, which must be stable, and tracks
 * whether its add dialog is open. */
export function useSharedCard<T>(
  source: string,
  read: (file: Blob) => Promise<T>,
) {
  // `undefined` while the card is read; `null` when it holds nothing.
  const [shared, setShared] = useState<T | null>();
  // A read that failed, such as offline, is tried again when chosen.
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retried = useRef(false);
  const [adding, setAdding] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Choosing a card whose read failed reads it again.
  useEffect(() => {
    const controller = new AbortController();
    setShared(undefined);
    setFailed(false);
    fetch(source, { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return cardBytes(response);
      })
      .then((bytes) =>
        read(bytes).catch(() => {
          throw new NotACard();
        }),
      )
      .then(
        (value) => {
          if (controller.signal.aborted) return;
          setShared(value);
          // It was chosen while it could not be read.
          if (retried.current) setAdding(true);
          retried.current = false;
        },
        (reason) => {
          if (controller.signal.aborted) return;
          retried.current = false;
          if (reason instanceof NotACard) setShared(null);
          else setFailed(true);
        },
      );
    return () => controller.abort();
  }, [source, read, attempt]);
  const waiting = !shared && !failed;
  return {
    shared,
    failed,
    waiting,
    adding,
    /** Opens the add dialog, or reads a card that failed again. */
    act() {
      if (waiting) return;
      if (!failed) return setAdding(true);
      retried.current = true;
      setAttempt((value) => value + 1);
    },
    close: () => setAdding(false),
  };
}

/** The picture a file that holds no card is. */
export const NotCardPicture = ({
  source,
  name,
}: {
  source: string;
  name: string;
}) => <img className={styles.picture} src={source} alt={name} />;

export function SharedCard({
  card: { failed, waiting, act },
  source,
  size,
  onRemove,
  add,
  trigger,
  name,
  caption,
  picture,
  icon,
  artwork,
  detail,
  description,
}: Pick<AttachmentRendererProps, "source" | "size" | "onRemove"> & {
  card: Pick<ReturnType<typeof useSharedCard>, "failed" | "waiting" | "act">;
  /** The action's label, such as "Add agent". */
  add: string;
  trigger: RefObject<HTMLButtonElement | null>;
  name: string;
  /** The small card's line under the name. */
  caption?: string | undefined;
  /** The small card's picture. */
  picture?: string | undefined;
  icon: ReactNode;
  /** The large card's backdrop and portraits. */
  artwork: ReactNode;
  /** The large card's line under the name. */
  detail?: ReactNode;
  description?: string | undefined;
}) {
  const still = useStillFrame(picture);
  const small = size === "small";
  const action = (
    <Button
      ref={trigger}
      variant="prominent"
      size="sm"
      aria-label={`${failed ? "Try again" : add}: ${name}`}
      aria-haspopup="dialog"
      disabled={waiting}
      onClick={act}
    >
      {failed ? (small ? "Try again" : "Couldn’t load. Try again") : add}
    </Button>
  );
  if (small)
    return (
      <SmallCard
        url={source}
        open={() => {
          act();
          return true;
        }}
        title={name}
        caption={caption}
        image={still ? undefined : picture}
        icon={
          still && picture ? (
            <span className={styles.still}>
              <StillFrame key={picture} src={picture} fallback={icon} />
            </span>
          ) : (
            icon
          )
        }
        status={failed ? "Couldn’t load" : undefined}
        statusTone="danger"
        loading={waiting}
        action={action}
        dismiss={onRemove && (async () => onRemove())}
      />
    );
  return (
    <div className={styles.large}>
      {artwork}
      <span className={styles.text}>
        <span className={`${cardStyles.name} text-label`}>{name}</span>
        {detail && <span className={cardStyles.detail}>{detail}</span>}
        {description && (
          <span className={`${styles.description} text-body-sm`}>
            {description}
          </span>
        )}
        {action}
      </span>
    </div>
  );
}
