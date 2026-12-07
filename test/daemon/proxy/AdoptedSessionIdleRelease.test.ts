import { describe, expect, test } from "bun:test";
import {
  AdoptedSessionIdleRelease,
  type AdoptedSessionIdleReleasePort,
} from "../../../src/daemon/proxy/AdoptedSessionIdleRelease";
import { ProxySessionState } from "../../../src/daemon/proxy/ProxySessionState";
import { FakeTimer } from "../../fakes/FakeTimer";

const TTL_MS = 10_000;
const RECHECK_MS = 1_000;

function harness() {
  const timer = new FakeTimer();
  const state = new ProxySessionState();
  const log: string[] = [];
  const flags = { closing: false, replayExpired: false };
  const inFlight = new Set<string>();
  const port: AdoptedSessionIdleReleasePort = {
    isClosing: () => flags.closing,
    hasSessionCallInFlight: (id) => inFlight.has(id),
    isBoundSessionReplayExpired: () => flags.replayExpired,
    retireIdleBinding: (id) => {
      log.push(`retire:${id}`);
    },
    releaseConnectionOwnership: (id) => {
      log.push(`release:${id}`);
    },
  };
  const release = new AdoptedSessionIdleRelease({
    timer,
    state,
    replayTtlMs: TTL_MS,
    recheckMs: RECHECK_MS,
    port,
  });
  const bind = (id: string) => {
    state.boundSessionUuid = id;
    state.boundSessionUuidAt = timer.now();
  };
  return { timer, state, log, flags, inFlight, release, bind };
}

describe("AdoptedSessionIdleRelease (#19523)", () => {
  test("retires an adopted binding at its replay deadline", () => {
    const { timer, log, flags, release, bind } = harness();
    bind("X");
    release.sync();
    timer.advanceTime(TTL_MS - 1);
    expect(log).toEqual([]);
    flags.replayExpired = true;
    timer.advanceTime(1);
    expect(log).toEqual(["retire:X"]);
  });

  test("asks a binding the replay policy still keeps again at the recheck cadence", () => {
    const { timer, log, flags, release, bind } = harness();
    bind("X");
    release.sync();
    timer.advanceTime(TTL_MS);
    expect(log).toEqual([]);
    flags.replayExpired = true;
    timer.advanceTime(RECHECK_MS);
    expect(log).toEqual(["retire:X"]);
  });

  test("never arms for a binding this proxy claims or was started with", () => {
    const { timer, state, release, bind } = harness();
    bind("X");
    state.claimableSessions.add("X");
    release.sync();
    expect(timer.getPendingTimeoutCount()).toBe(0);
    state.claimableSessions.delete("X");
    state.initialSessionBindingConfigured = true;
    release.sync();
    expect(timer.getPendingTimeoutCount()).toBe(0);
  });

  test("gives back a session used beside the binding once it idles", () => {
    const { timer, log, inFlight, release, bind } = harness();
    bind("X");
    release.noteUse("Y");
    release.sync();
    inFlight.add("Y");
    timer.advanceTime(TTL_MS);
    expect(log).toEqual([]);
    inFlight.delete("Y");
    timer.advanceTime(RECHECK_MS);
    expect(log).toEqual(["release:Y"]);
    timer.advanceTime(TTL_MS * 3);
    expect(log).toEqual(["release:Y"]);
  });

  test("a binding moved off keeps its last echoed use as its idle clock", () => {
    const { timer, log, release, bind } = harness();
    bind("X");
    release.noteUse("X");
    release.sync();
    timer.advanceTime(TTL_MS / 2);
    bind("Z");
    release.sync();
    timer.advanceTime(TTL_MS / 2);
    expect(log).toEqual(["release:X"]);
  });

  test("forgets a session held, claimed or closed since its use", () => {
    const { timer, state, log, flags, release, bind } = harness();
    bind("X");
    release.noteUse("Y");
    release.noteUse("W");
    release.sync();
    state.otherHeldSessions.set("Y", { claimSent: true, lastUsedAt: timer.now() });
    state.claimableSessions.add("W");
    timer.advanceTime(TTL_MS);
    expect(log).toEqual([]);

    release.noteUse("V");
    release.sync();
    flags.closing = true;
    timer.advanceTime(TTL_MS);
    expect(log).toEqual([]);
  });

  test("cancelAll drops every pending release", () => {
    const { timer, log, release, bind } = harness();
    bind("X");
    release.noteUse("Y");
    release.sync();
    release.cancelAll();
    expect(timer.getPendingTimeoutCount()).toBe(0);
    timer.advanceTime(TTL_MS * 2);
    expect(log).toEqual([]);
  });
});
