// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentPortrait } from "./AgentCard";

const relay = "https://relay.example.test";
const poster = `${relay}/media/${"a".repeat(64)}.png`;
const animation = `${relay}/media/${"b".repeat(64)}.png`;
const agent = {
  name: "Ada",
  picture: `${poster}#buzz-anim=${encodeURIComponent(animation)}`,
};
const proxied = (url: string) =>
  `/api/relay/${encodeURIComponent(relay)}/media?url=${encodeURIComponent(url)}`;

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
  vi.unstubAllGlobals();
});

function setup() {
  vi.stubGlobal("fetch", async () => Response.json({}));
  const decoded = vi.fn(() => Promise.resolve());
  HTMLImageElement.prototype.decode = decoded;
  return decoded;
}

it("plays an uploaded animation where the portrait is large", async () => {
  setup();
  const { container } = render(
    <AgentPortrait agent={agent} community={relay} animated />,
  );
  await waitFor(() =>
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      proxied(animation),
    ),
  );
});

it("keeps the small still, and fetches no animation, elsewhere", async () => {
  const decoded = setup();
  const { container } = render(
    <AgentPortrait agent={agent} community={relay} />,
  );
  await waitFor(() =>
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      proxied(poster.replace(/\.png$/, ".thumb.webp")),
    ),
  );
  expect(decoded).not.toHaveBeenCalled();
});
