#!/usr/bin/env bash
# Run every generator profile, with shared and disjoint keys, and print a Markdown summary.
# The runner saves failing schedules in failures/. Exits 1 if any failed, or if a profile ran nothing.
#
# Usage: tests/random.sh SEED COUNT [OPTION...]
# The long profile runs a tenth of COUNT.
# Options go to the generate command, for example --adapter javascript.
# RANDOM_PROFILES replaces the list of profiles. The default leaves out graphemes, which Rust and
# JavaScript fail because of automerge/automerge#1840.
set -uo pipefail
if [ $# -lt 2 ]; then
    echo "usage: tests/random.sh SEED COUNT [OPTION...]" >&2
    exit 2
fi
cd "$(dirname "$0")/.." || exit 2
seed="$1"
count="$2"
shift 2
status=0
echo "Seeds from $seed, $count per profile, on $(uname -s)"
echo
for profile in ${RANDOM_PROFILES:-core seq history rich marks spans cursors elements blocks transfer sync conflicts values pastvalues patches incremental limits wide long}; do
    for keys in shared disjoint; do
        # A long schedule takes many times as long as any other.
        n="$count"
        if [ "$profile" = long ]; then n=$(((count + 9) / 10)); fi
        options=(--profile "$profile" --seed "$seed" --count "$n" "$@")
        case "$profile" in
            cursors | elements | blocks | transfer | sync | conflicts | values | pastvalues | patches | incremental | limits | wide | long)
                # The schedule itself holds every expected result, so test Rust instead of using it as the oracle.
                # It also decides which keys replicas share, so there is only one kind of schedule.
                if [ "$keys" = disjoint ]; then continue; fi
                ;;
            # Rust has the bug that graphemes looks for, so it cannot judge those schedules.
            graphemes) ;;
            *) options+=(--oracle rust) ;;
        esac
        if [ "$keys" = disjoint ]; then options+=(--disjoint); fi
        if log="$(./automerge-eval generate "${options[@]}")"; then
            summary="\`${log##*$'\n'}\`"
            # A chosen adapter or pair that lacks a capability would otherwise look like a success.
            if [[ "$summary" != *'"passed"'* ]]; then
                status=1
                summary="**nothing ran** $summary"
            fi
            echo "* $profile, $keys keys: $summary"
        else
            status=1
            echo "* $profile, $keys keys: **failed** \`${log##*$'\n'}\`"
            grep -o '"reproduce": .*' <<<"$log" | head -n 5 | sed 's/^"reproduce": "\(.*\)",*$/  * `\1`/; s/\\"/"/g'
        fi
    done
done
exit $status
