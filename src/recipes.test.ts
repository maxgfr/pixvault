import { afterEach, beforeEach, expect, test } from "bun:test";
import { changeRecipes, decodeRecipe, encodeRecipe, hasFiles, type Recipe, savedRecipes, toRecipe } from "./recipes.ts";

let store: Record<string, string> = {};
const real = globalThis.localStorage;
beforeEach(() => {
  store = {};
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => void (store[k] = v) } });
});
afterEach(() => {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: real });
});

const mine: Recipe = { name: "Été", steps: [{ tool: "resize", options: { by: "long", size: 800 } }], output: { format: "webp" } };

test("a recipe goes through a link and comes back", () => {
  expect(decodeRecipe(encodeRecipe(mine))).toEqual(mine);
});

test("a logo goes neither into the link nor into the storage", () => {
  const branded: Recipe = { name: "Branded", steps: [{ tool: "watermark", options: { kind: "image", size: 20, logo: new Uint8Array(714).fill(9) } }], output: {} };
  const without = { ...branded, steps: [{ tool: "watermark", options: { kind: "image", size: 20 } }] };
  expect(encodeRecipe(branded)).toBe(encodeRecipe(without));
  expect(decodeRecipe(encodeRecipe(branded))).toEqual(without);
  changeRecipes((s) => [...s, branded]);
  expect(JSON.parse(store["pixvault-recipes"]!)).toEqual([without]);
  expect([hasFiles(branded), hasFiles(without)]).toEqual([true, false]);
});

test("a link or a storage with something else in it never breaks the page", () => {
  for (const x of [null, 3, "x", {}, { steps: "resize" }, { steps: [null] }, { steps: [{ tool: "constructor" }] }, { steps: [{ tool: "upscale" }] }]) expect(toRecipe(x)).toBeNull();
  expect(toRecipe({ steps: [{ tool: "resize" }] })).toEqual({ name: "", steps: [{ tool: "resize", options: {} }], output: {} });
  expect(toRecipe({ steps: [{ tool: "resize", options: { size: { evil: 1 }, by: "long" } }] })?.steps[0]!.options).toEqual({ by: "long" });
  expect(decodeRecipe("%%%")).toBeNull();
  store["pixvault-recipes"] = JSON.stringify([{ name: "broken" }, 7, mine]);
  expect(savedRecipes()).toEqual([mine]);
});

test("saving in one tab does not erase what another saved meanwhile", () => {
  const other = { ...mine, name: "Other" };
  store["pixvault-recipes"] = JSON.stringify([other]);
  expect(changeRecipes((s) => [...s, mine]).recipes.map((r) => r.name)).toEqual(["Other", "Été"]);
  expect(savedRecipes()).toHaveLength(2);
});

test("what this version cannot read is kept, not replaced", () => {
  const later = { name: "Later", steps: [{ tool: "from-a-later-version" }], output: {} };
  store["pixvault-recipes"] = JSON.stringify([later]);
  changeRecipes((s) => [...s, mine]);
  expect(JSON.parse(store["pixvault-recipes"]!)).toEqual([mine, later]);

  store["pixvault-recipes"] = "{damaged";
  expect(changeRecipes((s) => [...s, mine]).stored).toBe(true);
  expect(store["pixvault-recipes-unreadable"]).toBe("{damaged");
  expect(savedRecipes()).toEqual([mine]);
});

test("a storage with no room for the copy of what it cannot read keeps the original", () => {
  store["pixvault-recipes"] = "{damaged";
  const set = localStorage.setItem;
  localStorage.setItem = () => {
    throw new DOMException("Full", "QuotaExceededError");
  };
  const r = changeRecipes((s) => [...s, mine]);
  expect([r.stored, r.recipes]).toEqual([false, [mine]]);
  expect(store["pixvault-recipes"]).toBe("{damaged");
  // Still on this page, and stored with the next change that fits.
  localStorage.setItem = set;
  store["pixvault-recipes"] = "[]";
  const other = { ...mine, name: "Other" };
  expect(changeRecipes((s) => [...s, other]).recipes).toEqual([mine, other]);
});

test("a recipe deleted in another tab stays deleted", () => {
  const other = { ...mine, name: "Other" };
  changeRecipes((s) => [...s.filter((r) => r.name !== mine.name), mine]);
  store["pixvault-recipes"] = "[]";
  expect(changeRecipes((s) => [...s, other]).recipes).toEqual([other]);
});

test("a recipe deleted in another tab does not come back with those the storage refused", () => {
  const [trip, other, last] = ["Trip", "Other", "Last"].map((name) => ({ ...mine, name })) as [Recipe, Recipe, Recipe];
  store["pixvault-recipes"] = JSON.stringify([trip]);
  const set = localStorage.setItem;
  localStorage.setItem = () => {
    throw new DOMException("Full", "QuotaExceededError");
  };
  expect(changeRecipes((s) => [...s, other])).toEqual({ recipes: [trip, other], stored: false });
  store["pixvault-recipes"] = "[]";
  expect(savedRecipes()).toEqual([other]);
  localStorage.setItem = set;
  expect(changeRecipes((s) => [...s, last])).toEqual({ recipes: [other, last], stored: true });
  expect(JSON.parse(store["pixvault-recipes"]!)).toEqual([other, last]);
});
