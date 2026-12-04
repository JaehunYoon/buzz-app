import type { ContributionReader, SendGate } from "../conversation/contracts";
import { viewRevision } from "../../shared/view-state";
import type { RelaySession } from "../relay/session";
import { composerToken } from "./composer-token";
import {
  heldLive,
  type KeptQuestion,
  keepQuestions,
  keptAt,
  keptViewKey,
  readHandle,
  writeHandle,
} from "./kept-questions";
import { signMessageTokens } from "./message-tokens";
import { type AskGate, soloAskBlocked, soloAskHeld } from "./solo-ask";

/** A handle names one question a plugin's send gate took. It is only a random
 * id: nothing in it says which draft, channel or thread the question came
 * from. Buzz saves where the question is under the handle (see
 * `handleViewKey`) before anything is told of it, and throws when that can't
 * be saved. The plugin treats the handle as opaque. */
export function mintHandle(scope: string, draftKey: string, item: string) {
  const handle = crypto.randomUUID();
  if (!writeHandle(scope, handle, { draftKey, item }))
    throw new Error(
      "Couldn’t save this question on this device, so it wasn’t asked. Your draft is kept.",
    );
  return handle;
}

const UNREADABLE =
  "Buzz can’t read this device’s saved questions right now. Try again in a moment.";
const EXPIRED =
  "This question waited too long for the plugin to send it. It’s kept in the draft for you to copy or put back.";
const GONE =
  "This question is no longer waiting to be sent. It was sent already, or taken back.";

/** Releases in progress, by account, plugin and handle: a second release of
 * the same handle gets the first one's answer, so the question is delivered
 * once. */
const releasing = new Map<string, Promise<string>>();

/** Finds the question `handle` names that is held for plugin `pluginId`, read
 * from this account's and community's own saved questions. */
function waiting(session: RelaySession, pluginId: string, handle: unknown) {
  const where =
    typeof handle === "string" ? readHandle(session.scope, handle) : null;
  // An index that can't be read is not a missing one: the question may be
  // behind it, so nothing is sent on a guess.
  if (where === undefined) throw new Error(UNREADABLE);
  const draftKey = where?.draftKey;
  // Likewise a list that can't be read, or makes no sense, is not an empty one.
  if (draftKey) {
    const saved = viewRevision(session.scope, keptViewKey(draftKey));
    if (saved === undefined) throw new Error(UNREADABLE);
    if (saved !== null)
      try {
        JSON.parse(saved);
      } catch {
        throw new Error(UNREADABLE);
      }
  }
  const found: KeptQuestion | undefined = draftKey
    ? keptAt(session.scope, draftKey).find(
        (item) => item.id === where?.item && item.held?.handle === handle,
      )
    : undefined;
  if (!draftKey || !found?.held) throw new Error(GONE);
  if (found.held.gate !== pluginId)
    throw new Error("This question isn’t waiting for this plugin.");
  // Expired, it is refused and never sent as an ordinary question: it stays
  // kept, shown as not sent, for the person.
  if (!heldLive(found.held)) throw new Error(EXPIRED);
  return { draftKey, item: found, held: found.held };
}

/** Sends a question a plugin's send gate took, when the plugin releases its
 * handle. The question is Buzz's, not the plugin's: it is read from this
 * device's saved questions, checked again against the Solo chat's visibility
 * and roster as read from the relay now, and handed to the outbox guarded, so
 * every delivery of it, Retry included, is checked again. It is taken out of
 * keeping before it is sent and put back if it can't be, so two releases
 * can't deliver it twice, and a refusal leaves it for the person to see, copy,
 * put back in a draft or discard. */
export function releaseHeldAsk(
  session: RelaySession,
  pluginId: string,
  handle: string,
): Promise<string> {
  const id = `${session.scope}\n${pluginId}\n${handle}`;
  const running = releasing.get(id);
  if (running) return running;
  const run = release(session, pluginId, handle).finally(() =>
    releasing.delete(id),
  );
  releasing.set(id, run);
  return run;
}
/** What each handle sent in this page, so a release repeated after it finished
 * returns the same event instead of reading as a question taken back. */
const sent = new Map<string, string>();

async function release(
  session: RelaySession,
  pluginId: string,
  handle: string,
): Promise<string> {
  const done = sent.get(`${session.scope}\n${pluginId}\n${handle}`);
  if (done) return done;
  const first = waiting(session, pluginId, handle);
  // An ask is a message to its Solo chat, never a reply in a thread; the
  // chat and agent are the ones written down, not anything the plugin says.
  const chat = await session.channelWrites.refreshMembership(first.held.chat, {
    metadata: true,
  });
  const blocked = soloAskBlocked(session, chat, first.held.agent);
  if (blocked) throw new Error(blocked);
  // The read took time: the person may have taken the question back, or
  // another release got here first. Nothing waits between this check and
  // taking it out of keeping.
  const { draftKey, item, held } = waiting(session, pluginId, handle);
  const tokens = (held.tokens ?? []).map((token) => {
    const valid = composerToken(token);
    if (!valid) throw new Error("This message has an invalid chip.");
    return valid;
  });
  const claimed = keepQuestions(session.scope, draftKey, (kept) =>
    kept.filter((entry) => entry.id !== item.id),
  );
  const putBack = () => {
    keepQuestions(session.scope, draftKey, (kept) => [...kept, item]);
    // Taking the question out ended its handle's index: it waits again.
    writeHandle(session.scope, handle, { draftKey, item: item.id });
  };
  if (!claimed) {
    putBack();
    throw new Error(
      "Couldn’t update this device’s saved copy of the question.",
    );
  }
  try {
    const guard = soloAskHeld(session, held.chat, held.agent);
    const event = signMessageTokens(tokens, () =>
      session.messages.send(
        held.chat,
        held.text,
        [held.agent],
        [],
        undefined,
        [],
        held.picks,
        guard,
      ),
    );
    sent.set(`${session.scope}\n${pluginId}\n${handle}`, event);
    return event;
  } catch (error) {
    // Not sent: kept again, still waiting for the plugin.
    putBack();
    throw error;
  }
}

const byKey = (a: { key: string }, b: { key: string }) =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

/** Legacy gate policy: owner decision pending (PR #3419).
 * A send gate that hasn't declared `soloAsks` is never shown a Solo question:
 * it could only be given it as a message, which a plugin can publish
 * without Buzz checking the chat again, and which an older Buzz can publish
 * with no check at all. So the question isn't asked, and the draft stays; this
 * says which plugin stopped it, or nothing when every gate can take it. */
export function legacySoloGate(
  gates: ContributionReader<SendGate> | undefined,
  pluginName?: (id: string) => string | undefined,
) {
  const old = [...(gates?.snapshot() ?? [])]
    .sort(byKey)
    .find((gate) => !gate.soloAsks);
  return old
    ? `${pluginName?.(old.pluginId) ?? old.pluginId} can’t take Solo questions yet, so this wasn’t sent.`
    : undefined;
}

/** The gates that take Solo questions, in the order gates are asked, each with
 * the plugin it belongs to. Call `legacySoloGate` first. */
export function soloGates(
  gates: ContributionReader<SendGate> | undefined,
  session: RelaySession,
  pluginName?: (id: string) => string | undefined,
): AskGate {
  return [...(gates?.snapshot() ?? [])].sort(byKey).flatMap((gate) => {
    const soloAsks = gate.soloAsks;
    return soloAsks
      ? [
          {
            plugin: gate.pluginId,
            name: pluginName?.(gate.pluginId) ?? gate.pluginId,
            hold: (handoff) => soloAsks.hold(handoff, session),
          },
        ]
      : [];
  });
}
