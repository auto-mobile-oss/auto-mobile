import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { createDefaultPlanExecutor } from "../../src/server/planExecutorFactory";
import { YamlPlanSerializer } from "../../src/utils/plan/PlanSerializer";
import { ToolRegistry } from "../../src/server/toolRegistry";
import { preserveToolRegistry } from "../helpers/withTemporaryTool";
import { createStructuredToolResponse, withIsErrorOnFailure } from "../../src/utils/toolUtils";
import { FakeTimer } from "../fakes/FakeTimer";

/**
 * Conditional `when:` blocks (#18971): the block's condition is checked once, with the step
 * expectation evaluator, when its first step is reached. A false condition skips every step of
 * the block, which the run reports as skipped with the condition named, and the plan continues.
 */
describe("PlanExecutor — when blocks", () => {
  let restoreTools: () => void;
  let actions: string[];
  let observeCalls: Array<Record<string, unknown>>;
  let observeAnswer: (waitFor: Record<string, unknown>) => Record<string, unknown>;

  const matched = { awaitTimeout: false, awaitDuration: 20 };
  const timedOut = {
    awaitTimeout: true,
    awaitDuration: 500,
    elements: { text: [{ text: "Home" }] },
  };
  const dialogShown = (shown: boolean) => (waitFor: Record<string, unknown>) =>
    shown && waitFor.text === "Allow" ? matched : timedOut;

  beforeEach(() => {
    restoreTools = preserveToolRegistry();
    actions = [];
    observeCalls = [];
    observeAnswer = dialogShown(false);
    ToolRegistry.register(
      "whenStepTool",
      "records its action",
      z.strictObject({
        action: z.string(),
        platform: z.string().optional(),
        deviceId: z.string().optional(),
        sessionUuid: z.string().optional(),
      }),
      async (params) => {
        actions.push(params.action);
        return createStructuredToolResponse({ success: true });
      },
    );
    ToolRegistry.register(
      "observe",
      "fake observe",
      z.strictObject({
        platform: z.string().optional(),
        deviceId: z.string().optional(),
        sessionUuid: z.string().optional(),
        device: z.string().optional(),
        waitFor: z.record(z.string(), z.unknown()).optional(),
      }),
      async (params) => {
        observeCalls.push(params);
        const answer = observeAnswer((params.waitFor ?? {}) as Record<string, unknown>);
        return withIsErrorOnFailure(
          createStructuredToolResponse(answer),
          answer.awaitTimeout !== true && answer.success !== false,
        );
      },
    );
  });

  afterEach(() => restoreTools());

  const dismissDialogPlan = () =>
    new YamlPlanSerializer().importPlanFromYaml(`name: dismiss-dialog
steps:
  - tool: whenStepTool
    action: open
  - when:
      type: elementVisible
      selector: { text: Allow }
      timeoutMs: 500
    steps:
      - tool: whenStepTool
        action: tapAllow
      - tool: whenStepTool
        action: confirm
  - tool: whenStepTool
    action: continue
`);

  const platformPlan = () =>
    new YamlPlanSerializer().importPlanFromYaml(`name: per-platform
steps:
  - when: { platform: ios }
    steps:
      - tool: whenStepTool
        action: iosOnly
  - when: { platform: android }
    steps:
      - tool: whenStepTool
        action: androidOnly
`);

  const run = (plan: ReturnType<typeof dismissDialogPlan>, platform: "android" | "ios") =>
    createDefaultPlanExecutor(new FakeTimer()).executePlan(plan, 0, platform, "device-1");

  test("a dialog that is present is dismissed, checking the condition once", async () => {
    observeAnswer = dialogShown(true);

    const result = await run(dismissDialogPlan(), "android");

    expect(result.success).toBe(true);
    expect(actions).toEqual(["open", "tapAllow", "confirm", "continue"]);
    expect(observeCalls.map((call) => call.waitFor)).toEqual([{ text: "Allow", timeout: 500 }]);
    expect(result.executedSteps).toBe(4);
    expect(result.skippedSteps).toBeUndefined();
  });

  test("a dialog that is absent skips the block, and the report marks it skipped", async () => {
    const result = await run(dismissDialogPlan(), "ios");

    expect(result.success).toBe(true);
    expect(actions).toEqual(["open", "continue"]);
    expect(observeCalls).toHaveLength(1);
    expect(result.executedSteps).toBe(2);
    expect(result.totalSteps).toBe(4);
    expect(result.skippedSteps?.map(({ stepIndex, condition }) => [stepIndex, condition])).toEqual([
      [1, 'elementVisible text="Allow"'],
      [2, 'elementVisible text="Allow"'],
    ]);
    expect(result.skippedSteps?.[0].error).toContain("not satisfied after 500ms");
    const traced = result.debug?.steps.map((step) => step.status);
    expect(traced).toEqual(["completed", "skipped", "skipped", "completed"]);
    expect(result.debug?.steps[1].details?.condition).toBe('elementVisible text="Allow"');
    expect(result.debug?.steps[1].details?.optional).toBeUndefined();
  });

  for (const platform of ["android", "ios"] as const) {
    test(`a platform condition runs only the ${platform} block`, async () => {
      const result = await run(platformPlan(), platform);

      expect(result.success).toBe(true);
      expect(actions).toEqual([platform === "ios" ? "iosOnly" : "androidOnly"]);
      expect(result.skippedSteps?.map((step) => step.condition)).toEqual([
        platform === "ios" ? "platform=android" : "platform=ios",
      ]);
      expect(observeCalls).toEqual([]);
    });
  }

  test("a condition that cannot be checked fails the plan at the block", async () => {
    observeAnswer = () => ({ success: false, error: "hierarchy unavailable" });

    const result = await run(dismissDialogPlan(), "android");

    expect(result.success).toBe(false);
    expect(actions).toEqual(["open"]);
    expect(result.failedStep?.stepIndex).toBe(1);
    expect(result.failedStep?.error).toContain("hierarchy unavailable");
  });
});
