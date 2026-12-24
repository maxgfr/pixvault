import { expect, test } from "@playwright/test";
import { watch } from "./helpers.ts";

test("the site loads with no external request", async ({ page }) => {
  const w = await watch(page);
  await page.goto("./");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await w.assertClean();
});

test.describe("a French browser", () => {
  test.use({ locale: "fr-FR" });

  test("the app opens in English, and in French once it is picked", async ({ page }) => {
    await page.goto("./");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.getByRole("button", { name: "EN" })).toHaveAttribute("aria-pressed", "true");
    expect(await page.evaluate(() => localStorage.getItem("pixvault-lang"))).toBeNull();
    await page.getByRole("button", { name: "FR" }).click();
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
    await expect(page.getByRole("button", { name: "FR" })).toHaveAttribute("aria-pressed", "true");
  });

  test("the French page opens the app in French for that visit, and a language picked there wins", async ({ page }) => {
    const html = page.locator("html");
    await page.goto("./about/fr/index.html");
    await page.getByRole("link", { name: "Ouvrir pixvault" }).click();
    await expect(html).toHaveAttribute("lang", "fr");
    expect(await page.evaluate(() => localStorage.getItem("pixvault-lang"))).toBeNull();
    await page.goto("./?lang=fr&kept=1");
    await expect(html).toHaveAttribute("lang", "fr");
    await page.getByRole("button", { name: "EN", exact: true }).click();
    await expect(page).toHaveURL(/\?kept=1/);
    await page.reload();
    await expect(html).toHaveAttribute("lang", "en");
    await page.goto("./?lang=xx");
    await expect(html).toHaveAttribute("lang", "en");
  });
});
