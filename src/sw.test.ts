import { afterAll, beforeAll, expect, test } from "bun:test";

// The worker reads its globals when it loads: small stand-ins for them, with a storage that is full.
const g = globalThis as Record<string, unknown>;
const real = { self: Object.getOwnPropertyDescriptor(g, "self"), caches: Object.getOwnPropertyDescriptor(g, "caches"), fetch: Object.getOwnPropertyDescriptor(g, "fetch") };
const set = (name: string, value: unknown) => Object.defineProperty(g, name, { configurable: true, writable: true, value });
const handlers: Record<string, (e: unknown) => void> = {};
let puts = 0;

beforeAll(async () => {
  set("self", { registration: { scope: "https://site.test/" }, addEventListener: (type: string, fn: (e: unknown) => void) => void (handlers[type] = fn) });
  set("caches", {
    keys: async () => [],
    open: async () => ({
      match: async () => undefined,
      put: async () => {
        puts++;
        throw new DOMException("Full", "QuotaExceededError");
      },
    }),
  });
  set("__MANIFEST__", { version: "1", precache: [], lazy: ["codecs/avif.wasm"] });
  set("fetch", async () => new Response("the codec"));
  await import(new URL("./sw.ts", import.meta.url).href);
});
afterAll(() => {
  delete g.__MANIFEST__;
  for (const [name, d] of Object.entries(real)) {
    if (d) Object.defineProperty(g, name, d);
    else delete g[name];
  }
});

test("the about pages and what search engines read are left to the network", () => {
  for (const path of ["about/", "about/fr/", "robots.txt", "sitemap.xml", "og.png", "move.html"]) {
    let answered = false;
    handlers.fetch!({ request: new Request(`https://site.test/${path}`), respondWith: () => void (answered = true) });
    expect([path, answered]).toEqual([path, false]);
  }
});

test("a codec the full storage refuses still reaches the page", async () => {
  let answer: Promise<Response> | undefined;
  handlers.fetch!({ request: new Request("https://site.test/codecs/avif.wasm"), respondWith: (r: Promise<Response>) => void (answer = r) });
  expect(await (await answer!).text()).toBe("the codec");
  expect(puts).toBe(1);
});
