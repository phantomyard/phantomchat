#!/usr/bin/env bash
#
# Interleaved A/B of production builds with the startup benchmark.
#
#   scripts/perf/ab.sh <outdir> <rounds> <scenarios> <label=dist> [<label=dist> ...]
#
# e.g. scripts/perf/ab.sh .perf/ab 5 mobile-4g,desktop-lan base=/tmp/dist-main new=dist
#
# Each round runs every build once per scenario, alternating, so drift
# (thermal throttling, background load) hits every build alike. One result
# file per build and run lands in <outdir> (see startup-bench.ts); the
# per-run summary lines are echoed. Extra startup-bench.ts flags go in EXTRA.

set -u

if [ $# -lt 4 ]; then
  sed -n 3,12p "$0"
  exit 2
fi

OUTDIR=$1; ROUNDS=$2; SCENARIOS=$3; shift 3
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

for ((r = 1; r <= ROUNDS; r++)); do
  for scenario in ${SCENARIOS//,/ }; do
    for spec in "$@"; do
      label=${spec%%=*}; dist=${spec#*=}
      echo "=== round $r $scenario $label $(date -u +%H:%M:%S)"
      # shellcheck disable=SC2086 # EXTRA is a flag list on purpose
      timeout 600 node_modules/.bin/tsx scripts/perf/startup-bench.ts --dist "$dist" --label "$label" \
        --runs 1 --scenarios "$scenario" --out "$OUTDIR" ${EXTRA:-} 2>&1 | grep -E "^\[bench|Error|error:|timed out" | tail -3
    done
  done
done
echo "=== AB DONE $(date -u +%H:%M:%S)"
