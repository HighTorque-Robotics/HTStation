import { api } from "../api.js";
import { activeJobStatuses, state } from "../state.js";
import {
  escapeHtml,
  icon,
  modelJobStatusClass,
  modelJobStatusLabel,
  showToast,
  stationStatus,
} from "../ui-helpers.js";

const formatPercent = (value) => (typeof value === "number" && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : "--");

export const renderEvalDaggerPage = () => {
  const modelAssets = state.modelAssets || [];
  const evalRuns = state.evalRuns || [];
  const deploymentJobs = state.jobs.filter((job) => job.kind === "model.deployment");

  return `<div class="training-page">
    <div class="page-heading training-page-heading">
      <div><span class="eyebrow">EVALUATION & DAGGER</span><h1>仿真 / 真机评测与 DAgger 协同</h1><p>查看阶段漏斗、零介入自主率与多维切片复盘，并向真机工位下发 Rollout 任务。</p></div>
      <div class="page-heading-actions"><button class="secondary-button" data-overview-route="models">${icon("flask")}模型与权重审计</button></div>
    </div>

    <section class="metrics training-overview" aria-label="评测概览">
      <article><span class="metric-icon green">${icon("activity")}</span><div><small>评测批次</small><strong>${evalRuns.length}</strong></div><span class="trend">Sim / Real / DAgger</span></article>
      <article><span class="metric-icon cyan">${icon("radio")}</span><div><small>进行中部署</small><strong>${deploymentJobs.filter((job) => activeJobStatuses.has(job.status)).length}</strong></div><span class="trend cyan">Rollout</span></article>
      <article><span class="metric-icon violet">${icon("layers")}</span><div><small>可部署模型</small><strong>${modelAssets.filter((item) => item.status === "ready").length}</strong></div><span class="trend">Ready</span></article>
    </section>

    <section class="panel training-list-panel">
      <div class="panel-heading"><div><span>评测批次与阶段漏斗</span><small>按模型、模式与 parameters.json 切片沉淀 Rollout 结果</small></div></div>
      ${evalRuns.length ? `<div class="table-wrap"><table class="training-table"><thead><tr><th>评测批次</th><th>模型</th><th>模式</th><th>Rollout 数</th><th>总成功率</th><th>零介入自主率</th></tr></thead><tbody>${evalRuns.map((run) => `<tr><td><strong>${escapeHtml(run.name)}</strong><small>${escapeHtml(run.id)} · ${escapeHtml(run.taskName || "--")}</small></td><td>${escapeHtml(run.modelId)}</td><td><span class="training-model-tag">${escapeHtml(run.mode)}</span></td><td>${run.rolloutCount || 0}</td><td>${formatPercent(run.successRate)}</td><td>${formatPercent(run.zeroInterventionSuccessRate)}</td></tr>`).join("")}</tbody></table></div>` : `<div class="training-empty"><span>${icon("activity")}</span><h2>暂无评测批次</h2><p>可通过 Track C 上报脚本或 DAgger Runner 推送仿真/真机 Rollout 漏斗与 6 帧对比墙。</p></div>`}
    </section>

    <section class="panel training-list-panel">
      <div class="panel-heading"><div><span>部署到机械臂</span><small>选择已登记模型、目标工位和任务后启动真机 Rollout</small></div></div>
      ${modelAssets.length ? `<form id="model-deploy-form" class="training-form"><label><span>选择模型版本</span><select name="modelId" required>${modelAssets.filter((asset) => asset.status === "ready").map((asset) => `<option value="${escapeHtml(asset.id)}">${escapeHtml(asset.name)} · ${escapeHtml(asset.purpose || asset.taskName || "未说明用途")} · ${escapeHtml(asset.id)}</option>`).join("")}</select></label><label><span>目标工位</span><select name="stationId" required><option value="">请选择已启用部署能力的工位</option>${state.stations.filter((station) => stationStatus(station) !== "offline" && (station.capabilities || []).some((capability) => ["lerobot.deployment", "lerobot.rollout"].includes(capability))).map((station) => `<option value="${escapeHtml(station.id)}" ${station.id === state.selectedStationId ? "selected" : ""}>${escapeHtml(station.name)} · ${escapeHtml(station.id)}</option>`).join("")}</select></label><label><span>任务描述</span><input name="task" placeholder="例如：把草莓放到红盘" required /></label><div class="training-params-grid"><label><span>运行时长（秒）</span><input name="duration" type="number" min="1" max="3600" value="60" required /></label><label><span>推理帧率</span><input name="fps" type="number" min="1" max="60" value="30" required /></label></div><label class="training-confirm-check"><input name="confirmMotion" type="checkbox" required /><span>我已确认工作区安全，并明确允许机械臂实际运动</span></label><footer><button type="submit" class="primary-button">${icon("play")}启动部署</button></footer></form>` : `<div class="training-info-note">当前没有可部署模型，请先在「模型与权重审计」中登记模型。</div>`}
    </section>

    ${deploymentJobs.length ? `<section class="panel training-list-panel"><div class="panel-heading"><div><span>部署记录</span><small>模型部署与 Rollout 任务状态</small></div></div><div class="table-wrap"><table class="training-table"><thead><tr><th>任务</th><th>模型</th><th>工位</th><th>状态</th><th>操作</th></tr></thead><tbody>${deploymentJobs.map((job) => `<tr><td><strong>${escapeHtml(job.name)}</strong><small>${escapeHtml(job.id)}</small></td><td>${escapeHtml(job.spec?.modelName || job.spec?.modelId || "--")}</td><td>${escapeHtml(job.stationId || "--")}</td><td><span class="training-status ${modelJobStatusClass(job.status)}"><i></i>${modelJobStatusLabel(job.status)}</span></td><td>${activeJobStatuses.has(job.status) ? `<button class="table-action danger" data-job-stop="${escapeHtml(job.id)}">${icon("x")}停止</button>` : "--"}</td></tr>`).join("")}</tbody></table></div></section>` : ""}
  </div>`;
};

export const bindEvalDaggerEvents = ({ refreshData }) => {
  document.querySelector("#model-deploy-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const stationId = String(data.get("stationId") || "");
    const task = String(data.get("task") || "").trim();
    if (!stationId || !task || data.get("confirmMotion") !== "on") return;
    const submit = form.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      const job = await api.createDeployment({
        modelId: String(data.get("modelId") || ""),
        stationId,
        task,
        duration: Number(data.get("duration") || 60),
        fps: Number(data.get("fps") || 30),
        confirmMotion: true,
      });
      await refreshData({ silent: true, forceRender: true });
      showToast(`部署任务 ${job.id} 已创建，等待工位 Agent 启动`);
    } catch (error) {
      showToast(`创建部署失败：${error.message}`);
    } finally {
      submit.disabled = false;
    }
  });

  document.querySelectorAll("[data-job-stop]").forEach((button) => button.addEventListener("click", async () => {
    const jobId = button.dataset.jobStop;
    if (!jobId || !window.confirm("确认停止这次模型部署？")) return;
    button.disabled = true;
    try {
      await api.stopJob(jobId);
      await refreshData({ silent: true, forceRender: true });
      showToast("部署停止请求已发送");
    } catch (error) {
      showToast(`停止部署失败：${error.message}`);
      button.disabled = false;
    }
  }));
};
