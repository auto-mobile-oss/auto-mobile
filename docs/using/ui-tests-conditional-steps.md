# Conditional steps in UI tests

To run plan steps only when something holds, put them in a `when` block. The
block has a `when` condition, nested `steps` and an optional `label`. AutoMobile
checks the condition once, when the plan reaches the block. If it holds, the
nested steps run in order. If not, the plan continues after the block.

This plan dismisses a permission dialog only when it appears, and presses Home
only on iOS:

```yaml
name: open-with-optional-dialog
steps:
  - tool: launchApp
    appId: com.example.app
  - when:
      type: elementVisible
      selector: { text: Allow }
      timeoutMs: 1000
    label: Dismiss the permission dialog if it appears
    steps:
      - tool: tapOn
        text: Allow
  - when: { platform: ios }
    steps:
      - tool: pressButton
        params: { button: home }
```

The plan passes whether or not the dialog appears.

## Conditions

A condition takes `platform`, an element or text check, or both. With both, both
must hold.

- `platform` is `android`, `ios`, `tvos`, `visionos` or `watchos`. AutoMobile
  compares it with the plan's platform, with no device call.
- An element or text check is written like a
  [step expectation](ui-tests.md#step-expectations): `type`, `selector`, `text`
  and `timeoutMs`. AutoMobile observes the screen and waits up to `timeoutMs`
  (default: the `observe.waitFor` default). A check that does not hold in time
  is false, so keep `timeoutMs` short for a dialog that may not appear.

## Nesting and step numbers

A block's `steps` can hold other `when` blocks. Each nested step keeps its own
step number, counted in plan order through the blocks. Results and resumed runs
use that number.

## Results

The plan result lists each step of a false block in `skippedSteps`. Its
`condition` field names the check, for example `elementVisible text="Allow"`.
These steps count as neither passed nor failed.

A condition that cannot be checked fails the plan at the block's first step.
For example, the screen may not be observable.

## Limits

`when` blocks work in single-device plans only. A `criticalSection` cannot
contain them.
