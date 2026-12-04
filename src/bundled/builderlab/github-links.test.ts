import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Host, HostResponse } from "../../features/host/service";
import {
  createGitHubLinks,
  GITHUB_LINK_TTL_MS,
  type GitHubLink,
} from "./github-links";
import { createTestSession, deferred } from "./test-helpers";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const link: GitHubLink = {
  owner: "acme-corp",
  repo: "payments-service",
  number: 702,
};
const reply = (body: unknown, status = 200): HostResponse => ({
  status,
  headers: {},
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const pull = {
  status: "GITHUB_LINK_PREVIEW_STATUS_OK",
  preview: {
    kind: "GITHUB_LINK_KIND_PULL_REQUEST",
    title: "Add retries",
    state: "GITHUB_LINK_STATE_DRAFT",
    author_login: "octocat",
    labels: [
      { name: "bug", color: "d73a4a" },
      { name: "wip", color: "not a color" },
    ],
    checks: { success: 2, failure: 1 },
    html_url: "https://github.com/acme-corp/payments-service/pull/702",
    updated_at: "2026-11-19T11:00:00Z",
  },
};

async function fixture(
  answer: (input: Parameters<Host["request"]>[0]) => Promise<HostResponse>,
) {
  const host: Host = { runCommand: vi.fn(), request: vi.fn(answer) };
  let signIns = 0;
  const session = createTestSession(
    async () => ({
      revision: `revision-${++signIns}`,
      account: {
        subject: "user",
        email: "a@example.com",
        canUseRemoteAgents: false,
        canUseBuilderlabDecisions: false,
        canUseHostedTranscription: false,
      },
    }),
    undefined,
    host,
  );
  await session.signIn();
  return { host, session, links: createGitHubLinks(session) };
}

it("asks the Builderlab API's link-preview route and reads a pull request", async () => {
  const h = await fixture(async () => reply(pull));
  expect(await h.links.preview(link)).toEqual({
    kind: "ok",
    preview: {
      kind: "pull",
      title: "Add retries",
      state: "draft",
      author: "octocat",
      labels: [{ name: "bug", color: "d73a4a" }, { name: "wip" }],
      checks: { success: 2, failure: 1, pending: 0 },
    },
  });
  expect(h.host.request).toHaveBeenCalledWith({
    url: "https://builderlab.example/api/goose/v3/github/link-preview",
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      owner: "acme-corp",
      repo: "payments-service",
      number: 702,
    }),
  });
});

it("reads an issue without checks", async () => {
  const h = await fixture(async () =>
    reply({
      status: "GITHUB_LINK_PREVIEW_STATUS_OK",
      preview: {
        kind: "GITHUB_LINK_KIND_ISSUE",
        title: "Cards for private links",
        state: "GITHUB_LINK_STATE_CLOSED",
        checks: { success: 3 },
      },
    }),
  );
  expect(await h.links.preview(link)).toEqual({
    kind: "ok",
    preview: {
      kind: "issue",
      title: "Cards for private links",
      state: "closed",
      labels: [],
    },
  });
});

it.each([
  [
    "needs connect",
    reply({
      status: "GITHUB_LINK_PREVIEW_STATUS_NEEDS_CONNECT",
      needs_connect: { connect_url: "https://builderlab.example/connections" },
    }),
    {
      kind: "needsConnect",
      connectUrl: "https://builderlab.example/connections",
    },
  ],
  [
    "a connect link that is not a web address",
    reply({
      status: "GITHUB_LINK_PREVIEW_STATUS_NEEDS_CONNECT",
      needs_connect: { connect_url: "javascript:alert(1)" },
    }),
    { kind: "unavailable" },
  ],
  [
    "not found",
    reply({ status: "GITHUB_LINK_PREVIEW_STATUS_NOT_FOUND" }),
    { kind: "notFound" },
  ],
  ["rate limited", reply({}, 429), { kind: "unavailable" }],
  ["a bad request", reply({}, 400), { kind: "unavailable" }],
  ["a bad gateway", reply("<html>", 502), { kind: "unavailable" }],
  ["a body that is not JSON", reply("<html>"), { kind: "unavailable" }],
  [
    "an unspecified status",
    reply({ status: "GITHUB_LINK_PREVIEW_STATUS_UNSPECIFIED" }),
    { kind: "unavailable" },
  ],
  [
    "an OK without a title",
    reply({ ...pull, preview: { ...pull.preview, title: "" } }),
    { kind: "unavailable" },
  ],
])("answers %s", async (_name, response, expected) => {
  const h = await fixture(async () => response);
  expect(await h.links.preview(link)).toEqual(expected);
});

it("leaves the link plain when the request cannot be sent, and asks again next time", async () => {
  let fail = true;
  const h = await fixture(async () => {
    if (fail) throw new Error("offline");
    return reply({ status: "GITHUB_LINK_PREVIEW_STATUS_NOT_FOUND" });
  });
  expect(await h.links.preview(link)).toEqual({ kind: "unavailable" });
  fail = false;
  expect(await h.links.preview(link)).toEqual({ kind: "notFound" });
});

it("keeps an answer for three minutes, then asks again", async () => {
  const h = await fixture(async () =>
    reply({ status: "GITHUB_LINK_PREVIEW_STATUS_NOT_FOUND" }),
  );
  await h.links.preview(link);
  await h.links.preview({ ...link, owner: "Acme-Corp" });
  expect(h.host.request).toHaveBeenCalledTimes(1);
  await h.links.preview({ ...link, number: 703 });
  expect(h.host.request).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(GITHUB_LINK_TTL_MS - 1);
  await h.links.preview(link);
  expect(h.host.request).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1);
  await h.links.preview(link);
  expect(h.host.request).toHaveBeenCalledTimes(3);
  await h.links.preview(link, { refresh: true });
  expect(h.host.request).toHaveBeenCalledTimes(4);
});

it("shares one request between concurrent reads, and an abort only stops waiting", async () => {
  const answer = deferred<HostResponse>();
  const h = await fixture(() => answer.promise);
  const abort = new AbortController();
  const first = h.links.preview(link, { signal: abort.signal });
  const second = h.links.preview(link);
  abort.abort(new DOMException("Gone", "AbortError"));
  await expect(first).rejects.toThrow("Gone");
  answer.resolve(reply({ status: "GITHUB_LINK_PREVIEW_STATUS_NOT_FOUND" }));
  expect(await second).toEqual({ kind: "notFound" });
  expect(h.host.request).toHaveBeenCalledTimes(1);
});

it("is unavailable without a request while signed out, and forgets answers across sign-ins", async () => {
  const h = await fixture(async () =>
    reply({ status: "GITHUB_LINK_PREVIEW_STATUS_NOT_FOUND" }),
  );
  await h.links.preview(link);
  h.session.signOut();
  expect(await h.links.preview(link)).toEqual({ kind: "unavailable" });
  expect(h.host.request).toHaveBeenCalledTimes(1);
  await h.session.signIn();
  await h.links.preview(link);
  expect(h.host.request).toHaveBeenCalledTimes(2);
});
