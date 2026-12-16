#!/usr/bin/env python3
"""Inspect real-robot LeRobot v3 datasets and export cleaned LeRobot v2.1 datasets.

Why this exists:
- Real Panthera-HT stations record LeRobot v3 (`meta/episodes/*.parquet`,
  shared AV1 MP4 files under `videos/{video_key}/chunk-000/file-000.mp4`).
- After Track A QC review, operators mark bad episodes in `excludedEpisodes`.
- Training pipelines (OpenPI, LeRobot v2.1, FluxVLA) widely expect standard
  LeRobot v2.1 per-episode Parquet + H.264 MP4 (or embedded image) datasets.

This script reads LeRobot v3 without modifying the source directory, skips
excluded episodes, re-indexes remaining episodes sequentially `0..M-1`, slices
each camera stream via PyAV (full AV1 support) -> H.264 MP4 or PNG bytes, and
emits a fully validated LeRobot v2.1 dataset.
"""

from __future__ import annotations

import argparse
import io
import json
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image
import pyarrow as pa
import pyarrow.parquet as pq

try:
    import av  # type: ignore
except ImportError:
    av = None

CHUNKS_SIZE = 1000

OPENPI_CAMERA_MAP = {
    "top": "cam_high",
    "head": "cam_high",
    "head_camera": "cam_high",
    "wrist": "cam_wrist",
    "wrist_camera": "cam_wrist",
    "left_wrist": "cam_left_wrist",
    "left_camera": "cam_left_wrist",
    "right_wrist": "cam_right_wrist",
    "right_camera": "cam_right_wrist",
}


def _parse_excluded(raw: str | None) -> set[int]:
    if not raw:
        return set()
    result: set[int] = set()
    for part in str(raw).split(","):
        text = part.strip()
        if text.isdigit():
            result.add(int(text))
    return result


def _map_camera_name(short_name: str, camera_profile: str) -> str:
    if camera_profile == "openpi":
        return OPENPI_CAMERA_MAP.get(short_name, short_name)
    return short_name


def _load_v3_metadata(root: Path) -> tuple[dict, dict[int, str], dict[int, dict], list[Path]]:
    info_path = root / "meta" / "info.json"
    if not info_path.is_file():
        raise ValueError("缺少 meta/info.json")
    info = json.loads(info_path.read_text(encoding="utf-8"))

    tasks_by_index: dict[int, str] = {}
    tasks_path = root / "meta" / "tasks.parquet"
    if tasks_path.is_file():
        tbl = pq.read_table(tasks_path)
        for idx, row in enumerate(tbl.to_pylist()):
            t_idx = int(row.get("task_index", idx))
            t_text = str(row.get("task") or row.get("__index_level_0__") or "")
            tasks_by_index[t_idx] = t_text

    episodes_meta: dict[int, dict] = {}
    ep_dir = root / "meta" / "episodes"
    if ep_dir.is_dir():
        for pf in sorted(ep_dir.glob("**/*.parquet")):
            tbl = pq.read_table(pf)
            for row in tbl.to_pylist():
                if row.get("episode_index") is not None:
                    episodes_meta[int(row["episode_index"])] = row

    data_files = sorted((root / "data").glob("**/*.parquet"))
    if not data_files:
        raise ValueError("缺少 data/**/*.parquet 文件")
    return info, tasks_by_index, episodes_meta, data_files


def _resolve_v3_video_path(root: Path, info: dict, img_key: str, ep_meta: dict, ep_idx: int) -> tuple[Path, float | None, float | None]:
    chunks_size = int(info.get("chunks_size") or CHUNKS_SIZE)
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
    for cand in candidates:
        if cand.is_file():
            return (
                cand,
                float(from_ts) if from_ts is not None else None,
                float(to_ts) if to_ts is not None else None,
            )
    return candidates[0], None, None


def _decode_video_segment_rgb(video_path: Path, from_ts: float | None, to_ts: float | None, expected_frames: int) -> list[np.ndarray]:
    if av is None:
        raise RuntimeError("缺少 pyav (av) 依赖，无法解码 LeRobot v3 视频")
    frames: list[np.ndarray] = []
    with av.open(str(video_path)) as container:
        stream = container.streams.video[0]
        tb = float(stream.time_base)
        start = max(0.0, float(from_ts)) if from_ts is not None else 0.0
        end = float(to_ts) if to_ts is not None else None
        if start > 0 and tb > 0:
            try:
                container.seek(int(start / tb), stream=stream, backward=True)
            except Exception:  # noqa: BLE001
                container.seek(0)
        for frame in container.decode(video=0):
            ft = float(frame.pts * stream.time_base) if frame.pts is not None else 0.0
            if ft + 1e-4 < start:
                continue
            if end is not None and ft > end + 1e-3 and len(frames) >= expected_frames:
                break
            frames.append(frame.to_ndarray(format="rgb24"))
            if len(frames) >= expected_frames:
                break
    if not frames:
        raise RuntimeError(f"无法从 {video_path} 解码目标区间 [{from_ts}, {to_ts}] 的视频帧")
    while len(frames) < expected_frames:
        frames.append(frames[-1])
    return frames[:expected_frames]


def _encode_h264_mp4(frames: list[np.ndarray], output_path: Path, fps: int) -> None:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("未找到 ffmpeg，无法编码 LeRobot v2.1 视频")
    output_path.parent.mkdir(parents=True, exist_ok=True)
    h, w = frames[0].shape[:2]
    cmd = [
        ffmpeg,
        "-y",
        "-f", "rawvideo",
        "-vcodec", "rawvideo",
        "-pix_fmt", "rgb24",
        "-s", f"{w}x{h}",
        "-r", str(fps),
        "-i", "-",
        "-an",
        "-vcodec", "libx264",
        "-pix_fmt", "yuv420p",
        "-preset", "veryfast",
        "-crf", "20",
        "-movflags", "+faststart",
        str(output_path),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    assert proc.stdin is not None
    try:
        for rgb in frames:
            proc.stdin.write(np.ascontiguousarray(rgb, dtype=np.uint8).tobytes())
        proc.stdin.close()
    except BrokenPipeError:
        pass
    stderr_bytes = proc.stderr.read() if proc.stderr else b""
    ret = proc.wait()
    if ret != 0:
        raise RuntimeError(f"ffmpeg 编码失败 ({ret}): {stderr_bytes.decode('utf-8', 'ignore')[-300:]}")


def _encode_png_bytes(rgb: np.ndarray) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(rgb, mode="RGB").save(buf, format="PNG")
    return buf.getvalue()


def _array_stats(arr: np.ndarray) -> dict:
    if arr.ndim == 1:
        arr = arr.reshape(-1, 1)
    return {
        "min": [float(v) for v in arr.min(axis=0)],
        "max": [float(v) for v in arr.max(axis=0)],
        "mean": [float(v) for v in arr.mean(axis=0)],
        "std": [float(v) for v in arr.std(axis=0)],
        "count": [int(arr.shape[0])],
        "q01": [float(v) for v in np.quantile(arr, 0.01, axis=0)],
        "q10": [float(v) for v in np.quantile(arr, 0.10, axis=0)],
        "q50": [float(v) for v in np.quantile(arr, 0.50, axis=0)],
        "q90": [float(v) for v in np.quantile(arr, 0.90, axis=0)],
        "q99": [float(v) for v in np.quantile(arr, 0.99, axis=0)],
    }


def _image_stats(frames: list[np.ndarray]) -> dict:
    sample = frames[:: max(1, len(frames) // 16)]
    stacked = np.stack([f.astype(np.float32) / 255.0 for f in sample], axis=0)  # (N, H, W, C)
    # Channel-wise stats in LeRobot v2.1 shape (C, 1, 1)
    def per_c(vals):
        return [[[float(vals[c])]] for c in range(3)]
    return {
        "min": per_c(stacked.min(axis=(0, 1, 2))),
        "max": per_c(stacked.max(axis=(0, 1, 2))),
        "mean": per_c(stacked.mean(axis=(0, 1, 2))),
        "std": per_c(stacked.std(axis=(0, 1, 2))),
        "count": [int(len(frames))],
    }


def inspect_v3(root: Path, camera_profile: str, excluded: set[int]) -> dict:
    issues: list[str] = []
    warnings: list[str] = []
    try:
        info, tasks_by_index, episodes_meta, data_files = _load_v3_metadata(root)
    except Exception as exc:  # noqa: BLE001
        return {"status": "unsupported", "issues": [str(exc)], "warnings": []}

    features = info.get("features") or {}
    if "observation.state" not in features:
        issues.append("缺少 observation.state 特征")
    if "action" not in features:
        issues.append("缺少 action 特征")

    image_keys = sorted(k for k in features if k.startswith("observation.images."))
    all_ep_indices = sorted(episodes_meta.keys())
    if not all_ep_indices:
        # Fallback: scan episode_index from parquet
        seen_eps: set[int] = set()
        for pf in data_files:
            tbl = pq.read_table(pf, columns=["episode_index"])
            seen_eps.update(int(v) for v in tbl.column("episode_index").to_pylist())
        all_ep_indices = sorted(seen_eps)

    kept_indices = [idx for idx in all_ep_indices if idx not in excluded]
    if excluded:
        skipped = len(all_ep_indices) - len(kept_indices)
        if skipped > 0:
            warnings.append(f"将按质检排除清单跳过 {skipped} 条轨迹（保留 {len(kept_indices)} 条）")
    if not kept_indices:
        issues.append("所有 Episode 均已被排除或数据集为空，无剩余可导出轨迹")

    total_frames = 0
    for ep_idx in kept_indices:
        ep_meta = episodes_meta.get(ep_idx) or {}
        total_frames += int(ep_meta.get("length") or 0)
        for img_key in image_keys:
            if (features.get(img_key) or {}).get("dtype") == "video":
                vpath, _, _ = _resolve_v3_video_path(root, info, img_key, ep_meta, ep_idx)
                if not vpath.is_file():
                    issues.append(f"缺少视频文件 {vpath.relative_to(root)}")
                    break

    mapped_cameras = [_map_camera_name(k.removeprefix("observation.images."), camera_profile) for k in image_keys]
    image_shapes = {
        _map_camera_name(k.removeprefix("observation.images."), camera_profile): (features.get(k) or {}).get("shape")
        for k in image_keys
    }
    action_shape = (features.get("action") or {}).get("shape") or []
    action_dim = int(action_shape[0]) if action_shape else None
    fps = int(info.get("fps") or 30)

    if av is None and any((features.get(k) or {}).get("dtype") == "video" for k in image_keys):
        issues.append("当前 Python 环境缺少 pyav (av)，无法解码 LeRobot v3 视频")

    return {
        "status": "compatible" if not issues else "unsupported",
        "issues": issues,
        "warnings": warnings,
        "episodeCount": len(kept_indices),
        "totalSourceEpisodes": len(all_ep_indices),
        "excludedEpisodes": sorted(excluded),
        "totalFrames": total_frames,
        "actionDimension": action_dim,
        "fps": fps,
        "cameras": mapped_cameras,
        "imageShapes": image_shapes,
        "robotType": info.get("robot_type") or "panthera_follower",
        "taskCount": len(tasks_by_index),
    }


def _compute_trim_bounds(states: np.ndarray, *, motion_eps: float = 0.005, pad: int = 5, min_frames: int = 15) -> tuple[int, int]:
    """Find active motion [start, end) slice with safety pad so leading/trailing teleop dead-time is trimmed cleanly."""
    n = int(len(states))
    if n <= min_frames or states.ndim != 2:
        return 0, n
    step_delta = np.max(np.abs(np.diff(states, axis=0)), axis=1)
    moving = np.flatnonzero(step_delta >= motion_eps)
    if len(moving) == 0:
        return 0, n
    start = max(0, int(moving[0]) - pad)
    end = min(n, int(moving[-1]) + 2 + pad)
    if end - start < min_frames:
        return 0, n
    return start, end


def convert_v3_to_v21(
    *,
    source: Path,
    output: Path,
    repo_id: str,
    fps_override: int | None,
    storage_mode: str,
    camera_profile: str,
    excluded: set[int],
    trim_idle: bool = False,
    task_override: str | None = None,
) -> dict:
    preflight = inspect_v3(source, camera_profile, excluded)
    if preflight["status"] != "compatible":
        raise RuntimeError("LeRobot v3 预检查未通过：" + "；".join(preflight["issues"]))

    info, tasks_by_index, episodes_meta, data_files = _load_v3_metadata(source)
    features = info.get("features") or {}
    image_keys = sorted(k for k in features if k.startswith("observation.images."))
    fps = int(fps_override or info.get("fps") or 30)

    # Group all parquet rows by source episode_index
    by_episode: dict[int, list[dict]] = {}
    for pf in data_files:
        schema_names = set(pq.read_schema(pf).names)
        cols = [c for c in ("observation.state", "action", "timestamp", "frame_index", "episode_index", "task_index") if c in schema_names]
        embedded_cols = [k for k in image_keys if k in schema_names]
        table = pq.read_table(pf, columns=cols + embedded_cols)
        for row in table.to_pylist():
            ep_idx = int(row.get("episode_index", 0))
            if ep_idx in excluded:
                continue
            by_episode.setdefault(ep_idx, []).append(row)

    kept_source_indices = sorted(by_episode.keys())
    if not kept_source_indices:
        raise RuntimeError("过滤排除清单后没有可导出的 Episode")

    (output / "meta").mkdir(parents=True, exist_ok=True)
    (output / "data").mkdir(parents=True, exist_ok=True)

    task_to_new_index: dict[str, int] = {}
    episodes_jsonl: list[dict] = []
    episodes_stats_jsonl: list[dict] = []
    all_states_list: list[np.ndarray] = []
    all_actions_list: list[np.ndarray] = []
    all_ts_list: list[np.ndarray] = []
    cam_sample_frames: dict[str, list[np.ndarray]] = {}
    cam_shapes: dict[str, list[int]] = {}
    global_frame_index = 0
    total_trimmed_frames = 0
    total_episodes = len(kept_source_indices)
    clean_task_override = str(task_override or "").strip()

    for new_ep_idx, src_ep_idx in enumerate(kept_source_indices):
        rows = by_episode[src_ep_idx]
        rows.sort(key=lambda r: int(r.get("frame_index", 0)))
        orig_frames = len(rows)
        ep_meta = episodes_meta.get(src_ep_idx) or {}

        full_states = np.asarray([r["observation.state"] for r in rows], dtype=np.float32)
        trim_start, trim_end = _compute_trim_bounds(full_states) if trim_idle else (0, orig_frames)
        total_trimmed_frames += orig_frames - (trim_end - trim_start)
        sliced_rows = rows[trim_start:trim_end]
        n_frames = len(sliced_rows)

        states = full_states[trim_start:trim_end]
        actions = np.asarray([r["action"] for r in sliced_rows], dtype=np.float32)
        raw_ts = [float(r["timestamp"][0] if isinstance(r.get("timestamp"), (list, tuple)) else r.get("timestamp", i / fps)) for i, r in enumerate(sliced_rows)]
        # Re-base episode timestamps to start at 0.0
        t0 = raw_ts[0] if raw_ts else 0.0
        timestamps = np.asarray([max(0.0, t - t0) for t in raw_ts], dtype=np.float32)

        src_t_idx = int(sliced_rows[0].get("task_index", 0))
        prompt = clean_task_override or tasks_by_index.get(src_t_idx) or ((ep_meta.get("tasks") or [""])[0] if ep_meta.get("tasks") else "") or "real_robot_task"
        if prompt not in task_to_new_index:
            task_to_new_index[prompt] = len(task_to_new_index)
        new_t_idx = task_to_new_index[prompt]

        all_states_list.append(states)
        all_actions_list.append(actions)
        all_ts_list.append(timestamps)

        chunk_idx = new_ep_idx // CHUNKS_SIZE
        ep_stats: dict = {
            "observation.state": _array_stats(states),
            "action": _array_stats(actions),
            "timestamp": _array_stats(timestamps),
            "frame_index": _array_stats(np.arange(n_frames, dtype=np.int64)),
            "episode_index": _array_stats(np.full((n_frames,), new_ep_idx, dtype=np.int64)),
            "index": _array_stats(np.arange(global_frame_index, global_frame_index + n_frames, dtype=np.int64)),
            "task_index": _array_stats(np.full((n_frames,), new_t_idx, dtype=np.int64)),
        }

        embedded_image_columns: dict[str, list[dict]] = {}
        for img_key in image_keys:
            short = img_key.removeprefix("observation.images.")
            mapped = _map_camera_name(short, camera_profile)
            out_img_key = f"observation.images.{mapped}"
            feat = features.get(img_key) or {}
            frames_rgb: list[np.ndarray] = []
            if feat.get("dtype") == "video":
                vpath, from_ts, to_ts = _resolve_v3_video_path(source, info, img_key, ep_meta, src_ep_idx)
                full_frames = _decode_video_segment_rgb(vpath, from_ts, to_ts, orig_frames)
                frames_rgb = full_frames[trim_start:trim_end]
            elif img_key in sliced_rows[0]:
                for r in sliced_rows:
                    cell = r.get(img_key)
                    if isinstance(cell, dict) and cell.get("bytes"):
                        frames_rgb.append(np.asarray(Image.open(io.BytesIO(cell["bytes"])).convert("RGB"), dtype=np.uint8))

            if frames_rgb:
                h, w = frames_rgb[0].shape[:2]
                cam_shapes[out_img_key] = [h, w, 3]
                ep_stats[out_img_key] = _image_stats(frames_rgb)
                cam_sample_frames.setdefault(out_img_key, []).extend(frames_rgb[:: max(1, len(frames_rgb) // 8)])
                if storage_mode == "video":
                    out_mp4 = output / "videos" / f"chunk-{chunk_idx:03d}" / out_img_key / f"episode_{new_ep_idx:06d}.mp4"
                    _encode_h264_mp4(frames_rgb, out_mp4, fps)
                else:
                    embedded_image_columns[out_img_key] = [
                        {"bytes": _encode_png_bytes(rgb), "path": f"episode_{new_ep_idx:06d}_frame_{fi:06d}.png"}
                        for fi, rgb in enumerate(frames_rgb)
                    ]

        pq_dict = {
            "observation.state": pa.array([row.tolist() for row in states], type=pa.list_(pa.float32())),
            "action": pa.array([row.tolist() for row in actions], type=pa.list_(pa.float32())),
            "timestamp": pa.array(timestamps.tolist(), type=pa.float32()),
            "frame_index": pa.array(list(range(n_frames)), type=pa.int64()),
            "episode_index": pa.array([new_ep_idx] * n_frames, type=pa.int64()),
            "index": pa.array(list(range(global_frame_index, global_frame_index + n_frames)), type=pa.int64()),
            "task_index": pa.array([new_t_idx] * n_frames, type=pa.int64()),
        }
        img_struct_type = pa.struct([("bytes", pa.binary()), ("path", pa.string())])
        for out_img_key, img_rows in embedded_image_columns.items():
            pq_dict[out_img_key] = pa.array(img_rows, type=img_struct_type)

        out_pq = output / "data" / f"chunk-{chunk_idx:03d}" / f"episode_{new_ep_idx:06d}.parquet"
        out_pq.parent.mkdir(parents=True, exist_ok=True)
        pq.write_table(pa.table(pq_dict), out_pq)

        episodes_jsonl.append({
            "episode_index": new_ep_idx,
            "tasks": [prompt],
            "length": n_frames,
            "source_episode_index": src_ep_idx,
        })
        episodes_stats_jsonl.append({"episode_index": new_ep_idx, "stats": ep_stats})
        global_frame_index += n_frames

        print(json.dumps({"type": "progress", "completed": new_ep_idx + 1, "total": total_episodes}), file=sys.stderr, flush=True)

    # Write meta/tasks.jsonl, episodes.jsonl, episodes_stats.jsonl, stats.json, info.json
    tasks_lines = [
        json.dumps({"task_index": idx, "task": text}, ensure_ascii=False)
        for text, idx in sorted(task_to_new_index.items(), key=lambda kv: kv[1])
    ]
    (output / "meta" / "tasks.jsonl").write_text("\n".join(tasks_lines) + "\n", encoding="utf-8")
    (output / "meta" / "episodes.jsonl").write_text(
        "\n".join(json.dumps(rec, ensure_ascii=False) for rec in episodes_jsonl) + "\n",
        encoding="utf-8",
    )
    (output / "meta" / "episodes_stats.jsonl").write_text(
        "\n".join(json.dumps(rec, ensure_ascii=False) for rec in episodes_stats_jsonl) + "\n",
        encoding="utf-8",
    )

    all_states = np.concatenate(all_states_list, axis=0)
    all_actions = np.concatenate(all_actions_list, axis=0)
    all_ts = np.concatenate(all_ts_list, axis=0)
    global_stats: dict = {
        "observation.state": _array_stats(all_states),
        "action": _array_stats(all_actions),
        "timestamp": _array_stats(all_ts),
        "frame_index": _array_stats(np.arange(global_frame_index, dtype=np.int64)),
        "episode_index": _array_stats(np.arange(total_episodes, dtype=np.int64)),
        "index": _array_stats(np.arange(global_frame_index, dtype=np.int64)),
        "task_index": _array_stats(np.arange(len(task_to_new_index), dtype=np.int64)),
    }
    for out_img_key, samples in cam_sample_frames.items():
        if samples:
            global_stats[out_img_key] = _image_stats(samples)
    (output / "meta" / "stats.json").write_text(json.dumps(global_stats, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    out_features: dict = {
        "observation.state": features.get("observation.state"),
        "action": features.get("action"),
    }
    for out_img_key, shape in sorted(cam_shapes.items()):
        h, w, c = shape
        if storage_mode == "video":
            out_features[out_img_key] = {
                "dtype": "video",
                "shape": [h, w, c],
                "names": ["height", "width", "channels"],
                "info": {
                    "video.fps": float(fps),
                    "video.height": h,
                    "video.width": w,
                    "video.channels": c,
                    "video.codec": "h264",
                    "video.pix_fmt": "yuv420p",
                    "video.is_depth_map": False,
                    "has_audio": False,
                },
            }
        else:
            out_features[out_img_key] = {
                "dtype": "image",
                "shape": [h, w, c],
                "names": ["height", "width", "channels"],
            }
    out_features.update({
        "timestamp": {"dtype": "float32", "shape": [1], "names": None},
        "frame_index": {"dtype": "int64", "shape": [1], "names": None},
        "episode_index": {"dtype": "int64", "shape": [1], "names": None},
        "index": {"dtype": "int64", "shape": [1], "names": None},
        "task_index": {"dtype": "int64", "shape": [1], "names": None},
    })

    out_info = {
        "codebase_version": "v2.1",
        "robot_type": info.get("robot_type") or "panthera_follower",
        "repo_id": repo_id,
        "total_episodes": total_episodes,
        "total_frames": global_frame_index,
        "total_tasks": len(task_to_new_index),
        "total_videos": total_episodes * len(cam_shapes) if storage_mode == "video" else 0,
        "total_chunks": max(1, (total_episodes + CHUNKS_SIZE - 1) // CHUNKS_SIZE),
        "chunks_size": CHUNKS_SIZE,
        "fps": fps,
        "splits": {"train": f"0:{total_episodes}"},
        "data_path": "data/chunk-{episode_chunk:03d}/episode_{episode_index:06d}.parquet",
        "video_path": "videos/chunk-{episode_chunk:03d}/{video_key}/episode_{episode_index:06d}.mp4" if storage_mode == "video" else None,
        "features": out_features,
    }
    (output / "meta" / "info.json").write_text(json.dumps(out_info, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    return {
        "status": "compatible",
        "targetFormat": "lerobot-v2.1",
        "storageMode": storage_mode,
        "cameraProfile": camera_profile,
        "episodeCount": total_episodes,
        "totalEpisodes": total_episodes,
        "totalFrames": global_frame_index,
        "trimmedFrames": total_trimmed_frames,
        "trimIdle": trim_idle,
        "taskOverride": clean_task_override or None,
        "excludedEpisodes": sorted(excluded),
        "episodes": episodes_jsonl,
        "cameras": [k.removeprefix("observation.images.") for k in sorted(cam_shapes.keys())],
        "fps": fps,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="LeRobot v3 to cleaned LeRobot v2.1 converter")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_ins = sub.add_parser("inspect")
    p_ins.add_argument("source", type=Path)
    p_ins.add_argument("--camera-profile", default="lerobot")
    p_ins.add_argument("--exclude-episodes", default="")

    p_conv = sub.add_parser("convert")
    p_conv.add_argument("source", type=Path)
    p_conv.add_argument("output", type=Path)
    p_conv.add_argument("--repo-id", default="local/dataset")
    p_conv.add_argument("--fps", type=int, default=0)
    p_conv.add_argument("--storage-mode", choices=("video", "image"), default="video")
    p_conv.add_argument("--camera-profile", default="lerobot")
    p_conv.add_argument("--exclude-episodes", default="")
    p_conv.add_argument("--trim-idle", action="store_true", help="Trim leading/trailing idle dead-time frames")
    p_conv.add_argument("--task-override", default="", help="Optional replacement task prompt for real-robot export")

    args = parser.parse_args()
    excluded = _parse_excluded(args.exclude_episodes)
    if args.cmd == "inspect":
        result = inspect_v3(args.source.resolve(), args.camera_profile, excluded)
        print(json.dumps(result, ensure_ascii=False))
    else:
        result = convert_v3_to_v21(
            source=args.source.resolve(),
            output=args.output.resolve(),
            repo_id=args.repo_id,
            fps_override=args.fps if args.fps > 0 else None,
            storage_mode=args.storage_mode,
            camera_profile=args.camera_profile,
            excluded=excluded,
            trim_idle=bool(args.trim_idle),
            task_override=args.task_override,
        )
        print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"status": "error", "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        raise
