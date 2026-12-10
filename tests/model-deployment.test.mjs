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

test("模型资产支持无训练任务依赖的安全删除与外部权重部署", async () => {
  const directory = await mkdtemp(join(tmpdir(), "htstation-model-cleanup-"));
  const dataRoot = join(directory, "data");
  const outputDir = join(dataRoot, "models", "MDL-LOCAL");
  const checkpoint = join(outputDir, "pretrained_model");
  await mkdir(checkpoint, { recursive: true });
  await writeFile(join(checkpoint, "config.json"), JSON.stringify({ type: "act" }));
  const app = await createHTStation({ dataFile: join(directory, "state.json"), dataRoot, recoverInterrupted: false });
  try {
    await app.store.transaction((draft) => {
      draft.modelAssets.push({
        id: "MDL-LOCAL",
        name: "本地登记模型",
        status: "ready",
        strategy: "act",
        lerobotPolicy: "act",
        registeredBy: "operator",
        checkpointPath: checkpoint,
        outputDir,
        createdAt: new Date().toISOString(),
      });
      draft.modelAssets.push({
        id: "MDL-EXT",
        name: "外部集群 π0.5 模型",
        status: "ready",
        strategy: "pi05",
        storageMode: "external",
        checkpointPath: "/mnt/checkpoints/pi05_fruit_20k",
        registeredBy: "admin",
        createdAt: new Date().toISOString(),
      });
    });
    const registration = await app.service.registerStation({ stationId: "ST-EXT", name: "外部部署测试工位", capabilities: ["lerobot.deployment"] }, "test");
    await app.service.heartbeat("ST-EXT", {}, registration.agentToken);
    await app.service.updateStationHardware("ST-EXT", {
      devices: [
        { id: "follower", kind: "robot", role: "follower", connected: true, ready: true },
        { id: "top", kind: "camera", role: "top", connected: true, ready: true },
      ],
      scannedAt: new Date().toISOString(),
    }, registration.agentToken);
    const extJob = await app.service.createModelDeployment({ modelId: "MDL-EXT", stationId: "ST-EXT", task: "抓水果到红盘", confirmMotion: true, duration: 15, fps: 20 });
    assert.equal(extJob.spec.checkpointPath, "/mnt/checkpoints/pi05_fruit_20k");

    const deleted = await app.service.deleteModelAsset("MDL-LOCAL", "operator");
    assert.equal(app.service.listModelAssets().some((item) => item.id === "MDL-LOCAL"), false);
    await access(deleted.trashPath);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
