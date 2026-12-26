# A label no job reads does not cancel the pull request run

- Kind: decision
- Date: 2026-12-06
- Source: #19161

## Context

The Pull Request workflow listens for `labeled` so that adding `run-native`, `run-ios` or
`run-android` starts a run. Its concurrency group cancels the in-progress run on every event.
Dependabot labels a pull request a second or two after opening it, so each label cancelled the run
before it. The cancelled runs left cancelled check runs on the head, and sometimes every run on a
head was cancelled.

## Options

- Skip every job with a job-level `if:` on a `labeled` event for a label no job reads. A skipped
  job still reports a check run, GitHub counts skipped as passing, and required checks use the
  newest run of each name. The skipped run could hide a failure in the real one.
- Add the action and label to the concurrency group. Each label then starts its own full run in
  parallel with the real one.
- Make `cancel-in-progress` an expression that is false for a `labeled` event whose label no job
  reads.

## Decision

`cancel-in-progress` is false for a `labeled` event unless the label is one a job reads:
`automated`, `documentation`, `run-android`, `run-ios`, `run-ios-sim`, `run-native` or `webrtc`.
Such an event waits as the group's single pending run. Later label events replace it, so a burst
of labels adds at most one extra run, and that run checks the same head in full.

## Consequences

A job that starts reading a new label must add it to the list in `pull_request.yml`;
`test/scripts/pullRequestLabelConcurrency.test.ts` fails until it does. A push still cancels the
run in progress, and so does a label a job reads.
