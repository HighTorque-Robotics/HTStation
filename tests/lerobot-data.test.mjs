import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { DataService } from "../apps/api/src/data-service.mjs";
import { JsonStore } from "../apps/api/src/store.mjs";

test("LeRobot v3 manifest 登记真实 Episode 元数据而不伪造 HDF5 路径", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-lerobot-data-"));
  const store = await new JsonStore(join(root, "state.json"), () => ({ version: 1, uploads: [], datasets: [], episodes: [], jobs: [] })).init();
  const storage = new DataService({ store, dataRoot: join(root, "data") });
  const content = Buffer.from("parquet-placeholder");
  const manifest = {
    sourceName: "lerobot-v3",
    format: "lerobot-v3",
    totalBytes: content.length,
    episodeNumbers: [0],
    metadata: {
      robotType: "panthera_follower",
      fps: 30,
      totalEpisodes: 1,
      totalFrames: 90,
      tasks: [{ task: "抓取方块", task_index: 0 }],
      episodes: [{ episodeIndex: 0, length: 90, durationSeconds: 3, tasks: ["抓取方块"], dataChunkIndex: 0, dataFileIndex: 0, datasetFromIndex: 0, datasetToIndex: 90 }],
    },
    files: [{ path: "data/chunk-000/file-000.parquet", sizeBytes: content.length, sha256: createHash("sha256").update(content).digest("hex") }],
  };
  try {
    const upload = await storage.createUpload({ datasetId: "DS-LEROBOT", stationId: "ST-01", name: "LeRobot 数据", provider: "lerobot", format: "lerobot-v3", taskName: "抓取方块", taskConfig: "manual_teaching", manifest }, "operator");
    await storage.writeUploadFile(upload.id, manifest.files[0].path, Readable.from(content));
    const dataset = await storage.completeUpload(upload.id);
    const episode = store.snapshot().episodes[0];
    assert.equal(dataset.provider, "lerobot");
    assert.equal(dataset.format, "lerobot-v3");
    assert.equal(dataset.episodeCount, 1);
    assert.equal(episode.frames, 90);
    assert.equal(episode.task, "抓取方块");
    assert.equal(episode.artifacts.format, "lerobot-v3");
    assert.equal("hdf5Path" in episode.artifacts, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
