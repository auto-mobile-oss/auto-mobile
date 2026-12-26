import type { PlanStep, PlanStepConditionScope } from "../../models/Plan";
import { logger } from "../logger";
import { redactPlanStepTypedText } from "../redactTypedTextArguments";
import { parseStepCondition } from "./stepConditions";

/** Keys a `when:` block accepts (#18971). */
const WHEN_BLOCK_KEYS: ReadonlySet<string> = new Set(["when", "steps", "label"]);

interface WhenFlattening {
  /** Position of the raw step for messages, e.g. `2` or `2.steps[0]`. */
  path: string;
  /** Enclosing blocks, outermost first. */
  scopes: PlanStepConditionScope[];
  nextScopeId: { value: number };
}

/**
 * Internal helper for normalizing plan steps
 * Converts legacy formats to current PlanStep structure
 */
export class PlanNormalizer {
  private static isRecord(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  /**
   * Pure, log-free core of {@link normalizeStep}: the tool name (`tool`, else the legacy
   * `command`) and the merged params (inline step fields, overridden by an explicit `params`
   * object). Returns undefined when the step is not an object or names no tool, so callers that
   * must never throw (e.g. the request-deadline resolver) can reuse the exact merge rule.
   */
  static toolAndParams(step: unknown): { tool: string; params: Record<string, any> } | undefined {
    if (!PlanNormalizer.isRecord(step)) {
      return undefined;
    }
    const toolName = step.tool || step.command;
    if (!toolName || typeof toolName !== "string") {
      return undefined;
    }
    const inlineParams: Record<string, any> = {};
    Object.keys(step).forEach((key) => {
      if (
        key !== "tool" &&
        key !== "command" &&
        key !== "label" &&
        key !== "params" &&
        key !== "optional" &&
        key !== "expectations" &&
        key !== "expect" &&
        key !== "geometry"
      ) {
        inlineParams[key] = step[key];
      }
    });
    const paramsFromStep = PlanNormalizer.isRecord(step.params) ? step.params : {};
    // Prefer explicit params over inline fields.
    return { tool: toolName, params: { ...inlineParams, ...paramsFromStep } };
  }

  /**
   * Normalize a raw step object into a PlanStep
   * Handles conversion of 'command' to 'tool' and moves parameters into params object
   * @param step Raw step data from YAML
   * @param index Step index (or nested position) for error messages
   * @returns Normalized PlanStep
   */
  static normalizeStep(step: any, index: number | string): PlanStep {
    logger.debug(
      `Processing step ${index}:`,
      JSON.stringify(redactPlanStepTypedText(step), null, 2),
    );

    if (PlanNormalizer.isWhenBlock(step)) {
      throw new Error(
        `Invalid step at index ${index}: \`when\` blocks are only supported in a plan's steps and inside other \`when\` blocks`,
      );
    }
    const parts = PlanNormalizer.toolAndParams(step);
    if (!parts) {
      throw new Error(`Invalid step at index ${index}: missing or invalid tool/command name`);
    }
    const toolName = parts.tool;

    const normalizedStep: PlanStep = {
      tool: toolName,
      params: parts.params,
    };

    if (step.expect !== undefined) {
      normalizedStep.expect = step.expect;
    }

    if (step.geometry !== undefined) {
      normalizedStep.geometry = step.geometry;
    }

    if (typeof step.label === "string") {
      normalizedStep.label = step.label;
    }

    if (step.optional === true) {
      normalizedStep.optional = true;
    }

    // `expectations` is a plan-step field, not a tool parameter (#9925): keep it off `params` so
    // strict tool schemas do not reject the step. It is retained on the step so the executor can
    // check it after the step's tool succeeds (#16817).
    if (Array.isArray(step.expectations) && step.expectations.length > 0) {
      normalizedStep.expectations = step.expectations;
    }

    logger.info(`Normalized step ${index}: ${toolName}`);
    logger.debug(
      `Normalized step ${index}:`,
      JSON.stringify(redactPlanStepTypedText(normalizedStep), null, 2),
    );
    return normalizedStep;
  }

  /**
   * Normalize an array of steps
   * @param steps Raw steps array from YAML
   * @returns Array of normalized PlanSteps
   */
  static normalizeSteps(steps: any[]): PlanStep[] {
    return steps.map((step, index) => this.normalizeStep(step, index));
  }

  /**
   * Normalize a plan's top-level steps, flattening each `when:` block into its nested steps
   * (#18971). Every nested step carries the enclosing blocks in `conditions`, outermost first,
   * so it keeps its own plan step index and runs through the same execution path.
   */
  static normalizePlanSteps(steps: readonly unknown[]): PlanStep[] {
    const flattened: PlanStep[] = [];
    const nextScopeId = { value: 0 };
    for (const [index, step] of steps.entries()) {
      PlanNormalizer.appendPlanStep(flattened, step, { path: `${index}`, scopes: [], nextScopeId });
    }
    return flattened;
  }

  private static isWhenBlock(step: unknown): step is Record<string, unknown> {
    return PlanNormalizer.isRecord(step) && "when" in step;
  }

  private static appendPlanStep(out: PlanStep[], step: unknown, flattening: WhenFlattening): void {
    if (!PlanNormalizer.isWhenBlock(step)) {
      const normalized = PlanNormalizer.normalizeStep(step, flattening.path);
      out.push(
        flattening.scopes.length > 0
          ? { ...normalized, conditions: flattening.scopes }
          : normalized,
      );
      return;
    }
    const scope = PlanNormalizer.whenBlockScope(step, flattening);
    const nested = step.steps as unknown[];
    for (const [index, child] of nested.entries()) {
      PlanNormalizer.appendPlanStep(out, child, {
        path: `${flattening.path}.steps[${index}]`,
        scopes: [...flattening.scopes, scope],
        nextScopeId: flattening.nextScopeId,
      });
    }
  }

  /** Validate a `when:` block's shape and condition, and allocate its scope. */
  private static whenBlockScope(
    block: Record<string, unknown>,
    flattening: WhenFlattening,
  ): PlanStepConditionScope {
    const invalid = (reason: string) =>
      new Error(`Invalid when block at step ${flattening.path}: ${reason}`);
    if (block.tool !== undefined || block.command !== undefined) {
      throw invalid("a `when` block cannot also name a `tool`; put the step in its `steps`");
    }
    const unknownKey = Object.keys(block).find((key) => !WHEN_BLOCK_KEYS.has(key));
    if (unknownKey !== undefined) {
      throw invalid(`unknown key \`${unknownKey}\` (a block takes when, steps and label)`);
    }
    if (!Array.isArray(block.steps) || block.steps.length === 0) {
      throw invalid("`steps` must be a non-empty array");
    }
    const parsed = parseStepCondition(block.when);
    if ("error" in parsed) {
      throw invalid(parsed.error);
    }
    const scope: PlanStepConditionScope = {
      id: flattening.nextScopeId.value++,
      when: parsed.condition,
    };
    return typeof block.label === "string" ? { ...scope, label: block.label } : scope;
  }
}
