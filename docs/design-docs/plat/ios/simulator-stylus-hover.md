# Simulator stylus and mouse hover

CtrlProxy owns a lazily spawned simulator executable inside its UI-test bundle.
The runner decodes requests, validates the frame context, maps screen points to
normalized native-portrait coordinates, and serializes strokes over stdin/stdout.
The helper registers an IOHID virtual digitizer with usage page 13, usage 0x20,
DisplayIntegrated, Built-In and MaxHoverHeight 1.0. Its property callbacks retain
the service properties so backboardd can read the hover and force capabilities.

Xcode copies and re-signs its prebuilt XCTRunner for UI tests. Setting
CODE_SIGN_ENTITLEMENTS on the UI-test target only embeds entitlements in the
xctest bundle, not that executable; its 80-byte header padding cannot accommodate
another section. The runner therefore cannot create an entitled virtual service
in process. Its bundled helper has the three private HID client entitlements
(admin, event-dispatch, service-protected) embedded as XML in `__TEXT,__entitlements`.
It is ad-hoc signed without signature entitlements, which cause simulator spawn
to fail with code 162. The target's script builds all requested simulator arches;
physical-device builds skip it and do not contain the helper.

The runner uses posix_spawn with its own environment and pipes. It waits up to
5 seconds for `ready`, after the helper's 500 ms attachment wait. Each JSON line
contains a full bounded stroke; `ok` acknowledges completion, and `error` reports
a failure. A dead helper is replaced before the next stroke. A lost reply after
dispatch is indeterminate and never replays the stroke. Closing stdin at runner
shutdown exits the helper and removes the virtual service; runner process death
also closes the pipe. No daemon, simctl spawn or persistent device changes are
involved.

| Tool / HID value                    | UIKit value                                              |
| ----------------------------------- | -------------------------------------------------------- |
| normalized pressure × 700           | force = raw pressure / 120; maximumPossibleForce ≈ 5.833 |
| tilt → HID altitude unchanged       | altitudeAngle = π/2 − altitude                           |
| orientation → HID azimuth unchanged | azimuthAngleInView = −azimuth in portrait                |
| Z / MaxHoverHeight                  | hover recognizer zOffset                                 |

Contact paths interpolate positions and axes roughly every 16 ms, touch down,
follow their authored segment times, lift, then leave range. Pressure defaults
to 1. Hover paths enter range with Z (default 0.5), move and leave range without
touching. Each sample is a Hand parent plus Stylus child, both display-integrated;
Range and Touch mask bits track transitions, Position and Attribute are always
set, and the child also has Identity. Only the helper scales pressure to raw HID
units. The runner refuses unsupported platforms and missing helper artifacts. The simulator
advertises `simulator_stylus_v1`; the host requires it before sending additive
stylus fields, so an old runner cannot silently deliver a finger.

Mouse hover uses the same private XCTest event-record synthesis and Objective-C
exception bridge as pinch. A mouse path always contains at least two nonzero
moves; a single-point request starts one point away, moves to the requested point,
and makes a small return excursion. Public hover's one zero-length move does not
produce hover on a headless simulator. Mouse distance is ignored by the runner.
