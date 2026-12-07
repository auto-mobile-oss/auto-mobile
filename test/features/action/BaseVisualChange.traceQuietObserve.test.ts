import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BaseVisualChange } from "../../../src/features/action/BaseVisualChange";
import type {
  ObservedActionResult,
  ObservedChangeOptions,
} from "../../../src/features/action/observedInteractionTypes";
import { displayTransitions } from "../../../src/features/observe/DisplayTransition";
import type { PostActionObservationGate } from "../../../src/features/performanceTrace/traceQuietObserve";
import type { BootedDevice, ObserveResult } from "../../../src/models";
import { FakeAdbExecutor } from "../../fakes/FakeAdbExecutor";
import { FakeAwaitIdle } from "../../fakes/FakeAwaitIdle";
import { FakeNavigationGraphManager } from "../../fakes/FakeNavigationGraphManager";
import { FakeObserveScreen } from "../../fakes/FakeObserveScreen";
import { FakeTimer } from "../../fakes/FakeTimer";
import { FakeWindow } from "../../fakes/FakeWindow";

/**
 * Quiet observation while a performance trace records (#18968): with the flag on and a trace
 * recording on the device, an interaction skips its post-action reads; otherwise nothing changes.
 */
const device: BootedDevice = { name: "Pixel", platform: "android", deviceId: "emulator-5554" };

function makeObserve(id: string, text: string): ObserveResult {
  return {
    observationId: id,
    updatedAt: Date.now(),
    display: { key: "default", role: "unknown", posture: "unknown", generation: 0 },
    screenSize: { width: 1080, height: 1920 },
    systemInsets: { top: 0, bottom: 0, left: 0, right: 0 },
    viewHierarchy: { hierarchy: { node: { text } } },
  };
}

/** A fake trace state: which devices record, and whether the flag is on. */
class FakeTraceGate implements PostActionObservationGate {
  readonly asked: string[] = [];
  constructor(
    private readonly recording: ReadonlySet<string>,
    private readonly enabled: boolean,
  ) {}
  skipReason(deviceId: string): "performanceTrace" | undefined {
    this.asked.push(deviceId);
    return this.enabled && this.recording.has(deviceId) ? "performanceTrace" : undefined;
  }
}

describe("BaseVisualChange quiet observation during a performance trace (#18968)", () => {
  let observeScreen: FakeObserveScreen;
  let awaitIdle: FakeAwaitIdle;
  let window: FakeWindow;
  let timer: FakeTimer;
  let predictions: number;

  function visualChange(gate?: PostActionObservationGate): BaseVisualChange {
    const graph = new FakeNavigationGraphManager();
    graph.setCurrentAppId("com.example.app");
    graph.setCurrentScreenValue("Home");
    const instance = new BaseVisualChange(device, {
      adb: new FakeAdbExecutor(),
      timer,
      ...(gate ? { postActionObservationGate: gate } : {}),
      displayFence: {
        awaitIdle,
        observeScreen,
        window,
        predictionAnalyzer: {
          recordOutcomeForAction: async () => {
            predictions++;
          },
        },
      },
    });
    instance.navigationGraphResolver = () => graph;
    return instance;
  }

  function options(overrides: Partial<ObservedChangeOptions> = {}): ObservedChangeOptions {
    return {
      changeExpected: true,
      previousObservation: makeObserve("before", "before"),
      packageName: "com.example.app",
      predictionContext: { toolName: "tapOn", toolArgs: {} },
      ...overrides,
    };
  }

  beforeEach(() => {
    observeScreen = new FakeObserveScreen();
    observeScreen.setObserveResult(makeObserve("after", "after"));
    awaitIdle = new FakeAwaitIdle();
    window = new FakeWindow();
    window.configureCachedActiveWindow(null);
    timer = new FakeTimer();
    timer.enableAutoAdvance();
    predictions = 0;
  });

  afterEach(() => {
    displayTransitions.reset(device.deviceId);
  });

  async function interact(
    gate: PostActionObservationGate | undefined,
    block: ObservedActionResult = { success: true },
  ) {
    const action = visualChange(gate);
    const result = await action.observedInteraction(async () => ({ ...block }), options());
    return { action, result };
  }

  test("with the flag off, an interaction during a trace observes as before", async () => {
    const gate = new FakeTraceGate(new Set([device.deviceId]), false);
    const { result } = await interact(gate);
    expect(result.observation?.observationId).toBe("after");
    expect(result).not.toHaveProperty("observationSkipped");
    expect(result.success).toBe(true);
    expect(observeScreen.getExecuteCallCount()).toBeGreaterThan(0);
    expect(awaitIdle.getInitializeCallCount()).toBe(1);
    expect(predictions).toBe(1);
  });

  test("with the flag on and no trace, an interaction observes as before", async () => {
    const gate = new FakeTraceGate(new Set(["emulator-5556"]), true);
    const { result } = await interact(gate);
    expect(gate.asked).toEqual([device.deviceId]);
    expect(result.observation?.observationId).toBe("after");
    expect(result).not.toHaveProperty("observationSkipped");
    expect(predictions).toBe(1);
  });

  test("with the flag on and a trace recording, the interaction skips its post-action reads", async () => {
    const gate = new FakeTraceGate(new Set([device.deviceId]), true);
    const { action, result } = await interact(gate);
    expect(result.observation).toBeUndefined();
    expect(result.observationSkipped).toBe("performanceTrace");
    // The verdict is the block's own: no "No visual change observed" without a read.
    expect(result.success).toBe(true);
    expect(result.error).toBeUndefined();
    expect(observeScreen.getExecuteCallCount()).toBe(0);
    expect(observeScreen.getCaptureScreenshotCallCount()).toBe(0);
    expect(awaitIdle.getInitializeCallCount()).toBe(0);
    expect(predictions).toBe(0);

    // An explicit observe is not an interaction's automatic read and still captures.
    const explicit = await action.observeScreen.execute({ freshness: "fresh" });
    expect(explicit.observationId).toBe("after");
    expect(observeScreen.getExecuteCallCount()).toBe(1);
  });

  test("a skipped observation keeps a failed block failed", async () => {
    const gate = new FakeTraceGate(new Set([device.deviceId]), true);
    const { result } = await interact(gate, {
      success: false,
      error: "Element not tappable",
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe("Element not tappable");
    expect(result.observation).toBeUndefined();
  });

  test("an action that reads its own post-action observation still observes during a trace", async () => {
    const gate = new FakeTraceGate(new Set([device.deviceId]), true);
    const action = visualChange(gate);
    const result = await action.observedInteraction(
      async () => ({ success: true }),
      options({ requiresPostActionObservation: true }),
    );
    expect(result.observation?.observationId).toBe("after");
    expect(result).not.toHaveProperty("observationSkipped");
  });

  test("the default gate observes when no trace is recording", async () => {
    const { result } = await interact(undefined);
    expect(result.observation?.observationId).toBe("after");
    expect(result).not.toHaveProperty("observationSkipped");
  });
});
