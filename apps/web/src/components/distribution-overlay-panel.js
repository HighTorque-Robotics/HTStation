import { escapeHtml, icon, showToast } from "../ui-helpers.js";

const overlayCache = new Map();
const overlayErrors = new Map();
const inFlightRequests = new Map();
const selectedRefByRun = new Map();
const focusRolloutByRun = new Map();

const normalizeDatasetKey = (datasetId) => (
  typeof datasetId === "string" && datasetId.trim() && datasetId.trim() !== "auto"
    ? datasetId.trim()
    : null
);

const cacheKeyFor = (evalRunId, datasetId = null) => (
  `${evalRunId}::${normalizeDatasetKey(datasetId) || "auto"}`
);

const clamp01 = (value) => Math.max(0, Math.min(1, Number.isFinite(Number(value)) ? Number(value) : 0));

const formatPct = (value) => (
  typeof value === "number" && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : "--"
);

const formatNum = (value, digits = 3) => (
  typeof value === "number" && Number.isFinite(value) ? Number(value).toFixed(digits) : "--"
);

const rolloutOutcomeBadge = (ro) => {
  if (ro.success === true) {
    return `<span class="qc-status-badge passed">${ro.zeroInterventionSuccess || (ro.humanSteps || 0) === 0 ? "自主成功" : "协同成功"}</span>`;
  }
  if (ro.success === false) {
    return `<span class="qc-status-badge failed">失败</span>`;
  }
  return `<span class="qc-status-badge warn">待判定</span>`;
};

const rolloutOutcomeText = (ro) => {
  if (ro.success === true) return ro.zeroInterventionSuccess || (ro.humanSteps || 0) === 0 ? "自主成功" : "协同成功";
  if (ro.success === false) return "失败";
  return "待判定";
};

export const invalidateDistributionOverlayCache = (evalRunId = null) => {
  if (!evalRunId) {
    overlayCache.clear();
    overlayErrors.clear();
    inFlightRequests.clear();
    return;
  }
  const prefix = `${evalRunId}::`;
  for (const key of [...overlayCache.keys()]) {
    if (key.startsWith(prefix)) overlayCache.delete(key);
  }
  for (const key of [...overlayErrors.keys()]) {
    if (key.startsWith(prefix)) overlayErrors.delete(key);
  }
  for (const key of [...inFlightRequests.keys()]) {
    if (key.startsWith(prefix)) inFlightRequests.delete(key);
  }
};

export const ensureDistributionOverlayLoaded = (evalRunId, options = {}) => {
  if (!evalRunId) return Promise.resolve(null);
  const { renderAndBind } = options;
  const hasExplicitDataset = Object.prototype.hasOwnProperty.call(options, "datasetId");
  if (hasExplicitDataset) {
    selectedRefByRun.set(evalRunId, normalizeDatasetKey(options.datasetId));
  }
  const activeDatasetId = hasExplicitDataset
    ? normalizeDatasetKey(options.datasetId)
    : (selectedRefByRun.get(evalRunId) ?? null);
  const key = cacheKeyFor(evalRunId, activeDatasetId);

  if (overlayCache.has(key)) {
    return Promise.resolve(overlayCache.get(key));
  }
  if (overlayErrors.has(key)) {
    return Promise.resolve(null);
  }
  if (inFlightRequests.has(key)) {
    return inFlightRequests.get(key);
  }

  const params = new URLSearchParams();
  if (activeDatasetId) params.set("datasetId", activeDatasetId);
  const qs = params.toString();
  const url = `/api/v1/eval-runs/${encodeURIComponent(evalRunId)}/distribution-overlay${qs ? `?${qs}` : ""}`;

  const promise = fetch(url, {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  })
    .then(async (response) => {
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload?.error?.message || `加载分布对比失败（${response.status}）`);
      }
      const data = payload?.data ?? payload;
      overlayErrors.delete(key);
      overlayCache.set(key, data);
      renderAndBind?.();
      return data;
    })
    .catch((error) => {
      const message = error?.message || "加载分布包络对比失败";
      overlayErrors.set(key, message);
      showToast(message);
      renderAndBind?.();
      return null;
    })
    .finally(() => {
      inFlightRequests.delete(key);
    });

  inFlightRequests.set(key, promise);
  return promise;
};

const findLastCachedOverlayForRun = (evalRunId) => {
  const prefix = `${evalRunId}::`;
  for (const [key, val] of overlayCache.entries()) {
    if (key.startsWith(prefix) && val) return val;
  }
  return null;
};

const renderToolbar = (evalRunId, overlay, activeDatasetId, activeFocusRolloutId) => {
  const fallbackOverlay = overlay || findLastCachedOverlayForRun(evalRunId);
  const candidateDatasets = fallbackOverlay?.candidateDatasets || [];
  const hasModelStatsFile = Boolean(fallbackOverlay?.hasModelStatsFile || activeDatasetId === "__model_stats__");
  const rollouts = overlay?.rollouts || [];

  return `
    <div class="ds-wb-toolbar" style="flex-wrap:wrap;gap:12px;">
      <div class="ds-wb-toolbar-controls" style="flex-wrap:wrap;gap:12px;">
        <label class="qc-inline-field">
          <span>参照基线</span>
          <select data-ood-ref-dataset>
            <option value="" ${!activeDatasetId ? "selected" : ""}>自动（模型绑定 norm_stats / 训练集）</option>
            ${hasModelStatsFile ? `<option value="__model_stats__" ${activeDatasetId === "__model_stats__" ? "selected" : ""}>模型统计文件 (dataset_statistics / norm_stats)</option>` : ""}
            ${candidateDatasets.map((ds) => `<option value="${escapeHtml(ds.id)}" ${activeDatasetId === ds.id ? "selected" : ""}>${escapeHtml(ds.name || ds.id)}${ds.format ? ` (${escapeHtml(ds.format)})` : ""}</option>`).join("")}
          </select>
        </label>
        <label class="qc-inline-field">
          <span>叠加对象</span>
          <select data-ood-focus-rollout ${rollouts.length === 0 ? "disabled" : ""}>
            <option value="" ${!activeFocusRolloutId ? "selected" : ""}>全部 Rollout 聚合分布${rollouts.length ? ` (${rollouts.length} 条)` : ""}</option>
            ${rollouts.map((ro) => `<option value="${escapeHtml(ro.rolloutId)}" ${activeFocusRolloutId === ro.rolloutId ? "selected" : ""}>${escapeHtml(ro.rolloutId)} · ${rolloutOutcomeText(ro)} · 越界 ${formatPct(ro.outOfEnvelopeRate)}</option>`).join("")}
          </select>
        </label>
        ${activeFocusRolloutId ? `<button type="button" class="ghost-button compact" data-ood-pick-rollout="">恢复全部聚合</button>` : ""}
      </div>
      <small class="qc-save-hint">100% 客观分位数与步数统计：仅陈述实测关节状态相对参照区间的位置关系</small>
    </div>
  `;
};

const renderDualBandJointRow = (joint, evalStats, envShort) => {
  const ref = joint.reference || {};
  const hasEval = evalStats && evalStats.min != null && evalStats.max != null;
  const refMin = Number(ref.min ?? ref.low ?? 0);
  const refLow = Number(ref.low ?? refMin);
  const refHigh = Number(ref.high ?? refLow);
  const refMax = Number(ref.max ?? refHigh);
  const refMean = typeof ref.mean === "number" && Number.isFinite(ref.mean) ? ref.mean : null;

  const evMin = hasEval ? Number(evalStats.min) : refLow;
  const evQ05 = hasEval ? Number(evalStats.q05 ?? evalStats.min) : refLow;
  const evMedian = hasEval ? Number(evalStats.median ?? evQ05) : refLow;
  const evQ95 = hasEval ? Number(evalStats.q95 ?? evalStats.max) : refHigh;
  const evMax = hasEval ? Number(evalStats.max) : refHigh;
  const outRate = Number(evalStats?.outOfEnvelopeRate ?? 0);
  const isOut = hasEval && outRate > 0;

  let domainLow = Math.min(refMin, refLow, evMin);
  let domainHigh = Math.max(refMax, refHigh, evMax);
  if (domainHigh - domainLow < 1e-4) {
    domainLow -= 0.05;
    domainHigh += 0.05;
  } else {
    const pad = (domainHigh - domainLow) * 0.04;
    domainLow -= pad;
    domainHigh += pad;
  }
  const span = Math.max(domainHigh - domainLow, 1e-5);
  const toPct = (v) => clamp01((v - domainLow) / span) * 100;

  const refBandLeft = toPct(refLow).toFixed(2);
  const refBandWidth = Math.max(0.8, toPct(refHigh) - toPct(refLow)).toFixed(2);
  const refMinLeft = toPct(refMin).toFixed(2);
  const refMinMaxWidth = Math.max(0.8, toPct(refMax) - toPct(refMin)).toFixed(2);
  const refMeanLeft = refMean !== null ? toPct(refMean).toFixed(2) : null;

  const evMinLeft = toPct(evMin).toFixed(2);
  const evMaxLeft = toPct(evMax).toFixed(2);
  const evWhiskerWidth = Math.max(0.4, toPct(evMax) - toPct(evMin)).toFixed(2);
  const evBarLeft = toPct(evQ05).toFixed(2);
  const evBarWidth = Math.max(1.0, toPct(evQ95) - toPct(evQ05)).toFixed(2);
  const evMedianLeft = toPct(evMedian).toFixed(2);

  const fgGradient = isOut
    ? "linear-gradient(90deg, #f59e0b, #fbbf24)"
    : "linear-gradient(90deg, #10b981, #34d399)";
  const whiskerColor = isOut ? "rgba(251, 191, 36, 0.88)" : "rgba(52, 211, 153, 0.85)";
  const statusBadge = !hasEval
    ? `<span class="qc-status-badge warn">无数据</span>`
    : isOut
      ? `<span class="qc-badge-warn">越界 ${formatPct(outRate)}</span>`
      : `<span class="qc-badge-ok">越界 0.0%</span>`;

  const tooltip = [
    `${joint.name}`,
    `参照 ${envShort}: [${formatNum(refLow, 4)}, ${formatNum(refHigh, 4)}] (min~max: [${formatNum(refMin, 4)}, ${formatNum(refMax, 4)}]${refMean !== null ? `, mean: ${formatNum(refMean, 4)}` : ""})`,
    hasEval
      ? `实测 q05~q95: [${formatNum(evQ05, 4)}, ${formatNum(evQ95, 4)}] (median: ${formatNum(evMedian, 4)}, min~max: [${formatNum(evMin, 4)}, ${formatNum(evMax, 4)}])`
      : "实测无步数",
    hasEval ? `越界步占比: ${formatPct(outRate)}${evalStats.outOfEnvelopeSteps != null && evalStats.totalSteps != null ? ` (${evalStats.outOfEnvelopeSteps}/${evalStats.totalSteps})` : ""}` : "",
  ].filter(Boolean).join(" · ");

  return `
    <div class="qc-joint-row ${isOut ? "alert" : ""}" style="grid-template-columns: 92px minmax(240px, 1fr) 330px 108px;">
      <div class="qc-joint-name">
        <strong>${escapeHtml(joint.name)}</strong>
      </div>
      <div class="qc-joint-track-cell">
        <span class="qc-track-bound">${formatNum(Math.min(refMin, evMin), 2)}</span>
        <div class="qc-joint-track" style="height:18px;border-radius:6px;background:rgba(8,12,18,0.82);" title="${escapeHtml(tooltip)}">
          <span style="position:absolute;top:2px;bottom:2px;left:${refMinLeft}%;width:${refMinMaxWidth}%;background:rgba(56,189,248,0.10);border-radius:3px;"></span>
          <span style="position:absolute;top:1px;bottom:1px;left:${refBandLeft}%;width:${refBandWidth}%;background:rgba(56,189,248,0.26);border:1px solid rgba(56,189,248,0.62);border-radius:4px;"></span>
          ${refMeanLeft !== null ? `<span style="position:absolute;top:1px;bottom:1px;left:${refMeanLeft}%;width:1.5px;background:rgba(125,211,252,0.7);"></span>` : ""}
          ${hasEval ? `
            <span style="position:absolute;top:8px;height:2px;left:${evMinLeft}%;width:${evWhiskerWidth}%;background:${whiskerColor};"></span>
            <span style="position:absolute;top:5px;height:8px;width:2px;margin-left:-1px;left:${evMinLeft}%;background:${whiskerColor};"></span>
            <span style="position:absolute;top:5px;height:8px;width:2px;margin-left:-1px;left:${evMaxLeft}%;background:${whiskerColor};"></span>
            <span style="position:absolute;top:5px;bottom:5px;left:${evBarLeft}%;width:${evBarWidth}%;background:${fgGradient};border-radius:3px;box-shadow:0 1px 4px rgba(0,0,0,0.45);"></span>
            <span style="position:absolute;top:4px;bottom:4px;width:2px;margin-left:-1px;left:${evMedianLeft}%;background:#ffffff;border-radius:1px;"></span>
          ` : ""}
        </div>
        <span class="qc-track-bound right">${formatNum(Math.max(refMax, evMax), 2)}</span>
      </div>
      <div class="qc-joint-nums" style="grid-template-columns: 1fr 1fr;gap:10px;">
        <span><small>参照 ${escapeHtml(envShort)}</small>${formatNum(refLow, 3)} ~ ${formatNum(refHigh, 3)}</span>
        <span><small>实测 min~max</small>${hasEval ? `${formatNum(evMin, 3)} ~ ${formatNum(evMax, 3)}` : "--"}</span>
      </div>
      <div class="qc-joint-status">
        ${statusBadge}
      </div>
    </div>
  `;
};

export const renderDistributionOverlayTab = (run) => {
  const evalRunId = typeof run === "string" ? run : run?.id;
  if (!evalRunId) {
    return `<section class="panel ds-wb-empty-panel"><div class="qc-empty-state"><span>${icon("layers")}</span><h3>未选择评测批次</h3></div></section>`;
  }

  const activeDatasetId = selectedRefByRun.get(evalRunId) ?? null;
  const key = cacheKeyFor(evalRunId, activeDatasetId);
  const overlay = overlayCache.get(key) || null;
  const errMsg = overlayErrors.get(key) || null;

  const rawFocusId = focusRolloutByRun.get(evalRunId) || "";
  const focusedRollout = overlay?.available && rawFocusId
    ? (overlay.rollouts || []).find((ro) => ro.rolloutId === rawFocusId) || null
    : null;
  const activeFocusRolloutId = focusedRollout ? focusedRollout.rolloutId : "";

  const toolbarHtml = renderToolbar(evalRunId, overlay, activeDatasetId, activeFocusRolloutId);

  if (errMsg && !overlay) {
    return `
      <div class="ood-overlay-panel" data-ood-overlay-root="${escapeHtml(evalRunId)}">
        ${toolbarHtml}
        <section class="panel ds-wb-empty-panel">
          <div class="qc-empty-state">
            <span>${icon("activity")}</span>
            <h3>分布包络计算请求失败</h3>
            <p>${escapeHtml(errMsg)}</p>
            <button type="button" class="secondary-button compact" data-ood-retry>重新加载</button>
          </div>
        </section>
      </div>
    `;
  }

  if (!overlay) {
    return `
      <div class="ood-overlay-panel" data-ood-overlay-root="${escapeHtml(evalRunId)}">
        ${toolbarHtml}
        <section class="panel ds-wb-empty-panel">
          <div class="qc-empty-state">
            <span>${icon("layers")}</span>
            <h3>正在计算实测状态与参照训练集 q01–q99 包络对比...</h3>
          </div>
        </section>
      </div>
    `;
  }

  if (!overlay.available) {
    return `
      <div class="ood-overlay-panel" data-ood-overlay-root="${escapeHtml(evalRunId)}">
        ${toolbarHtml}
        <section class="panel ds-wb-empty-panel">
          <div class="qc-empty-state">
            <span>${icon("database")}</span>
            <h3>暂无可用分布对照基线或轨迹数据</h3>
            <p>${escapeHtml(overlay.reason || "请选择含 stats.json / 已完成质检的数据集，或在模型上绑定 dataset_statistics.json")}</p>
          </div>
        </section>
      </div>
    `;
  }

  const envShort = overlay.envelopeType === "min_max" ? "min~max" : "q01~q99";
  const envBracket = overlay.envelopeType === "min_max" ? "[min, max]" : "[q01, q99]";
  const joints = overlay.joints || [];
  const rollouts = overlay.rollouts || [];

  const activeTotalSteps = focusedRollout ? focusedRollout.totalSteps : (overlay.totalEvalSteps || 0);
  const activeOutRate = focusedRollout ? focusedRollout.outOfEnvelopeRate : (overlay.overallOutOfEnvelopeRate || 0);
  const activeOutSteps = focusedRollout
    ? focusedRollout.outOfEnvelopeSteps
    : rollouts.reduce((sum, ro) => sum + (ro.outOfEnvelopeSteps || 0), 0);

  const focusedJointMap = focusedRollout
    ? new Map((focusedRollout.joints || []).map((j) => [j.name, j]))
    : null;

  const perJointView = joints.map((joint) => {
    if (!focusedJointMap) {
      return { joint, evalStats: joint.eval };
    }
    const roJ = focusedJointMap.get(joint.name);
    return {
      joint,
      evalStats: roJ ? { ...roJ, totalSteps: focusedRollout.totalSteps } : null,
    };
  });

  let highestJoint = null;
  for (const { joint, evalStats } of perJointView) {
    const rate = Number(evalStats?.outOfEnvelopeRate ?? 0);
    if (rate > 0 && (!highestJoint || rate > highestJoint.rate)) {
      highestJoint = {
        name: joint.name,
        rate,
        steps: evalStats?.outOfEnvelopeSteps ?? null,
      };
    }
  }

  const refSource = overlay.referenceSource || {};
  const refPathTail = typeof refSource.path === "string"
    ? refSource.path.split("/").slice(-2).join("/")
    : "--";

  return `
    <div class="ood-overlay-panel" data-ood-overlay-root="${escapeHtml(evalRunId)}">
      ${toolbarHtml}

      <section class="qc-wb-kpis">
        <article class="qc-wb-kpi-card">
          <div class="qc-wb-kpi-head">
            <small>参照基线来源</small>
            <span class="ds-format-pill">${escapeHtml(envBracket)}</span>
          </div>
          <strong style="font-size:16px;line-height:1.35;word-break:break-word;">${escapeHtml(refSource.label || "--")}</strong>
          <span>${refSource.kind === "model_stats" ? "模型绑定统计文件" : `数据集 ${escapeHtml(refSource.datasetId || "--")}`} · ${escapeHtml(refPathTail)}</span>
        </article>

        <article class="qc-wb-kpi-card">
          <div class="qc-wb-kpi-head">
            <small>总对比步数</small>
            <em>${focusedRollout ? `聚焦 ${escapeHtml(focusedRollout.rolloutId)}` : `${rollouts.length} 条 Rollout`}</em>
          </div>
          <strong>${activeTotalSteps} 步</strong>
          <div class="qc-mini-bar"><i class="info" style="width:100%"></i></div>
          <span>${focusedRollout ? `单条实测 · 结果：${rolloutOutcomeText(focusedRollout)}` : `共 ${joints.length} 自由度 (${escapeHtml(joints.map((j) => j.name).join(" / "))})`}</span>
        </article>

        <article class="qc-wb-kpi-card ${activeOutRate > 0 ? "alert" : ""}">
          <div class="qc-wb-kpi-head">
            <small>超出参照 ${escapeHtml(envBracket)} 步占比</small>
            <em>任意关节越界</em>
          </div>
          <strong>${formatPct(activeOutRate)}</strong>
          <div class="qc-mini-bar"><i class="${activeOutRate > 0 ? "warn" : "ok"}" style="width:${Math.min(100, activeOutRate * 100).toFixed(1)}%"></i></div>
          <span>越界步数 ${activeOutSteps} / ${activeTotalSteps} 步</span>
        </article>

        <article class="qc-wb-kpi-card">
          <div class="qc-wb-kpi-head">
            <small>越界最高关节</small>
            <em>单轴越界占比峰值</em>
          </div>
          <strong>${highestJoint ? `${escapeHtml(highestJoint.name)} · ${formatPct(highestJoint.rate)}` : "无越界 (0.0%)"}</strong>
          <div class="qc-mini-bar"><i class="${highestJoint ? "warn" : "ok"}" style="width:${highestJoint ? Math.min(100, highestJoint.rate * 100).toFixed(1) : "0"}%"></i></div>
          <span>${highestJoint && highestJoint.steps != null ? `单轴越界 ${highestJoint.steps} / ${activeTotalSteps} 步` : `全部轴均在参照 ${escapeHtml(envBracket)} 内`}</span>
        </article>
      </section>

      <section class="panel qc-wb-card qc-joint-tracks-card">
        <div class="panel-heading" style="flex-wrap:wrap;gap:12px;">
          <div>
            <span>${focusedRollout ? `7 轴分布包络叠加 · 当前聚焦：${escapeHtml(focusedRollout.rolloutId)}` : "7 轴训练集包络 vs 真机实测聚合分布叠加"}</span>
            <small>蓝色底带为参照 ${escapeHtml(envBracket)}（左右刻度为实测与参照联合极值域）；前景条为实测 [q05, q95]、中位线及 [min, max] 极值须</small>
          </div>
          <div class="qc-track-legend" style="display:flex;flex-wrap:wrap;gap:14px;font-size:12px;color:var(--text-secondary);">
            <span style="display:inline-flex;align-items:center;gap:6px;"><i style="display:inline-block;width:12px;height:10px;border-radius:3px;background:rgba(56,189,248,0.28);border:1px solid rgba(56,189,248,0.7);"></i>参照 ${escapeHtml(envBracket)}</span>
            <span style="display:inline-flex;align-items:center;gap:6px;"><i style="display:inline-block;width:12px;height:8px;border-radius:2px;background:#10b981;"></i>实测 [q05, q95] (越界 0%)</span>
            <span style="display:inline-flex;align-items:center;gap:6px;"><i style="display:inline-block;width:12px;height:8px;border-radius:2px;background:#f59e0b;"></i>实测 [q05, q95] (越界 &gt;0%)</span>
            <span style="display:inline-flex;align-items:center;gap:6px;"><i style="display:inline-block;width:14px;height:2px;background:#94a3b8;"></i>实测 [min, max] 须线</span>
          </div>
        </div>
        <div class="qc-joint-tracks">
          ${perJointView.map(({ joint, evalStats }) => renderDualBandJointRow(joint, evalStats, envShort)).join("")}
        </div>
      </section>

      <section class="panel ds-table-panel">
        <div class="panel-heading">
          <div>
            <span>逐条 Rollout 客观越界统计明细</span>
            <small>按任一关节超出参照 ${escapeHtml(envBracket)} 的步数占比降序排列；点击「叠加查看」可将该条轨迹单独投影到上方 7 轴包络图</small>
          </div>
        </div>
        ${rollouts.length ? `<div class="qc-table-wrap borderless"><table class="ds-table">
          <thead>
            <tr>
              <th>Rollout</th>
              <th>结果</th>
              <th>步数</th>
              <th>越界步占比 (任一轴超出 ${escapeHtml(envShort)})</th>
              <th>最大越界轴</th>
              <th class="align-right">操作</th>
            </tr>
          </thead>
          <tbody>
            ${rollouts.map((ro) => {
              const isFocused = activeFocusRolloutId === ro.rolloutId;
              const maxAxisObj = ro.maxExcursionJoint
                ? (ro.joints || []).find((j) => j.name === ro.maxExcursionJoint)
                : null;
              return `<tr class="${ro.outOfEnvelopeRate > 0 ? "row-flagged" : ""}" style="${isFocused ? "outline:1px solid rgba(56,189,248,0.65);background:rgba(56,189,248,0.08);" : ""}">
                <td>
                  <strong>${escapeHtml(ro.rolloutId)}</strong>
                  <small style="display:block;color:var(--text-muted)">${escapeHtml(ro.task || "--")}</small>
                </td>
                <td>
                  ${rolloutOutcomeBadge(ro)}
                  ${(ro.humanSteps || 0) > 0 ? `<small style="display:block;color:var(--text-muted);margin-top:2px;">人工接管 ${ro.humanSteps} 步</small>` : ""}
                </td>
                <td>${ro.totalSteps} 步</td>
                <td>
                  <strong>${formatPct(ro.outOfEnvelopeRate)}</strong>
                  <small style="color:var(--text-muted);margin-left:6px;">(${ro.outOfEnvelopeSteps} / ${ro.totalSteps})</small>
                </td>
                <td>
                  ${ro.maxExcursionJoint
                    ? `<span class="qc-chip warn">${escapeHtml(ro.maxExcursionJoint)}${maxAxisObj ? ` · ${formatPct(maxAxisObj.outOfEnvelopeRate)}` : ""}</span>`
                    : `<span style="color:var(--text-muted)">无越界</span>`}
                </td>
                <td class="align-right">
                  <button type="button" class="${isFocused ? "primary-button" : "secondary-button"} compact" data-ood-pick-rollout="${escapeHtml(isFocused ? "" : ro.rolloutId)}">
                    ${isFocused ? "已叠加 · 查看全部" : "叠加查看"}
                  </button>
                </td>
              </tr>`;
            }).join("")}
          </tbody>
        </table></div>` : `<div class="qc-empty-state"><span>${icon("layers")}</span><h3>当前批次暂无 Rollout 记录</h3></div>`}
      </section>
    </div>
  `;
};

export const bindDistributionOverlayEvents = (evalRunId, { renderAndBind } = {}) => {
  const root = document.querySelector("[data-ood-overlay-root]");
  if (!root || !evalRunId) return;

  void ensureDistributionOverlayLoaded(evalRunId, { renderAndBind });

  root.querySelector("[data-ood-ref-dataset]")?.addEventListener("change", (event) => {
    const nextDatasetId = normalizeDatasetKey(event.currentTarget.value);
    selectedRefByRun.set(evalRunId, nextDatasetId);
    renderAndBind?.();
    void ensureDistributionOverlayLoaded(evalRunId, { datasetId: nextDatasetId, renderAndBind });
  });

  root.querySelector("[data-ood-focus-rollout]")?.addEventListener("change", (event) => {
    focusRolloutByRun.set(evalRunId, event.currentTarget.value || "");
    renderAndBind?.();
  });

  root.querySelectorAll("[data-ood-pick-rollout]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.oodPickRollout || "";
      focusRolloutByRun.set(evalRunId, targetId);
      renderAndBind?.();
    });
  });

  root.querySelector("[data-ood-retry]")?.addEventListener("click", () => {
    const activeDatasetId = selectedRefByRun.get(evalRunId) ?? null;
    overlayErrors.delete(cacheKeyFor(evalRunId, activeDatasetId));
    renderAndBind?.();
    void ensureDistributionOverlayLoaded(evalRunId, { datasetId: activeDatasetId, renderAndBind });
  });
};
