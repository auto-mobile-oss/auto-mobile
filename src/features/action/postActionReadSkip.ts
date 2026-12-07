import type { Platform } from "../../models";
import { logger } from "../../utils/logger";
import type {
  PostActionObservationGate,
  PostActionObservationSkipReason,
} from "../performanceTrace/traceQuietObserve";
import { applySuccessVerdict, asObservedResult } from "./observedInteractionStages";
import type {
  ObservedActionResult,
  ObservedChangeOptions,
  ObservedEnvelope,
} from "./observedInteractionTypes";

/**
 * Unconfirmed iOS text must return before post-action reads consume the response margin or
 * replace its non-retryable result with cancellation.
 */
export function isUnconfirmedIosFailure(
  platform: Platform,
  blockResult: ObservedActionResult,
  options: ObservedChangeOptions,
): boolean {
  return (
    platform === "ios" &&
    blockResult?.success === false &&
    blockResult.retryable === false &&
    !(options.observePartialApplication && blockResult.partialApplication === true)
  );
}

/**
 * Quiet trace observation (#18968) skips the post-action reads unless the caller needs them:
 * display-bound actions settle and validate their panel, and a per-call observer or
 * `requiresPostActionObservation` means the caller reads the result to do its work.
 */
export function postActionSkipReason(
  gate: PostActionObservationGate,
  deviceId: string,
  options: ObservedChangeOptions,
): PostActionObservationSkipReason | undefined {
  if (
    options.requiresPostActionObservation ||
    options.display !== undefined ||
    options.postActionObserveScreen !== undefined
  ) {
    return undefined;
  }
  return gate.skipReason(deviceId);
}

/**
 * The result an interaction returns before any post-action read, so `observation` is absent (see
 * ObservedEnvelope), or `undefined` when the post-action reads run. A skipped read gets no
 * stability wait, observation, screenshot or prediction outcome, and the block's verdict stands.
 */
export function resultBeforePostActionReads<R extends ObservedActionResult>(
  blockResult: R | ObservedActionResult,
  options: ObservedChangeOptions,
  context: {
    platform: Platform;
    deviceId: string;
    skipReason: PostActionObservationSkipReason | undefined;
    annotate: (result: ObservedEnvelope) => void;
  },
): (R & ObservedEnvelope) | undefined {
  if (isUnconfirmedIosFailure(context.platform, blockResult, options)) {
    return asObservedResult<R>(blockResult);
  }
  if (!context.skipReason) {
    return undefined;
  }
  const result: ObservedActionResult & ObservedEnvelope = blockResult;
  applySuccessVerdict(result, null);
  result.observationSkipped = context.skipReason;
  context.annotate(result);
  logger.info(
    `[BaseVisualChange] Skipped post-action observation on ${context.deviceId}: a performance trace is recording`,
  );
  return asObservedResult<R>(result);
}
