// Deletes the threads an earlier Codex build kept for one-off turns, once
// their days are past keeping (`standaloneSessions`' cleanup record).
//
// A delete holds a lock in its app-server that other requests, as
// `thread/name/set`, wait on, and Codex 0.172 rescans every rollout for
// each, which takes tens of seconds in a large home. So no turn waits on one:
// a pass runs on an app-server of its own, only while no turn runs, asks for
// at most `limit` deletes, one at a time, and stops asking once work starts.
// `yield` ends it at once, without waiting for its server to exit, so the
// work that arrived is never delayed. An id leaves the record only once its
// delete succeeds or Codex reports no rollout for it: one cut short, refused
// or unanswered stays, through a restart, for a later pass.
import { standaloneSessions } from "../../features/agents/standalone-sessions";
import type { AgentStore } from "../../features/agents/store";
import { type AppServer, Refused } from "./rpc";

/** The most deletes a pass asks for. */
export const CLEANUP_DELETES = 10;
/** How long a pass waits for one delete: Codex takes minutes in a home of
 * tens of thousands of rollouts, and nothing else waits on this server. */
export const CLEANUP_DEADLINE_MS = 10 * 60_000;

type Server = Pick<AppServer, "request" | "close">;
type Pass = { stopped: boolean; server?: Server };

export class LegacyCleanup {
  private pass?: Pass | undefined;
  private disposed = false;
  constructor(
    private readonly storage: AgentStore,
    /** Opens the pass's own app-server. */
    private readonly open: () => Promise<Server>,
    /** Whether any turn runs or waits to start. */
    private readonly busy: () => boolean,
    private readonly limit = CLEANUP_DELETES,
    private readonly now: () => number = Date.now,
  ) {}
  /** Expires the days past keeping, then starts a pass unless one runs,
   * work runs or nothing is due. Says, once it ends, how many it deleted
   * and how many are still due. */
  run(): Promise<{ deleted: number; left: number }> | undefined {
    if (this.disposed || this.pass || this.busy()) return undefined;
    const pass: Pass = { stopped: false };
    this.pass = pass;
    const stop = () => pass.stopped || this.disposed || this.busy();
    const record = standaloneSessions(this.storage, "codex", "", this.now);
    return (async () => {
      try {
        await record.expire();
        if (stop() || !record.due()) return { deleted: 0, left: record.due() };
        const server = await this.open();
        pass.server = server;
        if (stop()) return { deleted: 0, left: record.due() };
        return await record.cleanup((threadId) => forget(server, threadId), {
          limit: this.limit,
          stop,
        });
      } catch (error) {
        console.error("Codex could not clean up past one-off threads", error);
        return { deleted: 0, left: record.due() };
      } finally {
        if (this.pass === pass) this.pass = undefined;
        void pass.server?.close();
      }
    })();
  }
  /** Ends the pass running, if any, for work that arrived: no delete is
   * asked for after this, and one Codex still works on is cut short and
   * kept for a later pass. Never waits. */
  yield() {
    const pass = this.pass;
    if (!pass) return;
    pass.stopped = true;
    this.pass = undefined;
    void pass.server?.close();
  }
  dispose() {
    this.disposed = true;
    this.yield();
  }
}

/** Deletes a one-off thread an earlier build kept, and its rollout. One
 * Codex reports no rollout for, by its id, is already gone; any other
 * refusal leaves it to retry. */
async function forget(server: Server, threadId: string) {
  await server
    .request("thread/delete", { threadId }, CLEANUP_DEADLINE_MS)
    .catch((error) => {
      if (!(error instanceof Refused && absent(error.message, threadId)))
        throw error;
    });
}
/** Whether Codex's refusal says it has no rollout for `threadId` itself. */
const absent = (message: string, threadId: string) => {
  const said = /^no rollout found for thread id (\S+)$/i.exec(message.trim());
  return said?.[1] === threadId;
};
