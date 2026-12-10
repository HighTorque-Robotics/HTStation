import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createHTStation } from "../apps/api/src/server.mjs";
import {
  discoverRobotwinCatalog,
  readRobotwinCollectionMetadata,
  runRobotwinJob,
} from "../apps/station-agent/src/robotwin-runner.mjs";

const manifest = {
  episodeNumbers: [0],
  files: [
    { path: "seed.txt", sizeBytes: 2 },
    { path: "data/episode0.hdf5", sizeBytes: 1024 },
    { path: "_traj_data/episode0.pkl", sizeBytes: 512 },
    { path: "instructions/episode0.json", sizeBytes: 64 },
  ],
};

test("真实 Runner 使用结构化参数启动 RoboTwin 并上传任务数据集", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-runner-"));
  const spawned = [];
  const reports = [];
  const uploads = [];
  try {
    const spawnImpl = (command, args, options) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      spawned.push({ command, args, options });
      writeFileSync(args[args.indexOf("--effective-config-out") + 1], "episode_num: 1\n");
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    };
    const report = async (jobId, event) => {
      reports.push({ jobId, event });
      return { status: event.status || "running" };
    };

    await runRobotwinJob({
      job: {
        id: "COL-TEST",
        stationId: "ST-01",
        datasetId: "DS-TEST",
        name: "Runner 测试",
        progress: { target: 1 },
        spec: {
          taskName: "move_pillbottle_pad",
          taskConfig: "move_pillbottle_pad_panthera_single",
          gpuId: 2,
          episodeCount: 1,
          overrides: { camera: { collect_wrist_camera: false } },
        },
      },
      config: {
        serverUrl: "http://server:4173",
        token: "sta_test",
        robotwinRoot: "/opt/RoboTwin",
        robotwinPython: "/opt/robotwin/bin/python",
        agentDataRoot: root,
      },
      report,
      scan: async () => manifest,
      upload: async (input) => uploads.push(input),
      spawnImpl,
    });

    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].command, "/opt/robotwin/bin/python");
    assert.equal(spawned[0].options.cwd, "/opt/RoboTwin");
    assert.equal(spawned[0].options.env.CUDA_VISIBLE_DEVICES, "2");
    assert.equal(spawned[0].args.includes("move_pillbottle_pad"), true);
    assert.equal(spawned[0].args.includes("move_pillbottle_pad_panthera_single"), true);
    assert.deepEqual(JSON.parse(spawned[0].args[spawned[0].args.indexOf("--overrides-json") + 1]), {
      camera: { collect_wrist_camera: false },
    });
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].jobId, "COL-TEST");
    assert.equal(uploads[0].datasetId, "DS-TEST");
    assert.deepEqual(uploads[0].manifestMetadata, {
      configOverrides: { camera: { collect_wrist_camera: false } },
      effectiveConfigFile: "effective-config.yml",
    });
    assert.equal(reports.at(-1).event.status, "completed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("动态目录发现按最长前缀匹配任务并推导单臂配置，且心跳同步合并至平台目录", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-robotwin-catalog-"));
  const robotwinRoot = join(root, "RoboTwin");
  await mkdir(join(robotwinRoot, "envs"), { recursive: true });
  await mkdir(join(robotwinRoot, "task_config"), { recursive: true });
  await mkdir(join(robotwinRoot, "script"), { recursive: true });
  await writeFile(join(robotwinRoot, "envs", "move_pillbottle_pad.py"), "");
  await writeFile(join(robotwinRoot, "envs", "move_pillbottle_pad_topdown.py"), "");
  await writeFile(join(robotwinRoot, "envs", "pick_fruit_color_plate.py"), "");
  await writeFile(join(robotwinRoot, "envs", "_base_task.py"), "");
  await writeFile(join(robotwinRoot, "task_config", "_camera_config.yml"), "");
  await writeFile(join(robotwinRoot, "task_config", "move_pillbottle_pad_panthera.yml"), "");
  await writeFile(join(robotwinRoot, "task_config", "move_pillbottle_pad_topdown_panthera_single.yml"), "");
  await writeFile(join(robotwinRoot, "task_config", "pick_fruit_color_plate_panthera.yml"), "");
  await writeFile(
    join(robotwinRoot, "script", "collect_data.py"),
    'PANTHERA_SINGLE_ARM_TASKS = frozenset({\n  "pick_fruit_color_plate",\n})\n',
  );

  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: join(root, "data"), recoverInterrupted: false });
  try {
    const discovered = await discoverRobotwinCatalog(robotwinRoot);
    assert.deepEqual(discovered, [
      { taskName: "move_pillbottle_pad", label: "move_pillbottle_pad", configs: ["move_pillbottle_pad_panthera"] },
      { taskName: "move_pillbottle_pad_topdown", label: "move_pillbottle_pad_topdown", configs: ["move_pillbottle_pad_topdown_panthera_single"] },
      { taskName: "pick_fruit_color_plate", label: "pick_fruit_color_plate", configs: ["pick_fruit_color_plate_panthera", "pick_fruit_color_plate_panthera_single"] },
    ]);

    const reg = await app.service.registerStation({ stationId: "ST-SIM", name: "仿真工位", capabilities: ["robotwin.collection"] }, "test");
    await app.service.heartbeat("ST-SIM", { robotwinTasks: discovered }, reg.agentToken);
    const catalogTasks = app.service.getCatalog().collection.tasks;
    const fruitTask = catalogTasks.find((item) => item.taskName === "pick_fruit_color_plate");
    assert.ok(fruitTask);
    assert.deepEqual(fruitTask.configs, ["pick_fruit_color_plate_panthera", "pick_fruit_color_plate_panthera_single"]);
    const topdownTask = catalogTasks.find((item) => item.taskName === "move_pillbottle_pad_topdown");
    assert.ok(topdownTask);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("RoboTwin 采集元数据解析透传 provenance 与 physics_validation 统计", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-robotwin-meta-"));
  try {
    await mkdir(join(root, "physics_validation"), { recursive: true });
    await writeFile(join(root, "collection_manifest.json"), JSON.stringify({
      schema: "robotwin-collection-manifest/v1",
      provenance_capture: "at_collection_start",
      provenance: { fingerprint: "abc123", git_commit: "deadbeef" },
      summary: { planned_episodes: 3, replay_valid_episodes: 2, hdf5_valid_episodes: 2, valid_episode_ids: [0, 1] },
      episodes: {
        "0": { object_assets: { fruit: "strawberry_01" } },
      },
    }));
    await writeFile(join(root, "physics_validation", "episode0.json"), JSON.stringify({ collection_validation_passed: true }));
    await writeFile(join(root, "physics_validation", "episode2.json"), JSON.stringify({ collection_validation_passed: false, failure_reason: "pineapple_stuck" }));

    const metadata = await readRobotwinCollectionMetadata(root);
    assert.equal(metadata.collectionProvenance.fingerprint, "abc123");
    assert.equal(metadata.runtimeAssetProvenance.fruit, "strawberry_01");
    assert.equal(metadata.collectionSummary.hdf5_valid_episodes, 2);
    assert.deepEqual(metadata.physicsSummary, {
      totalReports: 2,
      passedCount: 1,
      failedCount: 1,
      failureReasons: { pineapple_stuck: 1 },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
