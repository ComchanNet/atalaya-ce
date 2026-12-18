#!/usr/bin/env bash
# Prints the version of a commit on main: YY.MM.CC.
#
#   YY  two-digit year of the commit (UTC)
#   MM  two-digit month of the commit (UTC)
#   CC  the commit's number within that month on main, from 01 (three digits past 99)
#
# Commits are counted along main's first-parent history, so a merged pull request counts once
# however many commits it had. The same commit always gets the same version, which needs the full
# history (CI checks out with fetch-depth: 0).
#
#   scripts/version.sh            # HEAD → 26.12.13
#   scripts/version.sh <commit>
#   scripts/version.sh --month    # HEAD → 26.12
set -euo pipefail

month_only=false
if [[ "${1:-}" == "--month" ]]; then
  month_only=true
  shift
fi
rev="${1:-HEAD}"

if [[ "$(git rev-parse --is-shallow-repository)" == "true" ]]; then
  echo "version.sh: shallow clone; fetch the full history (fetch-depth: 0)" >&2
  exit 1
fi

export TZ=UTC
month="$(git log -1 --format=%cd --date=format-local:%y.%m "$rev")"
if $month_only; then
  echo "$month"
  exit 0
fi
count="$(git log --first-parent --format=%cd --date=format-local:%y.%m "$rev" | grep -cx "$month")"
printf '%s.%02d\n' "$month" "$count"
