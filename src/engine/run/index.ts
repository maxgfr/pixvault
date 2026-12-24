// Every implementation, by tool id. Per-photo pixel tools only declare a
// step; the generic path decodes, applies it and writes the output.

import { toolById } from "../../tools/index.ts";
import type { Options } from "../../tools/types.ts";
import { DecodeError } from "../errors.ts";
import * as adjust from "./adjust.ts";
import * as ai from "./ai.ts";
import * as analyze from "./analyze.ts";
import * as brand from "./brand.ts";
import * as compose from "./compose.ts";
import * as metadata from "./metadata.ts";
import * as optimize from "./optimize.ts";
import { runSteps } from "./step.ts";
import * as transform from "./transform.ts";
import type { Ctx, Input, Output, RunFn, RunResult, StepFn, StepReport } from "./types.ts";

const modules = [optimize, transform, adjust, brand, metadata, compose, analyze, ai];

export const STEPS: Record<string, StepFn> = Object.assign({}, ...modules.map((m) => m.steps));
export const RUNS: Record<string, RunFn> = Object.assign({}, ...modules.map((m) => m.runs));

export interface RecipeStep {
  tool: string;
  options: Options;
}

/** Runs steps on each photo, and reports what they had to say, if anything. */
async function eachPhoto(inputs: Input[], ctx: Ctx, run: (input: Input, ctx: Ctx, i: number) => Promise<Output>): Promise<RunResult> {
  const files: Output[] = [];
  const report: StepReport[] = [];
  for (const [i, input] of inputs.entries()) files.push(await run(input, { ...ctx, note: (note) => report.push({ name: input.name, note }) }, i));
  return report.length ? { files, report } : { files };
}

/** Run one tool on its inputs (one photo for per-photo tools, all of them otherwise). */
export async function runTool(id: string, inputs: Input[], options: Options, ctx: Ctx): Promise<RunResult> {
  const run = RUNS[id];
  if (run) return run(inputs, options, ctx);
  const step = STEPS[id];
  if (!step || !toolById.get(id)) throw new DecodeError(`unknown tool ${id}`, "bad-options");
  return eachPhoto(inputs, ctx, (input, c, i) => {
    ctx.progress(i, inputs.length, input.name);
    return runSteps(input, [{ fn: step, options }], options, c);
  });
}

/** A recipe: several steps in order on each photo, then one output. */
export async function runRecipe(steps: RecipeStep[], output: Options, inputs: Input[], ctx: Ctx): Promise<RunResult> {
  const calls = steps.map((s) => {
    const fn = STEPS[s.tool];
    if (!fn) throw new DecodeError(`${s.tool} cannot be part of a recipe`, "bad-options");
    return { fn, options: s.options };
  });
  return eachPhoto(inputs, ctx, (input, c) => runSteps(input, calls, output, c));
}
