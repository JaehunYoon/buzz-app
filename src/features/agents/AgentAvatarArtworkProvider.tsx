import type { ReactNode } from "react";
import { isCutoutAvatar } from "../../shared/avatar-source";
import {
  AvatarArtwork,
  AvatarArtworkContext,
} from "../../shared/design-system/ui/Avatar";
import { agentAvatars } from "./avatar-packs";

const packsBySource = new Map(
  agentAvatars.flatMap((avatar) => [
    [avatar.url, avatar] as const,
    [avatar.preview, avatar] as const,
  ]),
);
function renderArtwork(
  src: string,
  options: { fallback: ReactNode; loading: "eager" | "lazy" | undefined },
) {
  const avatar = packsBySource.get(src);
  if (avatar)
    return (
      <img
        data-loaded="true"
        src={avatar.preview}
        alt=""
        style={{ width: "100%", height: "100%", objectFit: "contain" }}
      />
    );
  return isCutoutAvatar(src) ? (
    <AvatarArtwork key={src} src={src} transparent {...options} />
  ) : null;
}

/** Shared avatars stay static; the Agents page opts into animated artwork
 * directly. Cutout stills show the surface behind them. */
export function AgentAvatarArtworkProvider({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <AvatarArtworkContext value={renderArtwork}>
      {children}
    </AvatarArtworkContext>
  );
}
