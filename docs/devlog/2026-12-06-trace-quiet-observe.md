# Quiet observation while a performance trace records

- Kind: decision
- Date: 2026-12-06
- Source: #18968 (part of #18963)
- Shaped: [Interaction Loop](../how-it-works/mcp/interaction-loop.md)

## Context

While `performanceTrace` records, every interaction still waits for the UI to settle and reads
the screen afterwards. That work runs on the profiled device and inflates the timings the trace
measures. Nothing told the caller that network capture, video recording or debug logging were also
loading the device.

## Options

- Where the switch lives: an environment variable only, a feature flag only, or a feature flag
  with an environment override.
- What an interaction skips: only the observation, or the stability wait and the observation.
- How the verdict behaves without a post-action read: keep the action's own verdict, or report it
  as unknown.

## Decision

- A `trace-quiet-observe` feature flag, default off, with `AUTOMOBILE_TRACE_QUIET_OBSERVE`
  overriding it when set. This follows the settled screenshot mode, so the switch can be flipped
  at runtime and pinned for a profiling run.
- With the flag on and a trace recording or starting on the device, an interaction skips the
  stability wait, the observation, its screenshot and the prediction outcome. The decision is made
  once, before the action dispatches.
- The action's own verdict stands: no "No visual change observed" without a read. The result
  carries `observationSkipped: "performanceTrace"`.
- Callers that read the post-action observation to do their work keep it: `lookFor` scroll
  searches, display-bound actions and actions with their own per-call observer.
- The `start` result lists `overheadSources` (`networkCapture`, `videoRecording`,
  `debugLogging`) only when the flag is on, so flag-off results are unchanged.

## Consequences

- The action path asks a small trace-recording probe that the daemon's trace manager registers
  when it is built, so actions do not load the recorder dependencies.
- An action whose follow-up steps refine the post-action observation (the tap effect check, the
  launch package check) skips them too, because they run only on an observation.
- Network capture is a host-wide switch, so it is listed whichever device the trace is on.
