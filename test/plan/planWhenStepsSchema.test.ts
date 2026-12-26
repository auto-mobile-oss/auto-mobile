import { beforeAll, describe, expect, it } from "bun:test";
import { PlanSchemaValidator } from "../../src/utils/plan/PlanSchemaValidator";

/** The test-plan schema accepts a `when:` block with nested `steps:` (#18971). */
describe("test-plan schema — when blocks", () => {
  let validator: PlanSchemaValidator;

  beforeAll(async () => {
    validator = new PlanSchemaValidator();
    await validator.loadSchema();
    // Warm the cached ajv compile outside the timed tests.
    validator.validateYaml("name: warmup\nsteps:\n  - tool: observe\n");
  });

  const planWith = (block: string) => `name: when-plan
steps:
  - tool: observe
${block}`;

  it("accepts element, text and platform conditions, nested blocks and a label", () => {
    const result = validator.validateYaml(
      planWith(`  - when:
      type: elementVisible
      selector: { text: Allow }
      timeoutMs: 500
    label: dismiss permission dialog
    steps:
      - tool: tapOn
        text: Allow
  - when: { platform: ios, type: textContains, text: Welcome }
    steps:
      - when: { type: elementAbsent, selector: { testTag: spinner } }
        steps:
          - tool: observe
`),
    );

    expect(result.errors).toBeUndefined();
    expect(result.valid).toBe(true);
  });

  it("reports a bad step or condition without restating the step/when branch choice", () => {
    expect(validator.validateYaml(planWith("  - text: Allow\n")).errors).toEqual([
      { field: "steps[1]", message: "Missing required property 'tool'", line: 2, column: 1 },
    ]);
    const badPlatform = validator.validateYaml(
      planWith("  - when: { platform: web }\n    steps:\n      - tool: observe\n"),
    );
    expect(badPlatform.errors?.map((error) => [error.field, error.message])).toEqual([
      ["steps[1].when.platform", "Must be one of: android, ios, tvos, visionos, watchos"],
    ]);
  });

  it.each([
    ["no nested steps", "  - when: { platform: ios }\n"],
    ["empty nested steps", "  - when: { platform: ios }\n    steps: []\n"],
    [
      "a tool beside when",
      "  - when: { platform: ios }\n    tool: observe\n    steps:\n      - tool: observe\n",
    ],
    ["an unknown platform", "  - when: { platform: web }\n    steps:\n      - tool: observe\n"],
    [
      "an unsupported type",
      "  - when: { type: elementCount }\n    steps:\n      - tool: observe\n",
    ],
    ["an empty condition", "  - when: {}\n    steps:\n      - tool: observe\n"],
    [
      "an unknown condition key",
      "  - when: { platform: ios, device: A }\n    steps:\n      - tool: observe\n",
    ],
    [
      "a nested step without a tool",
      "  - when: { platform: ios }\n    steps:\n      - text: Allow\n",
    ],
  ])("rejects a when block with %s", (_name, block) => {
    expect(validator.validateYaml(planWith(block)).valid).toBe(false);
  });
});
