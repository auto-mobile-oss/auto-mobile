import { describe, expect, test } from "bun:test";
import Ajv from "ajv";
import { applyDeviceConditionJsonSchema } from "../../../src/server/deviceConditionSchema";
import {
  deviceConditionChanges,
  deviceConditionInputIsMeaningful,
  deviceConditionInputSchema,
} from "../../../src/features/deviceCondition/DeviceConditionTypes";

const valid = {
  statusBar: {
    time: "9:41",
    batteryLevel: 0,
    batteryState: "charged",
    wifiBars: 0,
    cellularBars: 4,
  },
  privacy: { service: "microphone", action: "grant", bundleId: "com.example.app" },
  location: { latitude: -90, longitude: 180 },
};

describe("simctl condition schema", () => {
  test("accepts all three objects and unset values", () => {
    expect(deviceConditionInputSchema.safeParse(valid).success).toBe(true);
    expect(
      deviceConditionInputSchema.safeParse({
        statusBar: "unset",
        privacy: "unset",
        location: "unset",
      }).success,
    ).toBe(true);
  });

  for (const input of [
    { statusBar: {} },
    { statusBar: { time: "9:4" } },
    { statusBar: { time: "abc" } },
    { statusBar: { batteryLevel: 101 } },
    { statusBar: { batteryLevel: 0.5 } },
    { statusBar: { batteryState: "full" } },
    { statusBar: { wifiBars: 4 } },
    { statusBar: { cellularBars: -1 } },
    { statusBar: { time: "9:41", extra: true } },
    { location: { latitude: 91, longitude: 0 } },
    { location: { latitude: 0, longitude: -181 } },
    { location: { latitude: 0 } },
    { location: { latitude: 0, longitude: 0, extra: 1 } },
    { privacy: { ...valid.privacy, service: "camera" } },
    { privacy: { ...valid.privacy, action: "reset" } },
    { privacy: { ...valid.privacy, bundleId: "--bad" } },
    { privacy: { ...valid.privacy, bundleId: "app;cmd" } },
    { privacy: { ...valid.privacy, extra: true } },
  ]) {
    test(`rejects ${JSON.stringify(input)}`, () => {
      expect(deviceConditionInputSchema.safeParse(input).success).toBe(false);
    });
  }

  test("maps objects to apply params and unset to clear, making each key meaningful", () => {
    const parsed = deviceConditionInputSchema.parse(valid);
    expect(deviceConditionChanges(parsed)).toEqual([
      { key: "statusBar", value: "apply", params: valid.statusBar },
      { key: "privacy", value: "apply", params: valid.privacy },
      { key: "location", value: "apply", params: valid.location },
    ]);
    for (const key of ["statusBar", "privacy", "location"] as const) {
      const input = deviceConditionInputSchema.parse({ [key]: "unset" });
      expect(deviceConditionChanges(input)).toEqual([{ key, value: "unset" }]);
      expect(deviceConditionInputIsMeaningful(input)).toBe(true);
      expect(
        deviceConditionInputIsMeaningful(deviceConditionInputSchema.parse({ [key]: valid[key] })),
      ).toBe(true);
    }
  });
});

test("advertised JSON schema accepts the subset and rejects an empty statusBar", () => {
  const properties = { deviceCondition: {} };
  applyDeviceConditionJsonSchema(properties);
  const validate = new Ajv().compile(properties.deviceCondition);
  expect(validate(valid)).toBe(true);
  expect(validate({ statusBar: {} })).toBe(false);
  expect(validate({ statusBar: { batteryLevel: 0 } })).toBe(true);
  expect(validate({ statusBar: "unset" })).toBe(true);
});
