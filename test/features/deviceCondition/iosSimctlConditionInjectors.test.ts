import { describe, expect, test } from "bun:test";
import type { BootedDevice, ExecResult } from "../../../src/models";
import { DeviceConditionController } from "../../../src/features/deviceCondition/DeviceConditionController";
import {
  createDefaultInjectorResolver,
  DeviceConditionRegistry,
} from "../../../src/features/deviceCondition/DeviceConditionRegistry";
import {
  resolveIosSimctlConditionInjector,
  type IosSimctlConditionRunner,
} from "../../../src/features/deviceCondition/iosSimctlConditionInjectors";
import type { DeviceConditionKey } from "../../../src/features/deviceCondition/DeviceConditionTypes";
import { FakeTimer } from "../../fakes/FakeTimer";

const ios: BootedDevice = {
  name: "iPhone",
  platform: "ios",
  deviceId: "11111111-2222-3333-4444-555555555555",
};
const android: BootedDevice = { name: "emu", platform: "android", deviceId: "emulator-5554" };
class FakeSimctlRunner implements IosSimctlConditionRunner {
  calls: string[][] = [];
  signals: (AbortSignal | undefined)[] = [];
  error?: string;
  async executeCommandArgs(
    args: string[],
    _timeout?: number,
    signal?: AbortSignal,
  ): Promise<ExecResult> {
    this.calls.push([...args]);
    this.signals.push(signal);
    return {
      stdout: "",
      stderr: "",
      error: this.error,
      toString: () => "",
      trim: () => "",
      includes: () => false,
    };
  }
}
const cases = [
  {
    key: "statusBar",
    params: {
      time: "9:41",
      batteryLevel: 0,
      batteryState: "charged",
      wifiBars: 0,
      cellularBars: 4,
    },
    apply: [
      "status_bar",
      ios.deviceId,
      "override",
      "--time",
      "9:41",
      "--batteryLevel",
      "0",
      "--batteryState",
      "charged",
      "--wifiBars",
      "0",
      "--cellularBars",
      "4",
    ],
    reset: ["status_bar", ios.deviceId, "clear"],
  },
  {
    key: "privacy",
    params: { service: "microphone", action: "grant", bundleId: "com.example.app" },
    apply: ["privacy", ios.deviceId, "grant", "microphone", "com.example.app"],
    reset: ["privacy", ios.deviceId, "reset", "microphone", "com.example.app"],
  },
  {
    key: "location",
    params: { latitude: -12.5, longitude: 0 },
    apply: ["location", ios.deviceId, "set", "-12.5,0"],
    reset: ["location", ios.deviceId, "clear"],
  },
] satisfies {
  key: DeviceConditionKey;
  params: Record<string, unknown>;
  apply: string[];
  reset: string[];
}[];

for (const fixture of cases) {
  describe(fixture.key, () => {
    test("resolver sends exact apply and idempotent reset argv, forwarding cancellation", async () => {
      const runner = new FakeSimctlRunner();
      const injector = resolveIosSimctlConditionInjector(ios, fixture.key, {
        simctlFactory: () => runner,
      });
      expect(injector).toBeDefined();
      const signal = new AbortController().signal;
      const result = await injector!.apply("apply", signal, fixture.params);
      expect(result.status).toBe("applied");
      expect(await injector!.isClean()).toBe(false);
      expect(runner.calls).toEqual([fixture.apply]);
      await result.reset!(signal);
      await result.reset!(signal);
      expect(runner.calls).toEqual([fixture.apply, fixture.reset]);
      expect(runner.signals).toEqual([signal, signal]);
      expect(await injector!.isClean()).toBe(true);
    });

    for (const cleanup of ["unset", "reset", "release", "expiry"] as const) {
      test(`default resolver reverts on ${cleanup}`, async () => {
        const runner = new FakeSimctlRunner();
        const timer = new FakeTimer();
        const registry = new DeviceConditionRegistry(
          createDefaultInjectorResolver({ simctlFactory: () => runner }),
          timer,
        );
        const owner = { device: ios, deviceId: ios.deviceId, sessionUuid: "s" };
        const result = await registry.apply(owner, {
          [fixture.key]: fixture.params,
          expiresInSeconds: 1,
        });
        expect(result.success).toBe(true);
        if (cleanup === "unset") {
          expect((await registry.apply(owner, { [fixture.key]: "unset" })).changes[0].status).toBe(
            "cleared",
          );
        } else if (cleanup === "reset") {
          expect((await registry.apply(owner, { reset: true })).restore?.verifiedClean).toBe(true);
        } else if (cleanup === "release") {
          expect(await registry.restoreSession("s")).toEqual([true]);
        } else {
          timer.advanceTime(1000);
          for (let i = 0; i < 50; i++) {
            await Promise.resolve();
          }
        }
        expect(runner.calls).toEqual([fixture.apply, fixture.reset]);
        expect(registry.hasActiveConditions(owner)).toBe(false);
      });
    }

    test("Android reports the key and Simulator-only availability without running simctl", async () => {
      const runner = new FakeSimctlRunner();
      const resolve = createDefaultInjectorResolver({ simctlFactory: () => runner });
      const controller = new DeviceConditionController(
        (key) => resolve({ device: android, deviceId: android.deviceId }, key),
        { warn: () => {} },
      );
      const result = await controller.apply({ [fixture.key]: fixture.params });
      expect(result.success).toBe(false);
      expect(result.changes[0].status).toBe("unsupported");
      expect(result.changes[0].detail).toContain(`'${fixture.key}'`);
      expect(result.changes[0].detail).toContain("iOS Simulator only today");
      expect(result.active).toEqual([]);
      expect(runner.calls).toEqual([]);
    });

    test("a failed cleanup stays owed and retries", async () => {
      const runner = new FakeSimctlRunner();
      const controller = new DeviceConditionController(
        (key) => resolveIosSimctlConditionInjector(ios, key, { simctlFactory: () => runner }),
        { warn: () => {} },
      );
      await controller.apply({ [fixture.key]: fixture.params });
      runner.error = "fake failure";
      expect((await controller.restore()).verifiedClean).toBe(false);
      expect(controller.activeKeys()).toEqual([fixture.key]);
      runner.error = undefined;
      expect((await controller.restore()).verifiedClean).toBe(true);
      expect(runner.calls).toEqual([fixture.apply, fixture.reset, fixture.reset]);
    });
  });
}

test("unrelated keys fall through", () => {
  expect(resolveIosSimctlConditionInjector(ios, "rootState")).toBeUndefined();
  expect(resolveIosSimctlConditionInjector(android, "faults.lowPower")).toBeUndefined();
});

test("privacy revoke uses revoke and resets the matching target", async () => {
  const runner = new FakeSimctlRunner();
  const injector = resolveIosSimctlConditionInjector(ios, "privacy", {
    simctlFactory: () => runner,
  })!;
  const result = await injector.apply("apply", undefined, {
    service: "photos-add",
    action: "revoke",
    bundleId: "com.other-app",
  });
  await result.reset!();
  expect(runner.calls).toEqual([
    ["privacy", ios.deviceId, "revoke", "photos-add", "com.other-app"],
    ["privacy", ios.deviceId, "reset", "photos-add", "com.other-app"],
  ]);
});

test("multiple privacy targets keep their own resets in reverse application order", async () => {
  const runner = new FakeSimctlRunner();
  const resolve = createDefaultInjectorResolver({ simctlFactory: () => runner });
  const controller = new DeviceConditionController((key) =>
    resolve({ device: ios, deviceId: ios.deviceId }, key),
  );
  await controller.apply({
    privacy: { service: "microphone", action: "grant", bundleId: "com.first" },
  });
  await controller.apply({
    privacy: { service: "photos", action: "revoke", bundleId: "com.second" },
  });
  expect((await controller.restore()).verifiedClean).toBe(true);
  expect(runner.calls.slice(2)).toEqual([
    ["privacy", ios.deviceId, "reset", "photos", "com.second"],
    ["privacy", ios.deviceId, "reset", "microphone", "com.first"],
  ]);
});

test("statusBar only emits supplied fields", async () => {
  const runner = new FakeSimctlRunner();
  const injector = resolveIosSimctlConditionInjector(ios, "statusBar", {
    simctlFactory: () => runner,
  })!;
  await injector.apply("apply", undefined, { time: "12:00" });
  expect(runner.calls).toEqual([["status_bar", ios.deviceId, "override", "--time", "12:00"]]);
});

for (const fixture of cases) {
  test(`${fixture.key} revalidates params before creating a runner`, async () => {
    let created = 0;
    const injector = resolveIosSimctlConditionInjector(ios, fixture.key, {
      simctlFactory: () => {
        created++;
        return new FakeSimctlRunner();
      },
    })!;
    await expect(injector.apply("apply", undefined, {})).rejects.toThrow();
    await expect(injector.apply("on", undefined, fixture.params)).rejects.toThrow(
      "expected an object",
    );
    const cancellation = new AbortController();
    cancellation.abort(new Error("cancelled"));
    await expect(injector.apply("apply", cancellation.signal, fixture.params)).rejects.toThrow(
      "cancelled",
    );
    expect(created).toBe(0);
    expect(await injector.isClean()).toBe(true);
  });

  test(`${fixture.key} keeps a reset after an apply error`, async () => {
    const runner = new FakeSimctlRunner();
    runner.error = "fake partial apply";
    const controller = new DeviceConditionController(
      (key) => resolveIosSimctlConditionInjector(ios, key, { simctlFactory: () => runner }),
      { warn: () => {} },
    );
    expect((await controller.apply({ [fixture.key]: fixture.params })).success).toBe(false);
    expect(controller.activeKeys()).toEqual([fixture.key]);
    runner.error = undefined;
    expect((await controller.restore()).verifiedClean).toBe(true);
    expect(runner.calls).toEqual([fixture.apply, fixture.reset]);
  });

  test(`${fixture.key} refuses physical iOS without creating a runner`, async () => {
    let created = 0;
    const injector = resolveIosSimctlConditionInjector(
      { ...ios, deviceId: "00008110-000123456789ABCD" },
      fixture.key,
      {
        simctlFactory: () => {
          created++;
          return new FakeSimctlRunner();
        },
      },
    )!;
    await expect(injector.apply("apply", undefined, fixture.params)).rejects.toThrow(
      "unsupported on physical iOS",
    );
    expect(created).toBe(0);
  });
}

test("default resolver keeps the neighbouring iOS root refusal unchanged", async () => {
  const resolve = createDefaultInjectorResolver();
  const controller = new DeviceConditionController(
    (key) => resolve({ device: ios, deviceId: ios.deviceId }, key),
    { warn: () => {} },
  );
  const result = await controller.apply({ rootState: "rooted-detectable" });
  expect(result.changes[0]).toMatchObject({ key: "rootState", status: "unsupported" });
  expect(result.changes[0].detail).toBe(
    "unsupported on iOS Simulator: 'rootState' needs a bootloader, verified boot or a jailbroken device, and the simulator is a simulated runtime with none of them. Use real jailbroken hardware, or an Android emulator fixture.",
  );
  expect(result.active).toEqual([]);
});
