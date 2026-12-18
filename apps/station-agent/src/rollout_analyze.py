#!/usr/bin/env python3
"""Track C Evaluation Rollout Analyzer, Funnel Slicer & 6-Frame Wall Generator.

Supports analyzing rollout directories produced by:
  - Panthera-HT FluxVLA real-robot / DAgger runs on deployPC:
      * Batch run dir containing `rollout_*` / `dagger_*` subdirs (each with `rollout.jsonl`, `parameters.json`,
        optional `episode_meta.json`, `cam_high/video.mp4`, `cam_high/frames.jsonl`, `cam_left_wrist/video.mp4`)
      * Single episode dir containing `rollout.jsonl` + `parameters.json`
  - RoboTwin simulation eval runs (`eval_results.json` / `episode_*.json` / `data/episode*.hdf5` / `video/*.mp4`)
  - Generic structured JSONL/JSON manifests (`rollouts.jsonl` / `summary.json`)

Computes:
  - 7-stage configurable task funnel (`lift`, `transport`, `in_pad`, `released`, `home_at_end`, `success`, `no_lift`)
  - Multi-dimensional slicing across `parameters.json` & parsed instructions (target_object, target_plate, checkpoint, rtc_method, ...)
  - Rollout action quality: `peakLiftM`, `|J5|`/`|J6|` median/P95/max, tracking error, pauseRate, inference latency P50/P95, executionErrors
  - DAgger human-in-the-loop metrics: `zeroInterventionSuccessRate`, `avgHumanSteps`, `takeoverStepRatio`, `takeoverSegments`, `labeledCount`/`unlabeledCount`
  - 6-frame visual comparison wall (`t0`, `grasp`, `lift`, `transport`, `release`, `end`) aligned to gripper close/release events when available

Supports dual execution:
  1. Local async job invoked by HTStation EvalService
  2. Remote deployPC CLI push (`--push-url http://... --token $HTSTATION_REPORTER_TOKEN`), optionally bundling lightweight 6-frame JPEGs
"""

from __future__ import annotations

import argparse
import base64
from bisect import bisect_right
from collections import Counter, defaultdict
import io
import json
from pathlib import Path
import re
import sys
import urllib.error
import urllib.request

import cv2
import numpy as np
from PIL import Image

try:
    import h5py  # type: ignore
except ImportError:
    h5py = None

try:
    import av  # type: ignore
except ImportError:
    av = None


DEFAULT_FUNNEL_STAGES = [
    "lift",
    "transport",
    "in_pad",
    "released",
    "home_at_end",
    "success",
]
KEYFRAME_SLOTS = ("t0", "grasp", "lift", "transport", "release", "end")
KEYFRAME_MAX_WIDTH = 240
SLICE_IGNORE_KEYS = {
    "notes",
    "comment",
    "video",
    "videoPath",
    "hdf5Path",
    "timestamp",
    "createdAt",
    "episodeIndex",
    "fps",
}

KNOWN_OBJECTS = (
    "strawberry",
    "stewberry",
    "apple",
    "banana",
    "orange",
    "lemon",
    "pear",
    "peach",
    "mango",
    "grape",
    "bottle",
    "bowl",
    "cup",
    "mug",
    "block",
    "cube",
    "box",
    "can",
)
OBJECT_NORMALIZE = {"stewberry": "strawberry"}
KNOWN_COLORS = ("white", "green", "orange", "yellow", "red", "blue", "black", "pink", "purple", "gray", "grey")


def _emit_progress(completed: int, total: int) -> None:
    print(json.dumps({"type": "progress", "completed": int(completed), "total": max(1, int(total))}), file=sys.stderr, flush=True)


def _read_json(path: Path) -> dict | list | None:
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def _read_jsonl(path: Path) -> list[dict]:
    items: list[dict] = []
    if not path.is_file():
        return items
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                items.append(obj)
        except json.JSONDecodeError:
            continue
    return items


def _encode_keyframe_jpeg(rgb: np.ndarray) -> bytes:
    h, w = rgb.shape[:2]
    if w > KEYFRAME_MAX_WIDTH:
        new_h = max(1, int(round(h * (KEYFRAME_MAX_WIDTH / w))))
        rgb = cv2.resize(rgb, (KEYFRAME_MAX_WIDTH, new_h), interpolation=cv2.INTER_AREA)
    buf = io.BytesIO()
    Image.fromarray(rgb, mode="RGB").save(buf, format="JPEG", quality=78, optimize=True)
    return buf.getvalue()


def _save_keyframe(rgb: np.ndarray, dest: Path) -> str:
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(_encode_keyframe_jpeg(rgb))
    return dest.name


def _extract_video_keyframes(
    video_path: Path,
    ratios: dict[str, float],
    frame_indices: dict[str, int] | None = None,
) -> dict[str, np.ndarray]:
    if not video_path.is_file():
        return {}
    result: dict[str, np.ndarray] = {}

    if frame_indices:
        # Prefer cv2 direct frame index seeking when exact video_frame_index is known
        cap = cv2.VideoCapture(str(video_path))
        try:
            if cap.isOpened():
                total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
                if total > 0:
                    for slot, idx in frame_indices.items():
                        base = max(0, min(total - 1, int(idx)))
                        for back in (0, 1, 3, 6, 12):
                            cand = max(0, base - back)
                            cap.set(cv2.CAP_PROP_POS_FRAMES, cand)
                            ok, frame_bgr = cap.read()
                            if ok and frame_bgr is not None:
                                result[slot] = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
                                break
                if len(result) == len(frame_indices):
                    return result
        finally:
            cap.release()
        result = {}

    if av is not None:
        try:
            with av.open(str(video_path)) as container:
                stream = container.streams.video[0]
                duration = float(stream.duration * stream.time_base) if stream.duration is not None else 0.0
                tb = float(stream.time_base)
                if duration > 0 and tb > 0:
                    for slot, ratio in ratios.items():
                        ts = max(0.0, min(duration - 0.01, duration * float(ratio)))
                        try:
                            container.seek(int(ts / tb), stream=stream, backward=True)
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
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        if total <= 0:
            return {}
        for slot, ratio in ratios.items():
            base = max(0, min(total - 1, int(round((total - 1) * float(ratio)))))
            for back in (0, 1, 3, 6, 12):
                cap.set(cv2.CAP_PROP_POS_FRAMES, max(0, base - back))
                ok, frame_bgr = cap.read()
                if ok and frame_bgr is not None:
                    result[slot] = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
                    break
        return result
    finally:
        cap.release()


def _extract_hdf5_keyframes(hdf5_path: Path, ratios: dict[str, float]) -> dict[str, np.ndarray]:
    if h5py is None or not hdf5_path.is_file():
        return {}
    try:
        with h5py.File(hdf5_path, "r") as handle:
            if "/observation" not in handle:
                return {}
            cam_names = sorted(handle["/observation"].keys())
            preferred = next((c for c in cam_names if "head" in c or "top" in c), cam_names[0] if cam_names else None)
            if not preferred or f"/observation/{preferred}/rgb" not in handle:
                return {}
            ds = handle[f"/observation/{preferred}/rgb"]
            total = int(ds.shape[0])
            if total <= 0:
                return {}
            out: dict[str, np.ndarray] = {}
            for slot, ratio in ratios.items():
                idx = max(0, min(total - 1, int(round((total - 1) * float(ratio)))))
                val = ds[idx]
                if isinstance(val, np.ndarray) and val.ndim == 3:
                    img = np.asarray(val, dtype=np.uint8)
                elif isinstance(val, (bytes, bytearray, memoryview)):
                    img = cv2.imdecode(np.frombuffer(val, dtype=np.uint8), cv2.IMREAD_COLOR)
                else:
                    img = cv2.imdecode(np.asarray(val, dtype=np.uint8).reshape(-1), cv2.IMREAD_COLOR)
                if img is not None and img.ndim == 3 and img.shape[2] == 3:
                    out[slot] = img
            return out
    except Exception:  # noqa: BLE001
        return {}


def _parse_instruction_dimensions(instruction: str) -> dict[str, str]:
    dims: dict[str, str] = {}
    if not instruction:
        return dims
    if any(ord(ch) < 32 for ch in instruction):
        dims["instruction_status"] = "control_char_anomaly"
        return dims
    low = instruction.lower()
    for obj in KNOWN_OBJECTS:
        if re.search(rf"\b{re.escape(obj)}\b", low):
            dims["target_object"] = OBJECT_NORMALIZE.get(obj, obj)
            break
    plate_match = re.search(rf"\b({'|'.join(KNOWN_COLORS)})\s+(plate|pad|mat|bowl|basket|tray)\b", low)
    if plate_match:
        dims["plate_color"] = plate_match.group(1)
        dims["target_container"] = f"{plate_match.group(1)}_{plate_match.group(2)}"
    elif re.search(r"\bpad\b", low):
        dims["target_container"] = "pad"
    return dims


def _is_fluxvla_episode_dir(path: Path) -> bool:
    return path.is_dir() and ((path / "rollout.jsonl").is_file() or (path / "episode_meta.json").is_file())


def _parse_fluxvla_episode(ep_dir: Path, ep_idx: int) -> dict:
    params = _read_json(ep_dir / "parameters.json")
    if not isinstance(params, dict):
        params = {}
    meta = _read_json(ep_dir / "episode_meta.json")
    if not isinstance(meta, dict):
        meta = {}

    robot_cfg = params.get("robot") if isinstance(params.get("robot"), dict) else {}
    traj_cfg = params.get("trajectory") if isinstance(params.get("trajectory"), dict) else {}
    policy_cfg = params.get("policy") if isinstance(params.get("policy"), dict) else {}
    session_cfg = params.get("session") if isinstance(params.get("session"), dict) else {}
    dagger_cfg = params.get("dagger") if isinstance(params.get("dagger"), dict) else {}

    control_hz = float(robot_cfg.get("control_hz") or 30.0)

    instruction = str(meta.get("instruction") or session_cfg.get("instruction") or "").strip()
    is_dagger = bool(meta.get("mode") == "dagger" or dagger_cfg.get("enabled") or ep_dir.name.startswith("dagger_"))

    measured_list: list[list[float]] = []
    target_list: list[list[float]] = []
    ts_ns_list: list[int] = []
    action_sources: Counter[str] = Counter()
    human_steps_stream = 0
    hold_events = 0
    pred_latencies_ms: list[float] = []
    pred_total = 0
    pred_rejected = 0
    rtc_methods: Counter[str] = Counter()
    human_seg_steps: list[int] = []

    rollout_jsonl = ep_dir / "rollout.jsonl"
    if rollout_jsonl.is_file():
        with rollout_jsonl.open("r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(ev, dict):
                    continue
                ev_type = ev.get("event")
                if ev_type == "command":
                    m = ev.get("follower_measured_sdk") or ev.get("measured_sdk")
                    t = ev.get("applied_sdk") or ev.get("sent_sdk") or ev.get("action_sdk") or ev.get("requested_sdk")
                    if isinstance(m, list) and len(m) >= 6:
                        measured_list.append([float(x) for x in m[:7]])
                        if isinstance(t, list) and len(t) >= 6:
                            target_list.append([float(x) for x in t[:7]])
                        else:
                            target_list.append([float(x) for x in m[:7]])
                        ts_ns_list.append(int(ev.get("host_monotonic_ns") or 0))
                    src = ev.get("action_source")
                    if isinstance(src, str) and src:
                        action_sources[src] += 1
                    is_int = bool(ev.get("is_intervention") or src == "human")
                    if is_int:
                        human_steps_stream += 1
                        step_val = int(ev.get("step") if ev.get("step") is not None else len(measured_list) - 1)
                        human_seg_steps.append(step_val)
                    if ev.get("hold_reason"):
                        hold_events += 1
                elif ev_type == "prediction":
                    pred_total += 1
                    if ev.get("accepted") is False:
                        pred_rejected += 1
                    e2e = ev.get("end_to_end_s")
                    if isinstance(e2e, (int, float)) and np.isfinite(e2e):
                        pred_latencies_ms.append(float(e2e) * 1000.0)
                    rm = ev.get("rtc_method")
                    if isinstance(rm, str) and rm:
                        rtc_methods[rm] += 1

    # Derive takeover segments from episode_meta or stream
    takeover_segments: list[dict] = []
    if isinstance(meta.get("segments"), list):
        for seg in meta["segments"]:
            if isinstance(seg, dict) and seg.get("source") == "human":
                st = int(seg.get("start_step") or 0)
                en = int(seg.get("end_step") or st)
                takeover_segments.append({"startStep": st, "endStep": en, "steps": max(1, en - st + 1), "reason": "human"})
    elif human_seg_steps:
        seg_start = human_seg_steps[0]
        prev_s = human_seg_steps[0]
        for s in human_seg_steps[1:]:
            if s > prev_s + 2:
                takeover_segments.append({"startStep": seg_start, "endStep": prev_s, "steps": prev_s - seg_start + 1, "reason": "human"})
                seg_start = s
            prev_s = s
        takeover_segments.append({"startStep": seg_start, "endStep": prev_s, "steps": prev_s - seg_start + 1, "reason": "human"})

    total_steps = int(meta.get("total_steps") or len(measured_list) or 0)
    human_steps = int(meta["human_steps"]) if meta.get("human_steps") is not None else human_steps_stream

    # Compute objective kinematics & control telemetry only (no subjective grasp/stage heuristics)
    aq: dict = {}

    if measured_list:
        arr = np.asarray(measured_list, dtype=np.float32)
        tgt = np.asarray(target_list, dtype=np.float32)
        n_steps, dim = arr.shape
        aq.update(_compute_action_quality_from_arrays(arr, None, fps=control_hz))
        if len(ts_ns_list) >= 2 and ts_ns_list[-1] > ts_ns_list[0]:
            aq["durationSec"] = round((ts_ns_list[-1] - ts_ns_list[0]) / 1e9, 2)

        # Objective tracking error (joint 1..6)
        if tgt.shape[0] == n_steps and tgt.shape[1] >= 6:
            track_err = np.max(np.abs(tgt[:, :6] - arr[:, :6]), axis=1)
            aq["trackingErrorMeanRad"] = round(float(np.mean(track_err)), 4)
            aq["trackingErrorP95Rad"] = round(float(np.quantile(track_err, 0.95)), 4)
            aq["trackingErrorMaxRad"] = round(float(np.max(track_err)), 4)
            cfg_limit = robot_cfg.get("max_tracking_error")
            if isinstance(cfg_limit, (int, float)) and np.isfinite(cfg_limit) and cfg_limit > 0:
                aq["configuredMaxTrackingErrorRad"] = round(float(cfg_limit), 4)

        if action_sources:
            braking_hold = action_sources.get("braking", 0) + action_sources.get("hold", 0)
            aq["brakingHoldSteps"] = braking_hold
            aq["policySteps"] = action_sources.get("policy", 0)
            aq["humanSteps"] = action_sources.get("human", 0)
        if hold_events > 0:
            aq["holdEvents"] = hold_events

        # Objective measured gripper min/max range (rad)
        if dim >= 7:
            g = arr[:, 6]
            aq["gripperMin"] = round(float(np.min(g)), 4)
            aq["gripperMax"] = round(float(np.max(g)), 4)

    if pred_latencies_ms:
        aq["inferenceLatencyP50Ms"] = round(float(np.median(pred_latencies_ms)), 1)
        aq["inferenceLatencyP95Ms"] = round(float(np.quantile(pred_latencies_ms, 0.95)), 1)
        aq["predictionCount"] = pred_total
        aq["predictionRejectedCount"] = pred_rejected

    # Success tri-state strictly from episode_meta.json: True / False / None (unlabeled)
    raw_success = meta.get("success") if "success" in meta else None
    success: bool | None = raw_success if isinstance(raw_success, bool) else None

    # Build clean flat slice parameters from nested FluxVLA parameters.json + instruction
    ckpt_raw = str(meta.get("checkpoint_dir") or policy_cfg.get("checkpoint") or "").strip()
    ckpt_label = None
    if ckpt_raw:
        p_ckpt = Path(ckpt_raw)
        ckpt_label = p_ckpt.parent.name if p_ckpt.suffix else p_ckpt.name
    ep_params: dict = {
        "mode": "dagger" if is_dagger else "rollout",
        "fps": control_hz,
    }
    if ckpt_label:
        ep_params["checkpoint"] = ckpt_label
    if policy_cfg.get("model"):
        ep_params["policy_model"] = str(policy_cfg["model"])
    if traj_cfg.get("rtc_method"):
        ep_params["rtc_method"] = str(traj_cfg["rtc_method"])
    if traj_cfg.get("inference_mode"):
        ep_params["inference_mode"] = str(traj_cfg["inference_mode"])
    if robot_cfg.get("control_mode"):
        ep_params["control_mode"] = str(robot_cfg["control_mode"])
    if policy_cfg.get("denoise_steps") is not None:
        ep_params["denoise_steps"] = str(policy_cfg["denoise_steps"])
    ep_params.update(_parse_instruction_dimensions(instruction))

    # Extract 6 uniformly-spaced timestamped keyframes from cam_high (fallback cam_left_wrist)
    video_path: Path | None = None
    frames_jsonl: Path | None = None
    for cam in ("cam_high", "cam_left_wrist"):
        cand_v = ep_dir / cam / "video.mp4"
        if cand_v.is_file() and cand_v.stat().st_size > 1024:
            video_path = cand_v
            cand_f = ep_dir / cam / "frames.jsonl"
            if cand_f.is_file():
                frames_jsonl = cand_f
            break

    keyframe_ratios = {"t0": 0.0, "grasp": 0.2, "lift": 0.4, "transport": 0.6, "release": 0.8, "end": 0.99}
    keyframe_indices: dict[str, int] | None = None
    n_cmd = len(measured_list)
    if n_cmd >= 2:
        slot_cmd_idx = {slot: min(n_cmd - 1, int(round((n_cmd - 1) * ratio))) for slot, ratio in keyframe_ratios.items()}
        if len(ts_ns_list) == n_cmd and ts_ns_list[0] > 0:
            t0_ns = ts_ns_list[0]
            aq["keyframeTimesSec"] = {slot: round(max(0.0, (ts_ns_list[c_idx] - t0_ns) / 1e9), 1) for slot, c_idx in slot_cmd_idx.items()}
            if frames_jsonl is not None:
                cam_rows = _read_jsonl(frames_jsonl)
                cam_times = [int(r.get("host_monotonic_ns") or 0) for r in cam_rows]
                cam_vidx = [int(r.get("video_frame_index") if r.get("video_frame_index") is not None else i) for i, r in enumerate(cam_rows)]
                if cam_times and cam_times == sorted(cam_times):
                    keyframe_indices = {}
                    for slot, c_idx in slot_cmd_idx.items():
                        t_ns = ts_ns_list[c_idx]
                        pos = max(0, min(len(cam_times) - 1, bisect_right(cam_times, t_ns) - 1))
                        keyframe_indices[slot] = cam_vidx[pos]
        elif aq.get("durationSec") is not None:
            dur = float(aq["durationSec"])
            aq["keyframeTimesSec"] = {slot: round(dur * ratio, 1) for slot, ratio in keyframe_ratios.items()}

    extra_tags: list[str] = []
    if ep_params.get("instruction_status") == "control_char_anomaly":
        extra_tags.append("指令异常字符")
    if pred_rejected > 0:
        extra_tags.append("推理Chunk丢弃")

    return {
        "_dir": str(ep_dir),
        "_format": "fluxvla",
        "_has_ground_truth_funnel": False,
        "_keyframe_ratios": keyframe_ratios,
        "_keyframe_indices": keyframe_indices,
        "episodeIndex": ep_idx,
        "rolloutId": str(meta.get("episode_id") or ep_dir.name),
        "task": instruction or None,
        "success": success,
        "humanSteps": human_steps,
        "totalSteps": total_steps,
        "takeoverSegments": takeover_segments,
        "funnelFlags": {},
        "actionQuality": aq,
        "attributionTags": extra_tags,
        "parameters": ep_params,
        "videoPath": str(video_path) if video_path else None,
        "sourceEpisodeId": ep_dir.name,
    }


def _load_rollout_records(source_dir: Path) -> tuple[list[dict], dict, str]:
    """Discover rollout episode records + batch parameters.json from flexible directory layouts."""
    # 0. Native Panthera-HT FluxVLA deployPC format (single episode or multi-episode batch)
    if _is_fluxvla_episode_dir(source_dir):
        rec = _parse_fluxvla_episode(source_dir, 0)
        return [rec], {"format": "fluxvla", "episodeCount": 1}, "fluxvla"

    fluxvla_subdirs = [sub for sub in sorted(source_dir.iterdir()) if _is_fluxvla_episode_dir(sub)]
    if fluxvla_subdirs:
        records = [_parse_fluxvla_episode(sub, idx) for idx, sub in enumerate(fluxvla_subdirs)]
        first_params = _read_json(fluxvla_subdirs[0] / "parameters.json")
        batch_meta: dict = {"format": "fluxvla", "episodeCount": len(records)}
        if isinstance(first_params, dict):
            if isinstance(first_params.get("policy"), dict):
                batch_meta["policyModel"] = first_params["policy"].get("model")
                batch_meta["checkpoint"] = first_params["policy"].get("checkpoint")
            if isinstance(first_params.get("trajectory"), dict):
                batch_meta["rtcMethod"] = first_params["trajectory"].get("rtc_method")
                batch_meta["horizon"] = first_params["trajectory"].get("horizon")
                batch_meta["executeSteps"] = first_params["trajectory"].get("execute_steps")
            if isinstance(first_params.get("robot"), dict):
                batch_meta["controlHz"] = first_params["robot"].get("control_hz")
                batch_meta["controlMode"] = first_params["robot"].get("control_mode")
        return records, batch_meta, "fluxvla"

    batch_params = _read_json(source_dir / "parameters.json")
    if not isinstance(batch_params, dict):
        batch_params = {}

    # 1. rollouts.jsonl
    jsonl_path = source_dir / "rollouts.jsonl"
    if jsonl_path.is_file():
        records = _read_jsonl(jsonl_path)
        if records:
            return records, batch_params, "generic"

    # 2. eval_results.json / summary.json with `rollouts` or `episodes` list
    for fname in ("eval_results.json", "rollouts.json", "summary.json"):
        payload = _read_json(source_dir / fname)
        if isinstance(payload, dict):
            if isinstance(payload.get("parameters"), dict):
                batch_params = {**payload["parameters"], **batch_params}
            for list_key in ("rollouts", "episodes", "results"):
                if isinstance(payload.get(list_key), list):
                    return [r for r in payload[list_key] if isinstance(r, dict)], batch_params, "generic"
        elif isinstance(payload, list):
            return [r for r in payload if isinstance(r, dict)], batch_params, "generic"

    # 3. Per-episode JSON files: episode_000.json / rollout_0.json / ep0/meta.json
    ep_jsons: list[tuple[int, Path]] = []
    for p in sorted(source_dir.glob("*.json")):
        if p.name in ("parameters.json", "eval_results.json", "summary.json", "rollouts.json"):
            continue
        m = re.search(r"(\d+)", p.stem)
        ep_jsons.append((int(m.group(1)) if m else len(ep_jsons), p))
    for sub in sorted(source_dir.iterdir()):
        if not sub.is_dir():
            continue
        for cand in ("meta.json", "result.json", "episode.json"):
            p = sub / cand
            if p.is_file():
                m = re.search(r"(\d+)", sub.name)
                ep_jsons.append((int(m.group(1)) if m else len(ep_jsons), p))
                break

    if ep_jsons:
        records = []
        for idx, (_, p) in enumerate(sorted(ep_jsons, key=lambda x: x[0])):
            obj = _read_json(p)
            if isinstance(obj, dict):
                obj.setdefault("_dir", str(p.parent))
                obj.setdefault("episodeIndex", idx)
                records.append(obj)
        return records, batch_params, "generic"

    return [], batch_params, "unknown"


def _compute_action_quality_from_arrays(states: np.ndarray | None, endpose_z: np.ndarray | None, fps: float = 30.0) -> dict:
    out: dict = {}
    if endpose_z is not None and endpose_z.size > 0:
        z_base = float(endpose_z[0])
        peak_lift = float(np.max(endpose_z) - min(z_base, float(np.min(endpose_z))))
        out["peakLiftM"] = round(max(0.0, peak_lift), 4)
        out["minZ"] = round(float(np.min(endpose_z)), 4)
        out["maxZ"] = round(float(np.max(endpose_z)), 4)
    if states is not None and states.ndim == 2 and states.shape[0] >= 2:
        n = int(states.shape[0])
        dim = int(states.shape[1])
        arm_cols = min(6, dim)
        step_delta = np.max(np.abs(np.diff(states[:, :arm_cols], axis=0)), axis=1)
        out["pauseRate"] = round(float((step_delta < 0.004).mean()), 4)
        out["durationSec"] = round(n / max(fps, 1.0), 2)
        if dim >= 6:
            j5_cols = [4] + ([11] if dim >= 13 else [])
            j6_cols = [5] + ([12] if dim >= 14 else [])
            abs_j5 = np.abs(states[:, j5_cols]).reshape(-1)
            abs_j6 = np.abs(states[:, j6_cols]).reshape(-1)
            out["absJ5Median"] = round(float(np.median(abs_j5)), 4)
            out["absJ5P95"] = round(float(np.quantile(abs_j5, 0.95)), 4)
            out["absJ5Max"] = round(float(np.max(abs_j5)), 4)
            out["absJ6Median"] = round(float(np.median(abs_j6)), 4)
            out["absJ6P95"] = round(float(np.quantile(abs_j6, 0.95)), 4)
            out["absJ6Max"] = round(float(np.max(abs_j6)), 4)
    return out


def _has_ground_truth_funnel(rec: dict, aq: dict) -> bool:
    if rec.get("_has_ground_truth_funnel") is False:
        return False
    raw_flags = rec.get("funnelFlags")
    if isinstance(raw_flags, dict) and any(k in raw_flags for k in ("lift", "transport", "in_pad", "released", "home_at_end")):
        return True
    if any(k in rec for k in ("lift", "transport", "ever_in_pad", "in_pad", "released", "home_at_end", "peak_lift_m", "endposeZ")):
        return True
    if aq.get("peakLiftM") is not None:
        return True
    return False


def _derive_funnel_flags(rec: dict, aq: dict) -> tuple[dict[str, bool], str | None, bool | None, bool]:
    raw_flags = rec.get("funnelFlags") if isinstance(rec.get("funnelFlags"), dict) else {}
    if "success" in rec and rec["success"] is None:
        success_tri: bool | None = None
    elif "success" in rec:
        success_tri = bool(rec["success"])
    elif "success" in raw_flags:
        success_tri = bool(raw_flags["success"])
    else:
        success_tri = False

    has_gt = _has_ground_truth_funnel(rec, aq)
    if not has_gt:
        return {}, None, success_tri, False

    success_bool = success_tri is True
    peak_lift = aq.get("peakLiftM")
    if peak_lift is None and rec.get("peak_lift_m") is not None:
        peak_lift = float(rec["peak_lift_m"])

    lift = bool(raw_flags.get("lift", rec.get("lift", (peak_lift is not None and peak_lift >= 0.03) or success_bool)))
    transport = bool(raw_flags.get("transport", rec.get("transport", lift and (bool(raw_flags.get("in_pad")) or bool(raw_flags.get("released")) or success_bool))))
    in_pad = bool(raw_flags.get("in_pad", rec.get("ever_in_pad", rec.get("in_pad", success_bool))))
    released = bool(raw_flags.get("released", rec.get("released", success_bool)))
    home_at_end = bool(raw_flags.get("home_at_end", rec.get("home_at_end", success_bool)))

    flags = {
        "lift": lift,
        "transport": transport,
        "in_pad": in_pad,
        "released": released,
        "home_at_end": home_at_end,
        "success": success_bool,
    }
    if success_tri is True:
        stage = "success"
    elif home_at_end:
        stage = "home_at_end"
    elif released:
        stage = "released"
    elif in_pad:
        stage = "in_pad"
    elif transport:
        stage = "transport"
    elif lift:
        stage = "lift"
    else:
        stage = "no_lift"
    return flags, stage, success_tri, True


def _auto_attribution_tags(rec: dict, flags: dict[str, bool], has_gt: bool, success_tri: bool | None, aq: dict, human_steps: int) -> list[str]:
    tags = [str(t).strip() for t in (rec.get("attributionTags") or rec.get("attribution_tags") or []) if str(t).strip()]
    if has_gt and success_tri is False:
        if not flags.get("lift"):
            tags.append("未抬起(<3cm)")
        elif not flags.get("in_pad"):
            tags.append("未进入目标区")
        elif not flags.get("released"):
            tags.append("未释放")
        else:
            tags.append("归位未达标")
    elif success_tri is None:
        tags.append("待人工判定")
    cfg_track_lim = aq.get("configuredMaxTrackingErrorRad")
    if cfg_track_lim is not None and (aq.get("trackingErrorMaxRad") or 0) > float(cfg_track_lim):
        tags.append(f"跟踪偏差超配置上限(>{cfg_track_lim}rad)")
    if (aq.get("executionErrors") or 0) > 0:
        tags.append("执行器报错")
    if human_steps > 0:
        tags.append("DAgger人工接管")
    return sorted(set(tags))


def _resolve_media_path(source_dir: Path, rec: dict, ep_idx: int) -> tuple[Path | None, Path | None]:
    rec_dir = Path(rec["_dir"]) if rec.get("_dir") else source_dir
    video_cand = rec.get("videoPath") or rec.get("video")
    if video_cand:
        vp = Path(video_cand)
        if not vp.is_absolute():
            vp = (rec_dir / vp) if (rec_dir / vp).is_file() else (source_dir / vp)
        if vp.is_file():
            return vp, None
    for pattern in (
        "cam_high/video.mp4",
        "cam_left_wrist/video.mp4",
        f"video/episode{ep_idx}.mp4",
        f"videos/episode_{ep_idx:06d}.mp4",
        f"episode_{ep_idx:03d}.mp4",
        f"episode{ep_idx}.mp4",
        f"rollout_{ep_idx:03d}.mp4",
    ):
        cand = rec_dir / pattern
        if cand.is_file():
            return cand, None
        cand2 = source_dir / pattern
        if cand2.is_file():
            return cand2, None

    hdf5_cand = rec.get("hdf5Path")
    if hdf5_cand:
        hp = Path(hdf5_cand)
        if not hp.is_absolute():
            hp = source_dir / hp
        if hp.is_file():
            return None, hp
    for pattern in (f"data/episode{ep_idx}.hdf5", f"episode{ep_idx}.hdf5"):
        cand = source_dir / pattern
        if cand.is_file():
            return None, cand
    return None, None


def analyze_rollouts(
    *,
    source_dir: Path,
    model_id: str,
    name: str | None = None,
    mode: str | None = None,
    station_id: str | None = None,
    task_name: str | None = None,
    artifacts_dir: Path | None = None,
    dagger_dataset_id: str | None = None,
    inline_keyframes: bool = False,
) -> dict:
    source_dir = source_dir.resolve()
    records, batch_params, detected_format = _load_rollout_records(source_dir)
    if not records:
        raise ValueError(f"未在 {source_dir} 中找到 FluxVLA rollout.jsonl / rollouts.jsonl / eval_results.json / episode_*.json 评测记录")

    total = len(records)
    rollout_entries: list[dict] = []
    stage_counts: Counter[str] = Counter()
    attr_counts: Counter[str] = Counter()
    any_ground_truth_funnel = False
    peak_lifts: list[float] = []
    j5_p95s: list[float] = []
    j6_p95s: list[float] = []
    pause_rates: list[float] = []
    endpoint_errors: list[float] = []
    tracking_p95s: list[float] = []
    latency_p50s: list[float] = []
    latency_p95s: list[float] = []
    exec_errors_total = 0
    total_human_steps = 0
    total_all_steps = 0
    total_takeover_segments = 0
    takeover_episodes = 0

    frames_root = (artifacts_dir / "keyframes") if artifacts_dir else None
    default_ratios = {"t0": 0.0, "grasp": 0.2, "lift": 0.4, "transport": 0.6, "release": 0.8, "end": 0.99}

    for idx, rec in enumerate(records):
        ep_idx = int(rec.get("episodeIndex", rec.get("episode_index", idx)))
        rollout_id = str(rec.get("rolloutId") or rec.get("rollout_id") or f"RO-{ep_idx:04d}")
        ep_task = str(rec.get("task") or rec.get("instruction") or task_name or batch_params.get("task") or "").strip() or None

        # Merge flat slice parameters (FluxVLA episodes already carry their own per-episode parameters.json)
        base_flat = (
            {}
            if detected_format == "fluxvla"
            else {k: v for k, v in batch_params.items() if not isinstance(v, (dict, list)) and k not in ("format", "episodeCount")}
        )
        ep_params = {**base_flat, **(rec.get("parameters") if isinstance(rec.get("parameters"), dict) else {})}
        for direct_k in ("object", "plate_color", "direction", "checkpoint_step", "control_mode", "ood", "lighting", "state_source", "background"):
            if direct_k in rec and direct_k not in ep_params:
                ep_params[direct_k] = rec[direct_k]

        human_steps = int(rec.get("humanSteps", rec.get("human_steps", 0)) or 0)
        total_steps = rec.get("totalSteps", rec.get("total_steps", rec.get("frames")))
        total_steps = int(total_steps) if total_steps is not None else None
        takeover_segments = rec.get("takeoverSegments") or rec.get("takeover_segments") or []
        if not isinstance(takeover_segments, list):
            takeover_segments = []

        # Compute or merge actionQuality
        aq_raw = dict(rec.get("actionQuality") or rec.get("action_quality") or {})
        states_arr = None
        endpose_z_arr = None
        if isinstance(rec.get("states"), list) and rec["states"]:
            states_arr = np.asarray(rec["states"], dtype=np.float32)
        if isinstance(rec.get("endposeZ"), list) and rec["endposeZ"]:
            endpose_z_arr = np.asarray(rec["endposeZ"], dtype=np.float32)
        computed_aq = _compute_action_quality_from_arrays(states_arr, endpose_z_arr, fps=float(ep_params.get("fps") or 30.0))
        aq = {**computed_aq, **aq_raw}
        if "peak_lift_m" in rec and "peakLiftM" not in aq:
            aq["peakLiftM"] = round(float(rec["peak_lift_m"]), 4)
        if "pause_rate" in rec and "pauseRate" not in aq:
            aq["pauseRate"] = round(float(rec["pause_rate"]), 4)
        if "execution_errors" in rec and "executionErrors" not in aq:
            aq["executionErrors"] = int(rec["execution_errors"])

        flags, stage, success_tri, has_gt = _derive_funnel_flags(rec, aq)
        if has_gt:
            any_ground_truth_funnel = True
            for st in DEFAULT_FUNNEL_STAGES:
                if flags.get(st):
                    stage_counts[st] += 1
            if not flags.get("lift"):
                stage_counts["no_lift"] += 1

        zero_intervention = bool(
            rec.get(
                "zeroInterventionSuccess",
                rec.get("zero_intervention_success", success_tri is True and human_steps == 0),
            )
        )
        endpoint_err = rec.get("endpointErrorMm", rec.get("endpoint_error_mm"))
        endpoint_err = round(float(endpoint_err), 2) if endpoint_err is not None else None

        if aq.get("peakLiftM") is not None:
            peak_lifts.append(float(aq["peakLiftM"]))
        if aq.get("absJ5P95") is not None:
            j5_p95s.append(float(aq["absJ5P95"]))
        if aq.get("absJ6P95") is not None:
            j6_p95s.append(float(aq["absJ6P95"]))
        if aq.get("pauseRate") is not None:
            pause_rates.append(float(aq["pauseRate"]))
        if aq.get("trackingErrorP95Rad") is not None:
            tracking_p95s.append(float(aq["trackingErrorP95Rad"]))
        if aq.get("inferenceLatencyP50Ms") is not None:
            latency_p50s.append(float(aq["inferenceLatencyP50Ms"]))
        if aq.get("inferenceLatencyP95Ms") is not None:
            latency_p95s.append(float(aq["inferenceLatencyP95Ms"]))
        if endpoint_err is not None:
            endpoint_errors.append(endpoint_err)
        exec_errors_total += int(aq.get("executionErrors") or 0)

        total_human_steps += human_steps
        if total_steps:
            total_all_steps += total_steps
        if human_steps > 0 or takeover_segments:
            takeover_episodes += 1
            total_takeover_segments += max(len(takeover_segments), 1 if human_steps > 0 else 0)

        tags = _auto_attribution_tags(rec, flags, has_gt, success_tri, aq, human_steps)
        for tag in tags:
            attr_counts[tag] += 1

        # Extract 6-frame keyframe wall
        keyframes_map: dict[str, str] | None = None
        keyframes_inline: dict[str, str] | None = None
        if frames_root is not None or inline_keyframes:
            vpath, hpath = _resolve_media_path(source_dir, rec, ep_idx)
            ratios = rec.get("_keyframe_ratios") if isinstance(rec.get("_keyframe_ratios"), dict) else default_ratios
            f_indices = rec.get("_keyframe_indices") if isinstance(rec.get("_keyframe_indices"), dict) else None
            extracted_rgb = (
                _extract_video_keyframes(vpath, ratios, frame_indices=f_indices)
                if vpath is not None
                else (_extract_hdf5_keyframes(hpath, ratios) if hpath is not None else {})
            )
            if extracted_rgb:
                if frames_root is not None:
                    keyframes_map = {}
                    for slot in KEYFRAME_SLOTS:
                        if slot in extracted_rgb:
                            rel_name = f"ro{ep_idx:04d}_{slot}.jpg"
                            _save_keyframe(extracted_rgb[slot], frames_root / rel_name)
                            keyframes_map[slot] = f"keyframes/{rel_name}"
                if inline_keyframes:
                    keyframes_inline = {}
                    for slot in KEYFRAME_SLOTS:
                        if slot in extracted_rgb:
                            jpeg_bytes = _encode_keyframe_jpeg(extracted_rgb[slot])
                            keyframes_inline[slot] = base64.b64encode(jpeg_bytes).decode("ascii")

        entry = {
            "episodeIndex": ep_idx,
            "rolloutId": rollout_id,
            "task": ep_task,
            "success": success_tri,
            "zeroInterventionSuccess": zero_intervention,
            "humanSteps": human_steps,
            "totalSteps": total_steps,
            "funnelStage": stage,
            "funnelFlags": flags,
            "endpointErrorMm": endpoint_err,
            "actionQuality": aq,
            "takeoverSegments": takeover_segments,
            "attributionTags": tags,
            "parameters": ep_params,
            "keyframes": keyframes_map,
            "sourceEpisodeId": rec.get("sourceEpisodeId") or None,
        }
        if keyframes_inline:
            entry["keyframesInline"] = keyframes_inline
        rollout_entries.append(entry)
        _emit_progress(idx + 1, total)

    labeled_entries = [r for r in rollout_entries if isinstance(r["success"], bool)]
    labeled_count = len(labeled_entries)
    unlabeled_count = total - labeled_count
    succ_total = sum(1 for r in labeled_entries if r["success"] is True)
    zero_total = sum(1 for r in labeled_entries if r["zeroInterventionSuccess"])
    assisted_succ_total = sum(1 for r in labeled_entries if r["success"] is True and not r["zeroInterventionSuccess"])
    failed_total = sum(1 for r in labeled_entries if r["success"] is False)

    # Objective outcome breakdown (always accurate for both sim and real/dagger)
    outcome_breakdown = {
        "autonomousSuccessCount": zero_total,
        "assistedSuccessCount": assisted_succ_total,
        "failedCount": failed_total,
        "unlabeledCount": unlabeled_count,
    }

    # Funnel summary: only emit stage funnel when ground-truth object-pose stages exist (sim / explicit flags)
    funnel_summary: dict = {
        "hasGroundTruthFunnel": any_ground_truth_funnel,
        "totalRollouts": total,
        "labeledCount": labeled_count,
        "unlabeledCount": unlabeled_count,
        "outcomeBreakdown": outcome_breakdown,
        "noLiftCount": int(stage_counts["no_lift"]) if any_ground_truth_funnel else None,
        "stages": [],
        "dominantDropStage": None,
        "dominantDropCount": 0,
    }
    if any_ground_truth_funnel:
        prev_count = total
        biggest_drop_stage = None
        biggest_drop_count = -1
        for st in DEFAULT_FUNNEL_STAGES:
            cnt = int(stage_counts[st])
            drop = max(0, prev_count - cnt)
            if drop > biggest_drop_count:
                biggest_drop_count = drop
                biggest_drop_stage = st
            funnel_summary["stages"].append({
                "stage": st,
                "count": cnt,
                "rate": round(cnt / total, 4) if total else 0.0,
                "stepConversion": round(cnt / prev_count, 4) if prev_count else 0.0,
                "dropCount": drop,
            })
            prev_count = cnt
        funnel_summary["dominantDropStage"] = biggest_drop_stage if biggest_drop_count > 0 else None
        funnel_summary["dominantDropCount"] = max(0, biggest_drop_count)

    # Auto-detect mode if not forced
    if mode is None:
        has_dagger = any(
            (r.get("humanSteps") or 0) > 0 or (r.get("parameters") or {}).get("mode") == "dagger"
            for r in rollout_entries
        )
        if any_ground_truth_funnel and detected_format != "fluxvla":
            mode = "sim"
        elif has_dagger:
            mode = "dagger"
        else:
            mode = "real"

    # Multi-dimensional slices from rollout parameters
    slice_dims: dict[str, dict[str, list[dict]]] = defaultdict(lambda: defaultdict(list))
    for entry in rollout_entries:
        for k, v in (entry["parameters"] or {}).items():
            if k in SLICE_IGNORE_KEYS or v is None or isinstance(v, (dict, list)):
                continue
            slice_dims[str(k)][str(v)].append(entry)

    slices: dict[str, list[dict]] = {}
    for dim_key, buckets in sorted(slice_dims.items()):
        if len(buckets) < 1:
            continue
        rows = []
        for val_key, items in sorted(buckets.items()):
            cnt = len(items)
            labeled_items = [r for r in items if isinstance(r["success"], bool)]
            lcnt = len(labeled_items)
            succ = sum(1 for r in labeled_items if r["success"] is True)
            zero = sum(1 for r in labeled_items if r["zeroInterventionSuccess"])
            avg_h = sum(r["humanSteps"] for r in items) / cnt
            rows.append({
                "value": val_key,
                "count": cnt,
                "labeledCount": lcnt,
                "successCount": succ,
                "successRate": round(succ / lcnt, 4) if lcnt else None,
                "zeroInterventionRate": round(zero / lcnt, 4) if lcnt else None,
                "avgHumanSteps": round(avg_h, 1),
            })
        rows.sort(key=lambda r: (r["successRate"] if r["successRate"] is not None else 2.0, -r["count"]))
        slices[dim_key] = rows

    action_quality_summary = {
        "peakLiftMedianM": round(float(np.median(peak_lifts)), 4) if peak_lifts else None,
        "peakLiftMinM": round(float(np.min(peak_lifts)), 4) if peak_lifts else None,
        "peakLiftOver8cmRate": round(sum(1 for v in peak_lifts if v >= 0.08) / len(peak_lifts), 4) if peak_lifts else None,
        "absJ5P95": round(float(np.quantile(j5_p95s, 0.95)), 4) if j5_p95s else None,
        "absJ5Max": round(float(np.max(j5_p95s)), 4) if j5_p95s else None,
        "absJ6P95": round(float(np.quantile(j6_p95s, 0.95)), 4) if j6_p95s else None,
        "absJ6Max": round(float(np.max(j6_p95s)), 4) if j6_p95s else None,
        "trackingErrorP95Rad": round(float(np.quantile(tracking_p95s, 0.95)), 4) if tracking_p95s else None,
        "inferenceLatencyP50Ms": round(float(np.median(latency_p50s)), 1) if latency_p50s else None,
        "inferenceLatencyP95Ms": round(float(np.quantile(latency_p95s, 0.95)), 1) if latency_p95s else None,
        "pauseRateMean": round(float(np.mean(pause_rates)), 4) if pause_rates else None,
        "endpointErrorMedianMm": round(float(np.median(endpoint_errors)), 2) if endpoint_errors else None,
        "executionErrorsTotal": exec_errors_total,
    }

    dagger_summary = {
        "totalRollouts": total,
        "labeledCount": labeled_count,
        "unlabeledCount": unlabeled_count,
        "successRate": round(succ_total / labeled_count, 4) if labeled_count else None,
        "zeroInterventionSuccessRate": round(zero_total / labeled_count, 4) if labeled_count else None,
        "takeoverEpisodeCount": takeover_episodes,
        "totalTakeoverSegments": total_takeover_segments,
        "avgHumanSteps": round(total_human_steps / total, 2) if total else 0.0,
        "takeoverStepRatio": round(total_human_steps / total_all_steps, 4) if total_all_steps else 0.0,
        "topAttributionTags": [{"tag": t, "count": c} for t, c in attr_counts.most_common(12)],
    }

    return {
        "schemaVersion": 2,
        "name": name or f"{source_dir.name} ({mode})",
        "modelId": model_id,
        "stationId": station_id,
        "mode": mode,
        "taskName": task_name or batch_params.get("task") or rollout_entries[0].get("task"),
        "parameters": {**batch_params, "detectedFormat": detected_format},
        "funnelStages": list(DEFAULT_FUNNEL_STAGES),
        "funnelSummary": funnel_summary,
        "actionQualitySummary": action_quality_summary,
        "daggerSummary": dagger_summary,
        "daggerDatasetId": dagger_dataset_id,
        "slices": slices,
        "sourceDir": str(source_dir),
        "rollouts": rollout_entries,
    }


def _push_eval_run(push_url: str, token: str | None, payload_obj: dict) -> dict:
    endpoint = push_url.rstrip("/")
    if not endpoint.endswith("/api/v1/eval-runs"):
        endpoint = f"{endpoint}/api/v1/eval-runs"
    payload = json.dumps(payload_obj, ensure_ascii=False, allow_nan=False).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if token:
        headers["X-HTStation-Reporter-Token"] = token
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(endpoint, data=payload, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "ignore")
        raise RuntimeError(f"推送评测报告失败 (HTTP {exc.code}): {body}") from exc


def main() -> None:
    parser = argparse.ArgumentParser(description="HTStation Track C Rollout Analyzer & Funnel Slicer")
    parser.add_argument("source", type=Path, help="Rollout directory (FluxVLA deploy/runs/*, rollouts.jsonl, eval_results.json, etc.)")
    parser.add_argument("--model-id", required=True, help="HTStation model asset ID (e.g. MDL-...)")
    parser.add_argument("--name", default=None, help="Eval run display name")
    parser.add_argument("--mode", choices=("sim", "real", "dagger"), default=None, help="Override eval mode (auto-detected if omitted)")
    parser.add_argument("--station-id", default=None)
    parser.add_argument("--task-name", default=None)
    parser.add_argument("--artifacts-dir", type=Path, default=None, help="Directory to write 6-frame keyframe wall JPEGs")
    parser.add_argument("--dagger-dataset-id", default=None)
    parser.add_argument("--push-url", default=None, help="Optional HTStation server URL to POST this EvalRun (remote deployPC mode)")
    parser.add_argument("--token", default=None, help="Optional HTStation Reporter token for --push-url")
    parser.add_argument("--no-keyframes", action="store_true", help="Skip extracting 6-frame JPEG wall when pushing remotely")
    args = parser.parse_args()

    result = analyze_rollouts(
        source_dir=args.source,
        model_id=args.model_id,
        name=args.name,
        mode=args.mode,
        station_id=args.station_id,
        task_name=args.task_name,
        artifacts_dir=args.artifacts_dir.resolve() if args.artifacts_dir else None,
        dagger_dataset_id=args.dagger_dataset_id,
        inline_keyframes=bool(args.push_url and not args.no_keyframes),
    )
    if args.push_url:
        pushed = _push_eval_run(args.push_url, args.token, result)
        print(json.dumps({"pushed": True, "response": pushed, "rolloutCount": len(result["rollouts"])}, ensure_ascii=False, allow_nan=False))
    else:
        print(json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"status": "error", "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        raise
