import { openCommunityPicker } from "./navigation.mjs";
import { test, expect } from "./fixture.mjs";

// Real font metrics, footer overflow and native focus scrolling require browsers.
test.use({ historyCounts: { alpha: 0, beta: 0 } });

test.describe("touch entry", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  // Native focus and virtual-keyboard avoidance depend on the browser's pointer modality.
  test("community entry waits for a deliberate field tap", async ({
    page,
    app,
  }) => {
    await page.route("**/api/relay/secondary/info", (route) =>
      route.fulfill({ json: { name: "Secondary", policy: null } }),
    );
    await page.goto(app.origin);
    await (await openCommunityPicker(page))
      .getByRole("button", { name: "Join a community", exact: true })
      .tap();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAccessibleName("Join a community");
    await expect(dialog).toBeFocused();
    const url = dialog.getByRole("textbox", {
      name: "Community URL",
      exact: true,
    });
    await url.tap();
    await expect(url).toBeFocused();
    await url.fill("wss://secondary.example");
    await dialog.getByRole("button", { name: "Continue", exact: true }).tap();
    await expect(dialog).toHaveAccessibleName("Your profile");
    const name = dialog.getByRole("textbox", {
      name: "Display name",
      exact: true,
    });
    await expect(name).toBeEnabled();
    await expect(name).not.toBeFocused();
  });
});
