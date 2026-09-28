import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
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
      manifest: { ...manifest, configOverrides: { camera: { collect_wrist_camera: false } }, effectiveConfigFile: "effective-config.yml" },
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
    assert.deepEqual(dataset.configOverrides, { camera: { collect_wrist_camera: false } });
    assert.equal(dataset.manifest.effectiveConfigFile, "effective-config.yml");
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

test("未指定 datasetId 时重复 clientKey 会复用上传会话，并拒绝清单冲突", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-upload-idempotency-"));
  try {
    const store = await new JsonStore(join(root, "state.json"), () => ({ version: 1, uploads: [], datasets: [], episodes: [] })).init();
    const storage = new DataService({ store, dataRoot: join(root, "server-data") });
    const manifest = { sourceName: "idempotent", files: [{ path: "payload.bin", sizeBytes: 3, sha256: "" }] };
    const first = await storage.createUpload({ stationId: "ST-01", clientKey: "browser-retry", manifest }, "operator");
    const retry = await storage.createUpload({ stationId: "ST-01", clientKey: "browser-retry", manifest }, "operator");
    assert.equal(retry.id, first.id);
    assert.equal(retry.datasetId, first.datasetId);
    assert.equal(store.snapshot().uploads.length, 1);
    await storage.writeUploadFile(first.id, "payload.bin", Readable.from("abc"));
    const retryAfterChecksumUpdate = await storage.createUpload({ stationId: "ST-01", clientKey: "browser-retry", manifest }, "operator");
    assert.equal(retryAfterChecksumUpdate.id, first.id);
    await assert.rejects(
      () => storage.createUpload({
        stationId: "ST-01",
        clientKey: "browser-retry",
        manifest: { ...manifest, files: [{ path: "payload.bin", sizeBytes: 4, sha256: "" }] },
      }, "operator"),
      (error) => error.code === "UPLOAD_IDEMPOTENCY_CONFLICT",
    );
    assert.equal(store.snapshot().uploads.length, 1);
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

test("数据集重命名只更新元数据并记录审计", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-rename-data-"));
  try {
    const store = await new JsonStore(join(root, "state.json"), () => ({ version: 1, datasets: [{ id: "DS-RENAME", name: "旧名称", status: "ready", updatedAt: "2026-01-01T00:00:00.000Z" }], episodes: [], auditLogs: [] })).init();
    const storage = new DataService({ store, dataRoot: join(root, "server-data") });
    const renamed = await storage.renameDataset("DS-RENAME", "新的任务名称", "operator");
    assert.equal(renamed.name, "新的任务名称");
    assert.equal(store.snapshot().datasets[0].name, "新的任务名称");
    assert.equal(store.snapshot().auditLogs.at(-1).action, "dataset.renamed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("分片上传支持断点查询和重复分片幂等", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-chunk-upload-"));
  try {
    const store = await new JsonStore(join(root, "state.json"), () => ({ version: 1, datasets: [], episodes: [], jobs: [] })).init();
    const storage = new DataService({ store, dataRoot: join(root, "server-data") });
    const content = Buffer.from("abcdefghij");
    const manifest = {
      sourceName: "chunked",
      totalBytes: content.length,
      episodeNumbers: [],
      files: [{ path: "payload.bin", sizeBytes: content.length, sha256: createHash("sha256").update(content).digest("hex") }],
    };
    const upload = await storage.createUpload({ datasetId: "DS-CHUNK", stationId: "ST-01", name: "分片测试", manifest }, "agent:ST-01");
    const first = content.subarray(0, 4);
    const firstResult = await storage.writeUploadChunk(upload.id, "payload.bin", Readable.from(first), {
      start: 0,
      end: 3,
      total: content.length,
      chunkSha256: createHash("sha256").update(first).digest("hex"),
    });
    assert.deepEqual(firstResult, { path: "payload.bin", uploadedBytes: 4, sizeBytes: content.length, sha256: manifest.files[0].sha256, complete: false });

    const duplicate = await storage.writeUploadChunk(upload.id, "payload.bin", Readable.from(first), {
      start: 0,
      end: 3,
      total: content.length,
      chunkSha256: createHash("sha256").update(first).digest("hex"),
    });
    assert.equal(duplicate.uploadedBytes, 4);
    assert.equal(duplicate.complete, false);

    const progress = await storage.getUploadProgress(upload.id);
    assert.equal(progress.progress.uploadedBytes, 4);
    assert.equal(progress.progress.percent, 40);

    const rest = content.subarray(4);
    const finalResult = await storage.writeUploadChunk(upload.id, "payload.bin", Readable.from(rest), {
      start: 4,
      end: 9,
      total: content.length,
      chunkSha256: createHash("sha256").update(rest).digest("hex"),
    });
    assert.equal(finalResult.complete, true);
    const dataset = await storage.completeUpload(upload.id);
    assert.equal(dataset.status, "ready");
    assert.equal((await storage.getUploadProgress(upload.id)).progress.percent, 100);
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

test("取消未完成上传会清理临时目录和会话记录", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-cancel-upload-"));
  try {
    const store = await new JsonStore(join(root, "state.json"), () => ({ version: 1, uploads: [], datasets: [], episodes: [] })).init();
    const storage = new DataService({ store, dataRoot: join(root, "server-data") });
    const upload = await storage.createUpload({
      datasetId: "DS-CANCEL",
      stationId: "ST-01",
      name: "取消测试",
      manifest: { sourceName: "cancel", files: [{ path: "payload.bin", sizeBytes: 3, sha256: "" }] },
    }, "operator");
    await storage.writeUploadChunk(upload.id, "payload.bin", Readable.from("abc"), { start: 0, end: 2, total: 3 });
    const result = await storage.deleteUpload(upload.id, "operator");
    assert.deepEqual(result, { uploadId: upload.id, cancelled: true });
    assert.equal(store.snapshot().uploads.length, 0);
    await assert.rejects(() => storage.getUploadProgress(upload.id), (error) => error.code === "UPLOAD_NOT_FOUND");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("上传创建会预留配额，完成或取消后释放预留", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-quota-"));
  try {
    const store = await new JsonStore(join(root, "state.json"), () => ({ version: 1, uploads: [], datasets: [], episodes: [] })).init();
    const storage = new DataService({ store, dataRoot: join(root, "server-data"), quotaBytes: 10, minFreeBytes: 0 });
    const manifest = { sourceName: "quota", files: [{ path: "payload.bin", sizeBytes: 8, sha256: "" }] };
    const upload = await storage.createUpload({ datasetId: "DS-QUOTA", stationId: "ST-01", manifest }, "operator");
    assert.equal((await storage.getQuotaStatus()).reservedBytes, 8);
    await assert.rejects(() => storage.createUpload({ datasetId: "DS-QUOTA-2", stationId: "ST-01", manifest: { ...manifest, files: [{ ...manifest.files[0], sizeBytes: 4 }] } }, "operator"), (error) => error.code === "STORAGE_QUOTA_EXCEEDED");
    await storage.deleteUpload(upload.id, "operator");
    assert.equal((await storage.getQuotaStatus()).reservedBytes, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("数据集删除进入回收站并可以恢复，一致性扫描能发现缺失文件", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-governance-"));
  try {
    const store = await new JsonStore(join(root, "state.json"), () => ({ version: 1, uploads: [], datasets: [], episodes: [], auditLogs: [] })).init();
    const storage = new DataService({ store, dataRoot: join(root, "server-data") });
    const source = join(root, "source");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "scene_info.json"), "{}");
    const manifest = await scanDatasetDirectory(source);
    const upload = await storage.createUpload({ datasetId: "DS-GOV", stationId: "ST-01", manifest }, "admin");
    await storage.writeUploadFile(upload.id, "scene_info.json", Readable.from("{}"));
    await storage.completeUpload(upload.id);
    const result = await storage.deleteDataset("DS-GOV", "admin");
    assert.equal(result.deleted, true);
    const recycleId = store.snapshot().recycleBin[0].id;
    const restored = await storage.restoreDatasetFromRecycleBin(recycleId, "admin");
    assert.equal(restored.id, "DS-GOV");
    await rm(storage.datasetFilePath("DS-GOV", "scene_info.json"));
    const report = await storage.scanConsistency();
    assert.ok(report.issues.some((issue) => issue.type === "file_missing"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
