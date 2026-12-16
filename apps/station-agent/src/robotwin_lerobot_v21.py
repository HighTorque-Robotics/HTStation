#!/usr/bin/env python3
"""Inspect RoboTwin HDF5 datasets and convert them into LeRobot v2.1 format.

This converter uses only standard scientific Python packages (h5py, numpy,
opencv, Pillow, pyarrow) plus ffmpeg for video encoding, so it never depends on
a specific pinned `lerobot` package version and always emits a clean,
standards-compliant LeRobot v2.1 dataset:

  <output>/
  ├── data/chunk-000/episode_000000.parquet
  ├── videos/chunk-000/observation.images.<cam>/episode_000000.mp4  (video mode)
  └── meta/
      ├── info.json
      ├── tasks.jsonl
      ├── episodes.jsonl
      ├── episodes_stats.jsonl
      └── stats.json

Hardened correctness guarantees:
- Episodes are strictly sorted by integer ID (episode2 before episode10) and
  paired strictly with `instructions/episode{N}.json`.
- If `instructions/episode{N}.json` contains `seen`, `seen[0]` is required and
  never silently skipped or substituted when empty.
- Unreplaced template placeholders (`{A}`, `{color}`, etc.) are rejected in
  both preflight and postflight checks.
- Literal semantic slots from `scene_info.json` (e.g. `{A}: "the orange"`,
  `{color}: "green"`) are cross-checked against each episode's prompt.
- Postflight verifies every Parquet row's `task_index -> meta/tasks.jsonl`
  matches `meta/episodes.jsonl` with zero misalignment.
- Episode encoding runs in parallel via ThreadPoolExecutor (OpenCV/Pillow/
  ffmpeg/PyArrow release the GIL) while preserving deterministic ordering.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import cv2
import h5py
import numpy as np
from PIL import Image
import pyarrow as pa
import pyarrow.parquet as pq


CHUNKS_SIZE = 1000
EPISODE_PATTERN = re.compile(r"^episode(\d+)\.hdf5$")
PLACEHOLDER_PATTERN = re.compile(r"\{[A-Za-z0-9_]+\}")
ASSET_ID_PATTERN = re.compile(r"^\d+_")
NON_LITERAL_SLOTS = {"{a}", "{b}"}

CAMERA_PROFILES = {
    "lerobot": {
        "head_camera": "top",
        "wrist_camera": "wrist",
        "left_camera": "left_wrist",
        "right_camera": "right_wrist",
    },
    "openpi": {
        "head_camera": "cam_high",
        "wrist_camera": "cam_wrist",
        "left_camera": "cam_left_wrist",
        "right_camera": "cam_right_wrist",
    },
}


def _episode_files(root: Path) -> list[tuple[int, Path]]:
    result = []
    for path in (root / "data").glob("episode*.hdf5"):
        match = EPISODE_PATTERN.match(path.name)
        if match:
            result.append((int(match.group(1)), path))
    return sorted(result, key=lambda item: item[0])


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


def _has_instruction_dir(root: Path) -> bool:
    inst_dir = root / "instructions"
    return inst_dir.is_dir() and any(inst_dir.glob("episode*.json"))


def _instruction(root: Path, sequence: int, fallback_task: str | None, *, strict_dir: bool = False) -> tuple[str | None, str | None]:
    path = root / "instructions" / f"episode{sequence}.json"
    if path.is_file():
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise ValueError(f"instructions/episode{sequence}.json 解析失败：{exc}") from exc
        if isinstance(payload, dict):
            # 若存在 seen 键，严格以 seen[0] 为准，禁止在 seen 为空时静默跳过或错配。
            if "seen" in payload:
                seen = payload.get("seen")
                if not isinstance(seen, list) or not seen or not isinstance(seen[0], str) or not seen[0].strip():
                    raise ValueError(f"instructions/episode{sequence}.json 的 seen[0] 缺失或为空")
                return seen[0].strip(), str(path.relative_to(root))
            raw = payload.get("instructions") or payload.get("instruction") or payload.get("task")
            if isinstance(raw, list):
                raw = next((item for item in raw if isinstance(item, str) and item.strip()), None)
            if isinstance(raw, str) and raw.strip():
                return raw.strip(), str(path.relative_to(root))
            raise ValueError(f"instructions/episode{sequence}.json 缺少有效指令文本")
        if isinstance(payload, list):
            first = next((item for item in payload if isinstance(item, str) and item.strip()), None)
            if first:
                return first.strip(), str(path.relative_to(root))
            raise ValueError(f"instructions/episode{sequence}.json 指令列表为空")
        if isinstance(payload, str) and payload.strip():
            return payload.strip(), str(path.relative_to(root))
        raise ValueError(f"instructions/episode{sequence}.json 格式无效")
    if strict_dir:
        raise ValueError(f"缺少对应的 instructions/episode{sequence}.json（检测到其他 episode 存在指令文件）")
    fallback = str(fallback_task or "").strip()
    return (fallback, "dataset.taskName") if fallback else (None, None)


def _load_scene_info(root: Path) -> dict:
    path = root / "scene_info.json"
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _normalize_slot_phrase(value: str) -> str:
    text = re.sub(r"\s+", " ", value.strip().lower())
    for article in ("the ", "a ", "an "):
        if text.startswith(article):
            text = text[len(article):].strip()
            break
    return text


def _check_instruction_integrity(instruction: str, sequence: int, scene_info: dict) -> list[str]:
    errors: list[str] = []
    placeholders = PLACEHOLDER_PATTERN.findall(instruction)
    if placeholders:
        errors.append(f"指令含未替换占位符 {sorted(set(placeholders))}：{instruction}")

    ep_scene = scene_info.get(f"episode_{sequence}")
    if isinstance(ep_scene, dict) and isinstance(ep_scene.get("info"), dict):
        lowered_instruction = re.sub(r"\s+", " ", instruction.lower())
        for slot, raw_value in ep_scene["info"].items():
            if slot in NON_LITERAL_SLOTS or not isinstance(raw_value, str):
                continue
            val = raw_value.strip()
            if not val or "/" in val or ASSET_ID_PATTERN.match(val):
                continue
            phrase = _normalize_slot_phrase(val)
            if not phrase:
                continue
            if phrase not in lowered_instruction:
                errors.append(f"scene_info 不一致：{slot}='{val}' 未出现在指令 '{instruction}' 中")
    return errors


def _decode_rgb_image(dataset: h5py.Dataset, index: int) -> np.ndarray:
    """Decode one frame from HDF5 into an (H, W, 3) uint8 RGB array.

    RoboTwin encodes RGB frames directly through cv2.imencode, so cv2.imdecode
    restores the exact original RGB channel order.
    """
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


def _camera_datasets(handle: h5py.File, camera_profile: str = "lerobot") -> dict[str, h5py.Dataset]:
    if "/observation" not in handle:
        raise ValueError("缺少 /observation 相机组")
    mapping = CAMERA_PROFILES.get(camera_profile)
    if mapping is None:
        raise ValueError(f"不支持的相机命名方案：{camera_profile}")
    result = {}
    for source_name in handle["/observation"].keys():
        path = f"/observation/{source_name}/rgb"
        if path not in handle:
            continue
        target_name = mapping.get(source_name, source_name.replace("_camera", ""))
        if target_name in result:
            raise ValueError(f"相机名称映射冲突：{source_name} -> {target_name}")
        result[target_name] = handle[path]
    if not result:
        raise ValueError("没有发现 /observation/<camera>/rgb 图像流")
    return result


def _motor_names(dimension: int) -> list[str]:
    if dimension == 7:
        return [*(f"joint_{index + 1}" for index in range(6)), "gripper"]
    return [
        *(f"left_joint_{index + 1}" for index in range(6)),
        "left_gripper",
        *(f"right_joint_{index + 1}" for index in range(6)),
        "right_gripper",
    ]


def inspect_source(
    root: Path,
    fallback_task: str | None = None,
    require_instruction: bool = False,
    camera_profile: str = "lerobot",
    exclude_episodes: set[int] | None = None,
) -> dict:
    all_files = _episode_files(root)
    excluded = set(exclude_episodes or ())
    files = [(seq, path) for seq, path in all_files if seq not in excluded]
    skipped_sequences = [seq for seq, _ in all_files if seq in excluded]
    strict_instruction_dir = _has_instruction_dir(root)
    scene_info = _load_scene_info(root)
    issues: list[str] = []
    warnings: list[str] = []
    if skipped_sequences:
        warnings.append(f"已按质检排除清单跳过 {len(skipped_sequences)} 条轨迹：{skipped_sequences}")
    episodes = []
    expected_dimension = None
    expected_cameras = None
    expected_shapes = None
    total_frames = 0
    instruction_files = 0
    instruction_fallbacks = 0
    scene_info_checked = 0
    if not files:
        issues.append("缺少可转换的 data/episode*.hdf5（或全部轨迹已被排除）")
    for sequence, path in files:
        try:
            with h5py.File(path, "r") as handle:
                joints, joint_source = _joint_vector(handle)
                if joints.ndim != 2 or joints.shape[0] < 2 or joints.shape[1] not in (7, 14):
                    raise ValueError(f"动作 shape 必须为 [N,7] 或 [N,14] 且 N>=2，实际为 {joints.shape}")
                if not np.isfinite(joints).all():
                    raise ValueError("动作数据含 NaN/Inf")
                cameras = _camera_datasets(handle, camera_profile)
                shapes = {}
                for name, dataset in cameras.items():
                    if int(dataset.shape[0]) < int(joints.shape[0] - 1):
                        raise ValueError(f"相机 {name} 仅有 {dataset.shape[0]} 帧，动作需要 {joints.shape[0] - 1} 帧")
                    shapes[name] = list(_decode_rgb_image(dataset, 0).shape)
                instruction, instruction_source = _instruction(
                    root,
                    sequence,
                    fallback_task,
                    strict_dir=strict_instruction_dir,
                )
                if require_instruction and not (instruction_source or "").startswith("instructions/"):
                    raise ValueError("语言策略要求 instructions/episodeN.json 中存在非空指令")
                if not instruction:
                    raise ValueError("缺少任务文本；需要 instructions/episodeN.json 或数据集 taskName")
                if (instruction_source or "").startswith("instructions/"):
                    instruction_files += 1
                    integrity_errors = _check_instruction_integrity(instruction, sequence, scene_info)
                    if f"episode_{sequence}" in scene_info:
                        scene_info_checked += 1
                    if integrity_errors:
                        raise ValueError("；".join(integrity_errors))
                else:
                    instruction_fallbacks += 1
                    if PLACEHOLDER_PATTERN.search(instruction):
                        raise ValueError(f"任务文本含未替换占位符：{instruction}")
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
                    "instruction": instruction,
                    "instructionSource": instruction_source,
                })
        except Exception as exc:  # noqa: BLE001
            issues.append(f"episode{sequence}: {exc}")
    if episodes:
        warnings.append("observation.state 使用当前 joint_action，action 使用下一帧 joint_action；首尾各错开一帧")
    if instruction_fallbacks:
        warnings.append(f"{instruction_fallbacks} 个 Episode 使用数据集 taskName，未使用独立 instructions 文件")
    return {
        "sourceType": "robotwin-hdf5",
        "targetFormat": "lerobot-v2.1",
        "cameraProfile": camera_profile,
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
        "sceneInfoChecked": scene_info_checked,
        "excludedSequences": skipped_sequences,
        "episodes": episodes,
        "stateSemantics": "current_joint_action_target",
        "actionSemantics": "next_joint_action_target",
    }


def _vector_stats(array: np.ndarray, *, keepdims_1d: bool = False) -> dict:
    arr = np.asarray(array, dtype=np.float64)
    if arr.ndim == 1 and keepdims_1d:
        arr = arr[:, None]
    return {
        "min": arr.min(axis=0).tolist(),
        "max": arr.max(axis=0).tolist(),
        "mean": arr.mean(axis=0).tolist(),
        "std": arr.std(axis=0).tolist(),
        "count": [int(arr.shape[0])],
    }


def _image_stats_from_running(min_c: np.ndarray, max_c: np.ndarray, sum_c: np.ndarray, sq_sum_c: np.ndarray, count: int) -> dict:
    mean = sum_c / max(count, 1)
    var = np.maximum(0.0, (sq_sum_c / max(count, 1)) - mean * mean)
    std = np.sqrt(var)
    return {
        "min": [[[float(v)]] for v in min_c],
        "max": [[[float(v)]] for v in max_c],
        "mean": [[[float(v)]] for v in mean],
        "std": [[[float(v)]] for v in std],
        "count": [int(count)],
    }


def _aggregate_stats(episodes_stats: list[dict]) -> dict:
    if not episodes_stats:
        return {}
    feature_keys = list(episodes_stats[0]["stats"].keys())
    aggregated = {}
    for key in feature_keys:
        total_count = 0
        min_val = None
        max_val = None
        weighted_mean = None
        weighted_m2 = None
        for entry in episodes_stats:
            st = entry["stats"][key]
            n = int(st["count"][0])
            if n <= 0:
                continue
            cur_min = np.asarray(st["min"], dtype=np.float64)
            cur_max = np.asarray(st["max"], dtype=np.float64)
            cur_mean = np.asarray(st["mean"], dtype=np.float64)
            cur_std = np.asarray(st["std"], dtype=np.float64)
            if total_count == 0:
                min_val = cur_min.copy()
                max_val = cur_max.copy()
                weighted_mean = cur_mean.copy()
                weighted_m2 = (cur_std ** 2) * n
                total_count = n
            else:
                min_val = np.minimum(min_val, cur_min)
                max_val = np.maximum(max_val, cur_max)
                delta = cur_mean - weighted_mean
                new_count = total_count + n
                weighted_mean = (weighted_mean * total_count + cur_mean * n) / new_count
                weighted_m2 = weighted_m2 + (cur_std ** 2) * n + (delta ** 2) * (total_count * n / new_count)
                total_count = new_count
        if total_count > 0:
            std_val = np.sqrt(np.maximum(0.0, weighted_m2 / total_count))
            aggregated[key] = {
                "min": min_val.tolist(),
                "max": max_val.tolist(),
                "mean": weighted_mean.tolist(),
                "std": std_val.tolist(),
                "count": [int(total_count)],
            }
    return aggregated


def _encode_rgb_jpeg(image_rgb: np.ndarray) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(image_rgb, mode="RGB").save(buf, format="JPEG", quality=95)
    return buf.getvalue()


class _VideoEncoder:
    def __init__(self, output_path: Path, width: int, height: int, fps: int) -> None:
        self.output_path = output_path
        self.output_path.parent.mkdir(parents=True, exist_ok=True)
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            raise RuntimeError("未找到 ffmpeg，无法编码 LeRobot v2.1 视频（可改用 image 模式）")
        vf = []
        if width % 2 != 0 or height % 2 != 0:
            vf = ["-vf", f"pad={width + (width % 2)}:{height + (height % 2)}:0:0"]
        cmd = [
            ffmpeg,
            "-y",
            "-loglevel",
            "error",
            "-f",
            "rawvideo",
            "-vcodec",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-s",
            f"{width}x{height}",
            "-r",
            str(fps),
            "-i",
            "-",
            *vf,
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-preset",
            "fast",
            "-crf",
            "20",
            "-g",
            str(max(1, min(fps, 30))),
            "-movflags",
            "+faststart",
            str(self.output_path),
        ]
        self._proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)

    def write(self, frame_rgb: np.ndarray) -> None:
        assert self._proc.stdin is not None
        self._proc.stdin.write(np.ascontiguousarray(frame_rgb, dtype=np.uint8).tobytes())

    def close(self) -> None:
        assert self._proc.stdin is not None
        self._proc.stdin.close()
        stderr = self._proc.stderr.read().decode("utf-8", errors="replace") if self._proc.stderr else ""
        code = self._proc.wait()
        if code != 0:
            raise RuntimeError(f"ffmpeg 编码失败 ({self.output_path.name}): {stderr.strip()}")


def _write_jsonl(path: Path, records: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as handle:
        for record in records:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")


def _convert_single_episode(
    *,
    root: Path,
    output: Path,
    ep_idx: int,
    ep_info: dict,
    instruction: str,
    task_index: int,
    global_frame_start: int,
    fps: int,
    dimension: int,
    cameras: list[str],
    first_shapes: dict[str, list[int]],
    use_videos: bool,
    camera_profile: str,
) -> tuple[int, dict, dict, np.ndarray, np.ndarray, int]:
    chunk_idx = ep_idx // CHUNKS_SIZE
    videos_written = 0

    with h5py.File(root / ep_info["source"], "r") as handle:
        joints, _ = _joint_vector(handle)
        cam_datasets = _camera_datasets(handle, camera_profile)
        num_frames = int(joints.shape[0] - 1)
        states = joints[:-1].astype(np.float32)
        actions = joints[1:].astype(np.float32)

        timestamps = (np.arange(num_frames, dtype=np.float32) / float(fps)).astype(np.float32)
        frame_indices = np.arange(num_frames, dtype=np.int64)
        episode_indices = np.full((num_frames,), ep_idx, dtype=np.int64)
        global_indices = np.arange(global_frame_start, global_frame_start + num_frames, dtype=np.int64)
        task_indices = np.full((num_frames,), task_index, dtype=np.int64)

        encoders: dict[str, _VideoEncoder] = {}
        embedded_images: dict[str, list[dict]] = {cam: [] for cam in cameras}
        img_min = {cam: np.full(3, np.inf, dtype=np.float64) for cam in cameras}
        img_max = {cam: np.full(3, -np.inf, dtype=np.float64) for cam in cameras}
        img_sum = {cam: np.zeros(3, dtype=np.float64) for cam in cameras}
        img_sq = {cam: np.zeros(3, dtype=np.float64) for cam in cameras}

        try:
            if use_videos:
                for cam in cameras:
                    h, w, _ = first_shapes[cam]
                    video_rel = Path("videos") / f"chunk-{chunk_idx:03d}" / f"observation.images.{cam}" / f"episode_{ep_idx:06d}.mp4"
                    encoders[cam] = _VideoEncoder(output / video_rel, int(w), int(h), fps)
                    videos_written += 1

            for frame_i in range(num_frames):
                for cam in cameras:
                    rgb = _decode_rgb_image(cam_datasets[cam], frame_i)
                    if use_videos:
                        encoders[cam].write(rgb)
                    else:
                        embedded_images[cam].append({
                            "bytes": _encode_rgb_jpeg(rgb),
                            "path": f"frame_{frame_i:06d}.jpg",
                        })
                    norm = rgb.astype(np.float64) / 255.0
                    img_min[cam] = np.minimum(img_min[cam], norm.min(axis=(0, 1)))
                    img_max[cam] = np.maximum(img_max[cam], norm.max(axis=(0, 1)))
                    img_sum[cam] += norm.mean(axis=(0, 1))
                    img_sq[cam] += (norm * norm).mean(axis=(0, 1))
        finally:
            for encoder in encoders.values():
                encoder.close()

    columns: dict[str, pa.Array] = {
        "observation.state": pa.array(states.tolist(), type=pa.list_(pa.float32(), dimension)),
        "action": pa.array(actions.tolist(), type=pa.list_(pa.float32(), dimension)),
        "timestamp": pa.array(timestamps, type=pa.float32()),
        "frame_index": pa.array(frame_indices, type=pa.int64()),
        "episode_index": pa.array(episode_indices, type=pa.int64()),
        "index": pa.array(global_indices, type=pa.int64()),
        "task_index": pa.array(task_indices, type=pa.int64()),
    }
    if not use_videos:
        image_struct = pa.struct([("bytes", pa.binary()), ("path", pa.string())])
        for cam in cameras:
            columns[f"observation.images.{cam}"] = pa.array(embedded_images[cam], type=image_struct)

    table = pa.table(columns)
    parquet_path = output / "data" / f"chunk-{chunk_idx:03d}" / f"episode_{ep_idx:06d}.parquet"
    parquet_path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(table, parquet_path)

    ep_stats: dict[str, dict] = {
        "observation.state": _vector_stats(states),
        "action": _vector_stats(actions),
        "timestamp": _vector_stats(timestamps, keepdims_1d=True),
        "frame_index": _vector_stats(frame_indices, keepdims_1d=True),
        "episode_index": _vector_stats(episode_indices, keepdims_1d=True),
        "index": _vector_stats(global_indices, keepdims_1d=True),
        "task_index": _vector_stats(task_indices, keepdims_1d=True),
    }
    for cam in cameras:
        ep_stats[f"observation.images.{cam}"] = _image_stats_from_running(
            img_min[cam], img_max[cam], img_sum[cam], img_sq[cam], num_frames
        )

    ep_meta = {
        "episode_index": ep_idx,
        "tasks": [instruction],
        "length": num_frames,
    }
    ep_stats_record = {
        "episode_index": ep_idx,
        "stats": ep_stats,
    }
    return ep_idx, ep_meta, ep_stats_record, states, actions, videos_written


def convert(
    root: Path,
    output: Path,
    repo_id: str,
    fps: int,
    fallback_task: str | None,
    require_instruction: bool,
    storage_mode: str = "video",
    camera_profile: str = "lerobot",
    workers: int | None = None,
    exclude_episodes: set[int] | None = None,
) -> dict:
    if fps <= 0:
        raise ValueError("fps 必须是正整数")
    if storage_mode not in ("video", "image"):
        raise ValueError(f"不支持的存储模式：{storage_mode}（仅支持 video 或 image）")
    inspection = inspect_source(
        root,
        fallback_task,
        require_instruction,
        camera_profile=camera_profile,
        exclude_episodes=exclude_episodes,
    )
    if inspection["status"] != "compatible":
        raise ValueError("；".join(inspection["issues"]))
    if output.exists():
        raise ValueError(f"输出目录已存在：{output}")

    use_videos = storage_mode == "video"
    dimension = int(inspection["actionDimension"])
    cameras = list(inspection["cameras"])
    first_shapes = inspection["imageShapes"]
    motors = _motor_names(dimension)
    robot_type = "panthera-6dof-single" if dimension == 7 else "panthera-6dof-dual"

    (output / "meta").mkdir(parents=True, exist_ok=True)
    (output / "data").mkdir(parents=True, exist_ok=True)

    # 预先按整数编号顺序确定 task_index 与 global_frame_start，保证并发写入结果完全确定。
    task_to_index: dict[str, int] = {}
    work_items = []
    global_frame_index = 0
    for ep_idx, ep_info in enumerate(inspection["episodes"]):
        instruction = ep_info["instruction"]
        if instruction not in task_to_index:
            task_to_index[instruction] = len(task_to_index)
        task_index = task_to_index[instruction]
        work_items.append((ep_idx, ep_info, instruction, task_index, global_frame_index))
        global_frame_index += int(ep_info["convertedFrames"])

    max_workers = workers if (workers is not None and workers > 0) else min(4, max(1, os.cpu_count() or 1))
    max_workers = max(1, min(max_workers, len(work_items)))

    total_work = len(work_items)
    completed_work = 0
    results = []
    if max_workers == 1:
        for ep_idx, ep_info, instruction, task_index, frame_start in work_items:
            results.append(_convert_single_episode(
                root=root,
                output=output,
                ep_idx=ep_idx,
                ep_info=ep_info,
                instruction=instruction,
                task_index=task_index,
                global_frame_start=frame_start,
                fps=fps,
                dimension=dimension,
                cameras=cameras,
                first_shapes=first_shapes,
                use_videos=use_videos,
                camera_profile=camera_profile,
            ))
            completed_work += 1
            print(json.dumps({"type": "progress", "completed": completed_work, "total": total_work}), file=sys.stderr, flush=True)
    else:
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futures = [
                pool.submit(
                    _convert_single_episode,
                    root=root,
                    output=output,
                    ep_idx=ep_idx,
                    ep_info=ep_info,
                    instruction=instruction,
                    task_index=task_index,
                    global_frame_start=frame_start,
                    fps=fps,
                    dimension=dimension,
                    cameras=cameras,
                    first_shapes=first_shapes,
                    use_videos=use_videos,
                    camera_profile=camera_profile,
                )
                for ep_idx, ep_info, instruction, task_index, frame_start in work_items
            ]
            for future in as_completed(futures):
                results.append(future.result())
                completed_work += 1
                print(json.dumps({"type": "progress", "completed": completed_work, "total": total_work}), file=sys.stderr, flush=True)

    results.sort(key=lambda item: item[0])
    episodes_meta = [item[1] for item in results]
    episodes_stats = [item[2] for item in results]
    all_states_for_quantiles = [item[3] for item in results]
    all_actions_for_quantiles = [item[4] for item in results]
    total_videos = sum(item[5] for item in results)

    total_episodes = len(episodes_meta)
    total_chunks = max(1, math.ceil(total_episodes / CHUNKS_SIZE))

    features: dict[str, dict] = {
        "observation.state": {"dtype": "float32", "shape": [dimension], "names": motors},
        "action": {"dtype": "float32", "shape": [dimension], "names": motors},
    }
    for cam in cameras:
        h, w, c = first_shapes[cam]
        if use_videos:
            features[f"observation.images.{cam}"] = {
                "dtype": "video",
                "shape": [int(h), int(w), int(c)],
                "names": ["height", "width", "channels"],
                "info": {
                    "video.fps": float(fps),
                    "video.height": int(h),
                    "video.width": int(w),
                    "video.channels": int(c),
                    "video.codec": "h264",
                    "video.pix_fmt": "yuv420p",
                    "video.is_depth_map": False,
                    "has_audio": False,
                },
            }
        else:
            features[f"observation.images.{cam}"] = {
                "dtype": "image",
                "shape": [int(h), int(w), int(c)],
                "names": ["height", "width", "channels"],
            }
    features.update({
        "timestamp": {"dtype": "float32", "shape": [1], "names": None},
        "frame_index": {"dtype": "int64", "shape": [1], "names": None},
        "episode_index": {"dtype": "int64", "shape": [1], "names": None},
        "index": {"dtype": "int64", "shape": [1], "names": None},
        "task_index": {"dtype": "int64", "shape": [1], "names": None},
    })

    info = {
        "codebase_version": "v2.1",
        "robot_type": robot_type,
        "total_episodes": total_episodes,
        "total_frames": global_frame_index,
        "total_tasks": len(task_to_index),
        "total_videos": total_videos,
        "total_chunks": total_chunks,
        "chunks_size": CHUNKS_SIZE,
        "fps": fps,
        "splits": {"train": f"0:{total_episodes}"},
        "data_path": "data/chunk-{episode_chunk:03d}/episode_{episode_index:06d}.parquet",
        "video_path": "videos/chunk-{episode_chunk:03d}/{video_key}/episode_{episode_index:06d}.mp4" if use_videos else None,
        "features": features,
    }
    (output / "meta" / "info.json").write_text(json.dumps(info, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    tasks_records = [{"task_index": idx, "task": text} for text, idx in sorted(task_to_index.items(), key=lambda kv: kv[1])]
    _write_jsonl(output / "meta" / "tasks.jsonl", tasks_records)
    _write_jsonl(output / "meta" / "episodes.jsonl", episodes_meta)
    _write_jsonl(output / "meta" / "episodes_stats.jsonl", episodes_stats)

    global_stats = _aggregate_stats(episodes_stats)
    if all_states_for_quantiles:
        cat_states = np.concatenate(all_states_for_quantiles, axis=0)
        cat_actions = np.concatenate(all_actions_for_quantiles, axis=0)
        global_stats["observation.state"]["q01"] = np.quantile(cat_states, 0.01, axis=0).tolist()
        global_stats["observation.state"]["q99"] = np.quantile(cat_states, 0.99, axis=0).tolist()
        global_stats["action"]["q01"] = np.quantile(cat_actions, 0.01, axis=0).tolist()
        global_stats["action"]["q99"] = np.quantile(cat_actions, 0.99, axis=0).tolist()
    (output / "meta" / "stats.json").write_text(json.dumps(global_stats, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    return validate_output(output, inspection, source_root=root)


def _all_finite(value) -> bool:
    if isinstance(value, dict):
        return all(_all_finite(item) for item in value.values())
    if isinstance(value, list):
        return all(_all_finite(item) for item in value)
    if isinstance(value, (int, float)):
        return math.isfinite(float(value))
    return True


def _read_jsonl(path: Path) -> list[dict]:
    records = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            records.append(json.loads(line))
    return records


def validate_output(output: Path, expected: dict | None = None, *, source_root: Path | None = None) -> dict:
    issues: list[str] = []
    info_path = output / "meta" / "info.json"
    tasks_path = output / "meta" / "tasks.jsonl"
    episodes_path = output / "meta" / "episodes.jsonl"
    episodes_stats_path = output / "meta" / "episodes_stats.jsonl"
    stats_path = output / "meta" / "stats.json"

    try:
        info = json.loads(info_path.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        info = {}
        issues.append(f"meta/info.json 无法读取：{exc}")

    if info.get("codebase_version") != "v2.1":
        issues.append(f"codebase_version 必须为 v2.1，实际为 {info.get('codebase_version')}")

    features = info.get("features") or {}
    for name in ("observation.state", "action"):
        if name not in features:
            issues.append(f"meta/info.json 缺少特征 {name}")
    image_features = sorted(name for name in features if name.startswith("observation.images."))
    if not image_features:
        issues.append("meta/info.json 缺少 observation.images.*")

    tasks_records = []
    tasks_by_index: dict[int, str] = {}
    placeholder_errors = 0
    if not tasks_path.is_file():
        issues.append("缺少 meta/tasks.jsonl")
    else:
        try:
            tasks_records = _read_jsonl(tasks_path)
            if not tasks_records:
                issues.append("meta/tasks.jsonl 没有任务文本")
            for rec in tasks_records:
                idx = int(rec["task_index"])
                text = str(rec.get("task") or "")
                tasks_by_index[idx] = text
                if PLACEHOLDER_PATTERN.search(text):
                    placeholder_errors += 1
                    issues.append(f"meta/tasks.jsonl task_index={idx} 含未替换占位符：{text}")
        except Exception as exc:  # noqa: BLE001
            issues.append(f"meta/tasks.jsonl 无法读取：{exc}")

    episodes_records = []
    episode_task_map: dict[int, str] = {}
    scene_info = _load_scene_info(source_root) if source_root else {}
    scene_info_mismatches = 0
    expected_episodes_list = (expected or {}).get("episodes") or []
    if not episodes_path.is_file():
        issues.append("缺少 meta/episodes.jsonl")
    else:
        try:
            episodes_records = _read_jsonl(episodes_path)
            for rec in episodes_records:
                ep_idx = int(rec["episode_index"])
                ep_tasks = rec.get("tasks") or []
                prompt = str(ep_tasks[0]) if ep_tasks else ""
                episode_task_map[ep_idx] = prompt
                if not prompt:
                    issues.append(f"meta/episodes.jsonl episode_index={ep_idx} 缺少任务文本")
                elif PLACEHOLDER_PATTERN.search(prompt):
                    placeholder_errors += 1
                    issues.append(f"meta/episodes.jsonl episode_index={ep_idx} 含未替换占位符：{prompt}")
                if scene_info and ep_idx < len(expected_episodes_list):
                    seq = int(expected_episodes_list[ep_idx]["sequence"])
                    errs = _check_instruction_integrity(prompt, seq, scene_info)
                    if errs:
                        scene_info_mismatches += len(errs)
                        issues.extend(f"episode_{ep_idx:06d} (source episode{seq}): {err}" for err in errs)
        except Exception as exc:  # noqa: BLE001
            issues.append(f"meta/episodes.jsonl 无法读取：{exc}")

    episodes_stats_records = []
    if not episodes_stats_path.is_file():
        issues.append("缺少 meta/episodes_stats.jsonl")
    else:
        try:
            episodes_stats_records = _read_jsonl(episodes_stats_path)
            if not _all_finite(episodes_stats_records):
                issues.append("meta/episodes_stats.jsonl 含 NaN/Inf")
        except Exception as exc:  # noqa: BLE001
            issues.append(f"meta/episodes_stats.jsonl 无法读取：{exc}")

    if stats_path.is_file():
        try:
            if not _all_finite(json.loads(stats_path.read_text(encoding="utf-8"))):
                issues.append("meta/stats.json 含 NaN/Inf")
        except Exception as exc:  # noqa: BLE001
            issues.append(f"meta/stats.json 无法读取：{exc}")

    data_files = sorted((output / "data").glob("**/*.parquet"))
    total_rows = 0
    episode_indices: set[int] = set()
    parquet_task_index_mismatches = 0
    for path in data_files:
        try:
            table = pq.read_table(path, columns=["action", "observation.state", "episode_index", "task_index"])
            total_rows += table.num_rows
            ep_col = [int(value.as_py()) for value in table["episode_index"]]
            task_col = [int(value.as_py()) for value in table["task_index"]]
            episode_indices.update(ep_col)
            for ep_idx, t_idx in zip(ep_col, task_col):
                mapped = tasks_by_index.get(t_idx)
                expected_prompt = episode_task_map.get(ep_idx)
                if mapped is None or (expected_prompt is not None and mapped != expected_prompt):
                    parquet_task_index_mismatches += 1
                    issues.append(
                        f"{path.name} episode_index={ep_idx} 的 task_index={t_idx} 映射 '{mapped}' 与 episodes.jsonl '{expected_prompt}' 不一致"
                    )
                    break
            for column_name in ("action", "observation.state"):
                for row in table[column_name].to_pylist():
                    if not all(math.isfinite(float(value)) for value in row):
                        issues.append(f"{path.name} 的 {column_name} 含 NaN/Inf")
                        break
        except Exception as exc:  # noqa: BLE001
            issues.append(f"{path.relative_to(output)} 无法读取：{exc}")

    if not data_files:
        issues.append("缺少 data/**/*.parquet")

    video_features = [name for name in image_features if (features.get(name) or {}).get("dtype") == "video"]
    video_files = sorted((output / "videos").glob("**/*.mp4")) if (output / "videos").is_dir() else []
    if video_features:
        expected_videos = len(video_features) * len(episode_indices)
        if len(video_files) != expected_videos:
            issues.append(f"视频文件数量 {len(video_files)} 与预期 {expected_videos} 不一致")

    if int(info.get("total_frames", -1)) != total_rows:
        issues.append(f"info.total_frames={info.get('total_frames')} 与 Parquet 行数={total_rows} 不一致")
    if int(info.get("total_episodes", -1)) != len(episode_indices):
        issues.append(f"info.total_episodes={info.get('total_episodes')} 与 Episode 数={len(episode_indices)} 不一致")
    if len(episodes_records) != len(episode_indices):
        issues.append(f"meta/episodes.jsonl 条数={len(episodes_records)} 与 Episode 数={len(episode_indices)} 不一致")
    if len(episodes_stats_records) != len(episode_indices):
        issues.append(f"meta/episodes_stats.jsonl 条数={len(episodes_stats_records)} 与 Episode 数={len(episode_indices)} 不一致")

    if expected:
        if total_rows != int(expected.get("totalFrames", -1)):
            issues.append(f"输出帧数 {total_rows} 与转换预期 {expected.get('totalFrames')} 不一致")
        if len(episode_indices) != int(expected.get("episodeCount", -1)):
            issues.append(f"输出 Episode 数 {len(episode_indices)} 与转换预期 {expected.get('episodeCount')} 不一致")
        if sorted(name.removeprefix("observation.images.") for name in image_features) != sorted(expected.get("cameras") or []):
            issues.append("输出相机特征与源数据检查结果不一致")

    return {
        "status": "compatible" if not issues else "invalid",
        "format": "lerobot-v2.1",
        "codebaseVersion": info.get("codebase_version"),
        "storageMode": "video" if video_features else "image",
        "issues": issues,
        "totalEpisodes": len(episode_indices),
        "totalFrames": total_rows,
        "totalTasks": len(tasks_records),
        "totalVideos": len(video_files),
        "actionDimension": (features.get("action") or {}).get("shape", [None])[0],
        "features": sorted(features),
        "dataFiles": len(data_files),
        "tasksFile": tasks_path.is_file(),
        "episodesFile": episodes_path.is_file(),
        "episodesStatsFile": episodes_stats_path.is_file(),
        "statsFile": stats_path.is_file(),
        "instructionChecks": {
            "placeholderErrors": placeholder_errors,
            "sceneInfoChecked": int((expected or {}).get("sceneInfoChecked", 0)),
            "sceneInfoMismatches": scene_info_mismatches,
            "parquetTaskIndexMismatches": parquet_task_index_mismatches,
        },
        "sourceInspection": expected,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)

    inspect_parser = subparsers.add_parser("inspect")
    inspect_parser.add_argument("source", type=Path)
    inspect_parser.add_argument("--fallback-task", default="")
    inspect_parser.add_argument("--require-instruction", action="store_true")
    inspect_parser.add_argument("--camera-profile", default="lerobot", choices=sorted(CAMERA_PROFILES))
    inspect_parser.add_argument("--exclude-episodes", default="")

    convert_parser = subparsers.add_parser("convert")
    convert_parser.add_argument("source", type=Path)
    convert_parser.add_argument("output", type=Path)
    convert_parser.add_argument("--repo-id", required=True)
    convert_parser.add_argument("--fps", required=True, type=int)
    convert_parser.add_argument("--fallback-task", default="")
    convert_parser.add_argument("--require-instruction", action="store_true")
    convert_parser.add_argument("--storage-mode", default="video", choices=("video", "image"))
    convert_parser.add_argument("--camera-profile", default="lerobot", choices=sorted(CAMERA_PROFILES))
    convert_parser.add_argument("--workers", type=int, default=0)
    convert_parser.add_argument("--exclude-episodes", default="")

    validate_parser = subparsers.add_parser("validate")
    validate_parser.add_argument("output", type=Path)
    validate_parser.add_argument("--source", type=Path, default=None)

    args = parser.parse_args()
    excluded_set: set[int] = set()
    if getattr(args, "exclude_episodes", ""):
        for token in str(args.exclude_episodes).split(","):
            token = token.strip()
            if token:
                excluded_set.add(int(token))
    if args.command == "inspect":
        result = inspect_source(
            args.source.resolve(),
            args.fallback_task,
            args.require_instruction,
            camera_profile=args.camera_profile,
            exclude_episodes=excluded_set,
        )
    elif args.command == "convert":
        result = convert(
            args.source.resolve(),
            args.output.resolve(),
            args.repo_id,
            args.fps,
            args.fallback_task,
            args.require_instruction,
            storage_mode=args.storage_mode,
            camera_profile=args.camera_profile,
            workers=args.workers or None,
            exclude_episodes=excluded_set,
        )
    else:
        result = validate_output(args.output.resolve(), source_root=args.source.resolve() if args.source else None)
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    if result["status"] not in ("compatible",):
        raise SystemExit(2)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"status": "error", "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        raise
