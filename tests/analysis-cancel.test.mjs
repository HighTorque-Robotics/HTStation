import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createHTStation } from "../apps/api/src/server.mjs";
import { state } from "../apps/web/src/state.js";
import { renderAssetManagementPage } from "../apps/web/src/views/dataset-qc.js";
import { renderOverviewPage } from "../apps/web/src/views/fleet.js";
import { renderModelsAuditPage } from "../apps/web/src/views/models-audit.js";

const execFileAsync = promisify(execFile);

const waitUntil = async (predicate, { timeoutMs = 6000, intervalMs = 20, message = "等待条件超时" } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(message);
};

const isPidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    return true;
  }
};

const loginAsAdmin = async (port) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "htstation-admin" }),
  });
  assert.equal(res.status, 200);
  return res.headers.get("set-cookie").split(";")[0];
};

const findPython3 = async () => {
  const candidates = [
    process.env.HTSTATION_LEROBOT_PYTHON,
    process.env.HTSTATION_ROBOTWIN_PYTHON,
    "/home/sunteng/.conda/envs/panthera-lerobot-v061/bin/python",
    "python3",
  ].filter(Boolean);
  for (const py of candidates) {
    try {
      await execFileAsync(py, ["-c", "import sys"], { timeout: 5000 });
      return py;
    } catch {
      // try next
    }
  }
  return null;
};

test("后台分析任务（dataset.qc / model.audit / eval.analysis）支持运行中 POST /api/v1/jobs/:id/stop 终止 Python 子进程并保持 cancelled 状态", async (t) => {
  const realPython = await findPython3();
  if (!realPython) {
    t.skip("当前环境未找到可用 Python3");
    return;
  }

  const root = await mkdtemp(join(tmpdir(), "htstation-analysis-cancel-"));
  const dataRoot = join(root, "data");
  const dsRoot = join(dataRoot, "datasets", "DS-CANCEL-01");
  const ckptDir = join(root, "ckpt");
  const rolloutDir = join(root, "rollouts");
  const pidDir = join(root, "pids");
  await mkdir(dsRoot, { recursive: true });
  await mkdir(ckptDir, { recursive: true });
  await mkdir(rolloutDir, { recursive: true });
  await mkdir(pidDir, { recursive: true });
  await writeFile(join(ckptDir, "model.safetensors"), "stub");

  const slowWrapper = join(root, "slow-python-wrapper.py");
  await writeFile(slowWrapper, `#!${realPython}
import json, os, signal, sys, time
from pathlib import Path

mode = os.environ.get("TEST_CANCEL_SIGNAL_MODE", "normal")
if mode == "ignore_sigterm":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)

pid_file = os.environ.get("TEST_ANALYSIS_PID_FILE")
if pid_file:
    Path(pid_file).write_text(str(os.getpid()), encoding="utf-8")

# Touch partial file inside --artifacts-dir if provided to verify cleanup
if "--artifacts-dir" in sys.argv:
    idx = sys.argv.index("--artifacts-dir")
    if idx + 1 < len(sys.argv):
        art = Path(sys.argv[idx + 1])
        art.mkdir(parents=True, exist_ok=True)
        (art / "partial.tmp").write_text("in-flight", encoding="utf-8")

sys.stderr.write(json.dumps({"type": "progress", "completed": 1, "total": 10}) + "\\n")
sys.stderr.flush()

for _ in range(600):
    time.sleep(0.05)
`, "utf8");
  await chmod(slowWrapper, 0o755);

  const prevLerobotPy = process.env.HTSTATION_LEROBOT_PYTHON;
  const prevPidFile = process.env.TEST_ANALYSIS_PID_FILE;
  const prevSigMode = process.env.TEST_CANCEL_SIGNAL_MODE;
  process.env.HTSTATION_LEROBOT_PYTHON = slowWrapper;

  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot, recoverInterrupted: false });
  app.qcService.python = slowWrapper;
  app.modelAuditService.python = slowWrapper;
  app.evalService.python = slowWrapper;

  try {
    await app.store.transaction((draft) => {
      draft.datasets.push({
        id: "DS-CANCEL-01",
        name: "质检取消测试数据集",
        format: "robotwin-hdf5",
        provider: "robotwin",
        status: "ready",
        episodeCount: 10,
        storage: { backend: "local", rootPath: dsRoot },
        manifest: { format: "robotwin-hdf5", files: [] },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      return null;
    });

    const model = await app.modelAuditService.registerModel({
      name: "pi05-cancel-test",
      checkpointPath: ckptDir,
      lineage: { framework: "fluxvla", baseModel: "pi05_base" },
    }, "admin");

    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const { port } = app.server.address();
    const cookie = await loginAsAdmin(port);
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    const scenarios = [
      {
        label: "dataset.qc (SIGTERM)",
        kind: "dataset.qc",
        signalMode: "normal",
        reportSubdir: "qc-reports",
        start: () => fetch(`${baseUrl}/datasets/DS-CANCEL-01/qc-runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ actionHorizon: 30 }),
        }),
      },
      {
        label: "model.audit (SIGTERM)",
        kind: "model.audit",
        signalMode: "normal",
        reportSubdir: "model-audits",
        start: () => fetch(`${baseUrl}/models/${model.id}/audit-runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ checkVisionFrozen: false }),
        }),
      },
      {
        label: "eval.analysis (SIGKILL fallback when SIGTERM ignored)",
        kind: "eval.analysis",
        signalMode: "ignore_sigterm",
        reportSubdir: "eval-runs",
        start: () => fetch(`${baseUrl}/eval-runs/analyze`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ modelId: model.id, sourceDir: rolloutDir, mode: "real" }),
        }),
      },
    ];

    for (const [index, scenario] of scenarios.entries()) {
      const pidFile = join(pidDir, `child-${index}.pid`);
      process.env.TEST_ANALYSIS_PID_FILE = pidFile;
      process.env.TEST_CANCEL_SIGNAL_MODE = scenario.signalMode;

      const startRes = await scenario.start();
      assert.ok([201, 202].includes(startRes.status), `${scenario.label}: unexpected status ${startRes.status}`);
      const { data: createdJob } = await startRes.json();
      assert.equal(createdJob.kind, scenario.kind);

      const childPid = await waitUntil(async () => {
        const raw = await readFile(pidFile, "utf8").catch(() => "");
        const pid = Number(raw.trim());
        const current = app.service.getJob(createdJob.id);
        return Number.isInteger(pid) && pid > 0 && current.status === "running" ? pid : null;
      }, { message: `${scenario.label}: 子进程未在预期时间内启动` });
      assert.equal(isPidAlive(childPid), true);
      assert.equal(app.service.localJobControllers.has(createdJob.id), true);

      const stopRes = await fetch(`${baseUrl}/jobs/${createdJob.id}/stop`, {
        method: "POST",
        headers: { Cookie: cookie },
      });
      assert.equal(stopRes.status, 202);
      const { data: stoppedJob } = await stopRes.json();
      assert.equal(stoppedJob.status, "cancelled");
      assert.equal(app.service.localJobControllers.has(createdJob.id), false);

      await waitUntil(() => !isPidAlive(childPid), {
        timeoutMs: 4000,
        message: `${scenario.label}: 子进程 PID ${childPid} 未被终止`,
      });

      // Allow async job runner catch/finally & reportDir rm() to settle and verify status never flips to failed
      const reportsDir = join(dataRoot, "reports", scenario.reportSubdir);
      await waitUntil(async () => {
        const entries = await readdir(reportsDir).catch(() => []);
        return entries.length === 0;
      }, { timeoutMs: 3000, message: `${scenario.label}: 部分报告目录未被清理` });

      await new Promise((resolve) => setTimeout(resolve, 40));
      const finalJob = app.service.getJob(createdJob.id);
      assert.equal(finalJob.status, "cancelled");
      assert.equal(finalJob.error, null);
      const events = app.service.listJobEvents(createdJob.id);
      assert.ok(events.some((evt) => evt.type === "job.cancelled" && evt.message === "用户已取消后台分析任务"));
    }

    // Dataset status must remain untouched ("ready") after cancelling dataset.qc
    assert.equal(app.service.listDatasets().find((d) => d.id === "DS-CANCEL-01")?.status, "ready");

    // Pre-aborted AbortSignal rejects immediately without spawning and cleans up reportDir
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => app.qcService.runDatasetQc("DS-CANCEL-01", { signal: preAborted.signal }),
      (err) => err?.aborted === true && err?.code === "JOB_ABORTED",
    );
    const leftoverQcDirs = await readdir(join(dataRoot, "reports", "qc-reports")).catch(() => []);
    assert.equal(leftoverQcDirs.length, 0);
  } finally {
    if (prevLerobotPy === undefined) delete process.env.HTSTATION_LEROBOT_PYTHON;
    else process.env.HTSTATION_LEROBOT_PYTHON = prevLerobotPy;
    if (prevPidFile === undefined) delete process.env.TEST_ANALYSIS_PID_FILE;
    else process.env.TEST_ANALYSIS_PID_FILE = prevPidFile;
    if (prevSigMode === undefined) delete process.env.TEST_CANCEL_SIGNAL_MODE;
    else process.env.TEST_CANCEL_SIGNAL_MODE = prevSigMode;
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("POST /api/v1/eval-runs/analyze 传入 deploymentJobId 时自动将部署任务的 effectiveConfig (profilePath / profileSha256) 关联到 EvalRun", async (t) => {
  const python = await findPython3();
  if (!python) {
    t.skip("当前环境未找到可用 Python3");
    return;
  }

  const root = await mkdtemp(join(tmpdir(), "htstation-eval-deploy-link-"));
  const dataRoot = join(root, "data");
  const rolloutDir = join(root, "rollouts", "batch-link");
  await mkdir(rolloutDir, { recursive: true });
  await writeFile(join(rolloutDir, "rollouts.jsonl"), [
    JSON.stringify({
      episodeIndex: 0,
      rolloutId: "RO-LINK-0",
      task: "Pick up the apple and place it on the green plate.",
      success: true,
      humanSteps: 0,
      totalSteps: 120,
      parameters: { object: "apple" },
    }),
    JSON.stringify({
      episodeIndex: 1,
      rolloutId: "RO-LINK-1",
      task: "Pick up the orange and place it on the red plate.",
      success: false,
      humanSteps: 12,
      totalSteps: 150,
      parameters: { object: "orange" },
    }),
  ].join("\n") + "\n", "utf8");

  const prevPy = process.env.HTSTATION_LEROBOT_PYTHON;
  process.env.HTSTATION_LEROBOT_PYTHON = python;
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot, recoverInterrupted: false });

  try {
    const model = await app.modelAuditService.registerModel({
      name: "pi05-linked-eval",
      checkpointPath: join(root, "ckpts", "pi05"),
      lineage: { framework: "fluxvla", baseModel: "pi05_base", checkpointStep: 15000 },
    }, "admin");

    const effectiveConfig = {
      capturedAt: "2026-12-18T10:00:00.000Z",
      profilePath: "deploy/configs/openpi_panthera_15000_async_kernel.yaml",
      profileSha256: "a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0",
      serveMode: "remote_tcp",
      policyEndpoint: "tcp://127.0.0.1:15550",
      device: "cuda:0",
      checkpointPath: model.checkpointPath,
      resolvedCameras: { head: "CAM-HEAD-01", wrist: "CAM-WRIST-01" },
      configOverrides: { "policy.kernel_backend": "fp8" },
      sections: { policy: { model: "PI05FlowMatchingRTCInference", kernel_backend: "fp8" } },
    };

    const deploymentJobId = "DEP-261218-LINK01";
    await app.store.transaction((draft) => {
      draft.jobs.push({
        id: deploymentJobId,
        kind: "model.deployment",
        stationId: "ST-01",
        name: "pi05 真机推理会话",
        requestedBy: "admin",
        status: "completed",
        progress: { completed: 2, target: 2, percent: 100 },
        spec: {
          modelId: model.id,
          executor: "fluxvla",
          effectiveConfig,
        },
        createdAt: "2026-12-18T10:00:00.000Z",
        updatedAt: "2026-12-18T10:05:00.000Z",
        startedAt: "2026-12-18T10:00:01.000Z",
        endedAt: "2026-12-18T10:05:00.000Z",
        error: null,
      });
      return null;
    });

    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const { port } = app.server.address();
    const cookie = await loginAsAdmin(port);
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    const analyzeRes = await fetch(`${baseUrl}/eval-runs/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        modelId: model.id,
        sourceDir: rolloutDir,
        mode: "dagger",
        name: "关联部署配置评测分析",
        deploymentJobId,
      }),
    });
    assert.equal(analyzeRes.status, 201);
    const { data: analyzeJob } = await analyzeRes.json();
    assert.equal(analyzeJob.spec.deploymentJobId, deploymentJobId);

    const finishedJob = await waitUntil(() => {
      const current = app.service.getJob(analyzeJob.id);
      return ["completed", "failed"].includes(current.status) ? current : null;
    }, { timeoutMs: 15000, message: "评测分析任务未在预期时间内完成" });
    assert.equal(finishedJob.status, "completed", finishedJob.error?.message || "");
    assert.ok(finishedJob.evalRunId);

    const detailRes = await fetch(`${baseUrl}/eval-runs/${finishedJob.evalRunId}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(detailRes.status, 200);
    const { data: evalRun } = await detailRes.json();

    assert.equal(evalRun.parameters.deploymentJobId, deploymentJobId);
    assert.equal(evalRun.parameters.profilePath, effectiveConfig.profilePath);
    assert.equal(evalRun.parameters.profileSha256, effectiveConfig.profileSha256);
    assert.deepEqual(evalRun.detail.effectiveConfig, effectiveConfig);
  } finally {
    if (prevPy === undefined) delete process.env.HTSTATION_LEROBOT_PYTHON;
    else process.env.HTSTATION_LEROBOT_PYTHON = prevPy;
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("前端视图渲染支持质检/审计/总览取消按钮，且模型登记默认折叠 FluxVLA 部署配置并保留全部表单字段", () => {
  const prevWindow = globalThis.window;
  globalThis.window = prevWindow || { location: { origin: "http://127.0.0.1:4173", hash: "" } };
  try {
    state.currentUser = { id: "USR-1", username: "admin", role: "admin" };
    state.datasets = [{
      id: "DS-UI-01",
      name: "UI 质检数据集",
      status: "ready",
      format: "robotwin-hdf5",
      episodeCount: 5,
      manifest: { files: [] },
    }];
    state.modelAssets = [{
      id: "MDL-UI-01",
      name: "pi05-ui-model",
      status: "ready",
      checkpointPath: "/models/pi05",
      lineage: { framework: "fluxvla" },
    }];
    state.jobs = [
      {
        id: "QCJ-UI-01",
        kind: "dataset.qc",
        name: "UI 质检任务",
        status: "running",
        progress: { completed: 2, target: 5, percent: 40 },
        spec: { datasetId: "DS-UI-01" },
        createdAt: "2026-12-18T10:00:00.000Z",
        updatedAt: "2026-12-18T10:01:00.000Z",
      },
      {
        id: "AUDJ-UI-01",
        kind: "model.audit",
        name: "UI 权重审计任务",
        status: "running",
        progress: { completed: 8, target: 20, percent: 40 },
        spec: { modelId: "MDL-UI-01" },
        createdAt: "2026-12-18T10:00:00.000Z",
        updatedAt: "2026-12-18T10:01:00.000Z",
      },
      {
        id: "EVJ-UI-01",
        kind: "eval.analysis",
        name: "已取消的评测分析",
        status: "cancelled",
        progress: { completed: 0, target: 1, percent: 0 },
        spec: { modelId: "MDL-UI-01" },
        createdAt: "2026-12-18T09:50:00.000Z",
        updatedAt: "2026-12-18T09:51:00.000Z",
      },
    ];

    // 1. Dataset QC workbench cancel button
    state.assetDetailId = "DS-UI-01";
    state.assetDetailTab = "qc";
    const qcHtml = renderAssetManagementPage();
    assert.match(qcHtml, /data-cancel-qc-job="QCJ-UI-01"/);

    // 2. Model Audit workbench cancel button
    state.modelDetailId = "MDL-UI-01";
    state.modelDetailTab = "audit";
    const auditWbHtml = renderModelsAuditPage();
    assert.match(auditWbHtml, /data-cancel-audit-job="AUDJ-UI-01"/);
    assert.match(auditWbHtml, /取消审计/);

    // 3. Model registration form folded FluxVLA defaults + all required input names preserved
    state.modelDetailId = "";
    const modelsDirHtml = renderModelsAuditPage();
    assert.match(modelsDirHtml, /<details class="fluxvla-reg-fold" data-fluxvla-fields><summary>FluxVLA 默认部署配置（可选，留空则在推理执行舱 STEP 0 按 YAML 配置）<\/summary>/);
    for (const fieldName of [
      "profile",
      "modelClass",
      "defaultRtcUseVjp",
      "modelConfig",
      "normStatsPath",
      "tokenizerRoot",
      "kernelBackend",
      "serveMode",
      "endpoint",
    ]) {
      assert.match(modelsDirHtml, new RegExp(`name="${fieldName}"`), `missing FluxVLA field ${fieldName}`);
    }

    // 4. Fleet overview active cancel button & cancelled label
    const overviewHtml = renderOverviewPage();
    assert.match(overviewHtml, /data-cancel-analysis-job="QCJ-UI-01"/);
    assert.match(overviewHtml, /data-cancel-analysis-job="AUDJ-UI-01"/);
    assert.match(overviewHtml, /已取消/);
  } finally {
    state.assetDetailId = "";
    state.modelDetailId = "";
    state.jobs = [];
    state.datasets = [];
    state.modelAssets = [];
    state.currentUser = null;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});
