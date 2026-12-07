import {
  AtIcon,
  ChatCircleIcon,
  CircleNotchIcon,
  LinkIcon,
  RobotIcon,
  XIcon,
} from "../icons/index";
import { useSyncExternalStore } from "react";

import type { ChipAddress, ChipKind } from "../chips/address";
import {
  CHIP_KIND_TRIGGER,
  type ChipFace,
  chipFaces,
} from "../chips/faceResolver";

import { Avatar } from "./Avatar";
import { PreviewCard } from "./PreviewCard";
import { IconButton } from "./IconButton";

/**
 * A reference to a person, agent, channel, message, or link, shown inline in a
 * sentence. A resolved chip composes PreviewCard; `onActivate` is reserved for
 * a surface that owns an explicit persistent view.
 */

const KIND_ICON: Partial<Record<ChipKind, typeof LinkIcon>> = {
  message: ChatCircleIcon,
  link: LinkIcon,
};

/** Subscribes to face changes so a rename repaints without a document edit. */
function useChipFace(address: ChipAddress, face?: ChipFace): ChipFace {
  return useSyncExternalStore(
    (listener) => (face ? () => {} : chipFaces.subscribe(listener)),
    () => face ?? chipFaces.get(address),
    () => face ?? chipFaces.get(address),
  );
}

export function InlineChip({
  address,
  face: suppliedFace,
  qualifier,
  interactive = true,
  onActivate,
  onRemove,
  removeDisabled = false,
}: {
  address: ChipAddress;
  /** Scoped display data supplied by a host that already owns identity lookup. */
  face?: ChipFace;
  /** Optional host-owned distinction; never part of the address or authored name. */
  qualifier?:
    | { text: string; accessibleLabel: string; reveal?: boolean }
    | undefined;
  /**
   * An inert rendering for places where even a preview would compete with the
   * surrounding interaction, such as a future editable document boundary.
   */
  interactive?: boolean;
  /** An explicit owner-provided action; previews never imply a deep-open. */
  onActivate?: (address: ChipAddress) => void;
  /** A staged reference can be removed without opening its destination. */
  onRemove?: (() => void) | undefined;
  removeDisabled?: boolean | undefined;
}) {
  const face = useChipFace(address, suppliedFace);
  const Icon = KIND_ICON[address.kind];
  const trigger = CHIP_KIND_TRIGGER[address.kind];
  const kind = accessibleKind(address.kind);
  // A resolved identity's avatar takes the sigil's place; a loading chip keeps
  // the sigil so its spinner has a box to borrow.
  const avatar =
    (address.kind === "person" || address.kind === "agent") &&
    face.resolved &&
    !face.loading
      ? face.avatarUrl
      : undefined;

  const content = (
    <>
      {Icon ? <Icon className="inline-chip-icon" aria-hidden="true" /> : null}
      <span className="inline-chip-label">
        {avatar ? (
          <>
            {/* The sigil stays in the chip's text, as without an avatar. */}
            <span className="sr-only">{trigger}</span>
            <span className="inline-chip-avatar">
              <Avatar
                src={avatar}
                alt=""
                fallback={face.label}
                fallbackContent={
                  address.kind === "agent" ? (
                    <RobotIcon aria-hidden="true" />
                  ) : (
                    <AtIcon aria-hidden="true" />
                  )
                }
                size="fill"
                shape={address.kind === "agent" ? "squircle" : "circle"}
              />
            </span>
          </>
        ) : trigger ? (
          // While the face resolves, a spinner borrows the sigil's box: the
          // glyph stays in the flow (painted transparent) so nothing shifts
          // when it returns. A kind without a sigil carries its icon instead.
          <span
            className="inline-chip-trigger"
            data-loading={face.loading || undefined}
          >
            {trigger}
            {face.loading ? (
              <CircleNotchIcon
                className="inline-chip-spinner"
                aria-hidden="true"
              />
            ) : null}
          </span>
        ) : null}
        {face.label}
      </span>
      {qualifier ? (
        <span
          className="inline-chip-qualifier"
          data-reveal={qualifier.reveal || undefined}
        >
          <span>{` ${qualifier.text}`}</span>
        </span>
      ) : null}
    </>
  );

  const accessibleName = face.loading
    ? `Resolving mention ${face.label}`
    : face.resolved
      ? `${kind} ${face.label}${qualifier ? `, ${qualifier.accessibleLabel}` : ""}`
      : `Unresolved ${kind.toLowerCase()}`;
  const state = face.loading
    ? "loading"
    : face.resolved
      ? "resolved"
      : "unresolved";

  if (onRemove) {
    return (
      // biome-ignore lint/a11y/useSemanticElements: A chip sits inside a paragraph; a fieldset cannot.
      <span
        data-buzz-ui=""
        className="inline-chip"
        data-kind={address.kind}
        data-state={state}
        role="group"
        aria-label={`Attached ${face.label}`}
      >
        {content}
        <IconButton
          variant="bare"
          size="xs"
          aria-label={`Remove attached ${face.label}`}
          disabled={removeDisabled}
          icon={<XIcon size={12} aria-hidden="true" />}
          onClick={onRemove}
        />
      </span>
    );
  }

  // An unresolved or still-resolving reference has nothing truthful to preview
  // or open. A chip that invites an action and does nothing is worse than an
  // inert reference.
  if (!interactive || !face.resolved || face.loading) {
    return (
      <span
        data-buzz-ui=""
        className="inline-chip"
        data-kind={address.kind}
        data-state={state}
        aria-label={accessibleName}
        aria-busy={face.loading || undefined}
        role="img"
      >
        {content}
      </span>
    );
  }

  return (
    <PreviewCard
      trigger={
        <button
          type="button"
          data-buzz-ui=""
          className="inline-chip"
          data-kind={address.kind}
          data-state={state}
          aria-label={accessibleName}
          onClick={() => onActivate?.(address)}
        >
          {content}
        </button>
      }
    >
      <span className="buzz-preview-card-kind text-body-sm text-tertiary">
        {kind}
      </span>
      <span className="buzz-preview-card-name text-body text-primary">
        {face.label}
      </span>
      {face.status ? (
        <span className="text-body-sm text-secondary">{face.status}</span>
      ) : null}
    </PreviewCard>
  );
}

function accessibleKind(kind: ChipKind): string {
  if (kind === "channel") return "Channel";
  if (kind === "agent") return "Agent";
  if (kind === "message") return "Message";
  if (kind === "link") return "Link";
  return "Person";
}
