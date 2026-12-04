import { test, expect } from "./fixture.mjs";
import { openPage } from "./navigation.mjs";
import { settle } from "./timeline.mjs";

test.use({
  developmentReact: true,
  builderlabLogin: true,
  historyCounts: { alpha: 1, beta: 0 },
  savedCommunities: ["primary"],
});

const SIGNED_IN = {
  revision: "fixture-1",
  pending: false,
  auth: {
    subject: "fixture-user",
    email: "owner@example.com",
    name: "Fixture Owner",
    expiresAt: "2099-01-01T00:00:00Z",
  },
};

const PREVIEWS = {
  "payments-service": {
    status: "GITHUB_LINK_PREVIEW_STATUS_OK",
    preview: {
      kind: "GITHUB_LINK_KIND_PULL_REQUEST",
      title: "Retry GitHub link previews on transient failures",
      state: "GITHUB_LINK_STATE_OPEN",
      author_login: "octocat",
      labels: [
        { name: "bug", color: "d73a4a" },
        { name: "needs-review", color: "fbca04" },
      ],
      checks: { success: 4, failure: 1, pending: 2 },
      html_url: "https://github.com/acme-corp/payments-service/pull/702",
      updated_at: "2026-12-02T18:30:00Z",
    },
  },
  "ledger-tools": {
    status: "GITHUB_LINK_PREVIEW_STATUS_NEEDS_CONNECT",
    needs_connect: {
      connect_url: "https://builderlab.example/connections?extension=github",
    },
  },
  "treasury-ui": { status: "GITHUB_LINK_PREVIEW_STATUS_NOT_FOUND" },
};

test("private pull request links show a card, a Connect GitHub prompt, or stay plain", async ({
  page,
  app,
}, info) => {
  await page.addInitScript((signedIn) => {
    window.EventSource = new Proxy(window.EventSource, {
      construct(target, args) {
        if (!String(args[0]).endsWith("/api/builderlab/events"))
          return Reflect.construct(target, args);
        const source = {
          readyState: 1,
          onmessage: null,
          onerror: null,
          close() {
            this.readyState = 2;
          },
        };
        setTimeout(
          () => source.onmessage?.({ data: JSON.stringify(signedIn) }),
          0,
        );
        return source;
      },
    });
  }, SIGNED_IN);
  await page.route("**/api/builderlab/capabilities*", (route) =>
    route.fulfill({ json: { revision: SIGNED_IN.revision } }),
  );
  const forwarded = [];
  await page.route("**/api/builderlab/request", (route) => {
    const input = route.request().postDataJSON();
    const link = input.path === "/v3/github/link-preview";
    if (link) forwarded.push(input);
    return route.fulfill({
      json: {
        status: 200,
        headers: {},
        body: JSON.stringify(
          link ? (PREVIEWS[JSON.parse(input.body).repo] ?? {}) : {},
        ),
      },
    });
  });
  app.report.githubFailures = [
    "acme-corp/payments-service/pulls/702",
    "acme-corp/ledger-tools/pulls/88",
    "acme-corp/treasury-ui/pulls/5",
  ].map((path) => `https://api.github.com/repos/${path}`);
  await page.route("https://api.github.com/repos/**", (route) =>
    route.fulfill({ status: 404, json: { message: "Not Found" } }),
  );

  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto(app.origin);
  await openPage(page, "Messages");
  await page
    .getByRole("textbox", { name: "Message #Alpha", exact: true })
    .waitFor();
  await settle(page);
  const row = (event) => page.locator(`[data-message-id="${event.id}"]`);
  const ok = app.append(
    "primary",
    "alpha",
    "Can someone review https://github.com/acme-corp/payments-service/pull/702 before standup?",
  );
  const connect = app.append(
    "primary",
    "alpha",
    "This one is mine: https://github.com/acme-corp/ledger-tools/pull/88",
  );
  const missing = app.append(
    "primary",
    "alpha",
    "Context in https://github.com/acme-corp/treasury-ui/pull/5 too.",
  );

  const card = page.locator('[data-github-card="preview"]');
  await expect(card).toBeVisible();
  await expect(card).toHaveCount(1);
  await expect(card).toContainText(
    "Retry GitHub link previews on transient failures",
  );
  await expect(card).toContainText("payments-service#702");
  await expect(card).toContainText("Pull request open");
  await expect(card).toContainText("octocat");
  await expect(card).toContainText("bug");
  await expect(card).toContainText("needs-review");
  await expect(card).toContainText("4 passing · 1 failing · 2 running");
  await expect(row(ok).locator('[data-github-card="preview"]')).toBeVisible();
  await settle(page);
  await row(ok).screenshot({ path: info.outputPath("github-card-ok.png") });

  const connectLink = row(connect).getByRole("link", {
    name: "Connect GitHub",
    exact: true,
  });
  await expect(connectLink).toHaveAttribute(
    "href",
    "https://builderlab.example/connections?extension=github",
  );
  await expect(connectLink).toHaveAttribute("target", "_blank");
  await settle(page);
  await row(connect).screenshot({
    path: info.outputPath("github-card-connect.png"),
  });

  await expect.poll(() => forwarded.length).toBe(3);
  await expect(row(missing)).toContainText("treasury-ui#5");
  await expect(row(missing).locator("[data-github-card]")).toHaveCount(0);

  expect(forwarded.map(({ path, method }) => [method, path])).toEqual([
    ["POST", "/v3/github/link-preview"],
    ["POST", "/v3/github/link-preview"],
    ["POST", "/v3/github/link-preview"],
  ]);
  expect(forwarded.map(({ body }) => JSON.parse(body))).toEqual(
    expect.arrayContaining([
      { owner: "acme-corp", repo: "payments-service", number: 702 },
      { owner: "acme-corp", repo: "ledger-tools", number: 88 },
      { owner: "acme-corp", repo: "treasury-ui", number: 5 },
    ]),
  );
});
