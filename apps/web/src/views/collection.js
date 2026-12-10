import { activeJobStatuses, state } from "../state.js";
import {
  escapeHtml,
  formatBytes,
  formatDuration,
  hardwareHealthLabel,
  hardwareStatusLabel,
  icon,
  lerobotPhaseLabel,
  preferredCamera,
  taskCompleted,
  taskOwner,
  taskPercent,
  taskScene,
  taskSource,
  taskStartedAt,
  taskStatusLabel,
  taskStatusMessage,
  taskTarget,
  taskUpdatedAt,
  trajectorySourceLabel,
} from "../ui-helpers.js";
import { renderStationHealth } from "./fleet.js";

let captureSocket = null;
let captureViewer = null;
let captureRuntimeJobId = null;
let captureClockTimer = null;
let captureFrameSequence = 0;

export const getCaptureViewer = () => captureViewer;

export const renderActiveTask = (task, { embedded = false } = {}) => {
  if (!task) {
    return `
      <div class="panel-heading"><div><span class="idle-dot"></span><span>任务待命</span></div></div>
      <div class="empty-task"><span>${icon("radio")}</span><h2>当前没有正在执行的采集任务</h2><p>选择一个可用工位并创建 RoboTwin 仿真或 LeRobot 实机采集任务。</p><button class="secondary-button" data-open-task>开始配置</button></div>
    `;
  }

  const wrapper = embedded ? "article" : "div";
  const uploading = task.status === "uploading";
  const uploadProgress = task.uploadProgress || {};
  const progressPercent = uploading ? Number(uploadProgress.percent || 0) : taskPercent(task);
  const progressLabel = uploading ? "上传进度" : "采集进度";
  const progressValue = uploading
    ? `${uploadProgress.completedFiles || 0} / ${uploadProgress.totalFiles || 0} 个文件`
    : `${taskCompleted(task)} / ${taskTarget(task)} 条`;
  const statusMessage = taskStatusMessage(task);
  const statusIcon = uploading && uploadProgress.retryMessage ? "wifi" : "activity";
  return `<${wrapper} class="active-task-card">${embedded ? "" : `<div class="panel-heading"><div><span class="live-dot"></span><span>任务监控</span></div><button class="ghost-button">任务详情${icon("chevron")}</button></div>`}
    <div class="task-title"><span class="task-symbol">${icon("radio")}</span><div><small>${escapeHtml(task.id)}</small><h2>${escapeHtml(task.name)}</h2><p>${escapeHtml(taskSource(task))} · ${escapeHtml(taskScene(task))}</p></div><span class="running-badge">${escapeHtml(taskStatusLabel(task.status, task.kind))}</span></div>
    <div class="progress-copy"><span>${progressLabel}</span><strong>${progressValue}</strong></div>
    <div class="progress-track"><i style="--progress-ratio:${Math.max(0, Math.min(100, progressPercent)) / 100}"></i></div>
    <div class="task-stats"><div><small>当前工位</small><strong>${escapeHtml(task.stationId || "平台服务")}</strong></div><div><small>任务负责人</small><strong>${escapeHtml(taskOwner(task))}</strong></div><div><small>启动时间</small><strong>${escapeHtml(taskStartedAt(task))}</strong></div><div><small>完成进度</small><strong>${Math.max(0, Math.min(100, progressPercent))}%</strong></div></div>
    <div class="task-foot"><span class="task-live-message">${icon(statusIcon)}<span>${escapeHtml(statusMessage)}</span></span><time class="task-updated">更新于 ${escapeHtml(taskUpdatedAt(task))}</time>${task.kind === "lerobot.collection" ? `<button class="primary-button" data-enter-capture="${escapeHtml(task.id)}">进入采集界面</button>` : `<button class="danger-button" id="stop-task" data-task-id="${escapeHtml(task.id)}" ${task.status === "stopping" || uploading ? "disabled" : ""}>停止任务</button>`}</div>
  </${wrapper}>`;
};

export const renderActiveTasks = (tasks) => {
  if (!tasks.length) return renderActiveTask(null);
  return `
    <div class="panel-heading"><div><span class="live-dot"></span><span>任务监控</span><small>${tasks.length} 个工位任务同步中</small></div></div>
    <div class="active-task-list">${tasks.map((task) => renderActiveTask(task, { embedded: true })).join("")}</div>
  `;
};

export const renderTrajectories = () => (state.episodes.length ? state.episodes.map((trajectory) => `
  <tr>
    <td><strong>${escapeHtml(trajectory.id)}</strong><small>${escapeHtml(new Date(trajectory.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }))}</small></td>
    <td>${escapeHtml(trajectory.task || trajectory.taskName || "RoboTwin 轨迹")}</td>
    <td><span class="source-tag">${escapeHtml(trajectory.dataKindLabel || trajectorySourceLabel(trajectory))}</span><small>${escapeHtml(trajectory.stationId || trajectory.sourceDatasetName || "平台产物")}</small>${trajectory.conversionPolicy ? `<small>${escapeHtml(trajectory.conversionPolicy)}</small>` : ""}</td>
    <td>${trajectory.frames ?? 0} 帧</td>
    <td>${formatDuration(trajectory.durationSeconds)}</td>
    <td>${formatBytes(trajectory.sizeBytes)}</td>
    <td><span class="quality ${trajectory.quality === "passed" || trajectory.quality === "通过" ? "passed" : "pending"}">${trajectory.quality === "passed" || trajectory.quality === "通过" ? "通过" : "待检查"}</span></td>
    <td><button class="table-action" data-trajectory="${escapeHtml(trajectory.id)}">${icon("play")}检查</button></td>
  </tr>
`).join("") : `<tr><td colspan="8"><div class="table-empty"><span>${icon("layers")}</span><strong>暂无采集轨迹</strong><small>完成采集任务并通过校验后，轨迹会显示在这里。</small></div></td></tr>`);

export const renderCollectionPage = () => {
  const selectedStation = state.stations.find((station) => station.id === state.selectedStationId);
  const canOperate = ["admin", "operator"].includes(state.currentUser?.role);
  return `
    <div class="page-heading">
      <div><span class="eyebrow">COLLECTION CENTER</span><h1>数据采集</h1><p>统一管理 RoboTwin 仿真和 LeRobot 实机示教 / 主从遥操采集任务。</p></div>
      <div class="page-heading-actions"><button class="collection-launch-button" id="create-lerobot-task" ${canOperate && state.boundStationId ? "" : "disabled title=\"需要在已绑定 Agent 的本机工位创建\""}>${icon("radio")}单臂手动示教</button><button class="collection-launch-button" id="create-lerobot-teleop-task" ${canOperate && state.boundStationId ? "" : "disabled title=\"需要在已绑定 Agent 的本机工位创建\""}>${icon("radio")}主从摇操采集</button><button class="collection-launch-button" id="create-task" ${canOperate ? "" : "disabled title=\"只读账户不能创建任务\""}>${icon("layers")}新建仿真采集</button></div>
    </div>

    <div class="content-grid collection-content-grid">
      <section class="panel task-panel collection-task-panel" id="active-task-panel">${renderActiveTasks(state.jobs.filter((job) => activeJobStatuses.has(job.status)))}</section>

      <section class="panel health-panel collection-station-health">
        <div class="panel-heading"><div><span>工位运行状态</span></div><button class="icon-button" id="open-stations">${icon("grid")}</button></div>
        <div class="health-list">${renderStationHealth()}</div>
      </section>
      ${selectedStation?.hardwareSummary ? `<section class="panel health-panel collection-hardware-panel"><div class="panel-heading"><div><span>当前工位硬件</span><small>${escapeHtml(selectedStation.name || selectedStation.id)}</small></div></div><div class="station-hardware-inline"><div><small>机械臂</small><strong>${selectedStation.hardwareSummary.connectedArmCount || 0} 台 · ${hardwareStatusLabel(selectedStation.hardwareSummary.armConnectionStatus)}</strong></div><div><small>相机</small><strong>${selectedStation.hardwareSummary.readyCameraCount || 0}/${selectedStation.hardwareSummary.cameraCount || 0} 台就绪</strong></div></div></section>` : ""}
    </div>

    <section class="panel trajectory-panel">
      <div class="panel-heading"><div><span>最近采集轨迹</span><small>原采集数据与转换数据分开标记</small></div><div class="panel-tools"><label class="search-box">${icon("search")}<input placeholder="搜索轨迹 ID 或任务" /></label><button class="ghost-button" data-overview-route="trajectory">查看全部${icon("chevron")}</button></div></div>
      <div class="table-wrap"><table><thead><tr><th>轨迹 ID</th><th>所属任务</th><th>数据类型</th><th>数据帧</th><th>时长</th><th>大小</th><th>检查状态</th><th>操作</th></tr></thead><tbody>${renderTrajectories()}</tbody></table></div>
    </section>
  `;
};

export const renderCapturePage = () => {
  const job = state.jobs.find((item) => item.id === state.captureJobId && item.kind === "lerobot.collection");
  if (!job) return `<div class="page-heading"><div><span class="eyebrow">LEROBOT COLLECTION</span><h1>采集任务不存在</h1><p>任务可能已经结束或当前账户无权访问。</p></div><button class="ghost-button" data-capture-back>返回采集中心</button></div>`;
  const terminal = ["completed", "cancelled", "failed"].includes(job.status);
  const phase = terminal ? job.status : job.runtime?.phase || "connecting";
  const cameras = job.runtime?.cameras || [];
  const selectedCamera = preferredCamera(cameras);
  const recording = phase === "recording";
  const ready = phase === "ready";
  const controllable = ["preparing", "running"].includes(job.status);
  const controlPending = Boolean(job.runtime?.pendingControl);
  const teleoperation = job.spec?.mode === "teleoperation";
  const hardwareHealth = hardwareHealthLabel(job.runtime?.hardwareHealth, job.runtime?.hardwareError);
  return `<div class="capture-page" data-capture-job="${escapeHtml(job.id)}">
    <div class="page-heading capture-heading"><div><span class="eyebrow">${teleoperation ? "LEROBOT TELEOPERATION" : "LEROBOT MANUAL TEACHING"}</span><h1>${escapeHtml(job.name)}</h1><p>${escapeHtml(job.spec.singleTask)} · ${escapeHtml(job.stationId)}</p></div><button class="ghost-button" data-capture-back>${icon("chevron")}返回采集中心</button></div>
    <section class="capture-status-bar"><div><small>任务阶段</small><strong data-capture-phase>${escapeHtml(lerobotPhaseLabel(phase))}</strong></div><div><small>Episode</small><strong>${taskCompleted(job)} / ${taskTarget(job)}</strong></div><div><small>本条时间</small><strong><span data-record-elapsed>${recording ? "00:00" : "--:--"}</span> / ${job.spec.episodeTimeS} 秒</strong></div><div><small>实时连接</small><strong data-preview-status>${terminal ? "任务已结束" : "正在连接本机 Agent"}</strong></div><div><small>硬件链路</small><strong data-hardware-health>${escapeHtml(hardwareHealth)}</strong></div></section>
    <div class="capture-visual-grid">
      <section class="panel capture-camera-panel"><div class="panel-heading"><div><span>LeRobot 相机画面</span><small>默认优先 wrist</small></div><span class="capture-live-dot"><i></i>LIVE</span></div><div class="capture-camera-stage"><canvas data-capture-camera aria-label="LeRobot 实时相机画面"></canvas><div class="capture-camera-empty" data-camera-empty>${icon("radio")}<strong>等待相机画面</strong><small>画面来自 LeRobot 当前 observation</small></div></div><div class="capture-camera-tabs" data-camera-tabs>${cameras.map((name) => `<button class="${name === selectedCamera ? "active" : ""}" data-camera-name="${escapeHtml(name)}">${escapeHtml(name)}</button>`).join("")}</div></section>
      <section class="panel capture-robot-panel"><div class="panel-heading"><div><span>Panthera 数字模型</span><small>鼠标旋转、缩放和平移</small></div><button class="ghost-button" data-reset-robot-view>恢复视角</button></div><div class="capture-robot-stage" data-robot-viewer><div class="capture-camera-empty">${icon("activity")}<strong>正在加载完整 URDF</strong></div></div></section>
    </div>
    <section class="panel capture-controls"><div class="capture-control-copy"><span class="status-pill ${recording ? "busy" : ready || job.status === "completed" ? "online" : "offline"}"><i></i>${escapeHtml(lerobotPhaseLabel(phase))}</span><small>${job.status === "failed" ? escapeHtml(job.error?.message || "LeRobot 任务执行失败") : terminal ? escapeHtml(job.lastEvent?.message || lerobotPhaseLabel(phase)) : controlPending ? "控制命令处理中…" : recording ? "离开页面不会中断当前 Episode" : "点击开始后才会写入数据集"}</small></div><div class="capture-control-buttons"><button class="primary-button" data-lerobot-control="start_episode" ${ready && !controlPending ? "" : "disabled"}>${icon("play")}开始本条</button><button class="secondary-button" data-lerobot-control="end_episode" ${recording && !controlPending ? "" : "disabled"}>结束本条</button><button class="secondary-button" data-lerobot-control="rerecord_episode" ${recording && !controlPending ? "" : "disabled"}>重采本条</button><button class="danger-button" data-lerobot-control="stop_recording" ${controllable && !controlPending ? "" : "disabled"}>结束任务</button></div><div class="capture-shortcuts"><span>Space / Enter 开始</span><span>→ / N 结束本条</span><span>← / R 重采</span><span>Esc / Q 结束任务</span></div></section>
  </div>`;
};

export const cleanupCaptureRuntime = () => {
  captureSocket?.close();
  captureSocket = null;
  captureViewer?.dispose?.();
  captureViewer = null;
  captureRuntimeJobId = null;
  captureFrameSequence += 1;
  if (captureClockTimer) window.clearInterval(captureClockTimer);
  captureClockTimer = null;
};

export const updateCameraTabs = (names) => {
  const tabs = document.querySelector("[data-camera-tabs]");
  if (!tabs) return;
  if (!names.includes(state.captureCamera)) state.captureCamera = preferredCamera(names);
  tabs.innerHTML = names.map((name) => `<button class="${name === state.captureCamera ? "active" : ""}" data-camera-name="${escapeHtml(name)}">${escapeHtml(name)}</button>`).join("");
};

const applyCapturePreview = (message) => {
  const cameras = message.cameras || {};
  const names = Object.keys(cameras);
  updateCameraTabs(names);
  const canvas = document.querySelector("[data-capture-camera]");
  const empty = document.querySelector("[data-camera-empty]");
  const frame = cameras[state.captureCamera] || cameras[preferredCamera(names)];
  if (canvas && frame) {
    const sequence = ++captureFrameSequence;
    const image = new Image();
    image.onload = () => {
      if (sequence !== captureFrameSequence) return;
      canvas.width = image.naturalWidth || image.width;
      canvas.height = image.naturalHeight || image.height;
      canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
      canvas.classList.add("visible");
      empty?.classList.add("hidden");
    };
    image.src = `data:image/jpeg;base64,${frame}`;
  }
  captureViewer?.setJoints?.(message.joints || {});
  const status = document.querySelector("[data-preview-status]");
  if (status) status.textContent = "实时同步";
};

export const startCaptureRuntime = async () => {
  const jobId = state.captureJobId;
  if (!jobId || !document.querySelector("[data-capture-job]")) return;
  cleanupCaptureRuntime();
  const job = state.jobs.find((item) => item.id === jobId);
  captureRuntimeJobId = jobId;
  const updateClock = () => {
    const currentJob = state.jobs.find((item) => item.id === jobId);
    const target = document.querySelector("[data-record-elapsed]");
    if (!target) return;
    if (currentJob?.runtime?.phase !== "recording" || !currentJob.runtime.episodeStartedAt) {
      target.textContent = "--:--";
      return;
    }
    const seconds = Math.max(0, Math.floor((Date.now() - new Date(currentJob.runtime.episodeStartedAt).getTime()) / 1000));
    target.textContent = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  };
  updateClock();
  captureClockTimer = window.setInterval(updateClock, 250);
  const viewerContainer = document.querySelector("[data-robot-viewer]");
  if (viewerContainer) {
    import("../robot-viewer.js").then(async ({ createPantheraViewer }) => {
      if (captureRuntimeJobId !== jobId) return;
      captureViewer = await createPantheraViewer(viewerContainer);
    }).catch((error) => {
      if (viewerContainer) viewerContainer.innerHTML = `<div class="capture-camera-empty">${icon("activity")}<strong>3D 模型加载失败</strong><small>${escapeHtml(error.message)}</small></div>`;
    });
  }
  if (["completed", "cancelled", "failed"].includes(job?.status)) return;
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  captureSocket = new WebSocket(`${protocol}//127.0.0.1:4174/preview?jobId=${encodeURIComponent(jobId)}`);
  captureSocket.addEventListener("open", () => {
    const status = document.querySelector("[data-preview-status]");
    if (status) status.textContent = "已连接，等待画面";
  });
  captureSocket.addEventListener("message", (event) => {
    try { applyCapturePreview(JSON.parse(event.data)); } catch { /* 忽略损坏的单帧。 */ }
  });
  captureSocket.addEventListener("close", () => {
    const status = document.querySelector("[data-preview-status]");
    if (status) status.textContent = "预览暂不可用";
  });
};
