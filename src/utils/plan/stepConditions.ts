/**
 * `when:` conditions on plan steps (#18971). A condition is a platform predicate, an element or
 * text check written like a step `expectations` entry, or both. The check reuses the step
 * expectation evaluator, so a condition matches elements exactly like `expectations` do; a check
 * that ran and did not hold is "unmet" (the block is skipped), one that could not run is an error.
 */
import type { PlanStepCondition, PlanTopLevelPlatform } from "../../models/Plan";
import { evaluateStepExpectations, type ExpectationObserve } from "./StepExpectationEvaluator";
import {
  SUPPORTED_EXPECTATION_TYPES,
  describeExpectation,
  expectationQuery,
} from "./stepExpectations";

/** Platforms a `when.platform` predicate accepts (the plan-level `platform` values). */
export const CONDITION_PLATFORMS: readonly PlanTopLevelPlatform[] = [
  "android",
  "ios",
  "tvos",
  "visionos",
  "watchos",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isConditionPlatform(value: unknown): value is PlanTopLevelPlatform {
  return (CONDITION_PLATFORMS as readonly unknown[]).includes(value);
}

/** Why a normalized condition cannot be evaluated, or undefined when it can. */
export function stepConditionError(condition: unknown): string | undefined {
  if (!isRecord(condition)) {
    return "`when` must be an object";
  }
  const { platform, expectation } = condition;
  if (platform === undefined && expectation === undefined) {
    return "`when` needs a `platform` or an expectation `type`";
  }
  if (platform !== undefined && !isConditionPlatform(platform)) {
    return `\`when.platform\` must be one of ${CONDITION_PLATFORMS.join(", ")}; got ${JSON.stringify(platform)}`;
  }
  if (expectation === undefined) {
    return undefined;
  }
  const query = expectationQuery(expectation);
  if (query.kind === "unsupported") {
    return `\`when.type\` must be one of ${SUPPORTED_EXPECTATION_TYPES.join(", ")}; got ${JSON.stringify(query.type)}`;
  }
  return query.kind === "invalid" ? `\`when\`: ${query.error}` : undefined;
}

/** Split an authored `when:` value into its platform predicate and expectation, validating both. */
export function parseStepCondition(
  raw: unknown,
): { condition: PlanStepCondition } | { error: string } {
  if (!isRecord(raw)) {
    return { error: "`when` must be an object" };
  }
  const { platform, ...rest } = raw;
  const candidate: Record<string, unknown> = {
    ...(platform !== undefined ? { platform } : {}),
    ...(Object.keys(rest).length > 0 ? { expectation: rest } : {}),
  };
  const error = stepConditionError(candidate);
  if (error !== undefined) {
    return { error };
  }
  const condition: PlanStepCondition = {
    ...(isConditionPlatform(platform) ? { platform } : {}),
    ...(Object.keys(rest).length > 0 ? { expectation: rest } : {}),
  };
  return { condition };
}

/** A short description for reports, e.g. `platform=ios, elementVisible text="Allow"`. */
export function describeStepCondition(condition: PlanStepCondition): string {
  return [
    ...(condition.platform !== undefined ? [`platform=${condition.platform}`] : []),
    ...(condition.expectation !== undefined ? [describeExpectation(condition.expectation)] : []),
  ].join(", ");
}

export type StepConditionOutcome =
  | { status: "met" }
  | { status: "unmet"; reason: string }
  | { status: "error"; error: string };

/** Check a condition: the platform first (no device call), then the expectation, if any. */
export async function evaluateStepCondition(
  condition: PlanStepCondition,
  run: { platform: string | undefined; observe: ExpectationObserve },
): Promise<StepConditionOutcome> {
  if (condition.platform !== undefined) {
    if (!run.platform) {
      return {
        status: "error",
        error: "`when.platform` cannot be checked: the plan's platform is unknown",
      };
    }
    if (run.platform !== condition.platform) {
      return { status: "unmet", reason: `the plan runs on ${run.platform}` };
    }
  }
  if (condition.expectation === undefined) {
    return { status: "met" };
  }
  const invalid = stepConditionError({ expectation: condition.expectation });
  if (invalid !== undefined) {
    return { status: "error", error: invalid };
  }
  const outcome = await evaluateStepExpectations([condition.expectation], run.observe);
  if (outcome.status === "passed") {
    return { status: "met" };
  }
  if (outcome.cause === "error") {
    return { status: "error", error: outcome.error };
  }
  const timeout = outcome.details.waitForTimeout;
  const waited = isRecord(timeout) ? timeout.awaitDuration : undefined;
  return {
    status: "unmet",
    reason: `not satisfied after ${typeof waited === "number" ? waited : "unknown"}ms`,
  };
}
