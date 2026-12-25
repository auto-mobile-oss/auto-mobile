#!/usr/bin/env bats

setup() {
    repository_root="$(cd "${BATS_TEST_DIRNAME}/../.." && pwd)"
    build_script="${repository_root}/ios/control-proxy/StylusDigitizer/build.sh"
    mkdir -p "${BATS_TEST_TMPDIR}/bin"
    export STYLUS_BUILD_CALLS="${BATS_TEST_TMPDIR}/calls"
    export PATH="${BATS_TEST_TMPDIR}/bin:${PATH}"
    cat > "${BATS_TEST_TMPDIR}/bin/xcrun" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
printf 'xcrun %s\n' "$*" >> "${STYLUS_BUILD_CALLS}"
if [[ "$*" == '--sdk iphonesimulator --show-sdk-path' ]]; then
    echo /fake/simulator-sdk
    exit 0
fi
while [[ $# -gt 1 ]]; do
    if [[ "$1" == -o || "$1" == -output ]]; then
        printf 'fake Mach-O output\n' > "$2"
        exit 0
    fi
    shift
done
exit 1
STUB
    cat > "${BATS_TEST_TMPDIR}/bin/codesign" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
printf 'codesign %s\n' "$*" >> "${STYLUS_BUILD_CALLS}"
STUB
    chmod +x "${BATS_TEST_TMPDIR}/bin/xcrun" "${BATS_TEST_TMPDIR}/bin/codesign"
}

@test "physical builds exit without requiring any build variables or tools" {
    run env PLATFORM_NAME=iphoneos bash "${build_script}"
    [ "$status" -eq 0 ]
    [ ! -e "${STYLUS_BUILD_CALLS}" ]
}

@test "simulator builds each arch with section entitlements then signs the universal helper" {
    run env PLATFORM_NAME=iphonesimulator ARCHS='arm64 x86_64' IPHONEOS_DEPLOYMENT_TARGET=17.0 \
        TARGET_BUILD_DIR="${BATS_TEST_TMPDIR}/products" UNLOCALIZED_RESOURCES_FOLDER_PATH=CtrlProxyUITests.xctest \
        DERIVED_FILE_DIR="${BATS_TEST_TMPDIR}/derived" bash "${build_script}"
    [ "$status" -eq 0 ]
    [ -s "${BATS_TEST_TMPDIR}/products/CtrlProxyUITests.xctest/automobile-stylus-digitizer" ]
    run grep -F 'arm64-apple-ios17.0-simulator' "${STYLUS_BUILD_CALLS}"
    [ "$status" -eq 0 ]
    run grep -F 'x86_64-apple-ios17.0-simulator' "${STYLUS_BUILD_CALLS}"
    [ "$status" -eq 0 ]
    run grep -F -- '-Wl,-sectcreate,__TEXT,__entitlements,' "${STYLUS_BUILD_CALLS}"
    [ "$status" -eq 0 ]
    run grep -F 'xcrun lipo -create' "${STYLUS_BUILD_CALLS}"
    [ "$status" -eq 0 ]
    run grep -F 'codesign -s - --force' "${STYLUS_BUILD_CALLS}"
    [ "$status" -eq 0 ]
    run grep -F -- '--entitlements' "${STYLUS_BUILD_CALLS}"
    [ "$status" -ne 0 ]
}
