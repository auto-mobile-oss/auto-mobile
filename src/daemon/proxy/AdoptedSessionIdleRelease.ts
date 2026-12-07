import { MAX_SETTIMEOUT_DELAY_MS, type Timer } from "../../utils/SystemTimer";
import type { ProxySessionState } from "./ProxySessionState";

/**
 * Proxy operations the idle release shares with routing and the replay-lease policy:
 * - isBoundSessionReplayExpired and retireIdleBinding judge and retire the latest binding, which
 *   gives an adopted binding's ownership back itself (#19492).
 * - releaseConnectionOwnership gives the daemon back this connection's ownership of one session.
 */
export interface AdoptedSessionIdleReleasePort {
  isClosing(): boolean;
  hasSessionCallInFlight(sessionUuid: string): boolean;
  isBoundSessionReplayExpired(): boolean;
  retireIdleBinding(sessionUuid: string): void;
  releaseConnectionOwnership(sessionUuid: string): void;
}

export interface AdoptedSessionIdleReleaseDependencies {
  timer: Timer;
  state: Pick<
    ProxySessionState,
    | "boundSessionUuid"
    | "boundSessionUuidAt"
    | "terminalBoundSession"
    | "initialSessionBindingConfigured"
    | "claimableSessions"
    | "otherHeldSessions"
  >;
  /** The proxy's replay-lease window: how long after its last use a session counts as idle. */
  replayTtlMs: number;
  /** How soon a session kept past its window (a call in flight, the daemon's report) is asked again. */
  recheckMs: number;
  port: AdoptedSessionIdleReleasePort;
}

/**
 * Gives the daemon back this connection's ownership of the sessions it only adopted, once they
 * idle on the proxy's replay-lease clock (#19523). The daemon records this connection as the owner
 * of every session a control call named and used, but the proxy claims and heartbeats only the
 * sessions it minted or was started with, so nothing else ever ends that ownership while the
 * connection stays open: the daemon keeps refusing every other caller, the CLI that minted the
 * session included, until the session's own idle deadline.
 *
 * - The latest binding, when adopted, is retired on time instead of at the client's next call
 *   (the heartbeat keeper never ticks for it); its retirement gives the ownership back.
 * - A session used beside the binding does not move it (#11347), so it is never fenced: its
 *   ownership is given back alone, and a later call naming it is forwarded as any first call is.
 *
 * Each session has one one-shot timer at its last use plus the replay window, re-armed whenever a
 * call ends ({@link sync}). A timer that fires re-checks the session, so a stale timer is harmless.
 */
export class AdoptedSessionIdleRelease {
  /** When the daemon last echoed use of each adopted session other than the latest binding. */
  private readonly lastUsedAt = new Map<string, number>();
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly deps: AdoptedSessionIdleReleaseDependencies) {}

  /** The daemon admitted a call under `sessionUuid` and used it: its idle clock restarts. */
  noteUse(sessionUuid: string): void {
    if (this.isAdopted(sessionUuid)) {
      this.lastUsedAt.set(sessionUuid, this.deps.timer.now());
    }
  }

  /** Re-arm every adopted session's release from its current last use. */
  sync(): void {
    const binding = this.adoptedBindingUuid();
    if (binding !== undefined) {
      this.arm(binding);
    }
    for (const sessionUuid of this.lastUsedAt.keys()) {
      if (!this.isAdopted(sessionUuid)) {
        // Fenced, held or claimed since: its own path ends this connection's ownership.
        this.lastUsedAt.delete(sessionUuid);
        this.cancel(sessionUuid);
      } else if (sessionUuid !== binding) {
        this.arm(sessionUuid);
      }
    }
  }

  cancelAll(): void {
    for (const handle of this.timers.values()) {
      this.deps.timer.clearTimeout(handle);
    }
    this.timers.clear();
    this.lastUsedAt.clear();
  }

  private arm(sessionUuid: string): void {
    // A bound session's idle clock is the binding's replay lease (`boundSessionUuidAt`); the use
    // recorded here takes over once the binding moves on and leaves the session beside it.
    const lastUsedAt =
      sessionUuid === this.adoptedBindingUuid()
        ? this.deps.state.boundSessionUuidAt
        : this.lastUsedAt.get(sessionUuid);
    this.cancel(sessionUuid);
    if (lastUsedAt === undefined || this.deps.port.isClosing()) {
      return;
    }
    const delay = Math.min(
      Math.max(lastUsedAt + this.deps.replayTtlMs - this.deps.timer.now(), this.deps.recheckMs),
      MAX_SETTIMEOUT_DELAY_MS,
    );
    const handle = this.deps.timer.setTimeout(() => this.expire(sessionUuid), delay);
    // A pending idle check must not keep the proxy process alive on its own.
    handle.unref?.();
    this.timers.set(sessionUuid, handle);
  }

  private cancel(sessionUuid: string): void {
    const handle = this.timers.get(sessionUuid);
    if (handle !== undefined) {
      this.deps.timer.clearTimeout(handle);
      this.timers.delete(sessionUuid);
    }
  }

  private expire(sessionUuid: string): void {
    this.timers.delete(sessionUuid);
    if (this.deps.port.isClosing()) {
      return;
    }
    if (sessionUuid === this.adoptedBindingUuid()) {
      this.expireBinding(sessionUuid);
      return;
    }
    const lastUsedAt = this.lastUsedAt.get(sessionUuid);
    if (lastUsedAt === undefined || !this.isAdopted(sessionUuid)) {
      // Bound, fenced, held or claimed since: its own path ends this connection's ownership.
      this.lastUsedAt.delete(sessionUuid);
      return;
    }
    if (
      this.deps.port.hasSessionCallInFlight(sessionUuid) ||
      this.deps.timer.now() - lastUsedAt < this.deps.replayTtlMs
    ) {
      this.arm(sessionUuid);
      return;
    }
    this.lastUsedAt.delete(sessionUuid);
    this.deps.port.releaseConnectionOwnership(sessionUuid);
  }

  private expireBinding(sessionUuid: string): void {
    if (this.deps.port.isBoundSessionReplayExpired()) {
      this.lastUsedAt.delete(sessionUuid);
      this.deps.port.retireIdleBinding(sessionUuid);
      return;
    }
    this.arm(sessionUuid);
  }

  /**
   * Whether this proxy only adopted `sessionUuid`: it neither claims it (minted here or declared at
   * startup), nor holds it, nor is it the fenced binding, whose fence already decided its end.
   */
  private isAdopted(sessionUuid: string): boolean {
    const { state } = this.deps;
    return (
      !state.claimableSessions.has(sessionUuid) &&
      !state.otherHeldSessions.has(sessionUuid) &&
      state.terminalBoundSession?.sessionUuid !== sessionUuid &&
      !(sessionUuid === state.boundSessionUuid && state.initialSessionBindingConfigured)
    );
  }

  /** The latest binding when it is live and this proxy only adopted it. */
  private adoptedBindingUuid(): string | undefined {
    const sessionUuid = this.deps.state.boundSessionUuid;
    return sessionUuid !== undefined &&
      !this.deps.state.terminalBoundSession &&
      this.isAdopted(sessionUuid)
      ? sessionUuid
      : undefined;
  }
}
