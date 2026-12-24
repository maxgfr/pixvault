// Losing work, saying something untrue, and phones.
import { devices, expect, type Page, test } from "@playwright/test";
import exifr from "exifr";
import { readFile } from "node:fs/promises";
import { fixture, watch } from "./helpers.ts";

async function add(page: Page, names: string[]) {
  await page.goto("./");
  await page.locator('input[type="file"]').first().setInputFiles(names.map(fixture));
  await expect(page.locator(".mat .window img")).toHaveCount(names.length, { timeout: 30_000 });
}

const results = (page: Page) => page.getByRole("region", { name: "Results" });

async function run(page: Page) {
  await page.locator(".run-button").click();
  await expect(results(page)).toBeVisible({ timeout: 90_000 });
}

async function download(page: Page) {
  const [file] = await Promise.all([page.waitForEvent("download"), results(page).getByRole("button", { name: "Download" }).first().click()]);
  return readFile((await file.path())!);
}

/** Whether closing the tab now would ask first. */
const asksBeforeLeaving = (page: Page) => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));

/** A GIF with two one-colour frames, built by hand. */
const MOVING = Buffer.from("R0lGODlhAgACAPAAAP8AAAAA/yH5BAAKAAAALAAAAAACAAIAAAIChFEAIfkEAAoAAAAsAAAAAAIAAgAAAgKMXwA7", "base64");

test("a photo compress cannot make smaller still loses its location", async ({ page }) => {
  await add(page, ["gps.jpg"]);
  await page.goto("./#/compress");
  await page.getByLabel("Aim for").selectOption("lossless");
  await run(page);
  await expect(results(page)).toContainText("original kept");
  const file = await download(page);
  expect(await exifr.gps(file)).toBeUndefined();
  expect((await exifr.parse(file))?.Model).toBe("iPhone 15 Pro");
});

test("a photo dropped beside the drop zone joins the others instead of replacing the page", async ({ page }) => {
  await add(page, ["plain.jpg"]);
  await page.goto("./#/compress");
  const bytes = [...(await readFile(fixture("logo.png")))];
  const prevented = await page.locator(".tool-head").evaluate((el, b) => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(b)], "logo.png", { type: "image/png" }));
    const over = new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true });
    el.dispatchEvent(over);
    el.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
    return over.defaultPrevented;
  }, bytes);
  expect(prevented).toBe(true);
  await page.goto("./#/");
  await expect(page.locator(".mat")).toHaveCount(2);
});

test("a changed photo is not lost without a word, until it is downloaded", async ({ page }) => {
  await add(page, ["plain.jpg"]);
  expect(await asksBeforeLeaving(page)).toBe(false);
  await page.goto("./#/rotate");
  await run(page);
  await results(page).getByRole("button", { name: "Use this version" }).click();
  await page.goto("./#/");
  await expect(page.locator(".badge", { hasText: "Changed" })).toBeVisible();
  expect(await asksBeforeLeaving(page)).toBe(true);
  // Refusing keeps the photo.
  page.once("dialog", (d) => void d.dismiss());
  await page.getByRole("button", { name: "Clear all" }).click();
  await expect(page.locator(".mat")).toHaveCount(1);
  await page.goto("./#/rotate");
  await run(page);
  await results(page).getByRole("button", { name: "Use this version" }).click();
  await download(page);
  await page.goto("./#/");
  expect(await asksBeforeLeaving(page)).toBe(false);
});

test("a PDF is not offered as a photo, and is not lost without a word", async ({ page }) => {
  await add(page, ["plain.jpg"]);
  await page.goto("./#/convert");
  await page.getByLabel("Convert to").selectOption("pdf");
  await run(page);
  // Among the photos it could be neither used nor downloaded.
  await expect(results(page).getByRole("button", { name: "Use this version" })).toHaveCount(0);
  await expect(results(page).getByRole("button", { name: "Use these versions" })).toHaveCount(0);
  expect(await asksBeforeLeaving(page)).toBe(true);
  expect((await download(page)).subarray(0, 5).toString()).toBe("%PDF-");
});

test("an animation says it will be read as one picture", async ({ page }) => {
  await page.goto("./");
  await page.locator('input[type="file"]').first().setInputFiles({ name: "wave.gif", mimeType: "image/gif", buffer: MOVING });
  await expect(page.locator(".mat .window img")).toHaveCount(1);
  await page.goto("./#/resize");
  await expect(page.getByRole("note")).toContainText("only the first frame will be used: wave.gif");
  await page.goto("./#/compress");
  await expect(page.getByRole("note")).toContainText("kept as it is");
});

test("another page's data under the recipes key does not break the page, nor get erased", async ({ page }) => {
  const w = await watch(page);
  await page.addInitScript(() => localStorage.setItem("pixvault-recipes", JSON.stringify([{ name: "Broken" }, 7])));
  await page.goto("./#/recipe");
  await expect(page.getByRole("heading", { level: 1, name: "Recipe" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Share safely" })).toBeVisible();
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem("pixvault-recipes")!) as unknown[]);
  expect(await stored()).toEqual([{ name: "Broken" }, 7]);
  // Saving a recipe adds it beside them.
  await page.getByLabel("Recipe name").fill("Mine");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await stored()).length).toBe(3);
  expect(await stored()).toEqual([expect.objectContaining({ name: "Mine" }), { name: "Broken" }, 7]);
  await w.assertClean();
});

test("another page of the site asks before losing results that were not downloaded", async ({ page }) => {
  await add(page, ["plain.jpg"]);
  await page.goto("./#/rotate");
  await run(page);
  const home = page.getByRole("link", { name: "Your photos", exact: true }).first();
  const said: string[] = [];
  page.once("dialog", (d) => (said.push(d.message()), void d.dismiss()));
  await home.click();
  await expect.poll(() => said.length).toBe(1);
  expect(said[0]).toContain("not downloaded yet");
  await expect(results(page)).toBeVisible();
  expect(new URL(page.url()).hash).toBe("#/rotate");
  page.once("dialog", (d) => (said.push(d.message()), void d.accept()));
  await home.click();
  await expect(page.locator(".mat")).toHaveCount(1);
  expect(said).toHaveLength(2);
  // Downloaded, nothing is lost: no question.
  await page.goto("./#/rotate");
  await run(page);
  await download(page);
  await home.click();
  await expect(page.locator(".mat")).toHaveCount(1);
  expect(said).toHaveLength(2);
});

test("the service worker leaves the move page alone", async ({ page }) => {
  const w = await watch(page);
  await page.goto("./");
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 30_000 });
  await page.goto("./move.html");
  await expect(page.getByRole("heading", { level: 1, name: "Bring your data here" })).toBeVisible();
  await w.assertClean();
});

test("the skip link stays on the page", async ({ page }) => {
  await page.goto("./#/rotate");
  await expect(page.getByRole("heading", { level: 1, name: "Rotate" })).toBeVisible();
  await page.getByRole("link", { name: "Skip to content" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#main")).toBeFocused();
  await expect(page.getByRole("heading", { level: 1, name: "Rotate" })).toBeVisible();
  expect(new URL(page.url()).hash).toBe("#/rotate");
});

test("selecting the duplicates selects them, and only them", async ({ page }) => {
  // Two copies under one name, as two folders give, and another photo between them.
  await add(page, ["plain.jpg", "logo.png", "plain.jpg"]);
  await page.goto("./#/duplicates");
  await page.locator(".run-button").click();
  await page.getByRole("button", { name: "Select all but the first" }).click();
  await page.goto("./#/");
  const ticked = await page.locator('.mat input[type="checkbox"]').evaluateAll((boxes) => boxes.map((b) => (b as HTMLInputElement).checked));
  expect(ticked).toEqual([false, false, true]);
});

test("a recipe being written survives a look at the photos", async ({ page }) => {
  await page.goto("./#/recipe");
  await page.getByLabel("Recipe name").fill("Holiday");
  await page.getByRole("button", { name: "Add a step" }).click();
  await page.goto("./#/");
  await page.goto("./#/recipe");
  await expect(page.getByLabel("Recipe name")).toHaveValue("Holiday");
  await expect(page.locator(".step")).toHaveCount(2);
});

test("colours under a partial transparency are exact after a lossless compression", async ({ page }) => {
  await page.goto("./");
  // Uncompressed on purpose, so that the lossless result is smaller: one stored block per file.
  const png = Buffer.from(await page.evaluate(async () => {
    const u32 = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
    const crc = (b: number[]) => {
      let c = 0xffffffff;
      for (const x of b) {
        c ^= x;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type: string, d: number[]) => {
      const body = [...[...type].map((c) => c.charCodeAt(0)), ...d];
      return [...u32(d.length), ...body, ...u32(crc(body))];
    };
    const raw: number[] = [];
    for (let y = 0; y < 32; y++) {
      raw.push(0);
      for (let x = 0; x < 32; x++) raw.push(201, 103, 57, 3 + ((x + y) % 4));
    }
    let [a, b] = [1, 0];
    for (const x of raw) {
      a = (a + x) % 65521;
      b = (b + a) % 65521;
    }
    const n = raw.length;
    const idat = [0x78, 1, 1, n & 255, n >> 8, ~n & 255, (~n >> 8) & 255, ...raw, b >> 8, b & 255, a >> 8, a & 255];
    return [137, 80, 78, 71, 13, 10, 26, 10, ...chunk("IHDR", [...u32(32), ...u32(32), 8, 6, 0, 0, 0]), ...chunk("IDAT", idat), ...chunk("IEND", [])];
  }));
  await page.locator('input[type="file"]').first().setInputFiles({ name: "veil.png", mimeType: "image/png", buffer: png });
  await expect(page.locator(".mat .window img")).toHaveCount(1);
  await page.goto("./#/compress");
  await page.getByLabel("Aim for").selectOption("lossless");
  await run(page);
  const out = await download(page);
  expect(out.length).toBeLessThan(png.length);
  // Four colours: the file has a palette, readable without a canvas (which is what rounds them).
  const at = out.indexOf("PLTE");
  expect(at).toBeGreaterThan(0);
  const palette = out.subarray(at + 4, at + 4 + out.readUInt32BE(at - 4));
  for (let i = 0; i < 12; i += 3) expect([...palette.subarray(i, i + 3)]).toEqual([201, 103, 57]);
});

test.describe("on a phone", () => {
  const { defaultBrowserType: _, ...phone } = devices["iPhone SE"]!;
  test.use({ ...phone, viewport: { width: 360, height: 640 } });

  test("no page is wider than the screen, and fields do not make Safari zoom", async ({ page }) => {
    await add(page, ["plain.jpg", "logo.png"]);
    for (const route of ["", "compress", "crop", "redact", "strip", "rename", "recipe", "ai", "privacy"]) {
      await page.goto(`./#/${route}`);
      await expect(page.locator("main h1").first()).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth), route).toBeLessThanOrEqual(360);
      const small = await page.evaluate(() => [...document.querySelectorAll("main input, main select, main textarea")].filter((e) => !["checkbox", "range", "color", "file"].includes((e as HTMLInputElement).type) && Number.parseFloat(getComputedStyle(e).fontSize) < 16).length);
      expect(small, route).toBe(0);
    }
  });
});

test("a browser that blocks site data still opens the page and edits", async ({ page }) => {
  await page.addInitScript(() => {
    for (const name of ["indexedDB", "localStorage", "sessionStorage", "caches"])
      Object.defineProperty(window, name, {
        get() {
          throw new DOMException("The operation is insecure.", "SecurityError");
        },
      });
  });
  await add(page, ["gps.jpg"]);
  await page.goto("./#/strip");
  await run(page);
  // The result was not downloaded: leaving it is a choice.
  page.once("dialog", (d) => void d.accept());
  await page.goto("./#/recipe");
  await page.getByLabel("Recipe name").fill("Mine");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("kept for this page only");
  await expect(page.locator(".saved-recipes")).toContainText("Mine");
});
