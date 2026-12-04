import { listByteSize } from "./budget";
import type { EventData, ReadFilter } from "./events";

const newest = (a: EventData, b: EventData) =>
  b.created_at - a.created_at || a.id.localeCompare(b.id);

/** Read a finite history window without dropping events tied at the page boundary. */
export async function readEventPages(
  read: (filters: readonly ReadFilter[]) => Promise<readonly EventData[]>,
  filter: ReadFilter,
  firstPage?: readonly EventData[],
) {
  let page = firstPage ?? (await read([filter]));
  if (page.length < filter.limit) return page;
  const events = [...page];
  while (page.length >= filter.limit) {
    if (events.length > 4_000 || listByteSize(events) > 8 * 1024 * 1024)
      throw new Error("The relay history exceeded the read budget.");
    const last = [...page].sort(newest).at(-1);
    if (!last) break;
    page = await read([
      { ...filter, until: last.created_at, before_id: last.id },
    ]);
    if (page.some((event) => newest(last, event) >= 0))
      throw new Error("The relay history did not advance.");
    events.push(...page);
  }
  return events;
}
