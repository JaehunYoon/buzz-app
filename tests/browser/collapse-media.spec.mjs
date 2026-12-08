import { fileURLToPath } from "node:url";
import { test, expect } from "./fixture.mjs";
import { hoverMessage } from "./message-actions.mjs";
import { open, settle } from "./timeline.mjs";

const mediaOrigin = "https://primary.example/media/";
const clipUrl = `${mediaOrigin}sample.mp4`;
const mediaPreview = "[data-media-preview]";
const box = (element) =>
  element.evaluate((node) => node.getBoundingClientRect().toJSON());
const opacity = (element) =>
  element.evaluate((node) => Number(getComputedStyle(node).opacity));

function imageTag(name, width = 320, height = 180) {
  return [
    "imeta",
    `url ${mediaOrigin}${name}-${width}x${height}.svg`,
    "m image/svg+xml",
    `dim ${width}x${height}`,
  ];
}

const videoTag = ["imeta", `url ${clipUrl}`, "m video/mp4", "dim 320x180"];

async function openMediaFixture(page, app) {
  await page.route("**/api/relay/primary/media?**", (route) => {
    const url = new URL(route.request().url()).searchParams.get("url");
    if (url.endsWith(".svg")) {
      const [, width, height] = url.match(/-(\d+)x(\d+)\.svg$/);
      const color = url.includes("/white-") ? "white" : "black";
      return route.fulfill({
        contentType: "image/svg+xml",
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${color}"/></svg>`,
      });
    }
    const gif = url.endsWith(".gif");
    return route.fulfill({
      path: fileURLToPath(
        new URL(
          gif
            ? "../fixtures/attachment-media/animated.gif"
            : "../fixtures/message-gallery/assets/sample.mp4",
          import.meta.url,
        ),
      ),
      contentType: gif ? "image/gif" : "video/mp4",
    });
  });
  await open(page, app);
  const history = page.getByRole("region", { name: "Channel message history" });
  const row = (event, surface = history) =>
    surface.locator(`[data-message-id="${event.id}"]`);
  const append = (caption, tags, own = true, root) =>
    app.append("primary", "alpha", caption, true, own, root, undefined, tags);
  return { history, row, append };
}

function forwardClip(append, own) {
  const snapshot = {
    id: "f".repeat(64),
    channelId: "original",
    authorId: "a".repeat(64),
    authorName: "Original Author",
    createdAt: 1700000000,
    content: "The original clip",
    attachmentUrls: [clipUrl],
  };
  const quote = `Forwarded message from ${snapshot.authorName} · ${new Date(snapshot.createdAt * 1000).toISOString()}\n\n> ${snapshot.content}`;
  return append(
    quote,
    [["buzz:forward", "1", JSON.stringify(snapshot)], videoTag],
    own,
  );
}

const button = (row, name) => row.getByRole("button", { name, exact: true });
const rowBody = (row) => row.locator("[data-layout]").first();

function expectInset(control, media) {
  expect(control.left).toBeGreaterThan(media.left);
  expect(control.top).toBeGreaterThan(media.top);
  expect(control.left - media.left).toBeLessThan(16);
  expect(control.top - media.top).toBeLessThan(16);
}

function overlaps(a, b) {
  return (
    a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
  );
}

test("a GIF stays collapsed after reload and collapsing a playing clip stops it", async ({
  page,
  app,
}) => {
  const { row, append } = await openMediaFixture(page, app);
  const imageRow = row(
    append("![Animated](https://primary.example/media/animated.gif)"),
  );
  const image = imageRow.getByRole("link", { name: "Open image attachment" });
  const showImage = button(imageRow, "Image");
  await expect(image).toBeVisible();
  await image.scrollIntoViewIfNeeded();
  const gifBox = await box(image);
  await page.mouse.move(gifBox.left + gifBox.width / 2, gifBox.bottom - 2);
  await button(imageRow, "Hide image").click();
  await expect(showImage).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await expect(showImage).toHaveAttribute("aria-expanded", "false");
  await expect(image).toHaveCount(0);
  await showImage.click();
  await expect(image).toBeVisible();
  await expect(
    page.getByRole("dialog", { name: /image (attachment|viewer)/i }),
  ).toHaveCount(0);

  const videoRow = row(append("Video clip", [videoTag]));
  const video = videoRow.locator("video");
  await button(videoRow, "Play video").click();
  await expect(video).toHaveJSProperty("paused", false);
  const player = await video.elementHandle();
  await hoverMessage(videoRow);
  const hide = button(videoRow, "Hide video");
  const expand = button(videoRow, "Open video fullscreen");
  expect(overlaps(await box(hide), await box(expand))).toBe(false);
  expect(
    overlaps(await box(hide), await box(button(videoRow, "Pause video"))),
  ).toBe(false);
  await hide.click();
  await expect(video).toHaveCount(0);
  await expect
    .poll(() => player.evaluate((element) => element.paused))
    .toBe(true);
  await button(videoRow, "Video").click();
  await expect(video).toHaveJSProperty("paused", true);
  await expect(
    page.getByRole("dialog", { name: /video attachment/i }),
  ).toHaveCount(0);
});

for (const own of [true, false]) {
  test(`anchors the disclosure to a forwarded video's start edge (own=${own})`, async ({
    page,
    app,
  }, info) => {
    const { row, append } = await openMediaFixture(page, app);
    const target = row(forwardClip(append, own));
    const card = target.getByRole("group", {
      name: /Forwarded message from Original Author/,
    });
    const hide = button(card, "Hide video");
    const show = button(card, "Video");
    const preview = card.locator("[data-video-preview]");
    await expect(preview).toBeVisible();
    await hoverMessage(target);
    const shown = {
      card: await box(card),
      media: await box(preview),
      control: await box(hide),
    };
    expectInset(shown.control, shown.media);
    await hide.click();
    await expect(preview).toHaveCount(0);
    await expect(show).toHaveAttribute("aria-expanded", "false");
    const hidden = { card: await box(card), control: await box(show) };
    await info.attach("forwarded geometry", {
      body: JSON.stringify({ shown, hidden }),
      contentType: "application/json",
    });
    expect(
      Math.abs(
        hidden.control.left -
          hidden.card.left -
          (shown.media.left - shown.card.left),
      ),
    ).toBeLessThan(2);
    await show.click();
    await expect(preview).toBeVisible();
  });
}

test("a hidden overlay stays tabbable and keeps focus through both toggle keys", async ({
  page,
  app,
}) => {
  const { row, append, history } = await openMediaFixture(page, app);
  const target = row(append("A white still", [imageTag("white")], false));
  const preview = target.locator(mediaPreview);
  const moveAway = () =>
    page.getByRole("textbox", { name: "Message #Alpha" }).hover();
  await expect(preview).toBeVisible();
  await settle(page, history);
  await moveAway();
  const hide = button(target, "Hide image");
  const show = button(target, "Image");
  const control = await hide.elementHandle();
  await expect.poll(() => opacity(hide)).toBe(0);
  await expect(hide).toHaveAccessibleName("Hide image");
  await expect(hide).toHaveAttribute("aria-expanded", "true");
  const controlled = await hide.getAttribute("aria-controls");
  expect(controlled).toBeTruthy();
  const before = { row: await box(rowBody(target)), media: await box(preview) };
  await hoverMessage(target);
  await expect.poll(() => opacity(hide)).toBe(1);
  expectInset(await box(hide), before.media);
  expect(await box(rowBody(target))).toEqual(before.row);
  expect(await box(preview)).toEqual(before.media);
  const shownArrow = await box(hide.locator("svg"));
  await moveAway();
  await expect.poll(() => opacity(hide)).toBe(0);
  // The overlay is immediately before its media link in the tab order.
  await preview.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(hide).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(hide).not.toBeFocused();
  await page.keyboard.press("Tab");
  await expect(hide).toBeFocused();
  await expect.poll(() => opacity(hide)).toBe(1);
  await expect(hide).toHaveText("Hide image");
  await expect(hide).not.toHaveAttribute("title");
  await page.keyboard.press("Enter");
  await expect(show).toBeFocused();
  await expect(show).toHaveAccessibleName("Image");
  await expect(show).toHaveAttribute("aria-controls", controlled);
  await expect(preview).toHaveCount(0);
  const hiddenArrow = await box(show.locator("svg"));
  expect([hiddenArrow.width, hiddenArrow.height]).toEqual([
    shownArrow.width,
    shownArrow.height,
  ]);
  await page.keyboard.press("Enter");
  await expect(hide).toBeFocused();
  expect(
    await control.evaluate((node) => node === document.activeElement),
  ).toBe(true);
  await page.keyboard.press("Space");
  await expect(show).toBeFocused();
  await page.keyboard.press("Space");
  await expect(hide).toBeFocused();
  await expect(preview).toBeVisible();
});

test("reveals one control per group in the channel and in a thread reply", async ({
  page,
  app,
}) => {
  const { row, append } = await openMediaFixture(page, app);
  const target = row(
    append(
      "Three stills",
      ["white", "black", "third"].map((name) => imageTag(name)),
    ),
  );
  const hide = button(target, "Hide 3 images");
  await expect(target.locator(mediaPreview)).toHaveCount(3);
  await hoverMessage(target);
  await expect(hide).toHaveCount(1);
  await expect.poll(() => opacity(hide)).toBe(1);
  await hide.click();
  await expect(target.locator(mediaPreview)).toHaveCount(0);
  await button(target, "3 images").click();
  await expect(target.locator(mediaPreview)).toHaveCount(3);

  const root = append("A thread with media", []);
  const reply = append(
    "A mixed media reply",
    [imageTag("white"), videoTag],
    false,
    root.id,
  );
  await hoverMessage(row(root));
  await button(row(root), "Reply").click();
  const thread = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  const replyRow = row(reply, thread);
  await expect(replyRow.locator(mediaPreview)).toHaveCount(2);
  await hoverMessage(replyRow);
  const hideReply = button(replyRow, "Hide 2 photos and videos");
  await expect.poll(() => opacity(hideReply)).toBe(1);
  await hideReply.click();
  await expect(replyRow.locator(mediaPreview)).toHaveCount(0);
  await button(replyRow, "2 photos and videos").click();
  await expect(replyRow.locator(mediaPreview)).toHaveCount(2);
});

async function clickPreviewCenter(page, preview, hide, mouseButton = "left") {
  const media = await box(preview);
  const x = media.left + media.width / 2;
  const y = media.top + media.height / 2;
  await page.mouse.move(x, y);
  await expect.poll(() => opacity(hide)).toBe(1);
  await page.mouse.click(x, y, { button: mouseButton });
}

for (const [width, scale] of [
  [1280, 1],
  [480, 0.8],
  [480, 2],
]) {
  test(`keeps 48×32 preview centers clickable at ${width}px and ${scale * 100}% interface size`, async ({
    page,
    app,
  }, info) => {
    await page.setViewportSize({ width, height: 800 });
    await page.addInitScript(
      (scale) => localStorage.setItem("buzz-font-scale.v1", String(scale)),
      scale,
    );
    const { row, append, history } = await openMediaFixture(page, app);
    const viewer = page.getByRole("dialog", { name: "Image viewer" });
    const report = [];
    for (const own of [false, true]) {
      const target = row(
        append(
          own ? "A small sent still" : "A small received still",
          [imageTag("small", 48, 32)],
          own,
        ),
      );
      const preview = target.locator(mediaPreview);
      await expect(preview).toHaveAttribute("data-image-ready", "true");
      await preview.scrollIntoViewIfNeeded();
      await settle(page, history);
      const before = {
        row: await box(rowBody(target)),
        media: await box(preview),
      };
      const hide = button(target, "Hide image");
      await hoverMessage(target);
      await expect.poll(() => opacity(hide)).toBe(1);
      await clickPreviewCenter(page, preview, hide);
      await expect(viewer).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(viewer).toHaveCount(0);
      await hoverMessage(target);
      const toolbar = target.locator("[data-message-actions]:popover-open");
      await expect(toolbar).toBeVisible();
      const control = await box(hide);
      const icon = await box(hide.locator("svg"));
      const media = await box(preview);
      const actions = await box(toolbar);
      report.push({ own, width, scale, media, control, icon, actions });
      expect(media).toEqual(before.media);
      expect(await box(rowBody(target))).toEqual(before.row);
      expect(overlaps(control, actions)).toBe(false);
      expect(icon.right).toBeLessThanOrEqual(control.right);
      expect(icon.left).toBeGreaterThanOrEqual(control.left);
      expect(
        await hide.evaluate((node) => {
          const label = node.querySelector("span.truncate");
          return label.scrollWidth <= label.clientWidth;
        }),
      ).toBe(true);
      expect(own ? control.right : media.right).toBeLessThanOrEqual(
        own ? media.left : control.left,
      );
      expect(control.top).toBeCloseTo(media.top, 0);

      await clickPreviewCenter(page, preview, hide, "right");
      await expect(
        page.getByRole("menuitem", { name: "Open image" }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      // A pointer traveling from the preview must also be able to reach the
      // button on its side while the row is hovered.
      await hoverMessage(target);
      await page.mouse.move(
        media.left + media.width / 2,
        media.top + media.height / 2,
      );
      await page.mouse.move(
        control.left + control.width / 2,
        control.top + control.height / 2,
        { steps: Math.ceil(media.width + control.width) },
      );
      await expect.poll(() => opacity(hide)).toBe(1);
      await hide.click();
      const show = button(target, "Image");
      await expect(show).toHaveAttribute("aria-expanded", "false");
      const hiddenIcon = await box(show.locator("svg"));
      expect([hiddenIcon.width, hiddenIcon.height]).toEqual([
        icon.width,
        icon.height,
      ]);
      await show.click();
      await expect(preview).toBeVisible();
    }
    await info.attach("small preview geometry", {
      body: JSON.stringify(report),
      contentType: "application/json",
    });
  });
}

test("keeps corner placement on wide short and narrow tall previews, including RTL", async ({
  page,
  app,
}, info) => {
  const { row, append } = await openMediaFixture(page, app);
  await page.locator("html").evaluate((html) => {
    html.dir = "rtl";
  });
  const viewer = page.getByRole("dialog", { name: "Image viewer" });
  const report = [];
  for (const [name, width, height, own] of [
    ["wide", 320, 32, false],
    ["tall", 48, 180, true],
    ["small", 48, 32, false],
    ["small", 48, 32, true],
  ]) {
    const target = row(
      append(`A ${name} still`, [imageTag(name, width, height)], own),
    );
    const preview = target.locator(mediaPreview);
    const hide = button(target, "Hide image");
    await expect(preview).toHaveAttribute("data-image-ready", "true");
    await preview.scrollIntoViewIfNeeded();
    await hoverMessage(target);
    await clickPreviewCenter(page, preview, hide);
    await expect(viewer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
    await hoverMessage(target);
    const media = await box(preview);
    const control = await box(hide);
    report.push({ name, own, media, control });
    if (name === "small") {
      expect(own ? media.right : control.right).toBeLessThanOrEqual(
        own ? control.left : media.left,
      );
      expect(control.top).toBeCloseTo(media.top, 0);
    } else {
      expect(media.right - control.right).toBeGreaterThan(0);
      expect(media.right - control.right).toBeLessThan(16);
      expect(control.top - media.top).toBeGreaterThan(0);
      expect(control.top - media.top).toBeLessThan(16);
    }
  }
  await info.attach("RTL geometry", {
    body: JSON.stringify(report),
    contentType: "application/json",
  });
});

test("keeps both centers in a small mixed gallery clickable", async ({
  page,
  app,
}, info) => {
  const { row, append } = await openMediaFixture(page, app);
  const target = row(
    append("A small image with a clip", [imageTag("small", 48, 32), videoTag]),
  );
  const previews = target.locator(mediaPreview);
  const image = previews.first();
  const clip = previews.last();
  const hide = button(target, "Hide 2 photos and videos");
  await expect(previews).toHaveCount(2);
  await expect(image).toHaveAttribute("data-image-ready", "true");
  await hoverMessage(target);
  await clickPreviewCenter(page, image, hide);
  const viewer = page.getByRole("dialog", { name: "Image viewer" });
  await expect(viewer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  const play = button(target, "Play video");
  await play.scrollIntoViewIfNeeded();
  await hoverMessage(target);
  const control = await box(hide);
  const media = await box(clip);
  expect(overlaps(control, await box(play))).toBe(false);
  expect(
    overlaps(control, await box(clip.locator("[data-video-controls]"))),
  ).toBe(false);
  await clickPreviewCenter(page, clip, hide);
  await expect(clip.locator("video")).toHaveJSProperty("paused", false);
  await button(target, "Pause video").click();
  await expect(clip.locator("video")).toHaveJSProperty("paused", true);
  await info.attach("mixed gallery geometry", {
    body: JSON.stringify({ image: await box(image), clip: media, control }),
    contentType: "application/json",
  });
});

for (const adjacent of ["expand control", "wrapped caption link"]) {
  test(`keeps the forwarded gallery and its ${adjacent} clickable at narrow width`, async ({
    page,
    app,
  }, info) => {
    await page.setViewportSize({ width: 480, height: 1100 });
    await page.addInitScript(() =>
      localStorage.setItem("buzz-font-scale.v1", "2"),
    );
    const { row, append } = await openMediaFixture(page, app);
    const tags = [
      ...["first", "second", "third"].map((name) => imageTag(name, 48, 32)),
      videoTag,
    ];
    const snapshot = {
      id: "d".repeat(64),
      channelId: "original",
      authorId: "e".repeat(64),
      authorName: "Original Author",
      createdAt: 1700000000,
      content:
        adjacent === "expand control"
          ? "The still frames show changes in the light over the water. In the first image a cloud passes over the lake. A second image catches the last light, and the clip follows the water as the sky grows dark."
          : "[Open the photo album](https://example.org/gallery)",
      attachmentUrls: tags
        .filter((tag) => tag[0] === "imeta")
        .map((tag) => tag[1].slice(4)),
    };
    const quote = `Forwarded message from ${snapshot.authorName} · ${new Date(snapshot.createdAt * 1000).toISOString()}\n\n> ${snapshot.content}`;
    const target = row(
      append(quote, [["buzz:forward", "1", JSON.stringify(snapshot)], ...tags]),
    );
    const card = target.getByRole("group", {
      name: /Forwarded message from Original Author/,
    });
    const previews = card.locator(mediaPreview);
    const hide = button(card, "Hide 4 photos and videos");
    const viewer = page.getByRole("dialog", { name: "Image viewer" });
    await expect(previews).toHaveCount(4);
    await expect(previews.first()).toHaveAttribute("data-image-ready", "true");

    const link = adjacent === "wrapped caption link";
    const nearby = link
      ? card.getByRole("link", {
          name: "Open the photo album",
        })
      : button(card, "Show full message");
    await nearby.scrollIntoViewIfNeeded();
    await previews.first().hover();
    const fragments = await nearby.evaluate((node) =>
      Array.from(node.getClientRects(), (rect) => rect.toJSON()),
    );
    if (link) {
      expect(fragments.length).toBeGreaterThan(1);
      await nearby.evaluate((node) =>
        node.addEventListener(
          "click",
          (event) => {
            event.preventDefault();
            event.stopPropagation();
            node.dataset.clicked = "true";
          },
          { capture: true, once: true },
        ),
      );
    }
    const { left, top, width, height } = fragments.at(-1);
    const point = { x: left + width / 2, y: top + height / 2 };
    await page.mouse.move(point.x, point.y);
    await expect.poll(() => opacity(hide)).toBe(1);
    const hit = await nearby.evaluate((target, { x, y }) => {
      const hit = document.elementFromPoint(x, y);
      const control = hit?.closest("button, a");
      return {
        belongsToTarget: target.contains(hit),
        label: control?.textContent,
      };
    }, point);
    const cardBounds = await box(card);
    const disclosureBounds = await box(hide);
    await info.attach("adjacent click geometry", {
      body: JSON.stringify({
        adjacent,
        fragments,
        point,
        hit,
        card: cardBounds,
        control: disclosureBounds,
        previews: await previews.evaluateAll((nodes) =>
          nodes.map((node) => node.getBoundingClientRect().toJSON()),
        ),
      }),
      contentType: "application/json",
    });
    await page.mouse.click(point.x, point.y);
    await expect(previews).toHaveCount(4);
    for (const preview of await previews.all())
      await expect(preview).toBeVisible();
    if (link) await expect(nearby).toHaveAttribute("data-clicked", "true");
    else {
      const collapse = button(card, "Show less");
      await expect(collapse).toHaveAttribute("aria-expanded", "true");
      await collapse.click();
    }

    expect(hit.belongsToTarget).toBe(true);
    expect(
      fragments.some((fragment) => overlaps(disclosureBounds, fragment)),
    ).toBe(false);
    expect(disclosureBounds.left).toBeGreaterThanOrEqual(cardBounds.left);
    expect(disclosureBounds.right).toBeLessThanOrEqual(cardBounds.right);
    expect(disclosureBounds.top).toBeGreaterThanOrEqual(cardBounds.top);
    expect(disclosureBounds.bottom).toBeLessThanOrEqual(cardBounds.bottom);

    for (const preview of [previews.first(), previews.nth(1)]) {
      await preview.scrollIntoViewIfNeeded();
      await clickPreviewCenter(page, preview, hide);
      await expect(viewer).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(viewer).toHaveCount(0);
    }
    await previews.first().scrollIntoViewIfNeeded();
    await previews.first().hover();
    await expect.poll(() => opacity(hide)).toBe(1);
    const control = await box(hide);
    const media = await box(previews.first());
    const toolbar = target.locator("[data-message-actions]:popover-open");
    const actions = (await toolbar.count()) ? await box(toolbar) : null;
    await info.attach("above gallery geometry", {
      body: JSON.stringify({ card: await box(card), media, control, actions }),
      contentType: "application/json",
    });
    expect(control.bottom).toBeLessThanOrEqual(media.top);
    if (actions) expect(overlaps(control, actions)).toBe(false);
    await hide.click();
    await expect(previews).toHaveCount(0);
    await button(card, "4 photos and videos").click();
    await expect(previews).toHaveCount(4);
  });
}

test.describe("without hover", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 480, height: 800 },
  });

  test("always shows an actionable label on both light and dark media", async ({
    page,
    app,
  }, info) => {
    const { row, append } = await openMediaFixture(page, app);
    expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(
      true,
    );
    const styles = [];
    for (const name of ["white", "black"]) {
      const target = row(append(`The ${name} still`, [imageTag(name)], false));
      const preview = target.locator(mediaPreview);
      await expect(preview).toHaveAttribute("data-image-ready", "true");
      const hide = button(target, "Hide image");
      await expect.poll(() => opacity(hide)).toBe(1);
      expectInset(await box(hide), await box(preview));
      styles.push(
        await hide.evaluate((node) => {
          const style = getComputedStyle(node);
          return { background: style.backgroundColor, color: style.color };
        }),
      );
      await hide.tap();
      await expect(button(target, "Image")).toHaveAttribute(
        "aria-expanded",
        "false",
      );
    }
    expect(styles[0]).toEqual(styles[1]);
    await info.attach("over light and dark media", {
      body: JSON.stringify(styles),
      contentType: "application/json",
    });
  });
});
