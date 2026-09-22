#!/usr/bin/env python3
"""Extract compact action/state series from one LeRobot v3 Episode."""
import json
import sys
from pathlib import Path

import pyarrow.parquet as pq


def compact(rows, limit=1200, width=32):
    step = max(1, (len(rows) + limit - 1) // limit)
    result = []
    for row in rows[::step]:
        values = list(row or [])[:width]
        result.append([
            None if value is None else float(value)
            for value in values
        ])
    return result


def main():
    if len(sys.argv) != 3:
        raise SystemExit("usage: lerobot_episode_inspect.py DATASET_ROOT EPISODE_INDEX")
    root = Path(sys.argv[1]).resolve()
    episode_index = int(sys.argv[2])
    actions = []
    states = []
    for path in sorted((root / "data").glob("**/*.parquet")):
        schema_names = set(pq.read_schema(path).names)
        columns = [name for name in ("action", "observation.state", "episode_index", "frame_index") if name in schema_names]
        if "episode_index" not in columns:
            continue
        for row in pq.read_table(path, columns=columns).to_pylist():
            if int(row.get("episode_index", -1)) != episode_index:
                continue
            actions.append((int(row.get("frame_index", len(actions))), row.get("action")))
            states.append((int(row.get("frame_index", len(states))), row.get("observation.state")))
    actions.sort(key=lambda item: item[0])
    states.sort(key=lambda item: item[0])
    expected = compact([row for _, row in actions])
    actual = compact([row for _, row in states])
    print(json.dumps({
        "expected": expected,
        "actual": actual,
        "expectedFrames": len(actions),
        "actualFrames": len(states),
    }, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
