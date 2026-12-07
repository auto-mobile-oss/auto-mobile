#!/usr/bin/env bash
#
# Checks that every commit in a pull request certifies the Developer Certificate
# of Origin (DCO, see the DCO file at the repository root): each non-merge commit
# needs a "Signed-off-by: Name <email>" trailer whose email matches the commit
# author's email (case-insensitive). Commits by bot authors (name ending in
# "[bot]") are skipped.
#
# Usage: scripts/ci/check-dco.sh <base-rev> <head-rev>
#
# Checks the commits in <base-rev>..<head-rev>.
#
# Exit 0  every checked commit is signed off
# Exit 1  at least one commit lacks a matching sign-off (each is listed)
# Exit 2  usage error or an unresolvable revision

set -euo pipefail

if [[ $# -ne 2 || -z "$1" || -z "$2" ]]; then
  echo "usage: check-dco.sh <base-rev> <head-rev>" >&2
  exit 2
fi

base="$1"
head="$2"

for rev in "${base}" "${head}"; do
  if ! git rev-parse --verify --quiet "${rev}^{commit}" >/dev/null; then
    echo "check-dco: cannot resolve revision '${rev}'" >&2
    exit 2
  fi
done

commits="$(git rev-list --no-merges "${base}..${head}")"

checked=0
failures=()

while IFS= read -r sha; do
  [[ -n "${sha}" ]] || continue
  author_name="$(git log -1 --format='%an' "${sha}")"
  if [[ "${author_name}" == *"[bot]" ]]; then
    continue
  fi
  checked=$((checked + 1))
  author_email="$(git log -1 --format='%ae' "${sha}")"
  author_email="$(tr '[:upper:]' '[:lower:]' <<<"${author_email}")"
  trailers="$(git log -1 --format='%(trailers:key=Signed-off-by,valueonly)' "${sha}")"
  trailers="$(tr '[:upper:]' '[:lower:]' <<<"${trailers}")"
  signed=false
  while IFS= read -r trailer; do
    if [[ "${trailer}" =~ \<([^\>]+)\>[[:space:]]*$ && "${BASH_REMATCH[1]}" == "${author_email}" ]]; then
      signed=true
      break
    fi
  done <<<"${trailers}"
  if [[ "${signed}" != true ]]; then
    failures+=("$(git log -1 --format='%h %s (author: %an <%ae>)' "${sha}")")
  fi
done <<<"${commits}"

if [[ ${#failures[@]} -gt 0 ]]; then
  echo "DCO check failed: ${#failures[@]} of ${checked} commit(s) lack a Signed-off-by line matching the commit author:"
  printf '  %s\n' "${failures[@]}"
  echo
  echo "Every commit must certify the Developer Certificate of Origin (see DCO)."
  echo "Sign off new commits with 'git commit -s'. To sign off existing commits, run"
  echo "'git rebase --signoff <base>' and force-push."
  exit 1
fi

echo "DCO check passed: ${checked} commit(s) signed off."
