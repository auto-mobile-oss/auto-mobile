import { describe, expect, test } from "bun:test";
import {
  describeStepCondition,
  evaluateStepCondition,
  parseStepCondition,
} from "../../../src/utils/plan/stepConditions";
import { createStructuredToolResponse, withIsErrorOnFailure } from "../../../src/utils/toolUtils";

/** A fake internal observe: answers each waitFor with `answer` and records the calls. */
function fakeObserve(answer: Record<string, unknown>) {
  const calls: Array<Record<string, unknown>> = [];
  const observe = async (waitFor: Record<string, unknown>) => {
    calls.push(waitFor);
    return withIsErrorOnFailure(createStructuredToolResponse(answer), answer.awaitTimeout !== true);
  };
  return { calls, observe };
}

const matched = { awaitTimeout: false, awaitDuration: 30 };
const timedOut = { awaitTimeout: true, awaitDuration: 800, elements: { text: [{ text: "Home" }] } };

describe("parseStepCondition (#18971)", () => {
  test("splits the platform predicate from the expectation", () => {
    expect(parseStepCondition({ platform: "ios" })).toEqual({ condition: { platform: "ios" } });
    expect(
      parseStepCondition({ type: "elementVisible", selector: { text: "Allow" }, timeoutMs: 500 }),
    ).toEqual({
      condition: {
        expectation: { type: "elementVisible", selector: { text: "Allow" }, timeoutMs: 500 },
      },
    });
    expect(
      parseStepCondition({ platform: "android", type: "textContains", text: "Welcome" }),
    ).toEqual({
      condition: { platform: "android", expectation: { type: "textContains", text: "Welcome" } },
    });
  });

  test.each([
    ["not an object", "Allow", "`when` must be an object"],
    ["empty", {}, "`when` needs a `platform` or an expectation `type`"],
    ["unknown platform", { platform: "windows" }, "`when.platform` must be one of"],
    ["no type", { selector: { text: "Allow" } }, "an expectation must be an object with a `type`"],
    ["unsupported type", { type: "elementCount" }, "`when.type` must be one of elementVisible"],
    ["missing selector", { type: "elementVisible" }, "elementVisible requires a selector"],
    ["missing text", { type: "textEquals", selector: { testTag: "x" } }, "requires a non-empty"],
  ])("rejects a condition that is %s", (_name, raw, message) => {
    const parsed = parseStepCondition(raw);
    expect("error" in parsed ? parsed.error : "").toContain(message);
  });
});

describe("describeStepCondition (#18971)", () => {
  test("names the platform and the expectation", () => {
    expect(describeStepCondition({ platform: "ios" })).toBe("platform=ios");
    expect(
      describeStepCondition({
        platform: "android",
        expectation: { type: "elementVisible", selector: { text: "Allow" } },
      }),
    ).toBe('platform=android, elementVisible text="Allow"');
  });
});

describe("evaluateStepCondition (#18971)", () => {
  const dialog = { type: "elementVisible", selector: { text: "Allow" } };

  test("an element condition that holds is met", async () => {
    const { calls, observe } = fakeObserve(matched);

    const outcome = await evaluateStepCondition(
      { expectation: dialog },
      { platform: "android", observe },
    );

    expect(outcome).toEqual({ status: "met" });
    expect(calls).toEqual([{ text: "Allow" }]);
  });

  test("an element condition that times out is unmet, not an error", async () => {
    const { observe } = fakeObserve(timedOut);

    const outcome = await evaluateStepCondition(
      { expectation: dialog },
      { platform: "ios", observe },
    );

    expect(outcome.status).toBe("unmet");
    expect(outcome.status === "unmet" ? outcome.reason : "").toContain("not satisfied after 800ms");
  });

  test("a platform condition matches the run's platform without observing", async () => {
    const { calls, observe } = fakeObserve(matched);

    expect(await evaluateStepCondition({ platform: "ios" }, { platform: "ios", observe })).toEqual({
      status: "met",
    });
    expect(
      await evaluateStepCondition({ platform: "ios" }, { platform: "android", observe }),
    ).toEqual({ status: "unmet", reason: "the plan runs on android" });
    expect(calls).toEqual([]);
  });

  test("a platform mismatch short-circuits the element check", async () => {
    const { calls, observe } = fakeObserve(matched);

    const outcome = await evaluateStepCondition(
      { platform: "ios", expectation: dialog },
      { platform: "android", observe },
    );

    expect(outcome.status).toBe("unmet");
    expect(calls).toEqual([]);
  });

  test("a platform condition with no known platform is an error", async () => {
    const { observe } = fakeObserve(matched);

    const outcome = await evaluateStepCondition(
      { platform: "ios" },
      { platform: undefined, observe },
    );

    expect(outcome.status).toBe("error");
  });

  test("an observe that cannot run is an error, not an unmet condition", async () => {
    const outcome = await evaluateStepCondition(
      { expectation: dialog },
      {
        platform: "android",
        observe: async () => {
          throw new Error("device offline");
        },
      },
    );

    expect(outcome.status).toBe("error");
    expect(outcome.status === "error" ? outcome.error : "").toContain("device offline");
  });
});
