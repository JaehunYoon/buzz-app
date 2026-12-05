import { useLayoutEffect, useRef, useState } from "react";
import { navigationRecords } from "../navigation/decision-records";
import { messageLinkOffer, type PageNavigation } from "../navigation/service";

/** Hold the ordinary reveal only while the admitted link has an offer pending. */
export function useMessageLinkOffer(
  navigation: PageNavigation | undefined,
  verifiedRoot: () => string | undefined,
  checking = false,
  reader?: object,
) {
  const self = useRef({});
  const source = messageLinkOffer(navigation);
  const available = !!source?.available();
  const offer = available ? source : undefined;
  const [settled, setSettled] = useState<typeof offer>();
  const hasTime = !!offer?.remaining();
  const root = hasTime ? verifiedRoot() : undefined;
  const awaitingRoot = hasTime && !root && checking;
  // biome-ignore lint/correctness/useExhaustiveDependencies: records report this commit's evaluated values without rerunning the effect.
  useLayoutEffect(() => {
    const decided = (exit: string) =>
      navigationRecords?.record("offer-hook", {
        reader: reader ?? self.current,
        thread: !!reader,
        navigation,
        exit,
        source: !!source,
        available: source ? available : undefined,
        hasTime: offer ? hasTime : undefined,
        root: hasTime ? !!root : undefined,
        checking,
        awaitingRoot,
        settled: !!offer && settled === offer,
      });
    if (!offer || settled === offer) {
      decided(offer ? "settled" : "no-offer");
      return;
    }
    if (!root) {
      if (!awaitingRoot) {
        decided("no-root-no-hold");
        return;
      }
      decided("root-wait");
      // A reply can be ready independently of its root on older relays.
      const timeout = setTimeout(
        () => {
          decided("root-wait-expired");
          setSettled(() => offer);
        },
        Math.min(250, offer.remaining()),
      );
      return () => {
        decided("root-wait-cleanup");
        clearTimeout(timeout);
      };
    }
    const request = new AbortController();
    decided("run-scheduled");
    // A tab can replace a reader in the same commit that verifies the target.
    // Let that reader's cleanup run before invoking a page's resolver.
    void Promise.resolve().then(async () => {
      if (request.signal.aborted) {
        decided("run-cancelled");
        return;
      }
      decided("run-entered");
      try {
        await offer.run(root, () => verifiedRoot() === root, request.signal);
      } finally {
        decided(request.signal.aborted ? "run-aborted" : "run-settled");
        if (!request.signal.aborted) setSettled(() => offer);
      }
    });
    return () => {
      decided("run-cleanup");
      request.abort();
    };
  }, [offer, root, settled, verifiedRoot, awaitingRoot]);
  return !!offer && settled !== offer && (!!root || awaitingRoot);
}
