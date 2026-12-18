import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createHTStation } from "../apps/api/src/server.mjs";

const execFileAsync = promisify(execFile);

const findEvalPython = async () => {
  const candidates = [
    process.env.HTSTATION_LEROBOT_PYTHON,
    process.env.HTSTATION_ROBOTWIN_PYTHON,
    "/home/sunteng/.conda/envs/panthera-lerobot-v061/bin/python",
    "python3",
  ].filter(Boolean);
  for (const py of candidates) {
    try {
      await execFileAsync(py, ["-c", "import numpy, cv2, PIL"], { timeout: 5000 });
      return py;
    } catch {
      // try next
    }
  }
  return null;
};

const loginAsAdmin = async (port) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "htstation-admin" }),
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get("set-cookie").split(";")[0];
  return { cookie };
};

test("Track C 评测分析生成 7 阶段漏斗、多维切片、动作质量与 6 帧对比墙，并打通归因标注与 DAgger 数据回流闭环", async (t) => {
  const python = await findEvalPython();
  if (!python) {
    t.skip("当前环境缺少 numpy/cv2/PIL，跳过 Track C 评测分析测试");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "htstation-eval-trackc-"));
  const prevPy = process.env.HTSTATION_LEROBOT_PYTHON;
  process.env.HTSTATION_LEROBOT_PYTHON = python;
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: root, recoverInterrupted: false });
  try {
    const rolloutDir = join(root, "rollouts", "run01");
    const daggerDir = join(root, "dagger_data", "batch01");
    await mkdir(join(daggerDir, "data"), { recursive: true });
    await mkdir(join(daggerDir, "meta"), { recursive: true });
    await writeFile(join(daggerDir, "meta", "episodes.jsonl"), `${JSON.stringify({ episode_index: 0, tasks: ["pick strawberry"], length: 120 })}\n`);
    await writeFile(join(daggerDir, "data", "episode_000000.parquet"), "stub");

    const buildRollouts = `
import json, shutil, subprocess, sys
import numpy as np
from pathlib import Path

out = Path(sys.argv[1])
(out / "video").mkdir(parents=True, exist_ok=True)
(out / "parameters.json").write_text(json.dumps({"checkpoint_step": 20000, "control_mode": "mit"}), encoding="utf-8")

# Create a 30-frame synthetic video for episode 0
ffmpeg = shutil.which("ffmpeg")
if ffmpeg:
    proc = subprocess.Popen([
        ffmpeg, "-y", "-f", "rawvideo", "-vcodec", "rawvideo", "-pix_fmt", "rgb24",
        "-s", "160x120", "-r", "30", "-i", "-", "-an", "-vcodec", "libx264", "-pix_fmt", "yuv420p",
        str(out / "video" / "episode0.mp4")
    ], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for f in range(30):
        frame = np.zeros((120, 160, 3), dtype=np.uint8)
        frame[:, :, 0] = 50 + f * 5
        frame[20:100, 30:130, 1] = 160
        proc.stdin.write(frame.tobytes())
    proc.stdin.close()
    assert proc.wait() == 0

# 3 rollouts:
# ro0: autonomous success (human_steps=0, strawberry/green, peakLift=0.11m)
# ro1: DAgger assisted success (human_steps=45, strawberry/red, peakLift=0.09m)
# ro2: failure at no_lift + wrist spin J6 divergence (orange/red, peakLift=0.01m)
rollouts = [
    {
        "episodeIndex": 0,
        "rolloutId": "RO-0000",
        "task": "Pick up the strawberry and place it on the green plate.",
        "success": True,
        "humanSteps": 0,
        "totalSteps": 200,
        "endpointErrorMm": 12.4,
        "parameters": {"object": "strawberry", "plate_color": "green", "direction": "L2R"},
        "funnelFlags": {"lift": True, "transport": True, "in_pad": True, "released": True, "home_at_end": True, "success": True},
        "actionQuality": {"peakLiftM": 0.11, "absJ5P95": 0.42, "absJ6P95": 0.65, "pauseRate": 0.08, "executionErrors": 0},
    },
    {
        "episodeIndex": 1,
        "rolloutId": "RO-0001",
        "task": "Pick up the strawberry and place it on the red plate.",
        "success": True,
        "humanSteps": 45,
        "totalSteps": 220,
        "takeoverSegments": [{"start": 60, "end": 105}],
        "endpointErrorMm": 18.2,
        "parameters": {"object": "strawberry", "plate_color": "red", "direction": "R2L"},
        "funnelFlags": {"lift": True, "transport": True, "in_pad": True, "released": True, "home_at_end": True, "success": True},
        "actionQuality": {"peakLiftM": 0.09, "absJ5P95": 0.55, "absJ6P95": 0.80, "pauseRate": 0.14, "executionErrors": 0},
    },
    {
        "episodeIndex": 2,
        "rolloutId": "RO-0002",
        "task": "Pick up the orange and place it on the red plate.",
        "success": False,
        "humanSteps": 0,
        "totalSteps": 300,
        "endpointErrorMm": 94.0,
        "parameters": {"object": "orange", "plate_color": "red", "direction": "R2L"},
        "funnelFlags": {"lift": False, "transport": False, "in_pad": False, "released": False, "home_at_end": False, "success": False},
        "actionQuality": {"peakLiftM": 0.01, "absJ5P95": 1.48, "absJ6P95": 2.45, "pauseRate": 0.52, "executionErrors": 1},
    },
]
(out / "rollouts.jsonl").write_text("\\n".join(json.dumps(r) for r in rollouts) + "\\n", encoding="utf-8")
`;
    await execFileAsync(python, ["-c", buildRollouts, rolloutDir], { timeout: 15000 });

    const model = await app.modelAuditService.registerModel({
      name: "pi05-eval-20k",
      checkpointPath: join(root, "ckpts", "pi05"),
      lineage: { framework: "fluxvla", baseModel: "pi05_base", checkpointStep: 20000 },
    }, "admin");

    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const { port } = app.server.address();
    const { cookie } = await loginAsAdmin(port);
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    // 1. Trigger async eval analysis job via API
    const runRes = await fetch(`${baseUrl}/eval-runs/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        modelId: model.id,
        sourceDir: rolloutDir,
        mode: "dagger",
        name: "pi05-20k DAgger 复盘",
        stationId: "ST-04",
      }),
    });
    assert.equal(runRes.status, 201);
    const { data: job } = await runRes.json();

    const deadline = Date.now() + 15000;
    let finished = app.service.getJob(job.id);
    while (Date.now() < deadline && !["completed", "failed"].includes(finished.status)) {
      await new Promise((r) => setTimeout(r, 40));
      finished = app.service.getJob(job.id);
    }
    assert.equal(finished.status, "completed", finished.error?.message || "");
    assert.ok(finished.evalRunId);

    // 2. Inspect EvalRun detail: funnel, slices, actionQuality, DAgger summary, 6-frame keyframe wall
    const detailRes = await fetch(`${baseUrl}/eval-runs/${finished.evalRunId}`, { headers: { Cookie: cookie } });
    assert.equal(detailRes.status, 200);
    const { data: evalRun } = await detailRes.json();
    assert.equal(evalRun.rolloutCount, 3);
    assert.ok(Math.abs(evalRun.successRate - 2 / 3) < 1e-4);
    assert.ok(Math.abs(evalRun.zeroInterventionSuccessRate - 1 / 3) < 1e-4);
    assert.equal(evalRun.detail.funnelSummary.noLiftCount, 1);
    assert.equal(evalRun.detail.funnelSummary.dominantDropStage, "lift");
    assert.equal(evalRun.detail.slices.object[0].value, "orange");
    assert.equal(evalRun.detail.slices.object[0].successRate, 0);
    assert.equal(evalRun.detail.actionQualitySummary.executionErrorsTotal, 1);
    assert.equal(evalRun.detail.daggerSummary.takeoverEpisodeCount, 1);

    // Verify 6-frame keyframe JPEG served via artifact endpoint
    const kf0 = evalRun.detail.rollouts[0].keyframes;
    assert.ok(kf0?.t0 && kf0?.end);
    const imgRes = await fetch(`${baseUrl}/eval-runs/${finished.evalRunId}/artifacts/${kf0.t0}`, { headers: { Cookie: cookie } });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get("content-type"), "image/jpeg");
    const jpeg = Buffer.from(await imgRes.arrayBuffer());
    assert.equal(jpeg[0], 0xff);
    assert.equal(jpeg[1], 0xd8);

    // 3. Save human root-cause attribution tag on RO-0002
    const patchRes = await fetch(`${baseUrl}/eval-runs/${finished.evalRunId}/rollouts/RO-0002`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ attributionTags: ["OOD盘色", "腕部J5/J6发散"], notes: "红盘反光导致抓偏" }),
    });
    assert.equal(patchRes.status, 200);
    const { data: patchedRo } = await patchRes.json();
    assert.deepEqual(patchedRo.attributionTags, ["OOD盘色", "腕部J5/J6发散"]);

    // 4. Register DAgger correction dataset closing the feedback loop
    const daggerRes = await fetch(`${baseUrl}/eval-runs/${finished.evalRunId}/dagger-dataset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ datasetDir: daggerDir, name: "红盘 DAgger 补采批次" }),
    });
    assert.equal(daggerRes.status, 201);
    const { data: daggerDs } = await daggerRes.json();
    assert.equal(daggerDs.sourceType, "dagger");
    assert.equal(daggerDs.lineage.parentModelId, model.id);
    assert.equal(daggerDs.lineage.evalRunId, finished.evalRunId);
    const refreshedEval = await app.evalService.getEvalRun(finished.evalRunId);
    assert.equal(refreshedEval.daggerDatasetId, daggerDs.id);
  } finally {
    if (prevPy === undefined) delete process.env.HTSTATION_LEROBOT_PYTHON;
    else process.env.HTSTATION_LEROBOT_PYTHON = prevPy;
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Track C rollout_analyze.py 支持 deployPC 远端 --push-url Reporter Token 上报", async (t) => {
  const python = await findEvalPython();
  if (!python) {
    t.skip("当前环境缺少 numpy/cv2/PIL，跳过 deployPC 远端上报测试");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "htstation-eval-push-"));
  const token = "ht-eval-reporter-token";
  const prevToken = process.env.HTSTATION_REPORTER_TOKEN;
  process.env.HTSTATION_REPORTER_TOKEN = token;
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: root, recoverInterrupted: false });
  try {
    const rolloutDir = join(root, "deploy_pc_rollouts");
    await mkdir(rolloutDir, { recursive: true });
    await writeFile(join(rolloutDir, "rollouts.jsonl"), `${JSON.stringify({
      episodeIndex: 0,
      rolloutId: "RO-REMOTE-0",
      task: "pick apple",
      success: true,
      humanSteps: 0,
      totalSteps: 150,
      parameters: { object: "apple", ood: "false" },
    })}\n`);

    const model = await app.modelAuditService.registerModel({
      name: "pi05-remote-eval",
      checkpointPath: "/remote/pi05",
      lineage: { framework: "openpi", baseModel: "pi05_base" },
    }, "admin");

    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const { port } = app.server.address();
    const script = join(process.cwd(), "apps", "station-agent", "src", "rollout_analyze.py");
    const { stdout } = await execFileAsync(python, [
      script,
      rolloutDir,
      "--model-id", model.id,
      "--mode", "real",
      "--push-url", `http://127.0.0.1:${port}`,
      "--token", token,
    ], { timeout: 15000 });
    const pushed = JSON.parse(stdout.trim());
    assert.equal(pushed.pushed, true);
    assert.equal(pushed.rolloutCount, 1);
    assert.equal(app.evalService.listEvalRuns({ modelId: model.id }).length, 1);
  } finally {
    if (prevToken === undefined) delete process.env.HTSTATION_REPORTER_TOKEN;
    else process.env.HTSTATION_REPORTER_TOKEN = prevToken;
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Track C 原生解析 FluxVLA deployPC 目录（rollout.jsonl/episode_meta/cam_high），支持远端内联 6 帧推送与在线判定重算", async (t) => {
  const python = await findEvalPython();
  if (!python) {
    t.skip("当前环境缺少 numpy/cv2/PIL，跳过 FluxVLA 格式测试");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "htstation-fluxvla-eval-"));
  const token = "ht-fluxvla-token";
  const prevToken = process.env.HTSTATION_REPORTER_TOKEN;
  process.env.HTSTATION_REPORTER_TOKEN = token;
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: root, recoverInterrupted: false });
  try {
    const fluxRunDir = join(root, "pi05-fruit-dagger");
    const ep1 = join(fluxRunDir, "dagger_261207-171737");
    const ep2 = join(fluxRunDir, "rollout_261211-183625");
    await mkdir(join(ep1, "cam_high"), { recursive: true });
    await mkdir(join(ep2, "cam_high"), { recursive: true });

    await execFileAsync(python, [
      "-c",
      `
import cv2, numpy as np, json, pathlib
for ep_dir in [pathlib.Path(${JSON.stringify(ep1)}), pathlib.Path(${JSON.stringify(ep2)})]:
    vp = ep_dir / "cam_high" / "video.mp4"
    writer = cv2.VideoWriter(str(vp), cv2.VideoWriter_fourcc(*"mp4v"), 30.0, (160, 120))
    frames_meta = []
    for f in range(30):
        img = np.full((120, 160, 3), (30, 80 + f * 4, 180), dtype=np.uint8)
        writer.write(img)
        frames_meta.append({"host_monotonic_ns": 1_000_000_000 + f * 33_333_333, "video_frame_index": f})
    writer.release()
    (ep_dir / "cam_high" / "frames.jsonl").write_text("\\n".join(json.dumps(x) for x in frames_meta) + "\\n")
`,
    ], { timeout: 20000 });

    const baseParams = {
      robot: { control_hz: 30, control_mode: "mit_all", gripper_closed: 0.0, gripper_open: 1.6 },
      trajectory: { inference_mode: "async", rtc_method: "prefix", horizon: 50, execute_steps: 15 },
      policy: { model: "PI05FlowMatching", checkpoint: "/mnt/ckpt/fruit_step25000/model.safetensors", denoise_steps: 10 },
    };
    await writeFile(join(ep1, "parameters.json"), JSON.stringify({
      ...baseParams,
      session: { instruction: "Pick up the apple and place it on the green plate." },
      dagger: { enabled: true },
    }));
    await writeFile(join(ep1, "episode_meta.json"), JSON.stringify({
      episode_id: "dagger_261207-171737",
      mode: "dagger",
      instruction: "Pick up the apple and place it on the green plate.",
      checkpoint_dir: "/mnt/ckpt/fruit_step25000/model.safetensors",
      success: true,
      total_steps: 30,
      human_steps: 6,
      segments: [
        { segment_id: 0, source: "policy", start_step: 0, end_step: 11 },
        { segment_id: 1, source: "human", start_step: 12, end_step: 17 },
        { segment_id: 2, source: "policy", start_step: 18, end_step: 29 },
      ],
    }));

    const buildCommands = (withHuman) => {
      const lines = [
        JSON.stringify({ event: "prediction", chunk: 0, accepted: true, end_to_end_s: 0.195, rtc_method: "prefix" }),
      ];
      for (let s = 0; s < 30; s += 1) {
        const g = s < 6 ? 1.55 : (s < 22 ? 0.55 : 1.55);
        const j1 = s < 10 ? 0.0 : (s < 24 ? 0.45 : 0.05);
        const src = withHuman && s >= 12 && s <= 17 ? "human" : "policy";
        lines.push(JSON.stringify({
          event: "command",
          step: s,
          host_monotonic_ns: 1_000_000_000 + s * 33_333_333,
          action_source: src,
          is_intervention: src === "human",
          follower_measured_sdk: [j1, 0.2, 0.3, -0.2, 0.4, 0.7, g],
          applied_sdk: [j1 + 0.05, 0.2, 0.3, -0.2, 0.4, 0.7, g],
        }));
      }
      return `${lines.join("\n")}\n`;
    };
    await writeFile(join(ep1, "rollout.jsonl"), buildCommands(true));

    await writeFile(join(ep2, "parameters.json"), JSON.stringify({
      ...baseParams,
      session: { instruction: "Pick up the stewberry and place it on the white plate." },
      dagger: { enabled: false },
    }));
    await writeFile(join(ep2, "rollout.jsonl"), buildCommands(false));

    const model = await app.modelAuditService.registerModel({
      name: "pi05-fluxvla-real",
      checkpointPath: "/mnt/ckpt/fruit_step25000",
      lineage: { framework: "fluxvla", baseModel: "pi05_base" },
    }, "admin");

    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const { port } = app.server.address();
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;
    const { cookie } = await loginAsAdmin(port);
    const script = join(process.cwd(), "apps", "station-agent", "src", "rollout_analyze.py");

    // Push from simulated deployPC with inline 6-frame JPEGs
    const { stdout } = await execFileAsync(python, [
      script,
      fluxRunDir,
      "--model-id", model.id,
      "--push-url", `http://127.0.0.1:${port}`,
      "--token", token,
    ], { timeout: 25000 });
    const pushed = JSON.parse(stdout.trim());
    assert.equal(pushed.pushed, true);
    assert.equal(pushed.rolloutCount, 2);

    const evalId = pushed.response.data.id;
    const evalRun = await app.evalService.getEvalRun(evalId);
    assert.equal(evalRun.mode, "dagger");
    assert.equal(evalRun.labeledCount, 1);
    assert.equal(evalRun.successRate, 1);
    assert.equal(evalRun.detail.funnelSummary.hasGroundTruthFunnel, false);
    assert.deepEqual(evalRun.detail.funnelSummary.stages, []);
    assert.equal(evalRun.detail.rollouts[0].funnelStage, null);
    assert.ok(evalRun.detail.rollouts[0].actionQuality.keyframeTimesSec?.t0 === 0);
    assert.equal(evalRun.detail.actionQualitySummary.inferenceLatencyP50Ms, 195);
    assert.ok(evalRun.detail.actionQualitySummary.trackingErrorP95Rad >= 0.04);
    // Verify typo normalization stewberry -> strawberry in slices
    const objs = evalRun.detail.slices.target_object.map((r) => r.value).sort();
    assert.deepEqual(objs, ["apple", "strawberry"]);
    // Verify zero subjective heuristic tags were fabricated
    for (const ro of evalRun.detail.rollouts) {
      assert.ok(!(ro.attributionTags || []).some((tag) => tag.includes("抓空") || tag.includes("夹爪空合")));
    }

    // Verify inline keyframes from remote push were materialized to disk & served as JPEG
    const kf0 = evalRun.detail.rollouts[0].keyframes;
    assert.ok(kf0?.t0 && kf0?.grasp && kf0?.release);
    const imgRes = await fetch(`${baseUrl}/eval-runs/${evalId}/artifacts/${kf0.grasp}`, { headers: { Cookie: cookie } });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get("content-type"), "image/jpeg");

    // Verify live labeling of unlabeled episode (rollout_261211-183625) updates objective outcomeBreakdown & slices
    const patchRes = await fetch(`${baseUrl}/eval-runs/${evalId}/rollouts/rollout_261211-183625`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ success: false, attributionTags: ["人工归因:抓偏"] }),
    });
    assert.equal(patchRes.status, 200);
    const updatedRun = await app.evalService.getEvalRun(evalId);
    assert.equal(updatedRun.labeledCount, 2);
    assert.equal(updatedRun.successRate, 0.5);
    assert.equal(updatedRun.detail.funnelSummary.hasGroundTruthFunnel, false);
    assert.equal(updatedRun.detail.funnelSummary.outcomeBreakdown.failedCount, 1);
    assert.equal(updatedRun.detail.funnelSummary.outcomeBreakdown.unlabeledCount, 0);
    assert.equal(updatedRun.detail.slices.target_object.find((r) => r.value === "strawberry").successRate, 0);
  } finally {
    if (prevToken === undefined) delete process.env.HTSTATION_REPORTER_TOKEN;
    else process.env.HTSTATION_REPORTER_TOKEN = prevToken;
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
