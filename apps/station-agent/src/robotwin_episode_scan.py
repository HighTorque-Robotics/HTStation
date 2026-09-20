#!/usr/bin/env python3
"""读取 RoboTwin HDF5 的时间序列长度，输出 Episode 元数据。"""
import json
import sys
from pathlib import Path

import h5py


def main():
    result = []
    for path_text in sys.argv[1:]:
        path = Path(path_text)
        index = int(path.stem.removeprefix("episode"))
        with h5py.File(path, "r") as handle:
            candidates = []
            def visit(name, item):
                if not hasattr(item, "shape") or not item.shape or len(item.shape) < 1:
                    return
                leaf = name.rsplit("/", 1)[-1].lower()
                score = {"joint_action": 5, "qpos": 4, "action": 3, "endpose": 2}.get(leaf, 0)
                if score:
                    candidates.append((score, int(item.shape[0])))
            handle.visititems(visit)
            length = max(candidates, key=lambda item: item[0])[1] if candidates else 0
        result.append({"episodeIndex": index, "length": length})
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
