#!/usr/bin/env bash
# Run every generator profile, with shared and disjoint keys, and print a Markdown summary.
# The runner saves failing schedules in failures/. Exits 1 if any failed.
#
# Usage: tests/random.sh SEED COUNT [OPTION...]
# Options go to the generate command, for example --adapter javascript.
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
for profile in default core seq history rich marks spans; do
    for keys in shared disjoint; do
        options=(--profile "$profile" --seed "$seed" --count "$count" --oracle rust "$@")
        if [ "$keys" = disjoint ]; then options+=(--disjoint); fi
        if log="$(./automerge-eval generate "${options[@]}")"; then
            echo "* $profile, $keys keys: \`${log##*$'\n'}\`"
        else
            status=1
            echo "* $profile, $keys keys: **failed** \`${log##*$'\n'}\`"
            grep -o '"reproduce": .*' <<<"$log" | head -n 5 | sed 's/^"reproduce": "\(.*\)",*$/  * `\1`/; s/\\"/"/g'
        fi
    done
done
exit $status
