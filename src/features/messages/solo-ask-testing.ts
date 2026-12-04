/** Everything a plugin could read from `value`: the keys and values of the
 * object and of each prototype it inherits from, getters called, as one
 * string for a test to search. */
export function reachableText(value: unknown): string {
  const seen = new Set<unknown>();
  const parts: string[] = [];
  const visit = (item: unknown) => {
    if (typeof item === "string") parts.push(item);
    else if (typeof item === "number" || typeof item === "boolean")
      parts.push(String(item));
    if (!item || (typeof item !== "object" && typeof item !== "function"))
      return;
    if (seen.has(item)) return;
    seen.add(item);
    for (
      let at: object | null = item;
      at && at !== Object.prototype && at !== Function.prototype;
      at = Object.getPrototypeOf(at)
    )
      for (const key of Reflect.ownKeys(at)) {
        parts.push(String(key));
        const descriptor = Object.getOwnPropertyDescriptor(at, key);
        visit(descriptor?.get ? descriptor.get.call(item) : descriptor?.value);
      }
  };
  visit(value);
  return parts.join("\n");
}

/** Exclusive Web Locks for a test environment that has none, shared by every
 * module instance in the page the way a browser's are by every window of an
 * origin: one holder per name, the others wait their turn. Returns what puts
 * the environment back. */
export function installWebLocks() {
  const tails = new Map<string, Promise<unknown>>();
  const locks = {
    request(
      name: string,
      options: unknown,
      callback?: (lock: unknown) => unknown,
    ) {
      const run = (callback ?? options) as (lock?: unknown) => unknown;
      // `ifAvailable`: the callback gets no lock, at once, while another holds
      // the name.
      if (
        callback &&
        (options as { ifAvailable?: boolean } | undefined)?.ifAvailable &&
        tails.has(name)
      )
        return Promise.resolve(callback(null));
      const next = (tails.get(name) ?? Promise.resolve()).then(() =>
        run({ name }),
      );
      const tail = next.catch(() => {});
      tails.set(name, tail);
      void tail.then(() => {
        if (tails.get(name) === tail) tails.delete(name);
      });
      return next;
    },
  };
  const before = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", {
    value: locks,
    configurable: true,
  });
  return () => {
    if (before) Object.defineProperty(navigator, "locks", before);
    else Reflect.deleteProperty(navigator, "locks");
  };
}

/** A browser with no Web Locks. Returns what puts the environment back. */
export function removeWebLocks() {
  const before = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", {
    value: undefined,
    configurable: true,
  });
  return () => {
    if (before) Object.defineProperty(navigator, "locks", before);
    else Reflect.deleteProperty(navigator, "locks");
  };
}
