import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHTStation } from "../apps/api/src/server.mjs";
import { state } from "../apps/web/src/state.js";
import { renderEvalWorkbench } from "../apps/web/src/views/eval-review.js";

test("Phase 2 评测 HTTP 路由支持单条 Rollout 遥测、双相机 HTTP Range 206 视频流与训练集 q01-q99 分布对比", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "htstation-phase2-routes-"));
  const app = await createHTStation({
    dataRoot: root,
    recoverInterrupted: false,
    lifecycleIntervalMs: 0,
  });

  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. Login as admin
  const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "htstation-admin" }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] || "";
  assert.ok(cookie.startsWith("htstation_session="));

  // 2. Seed reference dataset with meta/stats.json + model + FluxVLA rollout directory
  const dsRoot = join(root, "datasets", "DS-REF-01");
  await mkdir(join(dsRoot, "meta"), { recursive: true });
  const refStats = {
    q01: [-0.5, -0.5, -0.5, -0.5, -0.6, -0.8, 0.05],
    q99: [0.5, 0.5, 0.5, 0.5, 0.6, 0.8, 1.55],
    min: [-0.6, -0.6, -0.6, -0.6, -0.7, -0.9, 0.0],
    max: [0.6, 0.6, 0.6, 0.6, 0.7, 0.9, 1.6],
  };
  await writeFile(join(dsRoot, "meta", "stats.json"), JSON.stringify({ "observation.state": refStats }), "utf8");
  await app.store.transaction((draft) => {
    draft.datasets.push({
      id: "DS-REF-01",
      name: "Fruit Reference LeRobot v2.1",
      format: "lerobot-v2.1",
      status: "ready",
      storage: { backend: "local", rootPath: dsRoot },
      createdAt: new Date().toISOString(),
    });
  });

  const model = await app.modelAuditService.registerModel({
    name: "pi05-phase2-test",
    checkpointPath: join(root, "ckpt"),
    datasetId: "DS-REF-01",
    lineage: { framework: "fluxvla", datasetVersionIds: ["DS-REF-01"] },
  }, "admin");

  const sourceDir = join(root, "runs", "dagger-batch");
  const epDir = join(sourceDir, "dagger_261218-120000");
  await mkdir(join(epDir, "cam_high"), { recursive: true });
  const mp4Bytes = Buffer.from("0000ftypmp42PAYLOADBYTES1234567890", "utf8");
  await writeFile(join(epDir, "cam_high", "video.mp4"), mp4Bytes);

  const jsonlLines = [
    JSON.stringify({ event: "prediction", chunk: 0, host_monotonic_ns: 1_000_000_000, accepted: true, end_to_end_s: 0.19 }),
  ];
  for (let step = 0; step < 10; step += 1) {
    const j1 = step < 6 ? 0.1 : 0.75; // 4 of 10 steps exceed q99 = 0.5
    jsonlLines.push(JSON.stringify({
      event: "command",
      step,
      host_monotonic_ns: 1_000_000_000 + step * 33_333_333,
      action_source: step >= 6 ? "human" : "policy",
      is_intervention: step >= 6,
      applied_sdk: [j1, 0, 0, 0, 0, 0, 0.5],
      follower_measured_sdk: [j1, 0, 0, 0, 0, 0, 0.5],
    }));
  }
  await writeFile(join(epDir, "rollout.jsonl"), `${jsonlLines.join("\n")}\n`, "utf8");

  const evalRun = await app.evalService.createEvalRun({
    modelId: model.id,
    name: "Phase 2 HTTP Route Test",
    mode: "dagger",
    sourceDir,
    rollouts: [{
      rolloutId: "dagger_261218-120000",
      episodeIndex: 0,
      task: "Pick up the apple and place it on the green plate.",
      success: true,
      humanSteps: 4,
      totalSteps: 10,
    }],
  }, "admin");

  // 3. GET /telemetry
  const telRes = await fetch(
    `${baseUrl}/api/v1/eval-runs/${evalRun.id}/rollouts/dagger_261218-120000/telemetry`,
    { headers: { Cookie: cookie } },
  );
  assert.equal(telRes.status, 200);
  const telJson = await telRes.json();
  assert.equal(telJson.data.rolloutId, "dagger_261218-120000");
  assert.equal(telJson.data.steps.length, 10);
  assert.equal(telJson.data.cameras.length, 1);
  assert.equal(telJson.data.cameras[0].id, "cam_high");

  // 4. GET /video/cam_high with HTTP Range
  const videoRes = await fetch(`${baseUrl}${telJson.data.cameras[0].url}`, {
    headers: { Cookie: cookie, Range: "bytes=4-11" },
  });
  assert.equal(videoRes.status, 206);
  assert.equal(videoRes.headers.get("content-type"), "video/mp4");
  assert.equal(videoRes.headers.get("content-range"), `bytes 4-11/${mp4Bytes.length}`);
  const sliceBuf = Buffer.from(await videoRes.arrayBuffer());
  assert.equal(sliceBuf.toString("utf8"), "ftypmp42");

  // Path traversal cameraId must be rejected
  const badCamRes = await fetch(
    `${baseUrl}/api/v1/eval-runs/${evalRun.id}/rollouts/dagger_261218-120000/video/..%5Csecret`,
    { headers: { Cookie: cookie } },
  );
  assert.equal(badCamRes.status, 403);

  // 5. GET /distribution-overlay
  const oodRes = await fetch(
    `${baseUrl}/api/v1/eval-runs/${evalRun.id}/distribution-overlay`,
    { headers: { Cookie: cookie } },
  );
  assert.equal(oodRes.status, 200);
  const oodJson = await oodRes.json();
  assert.equal(oodJson.data.available, true);
  assert.equal(oodJson.data.envelopeType, "q01_q99");
  assert.equal(oodJson.data.totalEvalSteps, 10);
  assert.equal(oodJson.data.overallOutOfEnvelopeRate, 0.4);
  assert.equal(oodJson.data.joints[0].eval.aboveHighSteps, 4);

  // 6. Verify Eval Workbench UI renders 5th tab & sync playback triggers
  state.currentUser = { username: "admin", role: "admin" };
  state.modelAssets = [model];
  state.evalDetailTab = "wall";
  state.evalRunCache[evalRun.id] = await app.evalService.getEvalRun(evalRun.id);
  const html = renderEvalWorkbench(evalRun);
  assert.ok(html.includes('data-eval-tab="overlay"'));
  assert.ok(html.includes("分布包络对比 (q01–q99)"));
  assert.ok(html.includes('data-open-rollout-player="dagger_261218-120000"'));
});
