import { api } from "../api.js";
import { state } from "../state.js";
import {
  assetStatusClass,
  assetStatusLabel,
  datasetFileUrl,
  datasetKindLabel,
  escapeHtml,
  formatBytes,
  formatCapacity,
  formatDuration,
  icon,
  isConvertedDataset,
  qcStatusLabel,
  showToast,
  trajectorySourceLabel,
  trajectoryStatus,
} from "../ui-helpers.js";
import { episodeVideoEntries, episodeVideoFiles } from "../components/timeline-player.js";

export const pendingUploadProgress = (session) => {
  const files = session.manifest?.files || [];
  const uploadedBytes = files.reduce((sum, file) => sum + Math.min(
    Number(file.sizeBytes) || 0,
    Number(session.files?.[file.path]?.uploadedBytes || 0),
  ), 0);
  const totalBytes = files.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0);
  return {
    uploadId: session.uploadId,
    clientKey: session.clientKey,
    datasetId: session.datasetId,
    name: session.name,
    status: session.status || "paused",
    uploadedBytes,
    totalBytes,
    percent: totalBytes ? Math.floor((uploadedBytes / totalBytes) * 100) : 100,
    completedFiles: files.filter((file) => session.files?.[file.path]?.complete).length,
    totalFiles: files.length,
    currentPath: null,
    retry: null,
    lastError: session.lastError || null,
  };
};

export const uploadStatusText = (progress) => {
  if (progress.status === "retrying") {
    const attempt = progress.retry?.attempt ? `（第 ${progress.retry.attempt} 次）` : "";
    return `网络中断，正在自动重试${attempt}`;
  }
  if (progress.status === "paused") return "上传已暂停，可点击继续上传";
  if (progress.status === "failed") return "上传失败，请重新选择原目录";
  if (progress.status === "completed") return "上传完成，数据集已登记";
  return progress.currentPath ? `正在上传 ${progress.currentPath}` : "正在准备上传";
};

export const renderBrowserUploadNotice = () => {
  const activeProgress = state.assetUploadProgress;
  const pending = state.pendingUploads || [];
  const progress = activeProgress || (pending.length ? pendingUploadProgress(pending[0]) : null);
  if (!progress || progress.status === "completed") return "";
  const isActive = state.assetUploading && activeProgress?.clientKey === progress.clientKey;
  const errorMessage = progress.lastError?.message && progress.status !== "retrying"
    ? `<small class="asset-upload-error">${escapeHtml(progress.lastError.message)}</small>`
    : "";
  const action = isActive
    ? `<div class="asset-upload-actions"><button class="secondary-button" data-pause-upload="${escapeHtml(progress.clientKey)}">暂停上传</button><button class="ghost-button" data-cancel-upload="${escapeHtml(progress.clientKey)}">取消上传</button></div>`
    : `<div class="asset-upload-actions"><button class="secondary-button" data-resume-upload="${escapeHtml(progress.clientKey)}">继续上传</button><button class="ghost-button" data-cancel-upload="${escapeHtml(progress.clientKey)}">取消上传</button></div>`;
  const detail = progress.totalBytes
    ? `${formatCapacity(progress.uploadedBytes)} / ${formatCapacity(progress.totalBytes)} · ${progress.completedFiles}/${progress.totalFiles} 个文件`
    : `${progress.completedFiles}/${progress.totalFiles} 个文件`;
  const title = isActive
    ? progress.name
    : progress.status === "retrying" ? "数据集上传遇到网络问题" : `未完成上传：${progress.name}`;
  return `<section class="asset-upload-notice ${escapeHtml(progress.status)}" aria-live="polite">
    <div class="asset-upload-notice-head"><span class="asset-upload-notice-icon">${icon(progress.status === "retrying" ? "wifi" : "activity")}</span><div><strong>${escapeHtml(title)}</strong><small data-upload-status>${escapeHtml(uploadStatusText(progress))}</small>${errorMessage}</div></div>
    <div class="asset-upload-progress"><div class="asset-upload-progress-meta"><span data-upload-progress-detail>${escapeHtml(detail)}</span><strong data-upload-percent>${progress.percent}%</strong></div><div class="asset-upload-progress-track"><i data-upload-progress-bar style="--progress-ratio:${Math.max(0, Math.min(100, progress.percent)) / 100}"></i></div></div>
    ${action}
  </section>`;
};

export const updateBrowserUploadNotice = () => {
  const progress = state.assetUploadProgress;
  if (!progress) return;
  const container = document.querySelector(".asset-upload-notice");
  if (!container) return;
  container.className = `asset-upload-notice ${progress.status}`;
  const status = container.querySelector("[data-upload-status]");
  if (status) status.textContent = uploadStatusText(progress);
  const detail = container.querySelector("[data-upload-progress-detail]");
  if (detail) detail.textContent = progress.totalBytes
    ? `${formatCapacity(progress.uploadedBytes)} / ${formatCapacity(progress.totalBytes)} · ${progress.completedFiles}/${progress.totalFiles} 个文件`
    : `${progress.completedFiles}/${progress.totalFiles} 个文件`;
  const percent = container.querySelector("[data-upload-percent]");
  if (percent) percent.textContent = `${progress.percent}%`;
  const bar = container.querySelector("[data-upload-progress-bar]");
  if (bar) bar.style.setProperty("--progress-ratio", String(Math.max(0, Math.min(100, progress.percent)) / 100));
};

const pct = (value) => (Number.isFinite(Number(value)) ? `${(Number(value) * 100).toFixed(1)}%` : "--");
const clamp01 = (value) => Math.max(0, Math.min(1, Number.isFinite(Number(value)) ? Number(value) : 0));

const formatGripperStroke = (gripper) => {
  if (!gripper || gripper.min == null || gripper.max == null) return "--";
  const span = gripper.span != null ? gripper.span : Number((gripper.max - gripper.min).toFixed(4));
  return `${Number(gripper.min).toFixed(2)} ~ ${Number(gripper.max).toFixed(2)} (Δ${Number(span).toFixed(2)})`;
};

const gripperScaleLabel = (kinematics) => {
  const scale = kinematics?.gripperScale;
  const range = Array.isArray(kinematics?.gripperObservedRange)
    ? `[${kinematics.gripperObservedRange[0]}, ${kinematics.gripperObservedRange[1]}]`
    : "";
  if (scale === "real_rad_0_2") return `真机 [0, 2] rad${range ? ` (实测 ${range})` : ""}`;
  if (scale === "real_adaptive") return `真机实测${range ? ` ${range}` : ""}`;
  return `仿真 [0, 1]${range ? ` (实测 ${range})` : ""}`;
};

const domainBadge = (domain) => (domain === "real"
  ? `<span class="qc-domain-pill real">真机规则</span>`
  : `<span class="qc-domain-pill sim">仿真规则</span>`);

const renderJointRangeTrack = (joint) => {
  const urdfLow = Number(joint.urdfLower);
  const urdfHigh = Number(joint.urdfUpper);
  const obsMin = Number(joint.min);
  const obsMax = Number(joint.max);
  const q01 = Number(joint.q01);
  const q99 = Number(joint.q99);
  const mean = Number(joint.mean);
  const hasUrdf = Number.isFinite(urdfLow) && Number.isFinite(urdfHigh) && urdfHigh > urdfLow;
  const domainLow = hasUrdf ? Math.min(urdfLow, obsMin) : obsMin - 0.1;
  const domainHigh = hasUrdf ? Math.max(urdfHigh, obsMax) : obsMax + 0.1;
  const span = Math.max(domainHigh - domainLow, 1e-4);
  const toPct = (v) => (clamp01((v - domainLow) / span) * 100).toFixed(2);
  const minLeft = toPct(obsMin);
  const minWidth = Math.max(1.2, ((clamp01((obsMax - domainLow) / span) - clamp01((obsMin - domainLow) / span)) * 100)).toFixed(2);
  const qLeft = toPct(q01);
  const qWidth = Math.max(1.2, ((clamp01((q99 - domainLow) / span) - clamp01((q01 - domainLow) / span)) * 100)).toFixed(2);
  const meanLeft = toPct(mean);
  return `
    <div class="qc-joint-row ${joint.nearLimit ? "alert" : ""}">
      <div class="qc-joint-name">
        <strong>${escapeHtml(joint.name)}</strong>
        ${joint.priorityMonitor ? `<em class="qc-focus-tag">重点</em>` : ""}
      </div>
      <div class="qc-joint-track-cell">
        <span class="qc-track-bound">${hasUrdf ? urdfLow.toFixed(2) : domainLow.toFixed(2)}</span>
        <div class="qc-joint-track" title="URDF [${hasUrdf ? `${urdfLow}, ${urdfHigh}` : "--"}] · 实测 [${obsMin}, ${obsMax}] · q01-q99 [${q01}, ${q99}] · mean ${mean}">
          <span class="qc-track-minmax" style="left:${minLeft}%;width:${minWidth}%"></span>
          <span class="qc-track-iqr" style="left:${qLeft}%;width:${qWidth}%"></span>
          <span class="qc-track-mean" style="left:${meanLeft}%"></span>
        </div>
        <span class="qc-track-bound right">${hasUrdf ? urdfHigh.toFixed(2) : domainHigh.toFixed(2)}</span>
      </div>
      <div class="qc-joint-nums">
        <span><small>q01–q99</small> ${joint.q01} ~ ${joint.q99}</span>
        <span><small>μ ± σ</small> ${joint.mean} ± ${joint.std}</span>
      </div>
      <div class="qc-joint-status">
        ${joint.nearLimit ? `<span class="qc-badge-warn">贴近限位</span>` : `<span class="qc-badge-ok">正常</span>`}
      </div>
    </div>
  `;
};

const renderQcReportTab = (selected, latestQc, qcDetail, activeQcJob, canEdit, otherDatasets) => {
  const excludedSet = new Set((selected.excludedEpisodes || []).map((n) => Number(n)));
  const reportDomain = qcDetail?.domain || latestQc?.domain || (selected.format === "robotwin-hdf5" ? "sim" : (selected.provider === "lerobot" || selected.format === "lerobot-v3" ? "real" : "sim"));
  const isReal = reportDomain === "real";
  const runToolbar = `
    <div class="ds-wb-toolbar">
      <div class="ds-wb-toolbar-info">
        ${latestQc
          ? `<strong>报告 ${escapeHtml(latestQc.id)}</strong>${domainBadge(reportDomain)}<span class="ds-meta-dot"></span><small>格式 ${escapeHtml(qcDetail?.structural?.format || selected.format || "--")} · H=${qcDetail?.actionHorizon || 50} · 夹爪 ${escapeHtml(gripperScaleLabel(qcDetail?.kinematics))}</small>`
          : `<strong>入库质检配置</strong>${domainBadge(reportDomain)}<small>${isReal ? "真机规则：检测时间戳掉帧、主从跟随误差、首尾静止死区、URDF 限位与 AV1 Contact Sheet" : "仿真规则：检测指令/scene_info 对齐、{A}×{color} 覆盖、夹爪/URDF 限位、Action-Chunk 与 Contact Sheet"}</small>`}
      </div>
      ${canEdit ? `<div class="ds-wb-toolbar-controls">
        <label class="qc-inline-field"><span>Action Horizon</span><input type="number" min="1" max="500" value="${Number(state.qcActionHorizon) || 50}" data-qc-horizon /></label>
        <label class="qc-inline-field"><span>对照集 (norm_stats)</span><select data-qc-ref-dataset><option value="">不对比</option>${otherDatasets.map((item) => `<option value="${escapeHtml(item.id)}" ${state.qcReferenceDatasetId === item.id ? "selected" : ""}>${escapeHtml(item.name || item.id)} (${escapeHtml(item.format || "hdf5")})</option>`).join("")}</select></label>
        <button type="button" class="primary-button" data-run-qc="${escapeHtml(selected.id)}" ${activeQcJob || selected.status !== "ready" ? "disabled" : ""}>${icon("activity")}${activeQcJob ? `质检中 ${activeQcJob.progress?.percent ?? 0}%` : (latestQc ? "重新质检" : "运行入库质检")}</button>
        ${activeQcJob ? `<button type="button" class="ghost-button compact" data-cancel-qc-job="${escapeHtml(activeQcJob.id)}">${icon("x")}取消</button>` : ""}
      </div>` : ""}
    </div>
  `;

  if (!latestQc) {
    return `${runToolbar}<section class="panel ds-wb-empty-panel"><div class="qc-empty-state"><span>${icon("activity")}</span><h3>尚未运行入库质检</h3><p>点击上方「运行入库质检」，系统将按${isReal ? "真机" : "仿真"}规则自动扫描所有 Episode，生成 L1–L3 指标、URDF 关节限位分布以及 L4 视觉 Contact Sheet。</p></div></section>`;
  }
  if (!qcDetail) {
    return `${runToolbar}<section class="panel ds-wb-empty-panel"><div class="qc-empty-state"><span>${icon("activity")}</span><h3>正在加载质检报告 ${escapeHtml(latestQc.id)}...</h3></div></section>`;
  }

  const summary = qcDetail.summary || latestQc.summary || {};
  const labels = qcDetail.labels || {};
  const distribution = qcDetail.distribution || {};
  const kinematics = qcDetail.kinematics || {};
  const telemetry = qcDetail.telemetry || {};
  const tsTel = telemetry.timestamp || {};
  const trackTel = telemetry.trackingError || {};
  const idleTel = telemetry.idleDeadtime || {};
  const chunk = qcDetail.actionChunk || {};
  const normAudit = qcDetail.normStatsAudit || {};
  const gripperMotion = kinematics.gripperMotionCounts || {};
  const gripperObsRange = Array.isArray(kinematics.gripperObservedRange) ? kinematics.gripperObservedRange : null;
  const joints = kinematics.joints || [];
  const combos = distribution.taskCombinations || [];
  const armSides = distribution.armSideCoverage || {};
  const labelErrorCount = (labels.placeholderErrors || 0) + (labels.sceneInfoMismatches || 0);
  const realPromptWarnings = labels.trivialPromptWarnings || 0;

  const motionTotal = Math.max(1, (gripperMotion.active || 0) + (gripperMotion.static || 0) + (gripperMotion.unknown || 0));
  const activePct = ((gripperMotion.active || 0) / motionTotal * 100).toFixed(1);
  const staticPct = ((gripperMotion.static || 0) / motionTotal * 100).toFixed(1);
  const unknownPct = ((gripperMotion.unknown || 0) / motionTotal * 100).toFixed(1);

  const validAnchorPct = (clamp01(chunk.validAnchorRate ?? summary.validAnchorRate ?? 0) * 100).toFixed(1);
  const clampPct = (clamp01(chunk.boundaryClampRate ?? summary.boundaryClampRate ?? 0) * 100).toFixed(1);
  const totalEpCount = Number(summary.episodeCount ?? 0);
  const failedEpCount = Number(summary.failedEpisodeCount ?? 0);
  const warnEpCount = Number(summary.warnEpisodeCount ?? Math.max(0, (summary.flaggedEpisodeCount ?? 0) - failedEpCount));
  const cleanEpCount = Number(summary.cleanEpisodeCount ?? Math.max(0, totalEpCount - failedEpCount - warnEpCount));
  const usableRate = summary.usableRate ?? (totalEpCount ? (totalEpCount - failedEpCount) / totalEpCount : 0);
  const cleanBarPct = totalEpCount ? (cleanEpCount / totalEpCount * 100).toFixed(1) : "0";
  const warnBarPct = totalEpCount ? (warnEpCount / totalEpCount * 100).toFixed(1) : "0";
  const deadtimePct = (clamp01(idleTel.deadtimeRate ?? 0) * 100).toFixed(1);
  const epLen = telemetry.episodeLength || {};
  const pvSummary = kinematics.physicsValidation || {};
  const endposeZ = kinematics.endposeZRange;
  const dropAlert = (tsTel.dropFrameCount || 0) > 0 || (tsTel.nonMonotonicCount || 0) > 0;
  const trackAlert = trackTel.checked && ((trackTel.p99Rad || 0) > 0.35 || (trackTel.maxRad || 0) > 0.8);
  const idleAlert = (idleTel.deadtimeRate || 0) > 0.35;

  const verdictTone = failedEpCount > 0 || latestQc.status === "failed"
    ? "error"
    : latestQc.status === "warn" || warnEpCount > 0
      ? "warn"
      : "ok";
  const verdictTitle = verdictTone === "ok"
    ? `0 项硬校验错误，0 项统计提示（共 ${totalEpCount} 条轨迹）`
    : verdictTone === "warn"
      ? `0 项硬错误（${totalEpCount - failedEpCount}/${totalEpCount} 条结构完整），检出 ${warnEpCount || (qcDetail.warnings?.length || 0)} 项数值提示`
      : `检出 ${failedEpCount} 条硬校验错误轨迹（结构 / NaN / 非单调时间戳等）`;
  const verdictHint = verdictTone === "ok"
    ? "结构完整性、数值健康、指令字段与 URDF 限位均未触发告警。"
    : verdictTone === "warn"
      ? (isReal
        ? `${realPromptWarnings ? `有 ${realPromptWarnings} 条轨迹指令 ≤3 字符（导出 v2.1 时支持统一覆写）；` : ""}${(idleTel.deadtimeRate || 0) > 0.15 ? `首尾静止帧占比 ${deadtimePct}%（导出 v2.1 时支持自动裁剪）。` : "下方列出全部客观统计指标，可在 Contact Sheet 人工抽检。"}`
        : "下方列出全部客观数值提示，可在 Contact Sheet 人工抽检并按需勾选排除。")
      : "可在「轨迹明细与排除」或 Contact Sheet 中勾选需跳过的轨迹，导出 LeRobot v2.1 时会自动排除且不修改源数据。";

  const fourthKpiCard = isReal
    ? `<article class="qc-wb-kpi-card ${dropAlert || realPromptWarnings > 0 ? "alert" : ""}">
        <div class="qc-wb-kpi-head"><small>真机帧率与指令质量</small><em>${telemetry.nominalFps ? `${telemetry.nominalFps} FPS 标称` : "真机遥测"}</em></div>
        <strong>${tsTel.effectiveFps != null ? `${tsTel.effectiveFps} FPS` : "--"}</strong>
        <div class="qc-mini-bar"><i class="${dropAlert ? "err" : "ok"}" style="width:${Math.max(10, 100 - (tsTel.dropFrameRate || 0) * 100).toFixed(1)}%"></i></div>
        <span>掉帧 ${tsTel.dropFrameCount || 0} 次 · 最大 dt ${tsTel.maxDtMs != null ? `${tsTel.maxDtMs}ms` : "--"}${realPromptWarnings ? ` · 占位指令 ${realPromptWarnings}` : ""}</span>
      </article>`
    : `<article class="qc-wb-kpi-card ${labelErrorCount > 0 ? "alert" : ""}">
        <div class="qc-wb-kpi-head"><small>L1 指令与场景校验</small><em>${labels.uniqueTaskCount || 0} 条唯一指令</em></div>
        <strong>${labelErrorCount === 0 ? "0 项错误" : `${labelErrorCount} 项错误`}</strong>
        <div class="qc-mini-bar"><i class="${labelErrorCount === 0 ? "ok" : "err"}" style="width:100%"></i></div>
        <span>占位符错误 ${labels.placeholderErrors || 0} · scene_info 错配 ${labels.sceneInfoMismatches || 0}</span>
      </article>`;

  const domainSpecificLeftContent = isReal
    ? `<div class="qc-real-telemetry-grid">
        <div class="qc-tel-tile ${dropAlert ? "warn" : ""}">
          <small>时间戳抖动 / 掉帧</small>
          <strong>${tsTel.dropFrameCount || 0} 次掉帧</strong>
          <span>P99 dt ${tsTel.p99DtMs != null ? `${tsTel.p99DtMs} ms` : "--"} · 峰值 ${tsTel.maxDtMs != null ? `${tsTel.maxDtMs} ms` : "--"}</span>
        </div>
        <div class="qc-tel-tile ${trackAlert ? "warn" : ""}">
          <small>主从跟随误差 |action - state|</small>
          <strong>${trackTel.checked ? `${trackTel.p99Rad} rad` : "--"}</strong>
          <span>${trackTel.checked ? `均值 ${trackTel.meanRad} · 峰值 ${trackTel.maxRad} rad` : "未检测到跟随通道"}</span>
        </div>
        <div class="qc-tel-tile ${idleAlert ? "warn" : ""}">
          <small>首尾静止等待死区</small>
          <strong>${deadtimePct}%</strong>
          <span>死区 ${idleTel.deadtimeFrames || 0} 帧 · 总静止帧 ${pct(idleTel.staticFrameRate)}</span>
        </div>
      </div>
      ${epLen.maxFrames ? `<div class="qc-sub-block">
        <small>轨迹长度分布</small>
        <div class="qc-chip-row">
          <span class="qc-chip">最短<b>${epLen.minFrames} 帧</b>${epLen.minDurationSec != null ? ` (${epLen.minDurationSec}s)` : ""}</span>
          <span class="qc-chip">中位<b>${epLen.medianFrames} 帧</b></span>
          <span class="qc-chip">最长<b>${epLen.maxFrames} 帧</b>${epLen.maxDurationSec != null ? ` (${epLen.maxDurationSec}s)` : ""}</span>
        </div>
      </div>` : ""}`
    : `${(pvSummary.checked > 0 || endposeZ) ? `<div class="qc-sub-block">
        <small>仿真物理与末端高度校验</small>
        <div class="qc-chip-row">
          ${pvSummary.checked > 0 ? `<span class="qc-chip ${pvSummary.failed > 0 ? "warn" : "ok"}">physics_validation<b>${pvSummary.passed}/${pvSummary.checked} 通过</b></span>` : ""}
          ${endposeZ ? `<span class="qc-chip ${endposeZ[0] < -0.02 ? "warn" : ""}">末端 Z 范围<b>${endposeZ[0]} ~ ${endposeZ[1]} m</b></span>` : ""}
          ${epLen.maxFrames ? `<span class="qc-chip">帧长范围<b>${epLen.minFrames} ~ ${epLen.maxFrames} 帧</b></span>` : ""}
        </div>
      </div>` : ""}
      <div class="qc-sub-block">
        <small>执行臂分布</small>
        <div class="qc-chip-row">
          ${Object.entries(armSides).length
            ? Object.entries(armSides).map(([side, count]) => `<span class="qc-chip">臂向 ${escapeHtml(side)}<b>${count}</b></span>`).join("")
            : `<span class="qc-chip">暂无臂向统计</span>`}
        </div>
      </div>
      ${combos.length ? `<div class="qc-sub-block">
        <small>任务组合覆盖（{A} × {color}，共 ${combos.length} 种）</small>
        <div class="qc-chip-row">${combos.slice(0, 24).map((item) => `<span class="qc-chip">${escapeHtml(item.combination)}<b>${item.count}</b></span>`).join("")}</div>
      </div>` : ""}`;

  return `
    ${runToolbar}

    <div class="qc-verdict-banner ${verdictTone}">
      <div class="qc-verdict-copy">
        <strong>${escapeHtml(verdictTitle)}</strong>
        <small>${escapeHtml(verdictHint)}</small>
      </div>
      <div class="qc-verdict-actions">
        ${canEdit && (failedEpCount > 0 || warnEpCount > 0) ? `<button type="button" class="ghost-button compact" data-asset-tab="contact">前往视觉复核</button>` : ""}
        ${canEdit && selected.status === "ready" && !isConvertedDataset(selected) ? `<button type="button" class="secondary-button compact" data-convert-dataset="${escapeHtml(selected.id)}">${isReal ? "清洗并导出 v2.1" : "导出 LeRobot v2.1"}</button>` : ""}
      </div>
    </div>

    <section class="qc-wb-kpis">
      <article class="qc-wb-kpi-card">
        <div class="qc-wb-kpi-head"><small>Episode 可用率</small><span class="qc-status-badge ${escapeHtml(latestQc.status || "passed")}">${escapeHtml(qcStatusLabel(latestQc.status))}</span></div>
        <strong>${pct(usableRate)}</strong>
        <div class="qc-mini-bar dual"><i class="ok" style="width:${cleanBarPct}%"></i><i class="warn" style="width:${warnBarPct}%"></i></div>
        <span>无告警 ${cleanEpCount} · 仅告警 ${warnEpCount} · 硬错误 ${failedEpCount} · 已排除 ${excludedSet.size}</span>
      </article>
      <article class="qc-wb-kpi-card">
        <div class="qc-wb-kpi-head"><small>Action-Chunk 有效锚点</small><em>H = ${qcDetail.actionHorizon || 50}</em></div>
        <strong>${pct(chunk.validAnchorRate ?? summary.validAnchorRate)}</strong>
        <div class="qc-mini-bar dual"><i class="info" style="width:${validAnchorPct}%"></i><i class="warn" style="width:${clampPct}%"></i></div>
        <span>有效窗口 ${validAnchorPct}% · 末尾 clamp ${clampPct}%</span>
      </article>
      <article class="qc-wb-kpi-card">
        <div class="qc-wb-kpi-head"><small>实测夹爪行程</small><em>通道观测极值</em></div>
        <strong>${gripperObsRange ? `${gripperObsRange[0]} ~ ${gripperObsRange[1]}` : "--"}</strong>
        <div class="qc-mini-bar dual"><i class="ok" style="width:${activePct}%"></i><i class="warn" style="width:${staticPct}%"></i></div>
        <span>行程变化 (Δ≥0.05) ${gripperMotion.active || 0} 条 · 无变化 ${gripperMotion.static || 0} 条</span>
      </article>
      ${fourthKpiCard}
    </section>

    <div class="qc-wb-two-col">
      <section class="panel qc-wb-card">
        <div class="panel-heading"><div><span>${isReal ? "真机夹爪行程与采集遥测" : "L1 / L2 夹爪行程与分布覆盖"}</span><small>${isReal ? "实测夹爪行程统计、时间戳稳定度、主从跟随与首尾静止占比" : "实测夹爪行程统计、左右臂分布与任务组合覆盖"}</small></div></div>
        <div class="qc-wb-card-body">
          <div class="qc-stacked-wrap">
            <div class="qc-stacked-bar" aria-label="夹爪通道变化统计">
              ${(gripperMotion.active || 0) ? `<i class="ok" style="width:${activePct}%" title="存在行程变化 (Δ≥0.05) ${gripperMotion.active}"></i>` : ""}
              ${(gripperMotion.static || 0) ? `<i class="warn" style="width:${staticPct}%" title="全程无变化 (Δ<0.05) ${gripperMotion.static}"></i>` : ""}
              ${(gripperMotion.unknown || 0) ? `<i class="muted" style="width:${unknownPct}%" title="无夹爪通道 ${gripperMotion.unknown}"></i>` : ""}
            </div>
            <div class="qc-stacked-legend">
              <span><i class="dot ok"></i>有行程变化 (Δ≥0.05) <b>${gripperMotion.active || 0}</b></span>
              <span><i class="dot warn"></i>全程无变化 (Δ&lt;0.05) <b>${gripperMotion.static || 0}</b></span>
              ${(gripperMotion.unknown || 0) ? `<span><i class="dot muted"></i>无夹爪通道 <b>${gripperMotion.unknown}</b></span>` : ""}
            </div>
          </div>

          ${domainSpecificLeftContent}
        </div>
      </section>

      <section class="panel qc-wb-card">
        <div class="panel-heading"><div><span>全局问题告警与跨集 norm_stats 审计</span><small>L1 结构 / L2 物理 / L3 对照集包络检测</small></div></div>
        <div class="qc-wb-card-body">
          ${(qcDetail.issues?.length || qcDetail.warnings?.length)
            ? `<div class="qc-alert-list">
                ${(qcDetail.issues || []).map((msg) => `<div class="qc-alert-item error">${icon("x")}<span>${escapeHtml(msg)}</span></div>`).join("")}
                ${(qcDetail.warnings || []).map((msg) => `<div class="qc-alert-item warn">${icon("activity")}<span>${escapeHtml(msg)}</span></div>`).join("")}
              </div>`
            : `<div class="qc-ok-banner">${icon("wifi")}<div><strong>未检出结构错误或全局告警</strong><small>所有 Episode 的指令对齐、夹爪闭合和关节限位均符合当前入库标准。</small></div></div>`}

          <div class="qc-sub-block">
            <small>L3 跨集 norm_stats 分布对照</small>
            ${normAudit.compared
              ? (normAudit.alerts?.length
                ? `<div class="qc-alert-list">${normAudit.alerts.map((a) => `<div class="qc-alert-item warn">${icon("activity")}<span>${escapeHtml(a.message)}</span></div>`).join("")}</div>`
                : `<div class="qc-ok-banner compact">${icon("wifi")}<span>相对对照集 ${escapeHtml(normAudit.referenceDatasetId || "")}，全部维度均落在 q01–q99 安全包络内。</span></div>`)
              : `<div class="qc-muted-hint">未指定对照集。可在上方「对照集 (norm_stats)」选择一个同任务基准数据集并重新质检，检查分布偏移。</div>`}
          </div>
        </div>
      </section>
    </div>

    ${joints.length ? `<section class="panel qc-wb-card qc-joint-tracks-card">
      <div class="panel-heading">
        <div><span>L2 关节分布与 URDF 物理限位可视化</span><small>按轴对比实测范围 [min, max]、主体分布 [q01, q99]、均值 μ 与 URDF 机械限位（J1/J2/J3 为重点防限位监控轴）</small></div>
        <div class="qc-track-legend">
          <span><i class="swatch minmax"></i>实测 [min, max]</span>
          <span><i class="swatch iqr"></i>主体 [q01, q99]</span>
          <span><i class="swatch mean"></i>均值 μ</span>
        </div>
      </div>
      <div class="qc-joint-tracks">
        ${joints.map(renderJointRangeTrack).join("")}
      </div>
    </section>` : ""}
  `;
};

const renderContactSheetTab = (selected, latestQc, qcDetail, canEdit) => {
  if (!latestQc || !qcDetail) {
    return `<section class="panel ds-wb-empty-panel"><div class="qc-empty-state"><span>${icon("monitor")}</span><h3>暂无 Contact Sheet 抽帧</h3><p>请先点击上方「运行入库质检」，系统会自动按相机视角抽取每条轨迹的 t0 / mid / end 关键帧，并将黑屏、模糊或异常帧置顶排序。</p></div></section>`;
  }
  const sheet = qcDetail.visualContactSheet || {};
  const cameras = sheet.cameras || [];
  const activeCamera = cameras.includes(state.qcContactCamera) ? state.qcContactCamera : (cameras[0] || "");
  const activeSlot = ["t0", "mid", "end"].includes(state.qcContactSlot) ? state.qcContactSlot : "t0";
  const excludedSet = new Set((selected.excludedEpisodes || []).map((n) => Number(n)));
  const episodesBySeq = new Map((qcDetail.episodes || []).map((ep) => [Number(ep.sequence), ep]));
  const allOrdered = (sheet.sortedSequences || []).length
    ? sheet.sortedSequences
    : (qcDetail.episodes || []).map((ep) => Number(ep.sequence));
  const orderedSequences = state.qcContactOnlyAnomaly
    ? allOrdered.filter((seq) => {
      const ep = episodesBySeq.get(Number(seq));
      return ep && ((ep.visualAnomalyScore || 0) > 0 || ep.status !== "passed" || excludedSet.has(Number(seq)));
    })
    : allOrdered;
  const slotLabels = { t0: "t0 首帧", mid: "mid 中段", end: "end 末帧" };

  return `
    <div class="ds-wb-toolbar">
      <div class="qc-contact-filters">
        <label class="qc-inline-field"><span>相机视角</span><select data-qc-contact-camera>${cameras.map((cam) => `<option value="${escapeHtml(cam)}" ${cam === activeCamera ? "selected" : ""}>${escapeHtml(cam)}</option>`).join("") || `<option value="">无图像视角</option>`}</select></label>
        <div class="qc-slot-tabs">${["t0", "mid", "end"].map((slot) => `<button type="button" class="qc-slot-tab ${slot === activeSlot ? "active" : ""}" data-qc-contact-slot="${slot}">${slotLabels[slot]}</button>`).join("")}</div>
        <label class="qc-exclude-toggle qc-filter-checkbox"><input type="checkbox" data-qc-only-anomaly ${state.qcContactOnlyAnomaly ? "checked" : ""} /><span>仅看异常或已排除</span></label>
      </div>
      ${canEdit ? `<div class="qc-contact-save">
        <button type="button" class="ghost-button compact" data-qc-select-flagged="${escapeHtml(selected.id)}">一键勾选异常项</button>
        <button type="button" class="primary-button" data-save-qc-review="${escapeHtml(selected.id)}">保存排除清单 (${excludedSet.size})</button>
      </div>` : ""}
    </div>

    <div class="qc-contact-note">共显示 ${orderedSequences.length} / ${allOrdered.length} 条轨迹（已按视觉异常分置顶排序）；勾选「标记排除」并保存后，转换 LeRobot v2.1 时会自动跳过，源 HDF5 保持只读。</div>

    ${orderedSequences.length ? `<div class="qc-contact-grid full-width">
      ${orderedSequences.map((seq) => {
        const ep = episodesBySeq.get(Number(seq));
        if (!ep) return "";
        const relPath = ep.thumbnails?.[activeCamera]?.[activeSlot] || null;
        const isExcluded = excludedSet.has(Number(seq));
        const hasAnomaly = (ep.visualAnomalyScore || 0) > 0 || ep.status !== "passed";
        return `<article class="qc-contact-card ${hasAnomaly ? "anomaly" : ""} ${isExcluded ? "excluded" : ""}">
          <div class="qc-contact-thumb">
            ${relPath ? `<img src="${api.getQcReportArtifactUrl(latestQc.id, relPath)}" alt="Episode ${seq} ${activeCamera} ${activeSlot}" loading="lazy" />` : `<div class="qc-thumb-empty">无抽帧</div>`}
            <span class="qc-thumb-badge">#${seq}</span>
            ${(ep.visualAnomalyScore || 0) > 0 ? `<span class="qc-thumb-alert">视觉异常 ${ep.visualAnomalyScore}</span>` : isExcluded ? `<span class="qc-thumb-alert excluded">已排除</span>` : ""}
          </div>
          <div class="qc-contact-meta">
            <strong>${ep.frames} 帧 · 夹爪 ${escapeHtml(formatGripperStroke(ep.gripper))}</strong>
            <small title="${escapeHtml(ep.instruction || "")}">${escapeHtml(ep.instruction || "--")}</small>
            ${ep.visualFlags?.length ? `<small class="qc-flag-text">${escapeHtml(ep.visualFlags.slice(0, 2).join(" / "))}</small>` : ""}
          </div>
          <div class="qc-contact-actions">
            ${canEdit ? `<label class="qc-exclude-toggle"><input type="checkbox" data-qc-exclude-seq="${seq}" ${isExcluded ? "checked" : ""} /><span>标记排除</span></label>` : "<span></span>"}
            <button type="button" class="ghost-button" data-qc-open-ep="${seq}" data-qc-dataset="${escapeHtml(selected.id)}">轨迹回放</button>
          </div>
        </article>`;
      }).join("")}
    </div>` : `<section class="panel ds-wb-empty-panel"><div class="qc-empty-state"><span>${icon("monitor")}</span><h3>当前筛选条件下无匹配轨迹</h3><p>取消勾选「仅看异常或已排除」即可查看全部抽帧卡片。</p></div></section>`}
  `;
};

const renderEpisodesTab = (selected, qcDetail, selectedEpisodes, canEdit) => {
  const excludedSet = new Set((selected.excludedEpisodes || []).map((n) => Number(n)));
  const isReal = (qcDetail?.domain || (selected.format === "lerobot-v3" || selected.provider === "lerobot" ? "real" : "sim")) === "real";
  const rows = qcDetail?.episodes?.length
    ? qcDetail.episodes.map((ep) => ({
      sequence: Number(ep.sequence),
      status: ep.status || "passed",
      gripper: ep.gripper || null,
      frames: ep.frames ?? 0,
      maxStepRad: ep.maxJointStepRad ?? null,
      idleRate: ep.chunk?.idleDeadtimeRate ?? null,
      trackingP99: ep.trackingError?.p99Rad ?? null,
      dropCount: ep.timestampTelemetry?.dropFrameCount ?? null,
      visualScore: ep.visualAnomalyScore || 0,
      visualFlags: ep.visualFlags || [],
      instruction: ep.instruction || "--",
      notes: [...(ep.issues || []), ...(ep.warnings || [])],
    }))
    : selectedEpisodes.map((ep, idx) => ({
      sequence: Number.isFinite(Number(ep.sequence)) ? Number(ep.sequence) : idx,
      status: ep.quality === "passed" ? "passed" : "pending",
      gripper: null,
      frames: ep.frames ?? 0,
      maxStepRad: null,
      idleRate: null,
      trackingP99: null,
      dropCount: null,
      visualScore: 0,
      visualFlags: [],
      instruction: ep.task || ep.taskName || selected.taskName || "--",
      notes: [],
    }));

  const flaggedCount = rows.filter((r) => r.status !== "passed" && r.status !== "pending").length;
  const excludedCount = rows.filter((r) => excludedSet.has(r.sequence)).length;
  const filter = ["all", "flagged", "excluded"].includes(state.qcEpisodeFilter) ? state.qcEpisodeFilter : "all";
  const filtered = rows.filter((r) => {
    if (filter === "flagged") return r.status !== "passed" && r.status !== "pending";
    if (filter === "excluded") return excludedSet.has(r.sequence);
    return true;
  });

  return `
    <div class="ds-wb-toolbar">
      <div class="asset-filters compact">
        <button type="button" class="asset-filter ${filter === "all" ? "active" : ""}" data-qc-ep-filter="all">全部轨迹<b>${rows.length}</b></button>
        <button type="button" class="asset-filter ${filter === "flagged" ? "active" : ""}" data-qc-ep-filter="flagged">质检异常<b>${flaggedCount}</b></button>
        <button type="button" class="asset-filter ${filter === "excluded" ? "active" : ""}" data-qc-ep-filter="excluded">已排除<b>${excludedCount}</b></button>
      </div>
      ${canEdit ? `<div class="ds-wb-toolbar-controls">
        <button type="button" class="ghost-button compact" data-qc-select-flagged="${escapeHtml(selected.id)}">一键勾选异常项</button>
        <button type="button" class="primary-button" data-save-qc-review="${escapeHtml(selected.id)}">保存排除清单 (${excludedSet.size})</button>
      </div>` : ""}
    </div>

    <section class="panel ds-table-panel">
      ${filtered.length ? `<div class="qc-table-wrap borderless"><table class="ds-table qc-ep-table">
        <thead><tr><th>Episode</th><th>质检状态</th><th>夹爪行程 (min–max)</th><th>帧数</th><th>${isReal ? "首尾死区 / 掉帧" : "最大单步跳变"}</th><th>${isReal ? "主从跟随 P99" : "视觉 / 告警"}</th><th>${isReal ? "告警 / 指令" : "指令文本"}</th>${canEdit ? `<th>排除</th>` : ""}<th class="align-right">操作</th></tr></thead>
        <tbody>
          ${filtered.map((row) => {
            const isExcluded = excludedSet.has(row.sequence);
            const statusClass = isExcluded ? "failed" : row.status === "passed" ? "passed" : row.status === "pending" ? "pending" : "warn";
            const statusText = isExcluded ? "已排除" : row.status === "passed" ? "通过" : row.status === "pending" ? "待质检" : "提示";
            const alertSummary = [...row.visualFlags, ...row.notes].slice(0, 2).join(" · ");
            return `<tr class="${isExcluded ? "row-excluded" : row.status !== "passed" && row.status !== "pending" ? "row-flagged" : ""}">
              <td><strong>#${row.sequence}</strong></td>
              <td><span class="qc-status-badge ${statusClass}">${statusText}</span></td>
              <td>${escapeHtml(formatGripperStroke(row.gripper))}</td>
              <td>${row.frames || "--"}</td>
              <td>${isReal ? `${row.idleRate != null ? pct(row.idleRate) : "--"} / ${row.dropCount != null ? `${row.dropCount} 帧` : "--"}` : (row.maxStepRad != null ? `${Number(row.maxStepRad).toFixed(3)} rad` : "--")}</td>
              <td class="qc-ep-alert-cell">${isReal ? (row.trackingP99 != null ? `${Number(row.trackingP99).toFixed(3)} rad` : "--") : (alertSummary ? `<span class="qc-flag-text">${escapeHtml(alertSummary)}</span>` : `<span class="muted">正常</span>`)}</td>
              <td class="qc-ep-instr-cell" title="${escapeHtml(alertSummary ? `${alertSummary} | ${row.instruction}` : row.instruction)}">${isReal && alertSummary ? `<span class="qc-flag-text">${escapeHtml(alertSummary)}</span>` : escapeHtml(row.instruction)}</td>
              ${canEdit ? `<td><label class="qc-exclude-toggle"><input type="checkbox" data-qc-exclude-seq="${row.sequence}" ${isExcluded ? "checked" : ""} /><span>排除</span></label></td>` : ""}
              <td class="align-right"><button type="button" class="ghost-button compact" data-qc-open-ep="${row.sequence}" data-qc-dataset="${escapeHtml(selected.id)}">轨迹回放</button></td>
            </tr>`;
          }).join("")}
        </tbody>
      </table></div>` : `<div class="qc-empty-state"><span>${icon("layers")}</span><h3>暂无符合条件的轨迹</h3></div>`}
    </section>
  `;
};

const renderOverviewFilesTab = (selected, selectedOwner, selectedEpisodes, selectedFiles, selectedSize, excludedCount) => `
  <div class="qc-wb-two-col">
    <section class="panel qc-wb-card">
      <div class="panel-heading"><div><span>元信息与数据血缘</span><small>${escapeHtml(selected.id)}</small></div></div>
      <div class="qc-wb-card-body">
        <div class="asset-detail-grid wb-meta-grid">
          <div><small>数据类型</small><strong>${escapeHtml(datasetKindLabel(selected))}</strong></div>
          <div><small>数据格式</small><strong>${escapeHtml(selected.format || "robotwin-hdf5")}</strong></div>
          <div><small>质检状态</small><strong>${escapeHtml(qcStatusLabel(selected.qcStatus))}</strong></div>
          <div><small>采集人</small><strong>${escapeHtml(selectedOwner)}</strong></div>
          <div><small>采集工位</small><strong>${escapeHtml(selected.stationId || "--")}</strong></div>
          <div><small>采集场景</small><strong>${escapeHtml(selected.taskName || "--")}</strong></div>
          <div><small>任务配置</small><strong>${escapeHtml(selected.taskConfig || "--")}</strong></div>
          <div><small>轨迹数量</small><strong>${selected.episodeCount || selectedEpisodes.length}${excludedCount ? `（已排除 ${excludedCount}）` : ""}</strong></div>
          <div><small>数据大小</small><strong>${formatBytes(selectedSize)}</strong></div>
          ${isConvertedDataset(selected) ? `<div><small>转换策略</small><strong>${escapeHtml(selected.conversionPolicy || selected.strategy || "--")}</strong></div><div><small>来源数据集</small><strong>${escapeHtml(selected.sourceDatasetName || selected.sourceDatasetId || "--")}</strong></div>` : ""}
        </div>
        ${excludedCount ? `<div class="asset-detail-note">${icon("layers")}人工复核已标记排除 ${excludedCount} 条轨迹（#${selected.excludedEpisodes.join(", #")}）；执行 HDF5 → LeRobot v2.1 转换时将自动跳过，源 HDF5 保持只读。</div>` : ""}
      </div>
    </section>

    <section class="panel qc-wb-card">
      <div class="panel-heading"><div><span>归档下载与文件清单</span><small>${selectedFiles.length ? `共 ${selectedFiles.length} 个文件` : "暂无文件"}</small></div></div>
      <div class="qc-wb-card-body">
        ${selectedFiles.length ? `
          <div class="asset-download-card">
            <span class="asset-download-icon">${icon("archive")}</span>
            <div class="asset-download-copy"><strong>完整数据集归档</strong><span>${selectedFiles.length} 个文件 · ${formatBytes(selectedSize)}</span><small>包含完整目录结构，已自动排除 .cache 缓存文件</small></div>
            <a class="asset-download-button" href="${api.getDatasetArchiveUrl(selected.id)}" download aria-label="下载完整数据集 ZIP">${icon("download")}<span>下载 ZIP</span></a>
          </div>
          <div class="ds-file-list">
            ${selectedFiles.slice(0, 15).map((file) => `<div class="ds-file-row"><span title="${escapeHtml(file.path)}">${escapeHtml(file.path)}</span><small>${formatBytes(file.sizeBytes || 0)}</small></div>`).join("")}
            ${selectedFiles.length > 15 ? `<div class="ds-file-more">其余 ${selectedFiles.length - 15} 个文件已折叠，下载 ZIP 可获取完整目录。</div>` : ""}
          </div>
        ` : `<div class="asset-file-empty">该数据集暂无可下载文件。</div>`}
      </div>
    </section>
  </div>
`;

const renderDatasetWorkbench = (selected) => {
  const datasets = state.datasets || [];
  const episodes = state.episodes || [];
  const qcReports = state.qcReports || [];
  const selectedEpisodes = state.assetEpisodes?.datasetId === selected.id
    ? state.assetEpisodes.items
    : episodes.filter((episode) => episode.datasetId === selected.id);
  const selectedFiles = state.assetFiles.length && state.assetDetailId === selected.id
    ? state.assetFiles
    : selected.manifest?.files || [];
  const selectedSize = selectedFiles.length
    ? selectedFiles.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0)
    : Number(selected.manifest?.totalBytes) || selectedEpisodes.reduce((sum, episode) => sum + (Number(episode.sizeBytes) || 0), 0);
  const selectedOwner = selected.requestedByName || selected.requestedBy || "--";
  const latestQc = qcReports.find((item) => item.id === selected.latestQcReportId || item.datasetId === selected.id) || null;
  const qcDetail = latestQc ? (state.qcReportCache?.[latestQc.id]?.detail || null) : null;
  const canEdit = ["admin", "operator"].includes(state.currentUser?.role);
  const activeConversionJob = (state.jobs || []).find((job) => job.kind === "dataset.conversion" && job.spec?.sourceDatasetId === selected.id && ["queued", "preparing", "running"].includes(job.status));
  const activeQcJob = (state.jobs || []).find((job) => job.kind === "dataset.qc" && job.spec?.datasetId === selected.id && ["queued", "preparing", "running"].includes(job.status));
  const canConvert = Boolean(selected.status === "ready" && !isConvertedDataset(selected) && canEdit);
  const excludedCount = (selected.excludedEpisodes || []).length;
  const otherDatasets = datasets.filter((item) => item.id !== selected.id && item.status === "ready");
  const detailTab = ["qc", "contact", "episodes", "overview"].includes(state.assetDetailTab) ? state.assetDetailTab : "qc";
  const epCount = selected.episodeCount || selectedEpisodes.length;

  return `
    <div class="ds-workbench">
      <div class="ds-wb-breadcrumb">
        <button type="button" class="ghost-button compact" data-dataset-workbench-back>${icon("chevron")}返回数据集列表</button>
        <span class="ds-wb-id-pill">${escapeHtml(selected.id)}</span>
        <span class="asset-status ${assetStatusClass(selected.status)}">${assetStatusLabel(selected.status)}</span>
        <span class="qc-status-badge ${escapeHtml(selected.qcStatus || "pending")}">质检：${escapeHtml(qcStatusLabel(selected.qcStatus))}</span>
      </div>

      <header class="ds-wb-header">
        <div class="ds-wb-title">
          <span class="asset-detail-icon ${assetStatusClass(selected.status)}">${icon("database")}</span>
          <div>
            <h1>${escapeHtml(selected.name)}</h1>
            <p>${escapeHtml(datasetKindLabel(selected))} · ${escapeHtml(selected.taskName || "--")} · 工位 ${escapeHtml(selected.stationId || "--")} · 格式 ${escapeHtml(selected.format || "robotwin-hdf5")} · ${epCount} 条轨迹 · ${formatBytes(selectedSize)}</p>
          </div>
        </div>
        <div class="ds-wb-actions">
          ${canEdit && selected.status === "ready" ? `<button type="button" class="secondary-button" data-run-qc="${escapeHtml(selected.id)}" ${activeQcJob ? "disabled" : ""}>${icon("activity")}${activeQcJob ? `质检中 ${activeQcJob.progress?.percent ?? 0}%` : (latestQc ? "重新质检" : "运行入库质检")}</button>` : ""}
          ${canConvert ? `<button type="button" class="primary-button" data-convert-dataset="${escapeHtml(selected.id)}" ${activeConversionJob ? "disabled" : ""}>${icon("layers")}${activeConversionJob ? `导出中 ${activeConversionJob.progress?.percent ?? 0}%` : (selected.format === "lerobot-v3" || excludedCount > 0 ? "清洗并导出 v2.1" : "转换为 LeRobot v2.1")}</button>` : ""}
          ${canEdit ? `<button type="button" class="ghost-button" data-rename-dataset="${escapeHtml(selected.id)}">${icon("settings")}重命名</button>` : ""}
          ${selectedFiles.length ? `<a class="ghost-button" href="${api.getDatasetArchiveUrl(selected.id)}" download>${icon("download")}下载 ZIP</a>` : ""}
        </div>
      </header>

      ${activeQcJob ? `<div class="ds-wb-job-banner">${icon("activity")}<div style="flex:1;min-width:0"><strong>入库质检执行中 (${escapeHtml(activeQcJob.id)})</strong><small>已扫描 ${activeQcJob.progress?.completed ?? 0} / ${activeQcJob.progress?.target ?? epCount} 条 Episode · ${activeQcJob.progress?.percent ?? 0}%</small></div>${canEdit ? `<button type="button" class="ghost-button compact" data-cancel-qc-job="${escapeHtml(activeQcJob.id)}">${icon("x")}取消</button>` : ""}</div>` : ""}
      ${activeConversionJob ? `<div class="ds-wb-job-banner">${icon("layers")}<div><strong>HDF5 → LeRobot v2.1 转换中 (${escapeHtml(activeConversionJob.id)})</strong><small>已完成 ${activeConversionJob.progress?.completed ?? 0} / ${activeConversionJob.progress?.target ?? epCount} 条 Episode · ${activeConversionJob.progress?.percent ?? 0}%</small></div></div>` : ""}

      <nav class="ds-wb-tabs" role="tablist" aria-label="数据集工作台视图">
        <button type="button" class="ds-wb-tab ${detailTab === "qc" ? "active" : ""}" data-asset-tab="qc">质检报告 (L1–L3)${latestQc ? `<span class="tab-pill ${escapeHtml(latestQc.status || "passed")}">${escapeHtml(qcStatusLabel(latestQc.status))}</span>` : ""}</button>
        <button type="button" class="ds-wb-tab ${detailTab === "contact" ? "active" : ""}" data-asset-tab="contact">Contact Sheet 巡检${excludedCount ? `<span class="tab-pill warn">排除 ${excludedCount}</span>` : ""}</button>
        <button type="button" class="ds-wb-tab ${detailTab === "episodes" ? "active" : ""}" data-asset-tab="episodes">轨迹明细与排除<span class="tab-pill">${epCount}</span></button>
        <button type="button" class="ds-wb-tab ${detailTab === "overview" ? "active" : ""}" data-asset-tab="overview">概览、血缘与文件<span class="tab-pill">${selectedFiles.length}</span></button>
      </nav>

      <div class="ds-wb-content">
        ${detailTab === "qc"
          ? renderQcReportTab(selected, latestQc, qcDetail, activeQcJob, canEdit, otherDatasets)
          : detailTab === "contact"
            ? renderContactSheetTab(selected, latestQc, qcDetail, canEdit)
            : detailTab === "episodes"
              ? renderEpisodesTab(selected, qcDetail, selectedEpisodes, canEdit)
              : renderOverviewFilesTab(selected, selectedOwner, selectedEpisodes, selectedFiles, selectedSize, excludedCount)}
      </div>
    </div>
  `;
};

export const renderAssetManagementPage = () => {
  const datasets = state.datasets || [];
  if (state.assetDetailId) {
    const selected = datasets.find((dataset) => dataset.id === state.assetDetailId);
    if (selected) return renderDatasetWorkbench(selected);
  }

  const listedDatasets = state.assetPageData ? (state.assetPageData.items || []) : datasets;
  const episodes = state.episodes || [];
  const qcReports = state.qcReports || [];
  const canEdit = ["admin", "operator"].includes(state.currentUser?.role);
  const readyCount = datasets.filter((dataset) => dataset.status === "ready").length;
  const collectingCount = datasets.filter((dataset) => dataset.status === "collecting").length;
  const partialCount = datasets.filter((dataset) => ["partial", "failed", "cancelled"].includes(dataset.status)).length;
  const totalBytes = datasets.reduce((sum, dataset) => sum + (
    Number(dataset.manifest?.totalBytes)
    || (dataset.manifest?.files || []).reduce((fileSum, file) => fileSum + (Number(file.sizeBytes) || 0), 0)
  ), 0);
  const keyword = state.assetSearch.trim().toLowerCase();
  const filteredDatasets = listedDatasets.filter((dataset) => {
    const matchesStatus = state.assetFilter === "all" || dataset.status === state.assetFilter;
    const haystack = `${dataset.id} ${dataset.name} ${dataset.stationId} ${dataset.taskName} ${dataset.taskConfig} ${datasetKindLabel(dataset)} ${dataset.sourceDatasetName || ""}`.toLowerCase();
    return matchesStatus && (!keyword || haystack.includes(keyword));
  });
  const filters = [
    ["all", "全部", datasets.length],
    ["ready", "已就绪", readyCount],
    ["collecting", "采集中", collectingCount],
    ["partial", "需检查", partialCount],
  ];

  return `
    <div class="page-heading asset-page-heading">
      <div><span class="eyebrow">DATA ASSETS & QC</span><h1>数据资产与质检</h1><p>点击任意数据集进入全宽质检工作台，查看 L1–L4 质检报告、Contact Sheet 视觉巡检与 LeRobot v2.1 格式转换。</p></div>
      <div class="asset-actions">${canEdit ? `<button class="primary-button" id="upload-dataset" ${state.assetUploading ? "disabled" : ""}>${icon("plus")}上传数据集</button><input id="dataset-upload-input" type="file" webkitdirectory multiple hidden />` : ""}<button class="ghost-button" id="refresh-assets">${icon("activity")}刷新数据</button></div>
    </div>
    ${renderBrowserUploadNotice()}

    <section class="ds-summary-strip" aria-label="数据资产概览">
      <div><small>数据集总数</small><strong>${datasets.length}</strong></div>
      <div><small>已登记轨迹</small><strong>${episodes.length}</strong></div>
      <div><small>已出质检报告</small><strong>${qcReports.length}</strong></div>
      <div><small>存储占用</small><strong>${formatBytes(totalBytes)}</strong></div>
    </section>

    <section class="panel ds-directory-panel">
      <div class="ds-directory-toolbar">
        <div class="asset-filters compact">${filters.map(([value, label, count]) => `<button class="asset-filter ${state.assetFilter === value ? "active" : ""}" data-asset-filter="${value}">${label}<b>${count}</b></button>`).join("")}</div>
        <label class="search-box asset-search">${icon("search")}<input id="asset-search" value="${escapeHtml(state.assetSearch)}" placeholder="搜索数据集名称、ID、任务或工位" /></label>
      </div>

      ${filteredDatasets.length ? `<div class="qc-table-wrap borderless"><table class="ds-table">
        <thead><tr><th>数据集名称 / 任务</th><th>格式与工位</th><th>轨迹 / 大小</th><th>资产状态</th><th>入库质检</th><th class="align-right">操作</th></tr></thead>
        <tbody>
          ${filteredDatasets.map((dataset) => {
            const datasetEpisodes = episodes.filter((episode) => episode.datasetId === dataset.id);
            const epCount = dataset.episodeCount || datasetEpisodes.length;
            const size = Number(dataset.manifest?.totalBytes)
              || (dataset.manifest?.files || []).reduce((fileSum, file) => fileSum + (Number(file.sizeBytes) || 0), 0)
              || datasetEpisodes.reduce((sum, episode) => sum + (Number(episode.sizeBytes) || 0), 0);
            const excludedCount = (dataset.excludedEpisodes || []).length;
            const latestQc = qcReports.find((item) => item.id === dataset.latestQcReportId || item.datasetId === dataset.id) || null;
            const activeQcJob = (state.jobs || []).find((job) => job.kind === "dataset.qc" && job.spec?.datasetId === dataset.id && ["queued", "preparing", "running"].includes(job.status));
            const activeConvJob = (state.jobs || []).find((job) => job.kind === "dataset.conversion" && job.spec?.sourceDatasetId === dataset.id && ["queued", "preparing", "running"].includes(job.status));
            const canConvert = Boolean(dataset.status === "ready" && !isConvertedDataset(dataset) && canEdit);
            return `<tr class="ds-table-row" data-open-dataset-workbench="${escapeHtml(dataset.id)}">
              <td class="ds-name-cell">
                <span class="asset-row-icon ${assetStatusClass(dataset.status)}">${icon("database")}</span>
                <div class="ds-name-copy">
                  <div class="ds-name-line">
                    <strong>${escapeHtml(dataset.name)}</strong>
                    <span class="data-kind-badge ${isConvertedDataset(dataset) ? "converted" : "source"}">${escapeHtml(datasetKindLabel(dataset))}</span>
                  </div>
                  <small>${escapeHtml(dataset.id)} · ${escapeHtml(dataset.taskName || "RoboTwin")}</small>
                </div>
              </td>
              <td>
                <div class="ds-cell-stack">
                  <span class="ds-format-pill">${escapeHtml(dataset.format || "robotwin-hdf5")}</span>
                  <small>工位 ${escapeHtml(dataset.stationId || "--")}</small>
                </div>
              </td>
              <td>
                <div class="ds-cell-stack">
                  <strong>${epCount} 条${excludedCount ? ` <em class="ds-excluded-tag">排除 ${excludedCount}</em>` : ""}</strong>
                  <small>${formatBytes(size)}</small>
                </div>
              </td>
              <td><span class="asset-status ${assetStatusClass(dataset.status)}">${assetStatusLabel(dataset.status)}</span></td>
              <td>
                <div class="ds-cell-stack">
                  ${activeQcJob
                    ? `<span class="qc-status-badge warn">质检中 ${activeQcJob.progress?.percent ?? 0}%</span>`
                    : `<span class="qc-status-badge ${escapeHtml(dataset.qcStatus || "pending")}">${escapeHtml(qcStatusLabel(dataset.qcStatus))}</span>`}
                  ${latestQc?.summary?.passRate != null ? `<small>通过率 ${pct(latestQc.summary.passRate)}</small>` : `<small>未运行</small>`}
                </div>
              </td>
              <td class="align-right ds-actions-cell">
                <button type="button" class="secondary-button compact" data-open-dataset-workbench="${escapeHtml(dataset.id)}">质检工作台</button>
                ${canConvert ? `<button type="button" class="ghost-button compact" data-convert-dataset="${escapeHtml(dataset.id)}" ${activeConvJob ? "disabled" : ""}>${activeConvJob ? `转换 ${activeConvJob.progress?.percent ?? 0}%` : "转 v2.1"}</button>` : ""}
                <a class="ghost-button compact" href="${api.getDatasetArchiveUrl(dataset.id)}" download data-stop-row-click>下载</a>
                ${canEdit ? `<button type="button" class="asset-row-delete compact" data-delete-dataset="${escapeHtml(dataset.id)}" aria-label="删除数据集 ${escapeHtml(dataset.name)}">${icon("x")}<span>删除</span></button>` : ""}
              </td>
            </tr>`;
          }).join("")}
        </tbody>
      </table></div>` : `<div class="asset-empty"><span>${icon("database")}</span><h2>${datasets.length ? "没有匹配的数据集" : "暂无数据集"}</h2><p>${datasets.length ? "调整搜索关键词或筛选条件后重试。" : "完成采集或上传真实数据后，数据集会显示在这里。"}</p></div>`}

      ${state.assetPageData.total > state.assetPageData.pageSize ? `<div class="asset-pagination"><button class="ghost-button" data-asset-page="prev" ${state.assetPageData.page <= 1 ? "disabled" : ""}>上一页</button><span>第 ${state.assetPageData.page} / ${Math.ceil(state.assetPageData.total / state.assetPageData.pageSize)} 页，共 ${state.assetPageData.total} 条</span><button class="ghost-button" data-asset-page="next" ${state.assetPageData.page >= Math.ceil(state.assetPageData.total / state.assetPageData.pageSize) ? "disabled" : ""}>下一页</button></div>` : ""}
    </section>
  `;
};

export const renderTrajectoryPage = () => {
  const episode = state.episodes.find((item) => item.id === state.trajectoryId);
  if (!episode) {
    const groups = new Map();
    state.episodes.forEach((item) => {
      const dataset = state.datasets.find((candidate) => candidate.id === item.datasetId);
      const key = item.datasetId || "unknown";
      if (!groups.has(key)) groups.set(key, { dataset, episodes: [] });
      groups.get(key).episodes.push(item);
    });
    const selectedGroup = state.trajectoryDatasetId ? groups.get(state.trajectoryDatasetId) : null;
    const datasetContent = [...groups.entries()].map(([datasetId, { dataset, episodes }]) => `<button class="trajectory-dataset-row" data-trajectory-dataset="${escapeHtml(datasetId)}"><span>${icon("database")}</span><span><strong>${escapeHtml(dataset?.name || datasetId || "未命名数据集")}</strong><small>${escapeHtml(dataset?.taskName || "未指定任务")} · ${escapeHtml(dataset?.stationId || "未知工位")} · ${episodes.length} 条轨迹</small></span><span class="trajectory-group-source">${escapeHtml(dataset?.dataKindLabel || trajectorySourceLabel(episodes[0]))}</span>${icon("chevron")}</button>`).join("");
    const episodeContent = selectedGroup ? `<section class="trajectory-dataset-group"><div class="trajectory-dataset-heading"><div><span class="eyebrow">DATASET</span><h2>${escapeHtml(selectedGroup.dataset?.name || state.trajectoryDatasetId)}</h2><p>${escapeHtml(selectedGroup.dataset?.taskName || "未指定任务")} · ${escapeHtml(selectedGroup.dataset?.stationId || "未知工位")} · ${selectedGroup.episodes.length} 条轨迹</p></div><span class="trajectory-group-source">${escapeHtml(selectedGroup.dataset?.dataKindLabel || trajectorySourceLabel(selectedGroup.episodes[0]))}</span></div><div class="trajectory-picker-list">${selectedGroup.episodes.map((item) => `<button class="trajectory-picker-row" data-trajectory="${escapeHtml(item.id)}"><span>${icon("layers")}</span><span><strong>${escapeHtml(item.id)}</strong><small>${escapeHtml(item.task || item.taskName || selectedGroup.dataset?.taskName || "未命名任务")} · ${item.frames || 0} 帧 · ${formatDuration(item.durationSeconds)} · ${trajectorySourceLabel(item)}${item.conversionPolicy ? ` · ${escapeHtml(item.conversionPolicy)}` : ""}</small></span>${icon("chevron")}</button>`).join("")}</div></section>` : datasetContent;
    const title = selectedGroup ? "选择轨迹" : "轨迹回放与检查";
    const back = selectedGroup ? `<button class="ghost-button" data-trajectory-picker-back>${icon("chevron")}返回数据集</button>` : `<button class="ghost-button" data-overview-route="datasets">${icon("database")}返回数据资产</button>`;
    return `<div class="trajectory-inspection-page trajectory-picker-page"><div class="page-heading"><div><span class="eyebrow">TRAJECTORY INSPECTION</span><h1>${title}</h1><p>${selectedGroup ? "选择一个 Episode 进入多视角轨迹回放。" : "先选择数据集，再查看其中的 Episode。"}</p></div>${back}</div>${selectedGroup ? "" : `<section class="trajectory-picker-summary"><div><small>数据集</small><strong>${groups.size}</strong></div><div><small>可检查轨迹</small><strong>${state.episodes.length}</strong></div><div><small>当前来源</small><strong>仿真 / 真机 / DAgger</strong></div></section>`}<div class="trajectory-picker-scroll">${episodeContent || `<section class="panel trajectory-picker-panel"><div class="table-empty"><span>${icon("layers")}</span><strong>暂无采集轨迹</strong><small>完成采集或上传数据集后，Episode 会显示在这里。</small></div></section>`}</div></div>`;
  }
  const job = state.jobs.find((item) => item.id === episode.jobId);
  const dataset = state.datasets.find((item) => item.id === episode.datasetId);
  const videoFiles = episodeVideoFiles(episode);
  const mapping = job?.spec?.cameraMapping || {};
  const cameras = Object.entries(mapping).map(([role, serial]) => ({ role, serial }));
  const roleLabels = { wrist: "腕部相机", left_wrist: "左腕相机", right_wrist: "右腕相机", top: "顶部相机" };
  const videoEntries = episodeVideoEntries(episode, videoFiles, cameras, roleLabels);
  const selectedVideo = videoEntries[state.trajectoryVideoIndex % Math.max(videoEntries.length, 1)] || null;
  const frameCount = Number(episode.frames) || 0;
  const duration = Number(episode.durationSeconds) || 0;
  const hasTrajectory = Boolean(episode.artifacts?.trajectoryPath || episode.artifacts?.hdf5Path || ["lerobot-v2.1", "lerobot-v3"].includes(episode.artifacts?.format || dataset?.format));
  const hasVideo = videoFiles.length > 0 || Boolean((episode.artifacts?.videos || []).length || episode.artifacts?.videoPath);
  return `<div class="trajectory-inspection-page" data-trajectory-page="${escapeHtml(episode.id)}">
    <div class="page-heading"><div><span class="eyebrow">TRAJECTORY INSPECTION</span><h1>${escapeHtml(episode.id)}</h1><p>${escapeHtml(dataset?.name || episode.datasetId || "未命名数据集")} · ${escapeHtml(episode.taskName || episode.task || "未命名任务")} · ${escapeHtml(episode.stationId || "未知工位")} · ${trajectorySourceLabel(episode)}</p></div><button class="ghost-button" data-trajectory-back>${icon("chevron")}返回轨迹检查</button></div>
    <section class="trajectory-summary-bar"><div><small>Episode</small><strong>${escapeHtml(String(episode.sequence ?? "--"))}</strong></div><div><small>数据来源</small><strong>${trajectorySourceLabel(episode)}</strong></div><div><small>帧数</small><strong data-inspection-frame-count>${frameCount || "--"}</strong></div><div><small>时长</small><strong>${formatDuration(duration)}</strong></div><div><small>采集帧率</small><strong>${frameCount && duration ? `${(frameCount / duration).toFixed(1)} FPS` : "--"}</strong></div><div><small>相机</small><strong>${videoFiles.length} 路</strong></div></section>
    <div class="trajectory-inspection-grid">
      <section class="panel inspection-plot-panel"><div class="panel-heading"><div><span>三维轨迹</span><small>与底部时间轴联动</small></div>${trajectoryStatus(hasTrajectory, hasTrajectory ? "轨迹数据已登记" : "三维轨迹未扫描")}</div><div class="inspection-3d-stage" data-inspection-viewer><div class="capture-camera-empty">${icon("activity")}<strong>${hasTrajectory ? "正在加载三维轨迹" : "三维轨迹数据不可用"}</strong><small>${hasTrajectory ? "当前帧位置将随时间轴更新" : "不影响其他数据区域继续展示"}</small></div></div></section>
      <div class="trajectory-side-column">
        <section class="panel inspection-video-panel"><div class="panel-heading"><div><span>相机图像 / 视频</span><small data-inspection-video-label>${selectedVideo ? `${escapeHtml(selectedVideo.label)} · ${escapeHtml(selectedVideo.serial)}` : "没有可用视频"}</small></div><div class="inspection-video-actions">${videoEntries.length > 1 ? `<button class="ghost-button" data-video-switch>切换视频</button>` : ""}${trajectoryStatus(hasVideo, hasVideo ? `${videoEntries.length} 路视频` : "视频未找到")}</div></div><div class="inspection-camera-grid">${selectedVideo?.file ? `<video class="inspection-video" data-inspection-video playsinline muted preload="auto" src="${datasetFileUrl(episode.datasetId, selectedVideo.file.path)}"></video>` : `<div class="inspection-video-empty large">${icon("monitor")}<strong>视频未找到</strong><span>数据集清单中没有对应 Episode 视频</span></div>`}</div></section>
        <section class="panel inspection-quality-panel"><div class="panel-heading"><div><span>数据完整性</span><small>采集数据检查简报</small></div><span class="status-chip ok">检查</span></div><div class="inspection-quality-grid" data-inspection-quality><div class="inspection-quality-empty">正在计算数据完整性</div></div></section>
      </div>
    </div>
    <section class="panel inspection-timeline-panel"><div class="inspection-timeline-meta"><span><strong data-inspection-frame>第 0 帧</strong> / ${frameCount || "--"}</span><span><strong data-inspection-time>00:00.0</strong> / ${formatDuration(duration)}</span><span>轨迹：${trajectoryStatus(hasTrajectory, hasTrajectory ? "可用" : "缺失")} · 视频：${trajectoryStatus(hasVideo, hasVideo ? "可用" : "缺失")}</span></div><input class="inspection-range" data-inspection-range type="range" min="0" max="${Math.max(frameCount - 1, 0)}" value="0" ${frameCount ? "" : "disabled"} /><div class="inspection-controls"><button class="primary-button" data-inspection-play>${icon("play")}播放</button><span>当前帧变化时，三维视图和视频窗口同步更新。</span></div></section>
  </div>`;
};

let latestQcRefreshData = null;
let qcCancelDelegated = false;

const cancelQcJobFromButton = async (button) => {
  const jobId = button?.dataset?.cancelQcJob;
  if (!jobId || button.disabled) return;
  button.disabled = true;
  try {
    await api.stopJob(jobId);
    showToast(`已取消质检任务 ${jobId}`);
    await latestQcRefreshData?.({ silent: true, forceRender: true });
  } catch (error) {
    showToast(`取消质检任务失败：${error.message}`);
    button.disabled = false;
  }
};

const ensureQcCancelDelegation = () => {
  if (qcCancelDelegated || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  qcCancelDelegated = true;
  document.addEventListener("click", (event) => {
    const button = event.target?.closest?.("[data-cancel-qc-job]");
    if (!button || button.dataset.cancelBound === "1") return;
    event.stopPropagation();
    void cancelQcJobFromButton(button);
  });
};
ensureQcCancelDelegation();

export const bindDatasetQcCancelEvents = ({ refreshData } = {}) => {
  if (refreshData) latestQcRefreshData = refreshData;
  ensureQcCancelDelegation();
  if (typeof document === "undefined") return;
  document.querySelectorAll("[data-cancel-qc-job]").forEach((button) => {
    if (button.dataset.cancelBound === "1") return;
    button.dataset.cancelBound = "1";
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      void cancelQcJobFromButton(button);
    });
  });
};
