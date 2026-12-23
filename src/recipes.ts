// Recipes as data: checking what comes from outside (a link, or a storage
// that every page of maxgfr.github.io shared before this site had its domain), and keeping the saved ones.

import { toolById, tools } from "./tools/index.ts";
import type { Options } from "./tools/types.ts";

export interface Step {
  tool: string;
  options: Options;
}
export interface Recipe {
  name: string;
  steps: Step[];
  output: Options;
}

const KEY = "pixvault-recipes";
export const STEP_TOOLS = tools.filter((t) => t.step && !t.model);

const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** Settings are plain values; anything else is dropped. */
function options(x: unknown): Options {
  if (!record(x)) return {};
  return Object.fromEntries(Object.entries(x).filter(([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")) as Options;
}

/** A recipe this version can run, or null. */
export function toRecipe(x: unknown): Recipe | null {
  if (!record(x) || !Array.isArray(x.steps)) return null;
  const steps: Step[] = [];
  for (const s of x.steps) {
    if (!record(s) || typeof s.tool !== "string" || !toolById.has(s.tool) || !STEP_TOOLS.some((t) => t.id === s.tool)) return null;
    steps.push({ tool: s.tool, options: options(s.options) });
  }
  return { name: typeof x.name === "string" ? x.name : "", steps, output: options(x.output) };
}

/** The settings a link or the storage can hold: a file (a logo, a colour table) stays on this page. */
const plain = (r: Recipe): Recipe => ({ ...r, steps: r.steps.map((s) => ({ ...s, options: options(s.options) })), output: options(r.output) });

/** Whether a step uses a file, which neither a link nor a saved recipe carries. */
export const hasFiles = (r: Recipe) => r.steps.some((s) => Object.values(s.options).some((v) => v instanceof Uint8Array));

export const encodeRecipe = (r: Recipe) => btoa(unescape(encodeURIComponent(JSON.stringify(plain(r))))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function decodeRecipe(s: string): Recipe | null {
  try {
    return toRecipe(JSON.parse(decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/"))))));
  } catch {
    return null;
  }
}

const usable = (x: unknown) => {
  const r = toRecipe(x);
  return r?.name ? r : null;
};

/** What the storage holds: the recipes this version runs, and the entries it does not, kept as they are. */
function read(): { recipes: Recipe[]; others: unknown[]; unreadable: string | null } {
  const text = localStorage.getItem(KEY);
  try {
    const saved: unknown = JSON.parse(text ?? "[]");
    if (Array.isArray(saved)) return { recipes: saved.map(usable).filter((r) => r !== null), others: saved.filter((x) => !usable(x)), unreadable: null };
  } catch {}
  return { recipes: [], others: [], unreadable: text };
}

type Change = (saved: Recipe[]) => Recipe[];
/** Changes made while the storage refused to write. They are kept as changes, not as a copy of the list: another tab may delete a recipe meanwhile. */
let pending: Change[] = [];
const withPending = (stored: Recipe[]) => pending.reduce((list, change) => change(list), stored);

export function savedRecipes(): Recipe[] {
  let stored: Recipe[] = [];
  try {
    stored = read().recipes;
  } catch {}
  return withPending(stored);
}

/** Change the saved recipes, starting from what is stored now: another tab may have saved or deleted one. False when nothing could be written. */
export function changeRecipes(change: Change): { recipes: Recipe[]; stored: boolean } {
  pending.push(change);
  const recipes = savedRecipes();
  try {
    const { others, unreadable } = read();
    // Whatever was there and is not a list gets a place of its own before it is replaced.
    if (unreadable) localStorage.setItem(`${KEY}-unreadable`, unreadable);
    localStorage.setItem(KEY, JSON.stringify([...recipes.map(plain), ...others]));
    pending = [];
    return { recipes, stored: true };
  } catch {
    return { recipes, stored: false };
  }
}
