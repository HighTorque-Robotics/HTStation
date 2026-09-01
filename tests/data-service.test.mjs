import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { DataService, scanDatasetDirectory } from "../apps/api/src/data-service.mjs";
import { JsonStore } from "../apps/api/src/store.mjs";

const execFileAsync = promisify(execFile);

test("扫描完整 RoboTwin 数据集并排除 .cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-scan-"));
  try {
    await mkdir(join(root, "data"), { recursive: true });
    await mkdir(join(root, "_traj_data"), { recursive: true });
    await mkdir(join(root, ".cache"), { recursive: true });
    await writeFile(join(root, "data", "episode0.hdf5"), "hdf5-data");
    await writeFile(join(root, "_traj_data", "episode0.pkl"), "trajectory");
    await writeFile(join(root, "scene_info.json"), "{}");
    await writeFile(join(root, ".cache", "ignored.bin"), "cache");

    const manifest = await scanDatasetDirectory(root);
    assert.deepEqual(manifest.episodeNumbers, [0]);
    assert.equal(manifest.files.some((file) => file.path.includes(".cache")), false);
    assert.deepEqual(manifest.files.map((file) => file.path), ["_traj_data/episode0.pkl", "data/episode0.hdf5", "scene_info.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("上传、校验、登记和读取完整数据集文件", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-data-"));
  const source = join(root, "source");
  const dataRoot = join(root, "server-data");
  try {
    await mkdir(join(source, "data"), { recursive: true });
    await mkdir(join(source, "video"), { recursive: true });
    await writeFile(join(source, "data", "episode0.hdf5"), "hdf5-data");
    await writeFile(join(source, "video", "episode0.mp4"), "video-data");
    await writeFile(join(source, "scene_info.json"), "{\"scene\":\"test\"}");

    const store = await new JsonStore(join(root, "state.json"), () => ({
      version: 1,
      datasets: [],
      episodes: [],
      jobs: [{ id: "COL-UPLOAD-TEST", requestedBy: "admin", requestedByName: "平台管理员" }],
    })).init();
    const storage = new DataService({ store, dataRoot });
    const manifest = await scanDatasetDirectory(source);
    const upload = await storage.createUpload({
      datasetId: "DS-UPLOAD-TEST",
      jobId: "COL-UPLOAD-TEST",
      stationId: "ST-01",
      name: "上传测试数据集",
      manifest,
    }, "agent:ST-01");

    for (const file of manifest.files) {
      const content = await readFile(join(source, file.path));
      await storage.writeUploadFile(upload.id, file.path, Readable.from(content));
    }
    const dataset = await storage.completeUpload(upload.id);
    assert.equal(dataset.status, "ready");
    assert.equal(dataset.jobId, "COL-UPLOAD-TEST");
    assert.equal(dataset.requestedBy, "admin");
    assert.equal(dataset.requestedByName, "平台管理员");
    assert.equal(dataset.episodeCount, 1);
    assert.equal(store.snapshot().episodes[0].jobId, "COL-UPLOAD-TEST");
    assert.equal(storage.listDatasetFiles(dataset.id).length, 3);
    assert.equal(await readFile(storage.datasetFilePath(dataset.id, "data/episode0.hdf5"), "utf8"), "hdf5-data");
    const archive = await storage.createDatasetArchive(dataset.id);
    const archiveListing = (await execFileAsync("unzip", ["-Z1", archive.path])).stdout.trim().split("\n").sort();
    assert.deepEqual(archiveListing, ["data/episode0.hdf5", "scene_info.json", "video/episode0.mp4"]);
    assert.throws(() => storage.datasetFilePath(dataset.id, ".cache/ignored.bin"), (error) => error.code === "CACHE_FILE_EXCLUDED");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("数据集和轨迹可以删除并保留删除审计", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-delete-data-"));
  try {
    const store = await new JsonStore(join(root, "state.json"), () => ({ version: 1, datasets: [], episodes: [], auditLogs: [], jobs: [] })).init();
    const storage = new DataService({ store, dataRoot: join(root, "server-data") });
    const source = join(root, "source");
    await mkdir(join(source, "data"), { recursive: true });
    await writeFile(join(source, "data", "episode0.hdf5"), "sample");
    const manifest = await scanDatasetDirectory(source);
    const upload = await storage.createUpload({ datasetId: "DS-DELETE", stationId: "ST-01", name: "删除测试", manifest }, "admin");
    await storage.writeUploadFile(upload.id, manifest.files[0].path, Readable.from("sample"));
    await storage.completeUpload(upload.id);
    const episodeId = store.snapshot().episodes[0].id;
    await storage.deleteEpisode(episodeId, "admin");
    assert.equal(store.snapshot().episodes.length, 0);
    await storage.deleteDataset("DS-DELETE", "admin");
    assert.equal(store.snapshot().datasets.length, 0);
    assert.equal(store.snapshot().auditLogs.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("迁移前旧数据根目录中的数据集也可以删除", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-legacy-delete-"));
  try {
    const store = await new JsonStore(join(root, "state.json"), () => ({ version: 1, datasets: [], episodes: [], auditLogs: [], jobs: [] })).init();
    const storage = new DataService({ store, dataRoot: join(root, "HTStationData") });
    const legacyDatasetRoot = join(root, ".data", "datasets", "DS-LEGACY");
    await mkdir(legacyDatasetRoot, { recursive: true });
    await writeFile(join(legacyDatasetRoot, "scene_info.json"), "{}");
    await store.transaction((draft) => {
      draft.datasets.push({
        id: "DS-LEGACY",
        status: "ready",
        storage: { backend: "local", rootPath: legacyDatasetRoot },
        manifest: { files: [] },
      });
      return null;
    });

    const result = await storage.deleteDataset("DS-LEGACY", "admin");
    assert.deepEqual(result, { datasetId: "DS-LEGACY", deleted: true });
    assert.equal(store.snapshot().datasets.length, 0);
    await assert.rejects(() => readFile(join(legacyDatasetRoot, "scene_info.json")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
