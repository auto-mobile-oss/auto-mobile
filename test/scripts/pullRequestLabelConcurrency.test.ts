import { describe, expect, test } from "bun:test";
import { loadWorkflow } from "../helpers/workflowSteps";

const PULL_REQUEST_WORKFLOW = ".github/workflows/pull_request.yml";
// Parsed once: the workflow is large enough that a parse per test nears the unit budget.
const workflow = loadWorkflow(PULL_REQUEST_WORKFLOW);

/** Every string value in a parsed YAML tree (keys excluded). */
function stringValues(node: unknown): string[] {
  if (typeof node === "string") {
    return [node];
  }
  if (Array.isArray(node)) {
    return node.flatMap(stringValues);
  }
  if (node && typeof node === "object") {
    return Object.values(node).flatMap(stringValues);
  }
  return [];
}

/** Label names the workflow's jobs read from the pull request's label snapshot. */
function labelsReadByJobs(): string[] {
  const jobs = workflow.jobs ?? {};
  const patterns = [
    /contains\(github\.event\.pull_request\.labels\.\*\.name,\s*'([^']+)'\)/g,
    /labelNames\.includes\('([^']+)'\)/g,
  ];
  const names = stringValues(jobs).flatMap((value) =>
    patterns.flatMap((pattern) => [...value.matchAll(pattern)].map((match) => match[1])),
  );
  return [...new Set(names)].sort();
}

const CANCEL_EXPRESSION =
  /^\$\{\{ github\.event\.action != 'labeled' \|\| contains\(fromJSON\('(\[[^']*\])'\), github\.event\.label\.name\) \}\}$/;

function cancellingLabels(): string[] {
  const cancel = workflow.concurrency?.["cancel-in-progress"];
  expect(typeof cancel).toBe("string");
  const match = CANCEL_EXPRESSION.exec(String(cancel));
  expect(match).not.toBeNull();
  return JSON.parse(match?.[1] ?? "[]") as string[];
}

describe("pull_request.yml label events and concurrency (#19161)", () => {
  test("still starts a run when a label is applied", () => {
    // js-yaml reads the bare `on` key as the boolean true.
    const root = workflow as { on?: unknown; true?: unknown };
    const trigger = (root.on ?? root.true) as { pull_request?: { types?: string[] } };
    expect(trigger.pull_request?.types).toContain("labeled");
  });

  test("a label the jobs never read does not cancel the in-progress run", () => {
    // Only the expression shape is asserted: any label outside the list
    // (Dependabot's `dependencies`, `javascript`, ...) leaves cancel-in-progress false.
    const labels = cancellingLabels();
    expect(labels).not.toContain("dependencies");
    expect(labels.length).toBeGreaterThan(0);
  });

  test("every label a job reads still cancels the stale run it supersedes", () => {
    const read = labelsReadByJobs();
    // Pin the discovery so a renamed expression cannot leave the check vacuous.
    expect(read).toEqual(expect.arrayContaining(["run-android", "run-ios", "run-native"]));
    expect([...cancellingLabels()].sort()).toEqual(read);
  });
});
