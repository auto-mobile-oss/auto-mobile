import type { BootedDevice } from "../../models";
import { ActionableError } from "../../models/ActionableError";
import { SimCtlClient, type SimCtl } from "../../utils/ios-cmdline-tools/SimCtlClient";
import { resolveIosDeviceKind } from "../../utils/ios-cmdline-tools/IosDeviceKind";
import { errorMessage } from "../../utils/describeUnknownError";
import { STATUS_BAR_COMMAND_TIMEOUT_MS, throwOnExecError } from "../utility/StatusBarOverride";
import type { DeviceConditionInjector } from "./DeviceConditionController";
import {
  DEVICE_CONDITION_APPLY,
  statusBarConditionParamsSchema,
  privacyConditionParamsSchema,
  locationConditionParamsSchema,
  type DeviceConditionKey,
} from "./DeviceConditionTypes";
import { OwedResetError } from "./OwedResetError";

/** Existing argv execution seam; tests supply a runner with no host processes. */
export interface IosSimctlConditionRunner extends Pick<SimCtl, "executeCommandArgs"> {}

export interface IosSimctlConditionInjectorDeps {
  simctlFactory?: (device: BootedDevice) => IosSimctlConditionRunner;
}

type SimctlConditionKey = "statusBar" | "privacy" | "location";
interface ConditionCommands {
  apply: string[];
  reset: string[];
}

/** Revalidate at the injector boundary, including callers outside the public tool. */
function commandsFor(
  key: SimctlConditionKey,
  udid: string,
  params?: Record<string, unknown>,
): ConditionCommands {
  switch (key) {
    case "statusBar": {
      const overrides = statusBarConditionParamsSchema().parse(params);
      const apply = ["status_bar", udid, "override"];
      for (const field of [
        "time",
        "batteryLevel",
        "batteryState",
        "wifiBars",
        "cellularBars",
      ] as const) {
        if (overrides[field] !== undefined) {
          apply.push(`--${field}`, String(overrides[field]));
        }
      }
      return { apply, reset: ["status_bar", udid, "clear"] };
    }
    case "privacy": {
      const { service, action, bundleId } = privacyConditionParamsSchema().parse(params);
      return {
        apply: ["privacy", udid, action, service, bundleId],
        reset: ["privacy", udid, "reset", service, bundleId],
      };
    }
    case "location": {
      const { latitude, longitude } = locationConditionParamsSchema().parse(params);
      return {
        apply: ["location", udid, "set", `${latitude},${longitude}`],
        reset: ["location", udid, "clear"],
      };
    }
  }
}

/**
 * Simulator overrides (#14073). Each apply captures its own reset target, so changing the
 * privacy service or app cannot lose the earlier reset. Clean means all reset commands
 * succeeded: simctl has no common readback for privacy and simulated location. Resets clear
 * overrides or reset permission decisions, rather than preserving pre-existing manual state.
 */
export function resolveIosSimctlConditionInjector(
  device: BootedDevice,
  key: DeviceConditionKey,
  deps: IosSimctlConditionInjectorDeps = {},
): DeviceConditionInjector | undefined {
  if (key !== "statusBar" && key !== "privacy" && key !== "location") {
    return undefined;
  }
  if (device.platform === "android") {
    return {
      key,
      apply: () =>
        Promise.reject(
          new ActionableError(
            `unsupported on Android: '${key}' is not implemented yet; the statusBar, privacy and location keys are iOS Simulator only today.`,
          ),
        ),
      isClean: () => Promise.resolve(true),
    };
  }
  if (device.platform !== "ios") {
    return undefined;
  }
  let pending = 0;
  return {
    key,
    async apply(value, signal, params) {
      if (resolveIosDeviceKind({ deviceId: device.deviceId }) !== "simulator") {
        throw new ActionableError(
          `unsupported on physical iOS: '${key}' is iOS Simulator only today.`,
        );
      }
      if (value !== DEVICE_CONDITION_APPLY) {
        throw new ActionableError(`Invalid ${key} value '${value}'; expected an object.`);
      }
      const commands = commandsFor(key, device.deviceId, params);
      signal?.throwIfAborted();
      const runner = (deps.simctlFactory ?? ((target) => new SimCtlClient(target)))(device);
      const run = async (args: string[], runSignal?: AbortSignal): Promise<void> => {
        runSignal?.throwIfAborted();
        throwOnExecError(
          await runner.executeCommandArgs(args, STATUS_BAR_COMMAND_TIMEOUT_MS, runSignal),
          `simctl ${args[0]}`,
        );
      };
      let owed = true;
      pending++;
      const reset = async (resetSignal?: AbortSignal): Promise<void> => {
        if (!owed) {
          return;
        }
        await run(commands.reset, resetSignal);
        owed = false;
        pending--;
      };
      try {
        await run(commands.apply, signal);
      } catch (error) {
        // A failed command may have partially applied; keep cleanup owed for release to retry.
        throw new OwedResetError(`simctl ${key} apply failed: ${errorMessage(error)}`, reset, {
          cause: error,
        });
      }
      return { status: "applied", reset };
    },
    isClean: () => Promise.resolve(pending === 0),
  };
}
