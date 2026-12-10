#!/usr/bin/env bats
# Guards scripts/ci/check-dco.sh: every non-merge, non-bot commit in a pull
# request needs a Signed-off-by trailer matching its author's email.

setup() {
  script="$(cd "${BATS_TEST_DIRNAME}/../.." && pwd)/scripts/ci/check-dco.sh"
  work="${BATS_TEST_TMPDIR}/work"
  git init --quiet --initial-branch=main "${work}"
  cd "${work}" || return 1
  git config user.email dev@example.invalid
  git config user.name Dev
  git config commit.gpgsign false
  printf 'base\n' > README.md
  git add README.md
  git commit --quiet -m base
  base="$(git rev-parse HEAD)"
}

# commit <subject> [git commit args...]: appends to FILE (default README.md).
commit() {
  local file="${FILE:-README.md}"
  printf '%s\n' "$1" >> "${file}"
  git add "${file}"
  git commit --quiet -m "$1" "${@:2}"
}

@test "passes when every commit is signed off by its author" {
  commit one -s
  commit two -s
  run bash "${script}" "${base}" HEAD
  [ "$status" -eq 0 ]
  [[ "$output" == *"2 commit(s) signed off"* ]]
}

@test "fails and lists a commit without a sign-off" {
  commit signed -s
  commit unsigned
  run bash "${script}" "${base}" HEAD
  [ "$status" -eq 1 ]
  [[ "$output" == *"1 of 2 commit(s)"* ]]
  [[ "$output" == *"unsigned (author: Dev <dev@example.invalid>)"* ]]
  [ "$(grep -c '(author:' <<<"$output")" -eq 1 ]
}

@test "fails when the sign-off email does not match the author" {
  commit mismatched -m "body" -m "Signed-off-by: Other <other@example.invalid>"
  run bash "${script}" "${base}" HEAD
  [ "$status" -eq 1 ]
  [[ "$output" == *"mismatched"* ]]
}

@test "matches the sign-off email case-insensitively" {
  commit cased -m "body" -m "Signed-off-by: Dev <DEV@Example.Invalid>"
  run bash "${script}" "${base}" HEAD
  [ "$status" -eq 0 ]
}

@test "accepts a matching sign-off among several" {
  commit coauthored -m "body" -m "Signed-off-by: Other <other@example.invalid>
Signed-off-by: Dev <dev@example.invalid>"
  run bash "${script}" "${base}" HEAD
  [ "$status" -eq 0 ]
}

@test "skips bot authors" {
  printf 'bot\n' >> README.md
  git add README.md
  git -c user.name='dependabot[bot]' -c user.email=bot@example.invalid commit --quiet -m bump
  run bash "${script}" "${base}" HEAD
  [ "$status" -eq 0 ]
  [[ "$output" == *"0 commit(s) signed off"* ]]
}

@test "skips merge commits" {
  git checkout --quiet -b feature
  FILE=feature.txt commit feature -s
  git checkout --quiet main
  commit mainline -s
  git merge --quiet --no-ff --no-edit feature
  run bash "${script}" "${base}" HEAD
  [ "$status" -eq 0 ]
  [[ "$output" == *"2 commit(s) signed off"* ]]
}

@test "exits 2 on an unresolvable revision" {
  run bash "${script}" "${base}" no-such-rev
  [ "$status" -eq 2 ]
  [[ "$output" == *"cannot resolve revision 'no-such-rev'"* ]]
}

@test "exits 2 without two arguments" {
  run bash "${script}" "${base}"
  [ "$status" -eq 2 ]
}
