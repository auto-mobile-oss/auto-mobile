import { FakeOpenSocket } from "../../../fakes/FakeOpenSocket";
import { describe, expect, it } from "bun:test";
import { CtrlProxyGestures } from "../../../../src/features/observe/ios/CtrlProxyGestures";
import type { DelegateContext } from "../../../../src/features/observe/ios/types";
import { RequestManager, type RequestErrorFactories } from "../../../../src/utils/RequestManager";
import { FakeTimer } from "../../../fakes/FakeTimer";

class CapturingRequestManager extends RequestManager {
  lastRegisteredType: string | null = null;

  override register<T>(
    id: string,
    type: string,
    timeoutMs: number,
    factories: RequestErrorFactories<T>,
  ): Promise<T> {
    this.lastRegisteredType = type;
    return super.register(id, type, timeoutMs, factories);
  }
}

function createFakeContext(): {
  context: DelegateContext;
  sent: string[];
  requestManager: CapturingRequestManager;
} {
  const timer = new FakeTimer();
  timer.enableAutoAdvance();
  const sent: string[] = [];
  const requestManager = new CapturingRequestManager(timer);
  const context: DelegateContext = {
    getWebSocket: () =>
      new FakeOpenSocket((data) => {
        sent.push(data);
      }),
    requestManager,
    timer,
    ensureConnected: async () => true,
    cancelScreenshotBackoff: () => {},
  };

  return { context, sent, requestManager };
}

async function callAndResolve<T>(
  sent: string[],
  requestManager: RequestManager,
  action: () => Promise<T>,
  result: unknown = { success: true, totalTimeMs: 1 },
): Promise<{ sentMsg: Record<string, unknown>; result: T }> {
  const before = sent.length;
  const promise = action();
  for (let tick = 0; tick < 20 && sent.length === before; tick++) {
    await Promise.resolve();
  }
  expect(sent.length).toBe(before + 1);

  const sentMsg = JSON.parse(sent[sent.length - 1]);
  requestManager.resolve(sentMsg.requestId as string, result);

  return { sentMsg, result: await promise };
}

describe("iOS CtrlProxyGestures", () => {
  it("resolves the multi-finger swipe request by matching request id", async () => {
    const { context, sent } = createFakeContext();
    const gestures = new CtrlProxyGestures(context);

    const { sentMsg, result } = await callAndResolve(sent, context.requestManager, () =>
      gestures.requestMultiFingerSwipe({
        x1: 10,
        y1: 20,
        x2: 30,
        y2: 40,
        fingerCount: 3,
        duration: 450,
      }),
    );

    expect(sentMsg.type).toBe("request_multi_finger_swipe");
    expect(sentMsg.fingerCount).toBe(3);
    expect(context.requestManager.getPendingCount()).toBe(0);
    expect(result.success).toBe(true);
  });

  it("sends fractional multi-finger swipe spacing as offset", async () => {
    const { context, sent, requestManager } = createFakeContext();
    const gestures = new CtrlProxyGestures(context);

    const { sentMsg } = await callAndResolve(sent, requestManager, () =>
      gestures.requestMultiFingerSwipe({
        x1: 10,
        y1: 20,
        x2: 30,
        y2: 40,
        fingerCount: 3,
        duration: 450,
        timeoutMs: 5000,
        fingerSpacing: 30.5,
      }),
    );

    expect(sentMsg.offset).toBe(30.5);
  });

  describe("requestPathGesture", () => {
    const points = [
      { x: 1.2, y: 2, offsetMs: 0 },
      { x: 5, y: 6, offsetMs: 249.6 },
    ];

    it("sends the timed points with whole-millisecond offsets and the frame context", async () => {
      const { context, sent, requestManager } = createFakeContext();
      const gestures = new CtrlProxyGestures(context, undefined, async () => ["path_gesture_v1"]);

      const { sentMsg, result } = await callAndResolve(sent, requestManager, () =>
        gestures.requestPathGesture(points, 5000, { frameContext: "frame-9" }),
      );

      expect(sentMsg.type).toBe("request_path_gesture");
      expect(sentMsg.frameContext).toBe("frame-9");
      expect(sentMsg.points).toEqual([
        { x: 1.2, y: 2, offsetMs: 0 },
        { x: 5, y: 6, offsetMs: 250 },
      ]);
      expect(result).toMatchObject({ success: true, dispatched: true });
    });

    it.each([[["double_tap_v1"]], [[]]])(
      "refuses before any input when the runner advertises %p",
      async (features) => {
        const { context, sent } = createFakeContext();
        const gestures = new CtrlProxyGestures(context, undefined, async () => features);

        const result = await gestures.requestPathGesture(points);

        expect(sent).toEqual([]);
        expect(result).toMatchObject({ success: false, dispatched: false });
        expect(result.error).toContain("too old for dragPath");
      },
    );
  });
});

describe("iOS simulator pointer wire requests", () => {
  const stylus = { pressure: 0.4, tilt: 0.3, orientation: -1.2 };
  it("carries tap stylus options without changing fractional coordinates", async () => {
    const { context, sent, requestManager } = createFakeContext();
    const { sentMsg } = await callAndResolve(sent, requestManager, () =>
      new CtrlProxyGestures(context).requestTapCoordinates({ x: 1.25, y: 2.5, stylus }),
    );
    expect(sentMsg.stylus).toEqual(stylus);
    expect(sentMsg.x).toBe(1.25);
  });
  it("carries swipe stylus options", async () => {
    const { context, sent, requestManager } = createFakeContext();
    const { sentMsg } = await callAndResolve(sent, requestManager, () =>
      new CtrlProxyGestures(context).requestSwipe({ x1: 1, y1: 2, x2: 3, y2: 4, stylus }),
    );
    expect(sentMsg.stylus).toEqual(stylus);
  });
  it("carries path axes at every authored point", async () => {
    const { context, sent, requestManager } = createFakeContext();
    const points = [
      { x: 1, y: 2, offsetMs: 0, pressure: 0.1 },
      { x: 3, y: 4, offsetMs: 32, pressure: 0.8, tilt: 0.6 },
    ];
    const { sentMsg } = await callAndResolve(sent, requestManager, () =>
      new CtrlProxyGestures(context).requestPathGesture(points, 5000, { stylus }),
    );
    expect(sentMsg.stylus).toEqual(stylus);
    expect(sentMsg.points).toEqual(points);
  });
  it.each(["stylus", "mouse"] as const)("sends a %s hover path", async (toolType) => {
    const { context, sent, requestManager } = createFakeContext();
    const points = [{ x: 1.25, y: 2.5, durationMs: 16, distance: 0.5 }];
    const { sentMsg } = await callAndResolve(sent, requestManager, () =>
      new CtrlProxyGestures(context).requestHoverPath(points, toolType),
    );
    expect(sentMsg.type).toBe("request_hover_path");
    expect(sentMsg.points).toEqual(points);
    expect(sentMsg.toolType).toBe(toolType);
  });
});

describe("iOS stylus version skew refusal", () => {
  it.each([{ features: null }, { features: [] }, { features: ["path_gesture_v1"] }])(
    "never sends a tap or swipe to a runner without simulator stylus support (%p)",
    async ({ features }) => {
      const { context, sent } = createFakeContext();
      const gestures = new CtrlProxyGestures(context, undefined, async () =>
        features ? [...features] : null,
      );
      const tap = await gestures.requestTapCoordinates({ x: 1, y: 2, stylus: {} });
      const swipe = await gestures.requestSwipe({ x1: 1, y1: 2, x2: 3, y2: 4, stylus: {} });
      expect(tap.success).toBe(false);
      expect(tap.error).toContain("simulator_stylus_v1");
      expect(swipe.success).toBe(false);
      expect(sent).toEqual([]);
    },
  );
  it("sends stylus input when the connected simulator advertises its feature", async () => {
    const { context, sent, requestManager } = createFakeContext();
    const gestures = new CtrlProxyGestures(context, undefined, async () => ["simulator_stylus_v1"]);
    const { sentMsg, result } = await callAndResolve(sent, requestManager, () =>
      gestures.requestTapCoordinates({ x: 1, y: 2, stylus: {} }),
    );
    expect(sentMsg.stylus).toEqual({});
    expect(result.success).toBe(true);
  });

  it("never sends a stylus path to an older path-capable runner", async () => {
    const { context, sent } = createFakeContext();
    const gestures = new CtrlProxyGestures(context, undefined, async () => ["path_gesture_v1"]);
    const result = await gestures.requestPathGesture(
      [
        { x: 1, y: 2, offsetMs: 0 },
        { x: 3, y: 4, offsetMs: 16 },
      ],
      5000,
      { stylus: {} },
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("simulator_stylus_v1");
    expect(sent).toEqual([]);
  });
});
