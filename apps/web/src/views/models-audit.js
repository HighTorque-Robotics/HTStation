import { api } from "../api.js";
import { state } from "../state.js";
import { auditStatusLabel, closeModal, escapeHtml, icon, openModal, showToast } from "../ui-helpers.js";
import { bindDatasetQcCancelEvents } from "./dataset-qc.js";
import { bindFleetCancelEvents } from "./fleet.js";

const formatParams = (count) => {
  const n = Number(count || 0);
  if (!Number.isFinite(n) || n <= 0) return "--";
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
};

const formatScience = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return "--";
  if (n === 0) return "0";
  if (Math.abs(n) < 1e-3 || Math.abs(n) >= 1e4) return n.toExponential(2);
  return n.toFixed(5);
};

const formatCkptTypeLabel = (fmt) => ({
  safetensors: "Safetensors",
  pytorch: "PyTorch",
  "openpi-jax-orbax": "OpenPI JAX (Orbax)",
  unknown: "未识别格式",
}[fmt] || fmt || "--");

const applySelectedCheckpoint = (form, selectedPath, meta = null, targetField = "checkpointPath") => {
  if (!form || !selectedPath) return;
  const pathInput = form.querySelector(`input[name=${targetField}]`);
  if (pathInput) {
    pathInput.value = targetField === "checkpointPath" ? (meta?.suggestedCheckpointPath || selectedPath) : selectedPath;
  }
  if (targetField !== "checkpointPath") return;
  const nameInput = form.querySelector("input[name=name]");
  if (nameInput && !nameInput.value.trim() && meta?.suggestedName) {
    nameInput.value = meta.suggestedName;
  }
  const stepInput = form.querySelector("input[name=checkpointStep]");
  if (stepInput && !stepInput.value.trim() && Number.isInteger(meta?.suggestedStep)) {
    stepInput.value = String(meta.suggestedStep);
  }
  const frameworkSelect = form.querySelector("select[name=framework]");
  if (frameworkSelect && meta?.suggestedFramework) {
    frameworkSelect.value = meta.suggestedFramework;
  }
  frameworkSelect?.dispatchEvent(new Event("change"));
  for (const key of ["modelConfig", "normStatsPath"]) {
    const suggestion = meta?.suggestedFluxvlaSpec?.[key];
    if (form.elements[key]) {
      form.elements[key].placeholder = suggestion || (key === "modelConfig" ? "config.py" : "dataset_statistics.json");
    }
  }
  const hint = form.querySelector("[data-checkpoint-detect-hint]");
  if (hint) {
    if (meta?.detected) {
      hint.className = "checkpoint-detect-hint ok";
      hint.textContent = `已识别权重目录：${meta.markers.join(" · ")}${meta.policyType ? `（策略：${meta.policyType}）` : ""}`;
    } else {
      hint.className = "checkpoint-detect-hint";
      hint.textContent = "已选择目录（未检测到 config.json / safetensors / params / norm_stats.json，若为远端或自定义格式可直接登记）";
    }
  }
};

const renderDirBrowserModal = () => `
  <div class="modal-backdrop hidden" id="dir-browser-modal" role="dialog" aria-modal="true" aria-label="浏览权重目录">
    <section class="modal dir-browser-modal">
      <header>
        <div><span class="eyebrow">CHECKPOINT BROWSER</span><h2>选择权重目录</h2><p>浏览本机目录并定位包含 safetensors / .pt / OpenPI params/ 或 norm_stats.json 的文件夹。</p></div>
        <button type="button" class="modal-close" data-close="dir-browser-modal">${icon("x")}</button>
      </header>
      <div class="dir-browser-body">
        <div class="dir-browser-shortcuts" data-dir-shortcuts></div>
        <div class="dir-browser-bar">
          <button type="button" class="ghost-button" data-dir-up disabled>${icon("chevron")}上级目录</button>
          <input type="text" data-dir-path-input placeholder="/home/..." />
          <button type="button" class="secondary-button" data-dir-go>跳转</button>
        </div>
        <div class="dir-browser-status" data-dir-status></div>
        <div class="dir-browser-list" data-dir-list></div>
      </div>
      <footer>
        <span class="dir-browser-selected" data-dir-current>当前目录：--</span>
        <div class="dir-browser-footer-actions">
          <button type="button" class="secondary-button" data-close="dir-browser-modal">取消</button>
          <button type="button" class="primary-button" data-dir-confirm>${icon("plus")}选择此目录</button>
        </div>
      </footer>
    </section>
  </div>
`;

const renderAuditReportTab = (model, latestAudit, auditDetail, activeAuditJob, canManage, datasets) => {
  const effectiveBasePath = state.modelAuditBasePath || model.lineage?.baseModelPath || "";
  const effectiveDatasetId = state.modelAuditDatasetId !== "" ? state.modelAuditDatasetId : (model.datasetId || "");
  const isRemoteUri = /^[a-z]+:\/\//i.test(String(model.checkpointPath || ""));

  const runToolbar = `
    <div class="ds-wb-toolbar">
      <div class="ds-wb-toolbar-info">
        ${latestAudit
          ? `<strong>报告 ${escapeHtml(latestAudit.id)}</strong><span class="ds-format-pill">${escapeHtml(formatCkptTypeLabel(auditDetail?.exportParity?.checkpointFormat || latestAudit.checkpointFormat))}</span><span class="ds-meta-dot"></span><small>${auditDetail?.exportParity?.auditMode === "metadata_only" ? "元数据模式（Orbax 完整张量对比请在训练机执行 CLI 上报）" : (auditDetail?.exportParity?.diffCompared ? "已完成全量张量 + 基座 Weight Diff" : "已完成单模型张量与 norm_stats 体检")}</small>`
          : `<strong>权重审计配置</strong><small>支持 Safetensors / PyTorch / OpenPI JAX Orbax；填写基座路径可开启模块级 Weight Diff 与 SigLIP 冻结门控</small>`}
      </div>
      ${canManage ? `<div class="ds-wb-toolbar-controls audit-run-controls">
        <label class="qc-inline-field audit-base-field">
          <span>基座权重路径（可选，开启 Weight Diff）</span>
          <div class="audit-base-input-row">
            <input type="text" value="${escapeHtml(effectiveBasePath)}" placeholder="留空仅做单模型体检；填入本地基座目录开启 Diff" data-audit-base-path />
            <button type="button" class="ghost-button compact" data-pick-audit-base>选目录</button>
          </div>
        </label>
        <label class="qc-inline-field">
          <span>参照数据集 norm_stats（可选）</span>
          <select data-audit-dataset-id>
            <option value="">不对比数据集</option>
            ${datasets.map((ds) => `<option value="${escapeHtml(ds.id)}" ${effectiveDatasetId === ds.id ? "selected" : ""}>${escapeHtml(ds.name || ds.id)}</option>`).join("")}
          </select>
        </label>
        <label class="qc-exclude-toggle qc-filter-checkbox" title="${effectiveBasePath ? "对比基座时校验视觉编码器权重未发生漂移" : "填写基座权重路径后生效"}">
          <input type="checkbox" data-audit-freeze-vision ${state.modelAuditCheckVisionFrozen ? "checked" : ""} ${effectiveBasePath ? "" : "disabled"} />
          <span>校验视觉编码器冻结${effectiveBasePath ? "" : "（需基座）"}</span>
        </label>
        <button type="button" class="primary-button" data-run-model-audit="${escapeHtml(model.id)}" ${activeAuditJob || isRemoteUri ? "disabled" : ""} title="${isRemoteUri ? "远端 URI 请切换到「远端训练机 CLI 上报」标签" : ""}">${icon("activity")}${activeAuditJob ? `审计中 ${activeAuditJob.progress?.percent ?? 0}%` : (latestAudit ? "重新审计" : "运行权重审计")}</button>
        ${activeAuditJob ? `<button type="button" class="ghost-button compact" data-cancel-audit-job="${escapeHtml(activeAuditJob.id)}">${icon("x")}取消审计</button>` : ""}
      </div>` : ""}
    </div>
  `;

  if (!latestAudit) {
    return `${runToolbar}<section class="panel ds-wb-empty-panel"><div class="qc-empty-state"><span>${icon("flask")}</span><h3>尚未运行权重审计</h3><p>${isRemoteUri ? "当前模型为远端 URI，请切换到「远端训练机 CLI 上报」复制一行命令在训练机执行并推送报告。" : "点击上方「运行权重审计」，平台将流式扫描权重张量（NaN/Inf/dtype/SHA256）、校验 norm_stats，并在提供基座路径时生成模块级 Weight Diff 与 SigLIP 冻结门控报告。"}</p></div></section>`;
  }
  if (!auditDetail) {
    return `${runToolbar}<section class="panel ds-wb-empty-panel"><div class="qc-empty-state"><span>${icon("activity")}</span><h3>正在加载审计报告 ${escapeHtml(latestAudit.id)}...</h3></div></section>`;
  }

  const ep = auditDetail.exportParity || {};
  const diffRows = auditDetail.weightDiffVsBase || [];
  const frozenChecks = auditDetail.frozenLayerChecks || [];
  const norm = auditDetail.normStatsConsistency || {};
  const alerts = auditDetail.alerts || [];
  const errorAlerts = alerts.filter((a) => a.severity === "error");
  const warnAlerts = alerts.filter((a) => a.severity === "warn");
  const frozenViolations = frozenChecks.filter((c) => c.passed === false).length;
  const nanTotal = (ep.nanTensorCount || 0) + (ep.infTensorCount || 0);
  const dtypeSummary = Object.entries(ep.dtypes || {}).map(([k, v]) => `${k}: ${v}`).join(" · ") || "--";

  const verdictTone = auditDetail.status === "failed" ? "error" : auditDetail.status === "warn" ? "warn" : "ok";
  const verdictTitle = verdictTone === "ok"
    ? "权重体检通过（0 项校验错误，0 项提示）"
    : verdictTone === "warn"
      ? `0 项硬错误，存在 ${warnAlerts.length} 项校验提示`
      : `检出 ${errorAlerts.length} 项硬校验错误（NaN/Inf、SHA256 或冻结层漂移）`;
  const verdictHint = verdictTone === "ok"
    ? "全部已扫描张量有限无 NaN/Inf，已启用的冻结门控与 norm_stats 数值校验均无异常。"
    : (errorAlerts[0]?.message || warnAlerts[0]?.message || "详情见下方校验清单。");

  const maxRelL2 = Math.max(1e-6, ...diffRows.map((r) => Number(r.relL2 || 0)));
  const frozenByMod = new Map(frozenChecks.map((c) => [c.module, c]));

  return `
    ${runToolbar}

    <div class="qc-verdict-banner ${verdictTone}">
      <div class="qc-verdict-copy">
        <strong>${escapeHtml(verdictTitle)}</strong>
        <small>${escapeHtml(verdictHint)}</small>
      </div>
      <div class="qc-verdict-actions">
        ${ep.auditMode === "metadata_only" ? `<button type="button" class="ghost-button compact" data-model-tab="cli">获取训练机全量审计命令</button>` : ""}
        <button type="button" class="secondary-button compact" data-overview-route="eval">前往评测与 DAgger</button>
      </div>
    </div>

    <section class="qc-wb-kpis">
      <article class="qc-wb-kpi-card">
        <div class="qc-wb-kpi-head"><small>权重张量与参数量</small><em>${escapeHtml(formatCkptTypeLabel(ep.checkpointFormat))}</em></div>
        <strong>${ep.tensorCount ?? "--"} <span class="qc-kpi-slash">/</span> ${formatParams(ep.totalParams)}</strong>
        <div class="qc-mini-bar"><i class="info" style="width:100%"></i></div>
        <span title="${escapeHtml(dtypeSummary)}">${escapeHtml(dtypeSummary)}</span>
      </article>
      <article class="qc-wb-kpi-card ${nanTotal > 0 ? "alert" : ""}">
        <div class="qc-wb-kpi-head"><small>数值健康 (NaN / Inf)</small><em>全零张量 ${ep.allZeroTensorCount ?? 0}</em></div>
        <strong>${ep.auditMode === "metadata_only" ? "待训练机扫描" : (nanTotal === 0 ? "0 项异常" : `${nanTotal} 项损坏`)}</strong>
        <div class="qc-mini-bar"><i class="${nanTotal > 0 ? "err" : (ep.auditMode === "metadata_only" ? "warn" : "ok")}" style="width:100%"></i></div>
        <span>NaN ${ep.nanTensorCount ?? 0} · Inf ${ep.infTensorCount ?? 0} · SHA256 ${ep.sha256?.present ? (ep.sha256.mismatched?.length ? "不匹配" : `${ep.sha256.checked} 项通过`) : "未附带"}</span>
      </article>
      <article class="qc-wb-kpi-card ${frozenViolations > 0 ? "alert" : ""}">
        <div class="qc-wb-kpi-head"><small>冻结层硬门控</small><em>${ep.diffCompared ? "已对比基座" : "未提供基座"}</em></div>
        <strong>${!ep.diffCompared ? "未执行" : (frozenViolations === 0 ? "全部通过" : `${frozenViolations} 项违规`)}</strong>
        <div class="qc-mini-bar"><i class="${!ep.diffCompared ? "info" : (frozenViolations === 0 ? "ok" : "err")}" style="width:100%"></i></div>
        <span>${frozenChecks.length ? frozenChecks.map((c) => `${c.module}: ${c.passed ? "冻结✓" : "漂移✕"}`).join(" · ") : "在上方填入基座路径即可启用 SigLIP 冻结校验"}</span>
      </article>
      <article class="qc-wb-kpi-card ${norm.status === "failed" ? "alert" : ""}">
        <div class="qc-wb-kpi-head"><small>norm_stats 一致性</small><em>${norm.comparedWithDataset ? "已对照数据集" : "单模型自检"}</em></div>
        <strong>${!norm.found ? "未附带" : norm.status === "passed" ? "一致 ✓" : norm.status === "warn" ? "存在提醒" : "校验失败"}</strong>
        <div class="qc-mini-bar"><i class="${!norm.found ? "info" : norm.status === "passed" ? "ok" : norm.status === "warn" ? "warn" : "err"}" style="width:100%"></i></div>
        <span>${norm.found ? `分组：${(norm.groups || []).join(" / ") || "--"}` : "Checkpoint 目录中未检测到 norm_stats.json"}</span>
      </article>
    </section>

    ${diffRows.length ? `<section class="panel qc-wb-card">
      <div class="panel-heading">
        <div><span>模块级权重分布与漂移审计 (Weight Diff vs Base)</span><small>${ep.diffCompared ? `基座：${escapeHtml(auditDetail.baseModel || "--")} · 按架构模块汇总参数量、最大绝对漂移与相对 L2 变化` : "当前未指定基座模型，展示各架构模块的张量与参数量分布"}</small></div>
      </div>
      <div class="audit-module-list">
        ${diffRows.map((row) => {
          const fc = frozenByMod.get(row.module);
          const barWidth = ep.diffCompared ? Math.min(100, (Number(row.relL2 || 0) / maxRelL2) * 100).toFixed(1) : "0";
          const isDriftFail = fc && fc.passed === false;
          const isFrozenOk = fc && fc.passed === true;
          return `<div class="audit-module-row ${isDriftFail ? "alert" : ""}">
            <div class="audit-module-name">
              <strong>${escapeHtml(row.label || row.module)}</strong>
              <small>${row.tensorCount} 个张量 · ${formatParams(row.paramCount)} 参数</small>
            </div>
            <div class="audit-module-bar-cell">
              ${ep.diffCompared ? `
                <div class="audit-diff-track" title="relL2=${row.relL2} · changed=${row.changedTensors}/${row.matchedTensors}">
                  <i class="${isDriftFail ? "err" : isFrozenOk ? "ok" : "info"}" style="width:${row.maxAbsDiff > 0 ? Math.max(3, Number(barWidth)) : 0}%"></i>
                </div>
                <small>变化张量 ${row.changedTensors}/${row.matchedTensors} (${(Number(row.changedRatio || 0) * 100).toFixed(0)}%)</small>
              ` : `<small class="muted">填入基座路径后计算相对 L2 漂移条</small>`}
            </div>
            <div class="audit-module-nums">
              <span><small>max_abs_diff</small>${ep.diffCompared ? formatScience(row.maxAbsDiff) : "--"}</span>
              <span><small>rel_L2</small>${ep.diffCompared ? formatScience(row.relL2) : "--"}</span>
            </div>
            <div class="audit-module-status">
              ${isDriftFail
                ? `<span class="qc-badge-warn">冻结违规</span>`
                : isFrozenOk
                  ? `<span class="qc-badge-ok">已冻结 ✓</span>`
                  : row.nanCount > 0
                    ? `<span class="qc-badge-warn">含 NaN</span>`
                    : ep.diffCompared && row.changedTensors > 0
                      ? `<span class="qc-status-badge passed">已更新</span>`
                      : `<span class="qc-status-badge pending">静态</span>`}
            </div>
          </div>`;
        }).join("")}
      </div>
    </section>` : ""}

    <div class="qc-wb-two-col">
      <section class="panel qc-wb-card">
        <div class="panel-heading"><div><span>审计告警与冻结门控明细</span><small>共 ${alerts.length} 条记录</small></div></div>
        <div class="qc-wb-card-body">
          ${alerts.length
            ? `<div class="qc-alert-list">${alerts.map((a) => `<div class="qc-alert-item ${a.severity === "error" ? "error" : "warn"}">${icon(a.severity === "error" ? "x" : "activity")}<span><b>[${escapeHtml(a.code || "ALERT")}]</b> ${escapeHtml(a.message)}</span></div>`).join("")}</div>`
            : `<div class="qc-ok-banner">${icon("wifi")}<div><strong>无审计告警</strong><small>所有已检查的张量、冻结规则与归一化统计量均正常。</small></div></div>`}
        </div>
      </section>

      <section class="panel qc-wb-card">
        <div class="panel-heading"><div><span>norm_stats 与导出合规核对</span><small>${norm.path ? escapeHtml(norm.path) : "Checkpoint 统计文件"}</small></div></div>
        <div class="qc-wb-card-body">
          ${norm.comparisons?.length ? `
            <div class="qc-table-wrap"><table class="qc-table">
              <thead><tr><th>分组 / 字段</th><th>模型维度</th><th>数据集维度</th><th>最大差值</th><th>状态</th></tr></thead>
              <tbody>${norm.comparisons.map((c) => `<tr class="${c.matched ? "" : "qc-row-alert"}">
                <td><strong>${escapeHtml(c.group)}.${escapeHtml(c.field)}</strong></td>
                <td>${c.modelDim}</td>
                <td>${c.datasetDim}</td>
                <td>${c.maxAbsDiff != null ? formatScience(c.maxAbsDiff) : "维度不匹配"}</td>
                <td>${c.matched ? `<span class="qc-badge-ok">一致</span>` : `<span class="qc-badge-warn">偏移</span>`}</td>
              </tr>`).join("")}</tbody>
            </table></div>
          ` : norm.selfChecks?.length ? `
            <div class="qc-table-wrap"><table class="qc-table">
              <thead><tr><th>分组 / 字段</th><th>维度</th><th>NaN/Inf</th><th>零方差通道</th></tr></thead>
              <tbody>${norm.selfChecks.map((s) => `<tr>
                <td><strong>${escapeHtml(s.group)}.${escapeHtml(s.field)}</strong></td>
                <td>${s.dim}</td>
                <td>${s.nonFinite}</td>
                <td>${s.zeroStdCount}</td>
              </tr>`).join("")}</tbody>
            </table></div>
          ` : `<div class="qc-muted-hint">Checkpoint 目录中未找到 norm_stats.json 或 dataset_statistics.json。如果这是 OpenPI JAX 模型，请确认 assets/&lt;id&gt;/norm_stats.json 是否随权重一起导出。</div>`}
        </div>
      </section>
    </div>
  `;
};

const renderRemoteCliTab = (model) => {
  const origin = window.location.origin;
  const ckpt = model.checkpointPath || "/path/to/checkpoint";
  const base = model.lineage?.baseModelPath || "/path/to/base_checkpoint";
  const pushCmd = `python apps/station-agent/src/weight_audit.py \\\n  "${ckpt}" \\\n  --model-id "${model.id}" \\\n  --base "${base}" \\\n  --freeze-modules vision_encoder \\\n  --push-url "${origin}" \\\n  --token "$HTSTATION_REPORTER_TOKEN"`;

  return `
    <section class="panel qc-wb-card">
      <div class="panel-heading"><div><span>远端训练机 / OpenPI JAX 全量审计上报命令</span><small>当几 GB 权重（尤其是 OpenPI JAX Orbax params/）留在训练集群上时，直接在训练机执行一行命令即可把 JSON 审计报告推回本平台</small></div></div>
      <div class="qc-wb-card-body">
        <div class="cli-command-box">
          <pre><code>${escapeHtml(pushCmd)}</code></pre>
          <button type="button" class="secondary-button compact" data-copy-cli-cmd="${escapeHtml(pushCmd)}">复制命令</button>
        </div>
        <div class="qc-muted-hint">
          1. 在 OpenPI JAX 训练环境执行时，脚本会自动调用 <code>orbax.checkpoint.StandardCheckpointer</code> 读取 <code>params/</code> 全部 PyTree 参数，精准区分 <code>PaliGemma/img</code>（SigLIP）、<code>PaliGemma/llm</code>（VLM）、<code>*_1</code>（Action Expert）与 <code>assets/*/norm_stats.json</code>。<br/>
          2. 无需把整份权重拷贝到本机，仅上传几十 KB 的结构化 JSON 报告到 <code>${escapeHtml(origin)}/api/v1/model-audits</code>，刷新本页即可查看完整 Weight Diff 与冻结层门控。
        </div>
      </div>
    </section>
  `;
};

const renderModelLineageTab = (model) => {
  const lineage = model.lineage || {};
  return `
    <section class="panel qc-wb-card">
      <div class="panel-heading"><div><span>模型资产与全链路血缘</span><small>${escapeHtml(model.id)}</small></div></div>
      <div class="qc-wb-card-body">
        <div class="asset-detail-grid wb-meta-grid">
          <div><small>模型 ID</small><strong>${escapeHtml(model.id)}</strong></div>
          <div><small>训练框架</small><strong>${escapeHtml(lineage.framework || model.strategy || "--")}</strong></div>
          <div><small>基座模型</small><strong>${escapeHtml(lineage.baseModel || "--")}</strong></div>
          <div><small>Checkpoint 步数</small><strong>${lineage.checkpointStep ?? "--"}</strong></div>
          <div><small>存储模式</small><strong>${escapeHtml(model.storageMode || "external")}</strong></div>
          <div><small>登记人</small><strong>${escapeHtml(model.registeredBy || "--")}</strong></div>
          <div><small>登记时间</small><strong>${escapeHtml(model.createdAt ? new Date(model.createdAt).toLocaleString("zh-CN", { hour12: false }) : "--")}</strong></div>
          <div><small>关联数据集（可选）</small><strong>${escapeHtml((lineage.datasetVersionIds || []).join(", ") || model.datasetId || "未绑定")}</strong></div>
          <div><small>权重路径 / URI</small><strong>${escapeHtml(model.checkpointPath || "--")}</strong></div>
          <div><small>基座路径</small><strong>${escapeHtml(lineage.baseModelPath || "--")}</strong></div>
          <div><small>用途说明</small><strong>${escapeHtml(model.purpose || model.taskName || "--")}</strong></div>
        </div>
      </div>
    </section>
  `;
};

const renderModelWorkbench = (model) => {
  const audits = (state.modelAudits || []).filter((item) => item.modelId === model.id);
  const latestAudit = audits.find((item) => item.id === model.latestAuditReportId) || audits[0] || null;
  const auditDetail = latestAudit ? (state.modelAuditCache?.[latestAudit.id]?.detail || null) : null;
  const canManage = ["admin", "operator"].includes(state.currentUser?.role);
  const datasets = (state.datasets || []).filter((ds) => ds.status === "ready");
  const activeAuditJob = (state.jobs || []).find((job) => job.kind === "model.audit" && job.spec?.modelId === model.id && ["queued", "preparing", "running"].includes(job.status));
  const activeTab = ["audit", "cli", "lineage"].includes(state.modelDetailTab) ? state.modelDetailTab : "audit";
  const isRemoteUri = /^[a-z]+:\/\//i.test(String(model.checkpointPath || ""));

  return `
    <div class="ds-workbench">
      <div class="ds-wb-breadcrumb">
        <button type="button" class="ghost-button compact" data-model-workbench-back>${icon("chevron")}返回模型列表</button>
        <span class="ds-wb-id-pill">${escapeHtml(model.id)}</span>
        <span class="ds-format-pill">${escapeHtml(model.lineage?.framework || model.strategy || "other")}</span>
        <span class="qc-status-badge ${escapeHtml(model.auditStatus || "pending")}">审计：${escapeHtml(auditStatusLabel(model.auditStatus))}</span>
      </div>

      <header class="ds-wb-header">
        <div class="ds-wb-title">
          <span class="asset-detail-icon ready">${icon("flask")}</span>
          <div>
            <h1>${escapeHtml(model.name)}</h1>
            <p>${escapeHtml(model.checkpointPath || "--")}${model.lineage?.baseModel ? ` · 基座 ${escapeHtml(model.lineage.baseModel)}` : ""}${model.lineage?.checkpointStep ? ` · Step ${model.lineage.checkpointStep}` : ""}</p>
          </div>
        </div>
        <div class="ds-wb-actions">
          ${model.status === "ready" ? `<button type="button" class="secondary-button" data-open-cockpit="${escapeHtml(model.id)}">${icon("activity")}去推理执行舱</button>` : `<button type="button" class="secondary-button" data-overview-route="eval">${icon("activity")}评测与 DAgger</button>`}
          ${canManage ? `<button type="button" class="asset-row-delete compact" data-model-delete="${escapeHtml(model.id)}">${icon("trash")}<span>删除</span></button>` : ""}
        </div>
      </header>

      ${activeAuditJob ? `<div class="ds-wb-job-banner">${icon("flask")}<div style="flex:1;min-width:0"><strong>权重审计执行中 (${escapeHtml(activeAuditJob.id)})</strong><small>已扫描 ${activeAuditJob.progress?.completed ?? 0} / ${activeAuditJob.progress?.target ?? 1} 个张量 · ${activeAuditJob.progress?.percent ?? 0}%</small></div>${canManage ? `<button type="button" class="ghost-button compact" data-cancel-audit-job="${escapeHtml(activeAuditJob.id)}">${icon("x")}取消审计</button>` : ""}</div>` : ""}

      <nav class="ds-wb-tabs" role="tablist" aria-label="模型审计工作台视图">
        <button type="button" class="ds-wb-tab ${activeTab === "audit" ? "active" : ""}" data-model-tab="audit">权重审计报告${latestAudit ? `<span class="tab-pill ${escapeHtml(latestAudit.status || "passed")}">${escapeHtml(auditStatusLabel(latestAudit.status))}</span>` : ""}</button>
        <button type="button" class="ds-wb-tab ${activeTab === "cli" ? "active" : ""}" data-model-tab="cli">远端训练机 CLI 上报</button>
        <button type="button" class="ds-wb-tab ${activeTab === "lineage" ? "active" : ""}" data-model-tab="lineage">血缘与元信息</button>
      </nav>

      <div class="ds-wb-content">
        ${activeTab === "audit"
          ? renderAuditReportTab(model, latestAudit, auditDetail, activeAuditJob, canManage, datasets)
          : activeTab === "cli"
            ? renderRemoteCliTab(model)
            : renderModelLineageTab(model)}
      </div>
    </div>
    ${renderDirBrowserModal()}
  `;
};

export const renderModelsAuditPage = () => {
  const modelAssets = state.modelAssets || [];
  if (state.modelDetailId) {
    const selected = modelAssets.find((item) => item.id === state.modelDetailId);
    if (selected) return renderModelWorkbench(selected);
  }

  const audits = state.modelAudits || [];
  const datasets = (state.datasets || []).filter((ds) => ds.status === "ready");
  const canManage = ["admin", "operator"].includes(state.currentUser?.role);
  const frozenAlertCount = audits.reduce((sum, item) => sum + Number(item.frozenViolations || 0), 0);
  const failedCount = modelAssets.filter((item) => item.auditStatus === "failed").length;

  return `<div class="training-page">
    <div class="page-heading training-page-heading">
      <div><span class="eyebrow">MODEL REGISTRY & AUDIT</span><h1>模型资产与权重审计</h1><p>登记 FluxVLA / OpenPI (JAX Orbax) / LeRobot 外部训练权重，点击任意模型进入全宽权重审计工作台核验 Weight Diff、冻结层门控与 norm_stats。</p></div>
      <div class="page-heading-actions"><button class="secondary-button" data-overview-route="eval">${icon("activity")}进入评测与 DAgger</button></div>
    </div>

    <section class="ds-summary-strip" aria-label="模型资产概览">
      <div><small>已登记模型</small><strong>${modelAssets.length}</strong></div>
      <div><small>权重审计报告</small><strong>${audits.length}</strong></div>
      <div><small>冻结层违规</small><strong>${frozenAlertCount}</strong></div>
      <div><small>未通过 / 禁上机</small><strong>${failedCount}</strong></div>
    </section>

    <section class="panel ds-directory-panel">
      <div class="panel-heading"><div><span>模型资产列表</span><small>点击任意行进入全宽权重审计工作台，支持本地流式审计、FluxVLA 执行舱直达与远端训练机 CLI 上报</small></div></div>
      ${modelAssets.length ? `<div class="qc-table-wrap borderless"><table class="ds-table">
        <thead><tr><th>模型版本 / 路径</th><th>框架 / 格式</th><th>基座与步数</th><th>审计状态</th><th>登记时间</th><th class="align-right">操作</th></tr></thead>
        <tbody>${modelAssets.map((asset) => {
          const latestAudit = audits.find((a) => a.id === asset.latestAuditReportId || a.modelId === asset.id) || null;
          const activeAuditJob = (state.jobs || []).find((job) => job.kind === "model.audit" && job.spec?.modelId === asset.id && ["queued", "preparing", "running"].includes(job.status));
          return `<tr class="ds-table-row" data-open-model-workbench="${escapeHtml(asset.id)}">
            <td class="ds-name-cell">
              <span class="asset-row-icon ready">${icon("flask")}</span>
              <div class="ds-name-copy">
                <div class="ds-name-line"><strong>${escapeHtml(asset.name)}</strong></div>
                <small title="${escapeHtml(asset.checkpointPath || "")}">${escapeHtml(asset.id)} · ${escapeHtml(asset.purpose || asset.checkpointPath || "--")}</small>
              </div>
            </td>
            <td>
              <div class="ds-cell-stack">
                <span class="ds-format-pill">${escapeHtml(asset.lineage?.framework || asset.lerobotPolicy || asset.strategy || "--")}</span>
                <small>${escapeHtml(latestAudit?.checkpointFormat ? formatCkptTypeLabel(latestAudit.checkpointFormat) : "待检测")}</small>
              </div>
            </td>
            <td>
              <div class="ds-cell-stack">
                <strong>${escapeHtml(asset.lineage?.baseModel || "--")}</strong>
                <small>${asset.lineage?.checkpointStep ? `Step ${asset.lineage.checkpointStep}` : (asset.datasetId ? `数据集 ${asset.datasetId}` : "未绑定步数")}</small>
              </div>
            </td>
            <td>
              <div class="ds-cell-stack">
                ${activeAuditJob
                  ? `<span class="qc-status-badge warn">审计中 ${activeAuditJob.progress?.percent ?? 0}%</span>`
                  : `<span class="qc-status-badge ${escapeHtml(asset.auditStatus || "pending")}">${escapeHtml(auditStatusLabel(asset.auditStatus))}</span>`}
                ${latestAudit?.tensorCount ? `<small>${latestAudit.tensorCount} 张量${latestAudit.frozenViolations ? ` · 冻结违规 ${latestAudit.frozenViolations}` : ""}</small>` : `<small>未审计</small>`}
              </div>
            </td>
            <td>${escapeHtml(asset.createdAt ? new Date(asset.createdAt).toLocaleString("zh-CN", { hour12: false }) : "--")}</td>
            <td class="align-right ds-actions-cell">
              ${asset.status === "ready" ? `<button type="button" class="ghost-button compact" data-open-cockpit="${escapeHtml(asset.id)}">去推理执行舱</button>` : ""}
              <button type="button" class="secondary-button compact" data-open-model-workbench="${escapeHtml(asset.id)}">审计工作台</button>
              ${canManage ? `<button type="button" class="asset-row-delete compact" data-model-delete="${escapeHtml(asset.id)}">${icon("trash")}<span>删除</span></button>` : ""}
            </td>
          </tr>`;
        }).join("")}</tbody>
      </table></div>` : `<div class="training-empty"><span>${icon("layers")}</span><h2>暂无已登记模型</h2><p>可通过下方表单选择本地权重目录或填写远端 URI，也可以通过训练机 CLI 自动上报。</p></div>`}
    </section>

    ${canManage ? `<section class="panel training-list-panel">
      <div class="panel-heading"><div><span>登记外部模型资产</span><small>支持 Safetensors / PyTorch / OpenPI JAX (params/)，数据集与基座路径均为可选</small></div></div>
      <form id="model-register-form" class="training-form">
        <label>
          <span>权重路径 / URI</span>
          <div class="path-picker-row">
            <input name="checkpointPath" placeholder="选择本地 Checkpoint 目录（含 safetensors / params/），或输入远端 URI" required />
            <button type="button" class="secondary-button" data-pick-checkpoint-dir="checkpointPath">${icon("archive")}选择本地目录</button>
            <button type="button" class="ghost-button" data-browse-checkpoint-dir="checkpointPath">${icon("search")}浏览目录</button>
          </div>
          <small class="checkpoint-detect-hint" data-checkpoint-detect-hint>选择目录后自动检测 safetensors / PyTorch / OpenPI params/ 与 norm_stats.json。</small>
        </label>
        <label>
          <span>基座权重路径（可选，填写后可一键做模块级 Weight Diff 与 SigLIP 冻结校验）</span>
          <div class="path-picker-row">
            <input name="baseModelPath" placeholder="可选：选择本地基座权重目录（如 pi05_base），留空则只做单模型体检" />
            <button type="button" class="ghost-button" data-pick-checkpoint-dir="baseModelPath">${icon("archive")}选择基座目录</button>
          </div>
        </label>
        <div class="training-params-grid">
          <label><span>模型名称</span><input name="name" placeholder="例如：pi05-fruit-20k" required /></label>
          <label><span>训练框架</span><select name="framework"><option value="fluxvla">FluxVLA</option><option value="openpi">OpenPI (JAX / PyTorch)</option><option value="lerobot">LeRobot</option><option value="other">其他</option></select></label>
          <label><span>基座名称（可选）</span><input name="baseModel" placeholder="例如：pi05_base" /></label>
          <label><span>Checkpoint 步数（可选）</span><input name="checkpointStep" type="number" min="0" placeholder="例如：20000" /></label>
        </div>
        <div class="training-params-grid">
          <label><span>关联训练数据集（纯可选，仅用于血缘与 norm_stats 比对）</span><select name="datasetId"><option value="">不绑定数据集</option>${datasets.map((ds) => `<option value="${escapeHtml(ds.id)}">${escapeHtml(ds.name || ds.id)} (${escapeHtml(ds.format || "hdf5")})</option>`).join("")}</select></label>
          <label><span>用途说明（可选）</span><input name="purpose" placeholder="例如：水果抓放 20k 微调版本" /></label>
        </div>
        <details class="fluxvla-reg-fold" data-fluxvla-fields><summary>FluxVLA 默认部署配置（可选，留空则在推理执行舱 STEP 0 按 YAML 配置）</summary><div style="display:grid;gap:12px;padding-top:12px">
          <label><span>部署 Profile (YAML)</span><input name="profile" list="fluxvla-profiles" placeholder="deploy/configs/openpi_panthera_15000_async.yaml" /></label>
          <datalist id="fluxvla-profiles">${["openpi_panthera_15000_async_kernel", "openpi_panthera_15000_async", "lingbot_v2_panthera_30k_local", "openpi_panthera_15000_dagger"].map((name) => `<option value="deploy/configs/${name}.yaml"></option>`).join("")}</datalist>
          <details data-fluxvla-overrides><summary>高级参数覆盖（可选，留空则完全跟随 YAML Profile）</summary><div class="training-params-grid">
            <label><span>模型类型（policy.model）</span><input name="modelClass" list="fluxvla-model-classes" placeholder="自动识别" /></label>
            <datalist id="fluxvla-model-classes"><option value="PI05FlowMatchingRTCInference"></option><option value="PI05FlowMatchingInference"></option><option value="LingBotVLAInference"></option></datalist>
            <label><span>默认 RTC VJP</span><select name="defaultRtcUseVjp"><option value="">使用 Profile</option><option value="true">开启</option><option value="false">关闭</option></select></label>
            <label><span>模型配置</span><input name="modelConfig" placeholder="config.py" /></label>
            <label><span>归一化统计量</span><input name="normStatsPath" placeholder="dataset_statistics.json" /></label>
            <label><span>Tokenizer 目录</span><input name="tokenizerRoot" /></label>
            <label><span>Kernel 后端</span><select name="kernelBackend"><option value="">跟随 YAML</option>${["cublas", "triton_legacy", "fp8", "fp8_prefill", "mxfp8", "nvfp4"].map((name) => `<option value="${name}">${name}</option>`).join("")}</select></label>
            <label><span>推理服务位置</span><select name="serveMode"><option value="">跟随 YAML / 平台默认</option><option value="remote_tcp">远程推理（TCP）</option><option value="local_ipc">本机推理（IPC）</option></select></label>
            <label><span>TCP 推理地址（可选）</span><input name="endpoint" placeholder="tcp://gpu-host:15550" /></label>
          </div></details>
        </div></details>
        <footer><button type="submit" class="primary-button">${icon("plus")}登记模型</button></footer>
      </form>
    </section>` : ""}

    ${renderDirBrowserModal()}
  </div>`;
};

export const bindModelsAuditEvents = ({ refreshData, renderAndBind, navigateToView }) => {
  bindDatasetQcCancelEvents({ refreshData });
  bindFleetCancelEvents({ refreshData });

  document.querySelectorAll("[data-cancel-audit-job]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      const jobId = button.dataset.cancelAuditJob;
      if (!jobId || button.disabled) return;
      button.disabled = true;
      try {
        await api.stopJob(jobId);
        showToast(`已取消权重审计任务 ${jobId}`);
        await refreshData({ silent: true, forceRender: true });
      } catch (error) {
        showToast(`取消权重审计失败：${error.message}`);
        button.disabled = false;
      }
    });
  });
  document.querySelectorAll("[data-open-cockpit]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      if (state.currentUser?.id) {
        sessionStorage.setItem(`htstation.explicitDeploymentModel.${state.currentUser.id}`, button.dataset.openCockpit);
      }
      state.evalDetailId = "";
      state.evalCockpitTab = "live";
      if (navigateToView) navigateToView("eval");
      else {
        state.currentView = "eval";
        window.history.replaceState(null, "", "#eval");
        renderAndBind?.();
      }
    });
  });
  const form = document.querySelector("#model-register-form");
  if (form && state.currentUser) {
    api.getFluxvlaProfiles().catch(() => ({ profiles: [] })).then(({ profiles }) => {
      const list = form.querySelector("#fluxvla-profiles");
      const paths = new Set([...list.options].map((item) => item.value));
      for (const { profile } of profiles) {
        if (!paths.has(profile)) list.append(new Option("", profile));
        paths.add(profile);
      }
    });
  }
  form?.elements.framework.addEventListener("change", () => {
    form.querySelector("[data-fluxvla-fields]").hidden = form.elements.framework.value !== "fluxvla";
  });
  let currentBrowseData = null;
  let browseTargetField = "checkpointPath";

  const ensureModelAuditLoaded = (modelId) => {
    const model = (state.modelAssets || []).find((item) => item.id === modelId);
    if (!model) return;
    const latestAudit = (state.modelAudits || []).find((a) => a.id === model.latestAuditReportId || a.modelId === model.id);
    if (!latestAudit || state.modelAuditCache[latestAudit.id]) return;
    void api.getModelAudit(latestAudit.id).then((full) => {
      state.modelAuditCache[latestAudit.id] = full;
      if (state.currentView === "models" && state.modelDetailId === modelId) renderAndBind?.();
    }).catch(() => {});
  };

  if (state.currentView === "models" && state.modelDetailId) {
    ensureModelAuditLoaded(state.modelDetailId);
  }

  document.querySelectorAll("[data-open-model-workbench]").forEach((el) => {
    el.addEventListener("click", (event) => {
      if (el.tagName === "TR" && event.target.closest("button, a, input, select, label")) return;
      event.stopPropagation();
      const modelId = el.dataset.openModelWorkbench || "";
      if (!modelId) return;
      const model = (state.modelAssets || []).find((item) => item.id === modelId);
      state.modelDetailId = modelId;
      state.modelDetailTab = "audit";
      state.modelAuditBasePath = model?.lineage?.baseModelPath || "";
      state.modelAuditDatasetId = model?.datasetId || "";
      window.history.replaceState(null, "", `#models/${encodeURIComponent(modelId)}`);
      renderAndBind?.();
      window.scrollTo({ top: 0, behavior: "instant" });
      ensureModelAuditLoaded(modelId);
    });
  });

  document.querySelector("[data-model-workbench-back]")?.addEventListener("click", () => {
    state.modelDetailId = "";
    window.history.replaceState(null, "", "#models");
    renderAndBind?.();
    window.scrollTo({ top: 0, behavior: "instant" });
  });

  document.querySelectorAll("[data-model-tab]").forEach((button) => {
    button.addEventListener("click", () => {
      state.modelDetailTab = button.dataset.modelTab || "audit";
      renderAndBind?.();
      if (state.modelDetailId && state.modelDetailTab === "audit") ensureModelAuditLoaded(state.modelDetailId);
    });
  });

  document.querySelector("[data-audit-base-path]")?.addEventListener("input", (event) => {
    state.modelAuditBasePath = event.currentTarget.value;
    const freezeInput = document.querySelector("[data-audit-freeze-vision]");
    if (freezeInput) freezeInput.disabled = !state.modelAuditBasePath.trim();
  });

  document.querySelector("[data-audit-dataset-id]")?.addEventListener("change", (event) => {
    state.modelAuditDatasetId = event.currentTarget.value || "";
  });

  document.querySelector("[data-audit-freeze-vision]")?.addEventListener("change", (event) => {
    state.modelAuditCheckVisionFrozen = Boolean(event.currentTarget.checked);
  });

  document.querySelector("[data-pick-audit-base]")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await api.pickLocalDirectory({ initialPath: state.modelAuditBasePath || "", title: "选择基座模型权重目录" });
      if (!result?.cancelled && result?.path) {
        state.modelAuditBasePath = result.path;
        renderAndBind?.();
        showToast("已选择基座权重目录");
      }
    } catch {
      browseTargetField = "__audit_base__";
      openModal("dir-browser-modal");
      await loadDirectory(state.modelAuditBasePath || "");
    } finally {
      button.disabled = false;
    }
  });

  document.querySelectorAll("[data-run-model-audit]").forEach((button) => {
    button.addEventListener("click", async () => {
      const modelId = button.dataset.runModelAudit;
      if (!modelId) return;
      const model = (state.modelAssets || []).find((item) => item.id === modelId);
      button.disabled = true;
      try {
        const basePath = (state.modelAuditBasePath || model?.lineage?.baseModelPath || "").trim() || null;
        const datasetId = (state.modelAuditDatasetId || "").trim() || null;
        const job = await api.runModelAudit(modelId, {
          basePath,
          datasetId,
          checkVisionFrozen: state.modelAuditCheckVisionFrozen !== false,
          stationId: state.selectedStationId || state.boundStationId || state.currentUser?.currentStationId || null,
        });
        state.modelDetailTab = "audit";
        showToast(`已启动权重审计任务 ${job.id}，完成后自动展示审计报告`);
        await refreshData({ forceRender: true });
      } catch (error) {
        showToast(`启动权重审计失败：${error.message}`);
        button.disabled = false;
      }
    });
  });

  document.querySelectorAll("[data-copy-cli-cmd]").forEach((button) => {
    button.addEventListener("click", async () => {
      const cmd = button.dataset.copyCliCmd || "";
      try {
        await navigator.clipboard.writeText(cmd);
        showToast("已复制训练机审计命令");
      } catch {
        showToast("复制失败，请手动选中命令复制");
      }
    });
  });

  const renderBrowseListing = (data) => {
    currentBrowseData = data;
    const shortcutsEl = document.querySelector("[data-dir-shortcuts]");
    const pathInput = document.querySelector("[data-dir-path-input]");
    const upButton = document.querySelector("[data-dir-up]");
    const statusEl = document.querySelector("[data-dir-status]");
    const listEl = document.querySelector("[data-dir-list]");
    const currentEl = document.querySelector("[data-dir-current]");
    if (!listEl) return;

    if (shortcutsEl) {
      shortcutsEl.innerHTML = (data.shortcuts || []).map((item) => `<button type="button" class="dir-shortcut-chip" data-dir-jump="${escapeHtml(item.path)}">${escapeHtml(item.label)}</button>`).join("");
      shortcutsEl.querySelectorAll("[data-dir-jump]").forEach((btn) => btn.addEventListener("click", () => void loadDirectory(btn.dataset.dirJump)));
    }
    if (pathInput) pathInput.value = data.path || "";
    if (upButton) {
      upButton.disabled = !data.parent;
      upButton.dataset.parentPath = data.parent || "";
    }
    if (currentEl) currentEl.textContent = `当前目录：${data.path || "--"}`;
    if (statusEl) {
      if (data.checkpointMeta?.detected) {
        statusEl.className = "dir-browser-status ok";
        statusEl.textContent = `当前目录包含权重标记：${data.checkpointMeta.markers.join(" · ")}，可直接点击右下角「选择此目录」`;
      } else {
        statusEl.className = "dir-browser-status";
        statusEl.textContent = `共 ${data.directories?.length || 0} 个子目录${data.files?.length ? `，${data.files.length} 个权重相关文件` : ""}。双击或点击进入子目录。`;
      }
    }

    const dirRows = (data.directories || []).map((entry) => `<button type="button" class="dir-browser-item ${entry.isCheckpoint ? "is-checkpoint" : ""}" data-dir-open="${escapeHtml(entry.path)}"><span class="dir-browser-item-main">${icon("archive")}<strong>${escapeHtml(entry.name)}</strong></span>${entry.isCheckpoint ? `<span class="dir-checkpoint-badge">Checkpoint · ${escapeHtml(entry.markers.slice(0, 2).join(", "))}</span>` : `<span class="dir-browser-chevron">${icon("chevron")}</span>`}</button>`).join("");
    const fileRows = (data.files || []).map((entry) => `<div class="dir-browser-file">${icon("layers")}<span>${escapeHtml(entry.name)}</span></div>`).join("");
    listEl.innerHTML = (dirRows || fileRows)
      ? `${dirRows}${fileRows}`
      : `<div class="dir-browser-empty">当前目录为空或无可浏览子目录</div>`;

    listEl.querySelectorAll("[data-dir-open]").forEach((btn) => btn.addEventListener("click", () => void loadDirectory(btn.dataset.dirOpen)));
  };

  const loadDirectory = async (targetPath = "") => {
    const listEl = document.querySelector("[data-dir-list]");
    if (listEl) listEl.innerHTML = `<div class="dir-browser-empty">正在读取目录…</div>`;
    try {
      const data = await api.browseLocalDirectory(targetPath);
      renderBrowseListing(data);
    } catch (error) {
      if (listEl) listEl.innerHTML = `<div class="dir-browser-empty">读取失败：${escapeHtml(error.message)}</div>`;
    }
  };

  const openDirectoryBrowser = async (initialPath = "", targetField = "checkpointPath") => {
    browseTargetField = targetField;
    openModal("dir-browser-modal");
    await loadDirectory(initialPath);
  };

  document.querySelectorAll("[data-browse-checkpoint-dir]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetField = btn.dataset.browseCheckpointDir || "checkpointPath";
      const existing = form?.querySelector(`input[name=${targetField}]`)?.value?.trim() || "";
      void openDirectoryBrowser(existing.startsWith("/") || existing.startsWith("~") ? existing : "", targetField);
    });
  });

  document.querySelectorAll("[data-pick-checkpoint-dir]").forEach((btn) => {
    btn.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      const targetField = button.dataset.pickCheckpointDir || "checkpointPath";
      const existing = form?.querySelector(`input[name=${targetField}]`)?.value?.trim() || "";
      const initialPath = existing.startsWith("/") || existing.startsWith("~") ? existing : "";
      button.disabled = true;
      try {
        const result = await api.pickLocalDirectory({ initialPath, title: targetField === "baseModelPath" ? "选择基座权重目录" : "选择模型权重目录" });
        if (result?.cancelled) return;
        if (result?.path) {
          applySelectedCheckpoint(form, result.path, result.checkpointMeta, targetField);
          showToast(targetField === "baseModelPath" ? "已选择基座权重目录" : "已选择本地权重目录");
        }
      } catch {
        await openDirectoryBrowser(initialPath, targetField);
      } finally {
        button.disabled = false;
      }
    });
  });

  document.querySelector("[data-dir-up]")?.addEventListener("click", (event) => {
    const parent = event.currentTarget.dataset.parentPath;
    if (parent) void loadDirectory(parent);
  });

  document.querySelector("[data-dir-go]")?.addEventListener("click", () => {
    const path = document.querySelector("[data-dir-path-input]")?.value?.trim() || "";
    void loadDirectory(path);
  });

  document.querySelector("[data-dir-path-input]")?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void loadDirectory(event.currentTarget.value.trim());
  });

  document.querySelector("[data-dir-confirm]")?.addEventListener("click", () => {
    if (!currentBrowseData?.path) return;
    if (browseTargetField === "__audit_base__") {
      state.modelAuditBasePath = currentBrowseData.path;
      closeModal("dir-browser-modal");
      renderAndBind?.();
      showToast("已填入基座权重目录");
      return;
    }
    applySelectedCheckpoint(form, currentBrowseData.path, currentBrowseData.checkpointMeta, browseTargetField);
    closeModal("dir-browser-modal");
    showToast("已填入权重目录");
  });

  document.querySelectorAll("[data-model-delete]").forEach((button) => button.addEventListener("click", async (event) => {
    event.stopPropagation();
    const modelId = button.dataset.modelDelete;
    if (!modelId || !window.confirm("确认删除这个模型资产？若为本地权重目录会先移入回收目录。")) return;
    button.disabled = true;
    try {
      await api.deleteModel(modelId);
      if (state.modelDetailId === modelId) {
        state.modelDetailId = "";
        window.history.replaceState(null, "", "#models");
      }
      await refreshData({ silent: true, forceRender: true });
      showToast("模型资产已删除");
    } catch (error) {
      showToast(`删除模型资产失败：${error.message}`);
      button.disabled = false;
    }
  }));

  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const submit = form.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      const stepValue = String(data.get("checkpointStep") || "").trim();
      const datasetId = String(data.get("datasetId") || "").trim();
      const baseModelPath = String(data.get("baseModelPath") || "").trim();
      const flux = data.get("framework") === "fluxvla";
      const fields = ["profile", "modelClass", "modelConfig", "tokenizerRoot", "kernelBackend", "serveMode", "endpoint"];
      const statistics = String(data.get("normStatsPath") || "").trim() || null;
      const created = await api.registerModel({
        name: String(data.get("name") || "").trim(),
        checkpointPath: String(data.get("checkpointPath") || "").trim(),
        purpose: String(data.get("purpose") || "").trim(),
        datasetId: datasetId || null,
        storageMode: "external",
        ...(flux && { executor: "fluxvla", fluxvlaSpec: {
          ...Object.fromEntries(fields.map((name) => [name, String(data.get(name) || "").trim() || null])), statistics,
          defaultRtcUseVjp: data.get("defaultRtcUseVjp") ? data.get("defaultRtcUseVjp") === "true" : null,
        } }),
        lineage: {
          ...(flux && { normStatsPath: statistics }),
          framework: String(data.get("framework") || "fluxvla"),
          baseModel: String(data.get("baseModel") || "").trim() || null,
          baseModelPath: baseModelPath || null,
          checkpointStep: stepValue ? Number(stepValue) : null,
          datasetVersionIds: datasetId ? [datasetId] : [],
        },
      });
      await refreshData({ silent: true, forceRender: true });
      showToast(`已登记模型 ${created.name}（${created.id}），点击即可进入权重审计工作台`);
    } catch (error) {
      showToast(`登记模型失败：${error.message}`);
      submit.disabled = false;
    }
  });
};
