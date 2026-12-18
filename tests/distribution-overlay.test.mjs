import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DistributionOverlayService } from "../apps/api/src/distribution-overlay-service.mjs";
import { EvalService } from "../apps/api/src/eval-service.mjs";
import { ModelAuditService } from "../apps/api/src/model-audit-service.mjs";
import { QcService } from "../apps/api/src/qc-service.mjs";
import { createInitialState } from "../apps/api/src/seed.mjs";
import { JsonStore } from "../apps/api/src/store.mjs";

const REFERENCE_STATS_7DOF = {
  min: [-0.6, -0.6, -0.6, -0.6, -0.8, -1.0, 0.0],
  q01: [-0.5, -0.5, -0.5, -0.5, -0.6, -0.8, 0.05],
  mean: [0.0, 0.1, 0.2, -0.1, 0.0, 0.0, 0.8],
  std: [0.2, 0.15, 0.15, 0.15, 0.25, 0.3, 0.45],
  q99: [0.5, 0.5, 0.5, 0.5, 0.6, 0.8, 1.55],
  max: [0.6, 0.6, 0.6, 0.6, 0.8, 1.0, 1.6],
};

const setupServices = async (root) => {
  const store = await new JsonStore(join(root, "state.json"), () => ({
    ...createInitialState(),
    datasets: [],
    episodes: [],
    qcReports: [],
    modelAssets: [],
    modelAudits: [],
    evalRuns: [],
  })).init();
  const qcService = new QcService({ store, dataRoot: root });
  const modelAuditService = new ModelAuditService({ store, dataRoot: root });
  const evalService = new EvalService({ store, dataRoot: root });
  const overlayService = new DistributionOverlayService({
    store,
    evalService,
    qcService,
    dataRoot: root,
  });
  return { store, qcService, modelAuditService, evalService, overlayService };
};

test("Case A: LeRobot 数据集 meta/stats.json (q01/q99) 对比 FluxVLA rollout.jsonl 精确统计单轴与逐条越界步占比 (10/20 = 0.5)", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-ood-case-a-"));
  try {
    const { store, qcService, modelAuditService, evalService, overlayService } = await setupServices(root);

    // 1. Prepare reference LeRobot dataset with meta/stats.json
    const dsRoot = join(root, "datasets", "DS-TRAIN-FRUIT");
    await mkdir(join(dsRoot, "meta"), { recursive: true });
    await writeFile(join(dsRoot, "meta", "stats.json"), JSON.stringify({
      "observation.state": REFERENCE_STATS_7DOF,
      action: REFERENCE_STATS_7DOF,
    }), "utf8");

    await store.transaction((draft) => {
      draft.datasets.push({
        id: "DS-TRAIN-FRUIT",
        name: "Fruit Pick LeRobot v2.1 训练集",
        format: "lerobot-v2.1",
        status: "ready",
        storage: { backend: "local", rootPath: dsRoot },
        createdAt: new Date().toISOString(),
      });
    });

    const model = await modelAuditService.registerModel({
      name: "pi05-fruit-25k",
      checkpointPath: join(root, "ckpts", "pi05-fruit-25k"),
      datasetId: "DS-TRAIN-FRUIT",
      lineage: { framework: "fluxvla", datasetVersionIds: ["DS-TRAIN-FRUIT"] },
    }, "admin");

    // 2. Build FluxVLA rollout.jsonl with 20 command steps:
    //    - Steps 0..9 (10 steps): J1 = 0.10 (inside [-0.5, 0.5])
    //    - Steps 10..14 (5 steps): J1 = -0.75 (below q01 = -0.5)
    //    - Steps 15..19 (5 steps): J1 = 0.85 (above q99 = 0.5)
    //    All other 6 joints stay strictly inside [q01, q99].
    const sourceDir = join(root, "runs", "eval_batch_01");
    const ep1Dir = join(sourceDir, "rollout_261218-100100");
    await mkdir(ep1Dir, { recursive: true });

    const ep1Lines = [
      JSON.stringify({ event: "prediction", chunk: 0, accepted: true, end_to_end_s: 0.18 }),
    ];
    for (let step = 0; step < 20; step += 1) {
      const j1 = step < 10 ? 0.1 : (step < 15 ? -0.75 : 0.85);
      ep1Lines.push(JSON.stringify({
        event: "command",
        step,
        action_source: "policy",
        follower_measured_sdk: [j1, 0.1, 0.2, -0.1, 0.0, 0.1, 0.8],
        applied_sdk: [j1, 0.1, 0.2, -0.1, 0.0, 0.1, 0.8],
      }));
    }
    await writeFile(join(ep1Dir, "rollout.jsonl"), `${ep1Lines.join("\n")}\n`, "utf8");

    const evalRun = await evalService.createEvalRun({
      name: "Fruit Real Eval Batch 01",
      modelId: model.id,
      mode: "real",
      sourceDir,
      rollouts: [
        {
          episodeIndex: 0,
          rolloutId: "rollout_261218-100100",
          sourceEpisodeId: "rollout_261218-100100",
          task: "Pick up the apple and place it on the green plate.",
          success: false,
          humanSteps: 0,
          totalSteps: 20,
        },
      ],
    }, "admin");

    const overlay = await overlayService.computeOverlay(evalRun.id, { datasetId: "DS-TRAIN-FRUIT" });
    assert.equal(overlay.evalRunId, evalRun.id);
    assert.equal(overlay.available, true);
    assert.equal(overlay.envelopeType, "q01_q99");
    assert.equal(overlay.referenceSource.kind, "dataset");
    assert.equal(overlay.referenceSource.datasetId, "DS-TRAIN-FRUIT");
    assert.equal(overlay.totalEvalSteps, 20);
    assert.equal(overlay.overallOutOfEnvelopeRate, 0.5);
    assert.equal(overlay.candidateDatasets.length, 1);
    assert.equal(overlay.joints.length, 7);
    assert.deepEqual(overlay.joints.map((j) => j.name), ["J1", "J2", "J3", "J4", "J5", "J6", "Gripper"]);

    // Verify J1 exact step counts & quantiles
    const j1 = overlay.joints[0];
    assert.equal(j1.reference.low, -0.5);
    assert.equal(j1.reference.high, 0.5);
    assert.equal(j1.reference.min, -0.6);
    assert.equal(j1.reference.max, 0.6);
    assert.equal(j1.eval.totalSteps, 20);
    assert.equal(j1.eval.belowLowSteps, 5);
    assert.equal(j1.eval.aboveHighSteps, 5);
    assert.equal(j1.eval.outOfEnvelopeSteps, 10);
    assert.equal(j1.eval.outOfEnvelopeRate, 0.5);
    assert.equal(j1.eval.min, -0.75);
    assert.equal(j1.eval.max, 0.85);
    assert.equal(j1.eval.median, 0.1);

    // Verify J2..Gripper have 0% out-of-envelope rate
    for (let idx = 1; idx < 7; idx += 1) {
      assert.equal(overlay.joints[idx].eval.outOfEnvelopeSteps, 0);
      assert.equal(overlay.joints[idx].eval.outOfEnvelopeRate, 0);
    }

    // Verify per-rollout summary
    assert.equal(overlay.rollouts.length, 1);
    assert.equal(overlay.rollouts[0].rolloutId, "rollout_261218-100100");
    assert.equal(overlay.rollouts[0].totalSteps, 20);
    assert.equal(overlay.rollouts[0].outOfEnvelopeSteps, 10);
    assert.equal(overlay.rollouts[0].outOfEnvelopeRate, 0.5);
    assert.equal(overlay.rollouts[0].maxExcursionJoint, "J1");
    assert.equal(overlay.rollouts[0].joints[0].outOfEnvelopeRate, 0.5);

    // Verify QC report normStatsAudit.current fallback when dataset has no meta/stats.json on disk
    const qcOnlyDsRoot = join(root, "datasets", "DS-QC-ONLY");
    await mkdir(qcOnlyDsRoot, { recursive: true });
    await store.transaction((draft) => {
      draft.datasets.push({
        id: "DS-QC-ONLY",
        name: "HDF5 质检归档数据集",
        format: "robotwin-hdf5",
        status: "ready",
        storage: { backend: "local", rootPath: qcOnlyDsRoot },
        createdAt: new Date().toISOString(),
      });
    });
    await qcService.createReport({
      datasetId: "DS-QC-ONLY",
      domain: "real",
      status: "passed",
      normStatsAudit: {
        current: {
          "observation.state": REFERENCE_STATS_7DOF,
        },
      },
    }, "admin");

    const qcFallbackOverlay = await overlayService.computeOverlay(evalRun.id, { datasetId: "DS-QC-ONLY" });
    assert.equal(qcFallbackOverlay.available, true);
    assert.equal(qcFallbackOverlay.referenceSource.kind, "dataset");
    assert.equal(qcFallbackOverlay.referenceSource.datasetId, "DS-QC-ONLY");
    assert.equal(qcFallbackOverlay.overallOutOfEnvelopeRate, 0.5);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Case B: 未选择数据集时自动回退读取模型 fluxvlaSpec.statistics (dataset_statistics.json)，并按越界率降序排列多条 Rollout", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-ood-case-b-"));
  try {
    const { modelAuditService, evalService, overlayService } = await setupServices(root);

    const ckptDir = join(root, "ckpts", "fluxvla-openpi-30k");
    await mkdir(ckptDir, { recursive: true });
    const statsPath = join(ckptDir, "dataset_statistics.json");
    await writeFile(statsPath, JSON.stringify({
      state: REFERENCE_STATS_7DOF,
      action: REFERENCE_STATS_7DOF,
    }), "utf8");

    const model = await modelAuditService.registerModel({
      name: "fluxvla-openpi-30k",
      executor: "fluxvla",
      checkpointPath: ckptDir,
      fluxvlaSpec: {
        statistics: statsPath,
      },
    }, "admin");

    const sourceDir = join(root, "runs", "multi_rollout_eval");
    const cleanDir = join(sourceDir, "rollout_clean");
    const oodDir = join(sourceDir, "rollout_gripper_ood");
    await mkdir(cleanDir, { recursive: true });
    await mkdir(oodDir, { recursive: true });

    // rollout_clean: 10 steps, all joints inside [q01, q99] (0% excursion)
    const cleanLines = Array.from({ length: 10 }, (_, step) => JSON.stringify({
      event: "command",
      step,
      measured_sdk: [0.0, 0.0, 0.1, -0.1, 0.1, -0.1, 0.9],
    }));
    await writeFile(join(cleanDir, "rollout.jsonl"), `${cleanLines.join("\n")}\n`, "utf8");

    // rollout_gripper_ood: 10 steps, Gripper > 1.55 (q99) on 4 steps (40% excursion)
    const oodLines = Array.from({ length: 10 }, (_, step) => JSON.stringify({
      event: "command",
      step,
      follower_measured_sdk: [0.0, 0.0, 0.1, -0.1, 0.1, -0.1, step < 4 ? 1.72 : 0.9],
    }));
    await writeFile(join(oodDir, "rollout.jsonl"), `${oodLines.join("\n")}\n`, "utf8");

    const evalRun = await evalService.createEvalRun({
      name: "FluxVLA Model Stats Fallback Eval",
      modelId: model.id,
      mode: "real",
      sourceDir,
      rollouts: [
        { episodeIndex: 0, rolloutId: "rollout_clean", task: "pick banana", success: true, totalSteps: 10 },
        { episodeIndex: 1, rolloutId: "rollout_gripper_ood", task: "pick orange", success: false, totalSteps: 10 },
      ],
    }, "admin");

    const overlay = await overlayService.computeOverlay(evalRun.id);
    assert.equal(overlay.available, true);
    assert.equal(overlay.hasModelStatsFile, true);
    assert.equal(overlay.envelopeType, "q01_q99");
    assert.equal(overlay.referenceSource.kind, "model_stats");
    assert.equal(overlay.referenceSource.datasetId, null);
    assert.equal(overlay.referenceSource.path, statsPath);
    assert.equal(overlay.totalEvalSteps, 20);
    assert.equal(overlay.overallOutOfEnvelopeRate, 0.2); // 4 / 20 steps

    // Gripper joint (index 6) has 4 / 20 = 0.2 excursion
    const gripper = overlay.joints[6];
    assert.equal(gripper.name, "Gripper");
    assert.equal(gripper.eval.aboveHighSteps, 4);
    assert.equal(gripper.eval.outOfEnvelopeSteps, 4);
    assert.equal(gripper.eval.outOfEnvelopeRate, 0.2);

    // Rollouts must be sorted descending by outOfEnvelopeRate
    assert.equal(overlay.rollouts.length, 2);
    assert.equal(overlay.rollouts[0].rolloutId, "rollout_gripper_ood");
    assert.equal(overlay.rollouts[0].outOfEnvelopeRate, 0.4);
    assert.equal(overlay.rollouts[0].maxExcursionJoint, "Gripper");
    assert.equal(overlay.rollouts[1].rolloutId, "rollout_clean");
    assert.equal(overlay.rollouts[1].outOfEnvelopeRate, 0);
    assert.equal(overlay.rollouts[1].maxExcursionJoint, null);

    // Also verify unavailable graceful response when model has no stats and no dataset exists
    const bareModel = await modelAuditService.registerModel({
      name: "bare-model-no-stats",
      checkpointPath: "/remote/no-local-stats",
    }, "admin");
    const bareEval = await evalService.createEvalRun({
      name: "Bare Eval",
      modelId: bareModel.id,
      mode: "real",
      sourceDir,
      rollouts: [{ episodeIndex: 0, rolloutId: "rollout_clean", totalSteps: 10 }],
    }, "admin");
    const unavailable = await overlayService.computeOverlay(bareEval.id);
    assert.equal(unavailable.available, false);
    assert.equal(unavailable.referenceSource, null);
    assert.deepEqual(unavailable.joints, []);
    assert.deepEqual(unavailable.rollouts, []);
    assert.ok(unavailable.reason.includes("未找到可用的参照训练集统计量"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Case C: 支持 OpenPI norm_stats.json / min_max 包络 / 单条目录与 ro.states 回退，且前端 distribution-overlay-panel 纯客观渲染双色带与缓存失效", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-ood-case-c-"));
  const originalFetch = globalThis.fetch;
  try {
    const { store, modelAuditService, evalService, overlayService } = await setupServices(root);

    // 1. Model with OpenPI norm_stats.json (only q01/q99/mean/std, no min/max) AND a dataset with min_max only
    const normStatsPath = join(root, "openpi_norm_stats.json");
    await writeFile(normStatsPath, JSON.stringify({
      norm_stats: {
        state: {
          q01: [-0.5, -0.5, -0.5, -0.5, -0.6, -0.8, 0.05],
          q99: [0.5, 0.5, 0.5, 0.5, 0.6, 0.8, 1.55],
          mean: [0.0, 0.1, 0.2, -0.1, 0.0, 0.0, 0.8],
          std: [0.2, 0.15, 0.15, 0.15, 0.25, 0.3, 0.45],
        },
      },
    }), "utf8");

    const minMaxDsRoot = join(root, "datasets", "DS-MINMAX");
    await mkdir(join(minMaxDsRoot, "meta"), { recursive: true });
    await writeFile(join(minMaxDsRoot, "meta", "stats.json"), JSON.stringify({
      "observation.state": {
        min: [-0.4, -0.5, -0.5, -0.5, -0.6, -0.8, 0.0],
        max: [0.4, 0.5, 0.5, 0.5, 0.6, 0.8, 1.6],
      },
    }), "utf8");

    await store.transaction((draft) => {
      draft.datasets.push({
        id: "DS-MINMAX",
        name: "MinMax 参照集",
        format: "lerobot-v3",
        status: "ready",
        storage: { backend: "local", rootPath: minMaxDsRoot },
        createdAt: new Date().toISOString(),
      });
    });

    const model = await modelAuditService.registerModel({
      name: "openpi-norm-model",
      checkpointPath: "/remote/openpi-ckpt",
      datasetId: "DS-MINMAX",
      lineage: { framework: "openpi", normStatsPath },
    }, "admin");

    // Single-episode sourceDir containing rollout.jsonl directly at root
    const singleEpDir = join(root, "single_ep_run");
    await mkdir(singleEpDir, { recursive: true });
    const singleLines = Array.from({ length: 4 }, (_, step) => JSON.stringify({
      event: "command",
      step,
      follower_measured_sdk: [step === 0 ? 0.45 : 0.1, 0.0, 0.0, 0.0, 0.0, 0.0, 0.8],
    }));
    await writeFile(join(singleEpDir, "rollout.jsonl"), `${singleLines.join("\n")}\n`, "utf8");

    const evalRun = await evalService.createEvalRun({
      name: "Single Ep Run",
      modelId: model.id,
      mode: "real",
      sourceDir: singleEpDir,
      rollouts: [{ episodeIndex: 0, rolloutId: "RO-SINGLE", task: "pick cup", success: true, totalSteps: 4 }],
    }, "admin");

    // Default auto resolves model's linked dataset DS-MINMAX (envelopeType = min_max; 0.45 > 0.4 -> 1/4 = 0.25)
    const minMaxOverlay = await overlayService.computeOverlay(evalRun.id);
    assert.equal(minMaxOverlay.envelopeType, "min_max");
    assert.equal(minMaxOverlay.overallOutOfEnvelopeRate, 0.25);
    assert.equal(minMaxOverlay.hasModelStatsFile, true);

    // Explicit __model_stats__ resolves OpenPI norm_stats.json (q01=-0.5, q99=0.5; 0.45 <= 0.5 -> 0/4 = 0)
    const modelStatsOverlay = await overlayService.computeOverlay(evalRun.id, { datasetId: "__model_stats__" });
    assert.equal(modelStatsOverlay.envelopeType, "q01_q99");
    assert.equal(modelStatsOverlay.referenceSource.kind, "model_stats");
    assert.equal(modelStatsOverlay.overallOutOfEnvelopeRate, 0);

    // 2. Test UI component rendering & caching against DistributionOverlayService payload
    const ui = await import("../apps/web/src/components/distribution-overlay-panel.js");
    let fetchCalls = 0;
    let renderCount = 0;
    globalThis.fetch = async (url) => {
      fetchCalls += 1;
      const parsed = new URL(url, "http://127.0.0.1:4173");
      const dsParam = parsed.searchParams.get("datasetId");
      const data = await overlayService.computeOverlay(evalRun.id, { datasetId: dsParam });
      return {
        ok: true,
        status: 200,
        json: async () => ({ data }),
      };
    };

    ui.invalidateDistributionOverlayCache(evalRun.id);
    await ui.ensureDistributionOverlayLoaded(evalRun.id, {
      renderAndBind: () => { renderCount += 1; },
    });
    assert.equal(fetchCalls, 1);
    assert.equal(renderCount, 1);

    // Second call hits cache without re-fetching
    await ui.ensureDistributionOverlayLoaded(evalRun.id);
    assert.equal(fetchCalls, 1);

    const html = ui.renderDistributionOverlayTab({ id: evalRun.id, name: evalRun.name });
    assert.ok(html.includes("data-ood-ref-dataset"));
    assert.ok(html.includes("__model_stats__"));
    assert.ok(html.includes("DS-MINMAX"));
    assert.ok(html.includes("data-ood-focus-rollout"));
    assert.ok(html.includes("qc-joint-row"));
    assert.ok(html.includes("qc-joint-track"));
    assert.ok(html.includes("data-ood-pick-rollout=\"RO-SINGLE\""));
    assert.ok(html.includes("25.0%"));
    for (const forbidden of ["训练数据缺陷", "视觉泛化失败", "动作良好"]) {
      assert.ok(!html.includes(forbidden));
    }

    // Invalidating cache forces fresh fetch
    ui.invalidateDistributionOverlayCache(evalRun.id);
    await ui.ensureDistributionOverlayLoaded(evalRun.id, { datasetId: "__model_stats__" });
    assert.equal(fetchCalls, 2);
    const htmlModelStats = ui.renderDistributionOverlayTab({ id: evalRun.id, name: evalRun.name });
    assert.ok(htmlModelStats.includes("0.0%"));
  } finally {
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  }
});
