import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { BootedDevice } from "../../../src/models";
import {
  DeviceState,
  IOS_APP_NETWORK_CONDITION_LIMITATIONS,
  IOS_APP_NETWORK_SHAPING_LIMITATIONS,
  iosAppNetworkConditionAction,
  iosAppNetworkRuleOutcome,
} from "../../../src/features/utility/DeviceState";
import {
  networkFilterNextStep,
  NETWORK_FILTER_UPGRADE_COMMAND,
} from "../../../src/features/network-filter/NetworkFilterBridge";
import type { IosAppNetworkRuleCommandContext } from "../../../src/features/network-filter/IosAppNetworkRuleClient";
import {
  getDeviceStateResultSchema,
  setDeviceStateResultSchema,
} from "../../../src/server/toolOutputSchemas";
import { logger } from "../../../src/utils/logger";
import { FakeAdbClientFactory } from "../../fakes/FakeAdbClientFactory";
import { FakeNetworkFilterBridge } from "../../fakes/FakeNetworkFilterBridge";

const iosSimulator: BootedDevice = {
  name: "iPhone 16",
  platform: "ios",
  deviceId: "12345678-1234-1234-1234-123456789ABC",
  iosVersion: "18.6",
};
const physicalIos: BootedDevice = {
  name: "iPhone",
  platform: "ios",
  deviceId: "00008110-001234567890801E",
};
const APP = "com.example.app";

function context(owner = "session-a", revision = 1): IosAppNetworkRuleCommandContext {
  let last = revision;
  return {
    rule: { udid: iosSimulator.deviceId, bundleId: APP, owner, ownerGeneration: 500, revision },
    nextRevision: () => ++last,
  };
}

function deviceState(
  bridge: FakeNetworkFilterBridge,
  rule?: IosAppNetworkRuleCommandContext,
  device: BootedDevice = iosSimulator,
): DeviceState {
  return new DeviceState(device, {
    networkFilterBridge: bridge,
    iosAppNetworkRule: () => rule,
    adbFactory: new FakeAdbClientFactory(),
  });
}

function readyBridge(): FakeNetworkFilterBridge {
  const bridge = new FakeNetworkFilterBridge();
  bridge.setState("ready");
  return bridge;
}

const PROFILES = [
  {
    profile: "veryBad" as const,
    request: { delayMs: 550, downloadKbps: 14, uploadKbps: 14, packetLossPercent: 10 },
    shaping: {
      outboundDelayMs: 275,
      inboundDelayMs: 275,
      outboundBytesPerSecond: 1750,
      inboundBytesPerSecond: 1750,
    },
    unapplied: ["packetLoss"],
  },
  {
    profile: "2g" as const,
    request: { delayMs: 400, downloadKbps: 237, uploadKbps: 118, packetLossPercent: 5 },
    shaping: {
      outboundDelayMs: 200,
      inboundDelayMs: 200,
      outboundBytesPerSecond: 14750,
      inboundBytesPerSecond: 29625,
    },
    unapplied: ["packetLoss"],
  },
  {
    profile: "3g" as const,
    request: { delayMs: 200, downloadKbps: 1920, uploadKbps: 128, packetLossPercent: 2 },
    shaping: {
      outboundDelayMs: 100,
      inboundDelayMs: 100,
      outboundBytesPerSecond: 16000,
      inboundBytesPerSecond: 240000,
    },
    unapplied: ["packetLoss"],
  },
  {
    profile: "4g" as const,
    request: { delayMs: 0, downloadKbps: 173000, uploadKbps: 58000, packetLossPercent: 0 },
    shaping: {
      outboundDelayMs: 0,
      inboundDelayMs: 0,
      outboundBytesPerSecond: 7250000,
      inboundBytesPerSecond: 21625000,
    },
    unapplied: [],
  },
];

describe("DeviceState iOS Simulator latency/bandwidth networkCondition (#10265)", () => {
  let warn: ReturnType<typeof spyOn<typeof logger, "warn">> | undefined;

  afterEach(() => {
    warn?.mockRestore();
    warn = undefined;
  });

  for (const { profile, request, shaping, unapplied } of PROFILES) {
    test(`${profile} reaches the controller with the documented numbers and reports the provider's effects`, async () => {
      const bridge = readyBridge();

      const result = await deviceState(bridge, context()).setState({
        networkCondition: { profile, appId: APP },
      });

      expect(bridge.ruleCalls.map((call) => [call.command, call.shaping, call.leaseMs])).toEqual([
        ["apply", request, 15_000],
      ]);
      expect(result.success).toBe(true);
      expect(result.networkCondition).toMatchObject({
        supported: true,
        capability: "partial",
        backend: "network-extension",
        scope: "app",
        appId: APP,
        requestedProfile: profile,
        profile,
        appliedProfile: profile,
        values: request,
        acknowledged: true,
        coverage: "partial",
        rule: {
          appId: APP,
          condition: "shaped",
          revision: 1,
          ownerGeneration: 500,
          shaping: { ...shaping, unapplied },
        },
      });
      expect(result.networkCondition?.rule?.profile).toBeUndefined();
      expect(result.networkCondition?.verified).toBeUndefined();
      expect(result.networkCondition?.limitations).toEqual([
        ...IOS_APP_NETWORK_SHAPING_LIMITATIONS,
      ]);
      if (unapplied.length > 0) {
        expect(result.networkCondition?.warning).toContain(
          `packetLossPercent ${request.packetLossPercent} was not applied: a content filter cannot emulate packet loss`,
        );
      } else {
        expect(result.networkCondition?.warning).toBeUndefined();
        expect(result.networkCondition?.rule?.shaping?.outboundDelayMs).toBe(0);
      }
      expect(iosAppNetworkRuleOutcome(result)).toBe("installed");
      expect(setDeviceStateResultSchema.safeParse({ message: "ok", ...result }).success).toBe(true);
    });
  }

  test("explicit values over none map to the request and keep profile none", async () => {
    const bridge = readyBridge();

    const result = await deviceState(bridge, context()).setState({
      networkCondition: { delayMs: 300, appId: APP },
    });

    expect(bridge.ruleCalls[0]?.shaping).toEqual({
      delayMs: 300,
      downloadKbps: 0,
      uploadKbps: 0,
      packetLossPercent: 0,
    });
    expect(result.networkCondition).toMatchObject({
      requestedProfile: "none",
      appliedProfile: "none",
      acknowledged: true,
      rule: { condition: "shaped", shaping: { outboundDelayMs: 150, inboundDelayMs: 150 } },
    });
    expect(iosAppNetworkRuleOutcome(result)).toBe("installed");
  });

  test("overrides on a profile win over its documented values", async () => {
    const bridge = readyBridge();

    await deviceState(bridge, context()).setState({
      networkCondition: { profile: "3g", appId: APP, delayMs: 50, packetLossPercent: 0 },
    });

    expect(bridge.ruleCalls[0]?.shaping).toEqual({
      delayMs: 50,
      downloadKbps: 1920,
      uploadKbps: 128,
      packetLossPercent: 0,
    });
  });

  test("a loss-only request is refused without contacting the controller", async () => {
    const bridge = readyBridge();

    const result = await deviceState(bridge, context()).setState({
      networkCondition: { packetLossPercent: 10, appId: APP },
    });

    expect(result.networkCondition?.error).toContain("Packet loss cannot be emulated");
    expect(result.networkCondition?.error).toContain("nothing was applied");
    expect(bridge.ruleCalls).toEqual([]);
    expect(bridge.statusCalls).toBe(0);
  });

  test("an out-of-range value names the component and the accepted ranges; nothing is installed", async () => {
    const bridge = readyBridge();

    const result = await deviceState(bridge, context()).setState({
      networkCondition: { profile: "3g", appId: APP, delayMs: 5000 },
    });

    expect(result.success).toBe(false);
    expect(result.networkCondition?.error).toContain("delayMs 5000");
    expect(result.networkCondition?.error).toContain("0-4000");
    expect(result.networkCondition?.error).toContain("8-1000000");
    expect(result.networkCondition?.rule).toBeUndefined();
    expect(bridge.activeRules()).toEqual([]);
    expect(iosAppNetworkRuleOutcome(result)).toBe("unchanged");
  });

  test("a request with nothing a filter can apply says so", async () => {
    const bridge = readyBridge();

    const result = await deviceState(bridge, context()).setState({
      networkCondition: { profile: "4g", appId: APP, downloadKbps: 0, uploadKbps: 0 },
    });

    expect(result.networkCondition?.error).toContain("Nothing in this request");
    expect(bridge.activeRules()).toEqual([]);
  });

  test("a provider that cannot shape is refused with the update command", async () => {
    const bridge = readyBridge();
    bridge.supportsShaping = false;

    const result = await deviceState(bridge, context()).setState({
      networkCondition: { profile: "3g", appId: APP },
    });

    expect(result.success).toBe(false);
    expect(result.networkCondition?.error).toContain("cannot shape traffic");
    expect(result.networkCondition?.error).toContain(NETWORK_FILTER_UPGRADE_COMMAND);
    expect(iosAppNetworkRuleOutcome(result)).toBe("unchanged");
  });

  test("a legacy controller is reported as upgrade required, and offline still works", async () => {
    const bridge = readyBridge();
    bridge.controllerVersion = 3;

    const shaped = await deviceState(bridge, context()).setState({
      networkCondition: { profile: "3g", appId: APP },
    });
    const offline = await deviceState(bridge, context("session-a", 5)).setState({
      networkCondition: { profile: "offline", appId: APP },
    });

    expect(shaped.success).toBe(false);
    expect(shaped.networkCondition).toMatchObject({
      supported: true,
      capability: "partial",
      verified: false,
      controller: { contractVersion: 3 },
    });
    const error = shaped.networkCondition?.error ?? "";
    expect(error).toContain("version 3");
    expect(error).toContain("version 4");
    expect(error).toContain(NETWORK_FILTER_UPGRADE_COMMAND);
    expect(error).toContain("`offline` and `none` keep working");
    expect(iosAppNetworkRuleOutcome(shaped)).toBe("unchanged");
    expect(offline.success).toBe(true);
    expect(offline.networkCondition?.acknowledged).toBe(true);
  });

  test("an answer lost but landed is applied with the reconciled warning and the unapplied note", async () => {
    const bridge = readyBridge();
    bridge.ruleScripts.push("lost");

    const result = await deviceState(bridge, context()).setState({
      networkCondition: { profile: "2g", appId: APP },
    });

    expect(result.success).toBe(true);
    expect(result.networkCondition?.warning).toContain("read-back found the rule installed");
    expect(result.networkCondition?.warning).toContain("packetLossPercent 5 was not applied");
    expect(result.networkCondition?.rule?.shaping?.applied).toEqual([
      "latency",
      "downloadBandwidth",
      "uploadBandwidth",
    ]);
  });

  test("an answer that never landed is rolled back and reported as a failure", async () => {
    warn = spyOn(logger, "warn").mockImplementation(() => {});
    const bridge = readyBridge();
    bridge.ruleScripts.push("dropped");

    const result = await deviceState(bridge, context()).setState({
      networkCondition: { profile: "3g", appId: APP },
    });

    expect(result.success).toBe(false);
    expect(result.networkCondition?.error).toContain("rolled back");
    expect(result.networkCondition?.error).toContain("shaping traffic");
    expect(bridge.ruleCalls.map((call) => call.command)).toEqual(["apply", "reset"]);
    expect(bridge.activeRules()).toEqual([]);
  });

  test("another session's rule is refused with a condition-neutral message", async () => {
    const bridge = readyBridge();
    await deviceState(bridge, context("session-a")).setState({
      networkCondition: { profile: "offline", appId: APP },
    });

    const result = await deviceState(bridge, context("session-b", 9)).setState({
      networkCondition: { profile: "3g", appId: APP },
    });

    expect(result.success).toBe(false);
    expect(result.networkCondition?.error).toContain("Another session holds the rule");
    expect(result.networkCondition?.error).not.toContain("offline rule");
    expect(bridge.activeRules().map((rule) => rule.owner)).toEqual(["session-a"]);
  });

  test("replacing offline with shaped for the same app is one newer-revision apply", async () => {
    const bridge = readyBridge();
    await deviceState(bridge, context()).setState({
      networkCondition: { profile: "offline", appId: APP },
    });

    const result = await deviceState(bridge, context("session-a", 2)).setState({
      networkCondition: { profile: "4g", appId: APP },
    });

    expect(result.success).toBe(true);
    expect(bridge.ruleCalls.map((call) => [call.command, call.ownership.revision])).toEqual([
      ["apply", 1],
      ["apply", 2],
    ]);
    expect(bridge.activeRules().map((rule) => rule.condition)).toEqual(["shaped"]);
  });

  test("without a session a shaped request is refused and the controller is not contacted", async () => {
    const bridge = readyBridge();

    const result = await deviceState(bridge).setState({
      networkCondition: { profile: "3g", appId: APP },
    });

    expect(result.networkCondition?.error).toContain("needs a daemon session");
    expect(bridge.ruleCalls).toEqual([]);
  });

  test("without appId a shaped request keeps the app-required error", async () => {
    const bridge = readyBridge();

    const result = await deviceState(bridge, context()).setState({
      networkCondition: { profile: "3g" },
    });

    expect(result.networkCondition).toMatchObject({ scope: "device", supported: false });
    expect(result.networkCondition?.error).toContain("networkCondition.appId");
    expect(bridge.ruleCalls).toEqual([]);
  });

  test("physical iOS stays unsupported for shaping without contacting the controller", async () => {
    const bridge = readyBridge();

    const result = await deviceState(bridge, context(), physicalIos).setState({
      networkCondition: { profile: "3g", appId: APP },
    });

    expect(result.networkCondition).toMatchObject({ supported: false, capability: "unsupported" });
    expect(bridge.ruleCalls).toEqual([]);
    expect(bridge.statusCalls).toBe(0);
  });

  test("reads list offline and shaped rules from the provider with their fields", async () => {
    const bridge = readyBridge();
    await deviceState(bridge, context("session-a")).setState({
      networkCondition: { profile: "3g", appId: APP },
    });
    await bridge.apply(
      { udid: iosSimulator.deviceId, bundleId: "com.example.other" },
      { owner: "session-b", ownerGeneration: 7, revision: 3 },
      15_000,
    );

    const read = await deviceState(bridge).getState(["networkCondition"]);

    expect(read.networkCondition?.rules).toEqual([
      {
        appId: APP,
        condition: "shaped",
        shaping: {
          outboundDelayMs: 100,
          inboundDelayMs: 100,
          outboundBytesPerSecond: 16000,
          inboundBytesPerSecond: 240000,
          applied: ["latency", "downloadBandwidth", "uploadBandwidth"],
          unapplied: ["packetLoss"],
        },
        revision: 1,
        ownerGeneration: 500,
        owner: "session-a",
        leaseExpiresInMs: 15_000,
      },
      {
        appId: "com.example.other",
        condition: "offline",
        profile: "offline",
        revision: 3,
        ownerGeneration: 7,
        owner: "session-b",
        leaseExpiresInMs: 15_000,
        droppedFlows: 0,
      },
    ]);
    expect(read.networkCondition?.rules?.[0]).not.toHaveProperty("droppedFlows");
    expect(read.networkCondition?.limitations).toEqual([
      ...new Set([
        ...IOS_APP_NETWORK_CONDITION_LIMITATIONS,
        ...IOS_APP_NETWORK_SHAPING_LIMITATIONS,
      ]),
    ]);
    expect(read.networkCondition?.verified).toBeUndefined();
    expect(getDeviceStateResultSchema.safeParse({ message: "ok", ...read }).success).toBe(true);
  });

  test("a read with only offline rules keeps the offline limitations", async () => {
    const bridge = readyBridge();
    await deviceState(bridge, context()).setState({
      networkCondition: { profile: "offline", appId: APP },
    });

    const read = await deviceState(bridge).getState(["networkCondition"]);

    expect(read.networkCondition?.limitations).toEqual([...IOS_APP_NETWORK_CONDITION_LIMITATIONS]);
  });

  test("the ready next step mentions degraded profiles and explicit values", () => {
    const step = networkFilterNextStep("ready");

    expect(step).toContain("`offline`");
    expect(step).toContain("`3g`");
    expect(step).toContain("delayMs/downloadKbps/uploadKbps");
    expect(step).toContain("`none`");
  });

  test("the shared classifier decides apply, reset and refuse for every request kind", () => {
    const table: Array<[Parameters<typeof iosAppNetworkConditionAction>[0], string]> = [
      [{ profile: "offline" }, "apply-offline"],
      [{ profile: "3g" }, "apply-shaped"],
      [{ profile: "none", delayMs: 300 }, "apply-shaped"],
      [{ downloadKbps: 100 }, "apply-shaped"],
      [{ profile: "none" }, "reset"],
      [{ profile: "none", delayMs: 0 }, "reset"],
      [{ cancel: true, profile: "3g" }, "reset"],
      [{ reset: true }, "reset"],
      [{ packetLossPercent: 10 }, "refuse"],
      [{ profile: "offline", delayMs: 10 }, "refuse"],
      [{}, "refuse"],
    ];
    for (const [input, expected] of table) {
      expect(iosAppNetworkConditionAction(input)).toBe(expected as never);
    }
  });
});
