import { ENV, isTruthyEnvText, readEnvRaw } from "../../config/env";
import { FeatureFlagService, type FeatureFlagReader } from "../featureFlags/FeatureFlagService";

/**
 * Quiet observation while a `performanceTrace` records (#18968). Kept free of the trace
 * manager's recorder dependencies so the action path can ask "is a trace recording here?"
 * without loading them.
 */
export const TRACE_QUIET_OBSERVE_ENV = ENV.TRACE_QUIET_OBSERVE.name;

/**
 * On when AUTOMOBILE_TRACE_QUIET_OBSERVE is a truthy value; any other set value is off. Unset
 * falls back to the persisted `trace-quiet-observe` flag, which defaults to off.
 */
export function isTraceQuietObserveEnabled(
  env: NodeJS.ProcessEnv = process.env,
  flags: FeatureFlagReader = FeatureFlagService.getInstance(),
): boolean {
  const configured = readEnvRaw(ENV.TRACE_QUIET_OBSERVE, env);
  if (configured !== undefined) {
    return isTruthyEnvText(configured);
  }
  return flags.isEnabled("trace-quiet-observe");
}

/** Whether a trace is recording, or starting, on a device. */
export interface TraceRecordingProbe {
  isRecordingOnDevice(deviceId: string): boolean;
}

let registeredProbe: TraceRecordingProbe | undefined;

/** The daemon's trace manager registers itself when it is built; `undefined` clears it. */
export function registerTraceRecordingProbe(probe: TraceRecordingProbe | undefined): void {
  registeredProbe = probe;
}

/** Delegates to the registered manager; no manager means no trace has ever started. */
export const traceRecordingProbe: TraceRecordingProbe = {
  isRecordingOnDevice: (deviceId) => registeredProbe?.isRecordingOnDevice(deviceId) ?? false,
};

/** Other host work a `performanceTrace` start reports, in this order, while quiet observation is on. */
export const TRACE_OVERHEAD_SOURCES = ["networkCapture", "videoRecording", "debugLogging"] as const;
export type TraceOverheadSource = (typeof TRACE_OVERHEAD_SOURCES)[number];

export type PostActionObservationSkipReason = "performanceTrace";

/** Decides whether an interaction on a device skips its automatic post-action observation. */
export interface PostActionObservationGate {
  skipReason(deviceId: string): PostActionObservationSkipReason | undefined;
}

export function createTraceQuietObserveGate({
  traces = traceRecordingProbe,
  enabled = () => isTraceQuietObserveEnabled(),
}: {
  traces?: TraceRecordingProbe;
  enabled?: () => boolean;
} = {}): PostActionObservationGate {
  return {
    // The trace lookup is a map read; the flag is read only while a trace records.
    skipReason: (deviceId) =>
      traces.isRecordingOnDevice(deviceId) && enabled() ? "performanceTrace" : undefined,
  };
}

export const defaultPostActionObservationGate: PostActionObservationGate =
  createTraceQuietObserveGate();
