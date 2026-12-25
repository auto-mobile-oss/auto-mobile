import { describe, expect, test } from "bun:test";
import { parseAndroidSystemImageRuntime } from "../../src/utils/android-cmdline-tools/AndroidSystemImageRuntime";

describe("parseAndroidSystemImageRuntime", () => {
  test.each([
    [
      "system-images;android-36;google_apis;x86_64",
      {
        apiLevel: 36,
        apiIdentifier: "36",
        tag: "google_apis",
        abi: "x86_64",
        architecture: "x86_64",
        systemImagePackage: "system-images;android-36;google_apis;x86_64",
      },
    ],
    [
      "system-images;android-36.1;google_apis_playstore;arm64-v8a",
      {
        apiLevel: 36,
        apiIdentifier: "36.1",
        tag: "google_apis_playstore",
        abi: "arm64-v8a",
        architecture: "arm64",
        systemImagePackage: "system-images;android-36.1;google_apis_playstore;arm64-v8a",
      },
    ],
    [
      "system-images;android-35;custom_tag;riscv64",
      {
        apiLevel: 35,
        apiIdentifier: "35",
        tag: "custom_tag",
        abi: "riscv64",
        architecture: "riscv64",
        systemImagePackage: "system-images;android-35;custom_tag;riscv64",
      },
    ],
  ] as const)("parses exact package identity %s", (runtime, expected) => {
    expect(parseAndroidSystemImageRuntime(runtime)).toEqual(expected);
  });

  test.each([
    ["34-ext9", 34, 9, "android-automotive"],
    ["36.1-ext10", 36, 10, "android-tv"],
    ["37.0-ext2", 37, 2, "android-wear-signed"],
    ["34-ext9007199254740991", 34, Number.MAX_SAFE_INTEGER, "android-automotive"],
  ] as const)(
    "parses extension API identity %s",
    (apiIdentifier, apiLevel, extensionLevel, tag) => {
      const runtime = `system-images;android-${apiIdentifier};${tag};arm64-v8a`;
      expect(parseAndroidSystemImageRuntime(runtime)).toEqual({
        apiLevel,
        apiIdentifier,
        extensionLevel,
        tag,
        abi: "arm64-v8a",
        architecture: "arm64",
        systemImagePackage: runtime,
      });
    },
  );

  test.each([
    ["30", 30, "google_apis"],
    ["36", 36, "android-tv"],
    ["36", 36, "google_apis_playstore"],
    ["37.0", 37, "android-wear-signed"],
    ["37.0", 37, "google_apis"],
  ] as const)("parses captured API %s (major %i) with tag %s", (apiIdentifier, apiLevel, tag) => {
    const parsed = parseAndroidSystemImageRuntime(
      `system-images;android-${apiIdentifier};${tag};arm64-v8a`,
    );
    expect(parsed).toMatchObject({ apiLevel, apiIdentifier, tag });
    expect(parsed).not.toHaveProperty("extensionLevel");
  });

  test.each([
    "34-ext",
    "34-ext0", // Extension levels must be positive, so zero is rejected.
    "34-ext-1",
    "34-ext9-extra",
    "34.-ext9",
    "ext9",
    "34-EXT9",
    "34-ext+9",
    "34-ext 9",
    "34-ext9 ",
    "34-ext9\n",
    "34\n-ext9",
    "34-ext9.1",
    "34-ext9-ext10",
    "34-ext9007199254740992",
    "0-ext9",
    "999999999999999999999-ext9",
    "36.999999999999999999999-ext9",
  ])("rejects malformed extension API identity %s", (apiIdentifier) => {
    expect(
      parseAndroidSystemImageRuntime(
        `system-images;android-${apiIdentifier};google_apis;arm64-v8a`,
      ),
    ).toBeUndefined();
  });

  test("rejects android-CANARY because it has no numeric API level", () => {
    expect(
      parseAndroidSystemImageRuntime("system-images;android-CANARY;google_apis;arm64-v8a"),
    ).toBeUndefined();
  });

  test.each([
    "",
    "platforms;android-36;google_apis;x86_64",
    "system-images;android-36;google_apis",
    "system-images;android-36;;x86_64",
    "system-images;android-36;google_apis;",
    "system-images;android-36-preview;google_apis;x86_64",
    "system-images;android-36.;google_apis;x86_64",
    "system-images;android-0;google_apis;x86_64",
    "system-images;android-999999999999999999999;google_apis;x86_64",
    "system-images;android-36.999999999999999999999;google_apis;x86_64",
  ])("rejects invalid package identity %s", (runtime) => {
    expect(parseAndroidSystemImageRuntime(runtime)).toBeUndefined();
  });
});
