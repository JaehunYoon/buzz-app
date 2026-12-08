import { test, expect } from "./source-fixture.mjs";

// Self-review through the production Bestie switch, Self-review host and
// Attention tab, each saving through the production agents service.
// Every step reads back the Interest that service saved.
test.use({ locale: "en-US", timezoneId: "America/Los_Angeles" });

test("Self-review turns on, pauses in Attention and turns off through the save path", async ({
  page,
}) => {
  // Mid-afternoon, so no 04:00 review falls due during the journey.
  await page.clock.setFixedTime(new Date("2026-12-07T22:00:00Z"));
  await page.goto("/tests/fixtures/self-review-settings.html");
  const state = () => page.evaluate(() => window.selfReview());
  const bestie = page.getByRole("region", { name: "Bestie settings" });
  const attention = page.getByRole("region", {
    name: "Attention",
    exact: true,
  });
  const toggle = bestie.getByRole("switch", {
    name: "Self-review",
    exact: true,
  });

  await expect(toggle).not.toBeChecked();
  expect(await state()).toMatchObject({ interest: null, enabled: false });

  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(attention.getByText(/Next run .*4:00 AM/)).toBeVisible();
  const on = await state();
  expect(on.enabled).toBe(true);
  expect(on.interest).toMatchObject({ type: "interest" });
  expect(on.interest.paused).toBeFalsy();

  await attention
    .getByRole("button", { name: /^Interest status for / })
    .click();
  await page.getByRole("menuitem", { name: "Pause", exact: true }).click();
  await expect(
    bestie.getByText("Paused in Attention. Resume it there."),
  ).toBeVisible();
  await expect(toggle).toBeChecked();
  expect((await state()).interest).toMatchObject({ paused: true });
  await page.keyboard.press("Escape");

  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(
    attention.getByRole("button", { name: /^Interest status for / }),
  ).toHaveCount(0);
  const off = await state();
  expect(off).toMatchObject({ interest: null, enabled: false });
});
