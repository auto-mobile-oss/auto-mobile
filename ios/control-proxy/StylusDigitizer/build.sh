#!/usr/bin/env bash
# Simulator entitlements must live in Mach-O, not the code signature (spawn rejects the latter).
set -euo pipefail
if [[ "${PLATFORM_NAME:-}" != iphonesimulator ]]; then
    exit 0
fi
STYLUS_SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STYLUS_OUTPUT="${TARGET_BUILD_DIR}/${UNLOCALIZED_RESOURCES_FOLDER_PATH}/automobile-stylus-digitizer"
STYLUS_TEMP="${DERIVED_FILE_DIR}/stylus-digitizer"
mkdir -p "${STYLUS_TEMP}" "$(dirname "${STYLUS_OUTPUT}")"
read -r -a STYLUS_ARCHS <<< "${ARCHS}"
STYLUS_SLICES=()
for arch in "${STYLUS_ARCHS[@]}"; do
    slice="${STYLUS_TEMP}/digitizer-${arch}"
    xcrun --sdk iphonesimulator clang \
        -target "${arch}-apple-ios${IPHONEOS_DEPLOYMENT_TARGET}-simulator" \
        -isysroot "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
        -fobjc-arc -Wall -Wextra -Wno-unused-parameter \
        -framework IOKit -framework Foundation -framework CoreFoundation \
        -Wl,-sectcreate,__TEXT,__entitlements,"${STYLUS_SOURCE_DIR}/StylusDigitizer.entitlements" \
        "${STYLUS_SOURCE_DIR}/stylus-digitizer.m" -o "${slice}"
    STYLUS_SLICES+=("${slice}")
done
xcrun lipo -create "${STYLUS_SLICES[@]}" -output "${STYLUS_OUTPUT}"
codesign -s - --force "${STYLUS_OUTPUT}"
