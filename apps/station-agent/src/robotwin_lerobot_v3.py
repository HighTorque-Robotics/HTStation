#!/usr/bin/env python3
"""Inspect RoboTwin HDF5 data and convert it to a LeRobot v3 dataset.

This adapter deliberately uses only information present in the source dataset:
the current joint target is the state and the next joint target is the action,
matching RoboTwin's existing ACT preprocessing convention.  It never invents
point clouds, language instructions, or missing camera streams.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
from pathlib import Path

import cv2
import h5py
import numpy as np


CAMERA_NAMES = {
    "head_camera": "top",
    "wrist_camera": "wrist",
    "left_camera": "left_wrist",
    "right_camera": "right_wrist",
}
EPISODE_PATTERN = re.compile(r"episode(\d+)\.hdf5$")


def _episode_files(root: Path) -> list[tuple[int, Path]]:
    result = []
    for path in (root / "data").glob("episode*.hdf5"):
        match = EPISODE_PATTERN.search(path.name)
        if match:
            result.append((int(match.group(1)), path))
    return sorted(result)


def _joint_vector(handle: h5py.File) -> tuple[np.ndarray, str]:
    if "/joint_action/vector" in handle:
        vector = np.asarray(handle["/joint_action/vector"][:], dtype=np.float32)
        return vector.reshape(vector.shape[0], -1), "/joint_action/vector"
    if "/joint_action/arm" in handle and "/joint_action/gripper" in handle:
        arm = np.asarray(handle["/joint_action/arm"][:], dtype=np.float32)
        gripper = np.asarray(handle["/joint_action/gripper"][:], dtype=np.float32).reshape(-1, 1)
        return np.concatenate((arm, gripper), axis=1), "/joint_action/arm+/joint_action/gripper"
    dual_paths = [
        "/joint_action/left_arm",
        "/joint_action/left_gripper",
        "/joint_action/right_arm",
        "/joint_action/right_gripper",
    ]
    if all(path in handle for path in dual_paths):
        parts = [
            np.asarray(handle[dual_paths[0]][:], dtype=np.float32),
            np.asarray(handle[dual_paths[1]][:], dtype=np.float32).reshape(-1, 1),
            np.asarray(handle[dual_paths[2]][:], dtype=np.float32),
            np.asarray(handle[dual_paths[3]][:], dtype=np.float32).reshape(-1, 1),
        ]
        return np.concatenate(parts, axis=1), "+".join(dual_paths)
    raise ValueError("缺少 joint_action/vector，且无法从单臂或双臂 joint_action 字段组合动作")


def _instruction(root: Path, sequence: int, fallback_task: str | None) -> tuple[str | None, str | None]:
    path = root / "instructions" / f"episode{sequence}.json"
    if path.is_file():
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(value, dict):
                value = (
                    value.get("instructions")
                    or value.get("instruction")
                    or value.get("task")
                    or value.get("seen")
                    or value.get("unseen")
                )
            if isinstance(value, list):
                value = next((item for item in value if isinstance(item, str) and item.strip()), None)
            if isinstance(value, str) and value.strip():
                return value.strip(), str(path.relative_to(root))
        except (OSError, json.JSONDecodeError):
            pass
    fallback = str(fallback_task or "").strip()
    return (fallback, "dataset.taskName") if fallback else (None, None)


def _decode_image(dataset: h5py.Dataset, index: int) -> np.ndarray:
    value = dataset[index]
    if isinstance(value, np.ndarray) and value.ndim == 3:
        image = np.asarray(value, dtype=np.uint8)
    elif isinstance(value, (bytes, bytearray, memoryview)):
        image = cv2.imdecode(np.frombuffer(value, dtype=np.uint8), cv2.IMREAD_COLOR)
    else:
        encoded = np.asarray(value, dtype=np.uint8).reshape(-1)
        image = cv2.imdecode(encoded, cv2.IMREAD_COLOR)
    if image is None or image.ndim != 3 or image.shape[2] != 3:
        raise ValueError(f"{dataset.name}[{index}] 无法解码为三通道图像")
    return image


def _camera_datasets(handle: h5py.File) -> dict[str, h5py.Dataset]:
    if "/observation" not in handle:
        raise ValueError("缺少 /observation 相机组")
    result = {}
    for source_name in handle["/observation"].keys():
        path = f"/observation/{source_name}/rgb"
        if path not in handle:
            continue
        target_name = CAMERA_NAMES.get(source_name, source_name.replace("_camera", ""))
        if target_name in result:
            raise ValueError(f"相机名称映射冲突：{source_name} -> {target_name}")
        result[target_name] = handle[path]
    if not result:
        raise ValueError("没有发现 /observation/<camera>/rgb 图像流")
    return result


def inspect_source(root: Path, fallback_task: str | None = None, require_instruction: bool = False) -> dict:
    files = _episode_files(root)
    issues: list[str] = []
    warnings: list[str] = []
    episodes = []
    expected_dimension = None
    expected_cameras = None
    expected_shapes = None
    total_frames = 0
    instruction_files = 0
    instruction_fallbacks = 0
    if not files:
        issues.append("缺少 data/episode*.hdf5")
    for sequence, path in files:
        try:
            with h5py.File(path, "r") as handle:
                joints, joint_source = _joint_vector(handle)
                if joints.ndim != 2 or joints.shape[0] < 2 or joints.shape[1] not in (7, 14):
                    raise ValueError(f"动作 shape 必须为 [N,7] 或 [N,14] 且 N>=2，实际为 {joints.shape}")
                if not np.isfinite(joints).all():
                    raise ValueError("动作数据含 NaN/Inf")
                cameras = _camera_datasets(handle)
                shapes = {}
                for name, dataset in cameras.items():
                    if int(dataset.shape[0]) < int(joints.shape[0] - 1):
                        raise ValueError(f"相机 {name} 仅有 {dataset.shape[0]} 帧，动作需要 {joints.shape[0] - 1} 帧")
                    shapes[name] = list(_decode_image(dataset, 0).shape)
                instruction, instruction_source = _instruction(root, sequence, fallback_task)
                if require_instruction and not (instruction_source or "").startswith("instructions/"):
                    raise ValueError("语言策略要求 instructions/episodeN.json 中存在非空指令")
                if not instruction:
                    raise ValueError("缺少任务文本；需要 instructions/episodeN.json 或数据集 taskName")
                if instruction_source and instruction_source.startswith("instructions/"):
                    instruction_files += 1
                else:
                    instruction_fallbacks += 1
                camera_names = sorted(cameras)
                if expected_dimension is None:
                    expected_dimension = int(joints.shape[1])
                    expected_cameras = camera_names
                    expected_shapes = shapes
                if expected_dimension != int(joints.shape[1]):
                    raise ValueError(f"动作维度与首个 Episode 不一致：{joints.shape[1]} != {expected_dimension}")
                if expected_cameras != camera_names or expected_shapes != shapes:
                    raise ValueError("相机集合或图像分辨率与首个 Episode 不一致")
                converted_frames = int(joints.shape[0] - 1)
                total_frames += converted_frames
                episodes.append({
                    "sequence": sequence,
                    "source": str(path.relative_to(root)),
                    "sourceFrames": int(joints.shape[0]),
                    "convertedFrames": converted_frames,
                    "actionDimension": int(joints.shape[1]),
                    "jointSource": joint_source,
                    "cameras": camera_names,
                    "imageShapes": shapes,
                    "instructionSource": instruction_source,
                })
        except Exception as exc:  # noqa: BLE001 - report every malformed episode together
            issues.append(f"episode{sequence}: {exc}")
    if episodes:
        warnings.append("observation.state 使用当前 joint_action，action 使用下一帧 joint_action；首尾各错开一帧")
    if instruction_fallbacks:
        warnings.append(f"{instruction_fallbacks} 个 Episode 使用数据集 taskName，未使用独立 instructions 文件")
    return {
        "sourceType": "robotwin-hdf5",
        "status": "compatible" if not issues else "unsupported",
        "issues": issues,
        "warnings": warnings,
        "episodeCount": len(episodes),
        "totalFrames": total_frames,
        "actionDimension": expected_dimension,
        "cameras": expected_cameras or [],
        "imageShapes": expected_shapes or {},
        "instructionFiles": instruction_files,
        "instructionFallbacks": instruction_fallbacks,
        "episodes": episodes,
        "stateSemantics": "current_joint_action_target",
        "actionSemantics": "next_joint_action_target",
    }


def _motor_names(dimension: int) -> list[str]:
    if dimension == 7:
        return [*(f"joint_{index + 1}" for index in range(6)), "gripper"]
    return [
        *(f"left_joint_{index + 1}" for index in range(6)),
        "left_gripper",
        *(f"right_joint_{index + 1}" for index in range(6)),
        "right_gripper",
    ]


def convert(root: Path, output: Path, repo_id: str, fps: int, fallback_task: str | None, require_instruction: bool) -> dict:
    if fps <= 0:
        raise ValueError("fps 必须是正整数")
    inspection = inspect_source(root, fallback_task, require_instruction)
    if inspection["status"] != "compatible":
        raise ValueError("；".join(inspection["issues"]))
    if output.exists():
        raise ValueError(f"输出目录已存在：{output}")

    from lerobot.datasets import LeRobotDataset

    dimension = int(inspection["actionDimension"])
    first_shapes = inspection["imageShapes"]
    motors = _motor_names(dimension)
    features = {
        "observation.state": {"dtype": "float32", "shape": (dimension,), "names": [motors]},
        "action": {"dtype": "float32", "shape": (dimension,), "names": [motors]},
    }
    for camera in inspection["cameras"]:
        height, width, channels = first_shapes[camera]
        features[f"observation.images.{camera}"] = {
            "dtype": "image",
            "shape": (height, width, channels),
            "names": ["height", "width", "channel"],
        }
    dataset = LeRobotDataset.create(
        repo_id=repo_id,
        root=output,
        fps=fps,
        robot_type="panthera-6dof-single" if dimension == 7 else "panthera-6dof-dual",
        features=features,
        use_videos=False,
    )
    try:
        for episode in inspection["episodes"]:
            sequence = int(episode["sequence"])
            instruction, _ = _instruction(root, sequence, fallback_task)
            with h5py.File(root / episode["source"], "r") as handle:
                joints, _ = _joint_vector(handle)
                cameras = _camera_datasets(handle)
                for index in range(joints.shape[0] - 1):
                    frame = {
                        "observation.state": joints[index].astype(np.float32),
                        "action": joints[index + 1].astype(np.float32),
                        "task": instruction,
                    }
                    for camera, image_dataset in cameras.items():
                        frame[f"observation.images.{camera}"] = _decode_image(image_dataset, index)
                    dataset.add_frame(frame)
                dataset.save_episode()
        dataset.finalize()
    except Exception:
        dataset.finalize()
        raise
    return validate_output(output, inspection)


def _all_finite(value) -> bool:
    if isinstance(value, dict):
        return all(_all_finite(item) for item in value.values())
    if isinstance(value, list):
        return all(_all_finite(item) for item in value)
    if isinstance(value, (int, float)):
        return math.isfinite(float(value))
    return True


def validate_output(output: Path, expected: dict | None = None) -> dict:
    import pyarrow.parquet as pq

    issues = []
    info_path = output / "meta" / "info.json"
    tasks_path = output / "meta" / "tasks.parquet"
    stats_path = output / "meta" / "stats.json"
    try:
        info = json.loads(info_path.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        info = {}
        issues.append(f"meta/info.json 无法读取：{exc}")
    features = info.get("features") or {}
    for name in ("observation.state", "action"):
        if name not in features:
            issues.append(f"meta/info.json 缺少特征 {name}")
    image_features = sorted(name for name in features if name.startswith("observation.images."))
    if not image_features:
        issues.append("meta/info.json 缺少 observation.images.*")
    if not tasks_path.is_file():
        issues.append("缺少 meta/tasks.parquet")
    else:
        try:
            if pq.read_table(tasks_path).num_rows < 1:
                issues.append("meta/tasks.parquet 没有任务文本")
        except Exception as exc:  # noqa: BLE001
            issues.append(f"meta/tasks.parquet 无法读取：{exc}")
    if stats_path.is_file():
        try:
            if not _all_finite(json.loads(stats_path.read_text(encoding="utf-8"))):
                issues.append("meta/stats.json 含 NaN/Inf")
        except Exception as exc:  # noqa: BLE001
            issues.append(f"meta/stats.json 无法读取：{exc}")

    data_files = sorted((output / "data").glob("**/*.parquet"))
    total_rows = 0
    episode_indices = set()
    for path in data_files:
        try:
            table = pq.read_table(path, columns=["action", "observation.state", "episode_index"])
            total_rows += table.num_rows
            episode_indices.update(int(value.as_py()) for value in table["episode_index"])
            for column_name in ("action", "observation.state"):
                for row in table[column_name].to_pylist():
                    if not all(math.isfinite(float(value)) for value in row):
                        issues.append(f"{path.name} 的 {column_name} 含 NaN/Inf")
                        break
        except Exception as exc:  # noqa: BLE001
            issues.append(f"{path.relative_to(output)} 无法读取：{exc}")
    if not data_files:
        issues.append("缺少 data/**/*.parquet")
    if int(info.get("total_frames", -1)) != total_rows:
        issues.append(f"info.total_frames={info.get('total_frames')} 与 Parquet 行数={total_rows} 不一致")
    if int(info.get("total_episodes", -1)) != len(episode_indices):
        issues.append(f"info.total_episodes={info.get('total_episodes')} 与 Episode 数={len(episode_indices)} 不一致")
    if expected:
        if total_rows != int(expected.get("totalFrames", -1)):
            issues.append(f"输出帧数 {total_rows} 与转换预期 {expected.get('totalFrames')} 不一致")
        if len(episode_indices) != int(expected.get("episodeCount", -1)):
            issues.append(f"输出 Episode 数 {len(episode_indices)} 与转换预期 {expected.get('episodeCount')} 不一致")
        if sorted(name.removeprefix("observation.images.") for name in image_features) != sorted(expected.get("cameras") or []):
            issues.append("输出相机特征与源数据检查结果不一致")
    return {
        "status": "compatible" if not issues else "invalid",
        "issues": issues,
        "totalEpisodes": len(episode_indices),
        "totalFrames": total_rows,
        "actionDimension": (features.get("action") or {}).get("shape", [None])[0],
        "features": sorted(features),
        "dataFiles": len(data_files),
        "tasksFile": tasks_path.is_file(),
        "statsFile": stats_path.is_file(),
        "sourceInspection": expected,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)
    inspect_parser = subparsers.add_parser("inspect")
    inspect_parser.add_argument("source", type=Path)
    inspect_parser.add_argument("--fallback-task", default="")
    inspect_parser.add_argument("--require-instruction", action="store_true")
    convert_parser = subparsers.add_parser("convert")
    convert_parser.add_argument("source", type=Path)
    convert_parser.add_argument("output", type=Path)
    convert_parser.add_argument("--repo-id", required=True)
    convert_parser.add_argument("--fps", required=True, type=int)
    convert_parser.add_argument("--fallback-task", default="")
    convert_parser.add_argument("--require-instruction", action="store_true")
    validate_parser = subparsers.add_parser("validate")
    validate_parser.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.command == "inspect":
        result = inspect_source(args.source.resolve(), args.fallback_task, args.require_instruction)
    elif args.command == "convert":
        result = convert(
            args.source.resolve(),
            args.output.resolve(),
            args.repo_id,
            args.fps,
            args.fallback_task,
            args.require_instruction,
        )
    else:
        result = validate_output(args.output.resolve())
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    if result["status"] not in ("compatible",):
        raise SystemExit(2)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"status": "error", "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        raise
