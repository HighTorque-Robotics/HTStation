#!/usr/bin/env python3
"""Validate and summarize a local LeRobot Dataset v3 directory."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pyarrow.parquet as pq


def scalar(row: dict, key: str, default=None):
    value = row.get(key, default)
    return value.as_py() if hasattr(value, "as_py") else value


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit("usage: lerobot_dataset_scan.py DATASET_ROOT EXPECTED_EPISODES")
    root = Path(sys.argv[1]).resolve()
    expected = int(sys.argv[2])
    info_path = root / "meta" / "info.json"
    tasks_path = root / "meta" / "tasks.parquet"
    if not info_path.is_file():
        raise RuntimeError("LeRobot v3 数据集缺少 meta/info.json")
    if not tasks_path.is_file() or tasks_path.stat().st_size == 0:
        raise RuntimeError("LeRobot v3 数据集缺少有效的 meta/tasks.parquet")
    info = json.loads(info_path.read_text(encoding="utf-8"))
    if str(info.get("codebase_version", "")) not in {"v3.0", "3.0"}:
        raise RuntimeError(f"不支持的 LeRobot 数据格式：{info.get('codebase_version')}")

    episode_files = sorted((root / "meta" / "episodes").glob("**/*.parquet"))
    if not episode_files:
        raise RuntimeError("LeRobot v3 数据集缺少 meta/episodes/*.parquet")
    rows = []
    for path in episode_files:
        if path.stat().st_size == 0:
            raise RuntimeError(f"Episode 元数据文件为空：{path.relative_to(root)}")
        rows.extend(pq.read_table(path).to_pylist())
    rows.sort(key=lambda row: int(row["episode_index"]))
    indices = [int(row["episode_index"]) for row in rows]
    if indices != list(range(expected)):
        raise RuntimeError(f"LeRobot Episode 不完整：期望 {expected} 条，实际 {indices}")
    if int(info.get("total_episodes", -1)) != expected:
        raise RuntimeError(f"meta/info.json Episode 数量不一致：{info.get('total_episodes')} != {expected}")

    data_files = sorted((root / "data").glob("**/*.parquet"))
    if not data_files or any(path.stat().st_size == 0 for path in data_files):
        raise RuntimeError("LeRobot v3 数据集缺少有效的 data/*.parquet")
    tasks = pq.read_table(tasks_path).to_pylist()
    fps = int(info.get("fps", 0))
    episodes = []
    for row in rows:
        length = int(row.get("length", 0))
        episodes.append({
            "episodeIndex": int(row["episode_index"]),
            "length": length,
            "durationSeconds": length / fps if fps > 0 else None,
            "tasks": list(row.get("tasks") or []),
            "datasetFromIndex": row.get("dataset_from_index"),
            "datasetToIndex": row.get("dataset_to_index"),
            "dataChunkIndex": row.get("data/chunk_index"),
            "dataFileIndex": row.get("data/file_index"),
        })
    print(json.dumps({
        "format": "lerobot-v3",
        "metadata": {
            "codebaseVersion": info.get("codebase_version"),
            "robotType": info.get("robot_type"),
            "fps": fps,
            "totalEpisodes": expected,
            "totalFrames": int(info.get("total_frames", 0)),
            "tasks": tasks,
            "episodes": episodes,
        },
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
