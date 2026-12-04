import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { LinkPreviewProps } from "../../features/conversation/contracts";
import { GithubLogoIcon } from "../../shared/design-system/icons/index";
import { Button } from "../../shared/design-system/ui/Button";
import type {
  GitHubLinkPreview,
  GitHubLinkResult,
  GitHubLinks,
} from "../builderlab/github-links";
import { GitHubRateLimited } from "./data";
import { issueIcons, stateIcons } from "./pull-state-view";
import type { PullStates } from "./pull-states";
import { parseGitHubReference } from "./references";
import styles from "./GitHub.module.css";
import inlineStyles from "../../shared/InlineReference.module.css";

/** Whether the `gh` and public reads that name the link have shown it, or
 * were refused it. The public limit says nothing about access. */
function accessOf(states: PullStates, url: string) {
  const read = states.get(url);
  if (read === undefined) return "reading";
  if (read !== "failed") return "known";
  return states.readAt(url)?.error instanceof GitHubRateLimited
    ? "limited"
    : "denied";
}

const stateWords = {
  open: "Open",
  draft: "Draft",
  merged: "Merged",
  closed: "Closed",
};

function checksOf({ checks }: GitHubLinkPreview) {
  if (!checks) return;
  const parts = [
    checks.success && `${checks.success} passing`,
    checks.failure && `${checks.failure} failing`,
    checks.pending && `${checks.pending} running`,
  ].filter(Boolean);
  return {
    words: parts.join(" · "),
    tone: checks.failure
      ? "failure"
      : checks.pending
        ? "pending"
        : ("success" as const),
  };
}

function PreviewCard({
  preview,
  name,
  open,
}: {
  preview: GitHubLinkPreview;
  name: string;
  open: LinkPreviewProps["open"];
}) {
  const Icon =
    preview.kind === "issue" && preview.state === "open"
      ? issueIcons.open
      : stateIcons[preview.state];
  const checks = checksOf(preview);
  return (
    <button
      type="button"
      className={styles.linkCard}
      data-github-card="preview"
      onClick={() => {
        open();
      }}
    >
      <span className={styles.linkCardTitle}>
        <span
          className={styles.pullState}
          data-pr-state={preview.state}
          aria-hidden="true"
        >
          <Icon aria-hidden="true" className={inlineStyles.icon} />
        </span>
        <span>{preview.title}</span>
      </span>
      <span className={styles.linkCardMeta}>
        <span>
          {name} · {preview.kind === "pull" ? "Pull request" : "Issue"}{" "}
          {stateWords[preview.state].toLowerCase()}
          {preview.author ? ` · ${preview.author}` : ""}
        </span>
        {checks && (
          <span className={styles.linkCardChecks} data-checks={checks.tone}>
            {checks.words}
          </span>
        )}
      </span>
      {preview.labels.length > 0 && (
        <span className={styles.linkCardMeta}>
          {preview.labels.map((label) => (
            <span key={label.name} className={styles.linkCardLabel}>
              <span
                className={styles.linkCardLabelDot}
                aria-hidden="true"
                {...(label.color && {
                  style: { backgroundColor: `#${label.color}` },
                })}
              />
              {label.name}
            </span>
          ))}
        </span>
      )}
    </button>
  );
}

function ConnectCard({
  connectUrl,
  onConnect,
}: {
  connectUrl: string;
  onConnect(): void;
}) {
  return (
    <div className={styles.linkCardConnect} data-github-card="connect">
      <GithubLogoIcon size="1rem" aria-hidden="true" />
      <span>Connect GitHub to see this link</span>
      <Button
        size="sm"
        variant="outline"
        nativeButton={false}
        role="link"
        onClick={onConnect}
        render={(props) => (
          <a
            {...props}
            href={connectUrl}
            target="_blank"
            rel="noopener noreferrer"
          />
        )}
      >
        Connect GitHub
      </Button>
    </div>
  );
}

/** A card below a message for a pull request or issue link the person's own
 * GitHub reads could not show, from the Builderlab account's GitHub
 * connection. Anything else leaves the link as it is. */
export function GitHubLinkCard({
  url,
  open,
  states,
  githubLinks,
}: Pick<LinkPreviewProps, "url" | "open"> & {
  states: PullStates;
  githubLinks(): GitHubLinks | undefined;
}) {
  const reference = parseGitHubReference(url, { pullSubtargets: true });
  const identity = reference?.url ?? url;
  const subscribe = useCallback(
    (listener: () => void) => states.watch(identity, listener),
    [states, identity],
  );
  const access = useSyncExternalStore(subscribe, () =>
    accessOf(states, identity),
  );
  const [result, setResult] = useState<GitHubLinkResult>();
  const [connecting, setConnecting] = useState(false);
  const [reads, setReads] = useState(0);
  const denied = access === "denied";
  const [owner, repo] = reference?.repository.split("/") ?? [];
  const number = Number(identity.split("/").at(-1));

  useEffect(() => {
    const links = githubLinks();
    if (!denied || !links || !owner || !repo || !number) return;
    const controller = new AbortController();
    links
      .preview(
        { owner, repo, number },
        { signal: controller.signal, refresh: reads > 0 },
      )
      .then(setResult, () => {});
    return () => controller.abort();
  }, [denied, githubLinks, owner, repo, number, reads]);

  useEffect(() => {
    if (!connecting) return;
    const back = () => {
      setConnecting(false);
      setReads((count) => count + 1);
    };
    window.addEventListener("focus", back, { once: true });
    return () => window.removeEventListener("focus", back);
  }, [connecting]);

  if (!reference || !denied || !result) return null;
  if (result.kind === "ok")
    return (
      <PreviewCard
        preview={result.preview}
        name={`${reference.repository.slice(reference.repository.indexOf("/") + 1)}${reference.label}`}
        open={open}
      />
    );
  if (result.kind === "needsConnect")
    return (
      <ConnectCard
        connectUrl={result.connectUrl}
        onConnect={() => setConnecting(true)}
      />
    );
  return null;
}
