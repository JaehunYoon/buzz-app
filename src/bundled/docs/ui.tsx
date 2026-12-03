import { createContext, useContext, useMemo } from "react";
import type { RelaySession } from "../../features/relay/session";
import type { Context } from "../../plugins/author";

type PagesUi = {
  conversation: Context["conversation"]["ui"];
  panels: Pick<Context["panels"], "useTabTitle">;
};

const Ui = createContext<PagesUi | undefined>(undefined);
export const DocsUiProvider = Ui.Provider;
export function useDocsUi() {
  const ui = useContext(Ui);
  if (!ui) throw new Error("Docs requires its host UI provider.");
  return ui;
}

export function useDocImages(session: RelaySession, channel?: string) {
  // The native media cache uses the channel to evict images on access loss.
  return useMemo(
    () => ({
      session: {
        media: (url: string, size?: "small") =>
          session.media(url, size, channel ?? null),
      },
    }),
    [session, channel],
  );
}
