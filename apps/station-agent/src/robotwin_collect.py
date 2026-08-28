"""Run one HTStation RoboTwin collection with an in-memory config overlay.

The upstream collector currently reads ``task_config/<name>.yml`` directly and
only exposes episode count and save path as CLI overrides.  This wrapper keeps
the upstream repository untouched: it loads the approved preset, deep-merges
the job overrides in memory, and calls the collector entry point.
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import sys
from pathlib import Path

import yaml


def deep_merge(base: dict, overlay: dict) -> dict:
    result = copy.deepcopy(base)
    for key, value in overlay.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = deep_merge(result[key], value)
        else:
            result[key] = copy.deepcopy(value)
    return result


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser()
    parser.add_argument("task_name")
    parser.add_argument("task_config")
    parser.add_argument("--robotwin-root", required=True, type=Path)
    parser.add_argument("--episode-num", required=True, type=int)
    parser.add_argument("--save-path", required=True, type=Path)
    parser.add_argument("--overrides-json", default="{}")
    parser.add_argument("--effective-config-out", required=True, type=Path)
    return parser


def main() -> None:
    cli = build_parser().parse_args()
    robotwin_root = cli.robotwin_root.expanduser().resolve()
    os.chdir(robotwin_root)
    sys.path.insert(0, str(robotwin_root))

    from script import collect_data

    overrides = json.loads(cli.overrides_json)
    if not isinstance(overrides, dict):
        raise ValueError("overrides 必须是 JSON 对象")

    base_config = collect_data.load_collection_config(cli.task_name, cli.task_config)
    effective_config = deep_merge(base_config, overrides)
    effective_config["episode_num"] = cli.episode_num
    effective_config["save_path"] = str(cli.save_path)
    effective_config["collect_data"] = True

    cli.effective_config_out.parent.mkdir(parents=True, exist_ok=True)
    cli.effective_config_out.write_text(
        yaml.safe_dump(effective_config, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )

    def load_effective_config(_task_name: str, _task_config: str) -> dict:
        return copy.deepcopy(effective_config)

    collect_data.load_collection_config = load_effective_config
    collect_data.main(
        task_name=cli.task_name,
        task_config=cli.task_config,
        episode_num=cli.episode_num,
        save_path=str(cli.save_path),
    )


if __name__ == "__main__":
    main()
