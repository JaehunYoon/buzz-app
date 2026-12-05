// Browser fixture builds record a bounded trace of message-link offer
// decisions, so a hosted failure can say which reader and guard decided it.
// Other builds define the flag as "0": `navigationRecords` is undefined and
// call sites skip their arguments through optional chaining.

type Value = string | number | boolean | object | undefined;
export type NavigationRecord = Readonly<
  Record<string, string | number | boolean | undefined>
>;

const CAPACITY = 512;

function createRecords() {
  const ids = new WeakMap<object, number>();
  let armed = false;
  let next = 0;
  let sequence = 0;
  let dropped = 0;
  let records: NavigationRecord[] = [];
  const id = (value: object) => {
    let known = ids.get(value);
    if (known === undefined) {
      known = ++next;
      ids.set(value, known);
    }
    return known;
  };
  return {
    /** Objects are kept only as small identities, never their contents. */
    record(kind: string, fields: Readonly<Record<string, Value>> = {}) {
      if (!armed) return;
      sequence++;
      if (records.length >= CAPACITY) {
        dropped++;
        return;
      }
      const entry: Record<string, string | number | boolean | undefined> = {
        sequence,
        at: Math.round(performance.now() * 1000) / 1000,
        kind,
      };
      for (const [key, value] of Object.entries(fields))
        entry[key] = typeof value === "object" ? id(value) : value;
      records.push(entry);
    },
    arm() {
      armed = true;
      sequence = 0;
      dropped = 0;
      records = [];
    },
    drain() {
      armed = false;
      const drained = { capacity: CAPACITY, dropped, records };
      records = [];
      return drained;
    },
  };
}

export const navigationRecords =
  import.meta.env.VITE_BUZZ_TEST_DIAGNOSTICS === "1"
    ? createRecords()
    : undefined;
