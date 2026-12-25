import { isIosSimulatorUdid } from "../../utils/ios-cmdline-tools/iosDeviceType";
import { IOSCtrlProxyClient } from "../observe/ios";
import { resolveGestureCtrlProxyTimeoutMs } from "./gestureTransportTimeout";
import {
  ActionableError,
  type BootedDevice,
  type HoverAtOptions,
  type HoverAtResult,
  type ObserveResult,
} from "../../models";
import type { AdbExecutor } from "../../utils/android-cmdline-tools/interfaces/AdbExecutor";
import type { Timer } from "../../utils/SystemTimer";
import { errorMessage } from "../../utils/describeUnknownError";
import { logger } from "../../utils/logger";
import { createGlobalPerformanceTracker } from "../../utils/PerformanceTracker";
import { throwIfAborted } from "../../utils/toolUtils";
import { layerGestureRefusal } from "../observe/hierarchyLayer";
import { snapshotReferences, type SnapshotReferenceStore } from "../observe/SnapshotReferenceStore";
import {
  BaseVisualChange,
  type DisplayFenceDependencies,
  type ProgressCallback,
} from "./BaseVisualChange";
import { prepareTargetDisplayAction, type RenderedObservationReader } from "./TargetDisplayAction";
import type { ActionCall } from "./ActionCall";
import { resolveTapAtCoordinates } from "./TapAtCoordinate";
import { DRAG_PATH_DEFAULT_SEGMENT_MS, assertDragPathFitsRequestBudget } from "./dragPathPlan";
import type { PointerEnvironment, PointerInjector } from "./pointer/PointerInjector";
import {
  PointerNotSentError,
  createInstrumentationDispatch,
} from "./pointer/instrumentationDispatch";
import { createUinputDispatch } from "./pointer/uinputDispatch";
import { UINPUT_FIXED_OVERHEAD_MS } from "./pointer/uinputPenScript";
import { defaultPointerRoutes } from "./pointer/pointerRoutes";
import { readPointerEnvironment } from "./pointer/readPointerEnvironment";
import { selectPointerRoute } from "./pointer/selectPointerRoute";

export interface HoverAtDependencies extends DisplayFenceDependencies {
  timer?: Timer;
  iosClient?: Pick<IOSCtrlProxyClient, "requestHoverPath">;
  /** Routes in preference order; the default list injects hover through the CtrlProxy instrumentation. */
  pointerInjectors?: readonly PointerInjector[];
  /** The device facts the routes decide on; the default reads the API level and the runner flags. */
  readPointerEnvironment?: (signal?: AbortSignal) => Promise<PointerEnvironment>;
  lastRenderedObservation?: RenderedObservationReader;
  snapshotReferences?: SnapshotReferenceStore;
}

type HoverPoint = { x: number; y: number; durationMs?: number; distance?: number };

function failure(error: string): HoverAtResult {
  return { success: false, error };
}

/** Dispatch for a route a hover can never take (a finger route, the stylus shell route). */
async function notAHoverRoute(): Promise<void> {
  throw new ActionableError("This route cannot inject a hover.");
}

/** `ActionCall` for one hover drive: also carries the target display and its fence check. */
interface HoverDriveCall extends ActionCall {
  displayId?: number;
  assertCurrent?: () => void;
}

/**
 * Hover with a stylus or mouse, without contact. Android selects an advertised input route;
 * the iOS simulator sends a single runner-owned path. Physical iOS and tvOS are refused.
 */
export class HoverAt extends BaseVisualChange {
  private readonly iosClientOverride?: Pick<IOSCtrlProxyClient, "requestHoverPath">;
  private readonly injectors: readonly PointerInjector[];
  private readonly readEnvironment: (signal?: AbortSignal) => Promise<PointerEnvironment>;
  private readonly lastRenderedObservation?: RenderedObservationReader;
  private readonly snapshotReferences: SnapshotReferenceStore;

  constructor(
    device: BootedDevice,
    adb: AdbExecutor | null = null,
    dependencies: HoverAtDependencies = {},
  ) {
    super(device, {
      adb,
      timer: dependencies.timer,
      displayFence: dependencies,
    });
    this.iosClientOverride = dependencies.iosClient;
    this.injectors =
      dependencies.pointerInjectors ??
      defaultPointerRoutes({
        a11y: notAHoverRoute,
        adbInputSource: notAHoverRoute,
        instrumentation: createInstrumentationDispatch(this.adb, this.device.deviceId),
        uinput: createUinputDispatch(this.adb, this.device.deviceId),
      });
    this.readEnvironment =
      dependencies.readPointerEnvironment ??
      ((signal) => readPointerEnvironment(this.device, this.adb, signal));
    this.lastRenderedObservation = dependencies.lastRenderedObservation;
    this.snapshotReferences = dependencies.snapshotReferences ?? snapshotReferences;
  }

  async execute(
    options: HoverAtOptions,
    call: ActionCall & { progress?: ProgressCallback } = {},
  ): Promise<HoverAtResult> {
    const { signal, progress } = call;
    if (this.device.platform === "ios") {
      if (!isIosSimulatorUdid(this.device.deviceId)) {
        return failure(
          "hoverAt requires an iOS simulator; physical iOS devices are unsupported. No input was sent.",
        );
      }
      if (options.display !== undefined) {
        return failure(
          "hoverAt on the iOS simulator does not support display selection; omit display. No input was sent.",
        );
      }
      return this.executeIos(options, call);
    }
    if (this.device.platform !== "android") {
      return failure(
        "hoverAt supports Android and the iOS simulator only; tvOS is unsupported. No input was sent.",
      );
    }
    throwIfAborted(signal);
    const features = { toolType: options.toolType ?? "stylus", hover: true } as const;
    const choice = selectPointerRoute(features, await this.readEnvironment(signal), this.injectors);
    if (choice.selected === null) {
      return failure(`hoverAt: ${choice.refusal} No input was sent.`);
    }
    const injector = choice.selected;
    const perf = createGlobalPerformanceTracker();
    perf.serial("hoverAt");
    try {
      if (options.display !== undefined) {
        const { observation, displayId, assertCurrent } = await prepareTargetDisplayAction(
          this.device,
          options.display,
          this.observeScreen,
          {
            adb: this.adb,
            lastRenderedObservation: this.lastRenderedObservation,
            signal,
            transitions: this.displayTransitionReader,
          },
        );
        return await this.observedInteraction(
          () => this.drive(injector, options, observation, { ...call, displayId, assertCurrent }),
          {
            changeExpected: false,
            display: observation.display.key,
            previousObservation: observation,
            signal,
            progress,
            perf,
          },
        );
      }
      return await this.observedInteraction(
        (observation, fence) =>
          this.drive(injector, options, observation, {
            ...call,
            assertCurrent: fence && (() => fence.assertCurrent()),
          }),
        { changeExpected: false, progress, perf, signal },
      );
    } finally {
      perf.end();
    }
  }

  private async executeIos(
    options: HoverAtOptions,
    call: ActionCall & { progress?: ProgressCallback },
  ): Promise<HoverAtResult> {
    throwIfAborted(call.signal);
    const perf = createGlobalPerformanceTracker();
    perf.serial("hoverAt");
    try {
      return await this.observedInteraction(
        (observation, fence) =>
          this.drive(undefined, options, observation, {
            ...call,
            assertCurrent: fence && (() => fence.assertCurrent()),
          }),
        { changeExpected: false, progress: call.progress, perf, signal: call.signal },
      );
    } finally {
      perf.end();
    }
  }

  /** Every requested point as a native in-bounds point, or the first failure. */
  private resolvePoints(
    options: HoverAtOptions,
    observation: ObserveResult,
  ): { points: HoverPoint[] } | { error: string } {
    const points: HoverPoint[] = [];
    for (const [index, point] of options.points.entries()) {
      const resolved = resolveTapAtCoordinates(
        { x: point.x, y: point.y, coordinateSpace: options.coordinateSpace },
        observation,
        this.device.platform,
        "hoverAt",
      );
      if ("error" in resolved) {
        return { error: `points[${index}]: ${resolved.error}` };
      }
      points.push({
        x: resolved.x,
        y: resolved.y,
        durationMs: index === 0 ? undefined : point.durationMs,
        distance: point.distance,
      });
    }
    return { points };
  }

  /** The hover's planned event time, after refusing one that cannot finish within the deadline. */
  private assertFitsBudget(
    injector: PointerInjector | undefined,
    points: HoverPoint[],
    call: HoverDriveCall,
  ): number {
    const plannedDurationMs = points
      .slice(1)
      .reduce((sum, point) => sum + (point.durationMs ?? DRAG_PATH_DEFAULT_SEGMENT_MS), 0);
    // The uinput pen's attach and close waits run before and after the hover's own events.
    assertDragPathFitsRequestBudget(
      plannedDurationMs,
      call.deadlineMs === undefined ? undefined : call.deadlineMs - this.timer.now(),
      injector?.route === "uinput" ? UINPUT_FIXED_OVERHEAD_MS : 0,
    );
    return plannedDurationMs;
  }

  private preparePoints(
    options: HoverAtOptions,
    observation: ObserveResult,
  ): { points: HoverPoint[] } | { error: string } {
    const stale = options.snapshotId
      ? this.snapshotReferences.staleReason(options.snapshotId, this.device.deviceId, observation)
      : undefined;
    if (stale) {
      return { error: stale };
    }
    const resolved = this.resolvePoints(options, observation);
    if ("error" in resolved) {
      return resolved;
    }
    const { points } = resolved;
    const layerRefusal = layerGestureRefusal(
      observation.viewHierarchy,
      options.layer,
      points,
      "hover",
    );
    if (layerRefusal) {
      return { error: layerRefusal };
    }
    return { points };
  }

  private async driveIosPoints(
    options: HoverAtOptions,
    points: HoverPoint[],
    {
      observation,
      call,
      plannedDurationMs,
    }: { observation: ObserveResult; call: HoverDriveCall; plannedDurationMs: number },
  ): Promise<HoverAtResult> {
    const client = this.iosClientOverride ?? IOSCtrlProxyClient.getInstance(this.device);
    const result = await client.requestHoverPath(
      points.map((p) =>
        options.toolType === "mouse" ? { x: p.x, y: p.y, durationMs: p.durationMs } : p,
      ),
      options.toolType ?? "stylus",
      resolveGestureCtrlProxyTimeoutMs(plannedDurationMs),
      { signal: call.signal, frameContext: observation.viewHierarchy?.frameContext },
    );
    if (!result.success) {
      const advice =
        result.dispatched && !result.acknowledged
          ? ". The hover may have partially run; observe before retrying."
          : "";
      return failure(`hoverAt failed: ${result.error ?? "unknown error"}${advice}`);
    }
    return {
      success: true,
      points: points.map(({ x, y }) => ({ x, y })),
      plannedDurationMs,
      route: "ios-simulator",
    };
  }

  private async drive(
    injector: PointerInjector | undefined,
    options: HoverAtOptions,
    observation: ObserveResult,
    call: HoverDriveCall,
  ): Promise<HoverAtResult> {
    const { displayId, assertCurrent } = call;
    const prepared = this.preparePoints(options, observation);
    if ("error" in prepared) {
      return failure(prepared.error);
    }
    const { points } = prepared;
    const plannedDurationMs = this.assertFitsBudget(injector, points, call);
    throwIfAborted(call.signal);
    assertCurrent?.();
    if (!injector) {
      return this.driveIosPoints(options, points, { observation, call, plannedDurationMs });
    }
    try {
      await injector.inject(
        { features: { toolType: options.toolType ?? "stylus", hover: true }, points, displayId },
        call.signal,
      );
    } catch (error) {
      if (call.signal?.aborted) {
        throw error;
      }
      logger.warn(`[hoverAt] injection failed: ${errorMessage(error)}`, error);
      // A route that refused before sending anything leaves nothing to verify.
      const advice =
        error instanceof PointerNotSentError
          ? ""
          : ". The hover may have partially run; verify state with observe before retrying.";
      return {
        success: false,
        points: points.map(({ x, y }) => ({ x, y })),
        route: injector.route,
        error: `hoverAt failed: ${errorMessage(error)}${advice}`,
      };
    }
    return {
      success: true,
      points: points.map(({ x, y }) => ({ x, y })),
      plannedDurationMs,
      route: injector.route,
    };
  }
}
