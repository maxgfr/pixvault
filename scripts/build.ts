// Build the site into dist/: bundle the app, the worker and the service
// worker, copy the wasm modules, and write the offline manifest.
// `--serve` then serves dist/ at the root, like GitHub Pages does on the site's own domain.
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { MODELS } from "../src/ai/catalog.ts";
import { WASM } from "../src/engine/wasm.ts";

const root = new URL("../", import.meta.url).pathname;
const dist = `${root}dist`;
const serve = process.argv.includes("--serve");
const BASE = "/";

await rm(dist, { recursive: true, force: true });

function check(result: Awaited<ReturnType<typeof Bun.build>>) {
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
}

// Emscripten glue (libheif) requires Node built-ins on its Node.js path only:
// resolve them to an empty module instead of bundling polyfills.
const noNodeBuiltins: Bun.BunPlugin = {
  name: "no-node-builtins",
  setup(build) {
    build.onResolve({ filter: /^(node:)?(fs|path|crypto|buffer|util|events|stream|url|os|child_process|worker_threads|module)$/ }, () => ({ path: `${root}scripts/node-stub.ts` }));
  },
};

check(
  await Bun.build({
      external: ["webslm", "webslm/*"],
    entrypoints: [`${root}index.html`],
    outdir: dist,
    minify: true,
    splitting: true,
    naming: { entry: "[name].[ext]", chunk: "assets/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
    define: { "process.env.NODE_ENV": '"production"' },
  }),
);
check(
  await Bun.build({
      external: ["webslm", "webslm/*"],
    entrypoints: [`${root}src/worker.ts`],
    outdir: dist,
    minify: true,
    target: "browser",
    format: "esm",
    splitting: true,
    naming: { entry: "worker.js", chunk: "assets/w-[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [noNodeBuiltins],
  }),
);

await mkdir(`${dist}/wasm`, { recursive: true });
for (const [name, path] of Object.entries(WASM)) await cp(`${root}node_modules/${path}`, `${dist}/wasm/${name}.wasm`);

// ONNX Runtime's WebGPU build for the AI tools, served from here, never from a CDN.
await mkdir(`${dist}/ort`, { recursive: true });
for (const ext of ["mjs", "wasm"]) await cp(`${root}node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.${ext}`, `${dist}/ort/ort-wasm-simd-threaded.asyncify.${ext}`);
// The models this site serves (scripts/fetch-models.ts), downloaded by users only on request.
for (const m of Object.values(MODELS)) {
  if (m.host !== "site") continue;
  await mkdir(`${dist}/models/${m.id}`, { recursive: true });
  for (const f of m.files) {
    const name = f.path.split("/").pop()!;
    await cp(`${root}models/${m.id}/${name}`, `${dist}/models/${m.id}/${name}`);
  }
}

await cp(`${root}public`, dist, { recursive: true });
// Links to files under public/ are added after bundling: the HTML bundler
// would otherwise try to resolve and rename them.
const html = await Bun.file(`${dist}/index.html`).text();
await Bun.write(
  `${dist}/index.html`,
  html.replace(
    "</head>",
    '<link rel="icon" href="./icon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="./icon-192.png"><link rel="manifest" href="./manifest.webmanifest"></head>',
  ),
);
await Bun.write(`${dist}/.nojekyll`, "");

async function* walk(dir: string): AsyncGenerator<string> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

// Read by visitors and search engines, never by the app: published, but left out of the offline manifest.
const NOT_APP = /^(?:about\/|(?:robots\.txt|sitemap\.xml|og\.png)$)/;
const files: string[] = [];
const hash = createHash("sha256");
for await (const p of walk(dist)) {
  const rel = relative(dist, p);
  if (rel === ".nojekyll" || NOT_APP.test(rel)) continue;
  files.push(rel);
  hash.update(rel).update(new Uint8Array(await Bun.file(p).arrayBuffer()));
}
files.sort();
// What the app needs to open, found by following static imports from the
// page and the worker; code loaded on demand (AI, PDF, the AI providers…) is
// cached only once used, like the rarer codecs.
async function staticGraph(entries: string[]): Promise<Set<string>> {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length) {
    const rel = queue.pop()!;
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (!rel.endsWith(".js")) continue;
    const code = await Bun.file(join(dist, rel)).text();
    // `import{a}from"./x.js"` and `import"./x.js"`; never `import("./x.js")`.
    for (const m of code.matchAll(/(?:\bfrom|\bimport)\s*["'](\.{1,2}\/[^"']+\.js)["']/g)) {
      queue.push(relative(dist, join(dist, dirname(rel), m[1]!)));
    }
  }
  return seen;
}
const shell = await Bun.file(`${dist}/index.html`).text();
const pageEntries = [...shell.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g)].map((m) => m[1]!);
const eagerCode = await staticGraph([...pageEntries, "worker.js"]);
const EAGER_WASM = new Set(["jpeg-enc", "jpeg-dec", "webp-enc", "webp-dec", "png", "oxipng", "resize"]);
// The worker's small on-demand chunks (resizing, metadata, HEIC…) are needed offline from the start;
// its big optional ones (Transformers.js, ONNX Runtime, pdf-lib) and the page's AI chunks wait.
const BIG = 150 * 1024;
const optional = async (f: string) => !eagerCode.has(f) && (!f.startsWith("assets/w-") || (await stat(`${dist}/${f}`)).size > BIG);
const lazy: string[] = [];
for (const f of files) {
  if ((f.startsWith("wasm/") && !EAGER_WASM.has(f.slice(5, -5))) || f.startsWith("ort/") || (f.startsWith("assets/") && f.endsWith(".js") && (await optional(f)))) lazy.push(f);
}
// Models stay out of both lists: only the user's "Download" puts them on the device.
// So does move.html, which copies the data of the old address and needs the network anyway.
const precache = ["./", ...files.filter((f) => f !== "index.html" && f !== "move.html" && !f.startsWith("models/") && !lazy.includes(f))];
const manifest = { version: hash.digest("hex").slice(0, 16), precache, lazy };

check(
  await Bun.build({
      external: ["webslm", "webslm/*"],
    entrypoints: [`${root}src/sw.ts`],
    outdir: dist,
    minify: true,
    target: "browser",
    naming: "sw.js",
    define: { __MANIFEST__: JSON.stringify(manifest) },
  }),
);

let total = 0;
for (const f of files) total += (await stat(`${dist}/${f}`)).size;
console.log(`site: ${files.length + 1} files, ${(total / 1048576).toFixed(1)} MiB, version ${manifest.version}`);

if (serve) {
  const port = Number(process.env.PORT ?? 4173);
  const types: Record<string, string> = { wasm: "application/wasm", webmanifest: "application/manifest+json", mjs: "text/javascript", onnx: "application/octet-stream" };
  Bun.serve({
    port,
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.startsWith(BASE)) return Response.redirect(`${url.origin}${BASE}`, 302);
      let path = decodeURIComponent(url.pathname.slice(BASE.length)) || "index.html";
      if (path.endsWith("/")) path += "index.html";
      const file = Bun.file(join(dist, path));
      if (!(await file.exists())) return new Response("not found", { status: 404 });
      const ext = path.split(".").pop() ?? "";
      return new Response(file, types[ext] ? { headers: { "content-type": types[ext] } } : undefined);
    },
  });
  console.log(`serving http://localhost:${port}${BASE}`);
}
