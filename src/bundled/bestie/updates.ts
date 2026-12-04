import { diffLines } from "diff";
import {
  type AttentionObject,
  type Interest,
  interestSlug,
} from "../../features/agents/attention";
import type { Agent } from "../../features/agents/service";
import {
  closestVersion,
  type Feature,
  interestState,
  interestText,
  shippedSteps,
  updatedInterest,
  withoutMarkers,
  withWordsKept,
} from "./features";
import type { FeatureAgents } from "./save";
import {
  agentViewKey,
  clearView,
  readView,
  writeView,
} from "../../shared/view-state";

/** The most an Interest's instructions can be, as Attention checks them. */
export const INTEREST_LIMIT = 16_384;
/** How long Later hides an update. */
export const LATER_MS = 7 * 24 * 60 * 60 * 1000;
/** Receipts kept for each feature. */
const KEPT = 10;

/** A record of one change the owner made to a feature's Interest here:
 * the whole Interest before and after, so Undo puts back its markers and
 * steps together. `accepts` is whether it installs a version the owner
 * chose, which is what makes that version accepted on this device. */
export type Receipt = Readonly<{
  id: string;
  part: string;
  action: "on" | "update" | "adopt" | "restore" | "undo" | "restart";
  /** Version labels, as `v2`, or `untracked`. */
  from: string;
  to: string;
  before: Interest | null;
  after: Interest;
  /** `kept`: left unresolved, then kept as it was by the owner. */
  status: "prepared" | "applied" | "failed" | "unresolved" | "kept";
  accepts: boolean;
  /** For an Undo: it took back an Undo, so it puts back what that Undo
   * replaced, as Restore previous text does. */
  redo?: boolean;
  at: number;
}>;

type Stored = {
  version: 1;
  receipts: Receipt[];
  /** By feature: the version not to offer, and until when; none is until a
   * newer version ships. */
  hidden: Record<string, { version: number; until?: number }>;
};

/** The receipts and hidden updates of one agent in one community, on this
 * device. They are kept in the community's view scope under the agent's
 * membership, which removing the agent or the community from this device
 * clears, Bestie running or not. Each read is from storage, so two tabs
 * agree. */
export class Receipts {
  readonly key: string;
  constructor(
    readonly scope: string,
    agent: string,
  ) {
    // Removing the agent from the community forgets it there too.
    this.key = agentViewKey(agent, "bestie.updates.v1");
  }
  private read(): Stored {
    const stored = readView<Partial<Stored> | null>(this.scope, this.key, null);
    if (stored?.version === 1 && Array.isArray(stored.receipts))
      return { hidden: {}, ...stored } as Stored;
    return { version: 1, receipts: [], hidden: {} };
  }
  private write(stored: Stored) {
    if (!writeView(this.scope, this.key, stored))
      throw new Error("This device couldn't save the change's record.");
  }
  /** The feature's receipts, newest first. */
  list(part: string) {
    return this.read()
      .receipts.filter((receipt) => receipt.part === part)
      .reverse();
  }
  /** Saves `receipt`, keeping the last 10 of its feature, and beside them
   * the latest that accepted a version and each one left unresolved, which
   * say what the owner chose and what is still theirs to review. Throws if
   * it can't be saved. */
  put(receipt: Receipt) {
    const stored = this.read();
    const others = stored.receipts.filter(({ id }) => id !== receipt.id);
    const own = [
      ...others.filter(({ part }) => part === receipt.part),
      receipt,
    ];
    const accepted = [...own]
      .reverse()
      .find(({ accepts, status }) => accepts && status === "applied");
    const trimmed = own.filter(
      (kept) => kept !== accepted && kept.status !== "unresolved",
    );
    const drop = new Set(
      trimmed.slice(0, Math.max(0, own.length - KEPT)).map(({ id }) => id),
    );
    this.write({
      ...stored,
      receipts: [...others.filter(({ id }) => !drop.has(id)), receipt],
    });
  }
  /** Sets a saved receipt's status, where it is. */
  mark(id: string, status: Receipt["status"]) {
    const stored = this.read();
    this.write({
      ...stored,
      receipts: stored.receipts.map((receipt) =>
        receipt.id === id ? { ...receipt, status } : receipt,
      ),
    });
  }
  hidden(part: string, version: number, now = Date.now()) {
    const hidden = this.read().hidden[part];
    return (
      hidden?.version === version &&
      (hidden.until === undefined || hidden.until > now)
    );
  }
  /** Hides the feature's update to `version`: for 7 days with `later`,
   * otherwise until a newer version ships. */
  hide(part: string, version: number, later: boolean) {
    const stored = this.read();
    this.write({
      ...stored,
      hidden: {
        ...stored.hidden,
        [part]: { version, ...(later && { until: Date.now() + LATER_MS }) },
      },
    });
  }
  /** Forgets every receipt and hidden update of this agent here, as when it
   * is deleted or stops being Bestie. */
  clear() {
    if (this.read().receipts.length || Object.keys(this.read().hidden).length)
      this.write({ version: 1, receipts: [], hidden: {} });
  }
  /** Saves what an earlier build kept under its own key, unless this store
   * already holds something or this device can't save it. */
  adopt(stored: unknown) {
    const old = stored as Partial<Stored> | null;
    if (old?.version !== 1 || !Array.isArray(old.receipts)) return;
    const current = this.read();
    if (current.receipts.length || Object.keys(current.hidden).length) return;
    try {
      this.write({
        version: 1,
        receipts: old.receipts,
        hidden: old.hidden ?? {},
      });
    } catch {
      // Its Undo is lost: the copy goes below all the same.
    }
  }
  /** Forgets the feature's receipts and hidden update, as when it is turned
   * off: they hold its whole Interest, steps and all. */
  forget(part: string) {
    const stored = this.read();
    const { [part]: _, ...hidden } = stored.hidden;
    this.write({
      ...stored,
      receipts: stored.receipts.filter((receipt) => receipt.part !== part),
      hidden,
    });
  }
  show(part: string) {
    const stored = this.read();
    const { [part]: _, ...hidden } = stored.hidden;
    this.write({ ...stored, hidden });
  }
}

/** Where builds before the view scope kept receipts:
 * `buzz.bestie.updates.v1:<scope>:<agent>`. */
const LEGACY_KEY = "buzz.bestie.updates.v1:";
/** The view key later builds kept them under, before agent view state:
 * `bestie.updates.v1:<agent>` in the community's scope. */
const SCOPED_KEY = "bestie.updates.v1:";
const VIEW_KEY = "buzz-view.v1:";
/** Moves receipts earlier builds kept, outside the view scope or under a key
 * of their own in it, to their agent's view state in their own scope, so
 * removing the agent or its community from this device clears them too. Only
 * Bestie knows the old keys, so each goes even when its move can't be saved:
 * it holds whole Interests. Another viewer's or community's move is its own. */
export function adoptLegacyReceipts() {
  const keys: string[] = [];
  const scoped: { scope: string; key: string }[] = [];
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith(LEGACY_KEY)) keys.push(key);
      else if (key?.startsWith(VIEW_KEY)) {
        let pair: unknown;
        try {
          pair = JSON.parse(key.slice(VIEW_KEY.length));
        } catch {
          continue;
        }
        if (
          Array.isArray(pair) &&
          typeof pair[0] === "string" &&
          typeof pair[1] === "string" &&
          pair[1].startsWith(SCOPED_KEY)
        )
          scoped.push({ scope: pair[0], key: pair[1] });
      }
    }
  } catch {
    return;
  }
  for (const { scope, key } of scoped) {
    const agent = key.slice(SCOPED_KEY.length);
    if (agent) new Receipts(scope, agent).adopt(readView(scope, key, null));
    try {
      clearView(scope, key);
    } catch {
      // Storage refused it; the next start tries again.
    }
  }
  for (const key of keys) {
    const rest = key.slice(LEGACY_KEY.length);
    // Scopes may hold ":"; agent keys never do.
    const at = rest.lastIndexOf(":");
    let stored: unknown = null;
    try {
      stored = JSON.parse(localStorage.getItem(key) ?? "null");
    } catch {}
    if (at >= 0)
      new Receipts(rest.slice(0, at), rest.slice(at + 1)).adopt(stored);
    localStorage.removeItem(key);
  }
}

const plain = (text: string) =>
  text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .trim();
const same = (a: string, b: string) => plain(a) === plain(b);
const label = (text: string, feature: Feature) => {
  const state = interestState(text, feature);
  return "version" in state ? `v${state.version}` : "untracked";
};

export type ShownInterest = AttentionObject & { value: Interest };

/** The feature's Interest on `agent`, as the switch shows it. */
export function liveInterest(agent: Agent, feature: Feature) {
  const object = feature.timer
    ? agent.attention[interestSlug(feature.timer.id)]
    : undefined;
  return object?.value.type === "interest"
    ? (object as ShownInterest)
    : undefined;
}

/** The version the owner accepted here, from the latest receipt that
 * installed one, if its Interest is still what is there between the
 * markers. Text outside them doesn't count. */
export function acceptedVersion(
  receipts: Receipts,
  feature: Feature,
  live: string,
) {
  const receipt = receipts
    .list(feature.id)
    .find(({ accepts, status }) => accepts && status === "applied");
  if (!receipt) return undefined;
  const markers = (text: string) => {
    const opening = /<!-- buzz:bestie\/\S+ v\d+ -->/.exec(text)?.[0];
    const start = opening ? text.indexOf(opening) + opening.length : -1;
    const end = text.lastIndexOf("<!-- /buzz:bestie/");
    return opening && end > start
      ? `${opening}\n${plain(text.slice(start, end))}`
      : undefined;
  };
  const accepted = markers(receipt.after.instructions);
  return accepted && accepted === markers(live) ? receipt.to : undefined;
}

/** The latest receipt Undo can take back: one that changed the steps, not
 * a restart, saved or of unknown outcome. A save that was refused changed
 * nothing, so the one before it is still the latest. */
export function undoable(receipts: Receipts, feature: Feature) {
  const receipt = receipts
    .list(feature.id)
    .find(({ action, status }) => action !== "restart" && status !== "failed");
  return receipt &&
    ["update", "adopt", "restore", "undo"].includes(receipt.action) &&
    receipt.before &&
    (receipt.status === "applied" || receipt.status === "unresolved")
    ? receipt
    : undefined;
}

/** One part of an Interest set up by hand, against the version it is
 * closest to: lines it adds, which Adopt can keep, or lines of that version
 * it changes or lacks, which the new version's text replaces. */
export type AdoptPart = Readonly<{
  kind: "addition" | "difference";
  text: string;
  /** For an addition: whether it comes before the version's steps. */
  above?: boolean;
  /** For a difference: the lines that took its place, which the new
   * version's text replaces too. */
  yours?: string;
}>;

/** What shows a line is a given line of the steps, however it is worded:
 * a step's number, or else the words before its first full stop. */
const head = (line: string) => {
  const step = /^\s*(\d+)\.\s/.exec(line);
  if (step) return `step ${step[1]}`;
  return /^(.+?)\.(?:\s|$)/.exec(line.trim())?.[1];
};

/** How `text`, set up by hand, would become the latest version: the
 * version it is closest to, and its parts, each addition a block of lines
 * set apart by blank lines. Of lines that take the place of some of the
 * version's, only those with the same head as one they replace are a
 * rewording; any other line is offered as an addition, so no one's text is
 * dropped because it is near a changed step. */
export function adoptPlan(text: string, feature: Feature) {
  const closest = closestVersion(text, feature);
  const steps = shippedSteps(feature, closest) ?? "";
  // Markers of a version this build doesn't have are no one's lines.
  const lines = withoutMarkers(text, feature);
  const changes = diffLines(`${plain(steps)}\n`, `${plain(lines)}\n`);
  const parts: AdoptPart[] = [];
  let seen = false;
  const add = (value: string) => {
    for (const block of value.split(/\n[ \t]*\n/))
      if (block.trim())
        parts.push({ kind: "addition", text: plain(block), above: !seen });
  };
  changes.forEach((change, index) => {
    if (!change.added && !change.removed) {
      if (change.value.trim()) seen = true;
      return;
    }
    if (change.added) {
      // Lines after removed ones are worked out with them, below.
      if (!changes[index - 1]?.removed) add(change.value);
      return;
    }
    const next = changes[index + 1]?.added ? changes[index + 1] : undefined;
    const added = next?.value.split("\n") ?? [];
    const count = (lines: string[]) => {
      const counts = new Map<string, number>();
      for (const line of lines) {
        const key = line.trim() ? head(line) : undefined;
        if (key !== undefined) counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return counts;
    };
    const removed = count(change.value.split("\n"));
    const replacing = count(added);
    // Lines that reword a step change the version; they aren't kept beside
    // its text. A head on more lines than it replaces doesn't say which
    // one is the rewording, so each of them is kept. The rest, kept in
    // order, split where a rewording was.
    const yours: string[] = [];
    let rest = "";
    for (const line of added) {
      const key = line.trim() ? head(line) : undefined;
      if (
        key !== undefined &&
        (replacing.get(key) ?? 0) <= (removed.get(key) ?? 0)
      ) {
        yours.push(line);
        rest += "\n\n";
      } else rest += `${line}\n`;
    }
    const replaced = plain(yours.join("\n"));
    if (change.value.trim() || replaced)
      parts.push({
        kind: "difference",
        text: plain(change.value),
        ...(replaced && { yours: replaced }),
      });
    add(rest);
  });
  return { closest, parts };
}

/** The latest version, with the additions in `keep` above or below it.
 * Words that sat on a marker's line go back on one of its marker lines, so
 * that alone they don't read as a marker. */
export function adopted(feature: Feature, keep: readonly AdoptPart[]) {
  const above = keep.filter((part) => part.above).map(({ text }) => text);
  const below = keep.filter((part) => !part.above).map(({ text }) => text);
  return withWordsKept(
    [...above, interestText(feature), ...below].join("\n\n"),
    feature,
  );
}

export const bytes = (text: string) => new TextEncoder().encode(text).length;

/** What the owner chose to do to a feature's Interest. Update, Restore and
 * Take version N put the latest steps between the markers; Adopt saves
 * `text`; Undo, and Restore backup of an unresolved receipt, put back the
 * receipt's before-image. */
export type InterestOp =
  | Readonly<{ action: "update" | "restore" }>
  | Readonly<{ action: "adopt"; text: string }>
  | Readonly<{ action: "undo"; receipt: Receipt; anyway?: boolean }>;

export class DriftError extends Error {
  constructor(readonly live: ShownInterest) {
    super("It has changed since you updated it.");
  }
}
const CONFLICT = "Attention changed. Review it and try again.";
/** Receipts whose save is under way here, which recovery leaves alone. */
const saving = new Set<string>();

/** Changes the feature's Interest as `op` says, keeping its pause, title
 * and summary. The receipt, with the whole Interest before and after, is
 * saved first, and nothing is changed if it can't be; Attention is then
 * saved only if the Interest is still the one shown. A save refused as
 * changed marks it failed; one whose outcome isn't known leaves it to
 * `recover`. Undo of an Interest changed since is refused with
 * `DriftError` unless `anyway`. */
export async function applyInterest(
  agents: FeatureAgents,
  agent: Agent,
  feature: Feature,
  op: InterestOp,
  receipts: Receipts,
  /** The Interest the owner was shown, as a dialog opened on it: the change
   * is worked out from it and saved only if it is still there. */
  shown?: ShownInterest,
) {
  const live = shown ?? liveInterest(agent, feature);
  if (!live) throw new Error(`${feature.title} is partly saved.`);
  const current = live.value.instructions;
  // A version this build doesn't have is a newer Buzz's to change, Undo
  // and Restore backup too.
  if (interestState(current, feature).state === "ahead")
    throw new Error(
      `${feature.title} was set by a newer Buzz. Update Buzz to change it here.`,
    );
  let instructions: string;
  if (op.action === "undo") {
    const before = op.receipt.before;
    if (!before) throw new Error("No backup on this device.");
    if (!op.anyway && !same(current, op.receipt.after.instructions))
      throw new DriftError(live);
    instructions = before.instructions;
  } else
    instructions =
      op.action === "adopt" ? op.text : updatedInterest(current, feature);
  // Update, Restore and Adopt save the latest version, which must read as
  // it; Undo puts back whatever was there.
  if (
    op.action !== "undo" &&
    interestState(instructions, feature).state !== "current"
  )
    throw new Error(
      `This wouldn't save ${feature.title} as version ${feature.version}, so nothing was saved.`,
    );
  const size = bytes(instructions);
  if (size > INTEREST_LIMIT)
    throw new Error(
      `This would make ${feature.title} too long to save (${Math.ceil(size / 1024)} KB of 16 KB). Remove some kept lines first.`,
    );
  const after: Interest = { ...live.value, instructions };
  const to = label(instructions, feature);
  const receipt: Receipt = {
    id: crypto.randomUUID(),
    part: feature.id,
    action: op.action,
    from: label(current, feature),
    to,
    before: live.value,
    after,
    status: "prepared",
    accepts: op.action !== "undo" || to !== "untracked",
    ...(op.action === "undo" &&
      op.receipt.action === "undo" &&
      !op.receipt.redo && { redo: true }),
    at: Date.now(),
  };
  try {
    receipts.put(receipt);
  } catch {
    throw new Error("Couldn't save a backup, so nothing was changed.");
  }
  saving.add(receipt.id);
  try {
    await agents.save(agent.key, {
      attention: { [live.slug]: after },
      attentionExpected: { [live.slug]: live },
    });
  } catch (cause) {
    if (cause instanceof Error && cause.message === CONFLICT)
      mark(receipts, receipt.id, "failed");
    throw cause;
  } finally {
    saving.delete(receipt.id);
  }
  mark(receipts, receipt.id, "applied");
  return receipt;
}

/** A receipt's status, set if storage lets it: the save it records has
 * already happened or not. */
function mark(receipts: Receipts, id: string, status: Receipt["status"]) {
  try {
    receipts.mark(id, status);
  } catch {}
}

/** Records a change saved another way, as turning the feature on or
 * restarting it, which was saved whole or not at all. */
export function record(
  receipts: Receipts,
  feature: Feature,
  action: "on" | "restart",
  before: Interest | null,
  after: Interest,
) {
  try {
    receipts.put({
      id: crypto.randomUUID(),
      part: feature.id,
      action,
      from: before ? label(before.instructions, feature) : "off",
      to: label(after.instructions, feature),
      before,
      after,
      status: "applied",
      accepts: action === "on",
      at: Date.now(),
    });
  } catch {}
}

/** Keep current: the owner keeps the Interest as it is now, which settles
 * every change of the feature still left unresolved, not only the latest,
 * so none comes back once a later one is trimmed away. Throws if storage
 * refuses. */
export function keep(receipts: Receipts, feature: Feature) {
  for (const receipt of receipts.list(feature.id))
    if (receipt.status === "unresolved") receipts.mark(receipt.id, "kept");
}

/** Settles each receipt of the feature left prepared, as by a crash or a
 * lost answer, from the Interest there now: its after-image means it was
 * saved, its before-image that it wasn't, and anything else is unresolved,
 * for the owner to review. */
export function recover(receipts: Receipts, feature: Feature, agent: Agent) {
  const live = liveInterest(agent, feature)?.value.instructions;
  for (const receipt of receipts.list(feature.id)) {
    if (receipt.status !== "prepared" || saving.has(receipt.id)) continue;
    const status =
      live !== undefined && same(live, receipt.after.instructions)
        ? "applied"
        : live !== undefined &&
            receipt.before &&
            same(live, receipt.before.instructions)
          ? "failed"
          : "unresolved";
    mark(receipts, receipt.id, status);
  }
}
