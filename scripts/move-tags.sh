#!/usr/bin/env bash
# Points an image's moving tags, YY.MM and latest, at the newest version that is published.
#
#   scripts/move-tags.sh ghcr.io/comchannet/atalaya-server 26.12
#
# Runs for several commits can finish in any order, or at the same time, so each looks up what is
# newest instead of assuming it is its own. It looks again after moving a tag: whoever moves last has
# then seen every version, and an older run cannot leave a tag behind.
#
# Needs the full history (fetch-depth: 0) and a login that may push the image.
set -euo pipefail

image="${1:?usage: move-tags.sh IMAGE YY.MM}"
month="${2:?usage: move-tags.sh IMAGE YY.MM}"
version="$(dirname "$0")/version.sh"

# The newest published version, of a month if one is given.
newest() {
  git fetch --quiet origin main
  local commit v
  for commit in $(git rev-list --first-parent -n 40 FETCH_HEAD); do
    v="$("$version" "$commit")"
    [[ -z "${1:-}" || "$v" == "$1."* ]] || continue
    if docker buildx imagetools inspect "$image:$v" >/dev/null 2>&1; then
      echo "$v"
      return
    fi
  done
  echo "move-tags.sh: none of main's last 40 commits is published as $image" >&2
  return 1
}

move() {
  local tag="$1" of="${2:-}" at="" v
  for _ in 1 2 3 4 5; do
    v="$(newest "$of")"
    [[ "$v" != "$at" ]] || return 0
    docker buildx imagetools create -t "$image:$tag" "$image:$v"
    echo "$image:$tag is $v"
    at="$v"
  done
}

move "$month" "$month"
move latest
