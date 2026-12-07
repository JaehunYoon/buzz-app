import { useEffect, useState } from "react";
import type { PluginManager } from "../plugins/manager";

/** The sentence a plugin's delete confirmation adds when it still protects
 * agents, or "" when it protects none. */
export function protectionNotice(names: readonly string[]) {
  if (!names.length) return "";
  const last = names[names.length - 1];
  const list =
    names.length === 1 ? last : `${names.slice(0, -1).join(", ")} and ${last}`;
  return ` It protects ${list}. Deleting it removes their protection, so they run without security checks.`;
}

/** What plugin `id` protects while its delete confirmation is open. */
export function useProtectionNotice(
  plugins: PluginManager,
  id: string,
  open: boolean,
) {
  const [names, setNames] = useState<readonly string[]>([]);
  useEffect(() => {
    setNames([]);
    if (!open) return;
    let current = true;
    plugins.protects?.(id).then(
      (next) => {
        if (current) setNames(next);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [plugins, id, open]);
  return protectionNotice(names);
}
