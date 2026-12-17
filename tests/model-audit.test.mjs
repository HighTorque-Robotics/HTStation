import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createHTStation } from "../apps/api/src/server.mjs";
import { inspectCheckpointDirectory } from "../apps/api/src/fs-browser.mjs";

const execFileAsync = promisify(execFile);

const findAuditPython = async () => {
  const candidates = [
    process.env.HTSTATION_LEROBOT_PYTHON,
    process.env.HTSTATION_ROBOTWIN_PYTHON,
    "/home/sunteng/.conda/envs/panthera-lerobot-v061/bin/python",
    "python3",
  ].filter(Boolean);
  for (const py of candidates) {
    try {
      await execFileAsync(py, ["-c", "import numpy, torch, safetensors"], { timeout: 5000 });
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

test("Track B Safetensors 权重审计支持 BF16 Weight Diff、SigLIP 冻结门控、NaN 拦截与 norm_stats 一致性核对", async (t) => {
  const python = await findAuditPython();
  if (!python) {
    t.skip("当前环境缺少 torch/safetensors，跳过 Track B 权重审计测试");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "htstation-model-audit-st-"));
  const prevPy = process.env.HTSTATION_LEROBOT_PYTHON;
  process.env.HTSTATION_LEROBOT_PYTHON = python;
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: root, recoverInterrupted: false });
  try {
    const baseDir = join(root, "ckpts", "pi05_base");
    const goodDir = join(root, "ckpts", "pi05_good_20k");
    const badDir = join(root, "ckpts", "pi05_bad_20k");
    const dsDir = join(root, "datasets", "DS-TRAIN-STATS");
    await mkdir(join(dsDir, "meta"), { recursive: true });
    await writeFile(join(dsDir, "meta", "stats.json"), JSON.stringify({
      "observation.state": { mean: [0.1, 0.2, 0.3], std: [0.5, 0.5, 0.5], q01: [-0.5, -0.4, -0.3], q99: [0.9, 1.0, 1.1] },
      action: { mean: [0.1, 0.2, 0.3], std: [0.5, 0.5, 0.5], q01: [-0.5, -0.4, -0.3], q99: [0.9, 1.0, 1.1] },
    }));

    const buildFixtures = `
import hashlib, json, sys
from pathlib import Path
import torch
from safetensors.torch import save_file

base_dir, good_dir, bad_dir = [Path(p) for p in sys.argv[1:4]]
for d in (base_dir, good_dir, bad_dir):
    d.mkdir(parents=True, exist_ok=True)

torch.manual_seed(0)
siglip = torch.randn((8, 8), dtype=torch.bfloat16)
vlm = torch.randn((8, 8), dtype=torch.bfloat16)
expert = torch.randn((8, 8), dtype=torch.float32)
head = torch.randn((4, 8), dtype=torch.float32)

base_tensors = {
    "model.vision_tower.siglip.weight": siglip,
    "model.language_model.gemma.weight": vlm,
    "model.action_expert.mlp.weight": expert,
    "model.action_out_proj.weight": head,
}
save_file(base_tensors, str(base_dir / "model.safetensors"))

good_tensors = {
    "model.vision_tower.siglip.weight": siglip.clone(),
    "model.language_model.gemma.weight": vlm.clone(),
    "model.action_expert.mlp.weight": expert + 0.15,
    "model.action_out_proj.weight": head + 0.05,
}
good_file = good_dir / "model.safetensors"
save_file(good_tensors, str(good_file))
sha = hashlib.sha256(good_file.read_bytes()).hexdigest()
(good_dir / "SHA256SUMS").write_text(f"{sha}  model.safetensors\\n", encoding="utf-8")
(good_dir / "norm_stats.json").write_text(json.dumps({
    "norm_stats": {
        "state": {"mean": [0.1, 0.2, 0.3], "std": [0.5, 0.5, 0.5], "q01": [-0.5, -0.4, -0.3], "q99": [0.9, 1.0, 1.1]},
        "actions": {"mean": [0.1, 0.2, 0.3], "std": [0.5, 0.5, 0.5], "q01": [-0.5, -0.4, -0.3], "q99": [0.9, 1.0, 1.1]},
    }
}), encoding="utf-8")

bad_head = head.clone()
bad_head[0, 0] = float("nan")
bad_tensors = {
    "model.vision_tower.siglip.weight": siglip + torch.tensor(0.05, dtype=torch.bfloat16),
    "model.language_model.gemma.weight": vlm.clone(),
    "model.action_expert.mlp.weight": expert + 0.15,
    "model.action_out_proj.weight": bad_head,
}
save_file(bad_tensors, str(bad_dir / "model.safetensors"))
(bad_dir / "norm_stats.json").write_text(json.dumps({
    "norm_stats": {
        "state": {"mean": [0.9, 0.2, 0.3], "std": [0.5, 0.5, 0.5]},
        "actions": {"mean": [0.1, 0.2, 0.3], "std": [0.5, 0.5, 0.5]},
    }
}), encoding="utf-8")
`;
    await execFileAsync(python, ["-c", buildFixtures, baseDir, goodDir, badDir], { timeout: 15000 });

    await app.store.transaction((draft) => {
      draft.datasets.push({
        id: "DS-TRAIN-STATS",
        name: "训练参照集",
        format: "lerobot-v2.1",
        status: "ready",
        storage: { backend: "local", rootPath: dsDir },
        manifest: { format: "lerobot-v2.1", files: [{ path: "meta/stats.json", sizeBytes: 256 }] },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      return null;
    });

    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const { port } = app.server.address();
    const { cookie } = await loginAsAdmin(port);
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    // 1. Register GOOD model & run async audit job via API
    const regGood = await fetch(`${baseUrl}/models`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        name: "pi05-good-20k",
        checkpointPath: goodDir,
        datasetId: "DS-TRAIN-STATS",
        lineage: { framework: "fluxvla", baseModel: "pi05_base", baseModelPath: baseDir, checkpointStep: 20000 },
      }),
    });
    assert.equal(regGood.status, 201);
    const { data: goodModel } = await regGood.json();

    const runGood = await fetch(`${baseUrl}/models/${goodModel.id}/audit-runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ basePath: baseDir, datasetId: "DS-TRAIN-STATS", checkVisionFrozen: true }),
    });
    assert.equal(runGood.status, 201);
    const { data: goodJob } = await runGood.json();

    const deadline = Date.now() + 15000;
    let finishedGood = app.service.getJob(goodJob.id);
    while (Date.now() < deadline && !["completed", "failed"].includes(finishedGood.status)) {
      await new Promise((r) => setTimeout(r, 40));
      finishedGood = app.service.getJob(goodJob.id);
    }
    assert.equal(finishedGood.status, "completed", finishedGood.error?.message || "");
    assert.ok(finishedGood.auditReportId);

    const goodDetailRes = await fetch(`${baseUrl}/model-audits/${finishedGood.auditReportId}`, { headers: { Cookie: cookie } });
    const { data: goodAudit } = await goodDetailRes.json();
    assert.equal(goodAudit.status, "passed");
    assert.equal(goodAudit.frozenViolations, 0);
    assert.equal(goodAudit.detail.exportParity.diffCompared, true);
    assert.equal(goodAudit.detail.exportParity.nanTensorCount, 0);
    assert.equal(goodAudit.detail.exportParity.sha256.checked, 1);
    assert.equal(goodAudit.detail.normStatsConsistency.status, "passed");
    const goodVision = goodAudit.detail.weightDiffVsBase.find((m) => m.module === "vision_encoder");
    const goodExpert = goodAudit.detail.weightDiffVsBase.find((m) => m.module === "action_expert");
    assert.equal(goodVision.maxAbsDiff, 0);
    assert.ok(goodExpert.maxAbsDiff > 0.1);

    // 2. Register BAD model (SigLIP drift + NaN + norm_stats mismatch) -> must FAIL
    const badModel = await app.modelAuditService.registerModel({
      name: "pi05-bad-20k",
      checkpointPath: badDir,
      datasetId: "DS-TRAIN-STATS",
      lineage: { framework: "fluxvla", baseModel: "pi05_base", baseModelPath: baseDir },
    }, "admin");
    const badAuditIndex = await app.modelAuditService.runModelAudit(badModel.id, {
      basePath: baseDir,
      datasetId: "DS-TRAIN-STATS",
      checkVisionFrozen: true,
    }, "admin");
    assert.equal(badAuditIndex.status, "failed");
    assert.equal(badAuditIndex.frozenViolations, 1);
    assert.equal(badAuditIndex.nanTensorCount, 1);
    const badFull = await app.modelAuditService.getAudit(badAuditIndex.id);
    const codes = badFull.detail.alerts.map((a) => a.code);
    assert.ok(codes.includes("FROZEN_LAYER_DRIFT"));
    assert.ok(codes.includes("WEIGHT_NAN_DETECTED"));
    assert.ok(codes.includes("NORM_STATS_DRIFT"));
  } finally {
    if (prevPy === undefined) delete process.env.HTSTATION_LEROBOT_PYTHON;
    else process.env.HTSTATION_LEROBOT_PYTHON = prevPy;
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Track B OpenPI JAX Orbax 目录识别、元数据/norm_stats 体检与远端 CLI --push-url 上报闭环", async (t) => {
  const python = await findAuditPython();
  if (!python) {
    t.skip("当前环境缺少 numpy，跳过 OpenPI Orbax 审计测试");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "htstation-model-audit-openpi-"));
  const reporterToken = "ht-test-reporter-token";
  const prevToken = process.env.HTSTATION_REPORTER_TOKEN;
  process.env.HTSTATION_REPORTER_TOKEN = reporterToken;
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: root, recoverInterrupted: false });
  try {
    const openpiDir = join(root, "checkpoints", "pi05_panthera", "20000");
    await mkdir(join(openpiDir, "params"), { recursive: true });
    await mkdir(join(openpiDir, "assets", "local_panthera"), { recursive: true });
    await writeFile(join(openpiDir, "params", "_METADATA"), JSON.stringify({
      tree_metadata: {
        "('PaliGemma', 'img', 'embedding', 'kernel')": { value_metadata: { shape: [14, 14, 3, 1152], dtype: "bfloat16" } },
        "('PaliGemma', 'llm', 'layers', 'mlp_1', 'linear')": { value_metadata: { shape: [1024, 4096], dtype: "bfloat16" } },
        "('action_in_proj', 'kernel')": { value_metadata: { shape: [14, 1024], dtype: "float32" } },
      },
    }));
    await writeFile(join(openpiDir, "assets", "local_panthera", "norm_stats.json"), JSON.stringify({
      norm_stats: {
        state: { mean: [0.0, 0.1, 0.2], std: [0.4, 0.5, 0.6], q01: [-1.0, -0.9, -0.8], q99: [1.0, 1.1, 1.2] },
        actions: { mean: [0.0, 0.1, 0.2], std: [0.4, 0.5, 0.6], q01: [-1.0, -0.9, -0.8], q99: [1.0, 1.1, 1.2] },
      },
    }));

    // 1. Directory browser recognizes OpenPI JAX checkpoint & nested norm_stats.json
    const meta = await inspectCheckpointDirectory(openpiDir);
    assert.equal(meta.detected, true);
    assert.equal(meta.suggestedFramework, "openpi");
    assert.equal(meta.suggestedStep, 20000);
    assert.ok(meta.normStatsPath?.endsWith("assets/local_panthera/norm_stats.json"));

    // 2. Register model and push audit report via weight_audit.py --push-url + Reporter Token
    const model = await app.modelAuditService.registerModel({
      name: "pi05-panthera-20000",
      checkpointPath: openpiDir,
      lineage: { framework: "openpi", baseModel: "pi05_base", checkpointStep: 20000 },
    }, "admin");

    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const { port } = app.server.address();
    const script = join(process.cwd(), "apps", "station-agent", "src", "weight_audit.py");
    const { stdout } = await execFileAsync(python, [
      script,
      openpiDir,
      "--model-id", model.id,
      "--push-url", `http://127.0.0.1:${port}`,
      "--token", reporterToken,
    ], { timeout: 15000 });
    const pushed = JSON.parse(stdout.trim());
    assert.equal(pushed.pushed, true);
    const auditId = pushed.response?.data?.id;
    assert.ok(auditId);

    const full = await app.modelAuditService.getAudit(auditId);
    assert.equal(full.checkpointFormat, "openpi-jax-orbax");
    assert.equal(full.detail.exportParity.tensorCount, 3);
    assert.equal(full.detail.normStatsConsistency.found, true);
    assert.equal(full.detail.normStatsConsistency.status, "passed");
    const mods = new Set(full.detail.weightDiffVsBase.map((m) => m.module));
    assert.ok(mods.has("vision_encoder"));
    assert.ok(mods.has("action_expert"));
    assert.ok(mods.has("heads_projections"));
  } finally {
    if (prevToken === undefined) delete process.env.HTSTATION_REPORTER_TOKEN;
    else process.env.HTSTATION_REPORTER_TOKEN = prevToken;
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
