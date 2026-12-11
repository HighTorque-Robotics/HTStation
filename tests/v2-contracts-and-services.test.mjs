import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  DATASET_FORMATS,
  STATION_ROLES,
  normalizeStationRoles,
} from "../packages/contracts/src/index.mjs";
import { browseDirectory } from "../apps/api/src/fs-browser.mjs";
import { createHTStation } from "../apps/api/src/server.mjs";

test("v2 契约包含 lerobot-v2.1 格式和工位角色推导", () => {
  assert.ok(DATASET_FORMATS.includes("lerobot-v2.1"));
  assert.deepEqual(STATION_ROLES, ["sim", "real-collect", "eval", "dagger"]);
  assert.deepEqual(
    normalizeStationRoles([], ["robotwin.collection", "lerobot.collection", "lerobot.deployment"]),
    ["sim", "real-collect", "eval"],
  );
  assert.deepEqual(
    normalizeStationRoles(["dagger", "eval", "invalid"], ["robotwin.collection"]),
    ["dagger", "eval"],
  );
});

test("v2 质检、模型血缘审计与评测报告落盘且受 Reporter Token 写范围保护", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-v2-services-"));
  const dataRoot = join(root, "data");
  const previousToken = process.env.HTSTATION_REPORTER_TOKEN;
  process.env.HTSTATION_REPORTER_TOKEN = "test-reporter-secret";
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot, recoverInterrupted: false });
  try {
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const { port } = app.server.address();
    const base = `http://127.0.0.1:${port}/api/v1`;

    // 准备一个数据集用于关联质检报告
    await app.store.transaction((draft) => {
      draft.datasets.push({
        id: "DS-FRUIT-01",
        name: "水果抓取 v2.1",
        format: "lerobot-v2.1",
        status: "ready",
        episodeCount: 21,
        createdAt: new Date().toISOString(),
      });
    });

    // 外部 Reporter Token 不能读取全局数据
    const deniedRead = await fetch(`${base}/datasets`, {
      headers: { "X-HTStation-Reporter-Token": "test-reporter-secret" },
    });
    assert.equal(deniedRead.status, 403);

    // 外部 Reporter Token 可以上报质检报告、模型登记、权重审计和评测批次
    const qcResponse = await fetch(`${base}/qc-reports`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-HTStation-Reporter-Token": "test-reporter-secret" },
      body: JSON.stringify({
        datasetId: "DS-FRUIT-01",
        status: "warn",
        actionHorizon: 50,
        summary: { episodeCount: 21, flaggedEpisodeCount: 2, passRate: 0.905, validAnchorRate: 0.96, boundaryClampRate: 0.04 },
        warnings: [{ code: "LOW_CLEARANCE", message: "2 条轨迹离桌高度偏低" }],
      }),
    });
    assert.equal(qcResponse.status, 201);
    const qcReport = (await qcResponse.json()).data;
    await access(join(dataRoot, "qc-reports", qcReport.id, "report.json"));

    const modelResponse = await fetch(`${base}/models`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-HTStation-Reporter-Token": "test-reporter-secret" },
      body: JSON.stringify({
        name: "pi05-fruit-20k",
        strategy: "pi05",
        checkpointPath: "/mnt/checkpoints/pi05_fruit_20k",
        storageMode: "external",
        lineage: {
          framework: "fluxvla",
          baseModel: "pi05_base",
          checkpointStep: 20000,
          datasetVersionIds: ["DS-FRUIT-01"],
          imageKeys: ["top", "wrist"],
        },
      }),
    });
    assert.equal(modelResponse.status, 201);
    const model = (await modelResponse.json()).data;
    assert.equal(model.lineage.framework, "fluxvla");

    const auditResponse = await fetch(`${base}/model-audits`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-HTStation-Reporter-Token": "test-reporter-secret" },
      body: JSON.stringify({
        modelId: model.id,
        status: "failed",
        baseModel: "pi05_base",
        frozenLayerChecks: [{ module: "siglip", maxAbsDiff: 0.002, passed: false }],
        alerts: [{ severity: "critical", code: "FROZEN_LAYER_DRIFT", message: "SigLIP 权重发生漂移" }],
      }),
    });
    assert.equal(auditResponse.status, 201);
    const audit = (await auditResponse.json()).data;
    assert.equal(audit.frozenViolations, 1);
    await access(join(dataRoot, "model-audits", audit.id, "report.json"));

    const evalResponse = await fetch(`${base}/eval-runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-HTStation-Reporter-Token": "test-reporter-secret" },
      body: JSON.stringify({
        name: "deployPC fruit eval 20k",
        modelId: model.id,
        mode: "dagger",
        taskName: "pick_fruit_color_plate",
        parameters: { checkpointStep: 20000, controlMode: "mit" },
        rollouts: [
          { episodeIndex: 0, success: true, zeroInterventionSuccess: true, humanSteps: 0, funnelStage: "strict_success" },
          { episodeIndex: 1, success: true, zeroInterventionSuccess: false, humanSteps: 45, funnelStage: "strict_success" },
        ],
      }),
    });
    assert.equal(evalResponse.status, 201);
    const evalRun = (await evalResponse.json()).data;
    assert.equal(evalRun.rolloutCount, 2);
    assert.equal(evalRun.successRate, 1);
    assert.equal(evalRun.zeroInterventionSuccessRate, 0.5);
    await access(join(dataRoot, "eval-runs", evalRun.id, "report.json"));

    // 平台登录后可读取详情，且 state.json 中不存大体积明细
    const login = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "htstation-admin" }),
    });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const evalDetail = (await (await fetch(`${base}/eval-runs/${evalRun.id}`, { headers: { Cookie: cookie } })).json()).data;
    assert.equal(evalDetail.detail.rollouts.length, 2);
    assert.equal(app.store.snapshot().evalRuns[0].rollouts, undefined);
  } finally {
    if (previousToken === undefined) delete process.env.HTSTATION_REPORTER_TOKEN;
    else process.env.HTSTATION_REPORTER_TOKEN = previousToken;
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("目录浏览器识别 Checkpoint 标记并自动推导模型名称、框架和步数", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-fs-browse-"));
  const ckptDir = join(root, "pi05_fruit_20k");
  await mkdir(ckptDir, { recursive: true });
  await writeFile(join(ckptDir, "norm_stats.json"), JSON.stringify({ state: { mean: [0] } }));
  await writeFile(join(ckptDir, "model.safetensors"), "stub");
  try {
    const parentListing = await browseDirectory(root);
    const entry = parentListing.directories.find((item) => item.name === "pi05_fruit_20k");
    assert.ok(entry);
    assert.equal(entry.isCheckpoint, true);
    assert.ok(entry.markers.includes("norm_stats.json"));

    const detail = await browseDirectory(ckptDir);
    assert.equal(detail.checkpointMeta.detected, true);
    assert.equal(detail.checkpointMeta.suggestedName, "pi05_fruit_20k");
    assert.equal(detail.checkpointMeta.suggestedStep, 20000);
    assert.equal(detail.checkpointMeta.suggestedFramework, "fluxvla");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("数据集视频文件接口支持 HTTP Range 206 分段拖动", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-video-range-"));
  const dataRoot = join(root, "data");
  const datasetDir = join(dataRoot, "datasets", "DS-RANGE");
  await mkdir(join(datasetDir, "video"), { recursive: true });
  await writeFile(join(datasetDir, "video", "episode0.mp4"), Buffer.from("0123456789ABCDEF"));
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot, recoverInterrupted: false });
  try {
    await app.store.transaction((draft) => {
      draft.datasets.push({
        id: "DS-RANGE",
        name: "视频分段测试",
        status: "ready",
        storage: { backend: "local", rootPath: datasetDir },
        manifest: { files: [{ path: "video/episode0.mp4", sizeBytes: 16 }] },
        createdAt: new Date().toISOString(),
      });
    });
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const { port } = app.server.address();
    const base = `http://127.0.0.1:${port}/api/v1`;
    const login = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "htstation-admin" }),
    });
    const cookie = login.headers.get("set-cookie").split(";")[0];

    const full = await fetch(`${base}/datasets/DS-RANGE/files/video/episode0.mp4`, { headers: { Cookie: cookie } });
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.equal(await full.text(), "0123456789ABCDEF");

    const partial = await fetch(`${base}/datasets/DS-RANGE/files/video/episode0.mp4`, {
      headers: { Cookie: cookie, Range: "bytes=4-9" },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("content-range"), "bytes 4-9/16");
    assert.equal(partial.headers.get("content-length"), "6");
    assert.equal(await partial.text(), "456789");

    const urdfRes = await fetch(`http://127.0.0.1:${port}/models/panthera-ht-v1.1.0/panthera_ht_v1_1_0.urdf`);
    assert.equal(urdfRes.status, 200);
    assert.match(urdfRes.headers.get("content-type") || "", /application\/xml/);
    const urdfXml = await urdfRes.text();
    assert.match(urdfXml, /Panthera-HT_description_V1\.1\.0\/meshes\/visual\/base_link\.glb/);
    assert.match(urdfXml, /<joint name="gripper_L_joint" type="prismatic">/);
    assert.match(urdfXml, /<link name="camera_link">/);

    const glbRes = await fetch(`http://127.0.0.1:${port}/models/panthera-ht-v1.1.0/meshes/visual/link6.glb`);
    assert.equal(glbRes.status, 200);
    assert.equal(glbRes.headers.get("content-type"), "model/gltf-binary");
    const glbBuf = Buffer.from(await glbRes.arrayBuffer());
    assert.equal(glbBuf.subarray(0, 4).toString("ascii"), "glTF");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
