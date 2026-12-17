#!/usr/bin/env python3
"""Track B Model Weight & Lineage Audit Engine.

Supports:
  1. Safetensors checkpoints (single file or sharded `model.safetensors.index.json`, FluxVLA / LeRobot / PyTorch Pi0.5)
  2. PyTorch checkpoints (`pytorch_model.bin`, `*.pt`, `*.pth`)
  3. OpenPI JAX / Orbax checkpoints (`params/` OCDBT/Zarr + `assets/**/norm_stats.json`)

Capabilities:
  - Tensor integrity audit: tensor count, total params, dtype distribution, NaN/Inf detection, all-zero tensor checks
  - Optional SHA256SUMS file integrity verification
  - Module-level Weight Diff vs Base (`maxAbsDiff`, `l2Diff`, `relL2`, `changedRatio`)
    supporting both PyTorch dot-paths and OpenPI JAX/Flax slash-paths (`PaliGemma/img`, `PaliGemma/llm`, `*_1` Expert, LoRA, Heads)
  - Configurable Frozen Layer Hard Gate (default: `vision_encoder` / SigLIP `maxAbsDiff <= freeze_tol`)
  - `norm_stats.json` / `dataset_statistics.json` self-check & optional comparison against training dataset `meta/stats.json`
  - Dual execution mode: local HTStation async job OR remote training-cluster CLI (`--push-url` + `--token`)
"""

from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import hashlib
import json
import math
from pathlib import Path
import re
import sys
import urllib.error
import urllib.request

import numpy as np

try:
    import torch  # type: ignore
except ImportError:
    torch = None

try:
    from safetensors import safe_open  # type: ignore
except ImportError:
    safe_open = None

try:
    import orbax.checkpoint as ocp  # type: ignore
except ImportError:
    ocp = None

try:
    import tensorstore as ts  # type: ignore
except ImportError:
    ts = None


MODULE_LABELS_BY_ARCH: dict[str, dict[str, dict]] = {
    "vla": {
        "vision_encoder": {"label": "Vision Encoder (SigLIP / ViT)", "order": 1},
        "vlm_backbone": {"label": "VLM Backbone (PaliGemma / Gemma)", "order": 2},
        "lora_adapters": {"label": "LoRA Adapters", "order": 3},
        "action_expert": {"label": "Action Expert (Flow / Diffusion)", "order": 4},
        "heads_projections": {"label": "Projectors & Action Heads", "order": 5},
        "other": {"label": "Other Parameters", "order": 6},
    },
    "act": {
        "vision_encoder": {"label": "Vision Backbone (ResNet)", "order": 1},
        "cvae_encoder": {"label": "CVAE Encoder (Latent Style)", "order": 2},
        "transformer_backbone": {"label": "DETR Transformer (Encoder / Decoder)", "order": 3},
        "heads_projections": {"label": "Input Projections & Action Head", "order": 4},
        "other": {"label": "Other Parameters", "order": 5},
    },
    "diffusion": {
        "vision_encoder": {"label": "Vision Encoder (ResNet / ViT)", "order": 1},
        "action_expert": {"label": "Conditional U-Net (Diffusion Denoiser)", "order": 2},
        "transformer_backbone": {"label": "Policy Backbone", "order": 3},
        "heads_projections": {"label": "Projectors & Output Heads", "order": 4},
        "other": {"label": "Other Parameters", "order": 5},
    },
    "generic": {
        "vision_encoder": {"label": "Vision Encoder / Backbone", "order": 1},
        "vlm_backbone": {"label": "VLM / Language Backbone", "order": 2},
        "cvae_encoder": {"label": "CVAE Encoder", "order": 2},
        "transformer_backbone": {"label": "Transformer Backbone", "order": 3},
        "lora_adapters": {"label": "LoRA Adapters", "order": 4},
        "action_expert": {"label": "Action Expert / Denoiser", "order": 5},
        "heads_projections": {"label": "Projectors & Action Heads", "order": 6},
        "other": {"label": "Other Parameters", "order": 7},
    },
}


def _emit_progress(completed: int, total: int) -> None:
    print(json.dumps({"type": "progress", "completed": int(completed), "total": max(1, int(total))}), file=sys.stderr, flush=True)


def _detect_architecture(config: dict, ckpt_format: str, keys: list[str]) -> tuple[str, str | None]:
    policy_type = str(config.get("type") or "").strip().lower()
    model_type = str(config.get("model_type") or "").strip().lower()
    vision_backbone = str(config.get("vision_backbone") or "").strip() or None
    joined_sample = " ".join(k.lower() for k in keys[:120])

    if policy_type == "act" or "vae_encoder" in joined_sample:
        return "act", vision_backbone
    if policy_type == "diffusion" or any(tok in joined_sample for tok in ("noise_pred_net", "unet.", ".unet.")):
        return "diffusion", vision_backbone
    if ckpt_format == "openpi-jax-orbax" or any(
        tok in policy_type or tok in model_type
        for tok in ("pi0", "pi05", "smolvla", "paligemma", "fluxvla", "vla", "groot")
    ) or any(
        tok in joined_sample
        for tok in ("siglip", "paligemma", "vision_tower", "language_model", "gemma_expert", "action_expert")
    ):
        return "vla", vision_backbone
    return "generic", vision_backbone


def _module_meta(arch: str, mod: str, vision_backbone: str | None = None) -> dict:
    table = MODULE_LABELS_BY_ARCH.get(arch) or MODULE_LABELS_BY_ARCH["generic"]
    meta = dict(table.get(mod) or MODULE_LABELS_BY_ARCH["generic"].get(mod) or {"label": mod, "order": 99})
    if arch == "act" and mod == "vision_encoder" and vision_backbone:
        meta["label"] = f"Vision Backbone ({vision_backbone})"
    return meta


def _classify_module(key: str, arch: str = "generic") -> str:
    low = key.lower().replace("\\", "/")
    # 1. LoRA adapters first so LoRA inside VLM/vision is tracked separately
    if any(tok in low for tok in ("lora_a", "lora_b", ".lora.", "/lora", "lora_alpha", "lora_magnitude")):
        return "lora_adapters"
    # 2. ACT-specific CVAE Encoder & ResNet Vision Backbone
    if arch == "act" or "vae_encoder" in low:
        if "vae_encoder" in low:
            return "cvae_encoder"
        if any(tok in low for tok in ("backbone.conv", "backbone.bn", "backbone.layer", "backbone.body", "resnet")):
            return "vision_encoder"
        if any(tok in low for tok in ("action_head", "input_proj", "output_proj", "proj.")):
            return "heads_projections"
        if any(tok in low for tok in (".encoder.", ".decoder.", "encoder_1d", "decoder_pos", "transformer")):
            return "transformer_backbone"
    # 3. Vision encoder (PyTorch SigLIP/ViT, OpenPI JAX PaliGemma/img, ResNet backbones)
    if any(tok in low for tok in (
        "vision_tower", "vision_model", "siglip", "paligemma/img", "paligemma.img",
        "/img/", "img/embedding", "img/transformer", "visual.", "rgb_encoder", "image_encoder",
        "backbone.body", "backbone.layer", "backbone.conv", "backbone.bn", "resnet",
    )):
        return "vision_encoder"
    # 4. Action Expert / Diffusion Denoiser
    if any(tok in low for tok in (
        "action_expert", "gemma_expert", "expert", "diffusion", "unet", "noise_pred_net", "flow_matching", "denoiser",
    )) or re.search(r"(?:^|[./])(?:mlp|attn|pre_attention_norm|pre_ffw_norm|q_einsum|kv_einsum|attn_vec_einsum|gating_einsum|linear)_1(?:[./]|$)", low):
        return "action_expert"
    # 5. Projections & Heads
    if any(tok in low for tok in (
        "action_in_proj", "action_out_proj", "state_proj", "action_time_mlp", "time_mlp",
        "multi_modal_projector", "mm_projector", "projector", "action_head", "lm_head", "policy_head",
        "input_proj", "output_proj",
    )):
        return "heads_projections"
    # 6. VLM / LLM Backbone (only for VLM/LLM keys, never mislabeling generic DETR encoder/decoder as VLM)
    if any(tok in low for tok in (
        "paligemma/llm", "language_model", "paligemma", "gemma", "qwen", "llama", "text_model", "/llm/",
    )):
        return "vlm_backbone"
    if any(tok in low for tok in ("transformer", ".encoder.", ".decoder.", "backbone")):
        return "transformer_backbone"
    return "other"


def _normalize_key_for_match(key: str) -> str:
    k = key.strip()
    for prefix in ("model.", "module.", "policy.", "params/", "params."):
        if k.startswith(prefix):
            k = k[len(prefix):]
    return k


def _resolve_checkpoint_root(path: Path) -> Path:
    if path.is_file():
        return path
    if path.is_dir():
        if (path / "pretrained_model").is_dir() and not any(path.glob("*.safetensors")) and not (path / "params").is_dir():
            return path / "pretrained_model"
    return path


def _detect_checkpoint(path: Path) -> dict:
    resolved = _resolve_checkpoint_root(path.resolve())
    if resolved.is_file():
        suf = resolved.suffix.lower()
        if suf == ".safetensors":
            return {"format": "safetensors", "root": resolved.parent, "files": [resolved], "paramsDir": None}
        if suf in (".pt", ".pth", ".bin", ".ckpt"):
            return {"format": "pytorch", "root": resolved.parent, "files": [resolved], "paramsDir": None}
        return {"format": "unknown", "root": resolved.parent, "files": [resolved], "paramsDir": None}

    if not resolved.is_dir():
        raise FileNotFoundError(f"Checkpoint 路径不存在：{resolved}")

    # 1. Safetensors (single or sharded; exclude LeRobot pre/postprocessor normalizer safetensors from weight count)
    index_file = resolved / "model.safetensors.index.json"
    all_st_files = sorted(resolved.glob("*.safetensors"))
    model_st_files = [
        p for p in all_st_files
        if not p.name.startswith("policy_preprocessor_") and not p.name.startswith("policy_postprocessor_")
    ]
    st_files = model_st_files or all_st_files
    if index_file.is_file():
        try:
            idx_data = json.loads(index_file.read_text(encoding="utf-8"))
            weight_map = idx_data.get("weight_map") or {}
            shard_names = sorted(set(weight_map.values()))
            mapped_files = [resolved / name for name in shard_names if (resolved / name).is_file()]
            if mapped_files:
                st_files = mapped_files
        except Exception:  # noqa: BLE001
            pass
    if st_files:
        return {"format": "safetensors", "root": resolved, "files": st_files, "paramsDir": None}

    # 2. OpenPI JAX / Orbax (`params/` dir or root `_METADATA` / `manifest.ocdbt`)
    params_dir = resolved / "params"
    if params_dir.is_dir() or (resolved / "_METADATA").is_file() or (resolved / "manifest.ocdbt").is_file():
        target_params = params_dir if params_dir.is_dir() else resolved
        return {"format": "openpi-jax-orbax", "root": resolved, "files": [], "paramsDir": target_params}

    # 3. PyTorch files
    pt_files = sorted(
        p for p in resolved.iterdir()
        if p.is_file() and (p.name == "pytorch_model.bin" or p.suffix.lower() in (".pt", ".pth", ".bin", ".ckpt"))
    )
    if pt_files:
        return {"format": "pytorch", "root": resolved, "files": pt_files, "paramsDir": None}

    return {"format": "unknown", "root": resolved, "files": [], "paramsDir": None}


def _to_float32_numpy(tensor) -> tuple[np.ndarray, str]:
    if torch is not None and isinstance(tensor, torch.Tensor):
        dtype_name = str(tensor.dtype).replace("torch.", "")
        arr = tensor.detach().to(dtype=torch.float32, device="cpu").numpy()
        return arr, dtype_name
    arr = np.asarray(tensor)
    dtype_name = str(arr.dtype)
    if arr.dtype != np.float32:
        arr = arr.astype(np.float32, copy=False)
    return arr, dtype_name


def _flatten_pytree(tree, prefix: str = "") -> list[tuple[str, object]]:
    items: list[tuple[str, object]] = []
    if isinstance(tree, dict):
        for k in sorted(tree.keys(), key=str):
            sub_prefix = f"{prefix}/{k}" if prefix else str(k)
            items.extend(_flatten_pytree(tree[k], sub_prefix))
    elif isinstance(tree, (list, tuple)):
        for i, v in enumerate(tree):
            sub_prefix = f"{prefix}/{i}" if prefix else str(i)
            items.extend(_flatten_pytree(v, sub_prefix))
    else:
        items.append((prefix or "tensor", tree))
    return items


class CheckpointReader:
    """Lazy/streaming tensor accessor across safetensors, PyTorch, and OpenPI JAX Orbax."""

    def __init__(self, path: Path):
        self.source_path = path.resolve()
        self.meta = _detect_checkpoint(self.source_path)
        self.format: str = self.meta["format"]
        self.root: Path = self.meta["root"]
        self.files: list[Path] = self.meta["files"]
        self.params_dir: Path | None = self.meta["paramsDir"]
        self.mode: str = "full"
        self.note: str | None = None
        self._st_handles: list[tuple[Path, object]] = []
        self._st_key_map: dict[str, tuple[object, str]] = {}
        self._dict_tensors: dict[str, object] = {}
        self._metadata_only_specs: dict[str, dict] = {}
        self._open()

    def _open(self) -> None:
        if self.format == "safetensors":
            if safe_open is None:
                raise RuntimeError("当前 Python 环境缺少 safetensors，无法读取 .safetensors 权重")
            fw = "pt" if torch is not None else "numpy"
            for fpath in self.files:
                handle = safe_open(str(fpath), framework=fw, device="cpu")
                self._st_handles.append((fpath, handle))
                for key in handle.keys():
                    self._st_key_map[key] = (handle, key)
            return

        if self.format == "pytorch":
            if torch is None:
                raise RuntimeError("当前 Python 环境缺少 torch，无法读取 PyTorch 权重")
            for fpath in self.files:
                try:
                    loaded = torch.load(str(fpath), map_location="cpu", weights_only=True)
                except Exception:  # noqa: BLE001
                    loaded = torch.load(str(fpath), map_location="cpu", weights_only=False)
                if isinstance(loaded, dict):
                    for candidate in ("state_dict", "model_state_dict", "model", "params"):
                        if isinstance(loaded.get(candidate), dict):
                            loaded = loaded[candidate]
                            break
                    for k, v in loaded.items():
                        if isinstance(v, torch.Tensor) or isinstance(v, np.ndarray):
                            self._dict_tensors[str(k)] = v
            return

        if self.format == "openpi-jax-orbax" and self.params_dir is not None:
            if ocp is not None:
                try:
                    ckptr = ocp.StandardCheckpointer()
                    tree = ckptr.restore(str(self.params_dir))
                    for k, v in _flatten_pytree(tree):
                        if hasattr(v, "shape"):
                            self._dict_tensors[k] = np.asarray(v)
                    return
                except Exception as exc:  # noqa: BLE001
                    self.note = f"Orbax StandardCheckpointer 读取失败，尝试元数据审计：{exc}"
            # Metadata-only fallback when orbax/tensorstore isn't installed on station PC
            self.mode = "metadata_only"
            if not self.note:
                self.note = "当前环境未安装 orbax-checkpoint / tensorstore，已完成目录结构、Orbax _METADATA 与 norm_stats 体检；如需完整张量级 Weight Diff，请在 OpenPI 训练机运行本脚本并 --push-url 上报。"
            self._load_orbax_metadata()
            return

    def _load_orbax_metadata(self) -> None:
        if self.params_dir is None:
            return
        meta_file = self.params_dir / "_METADATA"
        if not meta_file.is_file():
            return
        try:
            raw = json.loads(meta_file.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001
            return
        tree_meta = raw.get("tree_metadata") if isinstance(raw, dict) else None
        if not isinstance(tree_meta, dict):
            return
        for raw_key, spec in tree_meta.items():
            # Orbax _METADATA stores keys as JSON-encoded tuples or slash paths
            clean_key = str(raw_key)
            if clean_key.startswith("(") or clean_key.startswith("["):
                parts = re.findall(r"'([^']+)'|\"([^\"]+)\"", clean_key)
                joined = "/".join(a or b for a, b in parts)
                if joined:
                    clean_key = joined
            if isinstance(spec, dict):
                vmeta = spec.get("value_metadata") if isinstance(spec.get("value_metadata"), dict) else spec
                self._metadata_only_specs[clean_key] = {
                    "shape": vmeta.get("shape") or spec.get("shape") or [],
                    "dtype": str(vmeta.get("dtype") or spec.get("dtype") or "unknown"),
                }

    def keys(self) -> list[str]:
        if self.format == "safetensors":
            return list(self._st_key_map.keys())
        if self.mode == "metadata_only":
            return list(self._metadata_only_specs.keys())
        return list(self._dict_tensors.keys())

    def get_tensor_f32(self, key: str) -> tuple[np.ndarray, str] | None:
        if self.format == "safetensors":
            entry = self._st_key_map.get(key)
            if not entry:
                return None
            handle, raw_key = entry
            return _to_float32_numpy(handle.get_tensor(raw_key))
        if self.mode == "metadata_only":
            return None
        val = self._dict_tensors.get(key)
        if val is None:
            return None
        return _to_float32_numpy(val)

    def get_metadata_spec(self, key: str) -> dict | None:
        return self._metadata_only_specs.get(key)

    def close(self) -> None:
        self._st_handles.clear()
        self._st_key_map.clear()
        self._dict_tensors.clear()


def _find_norm_stats_file(ckpt_root: Path) -> Path | None:
    direct_candidates = [
        ckpt_root / "norm_stats.json",
        ckpt_root / "dataset_statistics.json",
        ckpt_root.parent / "norm_stats.json",
    ]
    for cand in direct_candidates:
        if cand.is_file():
            return cand
    # OpenPI stores norm_stats under assets/<asset_id>/norm_stats.json
    for base in (ckpt_root, ckpt_root.parent):
        assets_dir = base / "assets"
        if assets_dir.is_dir():
            matches = sorted(assets_dir.glob("**/norm_stats.json"))
            if matches:
                return matches[0]
    return None


def _extract_canonical_norm_stats(data: dict) -> dict[str, dict]:
    """Normalize OpenPI (`norm_stats.{state,actions}`) and LeRobot (`{observation.state,action}`) stats."""
    root = data.get("norm_stats") if isinstance(data.get("norm_stats"), dict) else data
    out: dict[str, dict] = {}
    for canonical, aliases in (
        ("state", ("observation.state", "state", "proprio")),
        ("action", ("action", "actions")),
    ):
        for alias in aliases:
            block = root.get(alias)
            if isinstance(block, dict) and any(k in block for k in ("mean", "std", "q01", "q99")):
                out[canonical] = block
                break
    return out


def _find_lerobot_normalizer_safetensors(ckpt_root: Path) -> Path | None:
    for pattern in ("policy_preprocessor_*normalizer*.safetensors", "policy_postprocessor_*unnormalizer*.safetensors"):
        matches = sorted(ckpt_root.glob(pattern))
        if matches:
            return matches[0]
    return None


def _extract_stats_from_normalizer_safetensors(path: Path) -> dict[str, dict]:
    if safe_open is None:
        return {}
    fw = "pt" if torch is not None else "numpy"
    grouped: dict[str, dict[str, list[float]]] = defaultdict(dict)
    with safe_open(str(path), framework=fw, device="cpu") as handle:
        for key in handle.keys():
            for canonical, prefixes in (
                ("state", ("observation.state.", "state.")),
                ("action", ("action.", "actions.")),
            ):
                for pref in prefixes:
                    if key.startswith(pref):
                        field = key[len(pref):]
                        if field in ("mean", "std", "q01", "q99", "min", "max"):
                            arr, _ = _to_float32_numpy(handle.get_tensor(key))
                            grouped[canonical][field] = arr.reshape(-1).tolist()
    return dict(grouped)


def _audit_norm_stats(ckpt_root: Path, dataset_stats_path: Path | None) -> tuple[dict, list[dict]]:
    alerts: list[dict] = []
    stats_file = _find_norm_stats_file(ckpt_root)
    lerobot_norm_file = None if stats_file is not None else _find_lerobot_normalizer_safetensors(ckpt_root)
    if stats_file is None and lerobot_norm_file is None:
        return {
            "found": False,
            "path": None,
            "comparedWithDataset": False,
            "status": "missing",
            "selfChecks": [],
            "comparisons": [],
        }, alerts

    try:
        if stats_file is not None:
            raw_ckpt = json.loads(stats_file.read_text(encoding="utf-8"))
            ckpt_stats = _extract_canonical_norm_stats(raw_ckpt)
            resolved_stats_path = str(stats_file)
        else:
            ckpt_stats = _extract_stats_from_normalizer_safetensors(lerobot_norm_file)
            resolved_stats_path = str(lerobot_norm_file)
    except Exception as exc:  # noqa: BLE001
        alerts.append({"severity": "error", "code": "NORM_STATS_PARSE_ERROR", "message": f"norm_stats 文件解析失败：{exc}"})
        return {
            "found": True,
            "path": str(stats_file or lerobot_norm_file),
            "comparedWithDataset": False,
            "status": "failed",
            "selfChecks": [],
            "comparisons": [],
        }, alerts

    self_checks: list[dict] = []
    has_error = False
    has_warn = False
    for group_name, block in ckpt_stats.items():
        for field in ("mean", "std", "q01", "q99"):
            vals = block.get(field)
            if not isinstance(vals, list) or not vals:
                continue
            arr = np.asarray(vals, dtype=np.float64)
            non_finite = int((~np.isfinite(arr)).sum())
            zero_std = int((np.abs(arr) < 1e-8).sum()) if field == "std" else 0
            if non_finite > 0:
                has_error = True
                alerts.append({"severity": "error", "code": "NORM_STATS_NON_FINITE", "message": f"模型 norm_stats.{group_name}.{field} 含 {non_finite} 个 NaN/Inf"})
            if zero_std > 0:
                has_warn = True
                alerts.append({"severity": "warn", "code": "NORM_STATS_ZERO_STD", "message": f"模型 norm_stats.{group_name}.std 有 {zero_std} 个零方差维度（静止通道）"})
            self_checks.append({
                "group": group_name,
                "field": field,
                "dim": int(arr.size),
                "nonFinite": non_finite,
                "zeroStdCount": zero_std,
            })

    comparisons: list[dict] = []
    compared = False
    if dataset_stats_path is not None and dataset_stats_path.is_file():
        try:
            raw_ds = json.loads(dataset_stats_path.read_text(encoding="utf-8"))
            ds_stats = _extract_canonical_norm_stats(raw_ds)
            compared = True
            for group_name in ("state", "action"):
                c_blk = ckpt_stats.get(group_name)
                d_blk = ds_stats.get(group_name)
                if not c_blk or not d_blk:
                    continue
                for field in ("mean", "std", "q01", "q99"):
                    cv = c_blk.get(field)
                    dv = d_blk.get(field)
                    if not isinstance(cv, list) or not isinstance(dv, list):
                        continue
                    c_arr = np.asarray(cv, dtype=np.float64)
                    d_arr = np.asarray(dv, dtype=np.float64)
                    if c_arr.size != d_arr.size:
                        has_error = True
                        msg = f"norm_stats.{group_name}.{field} 维度不匹配：模型 {c_arr.size} vs 数据集 {d_arr.size}"
                        alerts.append({"severity": "error", "code": "NORM_STATS_DIM_MISMATCH", "message": msg})
                        comparisons.append({
                            "group": group_name, "field": field, "matched": False,
                            "modelDim": int(c_arr.size), "datasetDim": int(d_arr.size), "maxAbsDiff": None,
                        })
                        continue
                    diff = float(np.max(np.abs(c_arr - d_arr))) if c_arr.size else 0.0
                    matched = diff <= 1e-3
                    if not matched:
                        has_warn = True
                        alerts.append({
                            "severity": "warn",
                            "code": "NORM_STATS_DRIFT",
                            "message": f"模型与绑定数据集的 norm_stats.{group_name}.{field} 不一致（最大差值 {diff:.4f}）",
                        })
                    comparisons.append({
                        "group": group_name, "field": field, "matched": matched,
                        "modelDim": int(c_arr.size), "datasetDim": int(d_arr.size), "maxAbsDiff": round(diff, 6),
                    })
        except Exception as exc:  # noqa: BLE001
            has_warn = True
            alerts.append({"severity": "warn", "code": "DATASET_STATS_READ_ERROR", "message": f"参照数据集 stats 读取失败：{exc}"})

    status = "failed" if has_error else ("warn" if has_warn else "passed")
    return {
        "found": True,
        "path": resolved_stats_path,
        "groups": sorted(ckpt_stats.keys()),
        "comparedWithDataset": compared,
        "status": status,
        "selfChecks": self_checks,
        "comparisons": comparisons,
    }, alerts


def _verify_sha256sums(ckpt_root: Path) -> dict:
    sha_file = ckpt_root / "SHA256SUMS"
    if not sha_file.is_file():
        return {"present": False, "checked": 0, "mismatched": []}
    checked = 0
    mismatched: list[str] = []
    for line in sha_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(None, 1)
        if len(parts) != 2:
            continue
        expected_hex, rel_path = parts[0].lower(), parts[1].lstrip("*").strip()
        target = ckpt_root / rel_path
        if not target.is_file():
            mismatched.append(f"{rel_path} (文件缺失)")
            continue
        checked += 1
        h = hashlib.sha256()
        with target.open("rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                h.update(chunk)
        if h.hexdigest().lower() != expected_hex:
            mismatched.append(f"{rel_path} (SHA256 不匹配)")
    return {"present": True, "checked": checked, "mismatched": mismatched}


def run_weight_audit(
    *,
    checkpoint_path: Path,
    model_id: str,
    base_path: Path | None = None,
    base_model_name: str | None = None,
    dataset_stats_path: Path | None = None,
    freeze_modules: list[str] | None = None,
    expect_updated_modules: list[str] | None = None,
    freeze_tol: float = 1e-6,
) -> dict:
    freeze_set = set(freeze_modules or [])
    expect_updated_set = set(expect_updated_modules or [])
    alerts: list[dict] = []

    reader = CheckpointReader(checkpoint_path)
    base_reader: CheckpointReader | None = None
    try:
        if reader.format == "unknown":
            alerts.append({"severity": "error", "code": "UNKNOWN_CHECKPOINT_FORMAT", "message": f"未在 {reader.root} 中识别到 safetensors / PyTorch / OpenPI Orbax 权重文件"})

        if base_path is not None:
            base_reader = CheckpointReader(base_path)
            if base_reader.format == "unknown":
                alerts.append({"severity": "warn", "code": "BASE_FORMAT_UNKNOWN", "message": f"基座路径 {base_path} 未识别到有效权重，跳过 Weight Diff"})
                base_reader.close()
                base_reader = None

        keys = reader.keys()
        total_keys = len(keys)

        # Read config.json upfront so architecture-specific academic module taxonomy is exact
        raw_config: dict = {}
        cfg_file = reader.root / "config.json"
        if cfg_file.is_file():
            try:
                raw_config = json.loads(cfg_file.read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001
                raw_config = {}
        arch, vision_backbone = _detect_architecture(raw_config, reader.format, keys)

        base_norm_map: dict[str, str] = {}
        if base_reader is not None and base_reader.mode == "full":
            for bk in base_reader.keys():
                base_norm_map[bk] = bk
                base_norm_map.setdefault(_normalize_key_for_match(bk), bk)

        dtype_counts: Counter[str] = Counter()
        total_params = 0
        nan_tensors: list[str] = []
        inf_tensors: list[str] = []
        zero_tensors: list[str] = []

        mod_acc: dict[str, dict] = defaultdict(lambda: {
            "tensorCount": 0,
            "paramCount": 0,
            "matchedTensors": 0,
            "changedTensors": 0,
            "maxAbsDiff": 0.0,
            "l2DiffSq": 0.0,
            "baseL2Sq": 0.0,
            "nanCount": 0,
        })

        diff_enabled = reader.mode == "full" and base_reader is not None and base_reader.mode == "full"
        report_every = max(1, total_keys // 20)

        for idx, key in enumerate(keys, start=1):
            mod = _classify_module(key, arch)
            acc = mod_acc[mod]
            acc["tensorCount"] += 1

            if reader.mode == "metadata_only":
                spec = reader.get_metadata_spec(key) or {}
                shape = spec.get("shape") or []
                n_el = 1
                for dim in shape:
                    if isinstance(dim, int) and dim > 0:
                        n_el *= dim
                if not shape:
                    n_el = 0
                total_params += n_el
                acc["paramCount"] += n_el
                dtype_counts[str(spec.get("dtype") or "unknown")] += 1
                continue

            got = reader.get_tensor_f32(key)
            if got is None:
                continue
            arr, dtype_name = got
            n_el = int(arr.size)
            total_params += n_el
            acc["paramCount"] += n_el
            dtype_counts[dtype_name] += 1

            has_nan = bool(np.isnan(arr).any()) if n_el > 0 else False
            has_inf = bool(np.isinf(arr).any()) if n_el > 0 else False
            if has_nan:
                nan_tensors.append(key)
                acc["nanCount"] += 1
            if has_inf:
                inf_tensors.append(key)
            if n_el > 0 and not has_nan and not has_inf and float(np.max(np.abs(arr))) == 0.0:
                zero_tensors.append(key)

            if diff_enabled and base_reader is not None:
                b_key = base_norm_map.get(key) or base_norm_map.get(_normalize_key_for_match(key))
                if b_key is not None:
                    b_got = base_reader.get_tensor_f32(b_key)
                    if b_got is not None:
                        b_arr, _ = b_got
                        if b_arr.shape == arr.shape:
                            acc["matchedTensors"] += 1
                            finite_mask = np.isfinite(arr) & np.isfinite(b_arr)
                            if bool(finite_mask.any()):
                                diff = np.abs(arr[finite_mask] - b_arr[finite_mask])
                                max_d = float(diff.max())
                                if max_d > acc["maxAbsDiff"]:
                                    acc["maxAbsDiff"] = max_d
                                if max_d > freeze_tol or has_nan or has_inf:
                                    acc["changedTensors"] += 1
                                acc["l2DiffSq"] += float(np.sum(diff.astype(np.float64) ** 2))
                                acc["baseL2Sq"] += float(np.sum(b_arr[finite_mask].astype(np.float64) ** 2))
                            elif has_nan or has_inf:
                                acc["changedTensors"] += 1

            if idx % report_every == 0 or idx == total_keys:
                _emit_progress(idx, total_keys)

        if total_keys == 0:
            _emit_progress(1, 1)

        if reader.note:
            alerts.append({"severity": "warn", "code": "ORBAX_METADATA_ONLY", "message": reader.note})
        if nan_tensors:
            alerts.append({"severity": "error", "code": "WEIGHT_NAN_DETECTED", "message": f"检测到 {len(nan_tensors)} 个张量含 NaN（例如 {nan_tensors[0]}）"})
        if inf_tensors:
            alerts.append({"severity": "error", "code": "WEIGHT_INF_DETECTED", "message": f"检测到 {len(inf_tensors)} 个张量含 Inf（例如 {inf_tensors[0]}）"})

        # Build module-level weight diff summary
        weight_diff_rows: list[dict] = []
        for mod, acc in sorted(mod_acc.items(), key=lambda kv: _module_meta(arch, kv[0], vision_backbone)["order"]):
            l2_diff = math.sqrt(acc["l2DiffSq"])
            base_l2 = math.sqrt(acc["baseL2Sq"])
            rel_l2 = (l2_diff / base_l2) if base_l2 > 1e-12 else (0.0 if l2_diff == 0.0 else 1.0)
            matched = acc["matchedTensors"]
            weight_diff_rows.append({
                "module": mod,
                "label": _module_meta(arch, mod, vision_backbone)["label"],
                "tensorCount": acc["tensorCount"],
                "paramCount": acc["paramCount"],
                "matchedTensors": matched,
                "changedTensors": acc["changedTensors"],
                "changedRatio": round(acc["changedTensors"] / matched, 4) if matched > 0 else 0.0,
                "maxAbsDiff": round(acc["maxAbsDiff"], 8),
                "l2Diff": round(l2_diff, 6),
                "relL2": round(rel_l2, 6),
                "nanCount": acc["nanCount"],
            })

        # Frozen layer & expected-update gates (only evaluated when Weight Diff ran)
        frozen_checks: list[dict] = []
        by_mod = {row["module"]: row for row in weight_diff_rows}
        if diff_enabled:
            for mod in sorted(freeze_set):
                row = by_mod.get(mod)
                if not row or row["matchedTensors"] == 0:
                    continue
                passed = row["maxAbsDiff"] <= freeze_tol
                frozen_checks.append({
                    "module": mod,
                    "label": row["label"],
                    "rule": f"max_abs_diff <= {freeze_tol}",
                    "observedMaxAbsDiff": row["maxAbsDiff"],
                    "changedTensors": row["changedTensors"],
                    "passed": passed,
                })
                if not passed:
                    alerts.append({
                        "severity": "error",
                        "code": "FROZEN_LAYER_DRIFT",
                        "message": f"冻结门控失败：{row['label']} 发生漂移（max_abs_diff={row['maxAbsDiff']:.6g}，{row['changedTensors']}/{row['matchedTensors']} 个张量变化）",
                    })
            for mod in sorted(expect_updated_set):
                row = by_mod.get(mod)
                if not row or row["matchedTensors"] == 0:
                    continue
                if row["maxAbsDiff"] <= freeze_tol:
                    alerts.append({
                        "severity": "warn",
                        "code": "EXPECTED_TRAINABLE_UNCHANGED",
                        "message": f"预期可训练模块 {row['label']} 与基座完全一致（max_abs_diff=0），请检查冻结/学习率配置",
                    })

        # SHA256SUMS + norm_stats audit
        sha_result = _verify_sha256sums(reader.root)
        if sha_result["mismatched"]:
            alerts.append({
                "severity": "error",
                "code": "SHA256_MISMATCH",
                "message": f"SHA256SUMS 校验失败：{', '.join(sha_result['mismatched'][:3])}",
            })

        norm_stats_audit, norm_alerts = _audit_norm_stats(reader.root, dataset_stats_path)
        alerts.extend(norm_alerts)

        config_summary: dict = {}
        for key_name in ("type", "model_type", "vision_backbone", "architectures", "chunk_size", "n_action_steps", "max_token_len"):
            if key_name in raw_config:
                config_summary[key_name] = raw_config[key_name]

        export_parity = {
            "checkpointFormat": reader.format,
            "architecture": arch,
            "auditMode": reader.mode,
            "diffCompared": diff_enabled,
            "tensorCount": total_keys,
            "totalParams": total_params,
            "dtypes": dict(dtype_counts),
            "nanTensorCount": len(nan_tensors),
            "infTensorCount": len(inf_tensors),
            "allZeroTensorCount": len(zero_tensors),
            "sampleNanTensors": nan_tensors[:5],
            "sampleInfTensors": inf_tensors[:5],
            "sha256": sha_result,
            "configSummary": config_summary,
        }

        has_error = any(a.get("severity") == "error" for a in alerts)
        has_warn = any(a.get("severity") == "warn" for a in alerts)
        status = "failed" if has_error else ("warn" if has_warn else "passed")

        return {
            "schemaVersion": 2,
            "modelId": model_id,
            "status": status,
            "baseModel": base_model_name or (str(base_path) if base_path else None),
            "weightDiffVsBase": weight_diff_rows,
            "frozenLayerChecks": frozen_checks,
            "exportParity": export_parity,
            "normStatsConsistency": norm_stats_audit,
            "trainingTelemetry": None,
            "alerts": alerts,
        }
    finally:
        reader.close()
        if base_reader is not None:
            base_reader.close()


def _push_report(push_url: str, token: str | None, report: dict) -> dict:
    endpoint = push_url.rstrip("/")
    if not endpoint.endswith("/api/v1/model-audits"):
        endpoint = f"{endpoint}/api/v1/model-audits"
    payload = json.dumps(report, ensure_ascii=False, allow_nan=False).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if token:
        headers["X-HTStation-Reporter-Token"] = token
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(endpoint, data=payload, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "ignore")
        raise RuntimeError(f"推送审计报告失败 (HTTP {exc.code}): {body}") from exc


def main() -> None:
    parser = argparse.ArgumentParser(description="HTStation Track B Model Weight Audit Engine")
    parser.add_argument("checkpoint", type=Path, help="Checkpoint file or directory (safetensors / PyTorch / OpenPI Orbax)")
    parser.add_argument("--model-id", required=True, help="HTStation model asset ID (e.g. MDL-...)")
    parser.add_argument("--base", type=Path, default=None, help="Optional base model checkpoint path for Weight Diff")
    parser.add_argument("--base-model-name", default=None, help="Optional human-readable base model label")
    parser.add_argument("--dataset-stats", type=Path, default=None, help="Optional dataset meta/stats.json for norm_stats consistency check")
    parser.add_argument("--freeze-modules", default="vision_encoder", help="Comma-separated modules that must stay frozen (or 'none')")
    parser.add_argument("--expect-updated-modules", default="action_expert", help="Comma-separated modules expected to change (or 'none')")
    parser.add_argument("--freeze-tol", type=float, default=1e-6, help="Max abs diff tolerance for frozen modules")
    parser.add_argument("--push-url", default=None, help="Optional HTStation server URL to POST this audit report (remote training server mode)")
    parser.add_argument("--token", default=None, help="Optional HTStation Reporter/Auth Bearer token for --push-url")
    args = parser.parse_args()

    freeze_list = [] if args.freeze_modules.strip().lower() in ("", "none") else [s.strip() for s in args.freeze_modules.split(",") if s.strip()]
    expect_list = [] if args.expect_updated_modules.strip().lower() in ("", "none") else [s.strip() for s in args.expect_updated_modules.split(",") if s.strip()]

    report = run_weight_audit(
        checkpoint_path=args.checkpoint,
        model_id=args.model_id,
        base_path=args.base,
        base_model_name=args.base_model_name,
        dataset_stats_path=args.dataset_stats,
        freeze_modules=freeze_list,
        expect_updated_modules=expect_list,
        freeze_tol=args.freeze_tol,
    )

    if args.push_url:
        pushed = _push_report(args.push_url, args.token, report)
        print(json.dumps({"pushed": True, "response": pushed, "status": report["status"]}, ensure_ascii=False, allow_nan=False))
    else:
        print(json.dumps(report, ensure_ascii=False, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"status": "error", "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        raise
