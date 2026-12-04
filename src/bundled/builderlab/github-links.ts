import type { BuilderlabSession, Credential } from "./session";

export type GitHubLink = Readonly<{
  owner: string;
  repo: string;
  number: number;
}>;

export type GitHubLinkPreview = Readonly<{
  kind: "pull" | "issue";
  title: string;
  state: "open" | "draft" | "merged" | "closed";
  author?: string | undefined;
  labels: readonly Readonly<{ name: string; color?: string | undefined }>[];
  /** Pull requests only, and only when the head has any. */
  checks?: Readonly<{ success: number; failure: number; pending: number }>;
}>;

export type GitHubLinkResult =
  | Readonly<{ kind: "ok"; preview: GitHubLinkPreview }>
  | Readonly<{ kind: "needsConnect"; connectUrl: string }>
  | Readonly<{ kind: "notFound" }>
  | Readonly<{ kind: "unavailable" }>;

export type GitHubLinks = Readonly<{
  /** Reads the link as the signed-in account's own GitHub connection. Never
   * rejects except when `signal` aborts. A repeated link is answered from the
   * last read for a few minutes; `refresh` reads it again. */
  preview(
    link: GitHubLink,
    options?: Readonly<{ signal?: AbortSignal; refresh?: boolean }>,
  ): Promise<GitHubLinkResult>;
}>;

declare module "@deepseek-ai/cordis" {
  interface Context {
    githubLinks: GitHubLinks;
  }
}

export const GITHUB_LINK_TTL_MS = 3 * 60_000;
const CACHED_LINKS = 200;

const unavailable: GitHubLinkResult = Object.freeze({ kind: "unavailable" });
const notFound: GitHubLinkResult = Object.freeze({ kind: "notFound" });

type Json = Record<string, unknown>;
const object = (value: unknown): Json | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const text = (value: unknown) =>
  typeof value === "string" && value ? value : undefined;
const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : 0;

const KINDS: Record<string, GitHubLinkPreview["kind"]> = {
  GITHUB_LINK_KIND_PULL_REQUEST: "pull",
  GITHUB_LINK_KIND_ISSUE: "issue",
};
const STATES: Record<string, GitHubLinkPreview["state"]> = {
  GITHUB_LINK_STATE_OPEN: "open",
  GITHUB_LINK_STATE_DRAFT: "draft",
  GITHUB_LINK_STATE_MERGED: "merged",
  GITHUB_LINK_STATE_CLOSED: "closed",
};

function previewOf(value: unknown): GitHubLinkPreview | undefined {
  const preview = object(value);
  const kind = KINDS[text(preview?.kind) ?? ""];
  const state = STATES[text(preview?.state) ?? ""];
  const title = text(preview?.title);
  if (!preview || !kind || !state || !title) return;
  const labels = Array.isArray(preview.labels) ? preview.labels : [];
  const checks = object(preview.checks);
  const author = text(preview.author_login);
  const summary = checks && {
    success: count(checks.success),
    failure: count(checks.failure),
    pending: count(checks.pending),
  };
  return {
    kind,
    title,
    state,
    ...(author ? { author } : {}),
    labels: labels.flatMap((label) => {
      const name = text(object(label)?.name);
      const color = text(object(label)?.color);
      return name
        ? [
            {
              name,
              ...(color && /^[0-9a-f]{6}$/i.test(color) ? { color } : {}),
            },
          ]
        : [];
    }),
    ...(kind === "pull" &&
    summary &&
    summary.success + summary.failure + summary.pending > 0
      ? { checks: summary }
      : {}),
  };
}

function connectUrlOf(value: unknown) {
  const url = text(object(value)?.connect_url);
  try {
    const { protocol } = new URL(url ?? "");
    return protocol === "https:" || protocol === "http:" ? url : undefined;
  } catch {
    return undefined;
  }
}

/** Maps the Builderlab API's answer. Anything that is not one of its three
 * statuses, and any refusal such as a rate limit, leaves the link plain. */
export function linkResultOf(status: number, body: string): GitHubLinkResult {
  if (status !== 200) return unavailable;
  let value: Json | undefined;
  try {
    value = object(JSON.parse(body));
  } catch {
    return unavailable;
  }
  switch (value?.status) {
    case "GITHUB_LINK_PREVIEW_STATUS_OK": {
      const preview = previewOf(value.preview);
      return preview ? { kind: "ok", preview } : unavailable;
    }
    case "GITHUB_LINK_PREVIEW_STATUS_NEEDS_CONNECT": {
      const connectUrl = connectUrlOf(value.needs_connect);
      return connectUrl ? { kind: "needsConnect", connectUrl } : unavailable;
    }
    case "GITHUB_LINK_PREVIEW_STATUS_NOT_FOUND":
      return notFound;
    default:
      return unavailable;
  }
}

function until<T>(promise: Promise<T>, signal: AbortSignal | undefined) {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", abort);
    });
  });
}

/** Link reads over the Builderlab session. Concurrent reads of one link share
 * a request, and every answer but a failure to ask is kept for
 * `GITHUB_LINK_TTL_MS`, so a refusal also backs off. A new sign-in starts
 * empty: another account has another GitHub connection. */
export function createGitHubLinks(session: BuilderlabSession): GitHubLinks {
  const settled = new Map<
    string,
    Readonly<{ result: GitHubLinkResult; expires: number }>
  >();
  const pending = new Map<string, Promise<GitHubLinkResult>>();
  let signedInAs: Credential | undefined;

  async function read(
    credential: Credential,
    key: string,
    link: GitHubLink,
  ): Promise<GitHubLinkResult> {
    let result: GitHubLinkResult;
    try {
      const response = await session.request(credential, {
        path: "/v3/github/link-preview",
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          owner: link.owner,
          repo: link.repo,
          number: link.number,
        }),
      });
      result = linkResultOf(response.status, response.body);
    } catch {
      return unavailable;
    }
    if (signedInAs === credential) {
      if (settled.size >= CACHED_LINKS)
        settled.delete(settled.keys().next().value as string);
      settled.set(key, { result, expires: Date.now() + GITHUB_LINK_TTL_MS });
    }
    return result;
  }

  return {
    preview(link, { signal, refresh = false } = {}) {
      signal?.throwIfAborted();
      let credential: Credential;
      try {
        credential = session.credential();
      } catch {
        return Promise.resolve(unavailable);
      }
      if (credential !== signedInAs) {
        settled.clear();
        pending.clear();
        signedInAs = credential;
      }
      const key = `${link.owner}/${link.repo}#${link.number}`.toLowerCase();
      const held = settled.get(key);
      if (held && !refresh && held.expires > Date.now())
        return Promise.resolve(held.result);
      let request = pending.get(key);
      if (!request) {
        const started = read(credential, key, link).finally(() => {
          if (pending.get(key) === started) pending.delete(key);
        });
        request = started;
        pending.set(key, request);
      }
      return until(request, signal);
    },
  };
}
