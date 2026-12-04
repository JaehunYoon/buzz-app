import { useSyncExternalStore } from "react";
import type {
  ChannelNotificationMode,
  ChannelNotificationModes,
} from "../../features/notifications/channel-modes";
import { BellIcon, BellSlashIcon } from "../../shared/design-system/icons";
import {
  MenuIcon,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSubmenu,
  MenuSubmenuPopup,
  MenuSubmenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { useToastNotification } from "../../shared/design-system/ui/Toast";

const options = {
  all: "All",
  mentions: "Just mentions",
  none: "None (mute)",
} satisfies Record<ChannelNotificationMode, string>;

export function ChannelNotificationsMenu({
  modes,
  scope,
  channelId,
  disabled,
  canChange,
  close,
}: {
  modes: ChannelNotificationModes;
  scope: string;
  channelId: string;
  disabled: boolean;
  canChange(): boolean;
  close(): void;
}) {
  const mode = useSyncExternalStore(modes.subscribe, () =>
    modes.get(scope, channelId),
  );
  const notify = useToastNotification();

  return (
    <MenuSubmenu>
      <MenuSubmenuTrigger disabled={disabled}>
        <MenuIcon>
          {mode === "none" ? (
            <BellSlashIcon size={14} />
          ) : (
            <BellIcon size={14} />
          )}
        </MenuIcon>
        Notifications
      </MenuSubmenuTrigger>
      <MenuSubmenuPopup aria-label="Notifications" finalFocus={false}>
        <MenuRadioGroup
          value={mode ?? ""}
          onValueChange={(choice) => {
            if (!Object.hasOwn(options, choice) || !canChange()) return;
            try {
              modes.set(scope, channelId, choice as ChannelNotificationMode);
              close();
            } catch {
              notify(
                "Couldn’t save channel notifications on this device.",
                "error",
              );
            }
          }}
        >
          {Object.entries(options).map(([value, label]) => (
            <MenuRadioItem key={value} value={value} closeOnClick={false}>
              {label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuSubmenuPopup>
    </MenuSubmenu>
  );
}
