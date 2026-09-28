import assert from "node:assert/strict";
import { mkdir, rm, writeFile, access, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createHTStation } from "../apps/api/src/server.mjs";
import { buildDeploymentArgs } from "../apps/station-agent/src/lerobot-deployment-runner.mjs";

test("训练权重登记为模型资产并可创建带运动确认的部署任务", async () => {
  const directory = await mkdtemp(join(tmpdir(), "htstation-deployment-"));
  const dataRoot = join(directory, "data");
  const checkpoint = join(dataRoot, "training-runs", "TRN-TEST", "checkpoints", "000010", "pretrained_model");
  await mkdir(checkpoint, { recursive: true });
  await writeFile(join(checkpoint, "config.json"), JSON.stringify({ type: "act", device: "cuda" }));
  const app = await createHTStation({ dataFile: join(directory, "state.json"), dataRoot, recoverInterrupted: false });
  try {
    const registration = await app.service.registerStation({ stationId: "ST-DEP", name: "部署测试工位", capabilities: ["lerobot.deployment"] }, "test");
    await app.service.heartbeat("ST-DEP", {}, registration.agentToken);
    await app.service.updateStationHardware("ST-DEP", {
      devices: [
        { id: "follower", kind: "robot", role: "follower", connected: true, ready: true },
        { id: "top", kind: "camera", role: "top", connected: true, ready: true },
      ],
      scannedAt: new Date().toISOString(),
    }, registration.agentToken);
    await app.store.transaction((draft) => {
      draft.modelAssets.push({
        id: "MDL-TEST",
        name: "测试 ACT",
        status: "ready",
        strategy: "act",
        lerobotPolicy: "act",
        trainingJobId: "TRN-TEST",
        checkpointPath: checkpoint,
        createdAt: new Date().toISOString(),
      });
    });
    await assert.rejects(
      () => app.service.createModelDeployment({ modelId: "MDL-TEST", stationId: "ST-DEP", task: "移动物体" }),
      (error) => error.code === "MOTION_CONFIRMATION_REQUIRED",
    );
    const job = await app.service.createModelDeployment({ modelId: "MDL-TEST", stationId: "ST-DEP", task: "移动物体", confirmMotion: true, duration: 10, fps: 20 });
    assert.equal(job.kind, "model.deployment");
    assert.equal(job.spec.motionAuthorized, true);
    assert.equal(app.service.listModelAssets()[0].id, "MDL-TEST");
    await app.service.acceptAgentJob(job.id, "ST-DEP");
    await app.service.reportAgentEvent(job.id, "ST-DEP", { status: "running" });
    await app.service.stopJob(job.id);
    assert.equal(app.service.getAgentLerobotControls(job.id, "ST-DEP")[0].command, "stop_deployment");
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("部署 Runner 使用 rollout、模型路径和策略任务参数", () => {
  const args = buildDeploymentArgs({
    job: { spec: { checkpointPath: "/data/model", task: "移动物体", duration: 10, fps: 20, device: "cuda" } },
    followerConfig: "/data/Follower.yaml",
  });
  assert.deepEqual(args, [
    "-u", "-m", "lerobot.scripts.lerobot_rollout", "--strategy.type=base",
    "--policy.path=/data/model", "--robot.type=panthera_follower", "--robot.param_path=/data/Follower.yaml",
    "--task=移动物体", "--duration=10", "--fps=20", "--device=cuda", "--display_data=false",
    "--play_sounds=false", "--return_to_initial_position=true",
  ]);
});

test("模型资产回填用途并支持安全删除", async () => {
  const directory = await mkdtemp(join(tmpdir(), "htstation-model-cleanup-"));
  const dataRoot = join(directory, "data");
  const outputDir = join(dataRoot, "training-runs", "TRN-BACKFILL");
  const checkpoint = join(outputDir, "checkpoints", "last", "pretrained_model");
  await mkdir(checkpoint, { recursive: true });
  await writeFile(join(checkpoint, "config.json"), JSON.stringify({ type: "act" }));
  const app = await createHTStation({ dataFile: join(directory, "state.json"), dataRoot, recoverInterrupted: false });
  try {
    await app.store.transaction((draft) => {
      draft.datasets.push({ id: "DS-DERIVED", name: "Stack bowls 转换数据", taskName: "stack_bowls_three", status: "ready", sourceDatasetId: "DS-SOURCE" });
      draft.datasets.push({ id: "DS-SOURCE", name: "Stack bowls 原始数据", taskName: "stack_bowls_three", status: "ready" });
      draft.jobs.push({
        id: "TRN-BACKFILL",
        kind: "model.training",
        name: "旧训练记录",
        status: "completed",
        spec: { datasetId: "DS-DERIVED", strategy: "act", taskDescription: "把三个碗依次堆叠到目标区域" },
        runtime: { outputDir },
        progress: { completed: 1, target: 1, percent: 100 },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      draft.modelAssets.push({
        id: "MDL-BACKFILL",
        name: "旧模型",
        status: "ready",
        strategy: "act",
        lerobotPolicy: "act",
        trainingJobId: "TRN-BACKFILL",
        datasetId: "DS-DERIVED",
        checkpointPath: checkpoint,
        outputDir,
        createdAt: new Date().toISOString(),
      });
    });
    await app.service.recoverInterruptedJobs();
    const asset = app.service.getModelAsset("MDL-BACKFILL");
    assert.equal(asset.purpose, "把三个碗依次堆叠到目标区域");
    assert.equal(asset.taskName, "stack_bowls_three");
    assert.equal(asset.datasetName, "Stack bowls 转换数据");
    const deleted = await app.service.deleteModelAsset("MDL-BACKFILL", "operator");
    assert.equal(app.service.listModelAssets().length, 0);
    await access(deleted.trashPath);
    assert.equal(app.service.getJob("TRN-BACKFILL").runtime.modelAssetStatus, "deleted");
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("删除训练记录会连同模型资产移入回收目录但不删除数据集", async () => {
  const directory = await mkdtemp(join(tmpdir(), "htstation-training-cleanup-"));
  const dataRoot = join(directory, "data");
  const outputDir = join(dataRoot, "training-runs", "TRN-DELETE");
  await mkdir(outputDir, { recursive: true });
  const app = await createHTStation({ dataFile: join(directory, "state.json"), dataRoot, recoverInterrupted: false });
  try {
    await app.store.transaction((draft) => {
      draft.datasets.push({ id: "DS-KEEP", name: "保留数据集", status: "ready" });
      draft.jobs.push({ id: "TRN-DELETE", kind: "model.training", name: "待清理训练", status: "failed", runtime: { outputDir }, progress: { completed: 0, target: 1, percent: 0 }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      draft.modelAssets.push({ id: "MDL-DELETE", name: "待清理模型", status: "ready", trainingJobId: "TRN-DELETE", outputDir, checkpointPath: join(outputDir, "pretrained_model") });
    });
    const deleted = await app.service.deleteTrainingJob("TRN-DELETE", "operator");
    assert.equal(app.service.listTrainingJobs().length, 0);
    assert.equal(app.service.listModelAssets().length, 0);
    assert.equal(app.service.listDatasets()[0].id, "DS-KEEP");
    await access(deleted.trashPath);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
