import { describe, expect, test } from "bun:test";
import { ActionableError } from "../../../src/models";
import type { Plan } from "../../../src/models/Plan";
import { PlanNormalizer } from "../../../src/utils/plan/PlanNormalizer";
import { PlanValidator } from "../../../src/utils/plan/PlanValidator";
import { migratePlan } from "../../../src/utils/plan/PlanMigrator";
import { YamlPlanSerializer } from "../../../src/utils/plan/PlanSerializer";

const dialog = { type: "elementVisible", selector: { text: "Allow" } };

describe("PlanNormalizer.normalizePlanSteps — when blocks (#18971)", () => {
  test("flattens a when block into its steps, each carrying the block's condition", () => {
    const steps = PlanNormalizer.normalizePlanSteps([
      { tool: "launchApp", appId: "com.example" },
      {
        when: dialog,
        steps: [{ tool: "tapOn", text: "Allow" }, { tool: "observe" }],
      },
      { tool: "observe" },
    ]);

    expect(steps).toEqual([
      { tool: "launchApp", params: { appId: "com.example" } },
      {
        tool: "tapOn",
        params: { text: "Allow" },
        conditions: [{ id: 0, when: { expectation: dialog } }],
      },
      { tool: "observe", params: {}, conditions: [{ id: 0, when: { expectation: dialog } }] },
      { tool: "observe", params: {} },
    ]);
  });

  test("gives each block its own id and nests conditions outermost first", () => {
    const steps = PlanNormalizer.normalizePlanSteps([
      { when: { platform: "ios" }, steps: [{ tool: "observe" }] },
      {
        when: { platform: "ios" },
        label: "iOS permission",
        steps: [{ when: dialog, steps: [{ tool: "tapOn", text: "Allow" }] }],
      },
    ]);

    expect(steps.map((step) => step.conditions)).toEqual([
      [{ id: 0, when: { platform: "ios" } }],
      [
        { id: 1, when: { platform: "ios" }, label: "iOS permission" },
        { id: 2, when: { expectation: dialog } },
      ],
    ]);
  });

  test.each([
    ["no steps", { when: dialog }, "`steps` must be a non-empty array"],
    ["empty steps", { when: dialog, steps: [] }, "`steps` must be a non-empty array"],
    ["a tool", { when: dialog, tool: "tapOn", steps: [{ tool: "observe" }] }, "cannot also name"],
    [
      "a malformed condition",
      { when: "dialog", steps: [{ tool: "observe" }] },
      "must be an object",
    ],
    ["an unknown platform", { when: { platform: "web" }, steps: [{ tool: "observe" }] }, "web"],
  ])("rejects a when block with %s", (_name, block, message) => {
    expect(() => PlanNormalizer.normalizePlanSteps([{ tool: "observe" }, block])).toThrow(message);
    expect(() => PlanNormalizer.normalizePlanSteps([{ tool: "observe" }, block])).toThrow("step 1");
  });

  test("names the nested position of an invalid step inside a block", () => {
    expect(() =>
      PlanNormalizer.normalizePlanSteps([{ when: dialog, steps: [{ tool: "observe" }, {}] }]),
    ).toThrow("index 0.steps[1]");
  });

  test("normalizeSteps (criticalSection sub-steps) refuses a when block", () => {
    expect(() =>
      PlanNormalizer.normalizeSteps([{ when: dialog, steps: [{ tool: "observe" }] }]),
    ).toThrow("`when` blocks are only supported in a plan's steps");
  });
});

describe("PlanValidator — when blocks (#18971)", () => {
  const planWith = (overrides: Partial<Plan>): Plan => ({
    name: "when-plan",
    steps: [
      {
        tool: "tapOn",
        params: { text: "Allow" },
        conditions: [{ id: 0, when: { expectation: dialog } }],
      },
    ],
    ...overrides,
  });

  test("accepts a valid condition", () => {
    expect(() => PlanValidator.validate(planWith({}))).not.toThrow();
  });

  test("rejects a condition with no predicate, an unknown platform or an unsupported type", () => {
    const conditions: unknown[] = [
      {},
      { platform: "web" },
      { expectation: { type: "elementCount" } },
      { expectation: { type: "elementVisible" } },
    ];
    for (const when of conditions) {
      const plan: unknown = {
        name: "when-plan",
        steps: [{ tool: "observe", params: {}, conditions: [{ id: 0, when }] }],
      };
      expect(() => PlanValidator.validateUntrusted(plan)).toThrow(ActionableError);
      expect(() => PlanValidator.validateUntrusted(plan)).toThrow("step 0 (observe)");
    }
  });

  test("rejects a when block in a multi-device plan", () => {
    const plan = planWith({
      devices: ["A", "B"],
      steps: [
        { tool: "observe", params: { device: "A" } },
        {
          tool: "observe",
          params: { device: "B" },
          conditions: [{ id: 0, when: { platform: "ios" } }],
        },
      ],
    });
    expect(() => PlanValidator.validate(plan)).toThrow(
      "`when` blocks are not supported in multi-device plans",
    );
  });
});

describe("migratePlan — when blocks (#18971)", () => {
  test("migrates the steps inside a when block like top-level steps", () => {
    const { plan } = migratePlan({
      name: "legacy",
      steps: [{ when: dialog, steps: [{ command: "tapOn", text: "Allow" }] }],
    });

    expect(plan.steps).toEqual([
      {
        when: dialog,
        steps: [{ tool: "tapOn", params: { action: "tap", selector: { text: "Allow" } } }],
      },
    ]);
  });
});

describe("YamlPlanSerializer — when blocks (#18971)", () => {
  test("imports a when block as conditioned steps", () => {
    const plan = new YamlPlanSerializer().importPlanFromYaml(`name: dialog
steps:
  - tool: launchApp
    appId: com.example
  - when:
      type: elementVisible
      selector: { text: Allow }
    steps:
      - tool: tapOn
        text: Allow
  - tool: observe
`);

    expect(plan.steps.map((step) => [step.tool, step.conditions?.[0]?.id])).toEqual([
      ["launchApp", undefined],
      ["tapOn", 0],
      ["observe", undefined],
    ]);
  });
});
