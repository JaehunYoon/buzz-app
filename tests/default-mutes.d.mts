import type { ReadTransport } from "../src/features/relay/transport.ts";
import type { RelayEvent } from "../src/features/relay/events.ts";

export function verifyDefaultMuteControls(
  connect: () => Promise<{
    transport: ReadTransport;
    records: Map<string, RelayEvent>;
    secret: Uint8Array;
  }>,
  manualCount: number,
): Promise<void>;
