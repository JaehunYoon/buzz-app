// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { GitHubLinkResult, GitHubLinks } from "../builderlab/github-links";
import { GitHubRateLimited } from "./data";
import { GitHubLinkCard } from "./GitHubLinkCard";
import type { PullState, PullStates } from "./pull-states";

afterEach(cleanup);

const url = "https://github.com/acme-corp/payments-service/pull/702";

function fakeStates(initial: PullState | "failed" | undefined, error?: Error) {
  return {
    get: () => initial,
    watch: () => () => {},
    readAt: () => (error ? { readAt: 0, error } : undefined),
  } as unknown as PullStates;
}
const known: PullState = { state: "open", title: "Add retries" };
const preview: GitHubLinkResult = {
  kind: "ok",
  preview: {
    kind: "pull",
    title: "Add retries",
    state: "draft",
    author: "octocat",
    labels: [{ name: "bug", color: "d73a4a" }, { name: "wip" }],
    checks: { success: 2, failure: 1, pending: 0 },
  },
};
function links(...answers: GitHubLinkResult[]) {
  const preview = vi.fn(async () => answers.shift() ?? { kind: "unavailable" });
  return { service: { preview } as GitHubLinks, preview };
}
const card = (
  states: PullStates,
  service: GitHubLinks | undefined,
  open = vi.fn(() => true),
) =>
  render(
    <GitHubLinkCard
      url={url}
      open={open}
      states={states}
      githubLinks={() => service}
    />,
  );

it("shows a private pull request's title, state, author, labels and checks, and opens it on click", async () => {
  const open = vi.fn(() => true);
  const h = links(preview);
  card(fakeStates("failed"), h.service, open);
  const shown = await screen.findByRole("button", { name: /Add retries/ });
  expect(shown).toHaveTextContent("payments-service#702");
  expect(shown).toHaveTextContent("Pull request draft");
  expect(shown).toHaveTextContent("octocat");
  expect(shown).toHaveTextContent("bug");
  expect(shown).toHaveTextContent("wip");
  expect(shown).toHaveTextContent("2 passing · 1 failing");
  expect(h.preview).toHaveBeenCalledWith(
    { owner: "acme-corp", repo: "payments-service", number: 702 },
    expect.objectContaining({ refresh: false }),
  );
  fireEvent.click(shown);
  expect(open).toHaveBeenCalledTimes(1);
});

it("offers Connect GitHub through an external link, and reads again when the window is back", async () => {
  const h = links(
    { kind: "needsConnect", connectUrl: "https://builderlab.example/connect" },
    preview,
  );
  card(fakeStates("failed"), h.service);
  const connect = await screen.findByRole("link", { name: "Connect GitHub" });
  expect(connect).toHaveAttribute("href", "https://builderlab.example/connect");
  expect(connect).toHaveAttribute("target", "_blank");
  fireEvent.click(connect);
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(
    await screen.findByRole("button", { name: /Add retries/ }),
  ).toBeInTheDocument();
  expect(h.preview).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ refresh: true }),
  );
});

it.each([
  [
    "a link that was not found",
    { kind: "notFound" } as const,
    "failed" as const,
  ],
  [
    "a link Builderlab could not read",
    { kind: "unavailable" } as const,
    "failed" as const,
  ],
])("shows no card for %s", async (_name, result, state) => {
  const h = links(result);
  const { container } = card(fakeStates(state), h.service);
  await waitFor(() => expect(h.preview).toHaveBeenCalled());
  expect(container).toBeEmptyDOMElement();
});

it("asks nothing for a link the person's own reads showed or could not yet read", () => {
  const h = links(preview);
  for (const states of [
    fakeStates(known),
    fakeStates(undefined),
    fakeStates("failed", new GitHubRateLimited(0)),
  ]) {
    const { container } = card(states, h.service);
    expect(container).toBeEmptyDOMElement();
  }
  expect(h.preview).not.toHaveBeenCalled();
});

it("shows no card where Builderlab is not available", () => {
  const { container } = card(fakeStates("failed"), undefined);
  expect(container).toBeEmptyDOMElement();
});
