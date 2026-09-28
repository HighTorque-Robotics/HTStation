import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { DataService } from "../apps/api/src/data-service.mjs";
import { JobService } from "../apps/api/src/job-service.mjs";
import { JsonStore } from "../apps/api/src/store.mjs";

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
    const job = await service.createDatasetConversion({ datasetId: "DS-SOURCE", strategy: "pi0" }, "operator", "转换操作员");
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

test("模型训练只能使用匹配策略的独立转换数据", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-training-job-"));
  try {
    const source = await createSource(root);
    const { storage, store } = await createStorage(root, source);
    const converted = await storage.convertDataset({
      sourceDatasetId: "DS-SOURCE",
      outputDatasetId: "DS-DERIVED",
      conversionId: "CON-TRAIN",
      policyId: "act",
      jobId: "CON-TRAIN",
      requestedBy: "operator",
    });
    const service = new JobService({
      store,
      storage,
      adapter: { stop: async () => false },
      catalog: {},
      systemInfo: {},
    });
    const training = await service.createModelTraining({
      name: "ACT smoke training",
      datasetId: converted.id,
      strategy: "act",
      params: { batchSize: 2, steps: 10 },
    }, "operator", "训练操作员");
    assert.equal(training.kind, "model.training");
    assert.equal(training.status, "queued");
    assert.equal(training.spec.datasetId, "DS-DERIVED");
    assert.equal(training.spec.params.steps, 10);
    assert.equal(service.listTrainingJobs()[0].id, training.id);
    assert.equal(service.listJobEvents(training.id).at(-1).type, "training.created");
    await assert.rejects(
      () => service.createModelTraining({ name: "raw", datasetId: "DS-SOURCE", strategy: "act" }),
      (error) => error.code === "DATASET_NOT_CONVERTED",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
