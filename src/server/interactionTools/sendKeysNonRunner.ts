import { tvosSendKeys } from "../../features/tvos/TvosActions";
import { watchSendKeys } from "../../features/watch/WatchActions";
import type { BootedDevice } from "../../models";
import { createStructuredToolResponse } from "../../utils/toolUtils";
import type { SendKeysArgs } from "../interactionToolTypes";

export async function nonRunnerSendKeysResponse(
  device: BootedDevice,
  args: SendKeysArgs,
  signal?: AbortSignal,
) {
  if (device.platform === "tvos") {
    const result = await tvosSendKeys(device.deviceId, args.commands, args.selector, {
      ...args,
      signal,
    });
    const response = createStructuredToolResponse({
      message: result.success
        ? `Executed ${result.completedCommands} sendKeys command(s)`
        : `sendKeys stopped at command ${result.failedIndex}: ${result.error}`,
      ...result,
    });
    return result.success ? response : { ...response, isError: true };
  }
  if (device.platform === "watchos") {
    const result = await watchSendKeys(device.deviceId, args.commands, args.selector, {
      container: args.container,
      selectionStrategy: args.selectionStrategy,
      layer: args.layer,
      display: args.display,
      signal,
    });
    const response = createStructuredToolResponse({
      message: result.success
        ? `Executed ${result.completedCommands} sendKeys command(s)`
        : `sendKeys stopped at command ${result.failedIndex}: ${result.error}`,
      ...result,
    });
    return result.success ? response : { ...response, isError: true };
  }
  return undefined;
}
