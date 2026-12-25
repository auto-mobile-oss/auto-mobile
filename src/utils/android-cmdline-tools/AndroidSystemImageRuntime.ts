import { normalizeAndroidArchitecture } from "./AvdConfigReader";

export interface ParsedAndroidSystemImageRuntime {
  apiLevel: number;
  apiIdentifier: string;
  extensionLevel?: number;
  tag: string;
  abi: string;
  architecture: string;
  systemImagePackage: string;
}

function parseAndroidApiSegment(
  segment: string,
):
  | Pick<ParsedAndroidSystemImageRuntime, "apiLevel" | "apiIdentifier" | "extensionLevel">
  | undefined {
  if (!segment.startsWith("android-")) {
    return undefined;
  }
  const apiIdentifier = segment.slice("android-".length);
  const [version, extension, ...extra] = apiIdentifier.split("-ext");
  if (extra.length > 0 || !/^\d+(?:\.\d+)*$/.test(version)) {
    return undefined;
  }
  const apiComponents = version.split(".").map(Number);
  const apiLevel = apiComponents[0];
  if (
    apiLevel === undefined ||
    apiLevel <= 0 ||
    apiComponents.some((component) => !Number.isSafeInteger(component) || component < 0)
  ) {
    return undefined;
  }
  let extensionLevel: number | undefined;
  if (extension !== undefined) {
    extensionLevel = Number(extension);
    if (!/^\d+$/.test(extension) || !Number.isSafeInteger(extensionLevel) || extensionLevel < 1) {
      return undefined;
    }
  }
  return {
    apiLevel,
    apiIdentifier,
    ...(extensionLevel === undefined ? {} : { extensionLevel }),
  };
}

export function parseAndroidSystemImageRuntime(
  runtime: string,
): ParsedAndroidSystemImageRuntime | undefined {
  const parts = runtime.split(";");
  if (parts.length !== 4 || parts[0] !== "system-images") {
    return undefined;
  }
  const api = parseAndroidApiSegment(parts[1] ?? "");
  const tag = parts[2];
  const architecture = parts[3];
  if (!api || !tag || !architecture) {
    return undefined;
  }
  return {
    ...api,
    tag,
    abi: architecture,
    architecture: normalizeAndroidArchitecture(architecture) ?? architecture,
    systemImagePackage: runtime,
  };
}
