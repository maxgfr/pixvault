import { expect, test } from "bun:test";
import { photo } from "../meta/fixtures.ts";
import { runs, type DescribeReport } from "./ai.ts";
import type { Ctx } from "./types.ts";

const ctx: Ctx = { progress() {}, check() {} };
// As a provider's answer: no model runs.
const captions = JSON.stringify([{ caption: "A harbour", keywords: ["sea"] }]);

test("a caption that cannot be written inside the file is an error, not a silent success", async () => {
  const heic = new Uint8Array(await Bun.file(new URL("../../../fixtures/sample.heic", import.meta.url)).arrayBuffer());
  await expect(runs.describe!([{ name: "a.heic", bytes: heic }], { write: "embed", captions }, ctx)).rejects.toThrow("JPEG, PNG and WebP");
  // The other ways still work for it.
  const r = await runs.describe!([{ name: "a.heic", bytes: heic }], { write: "txt", captions }, ctx);
  expect([r.files[0]!.name, (r.report as DescribeReport[])[0]!.caption]).toEqual(["a.txt", "A harbour"]);
  const jpeg = await runs.describe!([{ name: "a.jpg", bytes: await photo("jpeg") }], { write: "embed", captions }, ctx);
  expect(new TextDecoder("latin1").decode(jpeg.files[0]!.bytes)).toContain("A harbour");
});
