// Shared controls for plugins that cannot import app source. These props are
// the whole contract, kept narrow so the host can restyle and migrate the
// controls underneath without plugins noticing.
import type { ReactElement, ReactNode } from "react";

// `children` is optional so `createElement(type, props, ...children)` type-checks.
export type PluginButtonProps = Readonly<{
  children?: ReactNode;
  /** Default `subtle`. */
  variant?: "prominent" | "subtle" | "ghost" | "destructive" | undefined;
  /** Default `md`. */
  size?: "sm" | "md" | undefined;
  /** Shows a spinner and ignores activation while keeping the button's size. */
  loading?: boolean | undefined;
  disabled?: boolean | undefined;
  /** Default `button`. */
  type?: "button" | "submit" | "reset" | undefined;
  /** The `id` of the form it submits, for a Dialog action outside the body's form. */
  form?: string | undefined;
  onClick?: (() => void) | undefined;
  /** Shown as the host's tooltip. */
  title?: string | undefined;
  "aria-label"?: string | undefined;
}>;

// No `autoFocus`: in a Dialog it focuses the Input before the Dialog records
// the opener, so Escape would lose the way back to it.
export type PluginInputProps = Readonly<{
  value?: string | undefined;
  defaultValue?: string | undefined;
  onValueChange?: ((value: string) => void) | undefined;
  /**
   * Default `text`. No `required`, `email` or `url`: native validation would
   * block the form's submit before the plugin can show its `Field` error.
   */
  type?: "text" | "password" | undefined;
  placeholder?: string | undefined;
  name?: string | undefined;
  id?: string | undefined;
  disabled?: boolean | undefined;
  readOnly?: boolean | undefined;
  maxLength?: number | undefined;
  /** Needed only outside a `Field`, which labels its control. */
  "aria-label"?: string | undefined;
}>;

/** Labels the one Input it contains and announces `error`. A Switch labels itself. */
export type PluginFieldProps = Readonly<{
  label: ReactNode;
  /** Hidden while `error` is shown. */
  description?: ReactNode;
  /** Marks the field invalid. */
  error?: ReactNode;
  /** Adds an "Optional" note to the label. */
  optional?: boolean | undefined;
  children?: ReactNode;
}>;

/** Applies immediately; do not put it behind a Save action. */
export type PluginSwitchProps = Readonly<
  {
    checked?: boolean | undefined;
    defaultChecked?: boolean | undefined;
    onCheckedChange?: ((checked: boolean) => void) | undefined;
    disabled?: boolean | undefined;
    name?: string | undefined;
    id?: string | undefined;
  } & (
    | { label: string; "aria-label"?: undefined }
    | { label?: undefined; "aria-label": string }
  )
>;

/**
 * A modal; the host owns its portal, focus trap, Escape and focus return. It
 * opens on the first control in its body, else its first action.
 */
export type PluginDialogProps = Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  /** Introductory copy under the title, not a body paragraph. */
  description?: ReactNode;
  children?: ReactNode;
  /** Footer buttons: Cancel first, then the completing action. */
  actions?: ReactNode;
  /** Default `default`. */
  size?: "compact" | "default" | undefined;
  /** Default `true`. Set `false` when it holds a draft that a stray click would lose. */
  dismissOnOutsideClick?: boolean | undefined;
  /** Blocks every way of dismissing it, for example while saving. */
  preventClose?: boolean | undefined;
}>;

export type PluginMenuAction = Readonly<{
  /** Absent on a plain action, which every host with `Menu` supports. */
  kind?: "action" | undefined;
  /** Unique within the menu. Typeahead matches it. */
  label: string;
  /** A second line under the label. */
  description?: string | undefined;
  /** Called with no arguments. The menu closes, so it can open a `Dialog`. */
  onSelect: () => void;
  /** Default `default`. `destructive` is for an item that deletes or discards. */
  tone?: "default" | "destructive" | undefined;
  disabled?: boolean | undefined;
}>;

/** An independent on/off choice with a check mark. The menu stays open. */
export type PluginMenuCheckbox = Readonly<{
  kind: "checkbox";
  label: string;
  description?: string | undefined;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean | undefined;
}>;

/** One choice from `options`, checked by `value`. The menu stays open. */
export type PluginMenuRadioGroup = Readonly<{
  kind: "radio";
  /** A heading that names the choices. Without it, give the group an `aria-label`. */
  label?: string | undefined;
  "aria-label"?: string | undefined;
  value: string;
  onValueChange: (value: string) => void;
  options: readonly Readonly<{
    /** Unique within the group. */
    value: string;
    label: string;
    description?: string | undefined;
    disabled?: boolean | undefined;
  }>[];
}>;

/** Related items under a heading, which is not an item and cannot be picked. */
export type PluginMenuGroup = Readonly<{
  kind: "group";
  label: string;
  items: readonly PluginMenuItem[];
}>;

/** A row that opens `items` beside it, by pointer or the arrow keys. */
export type PluginMenuSubmenu = Readonly<{
  kind: "submenu";
  label: string;
  items: readonly PluginMenuItem[];
  disabled?: boolean | undefined;
}>;

/** A line between groups of items. */
export type PluginMenuSeparator = Readonly<{ kind: "separator" }>;

/** Short supporting text, such as what a choice applies to. Not an item. */
export type PluginMenuNote = Readonly<{ kind: "note"; text: string }>;

/**
 * A plain action, or on hosts with `ui.menuItemKinds === true`, one of the
 * other kinds. Older hosts drop items without a `label` and show the rest as
 * plain actions, so check the flag before passing a `kind`.
 */
export type PluginMenuItem =
  | PluginMenuAction
  | PluginMenuCheckbox
  | PluginMenuRadioGroup
  | PluginMenuGroup
  | PluginMenuSubmenu
  | PluginMenuSeparator
  | PluginMenuNote;

/**
 * An action menu on its own trigger. The host owns the popup above clipping
 * containers, highlight, arrow keys, typeahead, submenu placement, Escape and
 * focus return.
 */
export type PluginMenuProps = Readonly<
  {
    items: readonly PluginMenuItem[];
    /** Shown before `label`, or alone. Default the host's More icon. */
    icon?: ReactElement | undefined;
    disabled?: boolean | undefined;
    /** Default `start`. `end` lines the menu up with the trigger's end edge. */
    align?: "start" | "end" | undefined;
  } & (
    | { label: string; "aria-label"?: string | undefined }
    /** Without a visible `label`, the trigger is an icon button with this name and hint. */
    | { label?: undefined; "aria-label": string }
  )
>;

export type PluginUi = Readonly<{
  Button: (props: PluginButtonProps) => ReactElement;
  Input: (props: PluginInputProps) => ReactElement;
  Field: (props: PluginFieldProps) => ReactElement;
  Switch: (props: PluginSwitchProps) => ReactElement;
  Dialog: (props: PluginDialogProps) => ReactElement;
  /** Absent on hosts from before it was added; fall back when it is missing. */
  Menu?: ((props: PluginMenuProps) => ReactElement) | undefined;
  /**
   * `true` when `Menu` takes items with a `kind`: checkboxes, radio groups,
   * groups, submenus, separators and notes, and a `description` on items.
   */
  menuItemKinds?: true | undefined;
}>;

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Read with `ctx.reflect.get("ui")` so older hosts return `undefined`. */
    ui?: PluginUi;
  }
}
