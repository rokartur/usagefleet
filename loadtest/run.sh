#!/usr/bin/env bash
# Seed (phase before only) and bench every cell, one dimension at a time.
# Usage: loadtest/run.sh <before|after> [cell ...]   cells look like devices:100
set -euo pipefail
cd "$(dirname "$0")/.."
phase=$1
shift
# Row-heavy dimensions stop at 30x (estimate = baseline usage_event 1.1 GB x scale, 33 GB at 30x):
# 100x is 110 GB and over 2 h of seeding per cell, 1000x does not fit this disk.
cells=${*:-"baseline:1 devices:10 devices:100 devices:1000 groups:10 groups:100 groups:1000 accounts:10 accounts:100 accounts:1000 change_points:10 change_points:100 change_points:1000 limit_samples:10 limit_samples:100 limit_samples:1000 project_merges:10 project_merges:100 project_merges:1000 tenants:3 tenants:10 tenants:30 events_history:3 events_history:10 events_history:30 events_density:3 events_density:10 events_density:30"}
for cell in $cells; do
	dim=${cell%%:*}
	scale=${cell##*:}
	if [ "$phase" = before ]; then
		bun loadtest/seed.ts "$dim" "$scale"
	fi
	LT_DIM=$dim LT_SCALE=$scale LT_PHASE=$phase bunx vitest run -c loadtest/vitest.config.ts || echo "bench failed: $cell"
done
