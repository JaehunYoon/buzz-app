# Design system

Buzz's shared UI lives here: components in `ui/`, tokens and recipes in
`styles/` (values in `styles/tokens.css`, documented in `tokens/registry.ts`),
and icons in `icons/`. Base UI supplies interaction behavior (focus, keyboard,
positioning, dismissal) and Sonner supplies toasts. Buzz owns the appearance.

Run `bin/just design` to open the viewer, which renders every shared component
and token in both themes.

## Using it

- **Start from a shared component.** Its source and the viewer show its variants
  and states. Don't restyle a shared control from feature CSS; the checks reject
  it.
- **The system is the reference, not a nearby screen.** Some screens predate the
  shared components. When a screen and a component disagree, follow the
  component.
- **Fix gaps in the system.** If a real design needs a state, variant, token or
  icon the system lacks, add it here in the same change, for that use. Don't
  work around it locally, and don't add variants nothing uses.
- **Keep product behavior out.** Shared components own appearance and generic
  interaction; data, navigation and persistence stay with the feature.

## Which component

| You're building | Use |
| --- | --- |
| A pane or full-page destination | `FullPageSurface` with one `PanelHeader` and `PanelHeaderLabel` for the title |
| Pane header actions | Icon-only `IconButton`s with an `aria-label` and `title`, like the channel header; `Menu` for overflow |
| A heading inside content | `Header`; `InlineHeader` for a named group |
| Sidebar or settings navigation | `SidebarNavigation` with `NavigationSection` and `NavigationItem` |
| Settings | `SettingsGroup` with `PreferenceRow`, `SwitchPreferenceRow` or `Select variant="preference"`; `layout="form"` when it needs an explicit Save |
| A modal task | `Dialog`; `AlertDialog` for a confirmation. Put the explanation in `description` and Cancel before the action |
| Actions from a trigger | `Menu`; `tone="danger"` for destructive items; `MenuSection` for groups that may be empty, which draws the dividers itself |
| A short form or supporting content | `Popover` |
| A form value | `Select`; `Combobox` when it needs search |
| A hint on a control | `Tooltip`, or `title` on `Button`/`IconButton` |
| A preview of an object | `PreviewCard` |
| An introduction that opens on its own, such as a tour | Ask the `tours` service for a turn; see [Introductions](#introductions) |
| A one-time tip about a control | `EducationHint`: `PreviewCard tone="inverse"`; using the feature marks it seen |
| A settled empty or setup state | `EmptyState` with the next action |
| Content that's loading | `LoadingRegion`: it stays quiet for the first second, so fast loads don't flicker |
| A transient result | The shared Toast; an action that can show its result in its own button does, see [Action feedback](#action-feedback) |
| What a send just did in a conversation | `useComposerToast`, the Toast's composer variant: one quiet line tucked behind the composer's top edge that slides down to leave |
| A person or agent | `Avatar`; see [Identity shapes](#identity-shapes) |

Use `NavigationSectionHeading` for workspace and channel headings. Its
`overlay` actions can cover the trailing edge of the label on pointer
devices. Keep the disclosure caret before the title so it stays clickable.
Use `in-flow` to keep actions clear of the title and any accessory. Heading
hover or keyboard focus reveals actions in place of passive metadata while
the accessory stays mounted. Keep the Actions menu beside the title on touch.
When there is no room for a separate New task button, keep New task in the
menu.

## Inline panel sheets

[LayerReader](../../features/messages/LayerReader.tsx) opens a panel from a
conversation or thread in the shared [ComposerSheet](../../features/messages/ComposerSheet.tsx)
when the view has a composer. A view without a composer uses a centered dialog.
The host owns the outer surface and the sheet's fixed header, including
**Move to side panel** and **Close**.

- Keep the item's title, metadata, and actions in the scrolling body. Preserve
  their established order when adding inline support. In Docs, **Share** stays
  in the editing row. In GitHub, repository metadata comes before the item title.
- For a built-in panel whose content should scroll under the header, use the
  [PanelHeading helper](../../features/panels/PanelHeading.tsx) when
  `usePanelHeading()` returns true. Put the heading and its top inset inside
  the scroller. Use the panel's regular layout in a tab or centered dialog.
  The sheet provides the inset and scroll blur. Use `withLabel` to show the
  registered panel name, such as **Docs** or **GitHub**, in the fixed header.
  [Docs](../../bundled/docs/DocDocument.tsx) shows an editable heading inside
  the scroller. [GitHub](../../bundled/github/index.tsx) marks the scroll root
  because metadata and tabs can precede the heading.
- For edge-to-edge artwork, follow [ProfilePanel](../../bundled/profiles/ProfilePanel.tsx).
  Its content uses `data-full-bleed` and `ProfileBackdrop` marks the artwork
  with `panelArtwork` so the shared header handles the transition as it scrolls.
- When changing an inline panel, check it before and after scrolling, then use
  **Move to side panel** and check the tab presentation. Start with
  [inline-openings.spec.mjs](../../../tests/browser/inline-openings.spec.mjs)
  and the panel's own tests.

External plugins use the [panel API in the authoring guide](../../../docs/plugin-authoring-guide.md#ui).

## Introductions

Anything that opens without the person asking, such as a welcome or "what's
new" tour, is declared to the `tours` service when its plugin starts, then
waits for a turn ([`useTourTurn`](../../features/tours/react.ts) in React). It
shows one a day, the most important first. A welcome tour reaches only someone
new to Buzz, and a "what's new" tour only people who used Buzz before it
shipped. It never opens over a modal, so a tour is never a modal itself. Call
`end` when the person finishes or closes it, and Seen remembers it. A replay
the person asks for, such as from search, calls `end` too, and takes over an
automatic copy that's already open rather than opening a second one.

Hints that appear only when someone points at or focuses a control don't take
a turn. Neither does anything the person opened, such as replaying a tour from
search.

## Colour structure

| Layer | Example | Used by |
|---|---|---|
| **Palette** | `--purple-9`, `--neutral-4` | Shared token definitions; each hue has authored light and dark steps. |
| **Roles** | `--surface-panel`, `--text-danger`, `--affordance-subtle-hover` | Component recipes and product screens. |
| **Components** | Button, Input, Dialog | Product features that need the same appearance and behavior. |

Roles are named by purpose, emphasis and state: `surface-panel`, `text-subtle`,
`border-danger`, `affordance-prominent-pressed`. Pick a role by its job. If none
fits, add one with both light and dark values. Tailwind's stock palette is
removed, and older names such as `text-tertiary` are aliases kept for existing
callers. Opacity is not how you reach a subtler colour: add the step instead.

## Type

Use complete type roles such as `text-body`, `text-caption` and
`text-message`, from `styles/typography.css`. A role carries size, line height,
tracking and weight together. The checks enforce four rules:

1. No arbitrary text sizes.
2. No uppercase or letter-spacing utilities.
3. No line-height override on a type role.
4. Weights are 400 (reading, labels) and 500 (actions, structure) only.

## Contrast

Text must clear WCAG AA and APCA on every surface its role is used on: Lc 60
for body text, Lc 45 for metadata. Control boundaries need WCAG 3:1. The check
measures every pairing in `tokens.css` in both themes.

## Surface and depth

Elevation reads as less translucency, not as a lighter colour: the higher a
surface sits, the more opaque its glass, with a shadow to separate it. Use the
shared materials in `styles/materials.css` instead of mixing your own.
A surface floating over the whole app, such as a tour, uses `shadow-overlay`
(`Popover elevation="overlay"`).

## Hover timing

Hover content opens only once the pointer rests on its trigger, and keyboard
focus opens it at once. Each hover surface belongs to one bucket in
`ui/hoverIntent.ts` (familiar hint, helpful hint, dock label, preview, hover
control). Components accept a bucket, never a delay; to change a timing, change
the bucket.

## Motion

Anything that moves uses a preset from `tokens/motion.ts`. In CSS, write
`transition: transform var(--motion-edge-small)`. In Motion, pass
`MOTION_PRESETS.edgeSmall.transition`. Never type a duration or curve. If no
preset fits, add one here for that use rather than tuning your own. Colour and
opacity changes in place keep the `duration-*` and `easing-*` tokens.

Pick the preset by what the thing is doing, then by its size:

- **Against an edge or beside content:** it stops softly and never bounces,
  because a bounce nudges its neighbours and reflows text. `edge-small` is for
  a note, row or menu.
- **Leaving:** quicker than any entrance, and no bounce. `leaving-small`.
- **Into open space:** a toast or floating popover may bounce a little. There
  is no preset for this yet.

Every preset moves most of the way quickly, then settles. The CSS variables
become an instant change with reduced motion, so CSS callers handle neither.
Motion code skips the animation when `useReducedMotion()` is true. Things that
move together share one preset, so they read as one move.

## Focus appearance

Keyboard focus is always visible. Shared components draw the ring, shown when
`html[data-keyboard-navigation]` is set, so pointer use doesn't leave rings
behind. Shared text fields replace the ring with a border stroke. Don't add
local focus rings.

## Action feedback

Show an action's success where it happened, not in a new toast. A button
that stays in place, such as Copy, becomes a check and "Copied" without
changing width; build its label with `ActionLabel` in `ui/ActionLabel.tsx`.
An action in a toast instead changes the toast's words to say what happened,
such as "Removed Ivy from #design", and the button goes, so the button never
holds room for words it isn't showing. While it runs, the button shows it's
busy. The toast stays for 3 seconds after it changes, then leaves on its own;
`useComposerToast` does this for its actions. If the button held focus, focus
moves to the toast's X. A failure still says in words what went wrong and how
to recover.

Screen readers hear the result too: a status announces it, either the
surface's own live region, as the composer toast's does, or one beside the
button, as copy's does. The button keeps its accessible name.

A new copy button that stays in view shows a copy that works this way, for 1.5
seconds, and raises no toast. The button keeps its accessible name, and a
screen-reader status beside it says “Copied”. That status is in the page,
empty, as soon as the button is. Build these from `useCopyFeedback`, which
hands back that status, and `CopyLabel`, in `src/shared/CopyFeedback.tsx`.

- Keep the button focusable while the copy is pending
  (`focusableWhenDisabled`), so focus, and a surface that follows it, stays.
- A surface that closes when the pointer or focus leaves, such as floating
  message actions, stays open from the press until the check reverts.
- Words a person needs after the copy, such as where to paste it, stay beside
  the button whenever it can be pressed. A result that needs a sentence, such
  as text cut at a limit, goes on a line of its own, so no control moves.
- Report a refusal in words: keep the line, notice or toast that says how to
  recover, or let a labelled button hold a warning and “Couldn’t copy” until
  the next attempt.
- A menu item closes when chosen, so a toast confirms its copy.

Some older copy buttons confirm in a hint or in their own way. Don't copy their
feedback into new work; converting one is its own change.

## Identity shapes

Humans are circles and agents are squircles: `Avatar shape="circle"` or
`shape="squircle"`, chosen from domain data, never guessed from a name or
picture. Format public-key labels with `src/shared/identity/public-key.ts`; don't
slice keys by hand.

## Icons

Tabler is the only icon family. Import named icons from `icons/index.ts`. If
one is missing, add a named `defineIcon("tabler", …)` export there from its
single Tabler module; no approval is needed. Other icon libraries, and Tabler
imports anywhere else, fail the checks.

## Checks

`bin/pnpm design:check` runs the guards in `scripts/design-system/`. They fail on
raw or stock palette colours, literal colours and opacity-dimmed colours,
custom spacing, fonts and text sizes, the type rules above, failing contrast
pairs, icon imports outside the gateway, and feature CSS that restyles shared
controls. Each guard allows named exceptions with a reason, kept in the guard
itself. Passing checks proves only what they measure, so also look at the
change in both themes and at narrow and wide widths.
