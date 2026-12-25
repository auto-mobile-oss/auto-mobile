import { describe, expect, test } from "bun:test";
import { TapAtCoordinate } from "../../../src/features/action/TapAtCoordinate";
import { SwipeAtCoordinate } from "../../../src/features/action/SwipeAtCoordinate";
import { DragPath } from "../../../src/features/action/DragPath";
import { HoverAt } from "../../../src/features/action/HoverAt";
import { stylusRefusal } from "../../../src/features/action/stylusPointer";
import type { FencedGestureOptions } from "../../../src/features/action/ExecuteGesture";
import type { BootedDevice } from "../../../src/models";
import type { PointerOption } from "../../../src/models/PointerOption";
import type { TapCoordinatesRequest } from "../../../src/utils/interfaces/TapCoordinatesRequest";
import type { IOSCtrlProxyClient } from "../../../src/features/observe/ios/IOSCtrlProxyClient";
import { FakeAdbExecutor } from "../../fakes/FakeAdbExecutor";
import { FakeObserveScreen } from "../../fakes/FakeObserveScreen";
import { FakeTimer } from "../../fakes/FakeTimer";
import { FakeWindow } from "../../fakes/FakeWindow";
import { observation } from "../../helpers/tapAtCoordinate";

const simulator: BootedDevice = {
  name: "iPad",
  platform: "ios",
  deviceId: "11111111-2222-3333-4444-555555555555",
};
const physical = { ...simulator, deviceId: "00008030-001C2D3E1234567A" };
const pointer: PointerOption = { toolType: "stylus", pressure: 0.4, tilt: 0.3, orientation: -1.2 };
const axes = { pressure: 0.4, tilt: 0.3, orientation: -1.2 };
function timer() {
  const value = new FakeTimer();
  value.enableAutoAdvance();
  return value;
}
function observe<T extends TapAtCoordinate | SwipeAtCoordinate | DragPath | HoverAt>(action: T): T {
  action.window = new FakeWindow();
  const screen = new FakeObserveScreen();
  screen.setObserveResult(observation(100, 200));
  action.observeScreen = screen;
  return action;
}

describe("iOS simulator stylus capabilities", () => {
  test.each(["tap", "longPress", "swipe", "dragPath"] as const)(
    "allows %s with all supported axes",
    (gesture) => {
      expect(
        stylusRefusal({ pointer, platform: "ios", deviceId: simulator.deviceId, gesture }),
      ).toBeUndefined();
    },
  );
  test.each([
    { pointer: { toolType: "eraser" } as PointerOption, error: "eraser" },
    { pointer: { ...pointer, buttons: ["primary"] as ["primary"] }, error: "buttons" },
    { pointer, gesture: "doubleTap" as const, error: "doubleTap" },
    { pointer, display: "active", error: "display selection" },
    { pointer, deviceId: physical.deviceId, error: "physical iOS" },
  ])("refuses unsupported input before dispatch: $error", ({ error, ...options }) => {
    expect(
      stylusRefusal({ platform: "ios", deviceId: simulator.deviceId, gesture: "tap", ...options }),
    ).toContain(error);
  });

  test.each(["tap", "longPress"] as const)(
    "%s carries axes to the coordinate request",
    async (action) => {
      const requests: TapCoordinatesRequest[] = [];
      const adb = new FakeAdbExecutor();
      const tap = observe(
        new TapAtCoordinate(simulator, adb, {
          timer: timer(),
          iosClient: {
            requestTapCoordinates: async (request) => {
              requests.push(request);
              return { success: true };
            },
            requestDoubleTapCoordinates: async () => {
              throw new Error("unexpected double tap");
            },
          },
          androidClient: {
            requestTapCoordinates: async () => {
              throw new Error("unexpected finger");
            },
          },
          invalidateIosCache: () => {},
        }),
      );
      expect(
        (
          await tap.execute({
            x: 10,
            y: 20,
            action,
            durationMs: action === "longPress" ? 800 : undefined,
            pointer,
          })
        ).success,
      ).toBe(true);
      expect(requests).toHaveLength(1);
      expect(requests[0].stylus).toEqual(axes);
      if (action === "longPress") {
        expect(requests[0].duration).toBe(800);
      }
      expect(adb.getExecutedCommands()).toEqual([]);
    },
  );

  test("swipeAt passes axes to iOS gesture dispatch without an Android capability read", async () => {
    const options: FencedGestureOptions[] = [];
    const adb = new FakeAdbExecutor();
    const swipe = observe(
      new SwipeAtCoordinate(simulator, adb, {
        timer: timer(),
        invalidateIosCache: () => {},
        executeGesture: {
          swipe: async (line, config) => {
            options.push(config ?? {});
            return { success: true, ...line, duration: config?.duration ?? 300 };
          },
        },
      }),
    );
    expect(
      (
        await swipe.execute({
          from: { x: 10, y: 20 },
          to: { x: 30, y: 40 },
          durationMs: 300,
          pointer,
        })
      ).success,
    ).toBe(true);
    expect(options[0].stylus).toEqual(axes);
    expect(adb.getExecutedCommands()).toEqual([]);
  });

  test("dragPath preserves authored per-point pressure, tilt, holds and constant orientation", async () => {
    const requests: Parameters<IOSCtrlProxyClient["requestPathGesture"]>[] = [];
    const adb = new FakeAdbExecutor();
    const drag = observe(
      new DragPath(simulator, adb, {
        timer: timer(),
        iosClient: {
          requestPathGesture: async (...args) => {
            requests.push(args);
            return { success: true, totalTimeMs: 0 };
          },
        },
      }),
    );
    const result = await drag.execute({
      points: [
        { x: 10, y: 20, pressure: 0.1, tilt: 0.2 },
        { x: 30, y: 40, durationMs: 32, pressure: 0.8, tilt: 0.6 },
      ],
      pointer,
      holdMs: 50,
      releaseHoldMs: 70,
    });
    expect(result.success).toBe(true);
    expect(requests[0][0]).toEqual([
      { x: 10, y: 20, offsetMs: 0, pressure: 0.1, tilt: 0.2 },
      { x: 10, y: 20, offsetMs: 50, pressure: 0.1, tilt: 0.2 },
      { x: 30, y: 40, offsetMs: 82, pressure: 0.8, tilt: 0.6 },
      { x: 30, y: 40, offsetMs: 152, pressure: 0.8, tilt: 0.6 },
    ]);
    expect(requests[0][2]?.stylus).toEqual(axes);
    expect(adb.getExecutedCommands()).toEqual([]);
  });

  test.each(["stylus", "mouse"] as const)("hoverAt sends a runner %s path", async (toolType) => {
    const requests: Parameters<IOSCtrlProxyClient["requestHoverPath"]>[] = [];
    const adb = new FakeAdbExecutor();
    const hover = observe(
      new HoverAt(simulator, adb, {
        timer: timer(),
        iosClient: {
          requestHoverPath: async (...args) => {
            requests.push(args);
            return { success: true, totalTimeMs: 0 };
          },
        },
        readPointerEnvironment: async () => {
          throw new Error("must not read Android capabilities");
        },
      }),
    );
    expect(
      (
        await hover.execute({
          points: [
            { x: 10, y: 20, distance: 0.7 },
            { x: 30, y: 40, durationMs: 32, distance: 0.2 },
          ],
          toolType,
        })
      ).success,
    ).toBe(true);
    expect(requests[0][1]).toBe(toolType);
    expect(requests[0][0][1]).toEqual({
      x: 30,
      y: 40,
      durationMs: 32,
      ...(toolType === "stylus" ? { distance: 0.2 } : {}),
    });
    expect(adb.getExecutedCommands()).toEqual([]);
  });

  test.each([physical, { ...simulator, platform: "tvos" as const }])(
    "hover refuses $platform before observing or sending",
    async (device) => {
      let sent = false;
      const hover = new HoverAt(device, new FakeAdbExecutor(), {
        timer: timer(),
        iosClient: {
          requestHoverPath: async () => {
            sent = true;
            return { success: true, totalTimeMs: 0 };
          },
        },
      });
      expect((await hover.execute({ points: [{ x: 1, y: 2 }] })).success).toBe(false);
      expect(sent).toBe(false);
    },
  );
});
