#!/usr/bin/env python3
"""Track A Dataset Quality Control Engine (L1–L4 + Contact Sheet).

Supports:
  - RoboTwin raw HDF5 datasets (`data/episode*.hdf5` + `instructions/` + `scene_info.json` + `physics_validation/`)
  - LeRobot v2.1 datasets (`meta/info.json`, `meta/tasks.jsonl`, `meta/episodes.jsonl`, `data/**/*.parquet`, `videos/**/*.mp4`)
  - LeRobot v3 datasets (`meta/info.json`, `meta/tasks.parquet`, `data/**/*.parquet`, `videos/**/*.mp4`)

Produces a `DatasetQcReport` JSON conforming to HTStation v2 contracts and
extracts lightweight Contact Sheet thumbnails (`t0`, `mid`, `end`) per episode
and camera into `--artifacts-dir` for fast human visual inspection.

Design principle: present rich structured evidence and sort visual anomalies
to the top; never auto-delete source episodes based on brittle semantic CV rules.
"""

from __future__ import annotations

import argparse
import io
import json
import math
import re
import sys
from collections import Counter
from pathlib import Path

import cv2
import h5py
import numpy as np
from PIL import Image
import pyarrow.parquet as pq

try:
    import av  # type: ignore
except ImportError:
    av = None

# Panthera-HT V1.1.0 URDF revolute joint limits (radians), J1..J6
PANTHERA_JOINT_LIMITS: list[tuple[float, float]] = [
    (-2.70526, 2.70526),  # joint1
    (0.0, 3.14159),       # joint2
    (0.0, 4.2),           # joint3
    (-1.57080, 1.57080),  # joint4
    (-1.74533, 1.74533),  # joint5
    (-2.79253, 2.79253),  # joint6
]
JOINT_LIMIT_MARGIN_RAD = 0.08
JOINT_LIMIT_MARGIN_RATIO = 0.05
PRIORITY_JOINTS = {1, 2, 4, 5}  # 0-based indices for J2, J3, J5, J6

EPISODE_HDF5_RE = re.compile(r"^episode(\d+)\.hdf5$")
PLACEHOLDER_RE = re.compile(r"\{[A-Za-z0-9_]+\}")
ASSET_ID_RE = re.compile(r"^\d+_")
NON_LITERAL_SLOTS = {"{a}", "{b}"}
TRIVIAL_REAL_PROMPTS = {"test", "tmp", "temp", "todo", "demo", "xxx", "aaa", "none", "null", "n/a"}
THUMBNAIL_MAX_WIDTH = 280


def _motor_names(dim: int) -> list[str]:
    if dim == 7:
        return [*(f"J{i + 1}" for i in range(6)), "gripper"]
    if dim == 14:
        return [
            *(f"L_J{i + 1}" for i in range(6)),
            "L_gripper",
            *(f"R_J{i + 1}" for i in range(6)),
            "R_gripper",
        ]
    return [f"dim_{i}" for i in range(dim)]


def _read_jsonl(path: Path) -> list[dict]:
    records = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            records.append(json.loads(line))
    return records


def _load_scene_info(root: Path) -> dict:
    path = root / "scene_info.json"
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _load_physics_validation(root: Path) -> dict[int, dict]:
    result: dict[int, dict] = {}
    pv_dir = root / "physics_validation"
    if not pv_dir.is_dir():
        return result
    for path in sorted(pv_dir.glob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        match = re.search(r"episode[_-]?(\d+)", path.stem)
        if match and isinstance(data, dict):
            result[int(match.group(1))] = data
        elif isinstance(data, dict) and isinstance(data.get("episodes"), list):
            for entry in data["episodes"]:
                if isinstance(entry, dict) and entry.get("episode") is not None:
                    result[int(entry["episode"])] = entry
    return result


def _normalize_slot_phrase(value: str) -> str:
    text = re.sub(r"\s+", " ", value.strip().lower())
    for article in ("the ", "a ", "an "):
        if text.startswith(article):
            text = text[len(article):].strip()
            break
    return text


def _check_scene_alignment(instruction: str, sequence: int, scene_info: dict) -> tuple[bool, list[str]]:
    ep_scene = scene_info.get(f"episode_{sequence}")
    if not isinstance(ep_scene, dict) or not isinstance(ep_scene.get("info"), dict):
        return False, []
    lowered = re.sub(r"\s+", " ", instruction.lower())
    errors: list[str] = []
    for slot, raw_value in ep_scene["info"].items():
        if slot in NON_LITERAL_SLOTS or not isinstance(raw_value, str):
            continue
        val = raw_value.strip()
        if not val or "/" in val or ASSET_ID_RE.match(val):
            continue
        phrase = _normalize_slot_phrase(val)
        if phrase and phrase not in lowered:
            errors.append(f"{slot}='{val}' 未出现在指令中")
    return True, errors


def _decode_hdf5_rgb(dataset: h5py.Dataset, index: int) -> np.ndarray | None:
    try:
        value = dataset[index]
        if isinstance(value, np.ndarray) and value.ndim == 3:
            img = np.asarray(value, dtype=np.uint8)
        elif isinstance(value, (bytes, bytearray, memoryview)):
            img = cv2.imdecode(np.frombuffer(value, dtype=np.uint8), cv2.IMREAD_COLOR)
        else:
            img = cv2.imdecode(np.asarray(value, dtype=np.uint8).reshape(-1), cv2.IMREAD_COLOR)
        if img is None or img.ndim != 3 or img.shape[2] != 3:
            return None
        return img
    except Exception:  # noqa: BLE001
        return None


def _read_video_frames_by_timestamps(video_path: Path, slot_timestamps: dict[str, float]) -> dict[str, np.ndarray]:
    """Decode frames at target timestamps (seconds). Uses PyAV first for AV1/MP4 accuracy."""
    if not video_path.is_file() or not slot_timestamps:
        return {}
    result: dict[str, np.ndarray] = {}
    if av is not None:
        try:
            with av.open(str(video_path)) as container:
                stream = container.streams.video[0]
                tb = float(stream.time_base)
                duration_s = float(stream.duration * stream.time_base) if stream.duration is not None else None
                for slot, raw_ts in slot_timestamps.items():
                    ts = max(0.0, float(raw_ts))
                    if duration_s is not None:
                        ts = min(ts, max(0.0, duration_s - 0.01))
                    seek_pts = int(ts / tb) if tb > 0 else 0
                    try:
                        container.seek(seek_pts, stream=stream, backward=True)
                    except Exception:  # noqa: BLE001
                        container.seek(0)
                    chosen = None
                    for frame in container.decode(video=0):
                        ft = float(frame.pts * stream.time_base) if frame.pts is not None else 0.0
                        chosen = frame
                        if ft + 1e-3 >= ts:
                            break
                    if chosen is not None:
                        result[slot] = chosen.to_ndarray(format="rgb24")
            if result:
                return result
        except Exception:  # noqa: BLE001
            result = {}

    cap = cv2.VideoCapture(str(video_path))
    try:
        if not cap.isOpened():
            return {}
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        for slot, raw_ts in slot_timestamps.items():
            idx = int(round(max(0.0, float(raw_ts)) * fps))
            if total > 0:
                idx = max(0, min(total - 1, idx))
            cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
            ok, frame_bgr = cap.read()
            if ok and frame_bgr is not None:
                result[slot] = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
        return result
    finally:
        cap.release()


def _read_video_frames_by_indices(video_path: Path, slot_indices: dict[str, int], fps: float = 30.0) -> dict[str, np.ndarray]:
    if not video_path.is_file() or not slot_indices:
        return {}
    safe_fps = fps if fps and fps > 0 else 30.0
    ts_map = {slot: max(0, int(idx)) / safe_fps for slot, idx in slot_indices.items()}
    frames = _read_video_frames_by_timestamps(video_path, ts_map)
    if frames:
        return frames
    cap = cv2.VideoCapture(str(video_path))
    try:
        if not cap.isOpened():
            return {}
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        result: dict[str, np.ndarray] = {}
        for slot, idx in slot_indices.items():
            target = max(0, min(max(total - 1, 0), int(idx))) if total > 0 else max(0, int(idx))
            cap.set(cv2.CAP_PROP_POS_FRAMES, target)
            ok, frame_bgr = cap.read()
            if ok and frame_bgr is not None:
                result[slot] = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
        return result
    finally:
        cap.release()


def _decode_parquet_image_rgb(cell) -> np.ndarray | None:
    if not isinstance(cell, dict) or not cell.get("bytes"):
        return None
    try:
        img = Image.open(io.BytesIO(cell["bytes"])).convert("RGB")
        return np.asarray(img, dtype=np.uint8)
    except Exception:  # noqa: BLE001
        return None


def _save_thumbnail(rgb: np.ndarray, dest: Path) -> str:
    dest.parent.mkdir(parents=True, exist_ok=True)
    h, w = rgb.shape[:2]
    if w > THUMBNAIL_MAX_WIDTH:
        new_h = max(1, int(round(h * (THUMBNAIL_MAX_WIDTH / w))))
        rgb = cv2.resize(rgb, (THUMBNAIL_MAX_WIDTH, new_h), interpolation=cv2.INTER_AREA)
    Image.fromarray(rgb, mode="RGB").save(dest, format="JPEG", quality=82, optimize=True)
    return dest.name


def _frame_visual_metrics(rgb: np.ndarray) -> dict:
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    brightness = float(gray.mean())
    std = float(gray.std())
    blur = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    dark_ratio = float((gray < 12).mean())
    bright_ratio = float((gray > 245).mean())
    return {
        "brightness": round(brightness, 2),
        "contrast": round(std, 2),
        "blurVar": round(blur, 2),
        "darkRatio": round(dark_ratio, 4),
        "brightRatio": round(bright_ratio, 4),
    }


def _evaluate_visual_anomalies(sampled_frames: dict[str, np.ndarray]) -> dict:
    """Compute generic, task-agnostic visual anomaly indicators for sorting."""
    flags: list[str] = []
    score = 0.0
    frame_metrics: dict[str, dict] = {}
    for slot, rgb in sampled_frames.items():
        m = _frame_visual_metrics(rgb)
        frame_metrics[slot] = m
        if m["brightness"] < 18.0 or m["darkRatio"] > 0.85:
            flags.append(f"{slot}:黑屏或严重过暗")
            score += 40.0
        elif m["brightness"] > 238.0 or m["brightRatio"] > 0.75:
            flags.append(f"{slot}:严重过曝")
            score += 30.0
        if m["blurVar"] < 5.0:
            flags.append(f"{slot}:画面严重模糊或空白")
            score += 20.0
    ordered = [sampled_frames[k] for k in ("t0", "mid", "end") if k in sampled_frames]
    if len(ordered) >= 2:
        diffs = []
        for left, right in zip(ordered, ordered[1:]):
            if left.shape == right.shape:
                diffs.append(float(np.abs(left.astype(np.float32) - right.astype(np.float32)).mean()))
        if diffs and max(diffs) < 0.8:
            flags.append("画面疑似冻结/重复帧")
            score += 35.0
    return {
        "anomalyScore": round(score, 2),
        "flags": sorted(set(flags)),
        "metrics": frame_metrics,
    }


def _classify_gripper_curve(
    g: np.ndarray,
    *,
    gripper_scale: str,
    adaptive_open_ref: float,
    valid_min: float,
    valid_max: float,
    empty_threshold: float,
    unclosed_threshold: float,
    horizon: int,
) -> dict:
    n = int(len(g))
    if n == 0:
        return {"outcome": "unknown", "released": False}
    start = float(g[0])
    min_idx = int(np.argmin(g))
    min_val = float(g[min_idx])
    after = g[min_idx:]
    max_after_rel = int(np.argmax(after)) if len(after) else 0
    max_after_idx = min_idx + max_after_rel
    max_after_val = float(after[max_after_rel]) if len(after) else min_val
    end = float(g[-1])
    span = float(g.max() - g.min())

    if gripper_scale == "real_rad_0_2":
        if min_val < empty_threshold:
            outcome = "empty_close"
        elif min_val <= valid_max and min_val >= valid_min:
            outcome = "valid_grasp"
        elif min_val < valid_min:
            # Between empty_threshold and valid_min (e.g. [0.50, 0.75]) -> tight grasp / borderline
            outcome = "valid_grasp"
        else:
            outcome = "unclosed"
        released = bool(max_after_val >= unclosed_threshold and (max_after_val - min_val) >= 0.35)
        closed_threshold = valid_max
        open_threshold = unclosed_threshold
    elif gripper_scale == "real_adaptive":
        # Real robot with calibrated non-[0,2] stroke (e.g. [0.03, 0.56] rad or normalized encoder)
        open_ref = max(float(adaptive_open_ref), float(g.max()), 0.2)
        min_span = max(0.08, 0.15 * open_ref)
        closed_threshold = open_ref * 0.65
        open_threshold = open_ref * 0.80
        if span < min_span:
            outcome = "unclosed"
        elif min_val <= closed_threshold:
            outcome = "valid_grasp"
        else:
            outcome = "unclosed"
        released = bool(max_after_val >= open_threshold and (max_after_val - min_val) >= min_span)
    else:
        # Normalized [0, 1] RoboTwin sim gripper: 1.0 = open, 0.0 = closed.
        if span < 0.15:
            outcome = "unclosed"
        elif min_val <= 0.35:
            outcome = "valid_grasp"
        else:
            outcome = "unclosed"
        released = bool(max_after_val >= 0.65 and (max_after_val - min_val) >= 0.35)
        closed_threshold = 0.35
        open_threshold = 0.65

    # Action-Chunk terminal completion around grasp (min_idx) and release (max_after_idx)
    grasp_start = max(0, min_idx - horizon)
    grasp_window = g[grasp_start:min(n, min_idx + 1)]
    grasp_terminal_closed = bool(len(grasp_window) > 0 and float(grasp_window[-1]) <= closed_threshold)

    place_start = max(min_idx, max_after_idx - horizon)
    place_window = g[place_start:min(n, max_after_idx + 1)]
    place_terminal_opened = bool(released and len(place_window) > 0 and float(place_window[-1]) >= open_threshold)

    return {
        "scale": gripper_scale,
        "start": round(start, 4),
        "min": round(min_val, 4),
        "minIdx": min_idx,
        "maxAfterMin": round(max_after_val, 4),
        "maxAfterMinIdx": max_after_idx,
        "end": round(end, 4),
        "span": round(span, 4),
        "outcome": outcome,
        "released": released,
        "graspTerminalClosed": grasp_terminal_closed,
        "placeTerminalOpened": place_terminal_opened,
    }


def _episode_chunk_metrics(states: np.ndarray, actions: np.ndarray, horizon: int, *, domain: str = "sim") -> dict:
    n = int(len(actions))
    if n == 0:
        return {
            "frames": 0,
            "validAnchorCount": 0,
            "validAnchorRate": 0.0,
            "boundaryClampCount": 0,
            "boundaryClampRate": 0.0,
            "staticFrameCount": 0,
            "staticFrameRate": 0.0,
            "leadingIdleFrames": 0,
            "trailingIdleFrames": 0,
            "idleDeadtimeRate": 0.0,
        }
    # Frame t is a valid full-horizon anchor if t + horizon <= n
    valid_anchors = max(0, n - horizon + 1) if n >= horizon else 0
    # Trailing frames where an action chunk of length H would overshoot episode end and be clamped
    boundary_clamped = min(n, max(0, horizon - 1))
    # Motion threshold: real servo encoders have ~0.002-0.004 rad micro-jitter even at rest
    motion_eps = 0.005 if domain == "real" else 1e-4
    ref_arr = states if (states.ndim == 2 and len(states) >= 2) else actions
    if len(ref_arr) >= 2:
        step_delta = np.max(np.abs(np.diff(ref_arr, axis=0)), axis=1)
        is_static = step_delta < motion_eps
        static_frames = int(is_static.sum())
        moving_indices = np.flatnonzero(~is_static)
        if len(moving_indices) == 0:
            leading_idle = n
            trailing_idle = 0
        else:
            leading_idle = int(moving_indices[0])
            trailing_idle = max(0, (len(is_static) - 1) - int(moving_indices[-1]))
    else:
        static_frames = 0
        leading_idle = 0
        trailing_idle = 0
    deadtime = min(n, leading_idle + trailing_idle)
    return {
        "frames": n,
        "validAnchorCount": valid_anchors,
        "validAnchorRate": round(valid_anchors / n, 4),
        "boundaryClampCount": boundary_clamped,
        "boundaryClampRate": round(boundary_clamped / n, 4),
        "staticFrameCount": static_frames,
        "staticFrameRate": round(static_frames / max(1, n - 1), 4),
        "leadingIdleFrames": leading_idle,
        "trailingIdleFrames": trailing_idle,
        "idleDeadtimeRate": round(deadtime / n, 4),
    }


def _evaluate_timestamp_telemetry(timestamps: np.ndarray, nominal_fps: float | None) -> dict:
    if timestamps.size < 2:
        return {"checked": False}
    dts = np.diff(timestamps.astype(np.float64))
    non_monotonic = int((dts <= 0).sum())
    positive = dts[dts > 0]
    if positive.size == 0:
        return {"checked": True, "nonMonotonicCount": non_monotonic, "dropFrameCount": 0, "dropFrameRate": 0.0}
    expected_dt = (1.0 / float(nominal_fps)) if (nominal_fps and nominal_fps > 0) else float(np.median(positive))
    drop_threshold = expected_dt * 1.8
    drop_count = int((positive > drop_threshold).sum())
    mean_dt = float(positive.mean())
    effective_fps = (1.0 / mean_dt) if mean_dt > 0 else 0.0
    return {
        "checked": True,
        "nominalFps": round(float(nominal_fps), 2) if nominal_fps else round(1.0 / expected_dt, 2),
        "effectiveFps": round(effective_fps, 2),
        "medianDtMs": round(float(np.median(positive)) * 1000.0, 2),
        "p99DtMs": round(float(np.quantile(positive, 0.99)) * 1000.0, 2),
        "maxDtMs": round(float(positive.max()) * 1000.0, 2),
        "nonMonotonicCount": non_monotonic,
        "dropFrameCount": drop_count,
        "dropFrameRate": round(drop_count / max(1, int(dts.size)), 4),
    }


def _resolve_domain(requested: str, fmt: str, root: Path, info: dict, max_gripper_val: float) -> str:
    if requested in ("sim", "real"):
        return requested
    if fmt == "robotwin-hdf5":
        return "sim"
    conv_path = root / "meta" / "htstation_conversion.json"
    if conv_path.is_file():
        try:
            conv = json.loads(conv_path.read_text(encoding="utf-8"))
            if conv.get("sourceType") == "robotwin-hdf5":
                return "sim"
            if conv.get("sourceType") == "lerobot-v3":
                return "real"
        except (OSError, json.JSONDecodeError):
            pass
    robot_type = str(info.get("robot_type") or "").lower()
    if any(tok in robot_type for tok in ("follower", "real", "leader", "teleop")):
        return "real"
    if fmt == "lerobot-v3":
        return "real"
    if max_gripper_val > 1.15:
        return "real"
    return "sim"


def _is_trivial_real_prompt(prompt: str) -> bool:
    cleaned = prompt.strip()
    if not cleaned or len(cleaned) < 3:
        return True
    if cleaned.isdigit():
        return True
    return cleaned.lower() in TRIVIAL_REAL_PROMPTS


def _detect_format(root: Path) -> str:
    if (root / "data").is_dir() and any((root / "data").glob("episode*.hdf5")):
        return "robotwin-hdf5"
    info_path = root / "meta" / "info.json"
    if info_path.is_file():
        try:
            info = json.loads(info_path.read_text(encoding="utf-8"))
            ver = str(info.get("codebase_version") or "")
            if ver.startswith("v2"):
                return "lerobot-v2.1"
            if ver.startswith("v3") or ver.startswith("3"):
                return "lerobot-v3"
        except (OSError, json.JSONDecodeError):
            pass
    if (root / "meta" / "episodes.jsonl").is_file():
        return "lerobot-v2.1"
    if (root / "meta" / "tasks.parquet").is_file():
        return "lerobot-v3"
    return "unknown"


def _extract_robotwin_episode(root: Path, sequence: int, path: Path, scene_info: dict, physics_map: dict) -> dict:
    issues: list[str] = []
    with h5py.File(path, "r") as handle:
        if "/joint_action/vector" in handle:
            vec = np.asarray(handle["/joint_action/vector"][:], dtype=np.float32)
            vec = vec.reshape(vec.shape[0], -1)
        elif "/joint_action/arm" in handle and "/joint_action/gripper" in handle:
            arm = np.asarray(handle["/joint_action/arm"][:], dtype=np.float32)
            grip = np.asarray(handle["/joint_action/gripper"][:], dtype=np.float32).reshape(-1, 1)
            vec = np.concatenate((arm, grip), axis=1)
        else:
            dual_paths = [
                "/joint_action/left_arm",
                "/joint_action/left_gripper",
                "/joint_action/right_arm",
                "/joint_action/right_gripper",
            ]
            if not all(p in handle for p in dual_paths):
                raise ValueError("缺少 joint_action 数据")
            vec = np.concatenate([
                np.asarray(handle[dual_paths[0]][:], dtype=np.float32),
                np.asarray(handle[dual_paths[1]][:], dtype=np.float32).reshape(-1, 1),
                np.asarray(handle[dual_paths[2]][:], dtype=np.float32),
                np.asarray(handle[dual_paths[3]][:], dtype=np.float32).reshape(-1, 1),
            ], axis=1)

        if vec.ndim != 2 or vec.shape[0] < 2:
            raise ValueError(f"动作帧数不足：{vec.shape}")
        nan_count = int((~np.isfinite(vec)).sum())
        if nan_count:
            issues.append(f"含 {nan_count} 个 NaN/Inf 数值")

        states = vec[:-1]
        actions = vec[1:]

        # Extract endpose z height if present
        z_series = []
        for ep_key in ("/endpose/arm", "/endpose/left_endpose", "/endpose/right_endpose"):
            if ep_key in handle:
                arr = np.asarray(handle[ep_key][:], dtype=np.float32)
                if arr.ndim == 2 and arr.shape[1] >= 3:
                    z_series.append(arr[:, 2])
        min_z = float(min(z.min() for z in z_series)) if z_series else None
        max_z = float(max(z.max() for z in z_series)) if z_series else None

        # Sample frames t0 / mid / end per camera
        sampled_cameras: dict[str, dict[str, np.ndarray]] = {}
        camera_frame_counts: dict[str, int] = {}
        if "/observation" in handle:
            for cam_name in sorted(handle["/observation"].keys()):
                rgb_path = f"/observation/{cam_name}/rgb"
                if rgb_path not in handle:
                    continue
                ds = handle[rgb_path]
                n_img = int(ds.shape[0])
                camera_frame_counts[cam_name] = n_img
                if n_img < len(states):
                    issues.append(f"相机 {cam_name} 帧数({n_img}) 少于状态帧数({len(states)})")
                if n_img > 0:
                    indices = {"t0": 0, "mid": n_img // 2, "end": n_img - 1}
                    frames = {}
                    for slot, idx in indices.items():
                        rgb = _decode_hdf5_rgb(ds, idx)
                        if rgb is not None:
                            frames[slot] = rgb
                    if frames:
                        sampled_cameras[cam_name] = frames

    # Instruction
    inst_path = root / "instructions" / f"episode{sequence}.json"
    instruction = ""
    instruction_source = None
    if inst_path.is_file():
        instruction_source = f"instructions/episode{sequence}.json"
        try:
            payload = json.loads(inst_path.read_text(encoding="utf-8"))
            if isinstance(payload, dict):
                if "seen" in payload:
                    seen = payload.get("seen")
                    if isinstance(seen, list) and seen and isinstance(seen[0], str) and seen[0].strip():
                        instruction = seen[0].strip()
                    else:
                        issues.append("instructions seen[0] 缺失或为空")
                else:
                    raw = payload.get("instructions") or payload.get("instruction") or payload.get("task")
                    if isinstance(raw, list):
                        raw = next((item for item in raw if isinstance(item, str) and item.strip()), "")
                    instruction = str(raw or "").strip()
            elif isinstance(payload, list) and payload:
                instruction = str(payload[0]).strip()
            elif isinstance(payload, str):
                instruction = payload.strip()
        except Exception as exc:  # noqa: BLE001
            issues.append(f"指令文件解析失败：{exc}")
    else:
        issues.append(f"缺少 instructions/episode{sequence}.json")

    placeholders = PLACEHOLDER_RE.findall(instruction) if instruction else []
    if placeholders:
        issues.append(f"指令含未替换占位符 {sorted(set(placeholders))}")

    scene_checked, scene_errors = _check_scene_alignment(instruction, sequence, scene_info) if instruction else (False, [])
    issues.extend(scene_errors)

    ep_scene_info = (scene_info.get(f"episode_{sequence}") or {}).get("info") if isinstance(scene_info.get(f"episode_{sequence}"), dict) else None

    return {
        "sequence": sequence,
        "source": f"data/episode{sequence}.hdf5",
        "states": states,
        "actions": actions,
        "nanCount": nan_count,
        "instruction": instruction,
        "instructionSource": instruction_source,
        "placeholders": placeholders,
        "sceneChecked": scene_checked,
        "sceneErrors": scene_errors,
        "sceneSlots": ep_scene_info if isinstance(ep_scene_info, dict) else {},
        "physicsValidation": physics_map.get(sequence),
        "cameraFrameCounts": camera_frame_counts,
        "sampledCameras": sampled_cameras,
        "minEndposeZ": round(min_z, 4) if min_z is not None else None,
        "maxEndposeZ": round(max_z, 4) if max_z is not None else None,
        "issues": issues,
    }


def _resolve_lerobot_video_path(
    root: Path,
    fmt: str,
    info: dict,
    img_key: str,
    ep_idx: int,
    ep_meta: dict,
    chunks_size: int,
) -> tuple[Path | None, float | None, float | None]:
    """Resolve video file path and optional [from_ts, to_ts] window for LeRobot v2.1 & v3."""
    if fmt == "lerobot-v3":
        v_chunk = ep_meta.get(f"videos/{img_key}/chunk_index")
        v_file = ep_meta.get(f"videos/{img_key}/file_index")
        from_ts = ep_meta.get(f"videos/{img_key}/from_timestamp")
        to_ts = ep_meta.get(f"videos/{img_key}/to_timestamp")
        chunk_num = int(v_chunk) if v_chunk is not None else (ep_idx // chunks_size)
        file_num = int(v_file) if v_file is not None else 0
        template = info.get("video_path")
        candidates: list[Path] = []
        if isinstance(template, str) and template:
            try:
                candidates.append(root / template.format(
                    video_key=img_key,
                    chunk_index=chunk_num,
                    file_index=file_num,
                    episode_chunk=chunk_num,
                    episode_index=ep_idx,
                ))
            except Exception:  # noqa: BLE001
                pass
        candidates.append(root / "videos" / img_key / f"chunk-{chunk_num:03d}" / f"file-{file_num:03d}.mp4")
        candidates.append(root / "videos" / f"chunk-{chunk_num:03d}" / img_key / f"episode_{ep_idx:06d}.mp4")
        for cand in candidates:
            if cand.is_file():
                return (
                    cand,
                    float(from_ts) if from_ts is not None else None,
                    float(to_ts) if to_ts is not None else None,
                )
        return candidates[0], None, None

    chunk_idx = ep_idx // chunks_size
    template = info.get("video_path")
    candidates = []
    if isinstance(template, str) and template:
        try:
            candidates.append(root / template.format(
                video_key=img_key,
                episode_chunk=chunk_idx,
                chunk_index=chunk_idx,
                episode_index=ep_idx,
                file_index=0,
            ))
        except Exception:  # noqa: BLE001
            pass
    candidates.append(root / "videos" / f"chunk-{chunk_idx:03d}" / img_key / f"episode_{ep_idx:06d}.mp4")
    for cand in candidates:
        if cand.is_file():
            return cand, None, None
    return candidates[0], None, None


def _extract_lerobot_episodes(root: Path, fmt: str) -> tuple[list[dict], list[str], dict]:
    global_issues: list[str] = []
    info_path = root / "meta" / "info.json"
    info = json.loads(info_path.read_text(encoding="utf-8")) if info_path.is_file() else {}
    features = info.get("features") or {}
    image_keys = sorted(k for k in features if k.startswith("observation.images."))
    chunks_size = int(info.get("chunks_size") or 1000)
    nominal_fps = float(info.get("fps") or 30.0)

    tasks_by_index: dict[int, str] = {}
    if fmt == "lerobot-v2.1" and (root / "meta" / "tasks.jsonl").is_file():
        for rec in _read_jsonl(root / "meta" / "tasks.jsonl"):
            tasks_by_index[int(rec["task_index"])] = str(rec.get("task") or "")
    elif (root / "meta" / "tasks.parquet").is_file():
        tbl = pq.read_table(root / "meta" / "tasks.parquet")
        for idx, row in enumerate(tbl.to_pylist()):
            t_idx = int(row.get("task_index", idx))
            t_text = str(row.get("task") or row.get("__index_level_0__") or "")
            tasks_by_index[t_idx] = t_text

    episodes_meta_map: dict[int, dict] = {}
    if fmt == "lerobot-v2.1" and (root / "meta" / "episodes.jsonl").is_file():
        for rec in _read_jsonl(root / "meta" / "episodes.jsonl"):
            episodes_meta_map[int(rec["episode_index"])] = rec
    elif fmt == "lerobot-v3" and (root / "meta" / "episodes").is_dir():
        for ep_pf in sorted((root / "meta" / "episodes").glob("**/*.parquet")):
            try:
                ep_tbl = pq.read_table(ep_pf)
                for row in ep_tbl.to_pylist():
                    if row.get("episode_index") is not None:
                        episodes_meta_map[int(row["episode_index"])] = row
            except Exception:  # noqa: BLE001
                continue

    parquet_files = sorted((root / "data").glob("**/*.parquet"))
    if not parquet_files:
        global_issues.append("缺少 data/**/*.parquet 文件")
        return [], global_issues, info

    by_episode: dict[int, dict] = {}
    for pf in parquet_files:
        schema_names = set(pq.read_schema(pf).names)
        read_cols = [c for c in ("observation.state", "action", "episode_index", "frame_index", "task_index", "timestamp") if c in schema_names]
        embedded_img_cols = [k for k in image_keys if k in schema_names]
        table = pq.read_table(pf, columns=read_cols + embedded_img_cols)
        rows = table.to_pylist()
        for row in rows:
            ep_idx = int(row.get("episode_index", 0))
            bucket = by_episode.setdefault(ep_idx, {
                "states": [],
                "actions": [],
                "timestamps": [],
                "task_indices": [],
                "embedded_images": {k: [] for k in embedded_img_cols},
                "source": str(pf.relative_to(root)),
            })
            if "observation.state" in row and row["observation.state"] is not None:
                bucket["states"].append(row["observation.state"])
            if "action" in row and row["action"] is not None:
                bucket["actions"].append(row["action"])
            if "timestamp" in row and row["timestamp"] is not None:
                ts_val = row["timestamp"]
                if isinstance(ts_val, (list, tuple)):
                    ts_val = ts_val[0] if ts_val else None
                if ts_val is not None:
                    bucket["timestamps"].append(float(ts_val))
            if "task_index" in row and row["task_index"] is not None:
                bucket["task_indices"].append(int(row["task_index"]))
            for k in embedded_img_cols:
                bucket["embedded_images"][k].append(row[k])

    extracted = []
    for ep_idx in sorted(by_episode.keys()):
        b = by_episode[ep_idx]
        issues: list[str] = []
        states = np.asarray(b["states"], dtype=np.float32) if b["states"] else np.zeros((0, 0), dtype=np.float32)
        actions = np.asarray(b["actions"], dtype=np.float32) if b["actions"] else np.zeros((0, 0), dtype=np.float32)
        timestamps = np.asarray(b["timestamps"], dtype=np.float64) if b["timestamps"] else np.zeros((0,), dtype=np.float64)
        if states.ndim != 2 or actions.ndim != 2 or len(states) != len(actions) or len(states) == 0:
            issues.append(f"state/action 形状异常：{states.shape} vs {actions.shape}")
        nan_count = int((~np.isfinite(states)).sum() + (~np.isfinite(actions)).sum())
        if nan_count:
            issues.append(f"含 {nan_count} 个 NaN/Inf 数值")

        t_indices = sorted(set(b["task_indices"]))
        mapped_prompt = tasks_by_index.get(t_indices[0], "") if t_indices else ""
        ep_meta = episodes_meta_map.get(ep_idx) or {}
        ep_meta_tasks = ep_meta.get("tasks") or []
        ep_meta_prompt = str(ep_meta_tasks[0]) if ep_meta_tasks else ""
        instruction = mapped_prompt or ep_meta_prompt
        if ep_meta_prompt and mapped_prompt and ep_meta_prompt != mapped_prompt:
            issues.append(f"Parquet task_index 映射 '{mapped_prompt}' 与 episodes 元数据 '{ep_meta_prompt}' 不一致")
        placeholders = PLACEHOLDER_RE.findall(instruction) if instruction else []
        if placeholders:
            issues.append(f"指令含未替换占位符 {sorted(set(placeholders))}")

        # Sample visual frames from video files (v2.1 per-episode or v3 shared MP4) or embedded Parquet images
        sampled_cameras: dict[str, dict[str, np.ndarray]] = {}
        camera_frame_counts: dict[str, int] = {}
        n_frames = len(states)
        for img_key in image_keys:
            cam_short = img_key.removeprefix("observation.images.")
            feat = features.get(img_key) or {}
            if feat.get("dtype") == "video":
                video_path, from_ts, to_ts = _resolve_lerobot_video_path(
                    root, fmt, info, img_key, ep_idx, ep_meta, chunks_size
                )
                if video_path is not None and video_path.is_file():
                    if from_ts is not None and to_ts is not None and to_ts >= from_ts:
                        eps_step = 1.0 / max(nominal_fps, 1.0)
                        slot_ts = {
                            "t0": from_ts,
                            "mid": (from_ts + to_ts) * 0.5,
                            "end": max(from_ts, to_ts - eps_step),
                        }
                        frames = _read_video_frames_by_timestamps(video_path, slot_ts)
                    else:
                        slot_indices = {"t0": 0, "mid": n_frames // 2, "end": max(0, n_frames - 1)}
                        frames = _read_video_frames_by_indices(video_path, slot_indices, fps=nominal_fps)
                    if frames:
                        sampled_cameras[cam_short] = frames
                        camera_frame_counts[cam_short] = n_frames
                else:
                    rel = video_path.relative_to(root) if video_path is not None else img_key
                    issues.append(f"缺少视频文件 {rel}")
            elif img_key in b["embedded_images"] and b["embedded_images"][img_key]:
                cells = b["embedded_images"][img_key]
                camera_frame_counts[cam_short] = len(cells)
                frames = {}
                for slot, idx in (("t0", 0), ("mid", len(cells) // 2), ("end", max(0, len(cells) - 1))):
                    rgb = _decode_parquet_image_rgb(cells[idx])
                    if rgb is not None:
                        frames[slot] = rgb
                if frames:
                    sampled_cameras[cam_short] = frames

        extracted.append({
            "sequence": ep_idx,
            "source": b["source"],
            "states": states,
            "actions": actions,
            "timestamps": timestamps,
            "nominalFps": nominal_fps,
            "nanCount": nan_count,
            "instruction": instruction,
            "instructionSource": "meta/tasks.jsonl" if fmt == "lerobot-v2.1" else "meta/tasks.parquet",
            "placeholders": placeholders,
            "sceneChecked": False,
            "sceneErrors": [],
            "sceneSlots": {},
            "physicsValidation": None,
            "cameraFrameCounts": camera_frame_counts,
            "sampledCameras": sampled_cameras,
            "minEndposeZ": None,
            "maxEndposeZ": None,
            "issues": issues,
        })
    return extracted, global_issues, info


def _compute_norm_stats(all_states: np.ndarray, all_actions: np.ndarray) -> dict:
    def stats_for(arr: np.ndarray) -> dict:
        if arr.size == 0:
            return {}
        return {
            "min": [round(float(v), 5) for v in arr.min(axis=0)],
            "max": [round(float(v), 5) for v in arr.max(axis=0)],
            "mean": [round(float(v), 5) for v in arr.mean(axis=0)],
            "std": [round(float(v), 5) for v in arr.std(axis=0)],
            "q01": [round(float(v), 5) for v in np.quantile(arr, 0.01, axis=0)],
            "q99": [round(float(v), 5) for v in np.quantile(arr, 0.99, axis=0)],
            "count": int(arr.shape[0]),
        }

    return {
        "observation.state": stats_for(all_states),
        "action": stats_for(all_actions),
    }


def _compare_norm_stats(current: dict, reference: dict, names: list[str]) -> dict:
    alerts: list[dict] = []
    comparisons: list[dict] = []
    cur_state = current.get("observation.state") or {}
    ref_state = reference.get("observation.state") or {}
    if not cur_state.get("q01") or not ref_state.get("q01"):
        return {"compared": False, "alerts": [], "dimensions": []}
    dim = min(len(cur_state["q01"]), len(ref_state["q01"]))
    for idx in range(dim):
        label = names[idx] if idx < len(names) else f"dim_{idx}"
        c_q01, c_q99 = float(cur_state["q01"][idx]), float(cur_state["q99"][idx])
        c_min, c_max = float(cur_state["min"][idx]), float(cur_state["max"][idx])
        r_q01, r_q99 = float(ref_state["q01"][idx]), float(ref_state["q99"][idx])
        r_span = max(abs(r_q99 - r_q01), 0.1)
        below = max(0.0, r_q01 - c_min)
        above = max(0.0, c_max - r_q99)
        oob = below > 0.05 * r_span or above > 0.05 * r_span
        entry = {
            "dim": idx,
            "name": label,
            "currentMin": c_min,
            "currentMax": c_max,
            "currentQ01": c_q01,
            "currentQ99": c_q99,
            "refQ01": r_q01,
            "refQ99": r_q99,
            "outOfBounds": oob,
        }
        comparisons.append(entry)
        if oob:
            alerts.append({
                "dim": idx,
                "name": label,
                "message": f"{label} 范围 [{c_min:.3f}, {c_max:.3f}] 超出对照集 q01–q99 [{r_q01:.3f}, {r_q99:.3f}]",
            })
    return {"compared": True, "alertCount": len(alerts), "alerts": alerts, "dimensions": comparisons}


def run_qc(
    *,
    dataset_root: Path,
    dataset_id: str,
    artifacts_dir: Path | None,
    domain: str = "auto",
    action_horizon: int = 50,
    valid_grasp_min: float = 0.75,
    valid_grasp_max: float = 1.30,
    empty_close_threshold: float = 0.50,
    unclosed_threshold: float = 1.30,
    reference_stats_path: Path | None = None,
) -> dict:
    fmt = _detect_format(dataset_root)
    global_issues: list[str] = []
    global_warnings: list[str] = []
    raw_episodes: list[dict] = []
    lerobot_info: dict = {}

    if fmt == "robotwin-hdf5":
        scene_info = _load_scene_info(dataset_root)
        physics_map = _load_physics_validation(dataset_root)
        ep_files = sorted(
            ((int(m.group(1)), p) for p in (dataset_root / "data").glob("episode*.hdf5") if (m := EPISODE_HDF5_RE.match(p.name))),
            key=lambda item: item[0],
        )
        total_ep = len(ep_files)
        for idx, (seq, path) in enumerate(ep_files, start=1):
            try:
                raw_episodes.append(_extract_robotwin_episode(dataset_root, seq, path, scene_info, physics_map))
            except Exception as exc:  # noqa: BLE001
                global_issues.append(f"episode{seq}: 读取失败（{exc}）")
            print(json.dumps({"type": "progress", "completed": idx, "total": max(1, total_ep)}), file=sys.stderr, flush=True)
    elif fmt in ("lerobot-v2.1", "lerobot-v3"):
        raw_episodes, lerobot_issues, lerobot_info = _extract_lerobot_episodes(dataset_root, fmt)
        global_issues.extend(lerobot_issues)
        print(json.dumps({"type": "progress", "completed": max(1, len(raw_episodes)), "total": max(1, len(raw_episodes))}), file=sys.stderr, flush=True)
    else:
        global_issues.append(f"无法识别数据集格式：{dataset_root}")

    valid_state_arrays = [ep["states"] for ep in raw_episodes if ep["states"].ndim == 2 and ep["states"].shape[0] > 0]
    valid_action_arrays = [ep["actions"] for ep in raw_episodes if ep["actions"].ndim == 2 and ep["actions"].shape[0] > 0]
    all_states = np.concatenate(valid_state_arrays, axis=0) if valid_state_arrays else np.zeros((0, 0), dtype=np.float32)
    all_actions = np.concatenate(valid_action_arrays, axis=0) if valid_action_arrays else np.zeros((0, 0), dtype=np.float32)
    action_dim = int(all_states.shape[1]) if all_states.ndim == 2 and all_states.shape[0] > 0 else 0
    motor_labels = _motor_names(action_dim)

    gripper_cols = [6] if action_dim == 7 else ([6, 13] if action_dim == 14 else [])
    max_gripper_val = float(max(all_states[:, c].max() for c in gripper_cols)) if (gripper_cols and all_states.shape[0] > 0) else 0.0
    q95_gripper_val = float(max(np.quantile(all_states[:, c], 0.95) for c in gripper_cols)) if (gripper_cols and all_states.shape[0] > 0) else 0.0
    resolved_domain = _resolve_domain(domain, fmt, dataset_root, lerobot_info, max_gripper_val)
    if resolved_domain == "sim":
        gripper_scale = "sim_norm_0_1"
    elif max_gripper_val > 1.15:
        gripper_scale = "real_rad_0_2"
    else:
        gripper_scale = "real_adaptive"

    # Joint limit checks across dataset (6-DOF single or dual arm)
    joint_stats: list[dict] = []
    near_limit_joints: list[dict] = []
    if action_dim in (7, 14) and all_states.shape[0] > 0:
        for dim_idx in range(action_dim):
            col = all_states[:, dim_idx]
            local_j = dim_idx % 7
            is_gripper = local_j == 6
            j_stat = {
                "dim": dim_idx,
                "name": motor_labels[dim_idx],
                "min": round(float(col.min()), 4),
                "max": round(float(col.max()), 4),
                "mean": round(float(col.mean()), 4),
                "std": round(float(col.std()), 4),
                "q01": round(float(np.quantile(col, 0.01)), 4),
                "q99": round(float(np.quantile(col, 0.99)), 4),
                "nearLimit": False,
                "priorityMonitor": local_j in PRIORITY_JOINTS,
            }
            if not is_gripper:
                low, high = PANTHERA_JOINT_LIMITS[local_j]
                margin = max(JOINT_LIMIT_MARGIN_RAD, (high - low) * JOINT_LIMIT_MARGIN_RATIO)
                j_stat["urdfLower"] = low
                j_stat["urdfUpper"] = high
                span = float(col.max() - col.min())
                # 忽略静止未动臂（如单臂任务中的另一条空闲臂）；对于下限本身为 0.0 的 J2/J3（home 位即 0），
                # 仅在越过下限（< -0.02）或逼近上限时报警，避免把正常归零位误报为触限。
                if span > 1e-3:
                    hit_lower = (float(col.min()) < low - 0.02) if low == 0.0 else (float(col.min()) <= low + margin)
                    hit_upper = float(col.max()) >= high - margin
                    if hit_lower or hit_upper:
                        j_stat["nearLimit"] = True
                        near_limit_joints.append({
                            "name": motor_labels[dim_idx],
                            "min": j_stat["min"],
                            "max": j_stat["max"],
                            "urdfLower": low,
                            "urdfUpper": high,
                        })
            joint_stats.append(j_stat)

    # Per-episode analysis + Contact Sheet thumbnail extraction
    episode_reports: list[dict] = []
    outcome_counts: Counter[str] = Counter()
    task_counts: Counter[str] = Counter()
    combo_counts: Counter[str] = Counter()
    arm_side_counts: Counter[str] = Counter()
    contact_cameras: set[str] = set()
    total_frames = 0
    total_valid_anchors = 0
    total_boundary_clamped = 0
    total_deadtime_frames = 0
    total_static_frames = 0
    grasp_terminal_hits = 0
    place_terminal_hits = 0
    grasp_eligible = 0
    place_eligible = 0
    placeholder_count = 0
    trivial_prompt_count = 0
    scene_checked_count = 0
    scene_mismatch_count = 0
    physics_passed_count = 0
    physics_failed_count = 0

    # Real-robot telemetry aggregates
    ts_checked_episodes = 0
    total_drop_frames = 0
    total_ts_intervals = 0
    total_non_monotonic = 0
    max_dt_ms_all = 0.0
    p99_dt_ms_list: list[float] = []
    eff_fps_list: list[float] = []
    tracking_err_samples: list[np.ndarray] = []

    frames_dir = (artifacts_dir / "frames") if artifacts_dir else None

    for ep in raw_episodes:
        seq = int(ep["sequence"])
        states = ep["states"]
        actions = ep["actions"]
        n_frames = int(len(states))
        total_frames += n_frames
        ep_issues = list(ep["issues"])
        ep_warnings: list[str] = []

        if ep["instruction"]:
            task_counts[ep["instruction"]] += 1
        if ep["placeholders"]:
            placeholder_count += 1
        if ep["sceneChecked"]:
            scene_checked_count += 1
        if ep["sceneErrors"]:
            scene_mismatch_count += 1
        if resolved_domain == "real" and _is_trivial_real_prompt(ep["instruction"] or ""):
            trivial_prompt_count += 1
            ep_warnings.append(f"真机指令过短或疑似测试占位文本：'{ep['instruction'] or ''}'")

        slots = ep.get("sceneSlots") or {}
        if "{A}" in slots and "{color}" in slots:
            combo_counts[f"{_normalize_slot_phrase(str(slots['{A}']))} × {str(slots['{color}']).strip().lower()}"] += 1
        if "{a}" in slots:
            arm_side_counts[str(slots["{a}"]).strip().lower()] += 1

        # Gripper outcome gate (pick the active arm for 14D if only one arm moves)
        gripper_summary = {"outcome": "unknown", "released": False}
        if gripper_cols and n_frames > 0:
            arm_curves = [
                _classify_gripper_curve(
                    states[:, c],
                    gripper_scale=gripper_scale,
                    adaptive_open_ref=max(q95_gripper_val, max_gripper_val),
                    valid_min=valid_grasp_min,
                    valid_max=valid_grasp_max,
                    empty_threshold=empty_close_threshold,
                    unclosed_threshold=unclosed_threshold,
                    horizon=action_horizon,
                )
                for c in gripper_cols
            ]
            # Choose the arm with larger gripper span as primary active gripper
            gripper_summary = dict(max(arm_curves, key=lambda item: item.get("span", 0.0)))
            if len(arm_curves) == 2:
                gripper_summary["left"] = dict(arm_curves[0])
                gripper_summary["right"] = dict(arm_curves[1])
        outcome_counts[gripper_summary.get("outcome", "unknown")] += 1
        if gripper_summary.get("outcome") in ("empty_close", "unclosed"):
            ep_warnings.append(f"夹爪门控异常：{gripper_summary['outcome']} (min={gripper_summary.get('min')})")

        grasp_eligible += 1
        if gripper_summary.get("graspTerminalClosed"):
            grasp_terminal_hits += 1
        if gripper_summary.get("released"):
            place_eligible += 1
            if gripper_summary.get("placeTerminalOpened"):
                place_terminal_hits += 1

        # Physics validation passthrough (sim)
        pv = ep.get("physicsValidation")
        pv_ok = None
        if isinstance(pv, dict):
            pv_ok = bool(pv.get("passed", pv.get("success", pv.get("ok", True))))
            if pv_ok:
                physics_passed_count += 1
            else:
                physics_failed_count += 1
                ep_issues.append("physics_validation 未通过")

        # Frame-to-frame joint velocity spike detection
        max_joint_step = 0.0
        arm_only_cols = [i for i in range(states.shape[1]) if (i % 7) != 6] if (states.ndim == 2 and states.shape[1] > 0) else []
        if n_frames >= 2 and arm_only_cols:
            deltas = np.abs(np.diff(states[:, arm_only_cols], axis=0))
            max_joint_step = float(deltas.max())
            step_warn_limit = 0.45 if resolved_domain == "real" else 0.60
            if max_joint_step > step_warn_limit:
                ep_warnings.append(f"存在关节跳变峰值 {max_joint_step:.3f} rad/frame")

        # Real-robot timestamp jitter & drop frame telemetry
        ep_ts = ep.get("timestamps")
        ts_telemetry = _evaluate_timestamp_telemetry(ep_ts, ep.get("nominalFps")) if isinstance(ep_ts, np.ndarray) and ep_ts.size >= 2 else {"checked": False}
        if ts_telemetry.get("checked"):
            ts_checked_episodes += 1
            total_ts_intervals += max(0, int(ep_ts.size) - 1)
            total_drop_frames += int(ts_telemetry.get("dropFrameCount", 0))
            total_non_monotonic += int(ts_telemetry.get("nonMonotonicCount", 0))
            if ts_telemetry.get("maxDtMs") is not None:
                max_dt_ms_all = max(max_dt_ms_all, float(ts_telemetry["maxDtMs"]))
            if ts_telemetry.get("p99DtMs") is not None:
                p99_dt_ms_list.append(float(ts_telemetry["p99DtMs"]))
            if ts_telemetry.get("effectiveFps") is not None:
                eff_fps_list.append(float(ts_telemetry["effectiveFps"]))
            if ts_telemetry.get("nonMonotonicCount", 0) > 0:
                ep_issues.append(f"时间戳非单调/回退（{ts_telemetry['nonMonotonicCount']} 处）")
            if resolved_domain == "real":
                drop_rate = float(ts_telemetry.get("dropFrameRate") or 0.0)
                max_dt_ms = float(ts_telemetry.get("maxDtMs") or 0.0)
                nom_fps = float(ts_telemetry.get("nominalFps") or 30.0)
                if drop_rate > 0.02 or max_dt_ms > max(120.0, 4000.0 / max(nom_fps, 1.0)):
                    ep_warnings.append(f"采集帧率抖动/掉帧：掉帧 {ts_telemetry.get('dropFrameCount', 0)} 次，最大间隔 {max_dt_ms:.0f} ms")

        # Real-robot leader-follower tracking error (|action - state|)
        tracking_err_ep = None
        if resolved_domain == "real" and n_frames > 0 and states.shape == actions.shape and arm_only_cols:
            err_mat = np.abs(actions[:, arm_only_cols] - states[:, arm_only_cols])
            tracking_err_samples.append(err_mat)
            t_mean = float(err_mat.mean())
            t_p99 = float(np.quantile(err_mat, 0.99))
            t_max = float(err_mat.max())
            tracking_err_ep = {
                "meanRad": round(t_mean, 4),
                "p99Rad": round(t_p99, 4),
                "maxRad": round(t_max, 4),
            }
            if t_p99 > 0.35 or t_max > 0.80:
                ep_warnings.append(f"主从跟随误差偏大（P99={t_p99:.3f} rad，峰值={t_max:.3f} rad）")

        # Chunk & idle dead-time metrics
        chunk_m = _episode_chunk_metrics(states, actions, action_horizon, domain=resolved_domain)
        total_valid_anchors += chunk_m["validAnchorCount"]
        total_boundary_clamped += chunk_m["boundaryClampCount"]
        total_deadtime_frames += min(n_frames, chunk_m["leadingIdleFrames"] + chunk_m["trailingIdleFrames"])
        total_static_frames += chunk_m["staticFrameCount"]
        if resolved_domain == "real" and chunk_m["idleDeadtimeRate"] > 0.35:
            ep_warnings.append(
                f"首尾静止等待占比过高（{chunk_m['idleDeadtimeRate'] * 100:.1f}%，首 {chunk_m['leadingIdleFrames']} / 尾 {chunk_m['trailingIdleFrames']} 帧）"
            )
        if 0 < n_frames < 20:
            ep_warnings.append(f"轨迹过短（仅 {n_frames} 帧），疑似误触或提前中止")
        if resolved_domain == "sim" and ep["minEndposeZ"] is not None and ep["minEndposeZ"] < -0.02:
            ep_warnings.append(f"末端 Z 高度低至 {ep['minEndposeZ']:.3f}m，疑似桌面穿模/碰撞")

        # Contact sheet thumbnails + visual anomaly score
        thumbs: dict[str, dict[str, str]] = {}
        visual_flags: list[str] = []
        visual_score = 0.0
        for cam_name, cam_frames in ep["sampledCameras"].items():
            contact_cameras.add(cam_name)
            vis = _evaluate_visual_anomalies(cam_frames)
            visual_score = max(visual_score, vis["anomalyScore"])
            for flag in vis["flags"]:
                visual_flags.append(f"{cam_name}:{flag}")
            if frames_dir is not None:
                thumbs[cam_name] = {}
                for slot, rgb in cam_frames.items():
                    safe_cam = re.sub(r"[^A-Za-z0-9_.-]+", "_", cam_name)
                    rel_name = f"ep{seq:04d}_{safe_cam}_{slot}.jpg"
                    _save_thumbnail(rgb, frames_dir / rel_name)
                    thumbs[cam_name][slot] = f"frames/{rel_name}"

        if visual_flags:
            ep_warnings.append(f"视觉异常提示：{', '.join(visual_flags[:3])}")

        ep_status = "failed" if ep_issues else ("warn" if ep_warnings else "passed")
        episode_reports.append({
            "sequence": seq,
            "source": ep["source"],
            "frames": n_frames,
            "status": ep_status,
            "instruction": ep["instruction"],
            "graspOutcome": gripper_summary.get("outcome", "unknown"),
            "gripper": gripper_summary,
            "maxJointStepRad": round(max_joint_step, 4),
            "minEndposeZ": ep["minEndposeZ"],
            "maxEndposeZ": ep["maxEndposeZ"],
            "physicsValidationPassed": pv_ok,
            "timestampTelemetry": ts_telemetry if ts_telemetry.get("checked") else None,
            "trackingError": tracking_err_ep,
            "chunk": chunk_m,
            "visualAnomalyScore": visual_score,
            "visualFlags": visual_flags,
            "thumbnails": thumbs,
            "issues": ep_issues,
            "warnings": ep_warnings,
        })

    # Sort visual contact sheet order by anomaly score descending, then sequence ascending
    contact_order = [
        ep["sequence"]
        for ep in sorted(episode_reports, key=lambda item: (-item["visualAnomalyScore"], item["sequence"]))
    ]

    norm_stats = _compute_norm_stats(all_states, all_actions)
    norm_audit: dict = {"current": norm_stats, "compared": False, "alerts": [], "dimensions": []}
    if reference_stats_path and reference_stats_path.is_file():
        try:
            ref_stats = json.loads(reference_stats_path.read_text(encoding="utf-8"))
            norm_audit = {"current": norm_stats, **_compare_norm_stats(norm_stats, ref_stats, motor_labels)}
        except Exception as exc:  # noqa: BLE001
            global_warnings.append(f"对照集 stats 读取失败：{exc}")

    # Aggregate real-robot telemetry summary & episode length distribution
    all_tracking = np.concatenate(tracking_err_samples, axis=0) if tracking_err_samples else None
    ep_lengths = [int(ep["frames"]) for ep in episode_reports if ep["frames"] > 0]
    nominal_fps_val = float(lerobot_info.get("fps")) if lerobot_info.get("fps") else None
    length_stats = {
        "minFrames": int(min(ep_lengths)) if ep_lengths else 0,
        "medianFrames": int(round(float(np.median(ep_lengths)))) if ep_lengths else 0,
        "maxFrames": int(max(ep_lengths)) if ep_lengths else 0,
        "minDurationSec": round(min(ep_lengths) / nominal_fps_val, 2) if (ep_lengths and nominal_fps_val) else None,
        "maxDurationSec": round(max(ep_lengths) / nominal_fps_val, 2) if (ep_lengths and nominal_fps_val) else None,
    }
    telemetry_summary = {
        "domain": resolved_domain,
        "robotType": lerobot_info.get("robot_type") or None,
        "nominalFps": nominal_fps_val,
        "episodeLength": length_stats,
        "timestamp": {
            "checkedEpisodes": ts_checked_episodes,
            "effectiveFps": round(float(np.mean(eff_fps_list)), 2) if eff_fps_list else None,
            "p99DtMs": round(float(max(p99_dt_ms_list)), 2) if p99_dt_ms_list else None,
            "maxDtMs": round(max_dt_ms_all, 2) if ts_checked_episodes else None,
            "dropFrameCount": total_drop_frames,
            "dropFrameRate": round(total_drop_frames / max(1, total_ts_intervals), 4) if total_ts_intervals else 0.0,
            "nonMonotonicCount": total_non_monotonic,
        },
        "trackingError": {
            "checked": all_tracking is not None and all_tracking.size > 0,
            "meanRad": round(float(all_tracking.mean()), 4) if (all_tracking is not None and all_tracking.size > 0) else None,
            "p99Rad": round(float(np.quantile(all_tracking, 0.99)), 4) if (all_tracking is not None and all_tracking.size > 0) else None,
            "maxRad": round(float(all_tracking.max()), 4) if (all_tracking is not None and all_tracking.size > 0) else None,
        },
        "idleDeadtime": {
            "deadtimeFrames": total_deadtime_frames,
            "deadtimeRate": round(total_deadtime_frames / max(1, total_frames), 4) if total_frames else 0.0,
            "staticFrameRate": round(total_static_frames / max(1, total_frames), 4) if total_frames else 0.0,
        },
    }

    episode_count = len(episode_reports)
    failed_eps = sum(1 for ep in episode_reports if ep["status"] == "failed")
    warn_eps = sum(1 for ep in episode_reports if ep["status"] == "warn")
    flagged_eps = failed_eps + warn_eps
    clean_eps = episode_count - flagged_eps
    usable_eps = episode_count - failed_eps

    # Sim coverage imbalance diagnostics (only meaningful for batches >= 6 episodes)
    imbalance_warnings: list[str] = []
    if resolved_domain == "sim" and episode_count >= 6:
        if len(combo_counts) >= 2:
            c_vals = list(combo_counts.values())
            if max(c_vals) >= max(3, min(c_vals) * 3):
                imbalance_warnings.append(f"任务组合覆盖不均衡：最多 {max(c_vals)} 条，最少 {min(c_vals)} 条")
        if len(arm_side_counts) >= 2:
            a_total = sum(arm_side_counts.values())
            top_side, top_count = arm_side_counts.most_common(1)[0]
            if a_total > 0 and (top_count / a_total) > 0.80:
                imbalance_warnings.append(f"左右臂覆盖偏斜：{top_side} 占比 {top_count / a_total * 100:.0f}%")
        global_warnings.extend(imbalance_warnings)

    endpose_min_vals = [ep["minEndposeZ"] for ep in episode_reports if ep["minEndposeZ"] is not None]
    endpose_max_vals = [ep["maxEndposeZ"] for ep in episode_reports if ep["maxEndposeZ"] is not None]
    endpose_z_range = [round(min(endpose_min_vals), 4), round(max(endpose_max_vals), 4)] if (endpose_min_vals and endpose_max_vals) else None

    if near_limit_joints:
        global_warnings.append(f"{len(near_limit_joints)} 个关节贴近 URDF 限位：" + ", ".join(j["name"] for j in near_limit_joints))
    if norm_audit.get("alertCount"):
        global_warnings.append(f"跨集 norm_stats 有 {norm_audit['alertCount']} 个维度超出对照集 q01–q99")
    if resolved_domain == "real" and trivial_prompt_count > 0:
        global_warnings.append(f"有 {trivial_prompt_count} 条真机轨迹的任务指令过短或疑似测试占位文本")

    overall_status = "failed" if (global_issues or failed_eps > 0) else ("warn" if (global_warnings or warn_eps > 0) else "passed")
    usable_rate = round(usable_eps / episode_count, 4) if episode_count else 0.0
    clean_pass_rate = round(clean_eps / episode_count, 4) if episode_count else 0.0

    report = {
        "schemaVersion": 2,
        "datasetId": dataset_id,
        "domain": resolved_domain,
        "status": overall_status,
        "actionHorizon": action_horizon,
        "summary": {
            "episodeCount": episode_count,
            "cleanEpisodeCount": clean_eps,
            "warnEpisodeCount": warn_eps,
            "failedEpisodeCount": failed_eps,
            "flaggedEpisodeCount": flagged_eps,
            "usableRate": usable_rate,
            "cleanPassRate": clean_pass_rate,
            "passRate": usable_rate,
            "validAnchorRate": round(total_valid_anchors / total_frames, 4) if total_frames else 0.0,
            "boundaryClampRate": round(total_boundary_clamped / total_frames, 4) if total_frames else 0.0,
            "issueCount": len(global_issues) + sum(len(ep["issues"]) for ep in episode_reports),
            "warningCount": len(global_warnings) + sum(len(ep["warnings"]) for ep in episode_reports),
        },
        "structural": {
            "format": fmt,
            "domain": resolved_domain,
            "episodeCount": episode_count,
            "totalFrames": total_frames,
            "actionDimension": action_dim,
            "cameras": sorted(contact_cameras),
            "nanEpisodes": sum(1 for ep in raw_episodes if ep["nanCount"] > 0),
        },
        "labels": {
            "uniqueTaskCount": len(task_counts),
            "placeholderErrors": placeholder_count,
            "trivialPromptWarnings": trivial_prompt_count,
            "sceneInfoChecked": scene_checked_count,
            "sceneInfoMismatches": scene_mismatch_count,
            "topTasks": [{"task": t, "count": c} for t, c in task_counts.most_common(12)],
        },
        "distribution": {
            "taskCombinations": [{"combination": k, "count": v} for k, v in combo_counts.most_common(36)],
            "armSideCoverage": dict(arm_side_counts),
            "imbalanceWarnings": imbalance_warnings,
        },
        "kinematics": {
            "gripperScale": gripper_scale,
            "gripperObservedRange": [
                round(float(min(all_states[:, c].min() for c in gripper_cols)), 4),
                round(max_gripper_val, 4),
            ] if (gripper_cols and all_states.shape[0] > 0) else None,
            "endposeZRange": endpose_z_range,
            "graspOutcomeCounts": dict(outcome_counts),
            "physicsValidation": {
                "checked": physics_passed_count + physics_failed_count,
                "passed": physics_passed_count,
                "failed": physics_failed_count,
            },
            "nearLimitJoints": near_limit_joints,
            "joints": joint_stats,
        },
        "telemetry": telemetry_summary,
        "actionChunk": {
            "actionHorizon": action_horizon,
            "totalFrames": total_frames,
            "validAnchorCount": total_valid_anchors,
            "validAnchorRate": round(total_valid_anchors / total_frames, 4) if total_frames else 0.0,
            "boundaryClampCount": total_boundary_clamped,
            "boundaryClampRate": round(total_boundary_clamped / total_frames, 4) if total_frames else 0.0,
            "graspTerminalCompletionRate": round(grasp_terminal_hits / grasp_eligible, 4) if grasp_eligible else 0.0,
            "placeTerminalCompletionRate": round(place_terminal_hits / place_eligible, 4) if place_eligible else 0.0,
        },
        "normStatsAudit": norm_audit,
        "visualContactSheet": {
            "cameras": sorted(contact_cameras),
            "slots": ["t0", "mid", "end"],
            "sortedSequences": contact_order,
            "anomalyEpisodeCount": sum(1 for ep in episode_reports if ep["visualAnomalyScore"] > 0),
        },
        "episodes": episode_reports,
        "issues": global_issues,
        "warnings": global_warnings,
    }
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description="HTStation Track A Dataset QC Engine")
    parser.add_argument("source", type=Path, help="Dataset directory (RoboTwin HDF5 or LeRobot v2.1/v3)")
    parser.add_argument("--dataset-id", required=True, help="HTStation dataset ID")
    parser.add_argument("--artifacts-dir", type=Path, default=None, help="Directory to write Contact Sheet thumbnails")
    parser.add_argument("--domain", choices=("auto", "sim", "real"), default="auto", help="Dataset domain (sim or real)")
    parser.add_argument("--action-horizon", type=int, default=50)
    parser.add_argument("--valid-grasp-min", type=float, default=0.75)
    parser.add_argument("--valid-grasp-max", type=float, default=1.30)
    parser.add_argument("--empty-close-threshold", type=float, default=0.50)
    parser.add_argument("--unclosed-threshold", type=float, default=1.30)
    parser.add_argument("--reference-stats", type=Path, default=None, help="Optional reference meta/stats.json for norm_stats comparison")
    args = parser.parse_args()

    report = run_qc(
        dataset_root=args.source.resolve(),
        dataset_id=args.dataset_id,
        artifacts_dir=args.artifacts_dir.resolve() if args.artifacts_dir else None,
        domain=args.domain,
        action_horizon=args.action_horizon,
        valid_grasp_min=args.valid_grasp_min,
        valid_grasp_max=args.valid_grasp_max,
        empty_close_threshold=args.empty_close_threshold,
        unclosed_threshold=args.unclosed_threshold,
        reference_stats_path=args.reference_stats.resolve() if args.reference_stats else None,
    )
    print(json.dumps(report, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"status": "error", "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        raise
