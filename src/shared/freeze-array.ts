const STABLE = Symbol("stable array");

/** Freezes `items` in development and test builds. In production it returns
 * them unfrozen. JavaScriptCore turns a frozen array into sparse array
 * storage, so every indexed read and iteration of it is several times slower,
 * which adds up for arrays rebuilt per message or per update. Keep the
 * `readonly` type either way; production enforces it by contract only.
 *
 * Use `Object.freeze` instead for arrays built once (module constants, shared
 * empty singletons) and for data that guards an integrity boundary, such as
 * the tags of an admitted event. Use `publishStable` for an array that a cache
 * keyed by array identity reads. */
export function freezeArray<T extends readonly unknown[]>(
  items: T,
): Readonly<T> {
  return import.meta.env?.DEV ? Object.freeze(items) : items;
}

/** `freezeArray`, plus a production tag that `isStableArray` recognizes, for
 * the arrays that feed identity caches. Tagging costs more per array than
 * freezing on V8, so do not use it for arrays that no cache reads. */
export function publishStable<T extends readonly unknown[]>(
  items: T,
): Readonly<T> {
  if (import.meta.env?.DEV) return Object.freeze(items);
  if (Object.isExtensible(items) && !Object.hasOwn(items, STABLE)) {
    // Not enumerable, so spread, Object.assign and deep equality never see it;
    // not configurable, so it cannot be removed or redefined.
    Object.defineProperty(items, STABLE, { value: true });
  }
  return items;
}

/** Whether `items` will never change: frozen, or published through
 * `publishStable`. Caches keyed by array identity use this where they used
 * `Object.isFrozen`, which production arrays no longer satisfy. */
export function isStableArray(items: readonly unknown[]): boolean {
  return Object.isFrozen(items) || Object.hasOwn(items, STABLE);
}
