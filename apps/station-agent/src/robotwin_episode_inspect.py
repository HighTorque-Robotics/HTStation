#!/usr/bin/env python3
"""Extract compact Expected/Actual joint series from one RoboTwin HDF5 episode."""
import json
import sys

import h5py
import numpy as np


def find_dataset(handle, names):
    candidates = []

    def visit(name, item):
        if not isinstance(item, h5py.Dataset) or not item.shape or len(item.shape) < 1:
            return
        path = name.lower()
        leaf = path.rsplit("/", 1)[-1]
        matched = next((candidate for candidate in names if path == candidate or path.startswith(f"{candidate}/")), None)
        if matched or leaf in names:
            candidates.append((0 if matched == names[0] or leaf == names[0] else 1, name, item))

    handle.visititems(visit)
    return sorted(candidates, key=lambda item: item[0])[0][2] if candidates else None


def compact(dataset, limit=1200, width=32):
    values = np.asarray(dataset[()])
    if values.ndim == 1:
        values = values[:, None]
    values = values.reshape(values.shape[0], -1)[:, :width]
    step = max(1, int(np.ceil(values.shape[0] / limit)))
    values = values[::step]
    return [[None if not np.isfinite(float(value)) else float(value) for value in row] for row in values]


def main():
    if len(sys.argv) != 2:
        raise SystemExit("usage: robotwin_episode_inspect.py EPISODE_HDF5")
    with h5py.File(sys.argv[1], "r") as handle:
        # 优先读取完整动作向量。单臂轨迹的 vector 是 7 列：6 个关节加夹爪；
        # 不能先命中 joint_action/arm 这类只有 6 列的子数据集。
        expected = find_dataset(handle, ["joint_action/vector", "action", "joint_action"])
        actual = find_dataset(handle, ["qpos"])
        result = {
            "expected": compact(expected, width=32) if expected is not None else [],
            "actual": compact(actual, width=32) if actual is not None else [],
            "expectedFrames": int(expected.shape[0]) if expected is not None else 0,
            "actualFrames": int(actual.shape[0]) if actual is not None else 0,
        }
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
