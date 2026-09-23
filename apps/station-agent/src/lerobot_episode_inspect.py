#!/usr/bin/env python3
"""Extract compact action/state series from one LeRobot v3 Episode."""
import json
import sys
from pathlib import Path

import pyarrow.parquet as pq


def quality(actions, states):
    action_rows = [list(row or []) for _, row in actions]
    state_rows = [list(row or []) for _, row in states]
    invalid = 0
    for row in action_rows + state_rows:
        for value in row:
            try:
                if value is None or not (float(value) == float(value)):
                    invalid += 1
            except (TypeError, ValueError):
                invalid += 1
    gaps = 0
    for rows in (actions, states):
        indices = [index for index, _ in rows]
        gaps += sum(right != left + 1 for left, right in zip(indices, indices[1:]))
    paired = min(len(action_rows), len(state_rows))
    errors = []
    for action, state in zip(action_rows[:paired], state_rows[:paired]):
        for expected, actual in zip(action, state):
            try:
                expected_value = float(expected)
                actual_value = float(actual)
                if expected_value == expected_value and actual_value == actual_value:
                    errors.append(abs(expected_value - actual_value))
            except (TypeError, ValueError):
                continue
    mae = sum(errors) / len(errors) if errors else None
    rmse = (sum(value * value for value in errors) / len(errors)) ** 0.5 if errors else None
    return {
        "frameCountMatch": len(actions) == len(states),
        "frameIndexGapCount": gaps,
        "invalidValueCount": invalid,
        "alignedFrames": paired,
        "dimension": max((len(row) for row in action_rows + state_rows), default=0),
        "mae": mae,
        "rmse": rmse,
        "maxError": max(errors) if errors else None,
    }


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
        "quality": quality(actions, states),
    }, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
