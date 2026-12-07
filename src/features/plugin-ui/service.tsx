// Hands plugins the host's own controls. Each wrapper forwards only the props in
// `contract.ts`, so plugins (usually plain JS) cannot come to depend on internal
// variants or on Base UI's event details.
import { isValidElement, type ReactNode, type RefObject, useRef } from "react";
import { DotsThreeIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { ChoiceRow } from "../../shared/design-system/ui/ChoiceRow";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { Field } from "../../shared/design-system/ui/Field";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Input } from "../../shared/design-system/ui/Input";
import {
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuNote,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuSeparator,
  MenuSubmenu,
  MenuSubmenuPopup,
  MenuSubmenuTrigger,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { Switch } from "../../shared/design-system/ui/Switch";
import type {
  PluginButtonProps,
  PluginDialogProps,
  PluginFieldProps,
  PluginInputProps,
  PluginMenuProps,
  PluginSwitchProps,
  PluginUi,
} from "./contract";

const tabbable =
  'input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/** Shown on screen. Without `checkVisibility` (before Safari 17.4), check CSS and closed disclosures. */
function rendered(element: HTMLElement) {
  if (element.checkVisibility)
    return element.checkVisibility({ visibilityProperty: true });
  if (getComputedStyle(element).visibility !== "visible") return false;
  for (let node = element; node.parentElement; node = node.parentElement) {
    const parent = node.parentElement;
    if (getComputedStyle(node).display === "none") return false;
    // A closed <details> shows only its summary.
    if (
      parent instanceof HTMLDetailsElement &&
      !parent.open &&
      node !== parent.querySelector(":scope > summary")
    )
      return false;
  }
  return true;
}

/** Not disabled by a fieldset, not inert, and shown on screen. */
function focusable(element: HTMLElement) {
  return (
    !element.matches(":disabled") &&
    !element.closest("[inert]") &&
    rendered(element)
  );
}

/**
 * Plugins cannot pass a focus ref, so start where a form dialog should: on the
 * first body control, else the first action. Header Close gets focus only when
 * there is neither. The title anchor finds this dialog's popup without exposing its ref.
 */
function initialFocus(anchor: RefObject<HTMLSpanElement | null>) {
  return () => {
    const popup = anchor.current?.closest('[role="dialog"]');
    const first = (region: string) =>
      [
        ...(popup
          ?.querySelector(region)
          ?.querySelectorAll<HTMLElement>(tabbable) ?? []),
      ].find(focusable);
    return first(".buzz-dialog-body") ?? first(".buzz-dialog-actions") ?? true;
  };
}

// Plain-JS plugins can pass anything; a value of the wrong type is treated as
// absent, so every control falls back to the same default.
const bool = (value: unknown) =>
  typeof value === "boolean" ? value : undefined;
const str = (value: unknown) => (typeof value === "string" ? value : undefined);
const fn = <T,>(value: T) => (typeof value === "function" ? value : undefined);

/** An unsupported value falls back to the default instead of an internal style. */
function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | undefined {
  return allowed.find((option) => option === value);
}

const list = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];

/** The label alone, or with its description as a second line. */
const rowText = (label: string, description: string | undefined) =>
  description === undefined ? (
    label
  ) : (
    <ChoiceRow label={label} description={description} />
  );

/**
 * Maps plugin items onto the host's menu parts. An item of an unknown `kind`
 * is dropped, so a plugin written for a newer host degrades instead of showing
 * a choice that does nothing. Keys are unique only among siblings.
 */
function menuItems(items: unknown): ReactNode[] {
  return list(items).map((item, index) => {
    if (typeof item !== "object" || item === null) return null;
    const entry = item as Record<string, unknown>;
    const kind = entry.kind ?? "action";
    const text = str(entry.label);
    const description = str(entry.description);
    const disabled = entry.disabled === true;
    switch (kind) {
      case "action": {
        if (text === undefined) return null;
        const select = fn(entry.onSelect);
        return (
          <MenuItem
            key={`action:${text}`}
            label={text}
            tone={entry.tone === "destructive" ? "danger" : "default"}
            disabled={disabled}
            onClick={select && (() => select())}
          >
            {rowText(text, description)}
          </MenuItem>
        );
      }
      case "checkbox": {
        if (text === undefined) return null;
        const change = fn(entry.onCheckedChange);
        return (
          <MenuCheckboxItem
            key={`checkbox:${text}`}
            label={text}
            checked={entry.checked === true}
            onCheckedChange={change && ((checked) => change(checked))}
            disabled={disabled}
          >
            {rowText(text, description)}
          </MenuCheckboxItem>
        );
      }
      case "radio": {
        const change = fn(entry.onValueChange);
        return (
          <MenuRadioGroup
            key={`radio:${text ?? index}`}
            value={str(entry.value) ?? ""}
            onValueChange={(value: unknown) => {
              if (typeof value === "string") change?.(value);
            }}
            aria-label={
              text === undefined ? str(entry["aria-label"]) : undefined
            }
          >
            {text !== undefined && <MenuGroupLabel>{text}</MenuGroupLabel>}
            {list(entry.options).map((option) => {
              if (typeof option !== "object" || option === null) return null;
              const choice = option as Record<string, unknown>;
              const value = str(choice.value);
              const label = str(choice.label);
              if (value === undefined || label === undefined) return null;
              return (
                <MenuRadioItem
                  key={value}
                  value={value}
                  label={label}
                  disabled={choice.disabled === true}
                >
                  {rowText(label, str(choice.description))}
                </MenuRadioItem>
              );
            })}
          </MenuRadioGroup>
        );
      }
      case "group":
        return (
          <MenuGroup key={`group:${text ?? index}`}>
            {text !== undefined && <MenuGroupLabel>{text}</MenuGroupLabel>}
            {menuItems(entry.items)}
          </MenuGroup>
        );
      case "submenu": {
        if (text === undefined) return null;
        return (
          <MenuSubmenu key={`submenu:${text}`}>
            <MenuSubmenuTrigger label={text} disabled={disabled}>
              {text}
            </MenuSubmenuTrigger>
            <MenuSubmenuPopup size="compact" aria-label={text}>
              {menuItems(entry.items)}
            </MenuSubmenuPopup>
          </MenuSubmenu>
        );
      }
      case "separator":
        // biome-ignore lint/suspicious/noArrayIndexKey: A separator has no identity beyond position.
        return <MenuSeparator key={`separator:${index}`} />;
      case "note": {
        const note = str(entry.text);
        return note === undefined ? null : (
          // biome-ignore lint/suspicious/noArrayIndexKey: Notes may repeat; position is their identity.
          <MenuNote key={`note:${index}`}>{note}</MenuNote>
        );
      }
      default:
        return null;
    }
  });
}

/**
 * Provided as a plain frozen object, not a Cordis `Service`: a service proxies
 * each function it returns anew, and a component type that changes identity on
 * every read would remount on every render. Keys are the public names.
 */
export const pluginUi: PluginUi = Object.freeze({
  Button: ({ children, ...props }: PluginButtonProps) => {
    const onClick = fn(props.onClick);
    return (
      <Button
        variant={
          oneOf(props.variant, [
            "prominent",
            "subtle",
            "ghost",
            "destructive",
          ]) ?? "subtle"
        }
        size={oneOf(props.size, ["sm", "md"]) ?? "md"}
        loading={props.loading === true}
        disabled={props.disabled === true}
        type={oneOf(props.type, ["button", "submit", "reset"]) ?? "button"}
        form={str(props.form)}
        onClick={onClick && (() => onClick())}
        title={str(props.title)}
        aria-label={str(props["aria-label"])}
      >
        {children}
      </Button>
    );
  },
  Input: (props: PluginInputProps) => {
    const onValueChange = fn(props.onValueChange);
    return (
      <Input
        value={str(props.value)}
        defaultValue={str(props.defaultValue)}
        onValueChange={onValueChange && ((value) => onValueChange(value))}
        type={oneOf(props.type, ["text", "password"])}
        placeholder={str(props.placeholder)}
        name={str(props.name)}
        id={str(props.id)}
        disabled={props.disabled === true}
        readOnly={props.readOnly === true}
        maxLength={
          Number.isInteger(props.maxLength) ? props.maxLength : undefined
        }
        aria-label={str(props["aria-label"])}
      />
    );
  },
  Field: (props: PluginFieldProps) => (
    <Field
      label={props.label}
      description={props.description}
      error={props.error}
      optional={props.optional === true}
    >
      {props.children}
    </Field>
  ),
  Switch: (props: PluginSwitchProps) => {
    const onCheckedChange = fn(props.onCheckedChange);
    const shared = {
      checked: bool(props.checked),
      defaultChecked: bool(props.defaultChecked),
      onCheckedChange:
        onCheckedChange && ((checked: boolean) => onCheckedChange(checked)),
      disabled: props.disabled === true,
      name: str(props.name),
      id: str(props.id),
    };
    const label = str(props.label);
    return label === undefined ? (
      <Switch {...shared} aria-label={str(props["aria-label"]) ?? ""} />
    ) : (
      <Switch {...shared} label={label} />
    );
  },
  Dialog: function PluginDialog(props: PluginDialogProps) {
    const anchor = useRef<HTMLSpanElement>(null);
    return (
      <Dialog
        open={props.open === true}
        onOpenChange={(open) => fn(props.onOpenChange)?.(open)}
        title={<span ref={anchor}>{props.title}</span>}
        initialFocus={initialFocus(anchor)}
        description={props.description}
        actions={props.actions}
        size={oneOf(props.size, ["compact", "default"]) ?? "default"}
        dismissOnOutsideClick={props.dismissOnOutsideClick !== false}
        preventClose={props.preventClose === true}
      >
        {props.children}
      </Dialog>
    );
  },
  menuItemKinds: true,
  Menu: (props: PluginMenuProps) => {
    const label = str(props.label);
    const name = str(props["aria-label"]);
    const disabled = props.disabled === true;
    const icon = isValidElement(props.icon) ? props.icon : undefined;
    const items: unknown = props.items;
    return (
      <MenuRoot>
        <MenuTrigger
          render={
            label === undefined ? (
              <IconButton
                aria-label={name ?? ""}
                title={name}
                icon={icon ?? <DotsThreeIcon size={16} aria-hidden="true" />}
                disabled={disabled}
              />
            ) : (
              <Button
                variant="ghost"
                size="sm"
                aria-label={name}
                disabled={disabled}
              >
                {icon}
                {label}
              </Button>
            )
          }
        />
        <MenuPopup
          size="compact"
          align={oneOf(props.align, ["start", "end"]) ?? "start"}
          aria-label={name ?? label}
        >
          {menuItems(items)}
        </MenuPopup>
      </MenuRoot>
    );
  },
});
