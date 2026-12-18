import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ServiceError } from "../apps/api/src/errors.mjs";
import { EvalService } from "../apps/api/src/eval-service.mjs";
import { RolloutPlayerService } from "../apps/api/src/rollout-player-service.mjs";
import { JsonStore } from "../apps/api/src/store.mjs";
import {
  closeRolloutSyncPlayer,
  getRolloutPlayerState,
  openRolloutSyncPlayer,
  renderRolloutSyncPlayerModal,
} from "../apps/web/src/components/rollout-sync-player.js";

const createTestServices = async (root) => {
  const model = {
    id: "MDL-TEST-01",
    name: "pi05-player-test",
    status: "ready",
    checkpointPath: join(root, "ckpt"),
  };
  const store = await new JsonStore(join(root, "state.json"), () => ({
    modelAssets: [model],
    evalRuns: [],
    auditLogs: [],
  })).init();
  const evalService = new EvalService({ store, dataRoot: root });
  const playerService = new RolloutPlayerService({ evalService });
  return { model, store, evalService, playerService };
};

test("RolloutPlayerService 解析 FluxVLA rollout.jsonl 实测/目标 7-DoF 序列、DAgger/制动分段、推理时延与双视角相机", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-rollout-player-"));
  const { model, evalService, playerService } = await createTestServices(root);

  try {
    const sourceDir = join(root, "runs", "pi05-fruit-dagger");
    const epDir = join(sourceDir, "dagger_261207-171737");
    await mkdir(join(epDir, "cam_high"), { recursive: true });
    await mkdir(join(epDir, "cam_left_wrist"), { recursive: true });

    // Synthetic MP4 stub headers
    const fakeMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
    await writeFile(join(epDir, "cam_high", "video.mp4"), fakeMp4);
    await writeFile(join(epDir, "cam_left_wrist", "video.mp4"), fakeMp4);

    await writeFile(
      join(epDir, "parameters.json"),
      JSON.stringify({
        robot: { control_hz: 30, control_mode: "mit_all" },
        session: { instruction: "Pick up the strawberry and place it on the green plate." },
        dagger: { enabled: true },
      }),
      "utf8",
    );

    await writeFile(
      join(epDir, "episode_meta.json"),
      JSON.stringify({
        episode_id: "dagger_261207-171737",
        mode: "dagger",
        instruction: "Pick up the strawberry and place it on the green plate.",
        success: true,
        total_steps: 30,
        human_steps: 6,
      }),
      "utf8",
    );

    const t0Ns = 1_000_000_000;
    const stepNs = 33_333_333; // ~30Hz
    const lines = [
      JSON.stringify({
        event: "prediction",
        chunk: 0,
        host_monotonic_ns: t0Ns,
        accepted: true,
        end_to_end_s: 0.185,
        rtc_method: "prefix",
      }),
    ];

    for (let s = 0; s < 30; s += 1) {
      let source = "policy";
      if (s >= 12 && s <= 17) source = "human";
      else if (s >= 18 && s <= 21) source = "braking";

      const j1 = Number((0.1 + s * 0.02).toFixed(4));
      const gripper = s < 10 ? 1.5 : 0.4;
      lines.push(
        JSON.stringify({
          event: "command",
          step: s,
          host_monotonic_ns: t0Ns + s * stepNs,
          action_source: source,
          is_intervention: source === "human",
          follower_measured_sdk: [j1, 0.2, -0.3, 0.15, -0.4, 0.6, gripper],
          // Arm joint 0 differs by 0.05 rad, gripper differs by 0.30 (must not affect arm trackingErrRad)
          applied_sdk: [Number((j1 + 0.05).toFixed(4)), 0.2, -0.3, 0.15, -0.4, 0.6, Number((gripper + 0.3).toFixed(4))],
        }),
      );

      if (s === 15) {
        lines.push(
          JSON.stringify({
            event: "prediction",
            chunk: 1,
            host_monotonic_ns: t0Ns + s * stepNs,
            accepted: false,
            end_to_end_s: 0.312,
            rtc_method: "prefix",
          }),
        );
      }
    }

    await writeFile(join(epDir, "rollout.jsonl"), `${lines.join("\n")}\n`, "utf8");

    // Second episode with > 1200 steps to verify boundary-preserving downsampling
    const longDir = join(sourceDir, "dagger_261207-180000");
    await mkdir(longDir, { recursive: true });
    const longLines = [];
    for (let s = 0; s < 1500; s += 1) {
      const source = s >= 700 && s <= 704 ? "human" : "policy";
      longLines.push(
        JSON.stringify({
          event: "command",
          step: s,
          host_monotonic_ns: t0Ns + s * 20_000_000,
          action_source: source,
          is_intervention: source === "human",
          follower_measured_sdk: [s * 0.001, 0, 0, 0, 0, 0, 1.2],
          applied_sdk: [s * 0.001, 0, 0, 0, 0, 0, 1.2],
        }),
      );
    }
    await writeFile(join(longDir, "rollout.jsonl"), `${longLines.join("\n")}\n`, "utf8");

    const evalRun = await evalService.createEvalRun(
      {
        name: "FluxVLA Player Test Batch",
        modelId: model.id,
        mode: "dagger",
        sourceDir,
        rollouts: [
          {
            episodeIndex: 0,
            rolloutId: "dagger_261207-171737",
            sourceEpisodeId: "dagger_261207-171737",
            task: "Pick up the strawberry and place it on the green plate.",
            success: true,
            humanSteps: 6,
            totalSteps: 30,
            attributionTags: ["DAgger人工接管"],
          },
          {
            episodeIndex: 1,
            rolloutId: "dagger_261207-180000",
            sourceEpisodeId: "dagger_261207-180000",
            task: "Long horizon episode",
            success: false,
            humanSteps: 5,
            totalSteps: 1500,
          },
        ],
      },
      "admin",
    );

    // 1. Verify full telemetry extraction
    const telemetry = await playerService.getRolloutTelemetry(evalRun.id, "dagger_261207-171737");
    assert.equal(telemetry.evalRunId, evalRun.id);
    assert.equal(telemetry.rolloutId, "dagger_261207-171737");
    assert.equal(telemetry.episodeIndex, 0);
    assert.equal(telemetry.controlHz, 30);
    assert.equal(telemetry.success, true);
    assert.equal(telemetry.humanSteps, 6);
    assert.equal(telemetry.totalSteps, 30);
    assert.deepEqual(telemetry.jointLabels, ["J1", "J2", "J3", "J4", "J5", "J6", "Gripper"]);

    assert.equal(telemetry.steps.length, 30);
    assert.equal(telemetry.steps[0].tSec, 0);
    assert.equal(telemetry.steps[0].measured.length, 7);
    assert.equal(telemetry.steps[0].target.length, 7);
    assert.ok(Math.abs(telemetry.steps[0].trackingErrRad - 0.05) < 1e-5);
    assert.equal(telemetry.steps[12].source, "human");
    assert.equal(telemetry.steps[12].intervention, true);
    assert.equal(telemetry.steps[18].source, "braking");
    assert.equal(telemetry.steps[18].intervention, false);

    // Verify contiguous segments: policy(0..11), human(12..17), braking(18..21), policy(22..29)
    assert.equal(telemetry.segments.length, 4);
    assert.deepEqual(
      telemetry.segments.map((seg) => ({
        source: seg.source,
        startStep: seg.startStep,
        endStep: seg.endStep,
      })),
      [
        { source: "policy", startStep: 0, endStep: 11 },
        { source: "human", startStep: 12, endStep: 17 },
        { source: "braking", startStep: 18, endStep: 21 },
        { source: "policy", startStep: 22, endStep: 29 },
      ],
    );
    const humanSeg = telemetry.segments[1];
    assert.equal(humanSeg.startSec, telemetry.steps[12].tSec);
    assert.equal(humanSeg.endSec, telemetry.steps[17].tSec);
    assert.ok(humanSeg.startSec > 0.39 && humanSeg.startSec < 0.41);
    assert.ok(humanSeg.endSec > 0.56 && humanSeg.endSec < 0.58);

    // Verify predictions latency & accepted flag
    assert.equal(telemetry.predictions.length, 2);
    assert.deepEqual(telemetry.predictions[0], { tSec: 0, latencyMs: 185, accepted: true });
    assert.equal(telemetry.predictions[1].latencyMs, 312);
    assert.equal(telemetry.predictions[1].accepted, false);
    assert.equal(telemetry.predictions[1].tSec, telemetry.steps[15].tSec);

    // Verify both cameras discovered
    assert.equal(telemetry.cameras.length, 2);
    assert.deepEqual(
      telemetry.cameras.map((c) => c.id),
      ["cam_high", "cam_left_wrist"],
    );
    assert.equal(
      telemetry.cameras[0].url,
      `/api/v1/eval-runs/${encodeURIComponent(evalRun.id)}/rollouts/dagger_261207-171737/video/cam_high`,
    );

    // Lookup by episodeIndex string ("0") also works
    const byIdx = await playerService.getRolloutTelemetry(evalRun.id, "0");
    assert.equal(byIdx.rolloutId, "dagger_261207-171737");

    // 2. Verify > 1200 steps downsampling preserves endpoints and exact segment transition steps
    const longTelemetry = await playerService.getRolloutTelemetry(evalRun.id, "dagger_261207-180000");
    assert.equal(longTelemetry.totalSteps, 1500);
    assert.equal(longTelemetry.segments.length, 3);
    assert.ok(longTelemetry.steps.length >= 995 && longTelemetry.steps.length <= 1020);
    const keptStepNumbers = new Set(longTelemetry.steps.map((s) => s.step));
    assert.equal(longTelemetry.steps[0].step, 0);
    assert.equal(longTelemetry.steps.at(-1).step, 1499);
    for (const boundaryStep of [699, 700, 704, 705]) {
      assert.ok(keptStepNumbers.has(boundaryStep), `应保留分段边界步 ${boundaryStep}`);
    }

    // 3. Verify resolveRolloutVideoPath & security boundaries (path traversal + symlink escape)
    const highVideoPath = await playerService.resolveRolloutVideoPath(evalRun.id, "dagger_261207-171737", "cam_high");
    const wristVideoPath = await playerService.resolveRolloutVideoPath(evalRun.id, "dagger_261207-171737", "cam_left_wrist");
    assert.equal(highVideoPath, await realpath(join(epDir, "cam_high", "video.mp4")));
    assert.equal(wristVideoPath, await realpath(join(epDir, "cam_left_wrist", "video.mp4")));

    // Reject ../../etc/passwd traversal in cameraId
    await assert.rejects(
      () => playerService.resolveRolloutVideoPath(evalRun.id, "dagger_261207-171737", "../../etc/passwd"),
      (err) => err instanceof ServiceError && [400, 403].includes(err.status),
    );

    // Reject ../../etc/passwd traversal in rolloutId
    await assert.rejects(
      () => playerService.resolveRolloutVideoPath(evalRun.id, "../../etc/passwd", "cam_high"),
      (err) => err instanceof ServiceError && [400, 403, 404].includes(err.status),
    );

    // Reject symlink file escaping outside sourceDir with 403
    const outsideSecret = join(root, "outside-secret.mp4");
    await writeFile(outsideSecret, fakeMp4);
    await mkdir(join(epDir, "cam_escape"), { recursive: true });
    await symlink(outsideSecret, join(epDir, "cam_escape", "video.mp4"));

    await assert.rejects(
      () => playerService.resolveRolloutVideoPath(evalRun.id, "dagger_261207-171737", "cam_escape"),
      (err) => err instanceof ServiceError && err.status === 403,
    );

    // Escaping symlink camera must not be listed in discovered cameras
    const refreshedTelemetry = await playerService.getRolloutTelemetry(evalRun.id, "dagger_261207-171737");
    assert.deepEqual(
      refreshedTelemetry.cameras.map((c) => c.id),
      ["cam_high", "cam_left_wrist"],
    );

    // Reject symlink directory escaping outside sourceDir with 403
    const outsideDir = join(root, "outside-cam-dir");
    await mkdir(outsideDir, { recursive: true });
    await symlink(outsideDir, join(epDir, "cam_dir_escape"));
    await assert.rejects(
      () => playerService.resolveRolloutVideoPath(evalRun.id, "dagger_261207-171737", "cam_dir_escape"),
      (err) => err instanceof ServiceError && err.status === 403,
    );

    // Missing camera throws 404
    await assert.rejects(
      () => playerService.resolveRolloutVideoPath(evalRun.id, "dagger_261207-171737", "cam_nonexistent"),
      (err) => err instanceof ServiceError && err.status === 404,
    );

    // 4. Verify UI component open/render/close contract in pure ESM
    assert.equal(renderRolloutSyncPlayerModal({ canManage: true }), "");
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: telemetry }),
    });
    try {
      let renderCalls = 0;
      await openRolloutSyncPlayer(evalRun.id, "dagger_261207-171737", {
        renderAndBind: () => {
          renderCalls += 1;
        },
      });
      assert.equal(renderCalls, 2);
      assert.equal(getRolloutPlayerState().open, true);

      const html = renderRolloutSyncPlayerModal({ canManage: true });
      assert.ok(html.includes("dagger_261207-171737"));
      assert.ok(html.includes("协同成功"));
      assert.ok(html.includes("全局相机 cam_high"));
      assert.ok(html.includes("手腕相机 cam_left_wrist"));
      assert.ok(!/<video[^>]*\bcontrols\b/i.test(html), "video 标签不应包含原生 controls 属性");
      assert.ok(html.includes("全部 7 轴"));
      assert.ok(html.includes("Gripper"));
      assert.ok(html.includes("data-rp-canvas"));
      assert.ok(html.includes("data-rp-scrubber"));
      assert.ok(html.includes("标为成功"));
      assert.ok(html.includes("归因标注"));

      closeRolloutSyncPlayer();
      assert.equal(getRolloutPlayerState().open, false);
      assert.equal(renderRolloutSyncPlayerModal({ canManage: true }), "");
    } finally {
      globalThis.fetch = prevFetch;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("RolloutPlayerService 支持单条根目录 rollout.jsonl 与通用 video/episode<idx>.mp4 回退解析", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-rollout-generic-"));
  const { model, evalService, playerService } = await createTestServices(root);

  try {
    const genericDir = join(root, "sim_run");
    await mkdir(join(genericDir, "video"), { recursive: true });
    const fakeMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
    await writeFile(join(genericDir, "video", "episode0.mp4"), fakeMp4);

    const evalRun = await evalService.createEvalRun(
      {
        name: "Generic Sim Batch",
        modelId: model.id,
        mode: "sim",
        sourceDir: genericDir,
        rollouts: [
          {
            episodeIndex: 0,
            rolloutId: "RO-0000",
            task: "Sim pick block",
            success: true,
            humanSteps: 0,
            totalSteps: 25,
            parameters: { fps: 25 },
          },
        ],
      },
      "admin",
    );

    const tel = await playerService.getRolloutTelemetry(evalRun.id, "RO-0000");
    assert.equal(tel.controlHz, 25);
    assert.equal(tel.durationSec, 1);
    assert.equal(tel.cameras.length, 1);
    assert.equal(tel.cameras[0].id, "main");
    const resolvedMp4 = await playerService.resolveRolloutVideoPath(evalRun.id, "RO-0000", "main");
    assert.equal(resolvedMp4, await realpath(join(genericDir, "video", "episode0.mp4")));

    await assert.rejects(
      () => playerService.getRolloutTelemetry(evalRun.id, "RO-MISSING"),
      (err) => err instanceof ServiceError && err.status === 404 && err.code === "ROLLOUT_NOT_FOUND",
    );

    // Single-episode sourceDir containing rollout.jsonl directly at root
    const singleEpDir = join(root, "single_ep_dir");
    await mkdir(join(singleEpDir, "cam_high"), { recursive: true });
    await writeFile(join(singleEpDir, "cam_high", "video.mp4"), fakeMp4);
    await writeFile(
      join(singleEpDir, "rollout.jsonl"),
      `${[0, 1, 2].map((s) => JSON.stringify({
        event: "command",
        step: s,
        action_source: s === 1 ? "hold" : "policy",
        measured_sdk: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 1.0],
        sent_sdk: [0.12, 0.2, 0.3, 0.4, 0.5, 0.6, 1.0],
      })).join("\n")}\n`,
      "utf8",
    );
    const singleEval = await evalService.createEvalRun(
      {
        name: "Single Episode Root Dir",
        modelId: model.id,
        mode: "real",
        sourceDir: singleEpDir,
        rollouts: [{ episodeIndex: 0, rolloutId: "single_ep_dir", success: null, totalSteps: 3 }],
      },
      "admin",
    );
    const singleTel = await playerService.getRolloutTelemetry(singleEval.id, "single_ep_dir");
    assert.equal(singleTel.steps.length, 3);
    assert.equal(singleTel.segments.length, 3);
    assert.equal(singleTel.segments[1].source, "hold");
    assert.equal(singleTel.cameras[0].id, "cam_high");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
