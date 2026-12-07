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
    `url ${mediaOrigin}${name}.svg`,
    "m image/svg+xml",
    `dim ${width}x${height}`,
  ];
}

const videoTag = ["imeta", `url ${clipUrl}`, "m video/mp4", "dim 320x180"];

async function openMediaFixture(page, app) {
  await page.route("**/api/relay/primary/media?**", (route) => {
    const url = new URL(route.request().url()).searchParams.get("url");
    if (url.endsWith(".svg")) {
      const tiny = url.endsWith("/tiny.svg");
      const color = url.endsWith("/white.svg") ? "white" : "black";
      return route.fulfill({
        contentType: "image/svg+xml",
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${tiny ? 24 : 320}" height="${tiny ? 24 : 180}"><rect width="100%" height="100%" fill="${color}"/></svg>`,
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

for (const scale of [0.8, 2]) {
  test(`keeps a small image's disclosure reachable at the minimum width and ${scale * 100}% interface size`, async ({
    page,
    app,
  }, info) => {
    await page.setViewportSize({ width: 480, height: 800 });
    await page.addInitScript(
      (scale) => localStorage.setItem("buzz-font-scale.v1", String(scale)),
      scale,
    );
    const { row, append } = await openMediaFixture(page, app);
    const target = row(append("A tiny still", [imageTag("tiny", 24, 24)]));
    const preview = target.locator(mediaPreview);
    await expect(preview).toBeVisible();
    await hoverMessage(target);
    const hide = button(target, "Hide image");
    await expect.poll(() => opacity(hide)).toBe(1);
    await expect(hide).toHaveAccessibleName("Hide image");
    const toolbar = target.locator("[data-message-actions]:popover-open");
    await expect(toolbar).toBeVisible();
    const control = await box(hide);
    const icon = await box(hide.locator("svg"));
    const media = await box(preview);
    const actions = await box(toolbar);
    await info.attach("narrow geometry", {
      body: JSON.stringify({ scale, media, control, icon, actions }),
      contentType: "application/json",
    });
    expectInset(control, media);
    expect(icon.right).toBeLessThanOrEqual(control.right);
    expect(icon.left).toBeGreaterThanOrEqual(control.left);
    expect(overlaps(control, actions)).toBe(false);
    await hide.click();
    await expect(button(target, "Image")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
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
