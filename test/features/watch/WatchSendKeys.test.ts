import { afterEach, beforeEach, expect, test } from "bun:test";
import { watchSendKeys } from "../../../src/features/watch/WatchActions";
import { watchRunners } from "../../../src/features/watch/WatchRunnerRegistry";
import type { WatchCommand } from "../../../src/features/watch/WatchRunnerClient";
import type { SendKeysCommand, SendKeysSelector } from "../../../src/features/action/SendKeys";
import { ActionableError } from "../../../src/models/ActionableError";
import { FakeWatchRunnerClient } from "../../fakes/FakeWatchRunnerClient";
import hierarchy from "../../fixtures/watchos-xcuitest/sdk-hierarchy-live.json";
import { createSendKeysHandler } from "../../../src/server/interactionToolHandlers";
import { sendKeysSchema } from "../../../src/server/interactionTools/inputSchemas";

const device = { deviceId: "watch-sendkeys", platform: "watchos", name: "Watch" } as const;
let client: FakeWatchRunnerClient;
let unregister: () => void;
const type = { action: "type", text: "hi🐾", mode: "auto" } as const;
beforeEach(() => {
  client = new FakeWatchRunnerClient();
  unregister = watchRunners.register(device.deviceId, client);
});
afterEach(() => unregister());

const sendKeys = createSendKeysHandler({
  sendKeysFactory: () => {
    throw new Error("watch must bypass SendKeys");
  },
  keyboardFactory: () => {
    throw new Error("watch must not dismiss the keyboard");
  },
});

test("routes unselected type to the focused field and records the method and code point length", async () => {
  expect(await watchSendKeys(device.deviceId, [type], undefined)).toEqual({
    success: true,
    completedCommands: 1,
    commands: [
      { index: 0, action: "type", success: true, textLength: 3, resolvedMode: "xcuiTypeText" },
    ],
  });
  expect(client.commands).toEqual([{ type: "type", text: type.text }]);
});

test("handler bypasses the phone runner and returns the structured result", async () => {
  const result = await sendKeys(device, sendKeysSchema.parse({ commands: [type] }));
  expect(result).toMatchObject({
    structuredContent: {
      success: true,
      message: "Executed 1 sendKeys command(s)",
      completedCommands: 1,
    },
  });
  expect(client.commands).toEqual([{ type: "type", text: type.text }]);
});

test("unique selector taps then types with the identifier", async () => {
  await watchSendKeys(device.deviceId, [type, type], { elementId: "ctrlproxy-crown" });
  expect(client.commands).toEqual([
    { type: "hierarchy" },
    { type: "tap", identifier: "ctrlproxy-crown" },
    { type: "type", text: type.text, identifier: "ctrlproxy-crown" },
    { type: "type", text: type.text, identifier: "ctrlproxy-crown" },
  ]);
});

test("duplicate identifier focuses the matching text by coordinates then types without identifier", async () => {
  unregister();
  const tree = structuredClone(hierarchy);
  tree.root.children = ["Earlier", "Field"].map((accessibilityLabel) => ({
    ...tree.root,
    accessibilityIdentifier: "reused",
    accessibilityLabel,
    bounds: { left: 10, top: 40, right: 70, bottom: 80 },
    children: [],
  }));
  client = new FakeWatchRunnerClient(tree);
  unregister = watchRunners.register(device.deviceId, client);
  await watchSendKeys(device.deviceId, [type], { text: "Field" });
  expect(client.commands).toEqual([
    { type: "hierarchy" },
    { type: "tap", x: 40, y: 60 },
    { type: "type", text: type.text },
  ]);
});

test("text-only selector focuses by coordinates", async () => {
  await watchSendKeys(device.deviceId, [type], { text: "CtrlProxyWatch" });
  expect(client.commands).toEqual([
    { type: "hierarchy" },
    { type: "tap", x: 92, y: 112 },
    { type: "type", text: type.text },
  ]);
});

const refusedCommands: SendKeysCommand[] = [
  { action: "key", key: "enter" },
  { action: "clear" },
  { action: "type", text: "hi", operation: "replace" },
  { action: "type", text: "" },
  { action: "type", text: "hi", mode: "eventAll" },
  { action: "type", text: "hi", keyboardProfile: "direct" },
];
test.each(refusedCommands)(
  "refuses a later unsupported command before hierarchy or input: %j",
  async (command) => {
    await expect(
      watchSendKeys(device.deviceId, [type, command], { elementId: "ctrlproxy-crown" }),
    ).rejects.toBeInstanceOf(ActionableError);
    expect(client.commands).toEqual([]);
  },
);

const refusedSelectors: SendKeysSelector[] = [{ testTag: "field" }, { textAny: ["Field"] }];
test.each(refusedSelectors)("refuses selector %j before any command", async (selector) => {
  await expect(watchSendKeys(device.deviceId, [type], selector)).rejects.toBeInstanceOf(
    ActionableError,
  );
  expect(client.commands).toEqual([]);
});

test.each([
  { container: { text: "list" } },
  { display: "0" },
  { selectionStrategy: "first" as const },
  { layer: "app" as const },
])("refuses targeting options %j before any command", async (options) => {
  await expect(watchSendKeys(device.deviceId, [type], undefined, options)).rejects.toBeInstanceOf(
    ActionableError,
  );
  expect(client.commands).toEqual([]);
});

test("refuses empty command lists", async () => {
  await expect(watchSendKeys(device.deviceId, [], undefined)).rejects.toBeInstanceOf(
    ActionableError,
  );
  expect(client.commands).toEqual([]);
});

test("no matching selector throws an actionable error without input", async () => {
  await expect(watchSendKeys(device.deviceId, [type], { text: "Missing field" })).rejects.toThrow(
    new ActionableError(
      "No watch element matched; observe and check the identifier or exact text.",
    ),
  );
  expect(client.commands).toEqual([{ type: "hierarchy" }]);
});

class FailSecondClient extends FakeWatchRunnerClient {
  override async request(command: WatchCommand, signal?: AbortSignal): Promise<unknown> {
    if (this.commands.length === 1) {
      this.failure = new Error("typing failed");
    }
    return super.request(command, signal);
  }
}

test("second runner failure retains the first command result", async () => {
  unregister();
  client = new FailSecondClient();
  unregister = watchRunners.register(device.deviceId, client);
  const result = await watchSendKeys(device.deviceId, [type, type], undefined);
  expect(result).toMatchObject({
    success: false,
    completedCommands: 1,
    failedIndex: 1,
    commands: [
      { index: 0, action: "type", success: true, textLength: 3, resolvedMode: "xcuiTypeText" },
      { index: 1, action: "type", success: false },
    ],
  });
  expect(result.error).toContain("typing failed");
  expect(client.commands).toHaveLength(2);
});

test("handler marks runner failures as tool errors", async () => {
  client.failure = new Error("typing failed");
  expect(await sendKeys(device, sendKeysSchema.parse({ commands: [type] }))).toMatchObject({
    isError: true,
    structuredContent: { success: false, failedIndex: 0 },
  });
});

test("already aborted input sends no commands", async () => {
  await expect(
    watchSendKeys(device.deviceId, [type], undefined, {
      signal: AbortSignal.abort(new Error("cancelled")),
    }),
  ).rejects.toThrow("cancelled");
  expect(client.commands).toEqual([]);
});

test("cancellation between commands prevents further typing", async () => {
  const controller = new AbortController();
  class AbortingClient extends FakeWatchRunnerClient {
    override async request(command: WatchCommand, signal?: AbortSignal): Promise<unknown> {
      const result = await super.request(command, signal);
      controller.abort(new Error("cancelled between commands"));
      return result;
    }
  }
  unregister();
  client = new AbortingClient();
  unregister = watchRunners.register(device.deviceId, client);
  await expect(
    watchSendKeys(device.deviceId, [type, type], undefined, { signal: controller.signal }),
  ).rejects.toThrow("cancelled between commands");
  expect(client.commands).toEqual([{ type: "type", text: type.text }]);
});
