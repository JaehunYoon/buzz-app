import type {
  SidebarContext,
  RegisteredSidebarContext,
} from "../sidebar/contracts";
import { Service, type Context } from "@deepseek-ai/cordis";
import type { ComponentType, ReactElement, ReactNode } from "react";
import type { OpenTarget } from "../navigation/targets";
import { isBundledOwner } from "../../plugins/provenance";
import type {
  SidebarSectionSource,
  RegisteredSidebarSectionSource,
} from "./sidebar-section-components";
import {
  createContributions,
  type Contribution,
} from "../../plugins/contributions.ts";
import { sidebarRowsCard } from "./SidebarRowsCard";

export type SidebarSectionRow = Readonly<{
  id: string;
  label: string;
  icon?: ReactNode;
  badge?: string;
  count?: number;
  status?: string;
}>;

export type SidebarSectionAction = Readonly<{
  id: string;
  label: string;
  icon: ReactElement;
  onSelect: () => void | Promise<void>;
}>;

/** Rows the host draws as a card; a shorthand for a card with a row body. */
export type SidebarSectionContribution = Readonly<{
  version: 1;
  id: string;
  title: string;
  icon: ReactNode;
  rows: Readonly<{
    snapshot: () => readonly SidebarSectionRow[];
    subscribe: (listener: () => void) => () => void;
  }>;
  select: (row: SidebarSectionRow) => OpenTarget;
  actions?: readonly SidebarSectionAction[];
}>;

/** Props for a row a card draws with the host's own sidebar row. */
export type SidebarCardRowProps = Readonly<{
  label: string;
  icon?: ReactNode;
  /** Short text at the row's end, such as a count or a status. */
  trailing?: string | undefined;
  /** Opened on click. The row shows as selected while it is open. */
  destination: OpenTarget;
}>;

/** What the host passes a card's body. */
export type SidebarCardBodyProps = Readonly<{
  /** What this sidebar has open; a conversation may name a message or thread. */
  target: OpenTarget;
  /** Open a destination. The card's header reports a failure. */
  open: (destination: OpenTarget) => void;
  /** False once the plugin is disabled or replaced. */
  active: () => boolean;
  /** The host's sidebar row, so a card's rows match every other card's. */
  Row: ComponentType<SidebarCardRowProps>;
}>;

/**
 * A sidebar card. The host draws its frame: title, icon, header actions,
 * collapse, drag and order, and a Retry when the body fails. The body is the
 * plugin's own component. A body taller than the card's limit scrolls inside
 * the card.
 *
 * With `header: false` the body is the whole card: no title row, so nothing
 * to collapse it with and no header actions. The title still names the card
 * to assistive technology and wherever the host lists it, and the card is
 * dragged by its body.
 */
export type SidebarCardContribution = Readonly<{
  id: string;
  title: string;
  /** Shown before the title; a card without one shows its title alone. */
  icon?: ReactNode;
  actions?: readonly SidebarSectionAction[];
  /** False draws no title row. Absent on older hosts, which draw one. */
  header?: false;
  component: ComponentType<SidebarCardBodyProps>;
}>;

export type RegisteredSidebarCard = Contribution<SidebarCardContribution>;
export type SidebarSections = Readonly<{
  version: 1;
  /** Every card, from either `register` or `registerCard`. */
  snapshot: () => readonly RegisteredSidebarCard[];
  subscribe: (listener: () => void) => () => void;
  register: (section: SidebarSectionContribution) => void;
  /** Absent on older hosts. */
  registerCard?: (card: SidebarCardContribution) => void;
  registerContext?: (context: SidebarContext) => void;
  contextSnapshot?: () => readonly RegisteredSidebarContext[];
  contextSubscribe?: (listener: () => void) => () => void;
  /** Preview v2 component sources; likely to break. Absent on older hosts. */
  registerSource?: (source: SidebarSectionSource) => void;
  sourceSnapshot?: () => readonly RegisteredSidebarSectionSource[];
  sourceSubscribe?: (listener: () => void) => () => void;
}>;

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Read with `ctx.reflect.get("sidebarSections")` for old-host compatibility. */
    sidebarSections?: SidebarSections;
  }
}

const idPattern = /^[a-z0-9][a-z0-9._-]*$/;

function isComponent(value: unknown) {
  return (
    typeof value === "function" ||
    (typeof value === "object" &&
      value !== null &&
      "$$typeof" in value &&
      (value.$$typeof === Symbol.for("react.memo") ||
        value.$$typeof === Symbol.for("react.forward_ref")))
  );
}

function validActions(actions: unknown) {
  return (
    actions === undefined ||
    (Array.isArray(actions) &&
      actions.every(
        (action: SidebarSectionAction | undefined) =>
          !!action &&
          typeof action.id === "string" &&
          idPattern.test(action.id) &&
          typeof action.label === "string" &&
          !!action.label.trim() &&
          action.icon != null &&
          typeof action.onSelect === "function",
      ))
  );
}

export class SidebarSectionsService extends Service implements SidebarSections {
  private readonly cards;
  private readonly sources;
  private readonly contexts;
  readonly version = 1 as const;

  constructor(ctx: Context) {
    super(ctx, "sidebarSections");
    this.cards = createContributions<SidebarCardContribution>(ctx);
    this.sources = createContributions<SidebarSectionSource>(ctx);
    this.contexts = createContributions<SidebarContext>(ctx);
  }

  snapshot = () => this.cards.snapshot();
  subscribe = (listener: () => void) => this.cards.subscribe(listener);
  sourceSnapshot = () => this.sources.snapshot();
  sourceSubscribe = (listener: () => void) => this.sources.subscribe(listener);

  contextSnapshot = () => this.contexts.snapshot();
  contextSubscribe = (listener: () => void) =>
    this.contexts.subscribe(listener);

  registerContext(context: SidebarContext) {
    if (!this.ctx.pluginOwner || !isBundledOwner(this.ctx.pluginOwner))
      throw new Error("Sidebar contexts are available only to bundled plugins");
    if (
      !context ||
      typeof context.id !== "string" ||
      !idPattern.test(context.id) ||
      typeof context.matches !== "function" ||
      !isComponent(context.component)
    )
      throw new Error("A sidebar context needs an id, matcher and component");
    this.contexts.register(this.ctx, context);
  }

  registerSource(source: SidebarSectionSource) {
    if (!this.ctx.pluginOwner || !isBundledOwner(this.ctx.pluginOwner))
      throw new Error(
        "Sidebar v2 sources are available only to bundled plugins",
      );
    if (
      source?.version !== 2 ||
      typeof source.id !== "string" ||
      !idPattern.test(source.id) ||
      (source.scope !== undefined && typeof source.scope !== "string") ||
      typeof source.context !== "string" ||
      !source.context.trim() ||
      !isComponent(source.component)
    )
      throw new Error("A sidebar source needs a v2 id, context and component");
    this.sources.register(this.ctx, source);
  }

  registerCard(card: SidebarCardContribution) {
    if (
      !card ||
      typeof card.id !== "string" ||
      !idPattern.test(card.id) ||
      typeof card.title !== "string" ||
      !card.title.trim() ||
      !isComponent(card.component) ||
      !validActions(card.actions)
    )
      throw new Error("A sidebar card needs an id, title and component");
    if (card.header !== undefined && card.header !== false)
      throw new Error("A sidebar card's header must be false or left out");
    if (card.header === false && card.actions?.length)
      throw new Error("A sidebar card without a header has no header actions");
    this.cards.register(this.ctx, card);
  }

  register(section: SidebarSectionContribution) {
    if (section?.version !== 1) {
      console.warn("Ignoring unsupported sidebar section contribution version");
      return;
    }
    if (
      section.icon == null ||
      !section.rows ||
      typeof section.rows.snapshot !== "function" ||
      typeof section.rows.subscribe !== "function" ||
      typeof section.select !== "function"
    )
      throw new Error(
        "A sidebar section needs an id, title, rows, and select action",
      );
    this.registerCard(sidebarRowsCard(section));
  }
}
