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
