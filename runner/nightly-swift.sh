#!/usr/bin/env bash
# Run from the evals root after the fork has built its adapter and manifest.
set -euo pipefail
review=generated/swift-readiness
parent=$review/upgrade
mkdir "$review"
status=0

# Record process outcomes separately from verification and the review's verdicts.
run() {
  local name=$1 rc=0
  shift
  "$@" || rc=$?
  echo "$name: $rc" >> "$review/exits.txt"
  if (( rc != 0 )); then status=1; fi
}

run upgrade node runner/evidence.js capture "$parent"
# A blocked or infrastructure-error upgrade can still be a valid parent.
if node runner/evidence.js verify "$parent" --evals-revision "$GITHUB_SHA"; then
  for part in migration native attribution coverage checkpoints; do
    run "$part" node "runner/swift-$part.js" capture "$parent" "$review/$part"
  done
  # Migration capture verifies integrity, not the original migration exit.
  if [[ -f $review/migration/index.json ]]; then
    run ballot node -e 'process.exitCode = require("./generated/swift-readiness/migration/index.json").exitCode'
  fi
  run render node runner/swift-readiness.js "$review" --evals-revision "$GITHUB_SHA" > "$review/README.md"
else
  echo 'No verified upgrade; companions not run.' >> "$review/exits.txt"
  status=1
fi

{
  if [[ -s $review/README.md ]]; then
    # Relative artifact links don't resolve in an Actions job summary.
    sed -e '/^Replay from the recorded checkout:/,$d' -e 's/\[Strict upgrade\](upgrade\/upgrade.json)/Strict upgrade/' "$review/README.md"
  else
    echo '### Swift upgrade review unavailable'
  fi
  echo 'Capture and rendering exits (zero means success for that command):'
  echo
  sed 's/^/    /' "$review/exits.txt"
  echo
  echo 'See the **swift-readiness** artifact for the full review and available evidence.'
} >> "$GITHUB_STEP_SUMMARY"
exit "$status"
