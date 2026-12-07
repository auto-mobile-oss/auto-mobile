import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  DaemonBoundSessionExpiredError,
  DaemonConnectionSessionReleasedError,
  DaemonMcpProxy,
} from "../../src/daemon/daemonMcpProxy";
import { noActiveDeviceSessionResult } from "../../src/server/proxyServer";
import { DaemonClient } from "../../src/daemon/client/client";
import {
  DAEMON_BOUND_SESSION_REPLAY_TTL_MS,
  DAEMON_VERSION,
} from "../../src/daemon/wire/constants";
import { withRoutedSessionMeta } from "../../src/daemon/routedSessionMeta";
import { FakeDaemonManager } from "../fakes/FakeDaemonManager";
import { FakeDaemonClient } from "../fakes/FakeDaemonClient";
import { FakeIdGenerator } from "../fakes/FakeIdGenerator";
import { FakeTimer } from "../fakes/FakeTimer";
import { logger } from "../../src/utils/logger";
import { drainMicrotasks } from "../helpers/fakeTimerStepping";

// #10823: the daemon, not the proxy, decides when a session is idle. The proxy's own idle clock
// reads ITS environment and credits calls by the serial it recorded, so either could disagree with
// the daemon and make the proxy stop heartbeating a session the daemon still considered in use.

const INTERVAL_MS = 2_000;
const PROXY_WINDOW_MS = DAEMON_BOUND_SESSION_REPLAY_TTL_MS;
const LONG_DAEMON_WINDOW_MS = PROXY_WINDOW_MS * 5;
const SESSION = "android-session";
const OTHER_SESSION = "cli-session";

function deviceStartResult(): { content: Array<{ type: string; text: string }> } {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          platform: "android",
          runtime: { deviceId: "emulator-5554", session: { sessionUuid: SESSION } },
        }),
      },
    ],
  };
}

describe("#10823: the daemon is authoritative for idle release", () => {
  let timer: FakeTimer;
  let client: FakeDaemonClient;
  let proxy: DaemonMcpProxy;
  /** What the fake daemon's heartbeat ack says; empty models a daemon that reports nothing. */
  let daemonMethodResults: Map<string, unknown>;
  let daemonReportsIdleRelease: boolean;
  /** The daemon's own idle window; its acks report the instant this long after the last call. */
  let daemonWindowMs: number;
  /** Heartbeats sent before this time are never answered (an ack gap). */
  let heartbeatGapUntil: number;
  let isAvailableSpy: ReturnType<typeof spyOn>;
  let warnSpy: ReturnType<typeof spyOn>;
  let infoSpy: ReturnType<typeof spyOn>;

  const advance = (ms: number): Promise<void> =>
    timer.advanceTimeAsync(ms, () => drainMicrotasks(32));

  function heartbeatCount(): number {
    return client.callDaemonMethodCalls.filter((call) => call.method === "daemon/heartbeat").length;
  }

  /** The daemon's idle window restarts at the end of every tool call. */
  function daemonSawToolCall(): void {
    if (daemonReportsIdleRelease) {
      daemonMethodResults.set("daemon/heartbeat", {
        sessionId: SESSION,
        idleReleaseAt: timer.now() + daemonWindowMs,
      });
    }
  }

  beforeEach(() => {
    timer = new FakeTimer();
    daemonMethodResults = new Map();
    daemonReportsIdleRelease = true;
    daemonWindowMs = LONG_DAEMON_WINDOW_MS;
    heartbeatGapUntil = 0;
    client = new FakeDaemonClient({
      daemonMethodResults,
      onCallDaemonMethod: (method) =>
        method === "daemon/heartbeat" && timer.now() < heartbeatGapUntil
          ? new Promise(() => {})
          : undefined,
      toolResultFor: (name, params) => {
        daemonSawToolCall();
        return name === "getAndroid"
          ? deviceStartResult()
          : name === "getApple"
            ? {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      platform: "ios",
                      runtime: { deviceId: "SIM-1", session: { sessionUuid: "ios-session" } },
                    }),
                  },
                ],
              }
            : name === "pressButton"
              ? withRoutedSessionMeta(
                  { content: [{ type: "text", text: "ok" }] },
                  typeof params.sessionUuid === "string" ? params.sessionUuid : SESSION,
                )
              : undefined;
      },
    });
    isAvailableSpy = spyOn(DaemonClient, "isAvailable").mockResolvedValue(true);
    warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    infoSpy = spyOn(logger, "info").mockImplementation(() => {});
    const daemonManager = new FakeDaemonManager();
    daemonManager.statusResult = { ...daemonManager.statusResult, version: DAEMON_VERSION };
    proxy = new DaemonMcpProxy({
      clientFactory: () => client,
      daemonManager,
      autoStartDaemon: false,
      timer,
      idGenerator: new FakeIdGenerator(),
      heartbeatTimeoutMs: 4_000,
      heartbeatIntervalMs: INTERVAL_MS,
    });
  });

  afterEach(async () => {
    await proxy.close();
    isAvailableSpy.mockRestore();
    warnSpy.mockRestore();
    infoSpy.mockRestore();
  });

  test("proxy-only idle retirement is idle until the daemon replaces its reason", async () => {
    daemonReportsIdleRelease = false;
    await proxy.callTool("getAndroid", {});
    await advance(PROXY_WINDOW_MS + INTERVAL_MS * 2);
    const refused = async () => {
      const error = await proxy
        .callTool("pressButton", { button: "back" })
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(DaemonConnectionSessionReleasedError);
      const content = noActiveDeviceSessionResult(error as DaemonConnectionSessionReleasedError)
        .content[0];
      if (content.type !== "text") {
        throw new Error("Expected refusal text");
      }
      return JSON.parse(content.text).error;
    };
    const local = await refused();
    expect(local.reason).toBe("replay-lease-expired");
    expect(local.idle).toBe(true);
    expect(Object.keys(local)[Object.keys(local).indexOf("reason") + 1]).toBe("idle");
    client.emitNotification("notifications/session/released", SESSION, "heartbeat-timeout");
    const authoritative = await refused();
    expect(authoritative.reason).toBe("heartbeat-timeout");
    expect("idle" in authoritative).toBe(false);
  });

  // #19492: the daemon still counts this connection as the owner of a session the proxy fenced on
  // its own clock, and refuses the CLI that minted it as foreign until the CLI idle deadline.
  test("a proxy-only fence of an adopted session gives its ownership back to the daemon", async () => {
    daemonReportsIdleRelease = false;
    const releases = () =>
      client.callDaemonMethodCalls.filter(
        (call) => call.method === "daemon/releaseConnectionOwnership",
      );
    await proxy.callTool("pressButton", { sessionUuid: SESSION, button: "back" });
    await advance(PROXY_WINDOW_MS - INTERVAL_MS);
    expect(releases()).toEqual([]);

    await advance(INTERVAL_MS * 3);
    const error = await proxy
      .callTool("pressButton", { sessionUuid: SESSION, button: "back" })
      .catch((error: unknown) => error);
    await drainMicrotasks(32);

    expect(error).toBeInstanceOf(DaemonBoundSessionExpiredError);
    expect((error as DaemonBoundSessionExpiredError).reason).toBe("replay-lease-expired");
    expect(releases().map((call) => call.params)).toEqual([{ sessionId: SESSION }]);
    // A later acquisition does not list it as owned, so the daemon cannot restore the ownership.
    await proxy.callTool("getApple", {});
    await proxy.callTool("getApple", {});
    const ownedLists = client.callToolCalls
      .filter((call) => call.toolName === "getApple")
      .map((call) => call.params.__autoMobileOwnedSessionUuids ?? []);
    expect(ownedLists.flat()).not.toContain(SESSION);
  });

  // #19523: the keeper never ticks for an adopted binding, so the release must not wait for the
  // client's next call: an agent that simply stops calling would leave this connection owning it.
  const ownershipReleases = () =>
    client.callDaemonMethodCalls
      .filter((call) => call.method === "daemon/releaseConnectionOwnership")
      .map((call) => call.params);

  test("an adopted session gives its ownership back once idle, without another call", async () => {
    daemonReportsIdleRelease = false;
    await proxy.callTool("pressButton", { sessionUuid: SESSION, button: "back" });
    await advance(PROXY_WINDOW_MS - INTERVAL_MS);
    expect(ownershipReleases()).toEqual([]);

    await advance(PROXY_WINDOW_MS * 10);

    expect(ownershipReleases()).toEqual([{ sessionId: SESSION }]);
  });

  test("a call crediting an adopted session moves its idle release", async () => {
    daemonReportsIdleRelease = false;
    await proxy.callTool("pressButton", { sessionUuid: SESSION, button: "back" });
    await advance(PROXY_WINDOW_MS / 2);
    await proxy.callTool("pressButton", { sessionUuid: SESSION, button: "back" });
    await advance(PROXY_WINDOW_MS / 2 + INTERVAL_MS);
    expect(ownershipReleases()).toEqual([]);

    await advance(PROXY_WINDOW_MS / 2);
    expect(ownershipReleases()).toEqual([{ sessionId: SESSION }]);
  });

  // #19523: a session named beside the binding does not move it, yet the daemon records this
  // connection as its owner too; only the binding was ever given back.
  test("a session named beside an adopted binding gives its ownership back once idle", async () => {
    daemonReportsIdleRelease = false;
    await proxy.callTool("pressButton", { sessionUuid: SESSION, button: "back" });
    await proxy.callTool("pressButton", { sessionUuid: OTHER_SESSION, button: "back" });
    // The agent keeps driving the binding only.
    for (let elapsed = 0; elapsed < PROXY_WINDOW_MS * 3; elapsed += PROXY_WINDOW_MS / 2) {
      await advance(PROXY_WINDOW_MS / 2);
      await proxy.callTool("pressButton", { sessionUuid: SESSION, button: "back" });
    }

    expect(ownershipReleases()).toEqual([{ sessionId: OTHER_SESSION }]);
  });

  test("a session named beside a minted binding gives its ownership back once idle", async () => {
    await proxy.callTool("getAndroid", {});
    await proxy.callTool("pressButton", { sessionUuid: OTHER_SESSION, button: "back" });
    await advance(PROXY_WINDOW_MS - INTERVAL_MS);
    expect(ownershipReleases()).toEqual([]);

    await advance(INTERVAL_MS * 3);

    expect(ownershipReleases()).toEqual([{ sessionId: OTHER_SESSION }]);
    // The minted binding the daemon still reports in use keeps its keeper.
    const before = heartbeatCount();
    await advance(INTERVAL_MS * 3);
    expect(heartbeatCount()).toBeGreaterThan(before);
  });

  // #19523: the fence is the idle binding's alone. A live session the call names is not refused
  // with the fenced session's replay-lease-expired idle refusal; the daemon decides whether this
  // connection may use it.
  test("a fenced adopted binding does not refuse a call naming another session", async () => {
    daemonReportsIdleRelease = false;
    await proxy.callTool("pressButton", { sessionUuid: SESSION, button: "back" });
    await advance(PROXY_WINDOW_MS + INTERVAL_MS * 2);

    await proxy.callTool("pressButton", { sessionUuid: OTHER_SESSION, button: "back" });

    expect(client.callToolCalls.at(-1)).toMatchObject({
      toolName: "pressButton",
      params: { sessionUuid: OTHER_SESSION },
    });
    // The fenced binding still refuses a call naming it.
    const error = await proxy
      .callTool("pressButton", { sessionUuid: SESSION, button: "back" })
      .catch((error: unknown) => error);
    expect((error as DaemonBoundSessionExpiredError).reason).toBe("replay-lease-expired");
  });

  test("a session named beside the binding keeps its ownership while it is used", async () => {
    await proxy.callTool("getAndroid", {});
    for (let elapsed = 0; elapsed < PROXY_WINDOW_MS * 3; elapsed += PROXY_WINDOW_MS / 2) {
      await proxy.callTool("pressButton", { sessionUuid: OTHER_SESSION, button: "back" });
      await advance(PROXY_WINDOW_MS / 2);
    }

    expect(ownershipReleases()).toEqual([]);
  });

  test("a proxy-only fence of a session this proxy minted sends no ownership release", async () => {
    daemonReportsIdleRelease = false;
    await proxy.callTool("getAndroid", {});
    await advance(PROXY_WINDOW_MS + INTERVAL_MS * 3);
    await expect(proxy.callTool("observe", {})).rejects.toThrow(/Call getAndroid or getApple/);
    await drainMicrotasks(32);

    expect(
      client.callDaemonMethodCalls.some(
        (call) => call.method === "daemon/releaseConnectionOwnership",
      ),
    ).toBe(false);
  });

  test("a daemon-confirmed idle fence of a minted session sends no ownership release", async () => {
    daemonWindowMs = PROXY_WINDOW_MS;
    await proxy.callTool("getAndroid", {});
    await advance(PROXY_WINDOW_MS + INTERVAL_MS * 2);
    const error = await proxy
      .callTool("pressButton", { sessionUuid: SESSION, button: "back" })
      .catch((error: unknown) => error);
    await drainMicrotasks(32);

    expect((error as DaemonBoundSessionExpiredError).reason).toBe("cleanup-expired");
    expect(
      client.callDaemonMethodCalls.some(
        (call) => call.method === "daemon/releaseConnectionOwnership",
      ),
    ).toBe(false);
  });

  test.each(["bound", "held"])(
    "an explicit null idle deadline keeps the %s session past the proxy window",
    async (binding) => {
      daemonReportsIdleRelease = false;
      await proxy.callTool("getAndroid", {});
      daemonMethodResults.set("daemon/heartbeat", { sessionId: SESSION, idleReleaseAt: null });
      if (binding === "held") {
        await proxy.callTool("getApple", {});
      }
      await advance(PROXY_WINDOW_MS * 3);
      await proxy.callTool("observe", { sessionUuid: SESSION });
      const before = heartbeatCount();
      await advance(INTERVAL_MS * 3);
      expect(heartbeatCount()).toBeGreaterThan(before);
    },
  );

  test("a daemon window longer than the proxy's keeps the session through a pause past the proxy's window", async () => {
    await proxy.callTool("getAndroid", {});
    await advance(PROXY_WINDOW_MS + PROXY_WINDOW_MS / 2);

    await proxy.callTool("observe", {});
    expect(client.callToolCalls.at(-1)).toMatchObject({
      toolName: "observe",
      params: { sessionUuid: SESSION },
    });
    const before = heartbeatCount();
    await advance(INTERVAL_MS * 3);
    expect(heartbeatCount()).toBeGreaterThan(before);
  });

  test("the proxy retires the session once the daemon's own deadline passes", async () => {
    await proxy.callTool("getAndroid", {});
    await advance(daemonWindowMs + INTERVAL_MS * 3);
    await expect(proxy.callTool("observe", {})).rejects.toThrow(/Call getAndroid or getApple/);
    const afterWindow = heartbeatCount();
    await advance(INTERVAL_MS * 10);
    expect(heartbeatCount()).toBe(afterWindow);
  });

  // #10972 P7d: one unanswered heartbeat does not hand idleness back to the proxy's window.
  test("an ack gap past the proxy's window keeps the session the daemon still reports in use", async () => {
    await proxy.callTool("getAndroid", {});
    await advance(PROXY_WINDOW_MS + 30_000);
    // 2:30 into the pause the daemon stops acknowledging heartbeats for 5 s.
    heartbeatGapUntil = timer.now() + 5_000;
    await advance(10_000);

    await proxy.callTool("observe", {});
    expect(client.callToolCalls.at(-1)).toMatchObject({
      toolName: "observe",
      params: { sessionUuid: SESSION },
    });
    const before = heartbeatCount();
    await advance(INTERVAL_MS * 3);
    expect(heartbeatCount()).toBeGreaterThan(before);
  });

  // #10972 P7e: the same for a held session, which the keeper evicts on the local window.
  test("an ack gap does not evict a held session the daemon still reports in use", async () => {
    await proxy.callTool("getAndroid", {});
    await proxy.callTool("getApple", {});
    // Android is held behind the iOS binding; the agent keeps driving iOS only.
    for (let elapsed = 0; elapsed < PROXY_WINDOW_MS + 30_000; elapsed += 30_000) {
      await advance(30_000);
      await proxy.callTool("observe", { sessionUuid: "ios-session" });
    }
    heartbeatGapUntil = timer.now() + 8_000;
    await advance(12_000);

    const heartbeatsFor = (sessionUuid: string) =>
      client.callDaemonMethodCalls.filter(
        (call) => call.method === "daemon/heartbeat" && call.params.sessionId === sessionUuid,
      ).length;
    const before = heartbeatsFor(SESSION);
    await advance(INTERVAL_MS * 3);
    expect(heartbeatsFor(SESSION)).toBeGreaterThan(before);
  });

  // #10972 #1: the instant the last ack reported has passed, but that ack predates it; a call the
  // proxy did not see (inside the daemon's grace) may have moved it. Only a fresh ack can tell.
  test("a reported instant that passed after its ack is re-asked, not acted on", async () => {
    daemonWindowMs = PROXY_WINDOW_MS;
    await proxy.callTool("getAndroid", {});
    const reportedRelease = timer.now() + PROXY_WINDOW_MS;
    await advance(PROXY_WINDOW_MS - 500);
    // Use the proxy never credited (another client's input on this session) moves the instant.
    daemonMethodResults.set("daemon/heartbeat", {
      sessionId: SESSION,
      idleReleaseAt: timer.now() + PROXY_WINDOW_MS,
    });
    await advance(reportedRelease - timer.now() + INTERVAL_MS * 2);

    await proxy.callTool("observe", {});
    expect(client.callToolCalls.at(-1)).toMatchObject({
      toolName: "observe",
      params: { sessionUuid: SESSION },
    });
  });

  test("a daemon that reports nothing leaves the proxy's own window as the fallback", async () => {
    daemonReportsIdleRelease = false;
    await proxy.callTool("getAndroid", {});
    await advance(PROXY_WINDOW_MS + INTERVAL_MS * 3);
    await expect(proxy.callTool("observe", {})).rejects.toThrow(/Call getAndroid or getApple/);
  });

  test("a serial the proxy never recorded credits the session the daemon routed it to (#10974)", async () => {
    // The daemon kept the session when the same device came back on emulator-5560; its selector
    // matches the new identity, but the proxy only ever saw emulator-5554. The daemon echoes the
    // session it routed the call to, and the proxy credits that.
    daemonReportsIdleRelease = false;
    await proxy.callTool("getAndroid", {});
    for (let elapsed = 0; elapsed < PROXY_WINDOW_MS * 5; elapsed += 60_000) {
      await advance(60_000);
      await proxy.callTool("pressButton", { deviceId: "emulator-5560", button: "back" });
    }
    expect(client.callToolCalls.at(-1)).toMatchObject({
      toolName: "pressButton",
      params: { deviceId: "emulator-5560" },
    });
    const before = heartbeatCount();
    await advance(INTERVAL_MS * 3);
    expect(heartbeatCount()).toBeGreaterThan(before);
  });
  test.each([false, true])(
    "daemon-confirmed idle retirement reports cleanup-expired (named=%p)",
    async (named) => {
      daemonWindowMs = PROXY_WINDOW_MS;
      await proxy.callTool("getAndroid", {});
      await advance(PROXY_WINDOW_MS + INTERVAL_MS * 2);
      const error = await proxy
        .callTool(
          "pressButton",
          named ? { sessionUuid: SESSION, button: "back" } : { button: "back" },
        )
        .catch((error: unknown) => error);
      if (named) {
        expect(error).toBeInstanceOf(DaemonBoundSessionExpiredError);
        expect((error as DaemonBoundSessionExpiredError).reason).toBe("cleanup-expired");
      } else {
        expect(error).toBeInstanceOf(DaemonConnectionSessionReleasedError);
        expect((error as DaemonConnectionSessionReleasedError).reason).toBe("cleanup-expired");
        const content = noActiveDeviceSessionResult(error as DaemonConnectionSessionReleasedError)
          .content[0];
        if (content.type !== "text") {
          throw new Error("Expected refusal text");
        }
        const fields = JSON.parse(content.text).error;
        expect(fields.reason).toBe("cleanup-expired");
        expect(fields.idle).toBe(true);
        expect(Object.keys(fields)[Object.keys(fields).indexOf("reason") + 1]).toBe("idle");
      }
    },
  );
});
