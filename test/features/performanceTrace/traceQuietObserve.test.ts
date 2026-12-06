import { afterEach, describe, expect, test } from "bun:test";
import type { FeatureFlagKey } from "../../../src/models/FeatureFlagDefinitions";
import {
  createTraceQuietObserveGate,
  isTraceQuietObserveEnabled,
  registerTraceQuietObserveFlags,
  registerTraceRecordingProbe,
  TRACE_QUIET_OBSERVE_ENV,
  traceRecordingProbe,
  type TraceRecordingProbe,
} from "../../../src/features/performanceTrace/traceQuietObserve";

function flags(enabled: FeatureFlagKey[] = []) {
  const reads: FeatureFlagKey[] = [];
  return {
    reads,
    isEnabled: (key: FeatureFlagKey) => (reads.push(key), enabled.includes(key)),
  };
}

function probe(recording: string[] = []): TraceRecordingProbe & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    isRecordingOnDevice: (deviceId) => (reads.push(deviceId), recording.includes(deviceId)),
  };
}

describe("trace quiet observe flag (#18968)", () => {
  test("is off by default", () => {
    expect(isTraceQuietObserveEnabled({}, flags())).toBe(false);
  });

  test("the persisted flag turns it on when the env var is unset", () => {
    expect(isTraceQuietObserveEnabled({}, flags(["trace-quiet-observe"]))).toBe(true);
  });

  test.each(["1", "true", " TRUE ", "yes", "on"])("env %p turns it on", (value) => {
    expect(isTraceQuietObserveEnabled({ [TRACE_QUIET_OBSERVE_ENV]: value }, flags())).toBe(true);
  });

  test.each(["0", "false", "", "maybe"])("a set env %p wins over the flag and is off", (value) => {
    const reader = flags(["trace-quiet-observe"]);
    expect(isTraceQuietObserveEnabled({ [TRACE_QUIET_OBSERVE_ENV]: value }, reader)).toBe(false);
    expect(reader.reads).toEqual([]);
  });
});

describe("trace recording probe registry (#18968)", () => {
  afterEach(() => registerTraceRecordingProbe(undefined));

  test("reports no trace before a source registers", () => {
    expect(traceRecordingProbe.isRecordingOnDevice("emulator-5554")).toBe(false);
  });

  test("delegates to the registered source", () => {
    registerTraceRecordingProbe(probe(["emulator-5554"]));
    expect(traceRecordingProbe.isRecordingOnDevice("emulator-5554")).toBe(true);
    expect(traceRecordingProbe.isRecordingOnDevice("emulator-5556")).toBe(false);
  });
});

describe("trace quiet observe gate (#18968)", () => {
  test("skips only when a trace records on the device and the flag is on", () => {
    const gate = createTraceQuietObserveGate({
      traces: probe(["emulator-5554"]),
      enabled: () => true,
    });
    expect(gate.skipReason("emulator-5554")).toBe("performanceTrace");
    expect(gate.skipReason("emulator-5556")).toBeUndefined();
  });

  test("with the flag off it never skips", () => {
    const gate = createTraceQuietObserveGate({
      traces: probe(["emulator-5554"]),
      enabled: () => false,
    });
    expect(gate.skipReason("emulator-5554")).toBeUndefined();
  });

  test("does not read the flag when no trace is recording", () => {
    let flagReads = 0;
    const gate = createTraceQuietObserveGate({
      traces: probe(),
      enabled: () => (flagReads++, true),
    });
    expect(gate.skipReason("emulator-5554")).toBeUndefined();
    expect(flagReads).toBe(0);
  });
});

describe("registered feature flags (#18968, #11806)", () => {
  afterEach(() => registerTraceQuietObserveFlags(undefined));

  test("the composition root's flags turn it on when the env var is unset", () => {
    registerTraceQuietObserveFlags(flags(["trace-quiet-observe"]));
    expect(isTraceQuietObserveEnabled({})).toBe(true);
    expect(isTraceQuietObserveEnabled({ [TRACE_QUIET_OBSERVE_ENV]: "0" })).toBe(false);
  });

  test("with no flags registered only the env var decides", () => {
    expect(isTraceQuietObserveEnabled({})).toBe(false);
    expect(isTraceQuietObserveEnabled({ [TRACE_QUIET_OBSERVE_ENV]: "on" })).toBe(true);
  });
});
