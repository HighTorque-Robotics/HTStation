import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import test from "node:test";
import { DataService } from "../apps/api/src/data-service.mjs";
import { JobService } from "../apps/api/src/job-service.mjs";
import { JsonStore } from "../apps/api/src/store.mjs";

const execFileAsync = promisify(execFile);

const findConversionPython = async () => {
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
      // try next candidate
    }
  }
  return null;
};

const createSource = async (root, { complete = true } = {}) => {
  const source = join(root, "datasets", "DS-SOURCE");
  await mkdir(join(source, "meta"), { recursive: true });
  await mkdir(join(source, "data"), { recursive: true });
  const features = complete
    ? { action: { dtype: "float32", shape: [7] }, "observation.state": { dtype: "float32", shape: [7] }, "observation.images.wrist": { dtype: "video", shape: [3, 224, 224] } }
    : { action: { dtype: "float32", shape: [7] } };
  await writeFile(join(source, "meta", "info.json"), JSON.stringify({ total_episodes: 1, total_frames: 2, features }));
  if (complete) await writeFile(join(source, "meta", "tasks.parquet"), "task");
  await writeFile(join(source, "data", "episode0.parquet"), "frames");
  return source;
};

const createStorage = async (root, source) => {
  const store = await new JsonStore(join(root, "state.json"), () => ({ version: 1, datasets: [{
    id: "DS-SOURCE",
    name: "源数据",
    format: "lerobot-v3",
    provider: "lerobot",
    status: "ready",
    episodeCount: 1,
    taskName: "pick",
    storage: { backend: "local", rootPath: source },
    manifest: { format: "lerobot-v3" },
  }], episodes: [{ id: "DS-SOURCE-EP-000000", datasetId: "DS-SOURCE", sequence: 0, frames: 2 }], jobs: [], events: [] })).init();
  return { store, storage: new DataService({ store, dataRoot: root }) };
};

test("策略预检查拒绝缺少字段的数据，不合成点云或其他输入", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-conversion-missing-"));
  try {
    const source = await createSource(root, { complete: false });
    const { storage } = await createStorage(root, source);
    const result = await storage.inspectDatasetForPolicy("DS-SOURCE", "pi0");
    assert.equal(result.status, "unsupported");
    assert.equal(result.code, "MISSING_POLICY_DATA");
    assert.ok(result.missing.some((item) => item.includes("observation.state")));
    assert.ok(result.missing.some((item) => item.includes("meta/tasks.parquet")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("成功转换会写入独立 derived-datasets 目录并保留源数据", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-conversion-ready-"));
  try {
    const source = await createSource(root);
    const { storage, store } = await createStorage(root, source);
    const preflight = await storage.inspectDatasetForPolicy("DS-SOURCE", "act");
    assert.equal(preflight.status, "compatible");
    const dataset = await storage.convertDataset({
      sourceDatasetId: "DS-SOURCE",
      outputDatasetId: "DS-DERIVED",
      conversionId: "CON-TEST",
      policyId: "act",
      jobId: "CON-TEST",
      requestedBy: "operator",
    });
    assert.equal(dataset.sourceDatasetId, "DS-SOURCE");
    assert.equal(dataset.strategy, "act");
    assert.equal(dataset.storage.class, "derived");
    assert.ok(dataset.storage.rootPath.includes("derived-datasets"));
    assert.notEqual(dataset.storage.rootPath, source);
    assert.equal(await stat(source).then(() => true), true);
    const manifest = JSON.parse(await readFile(join(dataset.storage.rootPath, "meta", "htstation_conversion.json"), "utf8"));
    assert.equal(manifest.sourceDatasetId, "DS-SOURCE");
    assert.equal(manifest.outputDatasetId, "DS-DERIVED");
    assert.equal(manifest.validation.postflight.status, "compatible");
    assert.equal(store.snapshot().datasets.some((item) => item.id === "DS-SOURCE"), true);
    assert.equal(store.snapshot().datasets.some((item) => item.id === "DS-DERIVED"), true);
    assert.equal(store.snapshot().episodes.some((item) => item.datasetId === "DS-DERIVED"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("转换任务完成后登记策略和产物数据集", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-conversion-job-"));
  try {
    const source = await createSource(root);
    const { storage, store } = await createStorage(root, source);
    const service = new JobService({
      store,
      storage,
      adapter: { stop: async () => false },
      catalog: {},
      systemInfo: {},
    });
    const job = await service.createDatasetConversion({ datasetId: "DS-SOURCE", strategy: "pi0", stationId: "ST-04" }, "operator", "转换操作员");
    assert.equal(job.stationId, "ST-04");
    assert.equal(service.getNextAgentJob("ST-04"), null);
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline && service.getJob(job.id).status !== "completed") await new Promise((resolve) => setTimeout(resolve, 10));
    const finished = service.getJob(job.id);
    assert.equal(finished.status, "completed");
    assert.equal(finished.spec.strategy, "pi0");
    assert.ok(finished.datasetId);
    const converted = service.listDatasets({ jobId: job.id })[0];
    assert.equal(converted.name, "源数据 · π0");
    assert.equal(converted.strategy, "pi0");
    assert.equal(converted.dataKind, "converted");
    assert.equal(converted.dataKindLabel, "转换数据");
    assert.equal(converted.sourceDatasetId, "DS-SOURCE");
    assert.equal(converted.sourceDataKindLabel, "真机采集");
    const convertedEpisode = service.listEpisodes({ datasetId: converted.id })[0];
    assert.equal(convertedEpisode.dataKind, "converted");
    assert.equal(convertedEpisode.dataKindLabel, "转换数据");
    assert.equal(convertedEpisode.sourceDataKindLabel, "真机采集");
    assert.equal(service.listEpisodes({ source: "original" }).some((episode) => episode.datasetId === converted.id), false);
    assert.equal(service.listEpisodes({ source: "original" }).some((episode) => episode.datasetId === "DS-SOURCE"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("内置模型训练路由已下线并返回 404", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-training-removed-"));
  const { createHTStation } = await import("../apps/api/src/server.mjs");
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: join(root, "data"), recoverInterrupted: false });
  try {
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const { port } = app.server.address();
    const login = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "htstation-admin" }),
    });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/training`, {
      headers: { Cookie: cookie },
    });
    assert.equal(response.status, 404);
    assert.equal(typeof app.service.createModelTraining, "undefined");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("RoboTwin HDF5 数据集支持转换为 LeRobot v2.1（视频模式与内嵌图像模式）并支持轨迹检查", async (t) => {
  const python = await findConversionPython();
  if (!python) {
    t.skip("当前环境缺少 h5py/cv2/PIL/pyarrow，跳过真实 HDF5 转换测试");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "htstation-hdf5-v21-"));
  try {
    const dualRoot = join(root, "datasets", "DS-HDF5-DUAL");
    const singleRoot = join(root, "datasets", "DS-HDF5-SINGLE");
    await mkdir(join(dualRoot, "data"), { recursive: true });
    await mkdir(join(dualRoot, "instructions"), { recursive: true });
    await mkdir(join(singleRoot, "data"), { recursive: true });
    await mkdir(join(singleRoot, "instructions"), { recursive: true });

    await writeFile(join(dualRoot, "instructions", "episode0.json"), JSON.stringify({ seen: ["Pick up the orange and place it on the green plate."] }));
    await writeFile(join(singleRoot, "instructions", "episode0.json"), JSON.stringify({ instructions: ["Move pillbottle onto pad."] }));

    const makeFixtureScript = `
import sys, h5py, cv2, numpy as np
from pathlib import Path

def write_ep(path: Path, dim: int, cams: list[str], frames: int = 6):
    with h5py.File(path, "w") as f:
        vec = np.linspace(0.0, 1.0, frames * dim, dtype=np.float32).reshape(frames, dim)
        f.create_dataset("/joint_action/vector", data=vec)
        for idx, cam in enumerate(cams):
            h, w = (48, 64) if idx == 0 else (64, 96)
            img = np.zeros((h, w, 3), dtype=np.uint8)
            img[:, :, 0] = 220  # R
            img[:, :, 1] = 110  # G
            img[:, :, 2] = 30   # B
            ok, buf = cv2.imencode(".jpg", img)
            assert ok
            raw = buf.tobytes()
            arr = np.array([raw] * frames, dtype=f"|S{len(raw)}")
            f.create_dataset(f"/observation/{cam}/rgb", data=arr)

write_ep(Path(sys.argv[1]), 14, ["head_camera", "left_camera"])
write_ep(Path(sys.argv[2]), 7, ["head_camera", "wrist_camera"])
`;
    await execFileAsync(python, ["-c", makeFixtureScript, join(dualRoot, "data", "episode0.hdf5"), join(singleRoot, "data", "episode0.hdf5")], { timeout: 15000 });

    const store = await new JsonStore(join(root, "state.json"), () => ({
      version: 1,
      datasets: [
        {
          id: "DS-HDF5-DUAL",
          name: "水果抓取仿真",
          format: "robotwin-hdf5",
          provider: "robotwin",
          status: "ready",
          episodeCount: 1,
          taskName: "pick_fruit_color_plate",
          storage: { backend: "local", rootPath: dualRoot },
          manifest: { format: "robotwin-hdf5", files: [{ path: "data/episode0.hdf5", sizeBytes: 1024 }] },
        },
        {
          id: "DS-HDF5-SINGLE",
          name: "药瓶单臂仿真",
          format: "robotwin-hdf5",
          provider: "robotwin",
          status: "ready",
          episodeCount: 1,
          taskName: "move_pillbottle_pad",
          storage: { backend: "local", rootPath: singleRoot },
          manifest: { format: "robotwin-hdf5", files: [{ path: "data/episode0.hdf5", sizeBytes: 1024 }] },
        },
      ],
      episodes: [
        { id: "DS-HDF5-DUAL-EP-000000", datasetId: "DS-HDF5-DUAL", sequence: 0, frames: 6 },
        { id: "DS-HDF5-SINGLE-EP-000000", datasetId: "DS-HDF5-SINGLE", sequence: 0, frames: 6 },
      ],
      jobs: [],
      events: [],
    })).init();
    const storage = new DataService({ store, dataRoot: root, robotwinPython: python, lerobotPython: python });

    // 1. Video mode + lerobot camera profile
    const preflightDual = await storage.inspectDatasetForPolicy("DS-HDF5-DUAL", "pi05", { fps: 15, storageMode: "video", cameraProfile: "lerobot" });
    assert.equal(preflightDual.status, "compatible");
    assert.equal(preflightDual.targetFormat, "lerobot-v2.1");
    assert.equal(preflightDual.detectedInfo.actionDimension, 14);
    assert.deepEqual(preflightDual.detectedInfo.cameras, ["left_wrist", "top"]);

    const videoDataset = await storage.convertDataset({
      sourceDatasetId: "DS-HDF5-DUAL",
      outputDatasetId: "DS-V21-VIDEO",
      conversionId: "CON-V21-VIDEO",
      policyId: "pi05",
      jobId: "CON-V21-VIDEO",
      fps: 15,
      storageMode: "video",
      cameraProfile: "lerobot",
      requestedBy: "operator",
    });
    assert.equal(videoDataset.format, "lerobot-v2.1");
    assert.equal(videoDataset.episodeCount, 1);
    const videoInfo = JSON.parse(await readFile(join(videoDataset.storage.rootPath, "meta", "info.json"), "utf8"));
    assert.equal(videoInfo.codebase_version, "v2.1");
    assert.equal(videoInfo.robot_type, "panthera-6dof-dual");
    assert.equal(videoInfo.total_episodes, 1);
    assert.equal(videoInfo.total_frames, 5);
    assert.equal(videoInfo.total_videos, 2);
    assert.equal(videoInfo.features["observation.images.top"].dtype, "video");
    const tasksLines = (await readFile(join(videoDataset.storage.rootPath, "meta", "tasks.jsonl"), "utf8")).trim().split("\n");
    assert.equal(JSON.parse(tasksLines[0]).task, "Pick up the orange and place it on the green plate.");
    const statsJson = JSON.parse(await readFile(join(videoDataset.storage.rootPath, "meta", "stats.json"), "utf8"));
    assert.equal(statsJson.action.q01.length, 14);
    assert.equal(statsJson.action.q99.length, 14);
    assert.equal(await stat(join(videoDataset.storage.rootPath, "videos", "chunk-000", "observation.images.top", "episode_000000.mp4")).then(() => true), true);

    // 转换后的 LeRobot v2.1 Episode 可直接走 inspectEpisode 读取 Parquet 轨迹曲线
    const inspection = await storage.inspectEpisode("DS-V21-VIDEO-EP-000000", { python });
    assert.equal(inspection.available, true);
    assert.equal(inspection.expectedFrames, 5);
    assert.equal(inspection.actualFrames, 5);

    // 2. Image mode + openpi camera profile (single arm 7D)
    const imageDataset = await storage.convertDataset({
      sourceDatasetId: "DS-HDF5-SINGLE",
      outputDatasetId: "DS-V21-IMAGE",
      conversionId: "CON-V21-IMAGE",
      policyId: "lerobot_v21",
      jobId: "CON-V21-IMAGE",
      fps: 30,
      storageMode: "image",
      cameraProfile: "openpi",
      requestedBy: "operator",
    });
    assert.equal(imageDataset.format, "lerobot-v2.1");
    const imageInfo = JSON.parse(await readFile(join(imageDataset.storage.rootPath, "meta", "info.json"), "utf8"));
    assert.equal(imageInfo.codebase_version, "v2.1");
    assert.equal(imageInfo.robot_type, "panthera-6dof-single");
    assert.equal(imageInfo.total_videos, 0);
    assert.equal(imageInfo.video_path, null);
    assert.equal(imageInfo.features["observation.images.cam_high"].dtype, "image");
    assert.equal(imageInfo.features["observation.images.cam_wrist"].dtype, "image");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("HDF5 转 LeRobot v2.1 严格按整数编号配对指令并拦截占位符/seen缺失/scene_info错配", async (t) => {
  const python = await findConversionPython();
  if (!python) {
    t.skip("当前环境缺少 h5py/cv2/PIL/pyarrow，跳过指令防错测试");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "htstation-v21-guards-"));
  const script = join(process.cwd(), "apps", "station-agent", "src", "robotwin_lerobot_v21.py");
  try {
    const srcRoot = join(root, "src");
    await mkdir(join(srcRoot, "data"), { recursive: true });
    await mkdir(join(srcRoot, "instructions"), { recursive: true });

    const makeEpisodes = `
import sys, h5py, cv2, numpy as np
from pathlib import Path
src = Path(sys.argv[1])
for seq in (2, 10):
    with h5py.File(src / "data" / f"episode{seq}.hdf5", "w") as f:
        vec = np.full((4, 7), float(seq), dtype=np.float32)
        f.create_dataset("/joint_action/vector", data=vec)
        img = np.zeros((32, 32, 3), dtype=np.uint8)
        ok, buf = cv2.imencode(".jpg", img)
        assert ok
        raw = buf.tobytes()
        f.create_dataset("/observation/head_camera/rgb", data=np.array([raw] * 4, dtype=f"|S{len(raw)}"))
`;
    await execFileAsync(python, ["-c", makeEpisodes, srcRoot], { timeout: 15000 });

    // 1. 合法整数排序配对（episode2 在 episode10 前）+ scene_info 一致
    await writeFile(join(srcRoot, "instructions", "episode2.json"), JSON.stringify({ seen: ["Pick up the apple and place it on the red plate."] }));
    await writeFile(join(srcRoot, "instructions", "episode10.json"), JSON.stringify({ seen: ["Pick up the lemon and place it on the blue plate."] }));
    await writeFile(join(srcRoot, "scene_info.json"), JSON.stringify({
      episode_2: { info: { "{A}": "the apple", "{color}": "red", "{a}": "left" } },
      episode_10: { info: { "{A}": "the lemon", "{color}": "blue", "{a}": "right" } },
    }));

    const outDir = join(root, "out-ok");
    const { stdout } = await execFileAsync(python, [
      script, "convert", srcRoot, outDir, "--repo-id", "local/order-test", "--fps", "10", "--storage-mode", "image", "--workers", "2",
    ], { timeout: 30000 });
    const report = JSON.parse(stdout.trim());
    assert.equal(report.status, "compatible");
    assert.equal(report.instructionChecks.placeholderErrors, 0);
    assert.equal(report.instructionChecks.sceneInfoChecked, 2);
    assert.equal(report.instructionChecks.sceneInfoMismatches, 0);
    assert.equal(report.instructionChecks.parquetTaskIndexMismatches, 0);

    const epLines = (await readFile(join(outDir, "meta", "episodes.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    // episode_index 0 必须是 episode2（apple/red），episode_index 1 必须是 episode10（lemon/blue）
    assert.equal(epLines[0].tasks[0], "Pick up the apple and place it on the red plate.");
    assert.equal(epLines[1].tasks[0], "Pick up the lemon and place it on the blue plate.");

    // 2. 拦截未替换占位符 {color}
    await writeFile(join(srcRoot, "instructions", "episode10.json"), JSON.stringify({ seen: ["Pick up the lemon and place it on the {color} plate."] }));
    const placeholderCheck = await execFileAsync(python, [script, "inspect", srcRoot]).catch((err) => ({ stdout: err.stdout }));
    const placeholderResult = JSON.parse(placeholderCheck.stdout.trim());
    assert.equal(placeholderResult.status, "unsupported");
    assert.ok(placeholderResult.issues.some((msg) => msg.includes("未替换占位符")));

    // 3. 拦截 scene_info 颜色错配（指令写 green，scene_info 写 blue）
    await writeFile(join(srcRoot, "instructions", "episode10.json"), JSON.stringify({ seen: ["Pick up the lemon and place it on the green plate."] }));
    const mismatchCheck = await execFileAsync(python, [script, "inspect", srcRoot]).catch((err) => ({ stdout: err.stdout }));
    const mismatchResult = JSON.parse(mismatchCheck.stdout.trim());
    assert.equal(mismatchResult.status, "unsupported");
    assert.ok(mismatchResult.issues.some((msg) => msg.includes("scene_info 不一致")));

    // 4. 拦截 seen 为空列表（不静默回退到 unseen）
    await writeFile(join(srcRoot, "instructions", "episode10.json"), JSON.stringify({ seen: [], unseen: ["Pick up the lemon and place it on the blue plate."] }));
    const emptySeenCheck = await execFileAsync(python, [script, "inspect", srcRoot]).catch((err) => ({ stdout: err.stdout }));
    const emptySeenResult = JSON.parse(emptySeenCheck.stdout.trim());
    assert.equal(emptySeenResult.status, "unsupported");
    assert.ok(emptySeenResult.issues.some((msg) => msg.includes("seen[0] 缺失或为空")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
