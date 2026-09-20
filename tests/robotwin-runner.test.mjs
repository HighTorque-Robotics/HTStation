import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runRobotwinJob } from "../apps/station-agent/src/robotwin-runner.mjs";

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
