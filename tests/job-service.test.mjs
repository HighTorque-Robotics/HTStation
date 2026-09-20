import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createHTStation } from "../apps/api/src/server.mjs";

const waitFor = async (predicate, timeoutMs = 1000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("等待任务状态超时");
};

const withStation = async (callback) => {
  const directory = await mkdtemp(join(tmpdir(), "htstation-test-"));
  const app = await createHTStation({
    dataFile: join(directory, "state.json"),
    adapterOptions: { collectionTickMs: 5, replayDurationMs: 10 },
    executionMode: "server_mock",
  });
  const station01 = await app.service.registerStation({
    stationId: "ST-01",
    name: "测试工位 01",
    capabilities: ["robotwin.collection", "robotwin.replay"],
  }, "test");
  const station02 = await app.service.registerStation({
    stationId: "ST-02",
    name: "测试工位 02",
    capabilities: ["robotwin.collection", "robotwin.replay"],
  }, "test");
  await app.service.heartbeat("ST-01", { load: 0 }, station01.agentToken);
  await app.service.heartbeat("ST-02", { load: 0 }, station02.agentToken);
  try {
    return await callback(app);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
};

const collectionInput = (overrides = {}) => ({
  name: "测试采集任务",
  stationId: "ST-01",
  spec: {
    taskName: "move_pillbottle_pad",
    taskConfig: "move_pillbottle_pad_panthera_single",
    gpuId: 0,
    episodeCount: 2,
  },
  ...overrides,
});

test("采集任务占用工位并生成轨迹", async () => withStation(async ({ service }) => {
  const job = await service.createCollection(collectionInput());
  assert.equal(job.requestedBy, "operator");
  assert.equal(job.requestedByName, "采集操作员");
  assert.equal(service.listDatasets({ jobId: job.id })[0].requestedBy, "operator");
  assert.equal(service.listDatasets({ jobId: job.id })[0].requestedByName, "采集操作员");
  assert.equal(service.listStations().find((station) => station.id === "ST-01").status, "busy");

  await assert.rejects(
    () => service.createCollection(collectionInput({ name: "冲突任务" })),
    (error) => error.code === "STATION_OCCUPIED" && error.status === 409,
  );

  const finished = await waitFor(() => {
    const current = service.getJob(job.id);
    return current.status === "completed" ? current : false;
  });
  assert.equal(finished.progress.completed, 2);
  assert.equal(service.listEpisodes({ jobId: job.id }).length, 2);
  assert.equal(service.listDatasets({ stationId: "ST-01" })[0].status, "ready");
  assert.equal(service.listStations().find((station) => station.id === "ST-01").status, "online");
}));

test("RoboTwin 采集会保存结构化覆盖参数并生成数据集快照元数据", async () => withStation(async ({ service }) => {
  const job = await service.createCollection(collectionInput({
    spec: {
      ...collectionInput().spec,
      collectionMode: "agent",
      overrides: {
        domain_randomization: { random_light: false, clean_background_rate: 0.25 },
        camera: { collect_wrist_camera: true },
      },
    },
  }));
  const dataset = service.listDatasets({ jobId: job.id })[0];
  assert.deepEqual(job.spec.overrides.domain_randomization, { random_light: false, clean_background_rate: 0.25 });
  assert.deepEqual(dataset.configOverrides.camera, { collect_wrist_camera: true });
}));

test("RoboTwin 高级覆盖参数拒绝危险键和非 JSON 结构", async () => withStation(async ({ service }) => {
  await assert.rejects(
    () => service.createCollection(collectionInput({ spec: { ...collectionInput().spec, overrides: { constructor: "pollute" } } })),
    (error) => error.code === "INVALID_ROBOTWIN_OVERRIDES" && error.status === 400,
  );
  await assert.rejects(
    () => service.createCollection(collectionInput({ spec: { ...collectionInput().spec, overrides: { nested: { value: Number.NaN } } } })),
    (error) => error.code === "INVALID_ROBOTWIN_OVERRIDES" && error.status === 400,
  );
}));

test("采集任务会保存发起人的显示名称", async () => withStation(async ({ service }) => {
  const job = await service.createCollection(collectionInput({
    name: "显示名采集任务",
    spec: { ...collectionInput().spec, collectionMode: "agent" },
  }), "operator", "现场采集员");
  const dataset = service.listDatasets({ jobId: job.id })[0];
  assert.equal(job.requestedByName, "现场采集员");
  assert.equal(dataset.requestedByName, "现场采集员");
}));

test("上传失败的完整采集任务可以恢复为上传中", async () => withStation(async ({ service }) => {
  const job = await service.createCollection(collectionInput({ name: "上传恢复任务", spec: { ...collectionInput().spec, collectionMode: "agent" } }));
  await service.acceptAgentJob(job.id, "ST-01");
  await service.reportAgentEvent(job.id, "ST-01", { status: "running" });
  await service.reportAgentEvent(job.id, "ST-01", { type: "progress.updated", completed: 2, target: 2 });
  await service.reportAgentEvent(job.id, "ST-01", { status: "uploading", type: "upload.started" });
  assert.equal(service.getJob(job.id).status, "uploading");
  assert.equal(service.listDatasets({ jobId: job.id })[0].status, "uploading");
  await service.reportAgentEvent(job.id, "ST-01", {
    type: "upload.progress",
    uploadedBytes: 5,
    totalBytes: 10,
    completedFiles: 0,
    totalFiles: 1,
    path: "data/episode0.hdf5",
  });
  assert.equal(service.getJob(job.id).lastEvent.type, "upload.progress");
  assert.equal(service.getJob(job.id).uploadProgress.currentPath, "data/episode0.hdf5");
  await service.reportAgentEvent(job.id, "ST-01", { status: "failed", code: "UPLOAD_RETRYABLE", message: "网络中断" });
  assert.equal(service.getJob(job.id).status, "failed");
  const resumed = await service.resumeAgentUpload(job.id, "ST-01");
  assert.equal(resumed.status, "uploading");
  assert.equal(service.listDatasets({ jobId: job.id })[0].status, "uploading");
}));

test("数据集和 Episode 查询支持服务端分页与组合筛选", async () => withStation(async ({ service, store }) => {
  await store.transaction((draft) => {
    draft.datasets.push(
      { id: "DS-PAGE-01", name: "抓取一", stationId: "ST-01", jobId: "JOB-A", taskName: "抓取", status: "ready", episodeCount: 2, createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "DS-PAGE-02", name: "放置二", stationId: "ST-02", jobId: "JOB-B", taskName: "放置", status: "failed", episodeCount: 1, createdAt: "2026-01-02T00:00:00.000Z" },
      { id: "DS-PAGE-03", name: "抓取三", stationId: "ST-01", jobId: "JOB-C", taskName: "抓取", status: "ready", episodeCount: 3, createdAt: "2026-01-03T00:00:00.000Z" },
    );
    draft.episodes.push(...[1, 2, 3].map((sequence) => ({ id: `EP-${sequence}`, datasetId: "DS-PAGE-03", stationId: "ST-01", sequence, createdAt: "2026-01-03T00:00:00.000Z" })));
    return null;
  });
  const page = service.listDatasets({ q: "抓取", stationId: "ST-01", page: 1, pageSize: 1 });
  assert.deepEqual({ total: page.total, page: page.page, pageSize: page.pageSize }, { total: 2, page: 1, pageSize: 1 });
  assert.equal(page.items[0].id, "DS-PAGE-03");
  const episodePage = service.listEpisodes({ datasetId: "DS-PAGE-03", page: 2, pageSize: 2 });
  assert.equal(episodePage.items.length, 1);
  assert.equal(episodePage.total, 3);
}));

test("停止采集任务会保留部分数据并结束任务", async () => withStation(async ({ service }) => {
  const job = await service.createCollection(collectionInput({ name: "可停止任务", spec: { ...collectionInput().spec, episodeCount: 10 } }));
  await waitFor(() => service.getJob(job.id).progress.completed >= 1);
  await service.stopJob(job.id);
  const stopped = await waitFor(() => {
    const current = service.getJob(job.id);
    return current.status === "cancelled" ? current : false;
  });
  assert.equal(stopped.status, "cancelled");
  assert.equal(service.listDatasets({ stationId: "ST-01" })[0].status, "partial");
}));

test("轨迹可以创建并完成 SAPIEN 回放任务", async () => withStation(async ({ service }) => {
  const collection = await service.createCollection(collectionInput({ name: "回放来源" }));
  await waitFor(() => service.getJob(collection.id).status === "completed");
  const episode = service.listEpisodes({ jobId: collection.id })[0];
  const replay = await service.createReplay({ episodeId: episode.id, stationId: "ST-02", renderFrequency: 5 });
  const finished = await waitFor(() => {
    const current = service.getJob(replay.id);
    return current.status === "completed" ? current : false;
  });
  assert.equal(finished.kind, "robotwin.replay");
  assert.equal(finished.spec.episodeId, episode.id);
}));

test("人工采集不依赖 Agent 在线即可启动", async () => {
  const directory = await mkdtemp(join(tmpdir(), "htstation-manual-"));
  const app = await createHTStation({ dataFile: join(directory, "state.json"), dataRoot: join(directory, "data"), executionMode: "agent", recoverInterrupted: false, adapterOptions: { collectionTickMs: 5 } });
  try {
    await app.service.registerStation({ stationId: "ST-MANUAL", name: "人工采集工位", capabilities: [] }, "test");
    const job = await app.service.createCollection({
      name: "人工采集任务",
      stationId: "ST-MANUAL",
      spec: { taskName: "move_pillbottle_pad", taskConfig: "move_pillbottle_pad_panthera_single", gpuId: 0, episodeCount: 1, collectionMode: "manual" },
});

    const finished = await waitFor(() => app.service.getJob(job.id).status === "completed" ? app.service.getJob(job.id) : false);
    assert.equal(finished.spec.collectionMode, "manual");
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("管理员可以持久化采集方式和仿真场景配置", async () => withStation(async ({ service }) => {
  const updated = await service.updateCatalog({
    collection: {
      methods: [
        { id: "manual", label: "人工采集" },
        { id: "agent", label: "Agent 采集" },
      ],
      tasks: [{ taskName: "custom_scene", label: "自定义场景", configs: ["custom_config"] }],
    },
  }, "admin");
  assert.equal(updated.collection.tasks[0].taskName, "custom_scene");
  assert.equal(service.getCatalog().collection.methods[0].id, "manual");
}));
