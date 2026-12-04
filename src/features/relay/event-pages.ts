import { listByteSize } from "./budget";
import type { EventData, ReadFilter } from "./events";

const newest = (a: EventData, b: EventData) =>
  b.created_at - a.created_at || a.id.localeCompare(b.id);

export class EventPageBudgetError extends Error {}

/** Read a finite history window without dropping events tied at the page boundary. */
export async function readEventPages(
  read: (filters: readonly ReadFilter[]) => Promise<readonly EventData[]>,
  filter: ReadFilter,
  firstPage?: readonly EventData[],
) {
  let page = firstPage ?? (await read([filter]));
  const events = [...page];
  for (;;) {
    if (events.length > 4_000 || listByteSize(events) > 8 * 1024 * 1024)
      throw new EventPageBudgetError(
        "The relay history exceeded the read budget.",
      );
    if (page.length < filter.limit) return events;
    const last = [...page].sort(newest).at(-1);
    if (!last) return events;
    page = await read([
      { ...filter, until: last.created_at, before_id: last.id },
    ]);
    if (page.some((event) => newest(last, event) >= 0))
      throw new Error("The relay history did not advance.");
    events.push(...page);
  }
}
