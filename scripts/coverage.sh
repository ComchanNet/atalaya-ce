#!/usr/bin/env bash
# Prints the coverage of each package as a Markdown table, after `pnpm test:coverage`.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "| Package | Lines | Branches |"
echo "| --- | ---: | ---: |"
for file in apps/*/coverage/coverage-summary.json packages/*/coverage/coverage-summary.json; do
  [[ -f "$file" ]] || continue
  jq -r --arg name "${file%/coverage/*}" \
    '.total | "| \($name) | \(.lines.pct)% | \(.branches.pct)% |"' "$file"
done
