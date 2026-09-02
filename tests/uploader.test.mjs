import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { createHTStation } from "../apps/api/src/server.mjs";
import { resumePendingUploads, uploadDatasetDirectory } from "../apps/station-agent/src/uploader.mjs";
import test from "node:test";

test("Station Agent 上传中断后可从服务端断点继续并完成登记", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-uploader-"));
  const source = join(root, "source");
  const statePath = join(root, "job", "upload-state.json");
  const app = await createHTStation({
    dataFile: join(root, "state.json"),
    dataRoot: join(root, "server-data"),
    recoverInterrupted: false,
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const registration = await app.service.registerStation({ stationId: "ST-UPLOAD", name: "上传测试工位", capabilities: ["robotwin.collection"] }, "test");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "payload.bin"), "abcdefghij");
  const ranges = [];
  const progressEvents = [];
  let failOnce = true;
  const flakyFetch = async (url, options) => {
    if (options?.method === "PUT") {
      ranges.push(options.headers["Content-Range"]);
      if (failOnce && options.headers["Content-Range"] === "bytes 3-5/10") {
        failOnce = false;
        throw new Error("模拟网络中断");
      }
    }
    return fetch(url, options);
  };
  try {
    await assert.rejects(() => uploadDatasetDirectory({
      serverUrl: `http://127.0.0.1:${port}`,
      token: registration.agentToken,
      stationId: "ST-UPLOAD",
      datasetId: "DS-UPLOAD-RESUME",
      directory: source,
      statePath,
      chunkSizeBytes: 3,
      maxRetries: 0,
      sleepImpl: async () => {},
      fetchImpl: flakyFetch,
      onProgress: (event) => progressEvents.push(event),
    }), (error) => error.code === "UPLOAD_RETRYABLE");
    assert.equal(JSON.parse(await readFile(statePath, "utf8")).lastError.retryable, true);

    const resumed = await uploadDatasetDirectory({
      serverUrl: `http://127.0.0.1:${port}`,
      token: registration.agentToken,
      stationId: "ST-UPLOAD",
      datasetId: "DS-UPLOAD-RESUME",
      directory: source,
      statePath,
      chunkSizeBytes: 3,
      maxRetries: 0,
      sleepImpl: async () => {},
      fetchImpl: async (url, options) => {
        if (options?.method === "PUT") ranges.push(options.headers["Content-Range"]);
        return fetch(url, options);
      },
      onProgress: (event) => progressEvents.push(event),
    });
    assert.equal(resumed.status, "ready");
    assert.deepEqual(ranges, ["bytes 0-2/10", "bytes 3-5/10", "bytes 3-5/10", "bytes 6-8/10", "bytes 9-9/10"]);
    assert.ok(progressEvents.some((event) => event.type === "upload.progress" && event.path === "payload.bin"));
    assert.equal(await readFile(app.storage.datasetFilePath("DS-UPLOAD-RESUME", "payload.bin"), "utf8"), "abcdefghij");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Agent 重启后可以恢复带任务关联的上传会话", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-uploader-restart-"));
  const source = join(root, "source");
  let statePath;
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: join(root, "server-data"), recoverInterrupted: false });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const registration = await app.service.registerStation({ stationId: "ST-RESTART", name: "重启恢复工位", capabilities: ["robotwin.collection"] }, "test");
  try {
    await app.service.heartbeat("ST-RESTART", { host: "restart-test" }, registration.agentToken);
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "payload.bin"), "abcdefghij");
    const job = await app.service.createCollection({
      name: "重启恢复任务",
      stationId: "ST-RESTART",
      spec: {
        collectionMode: "agent",
        taskName: "move_pillbottle_pad",
        taskConfig: "move_pillbottle_pad_panthera_single",
        gpuId: 0,
        episodeCount: 1,
      },
    });
    statePath = join(root, "jobs", job.id, "upload-state.json");
    await app.service.acceptAgentJob(job.id, "ST-RESTART");
    await app.service.reportAgentEvent(job.id, "ST-RESTART", { status: "running" });
    await app.service.reportAgentEvent(job.id, "ST-RESTART", { type: "progress.updated", completed: 1, target: 1 });
    await app.service.reportAgentEvent(job.id, "ST-RESTART", { status: "uploading", type: "upload.started" });
    const manifest = await app.storage.scan(source);
    const upload = await app.storage.createUpload({ datasetId: job.datasetId, jobId: job.id, stationId: "ST-RESTART", name: job.name, manifest }, "agent:ST-RESTART");
    await app.storage.writeUploadChunk(upload.id, "payload.bin", Readable.from(Buffer.from("abc")), {
      start: 0,
      end: 2,
      total: 10,
      chunkSha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    });
    await app.service.reportAgentEvent(job.id, "ST-RESTART", { status: "failed", code: "UPLOAD_RETRYABLE", message: "Agent 进程退出" });
    await mkdir(join(root, "jobs", job.id), { recursive: true });
    await writeFile(statePath, JSON.stringify({
      version: 1,
      serverUrl: `http://127.0.0.1:${port}`,
      stationId: "ST-RESTART",
      datasetId: job.datasetId,
      jobId: job.id,
      name: job.name,
      directory: source,
      clientKey: "agent-restart-test",
      uploadId: upload.id,
      manifest,
      files: { "payload.bin": { uploadedBytes: 3, complete: false } },
    }));
    const results = await resumePendingUploads({
      agentDataRoot: root,
      stationId: "ST-RESTART",
      serverUrl: `http://127.0.0.1:${port}`,
      token: registration.agentToken,
      chunkSizeBytes: 3,
      maxRetries: 0,
      sleepImpl: async () => {},
      report: (jobId, event) => app.service.reportAgentEvent(jobId, "ST-RESTART", event),
    });
    assert.equal(results[0].resumed, true);
    assert.equal(app.service.getJob(job.id).status, "completed");
    assert.equal(await readFile(app.storage.datasetFilePath(job.datasetId, "payload.bin"), "utf8"), "abcdefghij");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
