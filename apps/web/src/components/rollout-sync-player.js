import { escapeHtml, icon, showToast } from "../ui-helpers.js";

const JOINT_COLORS = [
  "#38bdf8", // J1 - sky
  "#34d399", // J2 - emerald
  "#a78bfa", // J3 - violet
  "#fbbf24", // J4 - amber
  "#f472b6", // J5 - pink
  "#fb923c", // J6 - orange
  "#2dd4bf", // Gripper - teal
];

const DEFAULT_JOINT_LABELS = ["J1", "J2", "J3", "J4", "J5", "J6", "Gripper"];
const PLAYBACK_RATES = [0.5, 1.0, 2.0];

const CHART_PADDING = {
  left: 54,
  right: 16,
  top: 16,
  bottom: 24,
};

const playerState = {
  open: false,
  evalRunId: "",
  rolloutId: "",
  loading: false,
  error: null,
  telemetry: null,
  selectedAxis: "all",
  currentTime: 0,
  durationSec: 0,
  playing: false,
  playbackRate: 1.0,
  requestSeq: 0,
};

let rafHandle = null;
let syntheticLastTickMs = 0;
let isScrubbing = false;
let lastManualSeekMs = 0;
let activeCleanup = null;

const clamp = (val, min, max) => Math.max(min, Math.min(max, val));

const formatClock = (seconds) => {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe - mins * 60;
  const secInt = Math.floor(secs);
  const tenths = Math.min(9, Math.floor((secs - secInt + 1e-6) * 10));
  return `${String(mins).padStart(2, "0")}:${String(secInt).padStart(2, "0")}.${tenths}`;
};

const resolveTelemetryDuration = (telemetry) => {
  if (!telemetry) return 0;
  const fromField = Number(telemetry.durationSec);
  if (Number.isFinite(fromField) && fromField > 0) return fromField;
  const steps = telemetry.steps || [];
  if (steps.length >= 2) {
    const lastSec = Number(steps[steps.length - 1]?.tSec);
    if (Number.isFinite(lastSec) && lastSec > 0) return lastSec;
  }
  const hz = Number(telemetry.controlHz) || 30;
  const total = Number(telemetry.totalSteps) || steps.length || 0;
  return total > 0 ? Number((total / hz).toFixed(3)) : 0;
};

const findNearestStep = (steps, timeSec) => {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  let lo = 0;
  let hi = steps.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((steps[mid].tSec || 0) < timeSec) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (lo > 0) {
    const prev = steps[lo - 1];
    const curr = steps[lo];
    if (Math.abs((prev.tSec || 0) - timeSec) <= Math.abs((curr.tSec || 0) - timeSec)) {
      return prev;
    }
  }
  return steps[lo];
};

const renderStatusBadge = (telemetry) => {
  if (!telemetry) return `<span class="rp-badge rp-badge-warn">加载中</span>`;
  if (telemetry.success === true) {
    const zeroInt = telemetry.zeroInterventionSuccess ?? ((telemetry.humanSteps || 0) === 0);
    return zeroInt
      ? `<span class="rp-badge rp-badge-ok">自主成功</span>`
      : `<span class="rp-badge rp-badge-info">协同成功</span>`;
  }
  if (telemetry.success === false) {
    return `<span class="rp-badge rp-badge-err">失败</span>`;
  }
  return `<span class="rp-badge rp-badge-warn">待判定</span>`;
};

const buildReadoutHtml = (telemetry, timeSec) => {
  const labels = telemetry?.jointLabels?.length ? telemetry.jointLabels : DEFAULT_JOINT_LABELS;
  const stepObj = findNearestStep(telemetry?.steps || [], timeSec);
  if (!stepObj) {
    return `<span class="rp-readout-time">t = ${timeSec.toFixed(2)}s</span><span class="rp-readout-muted">暂无逐帧关节遥测序列</span>`;
  }
  const src = stepObj.source || "policy";
  const srcClass = src === "human"
    ? "rp-src-human"
    : (src === "braking" || src === "hold" || src === "aligning" ? "rp-src-brake" : "rp-src-policy");
  const errRad = Number(stepObj.trackingErrRad || 0).toFixed(3);
  const jointSpans = labels.map((lbl, idx) => {
    const mVal = Number(stepObj.measured?.[idx] ?? 0).toFixed(3);
    const color = JOINT_COLORS[idx % JOINT_COLORS.length];
    return `<span class="rp-readout-joint"><i style="background:${color}"></i>${escapeHtml(lbl)} <b>${mVal}</b></span>`;
  }).join("");

  return `
    <span class="rp-readout-time">t = ${(Number(stepObj.tSec ?? timeSec)).toFixed(2)}s</span>
    <span class="rp-readout-sep">·</span>
    <span>Step <b>${stepObj.step ?? 0}</b></span>
    <span class="rp-readout-sep">·</span>
    <span>来源: <b class="${srcClass}">${escapeHtml(src)}</b></span>
    <span class="rp-readout-sep">·</span>
    <span>跟踪偏差: <b>${errRad} rad</b></span>
    <span class="rp-readout-sep">·</span>
    <span class="rp-readout-joints">${jointSpans}</span>
  `;
};

const stopPlaybackLoop = () => {
  if (rafHandle !== null && typeof window !== "undefined") {
    window.cancelAnimationFrame(rafHandle);
  }
  rafHandle = null;
  syntheticLastTickMs = 0;
};

const teardownActiveBindings = () => {
  stopPlaybackLoop();
  if (typeof activeCleanup === "function") {
    activeCleanup();
    activeCleanup = null;
  }
};

export const getRolloutPlayerState = () => ({ ...playerState });

export const openRolloutSyncPlayer = async (evalRunId, rolloutId, { renderAndBind } = {}) => {
  teardownActiveBindings();
  playerState.requestSeq += 1;
  const seq = playerState.requestSeq;

  playerState.open = true;
  playerState.evalRunId = String(evalRunId || "");
  playerState.rolloutId = String(rolloutId || "");
  playerState.loading = true;
  playerState.error = null;
  playerState.telemetry = null;
  playerState.selectedAxis = "all";
  playerState.currentTime = 0;
  playerState.durationSec = 0;
  playerState.playing = false;
  playerState.playbackRate = 1.0;
  isScrubbing = false;

  renderAndBind?.();

  try {
    const url = `/api/v1/eval-runs/${encodeURIComponent(playerState.evalRunId)}/rollouts/${encodeURIComponent(playerState.rolloutId)}/telemetry`;
    const response = await fetch(url, {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload?.error?.message || `加载 Rollout 遥测失败 (${response.status})`);
    }
    if (seq !== playerState.requestSeq || !playerState.open) return null;

    const telemetry = payload.data || payload;
    playerState.telemetry = telemetry;
    playerState.durationSec = resolveTelemetryDuration(telemetry);
    playerState.currentTime = 0;
    playerState.loading = false;
    playerState.error = null;
    renderAndBind?.();
    return telemetry;
  } catch (error) {
    if (seq !== playerState.requestSeq || !playerState.open) return null;
    playerState.loading = false;
    playerState.error = error?.message || "加载 Rollout 遥测失败";
    renderAndBind?.();
    showToast(`加载回放遥测失败：${playerState.error}`);
    return null;
  }
};

export const closeRolloutSyncPlayer = ({ renderAndBind } = {}) => {
  if (typeof document !== "undefined") {
    document.querySelectorAll("#rollout-sync-player-modal video[data-rp-video]").forEach((v) => {
      try {
        v.pause();
      } catch {
        // ignore
      }
    });
    document.querySelectorAll("body > #rollout-sync-player-modal").forEach((el) => el.remove());
  }
  teardownActiveBindings();
  playerState.requestSeq += 1;
  playerState.open = false;
  playerState.loading = false;
  playerState.error = null;
  playerState.telemetry = null;
  playerState.playing = false;
  playerState.currentTime = 0;
  playerState.durationSec = 0;
  isScrubbing = false;
  renderAndBind?.();
};

const renderModalStyles = () => `
  <style>
    .rp-modal-overlay {
      position: fixed;
      inset: 0;
      z-index: 1200;
      background: rgba(5, 8, 13, 0.84);
      backdrop-filter: blur(6px);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      color: var(--ht-color-text-primary, #edf3f8);
      font-family: var(--ht-font-sans, Inter, "Noto Sans SC", sans-serif);
    }
    .rp-modal-dialog {
      width: min(1440px, 98vw);
      max-height: 95vh;
      background: var(--ht-color-surface, #121922);
      border: 1px solid var(--ht-color-border, #344252);
      border-radius: 14px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .rp-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
      padding: 14px 18px;
      background: var(--ht-color-surface-subtle, #171f29);
      border-bottom: 1px solid var(--ht-color-border, #344252);
    }
    .rp-title-group {
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 0;
    }
    .rp-title-line {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    .rp-title-line h2 {
      margin: 0;
      font-size: 16px;
      font-weight: 700;
      letter-spacing: 0.01em;
      color: var(--ht-color-text-primary, #edf3f8);
    }
    .rp-task-line {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 12.5px;
      color: var(--ht-color-text-secondary, #b8c4d0);
    }
    .rp-header-actions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      flex-shrink: 0;
    }
    .rp-badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      line-height: 1.5;
    }
    .rp-badge-ok { background: rgba(22, 163, 74, 0.22); color: #4ade80; border: 1px solid rgba(74, 222, 128, 0.35); }
    .rp-badge-info { background: rgba(14, 165, 233, 0.2); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.35); }
    .rp-badge-err { background: rgba(220, 38, 38, 0.22); color: #f87171; border: 1px solid rgba(248, 113, 113, 0.35); }
    .rp-badge-warn { background: rgba(245, 158, 11, 0.2); color: #fbbf24; border: 1px solid rgba(251, 191, 36, 0.35); }
    .rp-meta-pill {
      display: inline-flex;
      align-items: center;
      padding: 1px 8px;
      border-radius: 6px;
      font-size: 11.5px;
      background: rgba(34, 44, 56, 0.85);
      color: var(--ht-color-text-secondary, #b8c4d0);
      border: 1px solid rgba(82, 100, 119, 0.4);
    }
    .rp-tag-pill {
      display: inline-flex;
      align-items: center;
      padding: 1px 8px;
      border-radius: 999px;
      font-size: 11px;
      background: rgba(245, 158, 11, 0.16);
      color: #fcd34d;
      border: 1px solid rgba(245, 158, 11, 0.35);
    }
    .rp-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      padding: 5px 11px;
      border-radius: 7px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid var(--ht-color-border, #344252);
      background: var(--ht-color-surface-muted, #222c38);
      color: var(--ht-color-text-primary, #edf3f8);
      transition: background 140ms ease, border-color 140ms ease;
    }
    .rp-btn:hover:not(:disabled) {
      background: #2c3948;
      border-color: var(--ht-color-border-strong, #526477);
    }
    .rp-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .rp-btn svg {
      width: 14px;
      height: 14px;
      stroke: currentColor;
      fill: none;
      stroke-width: 2;
    }
    .rp-btn-ok { border-color: rgba(74, 222, 128, 0.4); color: #86efac; background: rgba(22, 101, 52, 0.28); }
    .rp-btn-ok:hover:not(:disabled) { background: rgba(22, 101, 52, 0.45); }
    .rp-btn-err { border-color: rgba(248, 113, 113, 0.4); color: #fca5a5; background: rgba(185, 28, 28, 0.26); }
    .rp-btn-err:hover:not(:disabled) { background: rgba(185, 28, 28, 0.44); }
    .rp-btn-primary { background: var(--ht-color-primary-600, #2f73e6); border-color: #3b82f6; color: #fff; }
    .rp-btn-primary:hover:not(:disabled) { background: #2563eb; }
    .rp-close-btn {
      width: 30px;
      height: 30px;
      border-radius: 7px;
      border: 1px solid var(--ht-color-border, #344252);
      background: rgba(34, 44, 56, 0.8);
      color: var(--ht-color-text-secondary, #b8c4d0);
      font-size: 15px;
      line-height: 1;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .rp-close-btn:hover { background: rgba(220, 38, 38, 0.28); color: #fff; border-color: rgba(248, 113, 113, 0.5); }
    .rp-body {
      padding: 14px 18px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
      flex: 1;
    }
    .rp-state-box {
      padding: 48px 24px;
      text-align: center;
      color: var(--ht-color-text-secondary, #b8c4d0);
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
    }
    .rp-video-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 12px;
    }
    .rp-video-card {
      position: relative;
      background: #05070b;
      border: 1px solid var(--ht-color-border, #344252);
      border-radius: 10px;
      overflow: hidden;
      aspect-ratio: 16 / 10;
      max-height: 310px;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .rp-video-el {
      width: 100%;
      height: 100%;
      object-fit: contain;
      display: block;
      background: #05070b;
    }
    .rp-video-badge {
      position: absolute;
      top: 8px;
      left: 10px;
      z-index: 2;
      padding: 3px 9px;
      border-radius: 6px;
      font-size: 11.5px;
      font-weight: 600;
      background: rgba(8, 12, 18, 0.78);
      color: #e2e8f0;
      border: 1px solid rgba(148, 163, 184, 0.28);
      pointer-events: none;
    }
    .rp-no-video-banner {
      padding: 10px 14px;
      border-radius: 8px;
      background: rgba(23, 31, 41, 0.9);
      border: 1px dashed var(--ht-color-border, #344252);
      color: var(--ht-color-text-muted, #8794a3);
      font-size: 12.5px;
      text-align: center;
    }
    .rp-chart-panel {
      background: #0b1017;
      border: 1px solid var(--ht-color-border, #344252);
      border-radius: 10px;
      padding: 10px 12px 8px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .rp-chart-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
    }
    .rp-axis-pills {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
    }
    .rp-axis-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
      background: rgba(23, 31, 41, 0.9);
      color: var(--ht-color-text-secondary, #b8c4d0);
      border: 1px solid rgba(52, 66, 82, 0.9);
    }
    .rp-axis-pill:hover {
      border-color: #64748b;
      color: #fff;
    }
    .rp-axis-pill.active {
      background: rgba(47, 115, 230, 0.24);
      border-color: #3b82f6;
      color: #fff;
    }
    .rp-axis-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      display: inline-block;
    }
    .rp-legend {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
      font-size: 11px;
      color: var(--ht-color-text-muted, #8794a3);
    }
    .rp-legend-item {
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .rp-swatch-human {
      width: 11px;
      height: 11px;
      border-radius: 3px;
      background: rgba(245, 158, 11, 0.38);
      border: 1px solid #f59e0b;
      display: inline-block;
    }
    .rp-swatch-brake {
      width: 11px;
      height: 11px;
      border-radius: 3px;
      background: rgba(148, 163, 184, 0.3);
      border: 1px solid #94a3b8;
      display: inline-block;
    }
    .rp-readout-bar {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      padding: 6px 10px;
      border-radius: 7px;
      background: rgba(18, 25, 34, 0.92);
      border: 1px solid rgba(52, 66, 82, 0.65);
      font-family: var(--ht-font-mono, "SFMono-Regular", Consolas, monospace);
      font-size: 11.5px;
      color: var(--ht-color-text-secondary, #b8c4d0);
    }
    .rp-readout-time { color: #f8fafc; font-weight: 700; }
    .rp-readout-sep { color: #475569; }
    .rp-src-policy { color: #38bdf8; }
    .rp-src-human { color: #fbbf24; background: rgba(245, 158, 11, 0.18); padding: 0 5px; border-radius: 4px; }
    .rp-src-brake { color: #cbd5e1; }
    .rp-readout-joints {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    .rp-readout-joint {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .rp-readout-joint i {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      display: inline-block;
    }
    .rp-readout-joint b { color: #edf3f8; font-weight: 600; }
    .rp-canvas-wrap {
      position: relative;
      width: 100%;
      height: 224px;
      cursor: crosshair;
      user-select: none;
      touch-action: none;
    }
    .rp-canvas {
      width: 100%;
      height: 100%;
      display: block;
    }
    .rp-timeline-bar {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 11px 18px;
      background: var(--ht-color-surface-subtle, #171f29);
      border-top: 1px solid var(--ht-color-border, #344252);
      flex-wrap: wrap;
    }
    .rp-scrubber {
      flex: 1;
      min-width: 180px;
      accent-color: #3b82f6;
      cursor: pointer;
      height: 6px;
    }
    .rp-time-display {
      font-family: var(--ht-font-mono, "SFMono-Regular", Consolas, monospace);
      font-size: 12px;
      color: #e2e8f0;
      min-width: 112px;
      text-align: right;
    }
    .rp-rate-group {
      display: inline-flex;
      align-items: center;
      border: 1px solid var(--ht-color-border, #344252);
      border-radius: 7px;
      overflow: hidden;
    }
    .rp-rate-btn {
      padding: 4px 8px;
      font-size: 11.5px;
      font-weight: 600;
      background: rgba(18, 25, 34, 0.9);
      color: var(--ht-color-text-secondary, #b8c4d0);
      border: none;
      cursor: pointer;
    }
    .rp-rate-btn + .rp-rate-btn {
      border-left: 1px solid var(--ht-color-border, #344252);
    }
    .rp-rate-btn.active {
      background: var(--ht-color-primary-600, #2f73e6);
      color: #fff;
    }
  </style>
`;

export const renderRolloutSyncPlayerModal = ({ canManage = false } = {}) => {
  if (!playerState.open) return "";

  const tel = playerState.telemetry;
  const titleId = tel?.rolloutId || playerState.rolloutId || "--";
  const jointLabels = tel?.jointLabels?.length ? tel.jointLabels : DEFAULT_JOINT_LABELS;
  const duration = tel ? resolveTelemetryDuration(tel) : playerState.durationSec || 0;
  const cameras = tel?.cameras || [];
  const tags = tel?.attributionTags || [];
  const predictions = tel?.predictions || [];
  const validLatencies = predictions.map((p) => p.latencyMs).filter((v) => typeof v === "number" && Number.isFinite(v));
  const avgLatencyMs = validLatencies.length
    ? (validLatencies.reduce((acc, v) => acc + v, 0) / validLatencies.length).toFixed(1)
    : null;

  return `
    ${renderModalStyles()}
    <div id="rollout-sync-player-modal" class="rp-modal-overlay" role="dialog" aria-modal="true" aria-label="单条 Rollout 多模态同步归因回放器" data-rp-backdrop>
      <div class="rp-modal-dialog">
        <header class="rp-header">
          <div class="rp-title-group">
            <div class="rp-title-line">
              <h2>${escapeHtml(titleId)}</h2>
              <span data-rp-status-badge>${renderStatusBadge(tel)}</span>
              ${tel && Number.isInteger(tel.episodeIndex) ? `<span class="rp-meta-pill">Episode #${tel.episodeIndex}</span>` : ""}
              ${tel ? `<span class="rp-meta-pill">${escapeHtml(String(tel.controlHz || 30))} Hz · ${escapeHtml(String(tel.totalSteps ?? tel.steps?.length ?? 0))} 步</span>` : ""}
              ${tel && (tel.humanSteps || 0) > 0 ? `<span class="rp-badge rp-badge-warn">DAgger 人工接管 ${tel.humanSteps} 步</span>` : ""}
              ${avgLatencyMs !== null ? `<span class="rp-meta-pill">推理 Chunk ${predictions.length} 次 · 均时延 ${avgLatencyMs} ms</span>` : ""}
            </div>
            <div class="rp-task-line">
              <span>指令：<strong>${escapeHtml(tel?.task || "未记录任务指令")}</strong></span>
              <span data-rp-tags-wrap style="display:inline-flex;flex-wrap:wrap;gap:5px;">
                ${tags.map((t) => `<span class="rp-tag-pill">${escapeHtml(t)}</span>`).join("")}
              </span>
            </div>
          </div>
          <div class="rp-header-actions">
            ${canManage && tel ? `
              <button type="button" class="rp-btn rp-btn-ok" data-rp-set-success="true">标为成功</button>
              <button type="button" class="rp-btn rp-btn-err" data-rp-set-success="false">标为失败</button>
              <button type="button" class="rp-btn" data-rp-edit-tags>归因标注</button>
            ` : ""}
            <button type="button" class="rp-close-btn" data-rp-close title="关闭 (Esc)" aria-label="关闭">✕</button>
          </div>
        </header>

        <div class="rp-body">
          ${playerState.loading ? `
            <div class="rp-state-box">
              <strong>正在加载多模态同步遥测与相机视角...</strong>
              <small>${escapeHtml(playerState.evalRunId)} / ${escapeHtml(playerState.rolloutId)}</small>
            </div>
          ` : playerState.error ? `
            <div class="rp-state-box">
              <strong style="color:#f87171;">加载失败：${escapeHtml(playerState.error)}</strong>
              <div>
                <button type="button" class="rp-btn rp-btn-primary" data-rp-retry>重试加载</button>
              </div>
            </div>
          ` : `
            ${cameras.length > 0 ? `
              <section class="rp-video-grid" aria-label="同步多视角相机视频">
                ${cameras.map((cam) => `
                  <div class="rp-video-card">
                    <div class="rp-video-badge">${escapeHtml(cam.label)}</div>
                    <video
                      class="rp-video-el"
                      data-rp-video
                      data-camera-id="${escapeHtml(cam.id)}"
                      src="${escapeHtml(cam.url)}"
                      preload="auto"
                      playsinline
                      muted
                    ></video>
                  </div>
                `).join("")}
              </section>
            ` : `
              <div class="rp-no-video-banner">未发现本地相机 MP4 视频文件，当前以纯遥测模式同步回放 7-DoF 关节曲线与接管区间。</div>
            `}

            <section class="rp-chart-panel" aria-label="7-DoF 实测与目标关节曲线">
              <div class="rp-chart-toolbar">
                <div class="rp-axis-pills" role="tablist" aria-label="关节轴筛选">
                  <button type="button" class="rp-axis-pill ${playerState.selectedAxis === "all" ? "active" : ""}" data-rp-axis="all">全部 7 轴</button>
                  ${jointLabels.map((lbl, idx) => `
                    <button type="button" class="rp-axis-pill ${String(playerState.selectedAxis) === String(idx) ? "active" : ""}" data-rp-axis="${idx}">
                      <i class="rp-axis-dot" style="background:${JOINT_COLORS[idx % JOINT_COLORS.length]}"></i>${escapeHtml(lbl)}
                    </button>
                  `).join("")}
                </div>
                <div class="rp-legend">
                  <span class="rp-legend-item"><b>━━</b> 实测 (measured)</span>
                  <span class="rp-legend-item"><b>╌╌</b> 目标 (target)</span>
                  <span class="rp-legend-item"><i class="rp-swatch-human"></i> DAgger 接管 (human)</span>
                  <span class="rp-legend-item"><i class="rp-swatch-brake"></i> 制动/保持 (braking/hold)</span>
                </div>
              </div>

              <div class="rp-readout-bar" data-rp-readout>
                ${buildReadoutHtml(tel, playerState.currentTime)}
              </div>

              <div class="rp-canvas-wrap">
                <canvas class="rp-canvas" data-rp-canvas height="224"></canvas>
              </div>
            </section>
          `}
        </div>

        ${tel && !playerState.loading && !playerState.error ? `
          <footer class="rp-timeline-bar">
            <button type="button" class="rp-btn rp-btn-primary" data-rp-play>
              ${icon(playerState.playing ? "pause" : "play")}
              <span>${playerState.playing ? "暂停" : "播放"}</span>
            </button>
            <button type="button" class="rp-btn" data-rp-step-frame="-1" title="后退 1 帧">-1帧</button>
            <button type="button" class="rp-btn" data-rp-step-frame="1" title="前进 1 帧">+1帧</button>
            <input
              type="range"
              class="rp-scrubber"
              data-rp-scrubber
              min="0"
              max="${Math.max(0.01, duration).toFixed(3)}"
              step="0.001"
              value="${clamp(playerState.currentTime, 0, Math.max(0.01, duration)).toFixed(3)}"
              aria-label="主时间轴进度"
            />
            <span class="rp-time-display" data-rp-time>${formatClock(playerState.currentTime)} / ${formatClock(duration)}</span>
            <div class="rp-rate-group" role="group" aria-label="倍速选择">
              ${PLAYBACK_RATES.map((rate) => `
                <button type="button" class="rp-rate-btn ${Math.abs(playerState.playbackRate - rate) < 0.01 ? "active" : ""}" data-rp-rate="${rate}">
                  ${rate.toFixed(1)}x
                </button>
              `).join("")}
            </div>
          </footer>
        ` : ""}
      </div>
    </div>
  `;
};

const drawTelemetryCanvas = (canvas, telemetry, currentTime, durationSec, selectedAxis) => {
  if (!canvas || !telemetry) return;
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(240, Math.floor(rect.width || 800));
  const cssH = Math.max(140, Math.floor(rect.height || 224));
  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) ? window.devicePixelRatio : 1;

  const targetW = Math.floor(cssW * dpr);
  const targetH = Math.floor(cssH * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.save();
  ctx.scale(dpr, dpr);

  // Clear background
  ctx.fillStyle = "#080c12";
  ctx.fillRect(0, 0, cssW, cssH);

  const padL = CHART_PADDING.left;
  const padR = CHART_PADDING.right;
  const padT = CHART_PADDING.top;
  const padB = CHART_PADDING.bottom;
  const plotW = Math.max(10, cssW - padL - padR);
  const plotH = Math.max(10, cssH - padT - padB);
  const effDur = Math.max(0.001, durationSec || resolveTelemetryDuration(telemetry) || 1);
  const steps = telemetry.steps || [];
  const segments = telemetry.segments || [];
  const predictions = telemetry.predictions || [];
  const dt = 1 / (Number(telemetry.controlHz) || 30);

  const timeToX = (t) => padL + clamp(t / effDur, 0, 1) * plotW;

  // 1. Background takeover & braking/hold bands
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg || seg.source === "policy") continue;
    const nextSeg = segments[i + 1];
    const startSec = Number(seg.startSec) || 0;
    const rawEnd = nextSeg ? Math.max(Number(seg.endSec) || startSec, Number(nextSeg.startSec) || startSec) : (Number(seg.endSec) || startSec) + dt;
    const x1 = timeToX(startSec);
    const x2 = Math.max(x1 + 2, timeToX(rawEnd));

    if (seg.source === "human") {
      ctx.fillStyle = "rgba(245, 158, 11, 0.20)";
      ctx.fillRect(x1, padT, x2 - x1, plotH);
      ctx.fillStyle = "#f59e0b";
      ctx.fillRect(x1, padT, x2 - x1, 3);
      if (x2 - x1 >= 38) {
        ctx.fillStyle = "#fbbf24";
        ctx.font = "600 10px Inter, sans-serif";
        ctx.textAlign = "left";
        ctx.fillText("HUMAN", x1 + 4, padT + 13);
      }
    } else {
      ctx.fillStyle = "rgba(148, 163, 184, 0.16)";
      ctx.fillRect(x1, padT, x2 - x1, plotH);
      ctx.fillStyle = "#94a3b8";
      ctx.fillRect(x1, padT, x2 - x1, 2);
      if (x2 - x1 >= 44) {
        ctx.fillStyle = "#cbd5e1";
        ctx.font = "600 9.5px Inter, sans-serif";
        ctx.textAlign = "left";
        ctx.fillText(String(seg.source).toUpperCase(), x1 + 4, padT + 13);
      }
    }
  }

  // 2. Determine visible axes & Y range
  const visibleAxes = selectedAxis === "all"
    ? [0, 1, 2, 3, 4, 5, 6]
    : [clamp(Number(selectedAxis) || 0, 0, 6)];

  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < steps.length; i += 1) {
    const st = steps[i];
    for (const ax of visibleAxes) {
      const m = st.measured?.[ax];
      const tg = st.target?.[ax];
      if (typeof m === "number" && Number.isFinite(m)) {
        if (m < minVal) minVal = m;
        if (m > maxVal) maxVal = m;
      }
      if (typeof tg === "number" && Number.isFinite(tg)) {
        if (tg < minVal) minVal = tg;
        if (tg > maxVal) maxVal = tg;
      }
    }
  }
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
    minVal = -1;
    maxVal = 1;
  }
  const rawSpan = Math.max(0.16, maxVal - minVal);
  const yMin = minVal - rawSpan * 0.1;
  const yMax = maxVal + rawSpan * 0.1;
  const ySpan = Math.max(1e-6, yMax - yMin);
  const valToY = (v) => padT + (1 - (v - yMin) / ySpan) * plotH;

  // 3. Horizontal grid lines & Y labels
  ctx.strokeStyle = "rgba(52, 66, 82, 0.55)";
  ctx.lineWidth = 1;
  ctx.font = "10.5px SFMono-Regular, Consolas, monospace";
  ctx.fillStyle = "#8794a3";
  ctx.textAlign = "right";
  const yTicks = 4;
  for (let t = 0; t <= yTicks; t += 1) {
    const ratio = t / yTicks;
    const val = yMax - ratio * ySpan;
    const y = padT + ratio * plotH;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
    ctx.fillText(`${val >= 0 ? "+" : ""}${val.toFixed(2)}`, padL - 6, y + 3.5);
  }

  // Zero reference line if inside domain
  if (yMin < 0 && yMax > 0) {
    const yZero = valToY(0);
    ctx.strokeStyle = "rgba(148, 163, 184, 0.35)";
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(padL, yZero);
    ctx.lineTo(padL + plotW, yZero);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // X-axis time ticks
  ctx.textAlign = "center";
  ctx.fillStyle = "#8794a3";
  const xTickCount = Math.min(8, Math.max(3, Math.floor(plotW / 120)));
  for (let k = 0; k <= xTickCount; k += 1) {
    const tVal = (k / xTickCount) * effDur;
    const x = timeToX(tVal);
    ctx.fillText(`${tVal.toFixed(1)}s`, x, padT + plotH + 16);
  }

  // Subtle prediction arrival ticks along bottom border
  for (let i = 0; i < predictions.length; i += 1) {
    const pred = predictions[i];
    const px = timeToX(Number(pred.tSec) || 0);
    ctx.strokeStyle = pred.accepted === false ? "rgba(248, 113, 113, 0.85)" : "rgba(56, 189, 248, 0.55)";
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(px, padT + plotH - 5);
    ctx.lineTo(px, padT + plotH);
    ctx.stroke();
  }

  // 4. Draw target (dashed) + measured (solid) curves
  if (steps.length >= 2) {
    const singleSelected = visibleAxes.length === 1;

    // Target dashed curves
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = singleSelected ? 1.65 : 1.1;
    ctx.globalAlpha = singleSelected ? 0.9 : 0.4;
    for (const ax of visibleAxes) {
      ctx.strokeStyle = JOINT_COLORS[ax % JOINT_COLORS.length];
      ctx.beginPath();
      for (let i = 0; i < steps.length; i += 1) {
        const x = timeToX(steps[i].tSec || 0);
        const y = valToY(Number(steps[i].target?.[ax] ?? 0));
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    ctx.restore();

    // Measured solid curves
    ctx.save();
    ctx.setLineDash([]);
    ctx.lineWidth = singleSelected ? 2.25 : 1.65;
    for (const ax of visibleAxes) {
      ctx.strokeStyle = JOINT_COLORS[ax % JOINT_COLORS.length];
      ctx.beginPath();
      for (let i = 0; i < steps.length; i += 1) {
        const x = timeToX(steps[i].tSec || 0);
        const y = valToY(Number(steps[i].measured?.[ax] ?? 0));
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    ctx.restore();
  } else if (steps.length === 0) {
    ctx.fillStyle = "#8794a3";
    ctx.textAlign = "center";
    ctx.font = "12px Inter, sans-serif";
    ctx.fillText("该 Rollout 暂无逐帧关节遥测点", padL + plotW / 2, padT + plotH / 2);
  }

  // 5. Vertical playhead line & active joint dots
  const playX = timeToX(currentTime);
  ctx.strokeStyle = "#f8fafc";
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(playX, padT);
  ctx.lineTo(playX, padT + plotH);
  ctx.stroke();

  // Playhead top cap triangle
  ctx.fillStyle = "#f8fafc";
  ctx.beginPath();
  ctx.moveTo(playX - 4.5, padT);
  ctx.lineTo(playX + 4.5, padT);
  ctx.lineTo(playX, padT + 6);
  ctx.closePath();
  ctx.fill();

  const nearest = findNearestStep(steps, currentTime);
  if (nearest) {
    for (const ax of visibleAxes) {
      const val = Number(nearest.measured?.[ax]);
      if (!Number.isFinite(val)) continue;
      const py = valToY(val);
      ctx.fillStyle = JOINT_COLORS[ax % JOINT_COLORS.length];
      ctx.beginPath();
      ctx.arc(playX, py, 3.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#080c12";
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }

  ctx.restore();
};

export const bindRolloutSyncPlayerEvents = ({ refreshData, renderAndBind, onRolloutUpdated } = {}) => {
  teardownActiveBindings();
  if (typeof document === "undefined") return;
  if (!playerState.open) {
    document.querySelectorAll("body > #rollout-sync-player-modal").forEach((el) => el.remove());
    return;
  }

  // Portal freshly rendered modal onto document.body so it escapes .workspace/.page stacking contexts
  const inlineModal = document.querySelector(".ds-workbench #rollout-sync-player-modal");
  if (inlineModal && document.body) {
    document.querySelectorAll("body > #rollout-sync-player-modal").forEach((el) => {
      if (el !== inlineModal) el.remove();
    });
    document.body.appendChild(inlineModal);
  }

  const modal = document.getElementById("rollout-sync-player-modal");
  if (!modal) return;

  const videos = [...modal.querySelectorAll("video[data-rp-video]")];
  const masterVideo = videos[0] || null;
  const canvas = modal.querySelector("canvas[data-rp-canvas]");
  const scrubber = modal.querySelector("input[data-rp-scrubber]");
  const timeEl = modal.querySelector("[data-rp-time]");
  const readoutEl = modal.querySelector("[data-rp-readout]");
  const playBtn = modal.querySelector("[data-rp-play]");

  const getEffectiveDuration = () => {
    const telDur = resolveTelemetryDuration(playerState.telemetry);
    const vidDur = masterVideo && Number.isFinite(masterVideo.duration) && masterVideo.duration > 0
      ? masterVideo.duration
      : 0;
    const dur = Math.max(telDur, vidDur, playerState.durationSec || 0);
    return dur > 0 ? dur : 0.01;
  };

  const setPlayButtonUi = (playing) => {
    playerState.playing = playing;
    if (!playBtn) return;
    playBtn.innerHTML = `${icon(playing ? "pause" : "play")}<span>${playing ? "暂停" : "播放"}</span>`;
  };

  const updateVisualUi = (timeSec, { updateScrubber = true } = {}) => {
    const dur = getEffectiveDuration();
    playerState.durationSec = dur;
    const clamped = clamp(timeSec, 0, dur);
    playerState.currentTime = clamped;

    if (scrubber) {
      scrubber.max = dur.toFixed(3);
      if (updateScrubber) scrubber.value = clamped.toFixed(3);
    }
    if (timeEl) {
      timeEl.textContent = `${formatClock(clamped)} / ${formatClock(dur)}`;
    }
    if (readoutEl && playerState.telemetry) {
      readoutEl.innerHTML = buildReadoutHtml(playerState.telemetry, clamped);
    }
    if (canvas && playerState.telemetry) {
      drawTelemetryCanvas(canvas, playerState.telemetry, clamped, dur, playerState.selectedAxis);
    }
  };

  const seekVideoElement = (videoEl, targetSec, { force = false } = {}) => {
    const vDur = Number.isFinite(videoEl.duration) && videoEl.duration > 0
      ? videoEl.duration
      : getEffectiveDuration();
    const clamped = clamp(targetSec, 0, vDur);
    videoEl.dataset.rpPendingTime = String(clamped);
    if (videoEl.readyState < 1) return;
    if (!force && videoEl.seeking) {
      videoEl._rpQueuedSeek = clamped;
      return;
    }
    videoEl._rpQueuedSeek = null;
    if (Math.abs(videoEl.currentTime - clamped) > 0.008 || force) {
      try {
        videoEl.currentTime = clamped;
      } catch {
        // ignore seek error before metadata ready
      }
    }
  };

  const seekAllTo = (targetSec, { updateScrubber = true, forceVideo = false } = {}) => {
    const dur = getEffectiveDuration();
    const clamped = clamp(targetSec, 0, dur);
    lastManualSeekMs = performance.now();
    updateVisualUi(clamped, { updateScrubber });
    videos.forEach((v) => seekVideoElement(v, clamped, { force: forceVideo }));
  };

  const pauseAll = () => {
    stopPlaybackLoop();
    videos.forEach((v) => {
      if (!v.paused) {
        try {
          v.pause();
        } catch {
          // ignore
        }
      }
    });
    setPlayButtonUi(false);
  };

  const runPlaybackFrame = (nowMs) => {
    if (!playerState.open || !playerState.playing || isScrubbing) {
      rafHandle = null;
      return;
    }

    if (masterVideo) {
      if (masterVideo.paused || masterVideo.ended) {
        if (masterVideo.ended) {
          updateVisualUi(getEffectiveDuration());
        }
        pauseAll();
        return;
      }
      const t = masterVideo.currentTime || 0;
      updateVisualUi(t);
      // Keep secondary cameras tightly synchronized to master camera
      for (let i = 1; i < videos.length; i += 1) {
        const follower = videos[i];
        if (follower.readyState >= 2) {
          if (follower.paused && !follower.ended) {
            follower.play().catch(() => {});
          }
          if (Math.abs(follower.playbackRate - playerState.playbackRate) > 0.01) {
            follower.playbackRate = playerState.playbackRate;
          }
          if (!follower.seeking && Math.abs(follower.currentTime - t) > 0.08) {
            try {
              follower.currentTime = clamp(t, 0, follower.duration || t);
            } catch {
              // ignore
            }
          }
        }
      }
    } else {
      // Telemetry-only synthetic playback clock when no MP4 cameras exist
      if (!syntheticLastTickMs) syntheticLastTickMs = nowMs;
      const elapsedSec = ((nowMs - syntheticLastTickMs) / 1000) * playerState.playbackRate;
      syntheticLastTickMs = nowMs;
      const dur = getEffectiveDuration();
      const nextTime = playerState.currentTime + Math.max(0, elapsedSec);
      if (nextTime >= dur) {
        updateVisualUi(dur);
        pauseAll();
        return;
      }
      updateVisualUi(nextTime);
    }

    rafHandle = window.requestAnimationFrame(runPlaybackFrame);
  };

  const startPlayback = async () => {
    isScrubbing = false;
    const dur = getEffectiveDuration();
    if (playerState.currentTime >= dur - 0.02) {
      seekAllTo(0, { forceVideo: true });
    }
    videos.forEach((v) => {
      v.muted = true;
      v.playbackRate = playerState.playbackRate;
    });

    if (masterVideo) {
      try {
        await Promise.all(videos.map((v) => v.play().catch(() => undefined)));
      } catch {
        // handled below
      }
      if (masterVideo.paused) {
        setPlayButtonUi(false);
        return;
      }
    }

    setPlayButtonUi(true);
    stopPlaybackLoop();
    syntheticLastTickMs = performance.now();
    rafHandle = window.requestAnimationFrame(runPlaybackFrame);
  };

  // Initialize video metadata, queued seek flushing, and playbackRate
  videos.forEach((videoEl) => {
    videoEl.playbackRate = playerState.playbackRate;
    videoEl.addEventListener("loadedmetadata", () => {
      videoEl.playbackRate = playerState.playbackRate;
      const pending = Number(videoEl.dataset.rpPendingTime ?? playerState.currentTime);
      if (Number.isFinite(pending) && pending > 0) {
        seekVideoElement(videoEl, pending, { force: true });
      }
      updateVisualUi(playerState.currentTime);
    });
    videoEl.addEventListener("seeked", () => {
      if (typeof videoEl._rpQueuedSeek === "number") {
        const nextTarget = videoEl._rpQueuedSeek;
        videoEl._rpQueuedSeek = null;
        seekVideoElement(videoEl, nextTarget, { force: true });
      }
    });
  });

  if (masterVideo) {
    masterVideo.addEventListener("timeupdate", () => {
      // Never snap back when paused, ended, or actively scrubbing
      if (
        masterVideo.paused
        || masterVideo.ended
        || isScrubbing
        || !playerState.playing
        || (performance.now() - lastManualSeekMs < 150)
      ) {
        return;
      }
      updateVisualUi(masterVideo.currentTime || 0);
    });
    masterVideo.addEventListener("ended", () => {
      updateVisualUi(getEffectiveDuration());
      pauseAll();
    });
  }

  // Close & backdrop & retry buttons
  modal.querySelector("[data-rp-close]")?.addEventListener("click", () => {
    closeRolloutSyncPlayer({ renderAndBind });
  });
  modal.addEventListener("click", (event) => {
    if (event.target === modal) {
      closeRolloutSyncPlayer({ renderAndBind });
    }
  });
  modal.querySelector("[data-rp-retry]")?.addEventListener("click", () => {
    void openRolloutSyncPlayer(playerState.evalRunId, playerState.rolloutId, { renderAndBind });
  });

  // Play/Pause & frame step buttons
  playBtn?.addEventListener("click", () => {
    if (playerState.playing) {
      pauseAll();
    } else {
      void startPlayback();
    }
  });

  modal.querySelectorAll("[data-rp-step-frame]").forEach((btn) => {
    btn.addEventListener("click", () => {
      pauseAll();
      const deltaFrames = Number(btn.dataset.rpStepFrame) || 0;
      const hz = Number(playerState.telemetry?.controlHz) || 30;
      const nextSec = playerState.currentTime + deltaFrames * (1 / hz);
      seekAllTo(nextSec, { forceVideo: true });
    });
  });

  // Master range scrubber (clean pause+drag without stale timeupdate snap-back)
  scrubber?.addEventListener("pointerdown", () => {
    isScrubbing = true;
    pauseAll();
  });
  scrubber?.addEventListener("input", (event) => {
    isScrubbing = true;
    const val = Number(event.currentTarget.value) || 0;
    seekAllTo(val, { updateScrubber: false, forceVideo: false });
  });
  scrubber?.addEventListener("change", (event) => {
    const val = Number(event.currentTarget.value) || 0;
    seekAllTo(val, { updateScrubber: true, forceVideo: true });
    isScrubbing = false;
  });

  // Playback rate pills (in-place update so video buffers stay intact)
  const rateBtns = [...modal.querySelectorAll("[data-rp-rate]")];
  rateBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const rate = Number(btn.dataset.rpRate) || 1.0;
      playerState.playbackRate = rate;
      videos.forEach((v) => {
        v.playbackRate = rate;
      });
      rateBtns.forEach((b) => b.classList.toggle("active", Math.abs((Number(b.dataset.rpRate) || 1) - rate) < 0.01));
    });
  });

  // Axis filter pills (in-place redraw without reloading videos)
  const axisBtns = [...modal.querySelectorAll("[data-rp-axis]")];
  axisBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const axis = btn.dataset.rpAxis || "all";
      playerState.selectedAxis = axis === "all" ? "all" : Number(axis);
      axisBtns.forEach((b) => b.classList.toggle("active", (b.dataset.rpAxis || "all") === axis));
      updateVisualUi(playerState.currentTime);
    });
  });

  // Interactive 7-DoF Canvas click & drag seeking
  if (canvas) {
    let canvasDragging = false;
    const clientXToTime = (clientX) => {
      const rect = canvas.getBoundingClientRect();
      const plotW = Math.max(1, rect.width - CHART_PADDING.left - CHART_PADDING.right);
      const ratio = clamp((clientX - rect.left - CHART_PADDING.left) / plotW, 0, 1);
      return ratio * getEffectiveDuration();
    };

    canvas.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      canvasDragging = true;
      isScrubbing = true;
      pauseAll();
      canvas.setPointerCapture?.(event.pointerId);
      seekAllTo(clientXToTime(event.clientX), { forceVideo: false });
    });

    canvas.addEventListener("pointermove", (event) => {
      if (!canvasDragging) return;
      event.preventDefault();
      isScrubbing = true;
      seekAllTo(clientXToTime(event.clientX), { forceVideo: false });
    });

    const finishCanvasDrag = (event) => {
      if (!canvasDragging) return;
      canvasDragging = false;
      seekAllTo(clientXToTime(event.clientX), { forceVideo: true });
      isScrubbing = false;
      if (canvas.hasPointerCapture?.(event.pointerId)) {
        canvas.releasePointerCapture(event.pointerId);
      }
    };

    canvas.addEventListener("pointerup", finishCanvasDrag);
    canvas.addEventListener("pointercancel", () => {
      canvasDragging = false;
      isScrubbing = false;
    });
  }

  // Inline success & attribution PATCH updates
  const patchRollout = async (patchBody, toastMsg) => {
    const url = `/api/v1/eval-runs/${encodeURIComponent(playerState.evalRunId)}/rollouts/${encodeURIComponent(playerState.rolloutId)}`;
    const response = await fetch(url, {
      method: "PATCH",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(patchBody),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload?.error?.message || `保存失败 (${response.status})`);
    }
    const updated = payload.data || payload;
    if (playerState.telemetry) {
      if ("success" in updated) playerState.telemetry.success = updated.success;
      if ("zeroInterventionSuccess" in updated) {
        playerState.telemetry.zeroInterventionSuccess = updated.zeroInterventionSuccess;
      } else if ("success" in patchBody) {
        playerState.telemetry.zeroInterventionSuccess = patchBody.success === true && (playerState.telemetry.humanSteps || 0) === 0;
      }
      if (Array.isArray(updated.attributionTags)) {
        playerState.telemetry.attributionTags = updated.attributionTags;
      }
      if ("notes" in updated) {
        playerState.telemetry.notes = updated.notes;
      }
    }

    // Update header badge & tag pills in-place immediately so video state isn't interrupted
    const badgeSlot = modal.querySelector("[data-rp-status-badge]");
    if (badgeSlot) badgeSlot.innerHTML = renderStatusBadge(playerState.telemetry);
    const tagsSlot = modal.querySelector("[data-rp-tags-wrap]");
    if (tagsSlot) {
      tagsSlot.innerHTML = (playerState.telemetry?.attributionTags || [])
        .map((t) => `<span class="rp-tag-pill">${escapeHtml(t)}</span>`)
        .join("");
    }

    showToast(toastMsg);
    if (typeof onRolloutUpdated === "function") {
      await onRolloutUpdated(updated, { evalRunId: playerState.evalRunId, rolloutId: playerState.rolloutId });
    } else if (typeof refreshData === "function") {
      await refreshData({ silent: true, forceRender: false });
    }
  };

  modal.querySelectorAll("[data-rp-set-success]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const success = btn.dataset.rpSetSuccess === "true";
      btn.disabled = true;
      try {
        await patchRollout(
          { success },
          `${playerState.rolloutId} 已标为「${success ? "成功" : "失败"}」`,
        );
      } catch (error) {
        showToast(`更新判定失败：${error.message}`);
      } finally {
        btn.disabled = false;
      }
    });
  });

  modal.querySelector("[data-rp-edit-tags]")?.addEventListener("click", async (event) => {
    const btn = event.currentTarget;
    const current = (playerState.telemetry?.attributionTags || []).join(", ");
    const raw = window.prompt(
      `请编辑 ${playerState.rolloutId} 的人工归因标签（逗号分隔，如：抓偏, 撞盘, OOD盘色）`,
      current,
    );
    if (raw === null) return;
    const attributionTags = raw.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    btn.disabled = true;
    try {
      await patchRollout(
        { attributionTags },
        `已更新 ${playerState.rolloutId} 归因标签`,
      );
    } catch (error) {
      showToast(`保存归因失败：${error.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  // Global Escape key, pointerup safeguard, and window resize redraw
  const onKeyDown = (event) => {
    if (!playerState.open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closeRolloutSyncPlayer({ renderAndBind });
    } else if (event.key === " " && !["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(document.activeElement?.tagName || "")) {
      event.preventDefault();
      if (playerState.playing) pauseAll();
      else void startPlayback();
    }
  };
  const onWindowPointerUp = () => {
    isScrubbing = false;
  };
  const onResize = () => {
    if (playerState.open && playerState.telemetry) {
      updateVisualUi(playerState.currentTime);
    }
  };

  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("pointerup", onWindowPointerUp);
  window.addEventListener("resize", onResize);

  activeCleanup = () => {
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("pointerup", onWindowPointerUp);
    window.removeEventListener("resize", onResize);
  };

  // Initial render of canvas & restored seek position
  if (playerState.telemetry) {
    updateVisualUi(playerState.currentTime);
    if (playerState.currentTime > 0) {
      videos.forEach((v) => seekVideoElement(v, playerState.currentTime, { force: true }));
    }
  }
};
