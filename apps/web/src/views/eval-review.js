import { api } from "../api.js";
import {
  bindDistributionOverlayEvents,
  invalidateDistributionOverlayCache,
  renderDistributionOverlayTab,
} from "../components/distribution-overlay-panel.js";
import {
  bindRolloutSyncPlayerEvents,
  openRolloutSyncPlayer,
  renderRolloutSyncPlayerModal,
} from "../components/rollout-sync-player.js";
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

const modeLabel = (mode) => ({ sim: "仿真评测", real: "真机评测", dagger: "DAgger 协同" }[mode] || mode || "--");

const stageLabel = (stage) => ({
  no_lift: "未抬起 (峰值抬升 < 3cm)",
  lift: "抬升达标 (lift)",
  transport: "搬运过程 (transport)",
  in_pad: "到达目标区 (in_pad)",
  released: "松开释放 (released)",
  home_at_end: "归位达标 (home_at_end)",
  success: "任务成功 (success)",
}[stage] || stage || "--");

const slotLabelSim = {
  t0: "t0 初始",
  grasp: "grasp 抓取",
  lift: "lift 抬升",
  transport: "transport 搬运",
  release: "release 释放",
  end: "end 结束",
};

const slotPercent = {
  t0: "0%",
  grasp: "20%",
  lift: "40%",
  transport: "60%",
  release: "80%",
  end: "100%",
};

const formatKeyframeCaption = (slot, ro, hasGroundTruthFunnel) => {
  if (hasGroundTruthFunnel) return slotLabelSim[slot] || slot;
  const times = ro?.actionQuality?.keyframeTimesSec;
  if (times && typeof times[slot] === "number") {
    return `${slotPercent[slot] || slot} · ${times[slot].toFixed(1)}s`;
  }
  if (typeof ro?.actionQuality?.durationSec === "number") {
    const ratioMap = { t0: 0, grasp: 0.2, lift: 0.4, transport: 0.6, release: 0.8, end: 1 };
    const sec = ro.actionQuality.durationSec * (ratioMap[slot] ?? 0);
    return `${slotPercent[slot] || slot} · ${sec.toFixed(1)}s`;
  }
  return slotPercent[slot] || slot;
};

const rolloutStatusBadge = (ro) => {
  if (ro.success === true) {
    return `<span class="qc-status-badge passed">${ro.zeroInterventionSuccess ? "自主成功" : "协同成功"}</span>`;
  }
  if (ro.success === false) {
    return `<span class="qc-status-badge failed">失败</span>`;
  }
  return `<span class="qc-status-badge warn">待判定</span>`;
};

const renderFunnelTab = (run, detail) => {
  if (!detail) {
    return `<section class="panel ds-wb-empty-panel"><div class="qc-empty-state"><span>${icon("activity")}</span><h3>正在加载评测详情 ${escapeHtml(run.id)}...</h3></div></section>`;
  }
  const funnel = detail.funnelSummary || run.funnelSummary || {};
  const stages = funnel.stages || [];
  const hasGtFunnel = Boolean(funnel.hasGroundTruthFunnel && stages.length);
  const aq = detail.actionQualitySummary || run.actionQualitySummary || {};
  const dagger = detail.daggerSummary || run.daggerSummary || {};
  const slices = detail.slices || {};
  const sliceKeys = Object.keys(slices);
  const activeDim = sliceKeys.includes(state.evalSliceDim) ? state.evalSliceDim : (sliceKeys[0] || "");
  const sliceRows = activeDim ? (slices[activeDim] || []) : [];

  const totalRollouts = funnel.totalRollouts || run.rolloutCount || 0;
  const succRate = run.successRate ?? dagger.successRate ?? null;
  const zeroRate = run.zeroInterventionSuccessRate ?? dagger.zeroInterventionSuccessRate ?? null;
  const labeledCount = funnel.labeledCount ?? dagger.labeledCount ?? run.labeledCount ?? totalRollouts;
  const unlabeledCount = funnel.unlabeledCount ?? dagger.unlabeledCount ?? Math.max(0, totalRollouts - labeledCount);
  const dropStage = hasGtFunnel ? funnel.dominantDropStage : null;
  const worstSlice = sliceRows.find((r) => typeof r.successRate === "number") || null;
  const verdictTone = succRate == null ? "warn" : (succRate >= 0.8 ? "ok" : succRate >= 0.45 ? "warn" : "error");
  const verdictTitle = succRate == null
    ? `已导入 ${totalRollouts} 条 Rollout · 待人工判定 ${unlabeledCount} 条`
    : hasGtFunnel && dropStage
      ? `总成功率 ${formatPercent(succRate)}（已判定 ${labeledCount}/${totalRollouts}）· 零介入自主 ${formatPercent(zeroRate)} · 最大阶段减量：${stageLabel(dropStage)}`
      : `总成功率 ${formatPercent(succRate)}（已判定 ${labeledCount}/${totalRollouts}${unlabeledCount > 0 ? `，待判定 ${unlabeledCount}` : ""}）· 零介入自主 ${formatPercent(zeroRate)}`;
  const verdictHint = succRate == null
    ? "当前日志不含自动成败字段；可在「6 帧对比墙」按时间点查看画面并标注成功/失败，系统将实时重算成功率与多维切片。"
    : worstSlice && worstSlice.successRate < succRate
      ? `当前维度最低成功率切片：[${activeDim}=${worstSlice.value}] ${formatPercent(worstSlice.successRate)} (${worstSlice.successCount}/${worstSlice.labeledCount ?? worstSlice.count})；可在「6 帧对比墙」查看对应样本并记录人工归因。`
      : "下方列出 parameters.json 与指令解析多维切片及客观控制遥测，可在「6 帧对比墙」逐条查看画面。";

  const ob = funnel.outcomeBreakdown || {
    autonomousSuccessCount: (detail.rollouts || []).filter((r) => r.success === true && r.zeroInterventionSuccess).length,
    assistedSuccessCount: (detail.rollouts || []).filter((r) => r.success === true && !r.zeroInterventionSuccess).length,
    failedCount: (detail.rollouts || []).filter((r) => r.success === false).length,
    unlabeledCount,
  };
  const outcomeRows = [
    { label: "零介入自主成功 (success & human_steps = 0)", count: ob.autonomousSuccessCount || 0, cls: "ok" },
    { label: "人工协同成功 (success & human_steps > 0)", count: ob.assistedSuccessCount || 0, cls: "info" },
    { label: "任务失败 (success = false)", count: ob.failedCount || 0, cls: "err" },
    { label: "待人工判定 (success = null)", count: ob.unlabeledCount || 0, cls: "warn" },
  ];

  return `
    <div class="qc-verdict-banner ${verdictTone}">
      <div class="qc-verdict-copy">
        <strong>${escapeHtml(verdictTitle)}</strong>
        <small>${escapeHtml(verdictHint)}</small>
      </div>
      <div class="qc-verdict-actions">
        <button type="button" class="ghost-button compact" data-eval-tab="wall">查看 6 帧对比墙</button>
        <button type="button" class="ghost-button compact" data-eval-tab="overlay">分布包络对比</button>
        <button type="button" class="secondary-button compact" data-eval-tab="cli">登记 DAgger 回流数据</button>
      </div>
    </div>

    <section class="qc-wb-kpis">
      <article class="qc-wb-kpi-card">
        <div class="qc-wb-kpi-head"><small>总成功率 (Success)</small><em>已判定 ${labeledCount} / ${totalRollouts}</em></div>
        <strong>${formatPercent(succRate)}</strong>
        <div class="qc-mini-bar"><i class="${verdictTone === "error" ? "err" : verdictTone === "warn" ? "warn" : "ok"}" style="width:${(Number(succRate || 0) * 100).toFixed(1)}%"></i></div>
        <span>${hasGtFunnel ? `未抬起(<3cm) ${funnel.noLiftCount ?? 0} 条 · 执行报错 ${aq.executionErrorsTotal ?? 0} 次` : `失败 ${ob.failedCount || 0} 条 · 待判定 ${ob.unlabeledCount || 0} 条`}</span>
      </article>
      <article class="qc-wb-kpi-card">
        <div class="qc-wb-kpi-head"><small>零介入自主率</small><em>human_steps == 0</em></div>
        <strong>${formatPercent(zeroRate)}</strong>
        <div class="qc-mini-bar"><i class="info" style="width:${(Number(zeroRate || 0) * 100).toFixed(1)}%"></i></div>
        <span>人工接管轨迹 ${dagger.takeoverEpisodeCount ?? 0} 条 · 接管段 ${dagger.totalTakeoverSegments ?? 0} 次</span>
      </article>
      <article class="qc-wb-kpi-card">
        <div class="qc-wb-kpi-head"><small>平均人工接管步数</small><em>DAgger 介入成本</em></div>
        <strong>${dagger.avgHumanSteps != null ? dagger.avgHumanSteps : 0} 步</strong>
        <div class="qc-mini-bar"><i class="warn" style="width:${Math.min(100, (Number(dagger.takeoverStepRatio || 0) * 100)).toFixed(1)}%"></i></div>
        <span>接管步占比 ${formatPercent(dagger.takeoverStepRatio)} · 停顿率均值 ${formatPercent(aq.pauseRateMean)}</span>
      </article>
      <article class="qc-wb-kpi-card">
        <div class="qc-wb-kpi-head"><small>${aq.inferenceLatencyP50Ms != null ? "推理时延 / 腕部姿态" : "抬升高度 / 腕部姿态"}</small><em>${aq.inferenceLatencyP50Ms != null ? "实测控制遥测" : "实测运动学"}</em></div>
        <strong>${aq.inferenceLatencyP50Ms != null ? `${aq.inferenceLatencyP50Ms} ms` : (aq.peakLiftMedianM != null ? `${(aq.peakLiftMedianM * 100).toFixed(1)} cm` : "--")}</strong>
        <div class="qc-mini-bar"><i class="ok" style="width:${aq.inferenceLatencyP50Ms != null ? Math.min(100, Math.max(15, 100 - aq.inferenceLatencyP50Ms / 5)).toFixed(1) : ((aq.peakLiftOver8cmRate ?? 0) * 100).toFixed(1)}%"></i></div>
        <span>${aq.inferenceLatencyP95Ms != null ? `P95 ${aq.inferenceLatencyP95Ms}ms · ` : ""}|J5|/|J6| P95 ${aq.absJ5P95 ?? "--"} / ${aq.absJ6P95 ?? "--"}</span>
      </article>
    </section>

    ${hasGtFunnel ? `<section class="panel qc-wb-card">
      <div class="panel-heading"><div><span>任务阶段漏斗 (Task Stage Funnel · 仿真物理真值)</span><small>基于仿真器物体 3D 位姿真值统计逐阶段转化率</small></div></div>
      <div class="eval-funnel-list">
        ${stages.map((st) => {
          const isDropHotspot = dropStage === st.stage && st.dropCount > 0;
          return `<div class="eval-funnel-row ${isDropHotspot ? "hotspot" : ""}">
            <div class="eval-funnel-name">
              <strong>${escapeHtml(stageLabel(st.stage))}</strong>
              ${isDropHotspot ? `<span class="qc-badge-warn">最大流失 -${st.dropCount}</span>` : `<small>本步转化 ${formatPercent(st.stepConversion)}</small>`}
            </div>
            <div class="eval-funnel-bar-wrap">
              <div class="eval-funnel-track"><i style="width:${(Number(st.rate || 0) * 100).toFixed(1)}%"></i></div>
            </div>
            <div class="eval-funnel-stat">
              <strong>${formatPercent(st.rate)}</strong>
              <small>${st.count} / ${totalRollouts}</small>
            </div>
          </div>`;
        }).join("")}
      </div>
    </section>` : `<section class="panel qc-wb-card">
      <div class="panel-heading"><div><span>客观执行结果分布 (Outcome &amp; Takeover Breakdown)</span><small>仅统计日志记录的成败与人工接管事实，不猜测未测量的语义阶段；具体失败原因请通过「6 帧对比墙」人工归因</small></div></div>
      <div class="eval-funnel-list">
        ${outcomeRows.map((row) => {
          const rate = totalRollouts ? row.count / totalRollouts : 0;
          return `<div class="eval-funnel-row">
            <div class="eval-funnel-name"><strong>${escapeHtml(row.label)}</strong></div>
            <div class="eval-funnel-bar-wrap">
              <div class="eval-funnel-track"><i style="width:${(rate * 100).toFixed(1)}%"></i></div>
            </div>
            <div class="eval-funnel-stat">
              <strong>${formatPercent(rate)}</strong>
              <small>${row.count} / ${totalRollouts}</small>
            </div>
          </div>`;
        }).join("")}
      </div>
    </section>`}

    <div class="qc-wb-two-col">
      <section class="panel qc-wb-card">
        <div class="panel-heading">
          <div><span>parameters.json 与指令多维切片对比</span><small>按目标物体 / 盘色 / checkpoint / RTC 方式自动分组（低成功率置顶）</small></div>
        </div>
        <div class="qc-wb-card-body">
          ${sliceKeys.length ? `
            <div class="qc-chip-row">
              ${sliceKeys.map((k) => `<button type="button" class="asset-filter ${k === activeDim ? "active" : ""}" data-eval-slice-dim="${escapeHtml(k)}">${escapeHtml(k)}<b>${slices[k].length}</b></button>`).join("")}
            </div>
            <div class="qc-table-wrap"><table class="qc-table">
              <thead><tr><th>${escapeHtml(activeDim)}</th><th>样本数</th><th>总成功率</th><th>零介入率</th><th>均接管步</th></tr></thead>
              <tbody>${sliceRows.map((row) => `<tr class="${typeof row.successRate === "number" && row.successRate < 0.5 ? "qc-row-alert" : ""}">
                <td><strong>${escapeHtml(row.value)}</strong></td>
                <td>${row.count}</td>
                <td><strong>${formatPercent(row.successRate)}</strong> (${row.successCount}/${row.labeledCount ?? row.count})</td>
                <td>${formatPercent(row.zeroInterventionRate)}</td>
                <td>${row.avgHumanSteps}</td>
              </tr>`).join("")}</tbody>
            </table></div>
          ` : `<div class="qc-muted-hint">Rollout 记录中未附带 parameters 切片字段。</div>`}
        </div>
      </section>

      <section class="panel qc-wb-card">
        <div class="panel-heading"><div><span>控制遥测摘要与归因标签分布</span><small>客观遥测阈值告警 + 人工归因标签汇总</small></div></div>
        <div class="qc-wb-card-body">
          <div class="qc-real-telemetry-grid">
            <div class="qc-tel-tile">
              <small>${aq.trackingErrorP95Rad != null ? "关节跟踪偏差 P95" : "峰值抬升 (中位 / 最小)"}</small>
              <strong>${aq.trackingErrorP95Rad != null ? `${aq.trackingErrorP95Rad} rad` : (aq.peakLiftMedianM != null ? `${(aq.peakLiftMedianM * 100).toFixed(1)} cm` : "--")}</strong>
              <span>${aq.trackingErrorP95Rad != null ? `停顿率均值 ${formatPercent(aq.pauseRateMean)}` : `最低 ${aq.peakLiftMinM != null ? `${(aq.peakLiftMinM * 100).toFixed(1)} cm` : "--"}`}</span>
            </div>
            <div class="qc-tel-tile">
              <small>${aq.inferenceLatencyP50Ms != null ? "推理端到端时延" : "终点误差中位数"}</small>
              <strong>${aq.inferenceLatencyP50Ms != null ? `${aq.inferenceLatencyP50Ms} ms` : (aq.endpointErrorMedianMm != null ? `${aq.endpointErrorMedianMm} mm` : "--")}</strong>
              <span>${aq.inferenceLatencyP95Ms != null ? `P95 ${aq.inferenceLatencyP95Ms} ms` : `停顿率均值 ${formatPercent(aq.pauseRateMean)}`}</span>
            </div>
            <div class="qc-tel-tile">
              <small>|J5| / |J6| 极值</small>
              <strong>${aq.absJ5Max ?? "--"} / ${aq.absJ6Max ?? "--"}</strong>
              <span>P95: ${aq.absJ5P95 ?? "--"} / ${aq.absJ6P95 ?? "--"} rad</span>
            </div>
          </div>
          <div class="qc-sub-block">
            <small>客观告警与人工归因标签 Top 分布</small>
            <div class="qc-chip-row">
              ${(dagger.topAttributionTags || []).length
                ? dagger.topAttributionTags.map((item) => `<span class="qc-chip warn">${escapeHtml(item.tag)}<b>${item.count}</b></span>`).join("")
                : `<span class="qc-chip ok">暂无异常与归因标签</span>`}
            </div>
          </div>
        </div>
      </section>
    </div>
  `;
};

const renderWallTab = (run, detail, canManage) => {
  if (!detail) {
    return `<section class="panel ds-wb-empty-panel"><div class="qc-empty-state"><span>${icon("monitor")}</span><h3>正在加载 6 帧对比墙...</h3></div></section>`;
  }
  const hasGtFunnel = Boolean((detail.funnelSummary || run.funnelSummary)?.hasGroundTruthFunnel);
  const allRollouts = detail.rollouts || [];
  const filter = ["all", "failed", "unlabeled", "takeover"].includes(state.evalWallFilter) ? state.evalWallFilter : "all";
  const filtered = allRollouts.filter((ro) => {
    if (filter === "failed") return ro.success === false;
    if (filter === "unlabeled") return ro.success == null;
    if (filter === "takeover") return (ro.humanSteps || 0) > 0 || (ro.takeoverSegments || []).length > 0;
    return true;
  });

  return `
    <div class="ds-wb-toolbar">
      <div class="asset-filters compact">
        <button type="button" class="asset-filter ${filter === "all" ? "active" : ""}" data-eval-wall-filter="all">全部 Rollout<b>${allRollouts.length}</b></button>
        <button type="button" class="asset-filter ${filter === "failed" ? "active" : ""}" data-eval-wall-filter="failed">失败<b>${allRollouts.filter((r) => r.success === false).length}</b></button>
        <button type="button" class="asset-filter ${filter === "unlabeled" ? "active" : ""}" data-eval-wall-filter="unlabeled">待判定<b>${allRollouts.filter((r) => r.success == null).length}</b></button>
        <button type="button" class="asset-filter ${filter === "takeover" ? "active" : ""}" data-eval-wall-filter="takeover">含人工接管<b>${allRollouts.filter((r) => (r.humanSteps || 0) > 0).length}</b></button>
      </div>
      <small class="qc-save-hint">${hasGtFunnel ? "按任务阶段展示 6 帧关键画面" : "按轨迹时长 0% → 20% → 40% → 60% → 80% → 100% 均分抽帧，供人工快速判定成败与归因"}</small>
    </div>

    <div class="eval-wall-list">
      ${filtered.length ? filtered.map((ro) => {
        const kf = ro.keyframes || {};
        const slots = ["t0", "grasp", "lift", "transport", "release", "end"];
        const hasAnyKf = slots.some((s) => kf[s]);
        return `<article class="panel eval-wall-card ${ro.success === false ? "failed" : ""}">
          <div class="eval-wall-head">
            <div class="eval-wall-title">
              <strong>${escapeHtml(ro.rolloutId)}</strong>
              ${rolloutStatusBadge(ro)}
              ${hasGtFunnel && ro.funnelStage ? `<span class="ds-format-pill">${escapeHtml(stageLabel(ro.funnelStage))}</span>` : ""}
              ${(ro.humanSteps || 0) > 0 ? `<span class="qc-status-badge warn">人工接管 ${ro.humanSteps} 步</span>` : ""}
              <small>${escapeHtml(ro.task || "--")}</small>
            </div>
            <div class="eval-wall-meta">
              ${ro.actionQuality?.inferenceLatencyP50Ms != null ? `<span>推理 ${ro.actionQuality.inferenceLatencyP50Ms}ms</span>` : ""}
              ${ro.actionQuality?.peakLiftM != null ? `<span>抬升 ${(ro.actionQuality.peakLiftM * 100).toFixed(1)}cm</span>` : ""}
              ${ro.actionQuality?.durationSec != null ? `<span>时长 ${ro.actionQuality.durationSec}s</span>` : ""}
              <button type="button" class="secondary-button compact" data-open-rollout-player="${escapeHtml(ro.rolloutId)}" data-eval-id="${escapeHtml(run.id)}">${icon("play")}同步回放</button>
              ${canManage ? `
                <button type="button" class="ghost-button compact" data-set-rollout-success="true" data-eval-id="${escapeHtml(run.id)}" data-rollout-id="${escapeHtml(ro.rolloutId)}">标为成功</button>
                <button type="button" class="ghost-button compact" data-set-rollout-success="false" data-eval-id="${escapeHtml(run.id)}" data-rollout-id="${escapeHtml(ro.rolloutId)}">标为失败</button>
                <button type="button" class="ghost-button compact" data-edit-attribution="${escapeHtml(ro.rolloutId)}" data-eval-id="${escapeHtml(run.id)}" data-current-tags="${escapeHtml((ro.attributionTags || []).join(", "))}">归因标注</button>
              ` : ""}
            </div>
          </div>
          ${hasAnyKf ? `<div class="eval-keyframe-strip">
            ${slots.map((slot) => `<figure class="eval-keyframe-slot">
              ${kf[slot] ? `<img src="${api.getEvalArtifactUrl(run.id, kf[slot])}" alt="${escapeHtml(ro.rolloutId)} ${slot}" loading="lazy" />` : `<div class="qc-thumb-empty">无抽帧</div>`}
              <figcaption>${escapeHtml(formatKeyframeCaption(slot, ro, hasGtFunnel))}</figcaption>
            </figure>`).join("")}
          </div>` : `<div class="eval-wall-no-frames">该 Rollout 未附带视频/HDF5 抽帧；导入含 cam_high/video.mp4 或 HDF5 的目录后自动生成 6 帧对比墙。</div>`}
          <div class="eval-wall-foot">
            <div class="qc-chip-row">
              ${(ro.attributionTags || []).map((t) => `<span class="qc-chip warn">${escapeHtml(t)}</span>`).join("") || `<span class="qc-chip">无归因标签</span>`}
              ${Object.entries(ro.parameters || {}).filter(([k]) => k !== "fps").slice(0, 5).map(([k, v]) => `<span class="qc-chip">${escapeHtml(k)}: <b>${escapeHtml(String(v))}</b></span>`).join("")}
            </div>
          </div>
        </article>`;
      }).join("") : `<section class="panel ds-wb-empty-panel"><div class="qc-empty-state"><span>${icon("monitor")}</span><h3>当前筛选条件下无 Rollout</h3></div></section>`}
    </div>
  `;
};

const renderRolloutsTableTab = (run, detail, canManage) => {
  const rollouts = detail?.rollouts || [];
  const hasGtFunnel = Boolean((detail?.funnelSummary || run.funnelSummary)?.hasGroundTruthFunnel);
  return `
    <section class="panel ds-table-panel">
      ${rollouts.length ? `<div class="qc-table-wrap borderless"><table class="ds-table">
        <thead><tr><th>Rollout</th><th>结果</th><th>${hasGtFunnel ? "到达阶段" : "时长 / 步数"}</th><th>人工接管</th><th>时延 / 抬升</th><th>|J5| / |J6| P95</th><th>跟踪偏差 / 误差</th><th>标签与归因</th><th class="align-right">操作</th></tr></thead>
        <tbody>${rollouts.map((ro) => `<tr class="${ro.success === false ? "row-flagged" : ""}">
          <td><strong>${escapeHtml(ro.rolloutId)}</strong><small style="display:block;color:var(--text-muted)">${escapeHtml(ro.task || "--")}</small></td>
          <td>${rolloutStatusBadge(ro)}</td>
          <td>${hasGtFunnel ? escapeHtml(stageLabel(ro.funnelStage)) : `${ro.actionQuality?.durationSec != null ? `${ro.actionQuality.durationSec}s` : "--"}${ro.totalSteps ? ` · ${ro.totalSteps} 步` : ""}`}</td>
          <td>${ro.humanSteps || 0} 步${ro.totalSteps ? ` / ${ro.totalSteps}` : ""}</td>
          <td>${ro.actionQuality?.inferenceLatencyP50Ms != null ? `${ro.actionQuality.inferenceLatencyP50Ms} ms` : (ro.actionQuality?.peakLiftM != null ? `${(ro.actionQuality.peakLiftM * 100).toFixed(1)} cm` : "--")}</td>
          <td>${ro.actionQuality?.absJ5P95 ?? "--"} / ${ro.actionQuality?.absJ6P95 ?? "--"}</td>
          <td>${ro.actionQuality?.trackingErrorP95Rad != null ? `${ro.actionQuality.trackingErrorP95Rad} rad` : (ro.endpointErrorMm != null ? `${ro.endpointErrorMm} mm` : "--")}</td>
          <td>${(ro.attributionTags || []).map((t) => `<span class="qc-chip warn">${escapeHtml(t)}</span>`).join(" ") || "--"}</td>
          <td class="align-right">
            <button type="button" class="secondary-button compact" data-open-rollout-player="${escapeHtml(ro.rolloutId)}" data-eval-id="${escapeHtml(run.id)}">同步回放</button>
            ${canManage ? `
              <button type="button" class="ghost-button compact" data-set-rollout-success="true" data-eval-id="${escapeHtml(run.id)}" data-rollout-id="${escapeHtml(ro.rolloutId)}">成功</button>
              <button type="button" class="ghost-button compact" data-set-rollout-success="false" data-eval-id="${escapeHtml(run.id)}" data-rollout-id="${escapeHtml(ro.rolloutId)}">失败</button>
              <button type="button" class="ghost-button compact" data-edit-attribution="${escapeHtml(ro.rolloutId)}" data-eval-id="${escapeHtml(run.id)}" data-current-tags="${escapeHtml((ro.attributionTags || []).join(", "))}">归因</button>
            ` : ""}
          </td>
        </tr>`).join("")}</tbody>
      </table></div>` : `<div class="qc-empty-state"><span>${icon("layers")}</span><h3>暂无 Rollout 明细</h3></div>`}
    </section>
  `;
};

const renderEvalCliDaggerTab = (run, canManage) => {
  const origin = window.location.origin;
  const cmd = `python apps/station-agent/src/rollout_analyze.py \\\n  "/home/sunteng/project/Panthera-HT_FluxVLA/deploy/runs/pi05-fruit-dagger" \\\n  --model-id "${run.modelId}" \\\n  --station-id "${run.stationId || "ST-04"}" \\\n  --push-url "${origin}" \\\n  --token "$HTSTATION_REPORTER_TOKEN"`;

  return `
    <div class="qc-wb-two-col">
      <section class="panel qc-wb-card">
        <div class="panel-heading"><div><span>deployPC / FluxVLA 远端一键上报命令</span><small>在 deployPC 跑完真机 Rollout 或 DAgger 后直接推送漏斗、切片、动作质量与 6 帧对比墙到平台</small></div></div>
        <div class="qc-wb-card-body">
          <div class="cli-command-box">
            <pre><code>${escapeHtml(cmd)}</code></pre>
            <button type="button" class="secondary-button compact" data-copy-eval-cli="${escapeHtml(cmd)}">复制命令</button>
          </div>
          <div class="qc-muted-hint">原生支持 FluxVLA <code>deploy/runs/&lt;run&gt;/</code>（含 <code>rollout_*</code> / <code>dagger_*</code> 子目录、<code>rollout.jsonl</code>、<code>episode_meta.json</code>、<code>cam_high/video.mp4</code>），同时兼容 <code>rollouts.jsonl</code> / <code>eval_results.json</code>；推送时默认自动打包轻量 6 帧 JPEG。</div>
        </div>
      </section>

      <section class="panel qc-wb-card">
        <div class="panel-heading"><div><span>DAgger 纠偏数据回流登记</span><small>将本轮评测产生的人工接管纠偏目录入库为 sourceType=dagger 数据集，绑定 parentModelId 与 evalRunId</small></div></div>
        <div class="qc-wb-card-body">
          ${run.daggerDatasetId ? `<div class="qc-ok-banner">${icon("layers")}<div><strong>已关联 DAgger 回流数据集 ${escapeHtml(run.daggerDatasetId)}</strong><small>可在「数据资产与质检」中直接对该批纠偏数据执行 Track A 质检与 LeRobot v2.1 导出。</small></div></div>` : ""}
          ${canManage ? `<form id="dagger-register-form" class="training-form" data-dagger-eval-id="${escapeHtml(run.id)}">
            <label><span>DAgger 纠偏数据目录</span><div class="path-picker-row"><input name="datasetDir" placeholder="/path/to/dagger_episodes" required /><button type="button" class="ghost-button" data-pick-eval-dir="datasetDir">选择目录</button></div></label>
            <label><span>入库数据集名称（可选）</span><input name="name" placeholder="例如：${escapeHtml(run.name)} · DAgger 纠偏" /></label>
            <footer><button type="submit" class="primary-button">${icon("plus")}登记为 DAgger 回流数据集</button></footer>
          </form>` : `<div class="qc-muted-hint">仅操作员与管理员可登记 DAgger 回流数据集。</div>`}
        </div>
      </section>
    </div>
  `;
};

const profileSubtitleHtml = (parameters = {}) => {
  const { profilePath, profileSha256 } = parameters || {};
  const label = [String(profilePath || "").split("/").pop(), String(profileSha256 || "").slice(0, 8)].filter(Boolean).join(" · ");
  return label ? `<small style="display:block;color:var(--text-muted)">${escapeHtml(label)}</small>` : "";
};

export const renderEvalWorkbench = (run) => {
  const detail = state.evalRunCache?.[run.id]?.detail || null;
  const canManage = ["admin", "operator"].includes(state.currentUser?.role);
  const activeTab = ["funnel", "wall", "overlay", "rollouts", "cli"].includes(state.evalDetailTab) ? state.evalDetailTab : "funnel";
  const model = (state.modelAssets || []).find((m) => m.id === run.modelId);

  return `
    <div class="ds-workbench">
      <div class="ds-wb-breadcrumb">
        <button type="button" class="ghost-button compact" data-eval-workbench-back>${icon("chevron")}返回评测列表</button>
        <span class="ds-wb-id-pill">${escapeHtml(run.id)}</span>
        <span class="ds-format-pill">${escapeHtml(modeLabel(run.mode))}</span>
        <span class="ds-wb-id-pill">模型：${escapeHtml(model?.name || run.modelId)}</span>
        ${run.daggerDatasetId ? `<span class="qc-domain-pill real">DAgger 数据集 ${escapeHtml(run.daggerDatasetId)}</span>` : ""}
      </div>

      <header class="ds-wb-header">
        <div class="ds-wb-title">
          <span class="asset-detail-icon ready">${icon("activity")}</span>
          <div>
            <h1>${escapeHtml(run.name)}</h1>
            <p>任务 ${escapeHtml(run.taskName || "--")} · 工位 ${escapeHtml(run.stationId || "--")} · 共 ${run.rolloutCount || 0} 条 Rollout · 总成功率 ${formatPercent(run.successRate)} · 零介入自主 ${formatPercent(run.zeroInterventionSuccessRate)}</p>
          </div>
        </div>
        <div class="ds-wb-actions">
          <button type="button" class="secondary-button" data-overview-route="models">${icon("flask")}查看模型审计</button>
          ${run.daggerDatasetId ? `<button type="button" class="ghost-button" data-overview-route="datasets">${icon("database")}查看 DAgger 数据</button>` : ""}
        </div>
      </header>

      <nav class="ds-wb-tabs" role="tablist" aria-label="评测与 DAgger 工作台视图">
        <button type="button" class="ds-wb-tab ${activeTab === "funnel" ? "active" : ""}" data-eval-tab="funnel">${(detail?.funnelSummary || run.funnelSummary)?.hasGroundTruthFunnel ? "阶段漏斗与切片" : "结果分布与切片"}</button>
        <button type="button" class="ds-wb-tab ${activeTab === "wall" ? "active" : ""}" data-eval-tab="wall">6 帧对比墙<span class="tab-pill">${run.rolloutCount || 0}</span></button>
        <button type="button" class="ds-wb-tab ${activeTab === "overlay" ? "active" : ""}" data-eval-tab="overlay">分布包络对比 (q01–q99)</button>
        <button type="button" class="ds-wb-tab ${activeTab === "rollouts" ? "active" : ""}" data-eval-tab="rollouts">Rollout 明细与归因<span class="tab-pill">${run.rolloutCount || 0}</span></button>
        <button type="button" class="ds-wb-tab ${activeTab === "cli" ? "active" : ""}" data-eval-tab="cli">deployPC 上报与 DAgger 回流</button>
      </nav>

      <div class="ds-wb-content">
        ${activeTab === "funnel"
          ? renderFunnelTab(run, detail)
          : activeTab === "wall"
            ? renderWallTab(run, detail, canManage)
            : activeTab === "overlay"
              ? renderDistributionOverlayTab(run)
              : activeTab === "rollouts"
                ? renderRolloutsTableTab(run, detail, canManage)
                : renderEvalCliDaggerTab(run, canManage)}
      </div>
      ${renderRolloutSyncPlayerModal({ canManage })}
    </div>
  `;
};

export const renderEvalReviewSection = () => {
  const evalRuns = state.evalRuns || [];
  const modelAssets = state.modelAssets || [];
  const readyModels = modelAssets.filter((item) => item.status === "ready");
  const canManage = ["admin", "operator"].includes(state.currentUser?.role);
  const deploymentJobs = state.jobs.filter((job) => ["model.deployment", "eval.analysis"].includes(job.kind));
  const avgSuccess = evalRuns.filter((r) => typeof r.successRate === "number").length
    ? evalRuns.filter((r) => typeof r.successRate === "number").reduce((s, r) => s + r.successRate, 0) / evalRuns.filter((r) => typeof r.successRate === "number").length
    : null;
  const avgZero = evalRuns.filter((r) => typeof r.zeroInterventionSuccessRate === "number").length
    ? evalRuns.filter((r) => typeof r.zeroInterventionSuccessRate === "number").reduce((s, r) => s + r.zeroInterventionSuccessRate, 0) / evalRuns.filter((r) => typeof r.zeroInterventionSuccessRate === "number").length
    : null;

  return `<div class="training-page">
    <section class="ds-summary-strip" aria-label="评测概览">
      <div><small>评测批次</small><strong>${evalRuns.length}</strong></div>
      <div><small>平均总成功率</small><strong>${formatPercent(avgSuccess)}</strong></div>
      <div><small>平均零介入自主率</small><strong>${formatPercent(avgZero)}</strong></div>
      <div><small>进行中部署 / 分析</small><strong>${deploymentJobs.filter((job) => activeJobStatuses.has(job.status)).length}</strong></div>
    </section>

    <section class="panel ds-directory-panel">
      <div class="panel-heading"><div><span>评测批次列表</span><small>点击任意批次进入全宽复盘工作台（客观结果分布、多维切片、6 帧对比墙、单条多模态同步回放、训练集 q01–q99 分布对比与 DAgger 回流）</small></div></div>
      ${evalRuns.length ? `<div class="qc-table-wrap borderless"><table class="ds-table">
        <thead><tr><th>评测批次 / 任务</th><th>模型 / YAML 快照</th><th>模式</th><th>Rollout 数</th><th>总成功率</th><th>零介入自主率</th><th class="align-right">操作</th></tr></thead>
        <tbody>${evalRuns.map((run) => {
          const model = modelAssets.find((m) => m.id === run.modelId);
          return `<tr class="ds-table-row" data-open-eval-workbench="${escapeHtml(run.id)}">
            <td class="ds-name-cell">
              <span class="asset-row-icon ready">${icon("activity")}</span>
              <div class="ds-name-copy">
                <div class="ds-name-line"><strong>${escapeHtml(run.name)}</strong>${run.daggerDatasetId ? `<span class="qc-domain-pill real">已回流</span>` : ""}</div>
                <small>${escapeHtml(run.id)} · ${escapeHtml(run.taskName || "--")}</small>
              </div>
            </td>
            <td><strong>${escapeHtml(model?.name || run.modelId)}</strong>${profileSubtitleHtml(run.parameters)}</td>
            <td><span class="ds-format-pill">${escapeHtml(modeLabel(run.mode))}</span></td>
            <td><strong>${run.rolloutCount || 0}</strong></td>
            <td><strong>${formatPercent(run.successRate)}</strong></td>
            <td>${formatPercent(run.zeroInterventionSuccessRate)}</td>
            <td class="align-right ds-actions-cell"><button type="button" class="secondary-button compact" data-open-eval-workbench="${escapeHtml(run.id)}">复盘工作台</button></td>
          </tr>`;
        }).join("")}</tbody>
      </table></div>` : `<div class="training-empty"><span>${icon("activity")}</span><h2>暂无评测批次</h2><p>可在「推理与真机执行舱」完成实测，或通过下方「导入本地 Rollout 目录分析」及 deployPC <code>rollout_analyze.py --push-url</code> 沉淀复盘报告。</p></div>`}
    </section>

    ${canManage ? `<section class="panel qc-wb-card">
      <div class="panel-heading"><div><span>导入本地 Rollout 目录分析</span><small>支持 FluxVLA deploy/runs/*、rollouts.jsonl 与 eval_results.json，自动生成客观切片与 6 帧对比墙</small></div></div>
      <div class="qc-wb-card-body">
        ${readyModels.length ? `<form id="eval-analyze-form" class="training-form">
          <label><span>评测目录路径</span><div class="path-picker-row"><input name="sourceDir" placeholder="/home/sunteng/project/Panthera-HT_FluxVLA/deploy/runs/pi05-fruit-dagger" required /><button type="button" class="ghost-button" data-pick-eval-dir="sourceDir">选择目录</button></div></label>
          <div class="training-params-grid">
            <label><span>对应模型版本</span><select name="modelId" required>${readyModels.map((asset) => `<option value="${escapeHtml(asset.id)}">${escapeHtml(asset.name)} · ${escapeHtml(asset.id)}</option>`).join("")}</select></label>
            <label><span>评测模式</span><select name="mode"><option value="auto" selected>自动识别 (auto)</option><option value="real">真机自主评测 (real)</option><option value="dagger">DAgger 协同 (dagger)</option><option value="sim">仿真评测 (sim)</option></select></label>
            <label><span>批次名称（可选）</span><input name="name" placeholder="例如：pi05-25k 真机水果 DAgger 实测" /></label>
          </div>
          <footer><button type="submit" class="primary-button">${icon("activity")}分析并生成复盘报告</button></footer>
        </form>` : `<div class="training-info-note">请先在「模型与审计」中登记至少一个模型，再导入评测目录。</div>`}
      </div>
    </section>` : ""}

    ${deploymentJobs.length ? `<section class="panel ds-table-panel"><div class="panel-heading"><div><span>部署与评测分析任务记录</span><small>真机执行舱会话与本地评测目录解析任务</small></div></div><div class="qc-table-wrap borderless"><table class="ds-table"><thead><tr><th>任务</th><th>类型</th><th>工位</th><th>状态</th><th class="align-right">操作</th></tr></thead><tbody>${deploymentJobs.map((job) => `<tr><td><strong>${escapeHtml(job.name)}</strong><small style="display:block;color:var(--text-muted)">${escapeHtml(job.id)}</small></td><td><span class="ds-format-pill">${job.kind === "eval.analysis" ? "评测分析" : "真机部署"}</span></td><td>${escapeHtml(job.stationId || "--")}</td><td><span class="training-status ${modelJobStatusClass(job.status)}"><i></i>${modelJobStatusLabel(job.status)}</span></td><td class="align-right">${activeJobStatuses.has(job.status) && canManage ? `<button class="table-action danger" data-job-stop="${escapeHtml(job.id)}" data-job-kind="${escapeHtml(job.kind)}">${icon("x")}${job.kind === "eval.analysis" ? "取消" : "停止"}</button>` : (job.evalRunId ? `<button type="button" class="ghost-button compact" data-open-eval-workbench="${escapeHtml(job.evalRunId)}">查看报告</button>` : "--")}</td></tr>`).join("")}</tbody></table></div></section>` : ""}
  </div>`;
};

export const bindEvalReviewEvents = ({ refreshData, renderAndBind }) => {
  const ensureEvalDetailLoaded = (evalRunId) => {
    if (!evalRunId || state.evalRunCache[evalRunId]) return;
    void api.getEvalRun(evalRunId).then((full) => {
      state.evalRunCache[evalRunId] = full;
      if (state.currentView === "eval" && state.evalDetailId === evalRunId) renderAndBind?.();
    }).catch(() => {});
  };

  if (state.currentView === "eval" && state.evalDetailId) {
    ensureEvalDetailLoaded(state.evalDetailId);
    if (state.evalDetailTab === "overlay") {
      bindDistributionOverlayEvents(state.evalDetailId, { renderAndBind });
    }
  }

  document.querySelectorAll("[data-open-rollout-player]").forEach((btn) => {
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      const evalId = btn.dataset.evalId || state.evalDetailId || "";
      const rolloutId = btn.dataset.openRolloutPlayer || "";
      if (!evalId || !rolloutId) return;
      void openRolloutSyncPlayer(evalId, rolloutId, { renderAndBind });
    });
  });

  bindRolloutSyncPlayerEvents({
    refreshData,
    renderAndBind,
    onRolloutUpdated: async (_updated, { evalRunId } = {}) => {
      if (evalRunId) {
        invalidateDistributionOverlayCache(evalRunId);
        const fresh = await api.getEvalRun(evalRunId);
        state.evalRunCache[evalRunId] = fresh;
        const { detail: _detail, ...summary } = fresh || {};
        state.evalRuns = (state.evalRuns || []).map((r) => (r.id === evalRunId ? { ...r, ...summary } : r));
      }
    },
  });

  document.querySelectorAll("[data-open-eval-workbench]").forEach((el) => {
    el.addEventListener("click", (event) => {
      if (el.tagName === "TR" && event.target.closest("button, a, input, select, label")) return;
      event.stopPropagation();
      const id = el.dataset.openEvalWorkbench || "";
      if (!id) return;
      state.evalDetailId = id;
      state.evalDetailTab = "funnel";
      state.evalSliceDim = "";
      window.history.replaceState(null, "", `#eval/${encodeURIComponent(id)}`);
      renderAndBind?.();
      window.scrollTo({ top: 0, behavior: "instant" });
      ensureEvalDetailLoaded(id);
    });
  });

  document.querySelector("[data-eval-workbench-back]")?.addEventListener("click", () => {
    state.evalDetailId = "";
    state.evalCockpitTab = "history";
    window.history.replaceState(null, "", "#eval");
    renderAndBind?.();
    window.scrollTo({ top: 0, behavior: "instant" });
  });

  document.querySelectorAll("[data-eval-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.evalDetailTab = btn.dataset.evalTab || "funnel";
      renderAndBind?.();
      if (state.evalDetailId) ensureEvalDetailLoaded(state.evalDetailId);
    });
  });

  document.querySelectorAll("[data-eval-slice-dim]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.evalSliceDim = btn.dataset.evalSliceDim || "";
      renderAndBind?.();
    });
  });

  document.querySelectorAll("[data-eval-wall-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.evalWallFilter = btn.dataset.evalWallFilter || "all";
      renderAndBind?.();
    });
  });

  document.querySelectorAll("[data-copy-eval-cli]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.copyEvalCli || "");
        showToast("已复制 deployPC 上报命令");
      } catch {
        showToast("复制失败，请手动选中复制");
      }
    });
  });

  document.querySelectorAll("[data-pick-eval-dir]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const fieldName = btn.dataset.pickEvalDir;
      const form = btn.closest("form");
      const input = form?.querySelector(`input[name=${fieldName}]`);
      btn.disabled = true;
      try {
        const res = await api.pickLocalDirectory({ initialPath: input?.value?.trim() || "", title: "选择目录" });
        if (!res?.cancelled && res?.path && input) {
          input.value = res.path;
          showToast("已选择本地目录");
        }
      } catch {
        showToast("当前环境不支持系统目录弹窗，请直接粘贴本地绝对路径");
      } finally {
        btn.disabled = false;
      }
    });
  });

  const reloadEvalPreservingScroll = async (evalId) => {
    const prevY = window.scrollY || 0;
    invalidateDistributionOverlayCache(evalId);
    const freshDetail = await api.getEvalRun(evalId);
    state.evalRunCache[evalId] = freshDetail;
    await refreshData({ silent: true, forceRender: true });
    requestAnimationFrame(() => window.scrollTo({ top: prevY, behavior: "instant" }));
  };

  document.querySelectorAll("[data-set-rollout-success]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const evalId = btn.dataset.evalId;
      const rolloutId = btn.dataset.rolloutId;
      const success = btn.dataset.setRolloutSuccess === "true";
      btn.disabled = true;
      try {
        await api.updateRolloutAttribution(evalId, rolloutId, { success });
        await reloadEvalPreservingScroll(evalId);
        showToast(`${rolloutId} 已标为「${success ? "成功" : "失败"}」，结果分布与切片已重算`);
      } catch (error) {
        showToast(`更新判定失败：${error.message}`);
        btn.disabled = false;
      }
    });
  });

  document.querySelectorAll("[data-edit-attribution]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const evalId = btn.dataset.evalId;
      const rolloutId = btn.dataset.editAttribution;
      const currentTags = btn.dataset.currentTags || "";
      const raw = window.prompt(`请编辑 ${rolloutId} 的人工归因标签（逗号分隔，如：抓偏, 撞盘, OOD盘色）`, currentTags);
      if (raw === null) return;
      const attributionTags = raw.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      btn.disabled = true;
      try {
        await api.updateRolloutAttribution(evalId, rolloutId, { attributionTags });
        await reloadEvalPreservingScroll(evalId);
        showToast(`已保存 ${rolloutId} 归因标签`);
      } catch (error) {
        showToast(`保存归因失败：${error.message}`);
        btn.disabled = false;
      }
    });
  });

  document.querySelector("#eval-analyze-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const submit = form.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      const modeVal = String(data.get("mode") || "auto");
      const job = await api.analyzeEvalRun({
        sourceDir: String(data.get("sourceDir") || "").trim(),
        modelId: String(data.get("modelId") || "").trim(),
        mode: modeVal === "auto" ? null : modeVal,
        name: String(data.get("name") || "").trim() || null,
        stationId: state.selectedStationId || state.boundStationId || null,
      });
      await refreshData({ silent: true, forceRender: true });
      showToast(`已启动评测分析任务 ${job.id}，完成后将出现在评测批次列表`);
    } catch (error) {
      showToast(`启动评测分析失败：${error.message}`);
    } finally {
      submit.disabled = false;
    }
  });

  document.querySelector("#dagger-register-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const evalId = form.dataset.daggerEvalId;
    const data = new FormData(form);
    const submit = form.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      const ds = await api.registerDaggerDataset(evalId, {
        datasetDir: String(data.get("datasetDir") || "").trim(),
        name: String(data.get("name") || "").trim() || null,
      });
      await reloadEvalPreservingScroll(evalId);
      showToast(`DAgger 纠偏数据集 ${ds.id} 已入库并关联到本轮评测`);
    } catch (error) {
      showToast(`登记 DAgger 数据集失败：${error.message}`);
    } finally {
      submit.disabled = false;
    }
  });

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
    const isAnalysis = button.dataset.jobKind === "eval.analysis";
    if (!jobId || !window.confirm(isAnalysis ? "确认取消这次评测目录分析任务？" : "确认停止这次模型部署？")) return;
    button.disabled = true;
    try {
      await api.stopJob(jobId);
      await refreshData({ silent: true, forceRender: true });
      showToast(isAnalysis ? "已取消评测分析任务" : "部署停止请求已发送");
    } catch (error) {
      showToast(`${isAnalysis ? "取消分析" : "停止部署"}失败：${error.message}`);
      button.disabled = false;
    }
  }));
};
