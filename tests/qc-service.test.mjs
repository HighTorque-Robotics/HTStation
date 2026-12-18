import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createHTStation } from "../apps/api/src/server.mjs";

const execFileAsync = promisify(execFile);

const findQcPython = async () => {
  const candidates = [
    process.env.HTSTATION_LEROBOT_PYTHON,
    process.env.HTSTATION_ROBOTWIN_PYTHON,
    "/home/sunteng/.conda/envs/panthera-lerobot-v061/bin/python",
    "python3",
  ].filter(Boolean);
  for (const py of candidates) {
    try {
      await execFileAsync(py, ["-c", "import h5py, cv2, numpy, PIL, pyarrow"], { timeout: 5000 });
      return py;
    } catch {
      // try next
    }
  }
  return null;
};

const loginAsAdmin = async (port) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "htstation-admin" }),
  });
  assert.equal(res.status, 200);
  return res.headers.get("set-cookie").split(";")[0];
};

test("Track A 入库质检生成 L1-L4 报告与 Contact Sheet，且排除清单联动 LeRobot v2.1 转换", async (t) => {
  const python = await findQcPython();
  if (!python) {
    t.skip("当前环境缺少 h5py/cv2/PIL/pyarrow，跳过 Track A 端到端测试");
    return;
  }
  const prevLerobotPy = process.env.HTSTATION_LEROBOT_PYTHON;
  process.env.HTSTATION_LEROBOT_PYTHON = python;
  const root = await mkdtemp(join(tmpdir(), "htstation-track-a-qc-"));
  const dataRoot = join(root, "data");
  const dsRoot = join(dataRoot, "datasets", "DS-QC-HDF5");
  const refRoot = join(dataRoot, "datasets", "DS-REF-V21");
  await mkdir(join(dsRoot, "data"), { recursive: true });
  await mkdir(join(dsRoot, "instructions"), { recursive: true });
  await mkdir(join(refRoot, "meta"), { recursive: true });

  const fixtureScript = `
import sys, h5py, cv2, numpy as np
from pathlib import Path

ds = Path(sys.argv[1])
# Episode 0: healthy textured frames, normal sim gripper cycle 1.0 -> 0.0 -> 1.0
with h5py.File(ds / "data" / "episode0.hdf5", "w") as f:
    n = 60
    vec = np.zeros((n, 7), dtype=np.float32)
    vec[:, 0] = np.linspace(-0.3, 0.3, n)
    vec[:, 1] = np.linspace(0.2, 1.2, n)
    vec[:, 6] = 1.0
    vec[20:40, 6] = 0.0
    f.create_dataset("/joint_action/vector", data=vec)
    rng = np.random.default_rng(42)
    frames = []
    for i in range(n):
        img = rng.integers(60, 200, size=(48, 64, 3), dtype=np.uint8)
        cv2.rectangle(img, (5 + (i % 20), 10), (30 + (i % 20), 35), (220, 120, 40), -1)
        ok, buf = cv2.imencode(".jpg", img)
        assert ok
        frames.append(buf.tobytes())
    max_len = max(len(b) for b in frames)
    f.create_dataset("/observation/head_camera/rgb", data=np.array(frames, dtype=f"|S{max_len}"))

# Episode 1: black screen visual anomaly + unclosed gripper (stays at 1.0)
with h5py.File(ds / "data" / "episode1.hdf5", "w") as f:
    n = 40
    vec = np.zeros((n, 7), dtype=np.float32)
    vec[:, 0] = 2.68  # near J1 limit 2.705
    vec[:, 6] = 1.0   # never closed
    f.create_dataset("/joint_action/vector", data=vec)
    black = np.zeros((48, 64, 3), dtype=np.uint8)
    ok, buf = cv2.imencode(".jpg", black)
    assert ok
    raw = buf.tobytes()
    f.create_dataset("/observation/head_camera/rgb", data=np.array([raw] * n, dtype=f"|S{len(raw)}"))
`;
  await execFileAsync(python, ["-c", fixtureScript, dsRoot], { timeout: 15000 });
  await writeFile(join(dsRoot, "instructions", "episode0.json"), JSON.stringify({ seen: ["Pick up the apple and place it on the red plate."] }));
  await writeFile(join(dsRoot, "instructions", "episode1.json"), JSON.stringify({ seen: ["Pick up the orange and place it on the green plate."] }));
  await writeFile(join(dsRoot, "scene_info.json"), JSON.stringify({
    episode_0: { info: { "{A}": "the apple", "{color}": "red", "{a}": "left" } },
    episode_1: { info: { "{A}": "the orange", "{color}": "green", "{a}": "right" } },
  }));
  // Reference dataset stats with narrower J1 q01..q99 so Episode 1's J1=2.68 triggers norm_stats alert
  await writeFile(join(refRoot, "meta", "stats.json"), JSON.stringify({
    "observation.state": {
      min: [-0.5, 0.0, 0.0, -0.5, -0.5, -0.5, 0.0],
      max: [0.5, 1.5, 1.5, 0.5, 0.5, 0.5, 1.0],
      mean: [0, 0.5, 0.5, 0, 0, 0, 0.5],
      std: [0.2, 0.3, 0.3, 0.2, 0.2, 0.2, 0.3],
      q01: [-0.4, 0.1, 0.1, -0.4, -0.4, -0.4, 0.0],
      q99: [0.4, 1.4, 1.4, 0.4, 0.4, 0.4, 1.0],
      count: 100,
    },
  }));

  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot, recoverInterrupted: false });
  try {
    await app.store.transaction((draft) => {
      draft.datasets.push(
        {
          id: "DS-QC-HDF5",
          name: "水果质检样本",
          format: "robotwin-hdf5",
          provider: "robotwin",
          status: "ready",
          episodeCount: 2,
          taskName: "pick_fruit_color_plate",
          storage: { backend: "local", rootPath: dsRoot },
          manifest: { format: "robotwin-hdf5", files: [{ path: "data/episode0.hdf5", sizeBytes: 1024 }, { path: "data/episode1.hdf5", sizeBytes: 1024 }] },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        {
          id: "DS-REF-V21",
          name: "基线训练集",
          format: "lerobot-v2.1",
          provider: "lerobot",
          status: "ready",
          episodeCount: 10,
          taskName: "pick_fruit_color_plate",
          storage: { backend: "local", rootPath: refRoot },
          manifest: { format: "lerobot-v2.1", files: [{ path: "meta/stats.json", sizeBytes: 256 }] },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      );
      draft.episodes.push(
        { id: "DS-QC-HDF5-EP-000000", datasetId: "DS-QC-HDF5", sequence: 0, frames: 60 },
        { id: "DS-QC-HDF5-EP-000001", datasetId: "DS-QC-HDF5", sequence: 1, frames: 40 },
      );
    });

    await new Promise((resolveListen) => app.server.listen(0, "127.0.0.1", resolveListen));
    const { port } = app.server.address();
    const base = `http://127.0.0.1:${port}/api/v1`;
    const cookie = await loginAsAdmin(port);

    // 1. Trigger QC run with cross-dataset norm_stats reference
    const runRes = await fetch(`${base}/datasets/DS-QC-HDF5/qc-runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ actionHorizon: 20, referenceDatasetId: "DS-REF-V21", stationId: "ST-04" }),
    });
    assert.equal(runRes.status, 202);
    const { data: qcJob } = await runRes.json();
    assert.equal(qcJob.kind, "dataset.qc");
    assert.equal(qcJob.stationId, "ST-04");
    assert.equal(app.service.getNextAgentJob("ST-04"), null);

    // Wait for QC job completion
    const deadline = Date.now() + 15000;
    let finished = qcJob;
    while (Date.now() < deadline && !["completed", "failed"].includes(finished.status)) {
      await new Promise((r) => setTimeout(r, 80));
      finished = app.service.getJob(qcJob.id);
    }
    assert.equal(finished.status, "completed", finished.error?.message || "");
    assert.ok(finished.qcReportId);

    // 2. Inspect full QC report detail & Contact Sheet artifact
    const detailRes = await fetch(`${base}/qc-reports/${finished.qcReportId}`, { headers: { Cookie: cookie } });
    assert.equal(detailRes.status, 200);
    const { data: report } = await detailRes.json();
    const d = report.detail;
    assert.equal(d.summary.episodeCount, 2);
    assert.equal(d.labels.placeholderErrors, 0);
    assert.equal(d.labels.sceneInfoMismatches, 0);
    assert.equal(d.distribution.taskCombinations.length, 2);
    assert.equal(d.kinematics.gripperMotionCounts.active, 1);
    assert.equal(d.kinematics.gripperMotionCounts.static, 1);
    assert.equal(d.kinematics.graspOutcomeCounts, undefined);
    assert.ok(d.kinematics.nearLimitJoints.some((j) => j.name === "J1"));
    assert.equal(d.normStatsAudit.compared, true);
    assert.ok(d.normStatsAudit.alertCount >= 1);
    // Episode 1 (black screen) must be sorted FIRST in Contact Sheet anomaly order
    assert.equal(d.visualContactSheet.sortedSequences[0], 1);

    // Fetch Contact Sheet JPEG thumbnail via artifact endpoint
    const ep1Thumb = d.episodes.find((ep) => ep.sequence === 1).thumbnails.head_camera.t0;
    const thumbRes = await fetch(`${base}/qc-reports/${finished.qcReportId}/artifacts/${ep1Thumb}`, { headers: { Cookie: cookie } });
    assert.equal(thumbRes.status, 200);
    assert.equal(thumbRes.headers.get("content-type"), "image/jpeg");
    const jpegBytes = Buffer.from(await thumbRes.arrayBuffer());
    assert.equal(jpegBytes[0], 0xff);
    assert.equal(jpegBytes[1], 0xd8);

    // 3. Persist manual exclusion list [1] without modifying source HDF5
    const reviewRes = await fetch(`${base}/datasets/DS-QC-HDF5/qc-review`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ excludedEpisodes: [1], notes: { 1: "黑屏且夹爪未闭合" } }),
    });
    assert.equal(reviewRes.status, 200);
    const { data: review } = await reviewRes.json();
    assert.deepEqual(review.excludedEpisodes, [1]);

    // 4. Convert to LeRobot v2.1 -> must automatically skip Episode 1 and keep only Episode 0!
    const converted = await app.storage.convertDataset({
      sourceDatasetId: "DS-QC-HDF5",
      outputDatasetId: "DS-CLEAN-V21",
      conversionId: "CON-CLEAN-V21",
      policyId: "lerobot_v21",
      jobId: "CON-CLEAN-V21",
      fps: 15,
      storageMode: "image",
      cameraProfile: "lerobot",
      requestedBy: "admin",
    });
    assert.equal(converted.episodeCount, 1);
    const epJsonl = (await readFile(join(converted.storage.rootPath, "meta", "episodes.jsonl"), "utf8")).trim().split("\n");
    assert.equal(epJsonl.length, 1);
    assert.equal(JSON.parse(epJsonl[0]).tasks[0], "Pick up the apple and place it on the red plate.");
  } finally {
    if (prevLerobotPy === undefined) delete process.env.HTSTATION_LEROBOT_PYTHON;
    else process.env.HTSTATION_LEROBOT_PYTHON = prevLerobotPy;
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Track A 质检引擎客观统计真机 [0,2] rad 夹爪实测行程与变化幅值，不做主观抓取语义分类", async (t) => {
  const python = await findQcPython();
  if (!python) {
    t.skip("当前环境缺少 pyarrow/numpy，跳过真机夹爪行程测试");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "htstation-qc-real-gripper-"));
  const script = join(process.cwd(), "apps", "station-agent", "src", "dataset_qc.py");
  try {
    const buildRealV21 = `
import json, sys, numpy as np, pyarrow as pa, pyarrow.parquet as pq
from pathlib import Path

out = Path(sys.argv[1])
(out / "meta").mkdir(parents=True)
(out / "data" / "chunk-000").mkdir(parents=True)

# 3 episodes on real Panthera [0, 2] rad gripper:
# ep0: active stroke (1.95 -> 0.95, span=1.00)
# ep1: active stroke (1.95 -> 0.25, span=1.70)
# ep2: static channel (constant 1.95, span=0.00)
mins = [0.95, 0.25, 1.95]
episodes_meta = []
global_idx = 0
for ep_idx, g_min in enumerate(mins):
    n = 30
    states = np.zeros((n, 7), dtype=np.float32)
    states[:, 6] = 1.95
    states[10:20, 6] = g_min
    actions = states.copy()
    tbl = pa.table({
        "observation.state": pa.array(states.tolist(), type=pa.list_(pa.float32(), 7)),
        "action": pa.array(actions.tolist(), type=pa.list_(pa.float32(), 7)),
        "episode_index": pa.array([ep_idx] * n, type=pa.int64()),
        "frame_index": pa.array(list(range(n)), type=pa.int64()),
        "index": pa.array(list(range(global_idx, global_idx + n)), type=pa.int64()),
        "task_index": pa.array([0] * n, type=pa.int64()),
    })
    pq.write_table(tbl, out / "data" / "chunk-000" / f"episode_{ep_idx:06d}.parquet")
    episodes_meta.append({"episode_index": ep_idx, "tasks": ["pick apple"], "length": n})
    global_idx += n

(out / "meta" / "info.json").write_text(json.dumps({
    "codebase_version": "v2.1",
    "total_episodes": 3,
    "total_frames": global_idx,
    "fps": 30,
    "features": {
        "observation.state": {"dtype": "float32", "shape": [7]},
        "action": {"dtype": "float32", "shape": [7]},
    },
}))
(out / "meta" / "tasks.jsonl").write_text(json.dumps({"task_index": 0, "task": "pick apple"}) + "\\n")
(out / "meta" / "episodes.jsonl").write_text("\\n".join(json.dumps(x) for x in episodes_meta) + "\\n")
`;
    await execFileAsync(python, ["-c", buildRealV21, root], { timeout: 15000 });
    const { stdout } = await execFileAsync(python, [script, root, "--dataset-id", "DS-REAL", "--action-horizon", "10"], { timeout: 15000 });
    const report = JSON.parse(stdout.trim());
    assert.equal(report.domain, "real");
    assert.equal(report.kinematics.gripperScale, "real_rad_0_2");
    assert.equal(report.kinematics.gripperMotionCounts.active, 2);
    assert.equal(report.kinematics.gripperMotionCounts.static, 1);
    assert.equal(report.episodes[0].gripper.min, 0.95);
    assert.equal(report.episodes[0].gripper.span, 1.0);
    assert.equal(report.episodes[2].gripper.motionState, "static");
    assert.ok(!report.episodes[2].warnings.some((w) => w.includes("夹爪")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Track A 真机 LeRobot v3 支持共享视频抽帧、遥测告警与排除后导出干净 LeRobot v2.1", async (t) => {
  const python = await findQcPython();
  if (!python) {
    t.skip("当前环境缺少 pyarrow/numpy/cv2，跳过真机 LeRobot v3 测试");
    return;
  }
  const hasAv = await execFileAsync(python, ["-c", "import av"], { timeout: 5000 }).then(() => true).catch(() => false);
  if (!hasAv) {
    t.skip("当前环境缺少 pyav，跳过真机 LeRobot v3 共享视频测试");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "htstation-qc-real-v3-"));
  const prevLerobotPy = process.env.HTSTATION_LEROBOT_PYTHON;
  process.env.HTSTATION_LEROBOT_PYTHON = python;
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: root, recoverInterrupted: false });
  try {
    const dsDir = join(root, "datasets", "DS-REAL-V3");
    const buildRealV3 = `
import json, shutil, subprocess, sys
import numpy as np, pyarrow as pa, pyarrow.parquet as pq
from pathlib import Path

out = Path(sys.argv[1])
(out / "meta" / "episodes" / "chunk-000").mkdir(parents=True)
(out / "data" / "chunk-000").mkdir(parents=True)
vid_path = out / "videos" / "observation.images.wrist" / "chunk-000" / "file-000.mp4"
vid_path.parent.mkdir(parents=True)

fps = 30
# Ep 0: 30 frames clean real-robot trajectory, calibrated gripper [0.05, 0.56], small tracking err
n0 = 30
t0 = np.arange(n0, dtype=np.float32) / fps
s0 = np.zeros((n0, 7), dtype=np.float32)
for i in range(n0):
    s0[i, 0] = 0.2 + 0.02 * i
    s0[i, 1] = 0.6 + 0.01 * i
    s0[i, 6] = 0.55 if (i < 8 or i > 20) else 0.08
a0 = s0.copy()
a0[:, 0] += 0.02

# Ep 1: 40 frames with timestamp drop (+0.25s jump), large leader-follower lag (+0.65 rad), long idle deadtime
n1 = 40
t1 = np.arange(n1, dtype=np.float32) / fps
t1[15:] += 0.25
s1 = np.zeros((n1, 7), dtype=np.float32)
s1[:, 0] = 0.3
s1[15:25, 0] = np.linspace(0.3, 0.8, 10)
s1[:, 6] = 0.55
s1[16:22, 6] = 0.10
a1 = s1.copy()
a1[15:25, 0] += 0.65

all_states = np.concatenate([s0, s1], axis=0)
all_actions = np.concatenate([a0, a1], axis=0)
all_ts = np.concatenate([t0, t1], axis=0)
all_frame_idx = list(range(n0)) + list(range(n1))
all_ep_idx = [0] * n0 + [1] * n1
all_idx = list(range(n0 + n1))
all_task_idx = [0] * (n0 + n1)

pq.write_table(pa.table({
    "observation.state": pa.array(all_states.tolist(), type=pa.list_(pa.float32(), 7)),
    "action": pa.array(all_actions.tolist(), type=pa.list_(pa.float32(), 7)),
    "timestamp": pa.array(all_ts.tolist(), type=pa.float32()),
    "frame_index": pa.array(all_frame_idx, type=pa.int64()),
    "episode_index": pa.array(all_ep_idx, type=pa.int64()),
    "index": pa.array(all_idx, type=pa.int64()),
    "task_index": pa.array(all_task_idx, type=pa.int64()),
}), out / "data" / "chunk-000" / "file-000.parquet")

pq.write_table(pa.table({
    "task_index": pa.array([0], type=pa.int64()),
    "task": pa.array(["1"], type=pa.string()),
}), out / "meta" / "tasks.parquet")

pq.write_table(pa.table({
    "episode_index": pa.array([0, 1], type=pa.int64()),
    "tasks": pa.array([["1"], ["1"]], type=pa.list_(pa.string())),
    "length": pa.array([n0, n1], type=pa.int64()),
    "data/chunk_index": pa.array([0, 0], type=pa.int64()),
    "data/file_index": pa.array([0, 0], type=pa.int64()),
    "dataset_from_index": pa.array([0, n0], type=pa.int64()),
    "dataset_to_index": pa.array([n0, n0 + n1], type=pa.int64()),
    "videos/observation.images.wrist/chunk_index": pa.array([0, 0], type=pa.int64()),
    "videos/observation.images.wrist/file_index": pa.array([0, 0], type=pa.int64()),
    "videos/observation.images.wrist/from_timestamp": pa.array([0.0, n0 / fps], type=pa.float64()),
    "videos/observation.images.wrist/to_timestamp": pa.array([n0 / fps, (n0 + n1) / fps], type=pa.float64()),
}), out / "meta" / "episodes" / "chunk-000" / "file-000.parquet")

# Encode shared 70-frame MP4: first 30 frames colorful (ep0), next 40 frames dark/textured (ep1)
ffmpeg = shutil.which("ffmpeg")
proc = subprocess.Popen([
    ffmpeg, "-y", "-f", "rawvideo", "-vcodec", "rawvideo", "-pix_fmt", "rgb24",
    "-s", "160x120", "-r", str(fps), "-i", "-", "-an", "-vcodec", "libx264", "-pix_fmt", "yuv420p", str(vid_path)
], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
for f in range(n0 + n1):
    frame = np.zeros((120, 160, 3), dtype=np.uint8)
    if f < n0:
        frame[:, :, 0] = 70 + (f * 3) % 120
        frame[:, :, 1] = 130
        frame[20:100, 30:130, 2] = 200
    proc.stdin.write(frame.tobytes())
proc.stdin.close()
assert proc.wait() == 0

(out / "meta" / "info.json").write_text(json.dumps({
    "codebase_version": "v3.0",
    "robot_type": "panthera_follower",
    "fps": fps,
    "total_episodes": 2,
    "total_frames": n0 + n1,
    "total_tasks": 1,
    "chunks_size": 1000,
    "data_path": "data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
    "video_path": "videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4",
    "features": {
        "observation.state": {"dtype": "float32", "shape": [7]},
        "action": {"dtype": "float32", "shape": [7]},
        "observation.images.wrist": {"dtype": "video", "shape": [120, 160, 3]},
        "timestamp": {"dtype": "float32", "shape": [1]},
        "frame_index": {"dtype": "int64", "shape": [1]},
        "episode_index": {"dtype": "int64", "shape": [1]},
        "index": {"dtype": "int64", "shape": [1]},
        "task_index": {"dtype": "int64", "shape": [1]},
    },
}))
`;
    await execFileAsync(python, ["-c", buildRealV3, dsDir], { timeout: 20000 });
    const manifest = await app.storage.scan(dsDir);
    await app.store.transaction((draft) => {
      draft.datasets.push({
        id: "DS-REAL-V3",
        name: "Real Panthera Demo",
        format: "lerobot-v3",
        provider: "lerobot",
        sourceType: "real",
        status: "ready",
        taskName: "1",
        stationId: "ST-01",
        episodeCount: 2,
        storage: { backend: "local", rootPath: dsDir },
        manifest: { ...manifest, format: "lerobot-v3" },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      draft.episodes.push(
        { id: "DS-REAL-V3-EP-000000", datasetId: "DS-REAL-V3", sequence: 0, frames: 30, durationSeconds: 1.0, task: "1", quality: "pending", artifacts: { format: "lerobot-v3" } },
        { id: "DS-REAL-V3-EP-000001", datasetId: "DS-REAL-V3", sequence: 1, frames: 40, durationSeconds: 1.33, task: "1", quality: "pending", artifacts: { format: "lerobot-v3" } },
      );
      return null;
    });

    // 1. Run Track A QC on real LeRobot v3 dataset
    const qcIndex = await app.qcService.runDatasetQc("DS-REAL-V3", { actionHorizon: 10 }, "admin");
    assert.equal(qcIndex.domain, "real");
    const full = await app.qcService.getReport(qcIndex.id);
    const d = full.detail;
    assert.equal(d.domain, "real");
    assert.equal(d.summary.issueCount, 0);
    assert.equal(d.summary.failedEpisodeCount, 0);
    assert.equal(d.summary.warnEpisodeCount, 2);
    assert.equal(d.summary.usableRate, 1);
    assert.equal(d.summary.passRate, 1);
    assert.equal(d.telemetry.episodeLength.minFrames, 30);
    assert.equal(d.telemetry.episodeLength.maxFrames, 40);
    assert.deepEqual(d.structural.cameras, ["wrist"]);
    assert.equal(d.kinematics.gripperScale, "real_adaptive");
    assert.equal(d.kinematics.gripperMotionCounts.active, 2);
    assert.equal(d.kinematics.gripperMotionCounts.static, 0);
    assert.equal(d.actionChunk.graspTerminalCompletionRate, undefined);
    assert.ok(d.telemetry.timestamp.dropFrameCount >= 1);
    assert.equal(d.telemetry.trackingError.checked, true);
    assert.ok(d.telemetry.trackingError.maxRad >= 0.6);
    assert.ok(d.telemetry.idleDeadtime.deadtimeFrames > 0);
    assert.equal(d.labels.trivialPromptWarnings, 2);
    // Ep 1 is black screen in shared MP4 -> must be sorted first in Contact Sheet
    assert.equal(d.visualContactSheet.sortedSequences[0], 1);
    assert.ok(d.episodes[0].thumbnails.wrist.t0);
    assert.ok(d.episodes[1].thumbnails.wrist.end);

    // 2. Exclude bad Episode 1 and export cleaned LeRobot v2.1 (with taskOverride + trimIdle)
    await app.qcService.updateDatasetReview("DS-REAL-V3", { excludedEpisodes: [1] }, "admin");
    const converted = await app.storage.convertDataset({
      sourceDatasetId: "DS-REAL-V3",
      outputDatasetId: "DS-REAL-CLEAN-V21",
      conversionId: "CON-REAL-CLEAN",
      policyId: "lerobot_v21",
      jobId: "CON-REAL-CLEAN",
      storageMode: "video",
      cameraProfile: "openpi",
      trimIdle: true,
      taskOverride: "Pick up the apple and place it on the green plate.",
      requestedBy: "admin",
    });
    assert.equal(converted.format, "lerobot-v2.1");
    assert.equal(converted.episodeCount, 1);
    const infoOut = JSON.parse(await readFile(join(converted.storage.rootPath, "meta", "info.json"), "utf8"));
    assert.equal(infoOut.codebase_version, "v2.1");
    assert.equal(infoOut.total_episodes, 1);
    assert.equal(infoOut.total_frames, 30);
    assert.ok(infoOut.features["observation.images.cam_wrist"]);
    const tasksOut = JSON.parse((await readFile(join(converted.storage.rootPath, "meta", "tasks.jsonl"), "utf8")).trim());
    assert.equal(tasksOut.task, "Pick up the apple and place it on the green plate.");
  } finally {
    if (prevLerobotPy === undefined) delete process.env.HTSTATION_LEROBOT_PYTHON;
    else process.env.HTSTATION_LEROBOT_PYTHON = prevLerobotPy;
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
