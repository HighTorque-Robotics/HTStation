import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { DataService, scanDatasetDirectory } from "../server/data-service.mjs";
import { JsonStore } from "../server/store.mjs";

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

    const store = await new JsonStore(join(root, "state.json"), () => ({ version: 1, datasets: [], episodes: [] })).init();
    const storage = new DataService({ store, dataRoot });
    const manifest = await scanDatasetDirectory(source);
    const upload = await storage.createUpload({
      datasetId: "DS-UPLOAD-TEST",
      stationId: "ST-01",
      name: "上传测试数据集",
      manifest,
    }, "admin");

    for (const file of manifest.files) {
      const content = await readFile(join(source, file.path));
      await storage.writeUploadFile(upload.id, file.path, Readable.from(content));
    }
    const dataset = await storage.completeUpload(upload.id);
    assert.equal(dataset.status, "ready");
    assert.equal(dataset.episodeCount, 1);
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
