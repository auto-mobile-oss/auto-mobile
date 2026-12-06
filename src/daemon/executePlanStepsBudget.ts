/**
 * Walks an `executePlan` plan's steps to sum the budget each execution track asks for (#9882).
 * Sequential plans use the single "" track; a multi-device plan runs one track per device.
 */
import { PlanNormalizer } from "../utils/plan/PlanNormalizer";
import { asRecord } from "./mcpArgumentBudget";

/** The budget one plan step asks for, as a standalone call of the tool would get it. */
export type PlanStepBudgetResolver = (tool: string, params: Record<string, unknown>) => number;

interface PlanBudgetAccumulator {
  /** Summed step budgets per execution track; sequential plans use the single "" track. */
  readonly tracks: Map<string, number>;
  stepsLeft: number;
  /** A bound was hit, so the budget is unknown rather than small. */
  saturated: boolean;
}

function addPlanStepBudgets(
  steps: unknown,
  multiDevice: boolean,
  parentTrack: string | undefined,
  walk: PlanBudgetWalk,
): void {
  if (!Array.isArray(steps)) {
    return;
  }
  if (walk.depth > walk.maxDepth) {
    walk.accumulator.saturated = true;
    return;
  }
  // Iterate the array, not an index range, but still stop at the visit bound: a
  // sparse/huge array must cost O(bound), not O(length).
  for (const raw of steps) {
    if (walk.accumulator.stepsLeft <= 0) {
      walk.accumulator.saturated = true;
      return;
    }
    walk.accumulator.stepsLeft -= 1;
    addOnePlanStepBudget(raw, multiDevice, parentTrack, walk);
  }
}

function addOnePlanStepBudget(
  raw: unknown,
  multiDevice: boolean,
  parentTrack: string | undefined,
  walk: PlanBudgetWalk,
): void {
  const whenBlock = asRecord(raw);
  if (whenBlock?.when !== undefined) {
    addWhenBlockBudget(whenBlock, multiDevice, parentTrack, walk);
    return;
  }
  const step = PlanNormalizer.toolAndParams(raw);
  if (!step) {
    return;
  }
  // Multi-device plans run one parallel track per `params.device`; sub-steps of a
  // criticalSection run serially on the section owner's device, so they stay on its track.
  const track =
    parentTrack ??
    (multiDevice && typeof step.params.device === "string" ? step.params.device : "");
  walk.accumulator.tracks.set(
    track,
    (walk.accumulator.tracks.get(track) ?? 0) + walk.resolveStepBudgetMs(step.tool, step.params),
  );
  if (step.tool === "criticalSection") {
    addPlanStepBudgets(step.params.steps, multiDevice, track, { ...walk, depth: walk.depth + 1 });
  }
}

/**
 * A `when:` block (#18971) costs its condition's element check (one observe `waitFor`, when it
 * has a `type`) plus its nested steps, which run on the same track as top-level steps.
 */
function addWhenBlockBudget(
  block: Record<string, unknown>,
  multiDevice: boolean,
  parentTrack: string | undefined,
  walk: PlanBudgetWalk,
): void {
  const condition = asRecord(block.when);
  if (condition?.type !== undefined) {
    const track = parentTrack ?? "";
    const waitFor = condition.timeoutMs === undefined ? {} : { timeout: condition.timeoutMs };
    walk.accumulator.tracks.set(
      track,
      (walk.accumulator.tracks.get(track) ?? 0) + walk.resolveStepBudgetMs("observe", { waitFor }),
    );
  }
  addPlanStepBudgets(block.steps, multiDevice, parentTrack, { ...walk, depth: walk.depth + 1 });
}

interface PlanBudgetWalk {
  accumulator: PlanBudgetAccumulator;
  depth: number;
  maxDepth: number;
  resolveStepBudgetMs: PlanStepBudgetResolver;
}

/**
 * The longest track's summed step budget, or undefined when the plan is too large or too deeply
 * nested to walk within the bounds (the budget is then unknown rather than small).
 */
export function longestPlanTrackBudgetMs(
  plan: Record<string, unknown>,
  options: { resolveStepBudgetMs: PlanStepBudgetResolver; maxSteps: number; maxDepth: number },
): number | undefined {
  const accumulator: PlanBudgetAccumulator = {
    tracks: new Map(),
    stepsLeft: options.maxSteps,
    saturated: false,
  };
  const multiDevice = Array.isArray(plan.devices) && plan.devices.length > 0;
  addPlanStepBudgets(plan.steps, multiDevice, undefined, {
    accumulator,
    depth: 0,
    maxDepth: options.maxDepth,
    resolveStepBudgetMs: options.resolveStepBudgetMs,
  });
  if (accumulator.saturated) {
    return undefined;
  }
  return [...accumulator.tracks.values()].reduce((longest, track) => Math.max(longest, track), 0);
}
