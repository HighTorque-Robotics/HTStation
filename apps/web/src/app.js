import { api, ApiError } from "./api.js";
import {
  browserFileSelection,
  listBrowserUploadSessions,
  removeBrowserUploadSession,
  uploadBrowserDataset,
} from "./upload-client.js";

const app = document.querySelector("#app");
let captureSocket = null;
let captureViewer = null;
let captureRuntimeJobId = null;
let captureClockTimer = null;
let captureFrameSequence = 0;
let trajectoryViewer = null;
let trajectoryPlayTimer = null;
let trajectorySyncFrame = null;
let trajectorySyncVideo = null;
let trajectoryLastUiUpdate = 0;

const activeJobStatuses = new Set(["queued", "preparing", "running", "uploading", "stopping"]);

const initialView = window.location.hash.replace(/^#/, "");
const initialCaptureJobId = initialView.startsWith("capture/") ? initialView.slice("capture/".length) : "";
const initialTrajectoryDatasetId = initialView.startsWith("trajectory/dataset/") ? decodeURIComponent(initialView.slice("trajectory/dataset/".length)) : "";
const initialTrajectoryId = initialView.startsWith("trajectory/episode/")
  ? decodeURIComponent(initialView.slice("trajectory/episode/".length))
  : initialView.startsWith("trajectory/") && !initialTrajectoryDatasetId
    ? decodeURIComponent(initialView.slice("trajectory/".length))
    : "";
const initialTrainingJobId = initialView.startsWith("training/detail/")
  ? decodeURIComponent(initialView.slice("training/detail/".length))
  : "";

const state = {
  stations: [],
  jobs: [],
  modelAssets: [],
  episodes: [],
  catalog: { collection: { tasks: [] } },
  lerobotPolicies: { version: "lerobot-0.6.1", policies: [] },
  system: { storage: null, resources: null },
  selectedStationId: sessionStorage.getItem("htstation.station") || "",
  currentView: initialCaptureJobId ? "capture" : (initialTrajectoryId || initialTrajectoryDatasetId || initialView === "trajectory") ? "trajectory" : initialView.startsWith("training") ? "training" : ["overview", "stations", "datasets", "collection", "catalog", "accounts"].includes(initialView) ? initialView : "overview",
  captureJobId: initialCaptureJobId,
  trajectoryId: initialTrajectoryId,
  trajectoryDatasetId: initialTrajectoryDatasetId,
  trajectoryInspection: null,
  trajectoryVideoIndex: 0,
  captureCamera: sessionStorage.getItem("htstation.captureCamera") || "wrist",
  lerobotMode: "manual_teaching",
  stationDetailId: sessionStorage.getItem("htstation.station") || "",
  datasets: [],
  assetFilter: "all",
  assetSearch: "",
  assetPage: 1,
  assetPageSize: 20,
  assetPageData: { items: [], total: 0, page: 1, pageSize: 20 },
  assetDetailId: sessionStorage.getItem("htstation.asset") || "",
  assetFiles: [],
  assetEpisodes: null,
  assetUploading: false,
  assetUploadProgress: null,
  conversionDatasetId: "",
  trainingMode: initialView === "training/new" ? "new" : initialTrainingJobId ? "detail" : "list",
  trainingJobId: initialTrainingJobId,
  trainingStep: 1,
  trainingDraft: { name: "", taskDescription: "", datasetId: "", strategy: "act", params: { batchSize: 8, steps: 1000, learningRate: "1e-4", logFreq: 100 } },
  trainingPreflight: null,
  trainingEvents: [],
  trainingSubmitting: false,
  trainingOperation: null,
  pendingUploads: [],
  currentUser: null,
  currentSession: null,
  boundStationId: "",
  apiOnline: false,
  previewEpisodeId: "",
  authMode: "login",
  registrationResult: null,
  registrationRequests: [],
  users: [],
  sessions: [],
  agentStatus: { status: "checking", stationId: null, checkedAt: null, lastSuccessfulHeartbeatAt: null },
};

let refreshTimer;
let agentStatusTimer = null;
let agentStatusRequestId = 0;
let lastRenderedView = null;

const accountInitials = (user) => {
  if (!user) return "--";
  const source = user.displayName || user.username || "用户";
  return /^[\u4e00-\u9fff]/.test(source)
    ? source.slice(0, 1)
    : source.split(/[\s_-]+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase();
};

const roleLabel = (role) => ({ admin: "管理员", operator: "操作员", viewer: "查看者" }[role] || role || "未知");
const deviceLabel = (deviceType) => ({ Mac: "Mac", Windows: "Windows", Linux: "Linux", iOS: "iPhone / iPad", Android: "Android", Unknown: "未知设备" }[deviceType] || deviceType || "未知设备");

const escapeHtml = (value) => String(value)
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;")
  .replaceAll("'", "&#039;");

const mergePlainObjects = (base, override) => {
  const result = { ...base };
  Object.entries(override || {}).forEach(([key, value]) => {
    if (value && typeof value === "object" && !Array.isArray(value) && result[key] && typeof result[key] === "object" && !Array.isArray(result[key])) {
      result[key] = mergePlainObjects(result[key], value);
    } else {
      result[key] = value;
    }
  });
  return result;
};

const robotwinCameraOptions = ["D435", "D405", "L515", "Large_D435", "Large_L515"];

const icon = (name) => {
  const icons = {
    activity: '<path d="M4 12h3l2-6 4 12 2-6h5"/>',
    archive: '<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11h14V8M10 12h4"/>',
    chevron: '<path d="m9 18 6-6-6-6"/>',
    database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>',
    grid: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>',
    layers: '<path d="m12 3-9 5 9 5 9-5-9-5Z"/><path d="m3 12 9 5 9-5M3 16l9 5 9-5"/>',
    logout: '<path d="M10 17l5-5-5-5M15 12H3"/><path d="M14 4h5a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-5"/>',
    monitor: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>',
    pause: '<path d="M7 5v14M17 5v14"/>',
    play: '<path d="m8 5 11 7-11 7V5Z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    radio: '<circle cx="12" cy="12" r="2"/><path d="M5.6 18.4a9 9 0 0 1 0-12.8M18.4 5.6a9 9 0 0 1 0 12.8M8.5 15.5a5 5 0 0 1 0-7M15.5 8.5a5 5 0 0 1 0 7"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
    download: '<path d="M12 3v12M7 10l5 5 5-5M4 21h16"/>',
    flask: '<path d="M9 3h6M10 3v5l-5.4 9.1A2 2 0 0 0 6.3 20h11.4a2 2 0 0 0 1.7-2.9L14 8V3M7.8 15h8.4"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3A1.7 1.7 0 0 0 10 3V2.8h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1Z"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 14h10l1-14M9 7V4h6v3"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    wifi: '<path d="M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M12 20h.01"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
  };
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name] || ""}</svg>`;
};

const brandLogo = () => '<img class="brand-logo" src="/assets/htstation-gear-logo.png" alt="" aria-hidden="true" />';

const agentStatusCopy = {
  checking: { label: "检测中", detail: "正在检查本机 Agent" },
  online: { label: "Agent 在线", detail: "本机 Agent 可用，正在同步心跳" },
  unregistered: { label: "Agent 在线，待登录绑定", detail: "登录后将自动创建或匹配当前工位" },
  offline: { label: "Agent 离线", detail: "请检查 Agent 进程和网络连接" },
  unavailable: { label: "无法检测", detail: "未安装、未启动或本地接口不可访问" },
};

const agentStatusTime = (value) => {
  if (!value) return "尚未检测";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "检测时间未知";
  return `最近检测 ${date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}`;
};

const renderAgentStatus = () => {
  const status = state.agentStatus.status in agentStatusCopy ? state.agentStatus.status : "unavailable";
  const copy = agentStatusCopy[status];
  return `<div class="login-agent-status ${status}" id="login-agent-status" role="status" aria-live="polite"><span class="login-agent-status__dot"><i></i></span><span class="login-agent-status__copy"><strong>${copy.label}</strong><small>${copy.detail}</small></span><time>${agentStatusTime(state.agentStatus.checkedAt)}</time></div>`;
};

const updateAgentStatusDom = () => {
  const container = document.querySelector("#login-agent-status");
  if (!container) return;
  const replacement = document.createRange().createContextualFragment(renderAgentStatus());
  container.replaceWith(replacement);
};

const applySession = (session) => {
  state.currentUser = session.user;
  state.currentSession = session.session || null;
  const currentStationId = session.user.currentStationId || "";
  state.boundStationId = currentStationId;
  if (currentStationId) {
    state.selectedStationId = currentStationId;
    state.stationDetailId = currentStationId;
    sessionStorage.setItem("htstation.station", currentStationId);
  } else if (state.currentUser.role === "operator") {
    state.selectedStationId = "";
    state.stationDetailId = "";
    sessionStorage.removeItem("htstation.station");
  }
  state.pendingUploads = listBrowserUploadSessions(state.currentUser?.username || null);
};

const bindLocalAgentToSession = async () => {
  if (!state.currentUser || !["admin", "operator"].includes(state.currentUser.role)) return null;
  const challenge = await api.createStationContextChallenge();
  await api.enrollLocalAgentSession(challenge.challenge);
  const session = await api.getCurrentUser();
  applySession(session);
  return session;
};

const checkLocalAgentStatus = async () => {
  const requestId = ++agentStatusRequestId;
  state.agentStatus = { ...state.agentStatus, status: "checking" };
  updateAgentStatusDom();
  try {
    const result = await api.getLocalAgentStatus();
    if (requestId !== agentStatusRequestId) return;
    const status = ["online", "unregistered"].includes(result?.status) ? result.status : "offline";
    state.agentStatus = {
      status,
      stationId: result?.stationId || null,
      checkedAt: new Date().toISOString(),
      lastSuccessfulHeartbeatAt: result?.lastSuccessfulHeartbeatAt || null,
    };
  } catch {
    if (requestId !== agentStatusRequestId) return;
    state.agentStatus = {
      status: "unavailable",
      stationId: null,
      checkedAt: new Date().toISOString(),
      lastSuccessfulHeartbeatAt: null,
    };
  }
  updateAgentStatusDom();
};

const stopAgentStatusPolling = () => {
  if (agentStatusTimer) window.clearInterval(agentStatusTimer);
  agentStatusTimer = null;
  agentStatusRequestId += 1;
};

const startAgentStatusPolling = () => {
  if (agentStatusTimer || state.currentUser) return;
  void checkLocalAgentStatus();
  agentStatusTimer = window.setInterval(() => {
    if (document.visibilityState === "hidden" || state.currentUser) return;
    void checkLocalAgentStatus();
  }, 5000);
};

const stationLabel = (status) => ({
  online: "可用",
  busy: "执行中",
  offline: "离线",
  unknown: "未知",
}[status]);

const stationStatus = (station) => {
  if (!station) return "unknown";
  if (station.availability === "offline" || station.status === "offline") return "offline";
  return station.status || (state.jobs.some((job) => job.stationId === station.id && activeJobStatuses.has(job.status)) ? "busy" : "online");
};

const renderStationCards = () => state.stations.length ? state.stations.map((station) => {
  const status = stationStatus(station);
  return `
  <button class="station-card ${status} ${state.selectedStationId === station.id ? "selected" : ""}" data-select-station="${station.id}">
    <span class="station-card__top">
      <span class="station-icon">${icon("monitor")}</span>
      <span class="status-pill ${status}"><i></i>${state.selectedStationId === station.id ? "当前工位" : stationLabel(status)}</span>
    </span>
    <strong>${station.name}</strong>
    <small>${station.id} · ${station.ip || "未上报"}</small>
    <span class="station-meta"><span>${station.gpu || "未上报"}</span><span>负载 ${Number.isFinite(Number(station.load)) ? `${station.load}%` : "--"}</span></span>
    <span class="load-track"><i style="width:${Number.isFinite(Number(station.load)) ? Math.max(0, Math.min(100, Number(station.load))) : 0}%"></i></span>
  </button>
  `;
}).join("") : `<div class="empty-task station-empty"><span>${icon("monitor")}</span><h2>暂无已登记工位</h2><p>请管理员先登记工位，Station Agent 上线后会在这里显示。</p></div>`;

const taskSource = (task) => task.kind === "robotwin.replay" ? "SAPIEN 回放" : task.kind === "lerobot.collection" ? "LeRobot 实机" : task.kind === "model.deployment" ? "模型部署" : task.kind === "dataset.conversion" ? "数据转换" : task.kind === "model.training" ? "模型训练" : "RoboTwin";
const taskScene = (task) => task.spec?.singleTask || task.spec?.taskName || (task.kind === "model.deployment" ? `${task.spec?.modelName || "模型"} · ${task.spec?.task || "部署"}` : task.kind === "dataset.conversion" ? `${task.spec?.strategy || "策略"} · 独立产物` : task.kind === "model.training" ? `${task.spec?.strategy || "策略"} · LeRobot` : task.scene) || "--";
const taskCompleted = (task) => task.progress?.completed ?? task.completed ?? 0;
const taskTarget = (task) => task.progress?.target ?? task.target ?? 0;
const taskPercent = (task) => task.progress?.percent ?? task.progress ?? 0;
const taskOwner = (task) => task.requestedBy || task.owner || "operator";
const taskStartedAt = (task) => task.startedAt ? new Date(task.startedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }) : "待启动";
const taskStatusLabel = (status, kind = "") => ({
  queued: "排队中",
  preparing: "准备中",
  running: kind === "model.deployment" ? "部署中" : "采集中",
  uploading: "上传中",
  stopping: "停止中",
  completed: "已完成",
  cancelled: "已取消",
  failed: "失败",
}[status] || status || "处理中");
const taskUpdatedAt = (task) => {
  const value = task.lastEvent?.createdAt || task.updatedAt;
  if (!value) return "等待更新";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "更新时间未知";
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
};
const taskStatusMessage = (task) => {
  const uploadProgress = task.uploadProgress || {};
  if (task.status === "uploading" && uploadProgress.retryMessage) {
    const attempt = uploadProgress.retryAttempt ? `（第 ${uploadProgress.retryAttempt} 次）` : "";
    return `网络中断，正在重试${attempt}`;
  }
  if (task.lastEvent?.message) return task.lastEvent.message;
  if (task.status === "queued") return task.kind === "dataset.conversion" ? "等待开始转换" : task.kind === "model.training" ? "等待 LeRobot 训练执行器" : task.kind === "model.deployment" ? "等待工位 Agent 领取部署任务" : "等待 Station Agent 领取任务";
  if (task.status === "preparing") return task.kind === "lerobot.collection" || task.kind === "model.deployment" ? "正在连接机械臂和相机" : task.kind === "dataset.conversion" ? "正在检查转换条件" : "正在准备 RoboTwin 运行环境";
  if (task.status === "running") {
    if (task.kind === "lerobot.collection") return `${lerobotPhaseLabel(task.runtime?.phase)}，已完成 ${taskCompleted(task)}/${taskTarget(task)} 条 Episode`;
    return task.kind === "dataset.conversion" ? "正在复制并登记独立训练数据" : task.kind === "model.training" ? "训练执行器正在准备" : task.kind === "model.deployment" ? "LeRobot 推理正在执行" : `正在采集，已完成 ${taskCompleted(task)}/${taskTarget(task)} 条 Episode`;
  }
  if (task.status === "uploading") {
    return uploadProgress.currentPath ? `正在上传 ${uploadProgress.currentPath}` : "采集结果正在上传";
  }
  if (task.status === "stopping") return "正在停止任务，保留已生成的数据";
  return "服务端已同步任务状态";
};

const renderActiveTask = (task, { embedded = false } = {}) => {
  if (!task) {
    return `
      <div class="panel-heading"><div><span class="idle-dot"></span><span>任务待命</span></div></div>
      <div class="empty-task"><span>${icon("radio")}</span><h2>当前没有正在执行的采集任务</h2><p>选择一个可用工位并创建 RoboTwin 仿真采集任务。</p><button class="secondary-button" data-open-task>开始配置</button></div>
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

const renderActiveTasks = (tasks) => {
  if (!tasks.length) return renderActiveTask(null);
  return `
    <div class="panel-heading"><div><span class="live-dot"></span><span>任务监控</span><small>${tasks.length} 个工位任务同步中</small></div></div>
    <div class="active-task-list">${tasks.map((task) => renderActiveTask(task, { embedded: true })).join("")}</div>
  `;
};

const renderStationHealth = () => state.stations.length ? state.stations.map((station) => {
  const status = stationStatus(station);
  return `<div class="health-row"><span class="station-mini ${status}">${icon("monitor")}</span><div><strong>${station.id}</strong><small>${station.host}</small></div><span class="health-state ${status}">${stationLabel(status)}</span></div>`;
}).join("") : `<div class="empty-task station-empty"><span>${icon("wifi")}</span><h2>暂无工位心跳</h2><p>登记工位并启动 Agent 后，状态会自动同步。</p></div>`;

const formatLastSeen = (value) => {
  if (!value) return "从未上报";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
};

const formatSessionTime = (value) => {
  if (!value) return "时间未知";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
};

const stationType = (station) => station?.capabilities?.some((capability) => capability.startsWith("robotwin"))
  ? "RoboTwin 仿真"
  : station?.capabilities?.some((capability) => capability.includes("panthera"))
    ? "Panthera 摇操"
    : "待配置";

const hardwareStatusLabel = (status) => ({
  connected: "已连接",
  partial: "部分连接",
  disconnected: "未连接",
  error: "检测异常",
  unknown: "未检测",
}[status] || "未检测");

const renderStationManagementPage = () => {
  const onlineStations = state.stations.filter((station) => stationStatus(station) !== "offline").length;
  const busyStations = state.stations.filter((station) => stationStatus(station) === "busy").length;
  const offlineStations = state.stations.length - onlineStations;
  const selected = state.stations.find((station) => station.id === state.stationDetailId) || state.stations[0];
  const selectedStatus = selected ? stationStatus(selected) : "unknown";
  const selectedJob = state.jobs.find((job) => job.id === selected?.activeJobId)
    || state.jobs.find((job) => job.stationId === selected?.id && activeJobStatuses.has(job.status));

  return `
    <div class="page-heading station-page-heading">
      <div><span class="eyebrow">WORKSTATION MANAGEMENT</span><h1>工位管理</h1><p>查看局域网内工位状态、执行任务和基础运行信息。</p></div>
      <button class="ghost-button" id="refresh-stations">${icon("activity")}刷新状态</button>
    </div>

    <section class="metrics station-overview" aria-label="工位概览">
      <article><span class="metric-icon green">${icon("monitor")}</span><div><small>工位总数</small><strong>${state.stations.length}</strong></div><span class="trend">已登记</span></article>
      <article><span class="metric-icon cyan">${icon("wifi")}</span><div><small>在线工位</small><strong>${onlineStations} <em>/ ${state.stations.length}</em></strong></div><span class="trend cyan">可连接</span></article>
      <article><span class="metric-icon orange">${icon("activity")}</span><div><small>执行任务</small><strong>${busyStations}</strong></div><span class="trend warning">占用中</span></article>
      <article><span class="metric-icon violet">${icon("archive")}</span><div><small>离线工位</small><strong>${offlineStations}</strong></div><span class="trend">需检查</span></article>
    </section>

    <div class="station-management-grid">
      <section class="panel station-directory-panel">
        <div class="panel-heading"><div><span>工位列表</span><small>固定 ID 用于任务分配和状态同步</small></div><span class="panel-count">${state.stations.length} 个</span></div>
        <div class="station-directory">
          ${state.stations.length ? state.stations.map((station) => {
            const status = stationStatus(station);
            const isSelected = state.stationDetailId === station.id;
            return `<div class="station-directory-entry ${isSelected ? "selected" : ""}"><button class="station-directory-row ${isSelected ? "selected" : ""}" data-station-detail="${escapeHtml(station.id)}" aria-label="查看工位 ${escapeHtml(station.name)}">
              <span class="station-directory-icon ${status}">${icon("monitor")}</span>
              <span class="station-directory-main"><strong>${escapeHtml(station.name)}</strong><small>${escapeHtml(station.id)} · ${escapeHtml(station.host || "未上报")}</small></span>
              <span class="station-directory-type">${escapeHtml(stationType(station))}</span>
              <span class="station-directory-arrow">${icon("chevron")}</span>
            </button><span class="station-directory-controls"><span class="status-pill ${status}"><i></i>${stationLabel(status) || "未知"}</span>${state.currentUser?.role === "admin" ? `<button type="button" class="station-directory-rename" data-rename-station="${escapeHtml(station.id)}" aria-label="重命名工位 ${escapeHtml(station.name)}">${icon("settings")}<span>重命名</span></button><button type="button" class="station-directory-delete" data-delete-station="${escapeHtml(station.id)}" aria-label="删除工位 ${escapeHtml(station.name)}">${icon("x")}<span>删除</span></button>` : ""}</span></div>`;
          }).join("") : `<div class="settings-empty"><span>${icon("monitor")}</span><strong>暂无已登记工位</strong><small>请启动 Agent 并登录平台登记工位。</small></div>`}
        </div>
      </section>

      <section class="panel station-detail-panel">
        <div class="panel-heading"><div><span>工位详情</span><small>${selected ? escapeHtml(selected.id) : "未选择"}</small></div><span class="status-pill ${selectedStatus}"><i></i>${stationLabel(selectedStatus) || "未知"}</span></div>
        ${selected ? `<div class="station-detail-body">
          <div class="station-detail-title"><span class="station-detail-icon ${selectedStatus}">${icon("monitor")}</span><div><h2>${escapeHtml(selected.name)}</h2><p>${escapeHtml(stationType(selected))} · ${escapeHtml(selected.id)}</p></div></div>
          <div class="station-detail-grid">
            <div><small>主机名</small><strong>${escapeHtml(selected.host || "未上报")}</strong></div>
            <div><small>局域网 IP</small><strong>${escapeHtml(selected.ip || "未上报")}</strong></div>
            <div><small>GPU</small><strong>${escapeHtml(selected.gpu || "未上报")}${selected.gpuCount ? ` × ${selected.gpuCount}` : ""}</strong></div>
            <div><small>当前负载</small><strong>${Number.isFinite(Number(selected.load)) ? `${selected.load}%` : "--"}</strong></div>
            <div><small>最近心跳</small><strong>${formatLastSeen(selected.lastSeenAt)}</strong></div>
            <div><small>当前任务</small><strong>${selectedJob ? escapeHtml(selectedJob.id) : "空闲"}</strong></div>
          </div>
          <div class="station-capabilities"><small>已登记能力</small><div>${(selected.capabilities || []).length ? selected.capabilities.map((capability) => `<span>${escapeHtml(capability)}</span>`).join("") : "<span>尚未登记执行能力</span>"}</div></div>
          ${selected.hardwareSummary ? `<div class="station-hardware-summary"><div><small>机械臂连接</small><strong>${selected.hardwareSummary.connectedArmCount || 0} 台</strong></div><div><small>相机就绪</small><strong>${selected.hardwareSummary.readyCameraCount || 0}/${selected.hardwareSummary.cameraCount || 0} 台</strong></div><div><small>连接状态</small><strong>${hardwareStatusLabel(selected.hardwareSummary.armConnectionStatus)}</strong></div><div><small>最近检测</small><strong>${selected.hardwareSummary.checkedAt ? formatLastSeen(selected.hardwareSummary.checkedAt) : "未检测"}</strong></div>${state.currentUser?.role === "admin" ? `<button class="ghost-button" id="scan-hardware" data-station-id="${escapeHtml(selected.id)}">${icon("activity")}扫描硬件</button>` : ""}</div>` : state.currentUser?.role === "admin" ? `<div class="station-hardware-summary"><div><small>机械臂连接</small><strong>--</strong></div><div><small>相机就绪</small><strong>--</strong></div><div><small>连接状态</small><strong>未检测</strong></div><div><small>最近检测</small><strong>未检测</strong></div><button class="ghost-button" id="scan-hardware" data-station-id="${escapeHtml(selected.id)}">${icon("activity")}扫描硬件</button></div>` : ""}
          <div class="station-detail-note">${selectedStatus === "offline" ? `${icon("activity")}工位当前离线，后续 Agent 接入后将自动更新心跳。` : selectedJob ? `${icon("activity")}该工位正在执行任务，其他用户将看到相同状态。` : `${icon("wifi")}工位当前可用于创建 RoboTwin 仿真采集任务。`}</div>
        </div>` : `<div class="empty-task"><span>${icon("monitor")}</span><h2>暂无工位</h2><p>等待管理员登记工位。</p></div>`}
      </section>
    </div>
  `;
};

const renderCatalogSettingsPage = () => {
  if (state.currentUser?.role !== "admin") {
    return `<div class="panel empty-task"><span>${icon("settings")}</span><h2>无权访问采集配置</h2><p>只有管理员可以修改采集方式、仿真场景和任务配置。</p></div>`;
  }
  const methods = state.catalog.collection?.methods || [];
  const tasks = state.catalog.collection?.tasks || [];
  return `
    <div class="page-heading"><div><span class="eyebrow">COLLECTION CATALOG</span><h1>采集配置</h1><p>维护任务创建页的采集方式、仿真场景和任务配置。</p></div><button class="primary-button" id="save-catalog">${icon("archive")}保存配置</button></div>
    <form id="catalog-form" class="catalog-editor">
      <section class="panel settings-panel"><div class="panel-heading"><div><span>采集方式</span><small>Agent 采集需要 Station Agent；人工采集由服务端直接处理</small></div></div><div class="catalog-methods">${methods.map((method) => `<label><span>${escapeHtml(method.id)}</span><input data-method-id="${escapeHtml(method.id)}" value="${escapeHtml(method.label)}" required /></label>`).join("")}</div></section>
      <section class="panel settings-panel"><div class="panel-heading"><div><span>仿真场景与任务配置</span><small>每个场景至少保留一个任务配置</small></div><button type="button" class="ghost-button" id="add-catalog-task">${icon("plus")}新增场景</button></div><div id="catalog-tasks" class="catalog-tasks">${tasks.map((task, index) => `<div class="catalog-task-row" data-task-index="${index}"><label><span>场景标识</span><input data-task-name value="${escapeHtml(task.taskName)}" required /></label><label><span>场景名称</span><input data-task-label value="${escapeHtml(task.label)}" required /></label><label><span>任务配置（逗号分隔）</span><input data-task-configs value="${escapeHtml(task.configs.join(","))}" required /></label><button type="button" class="danger-button" data-remove-catalog-task>删除</button></div>`).join("")}</div></section>
    </form>
  `;
};

const renderAccountManagementPage = () => {
  if (state.currentUser?.role !== "admin") {
    return `<div class="panel empty-task"><span>${icon("user")}</span><h2>无权访问账户管理</h2><p>只有管理员可以处理注册申请和用户状态。</p></div>`;
  }
  const pendingRequests = state.registrationRequests.filter((item) => item.status === "pending");
  const statusText = { active: "正常", disabled: "已停用", pending: "待审核", rejected: "已拒绝" };
  return `
    <div class="page-heading"><div><span class="eyebrow">ACCOUNT MANAGEMENT</span><h1>账户管理</h1><p>处理注册申请，维护用户角色和账户状态；工位在登录会话中自动匹配。</p></div><button class="ghost-button" id="refresh-accounts">${icon("activity")}刷新</button></div>
    <div class="settings-grid">
      <section class="panel settings-panel settings-sessions-panel">
        <div class="panel-heading"><div><span>在线会话</span><small>${state.sessions.length} 个登录终端 · 用于确认谁从哪台电脑访问平台</small></div></div>
        <div class="settings-list">${state.sessions.length ? state.sessions.map((session) => {
          const station = state.stations.find((item) => item.id === session.stationId);
          const location = station ? `${station.name} · ${station.id}` : "管理终端 · 未绑定工位";
          return `<div class="user-row session-row"><div><strong>${escapeHtml(session.displayName || session.username)} · ${escapeHtml(deviceLabel(session.deviceType))}</strong><small>${escapeHtml(session.username)} · IP ${escapeHtml(session.loginIp || "未知")} · 登录于 ${escapeHtml(formatSessionTime(session.createdAt))}</small></div><span class="session-location">${escapeHtml(location)}</span><span class="status-pill active"><i></i>在线</span></div>`;
        }).join("") : `<div class="settings-empty"><span>${icon("monitor")}</span><strong>暂无在线会话</strong><small>用户登录后会显示设备、IP 和当前工位。</small></div>`}</div>
      </section>
      <section class="panel settings-panel settings-accounts-panel">
        <div class="panel-heading"><div><span>注册申请</span><small>${pendingRequests.length} 个待审核</small></div></div>
        <div class="settings-list">${pendingRequests.length ? pendingRequests.map((item) => `<div class="registration-row" data-request-id="${escapeHtml(item.id)}"><div><strong>${escapeHtml(item.displayName)}</strong><small>${escapeHtml(item.username)} · ${escapeHtml(item.createdAt)}</small></div><select data-review-role aria-label="审核角色"><option value="viewer">查看者</option><option value="operator">操作员</option><option value="admin">管理员</option></select><button class="secondary-button" data-review="approve">通过</button><button class="danger-button" data-review="reject">拒绝</button></div>`).join("") : `<div class="settings-empty"><span>${icon("user")}</span><strong>暂无待审核申请</strong><small>新用户提交注册后会显示在这里。</small></div>`}</div>
      </section>
      <section class="panel settings-panel settings-accounts-panel">
        <div class="panel-heading"><div><span>用户账户</span><small>角色和状态由服务端数据库管理</small></div></div>
        <div class="settings-list">${state.users.length ? state.users.map((user) => `<div class="user-row" data-user-manage-id="${escapeHtml(user.id)}" data-user-role="${escapeHtml(user.role)}"><div><strong>${escapeHtml(user.displayName || user.username)}</strong><small>${escapeHtml(user.username)} · ${escapeHtml(roleLabel(user.role))} · ${user.role === "operator" ? "工位由登录会话自动匹配" : "不绑定固定工位"}</small></div><span class="status-pill ${user.status}"><i></i>${statusText[user.status] || user.status}</span>${user.role === "admin" ? "" : `<button class="ghost-button" data-user-status="${escapeHtml(user.id)}" data-status="${user.status === "disabled" ? "active" : "disabled"}">${user.status === "disabled" ? "启用" : "停用"}</button>`}</div>`).join("") : `<div class="settings-empty"><span>${icon("user")}</span><strong>暂无账户</strong><small>账户数据由服务端返回。</small></div>`}</div>
      </section>
    </div>
  `;
};

const formatBytes = (bytes) => bytes ? `${(bytes / (1024 * 1024)).toFixed(0)} MB` : "--";
const assetStatusLabel = (status) => ({
  ready: "已就绪",
  collecting: "采集中",
  uploading: "上传中",
  partial: "部分完成",
  failed: "失败",
  cancelled: "已取消",
}[status] || "待处理");
const assetStatusClass = (status) => ["ready", "collecting", "uploading", "partial", "failed", "cancelled"].includes(status) ? status : "pending";
const datasetKindLabel = (dataset) => dataset?.dataKindLabel || (dataset?.sourceDatasetId || dataset?.manifest?.conversion?.sourceDatasetId || dataset?.storage?.class === "derived" ? "转换数据" : dataset?.provider === "lerobot" || dataset?.format === "lerobot-v3" ? "真机采集" : dataset?.provider === "local" || dataset?.provider === "robotwin" ? "仿真采集" : "上传数据");
const isConvertedDataset = (dataset) => dataset?.dataKind === "converted" || Boolean(dataset?.sourceDatasetId || dataset?.manifest?.conversion?.sourceDatasetId || dataset?.storage?.class === "derived" || dataset?.conversionId);

const formatCapacity = (bytes) => {
  if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return "--";
  const value = Number(bytes);
  const compactNumber = (number) => Number.isInteger(number) ? String(number) : number.toFixed(1);
  if (value >= 1024 ** 4) return `${compactNumber(value / (1024 ** 4))}TB`;
  if (value >= 1024 ** 3) return `${compactNumber(value / (1024 ** 3))}GB`;
  if (value >= 1024 ** 2) return `${compactNumber(value / (1024 ** 2))}MB`;
  if (value >= 1024) return `${compactNumber(value / 1024)}KB`;
  return `${value}B`;
};
const formatDuration = (seconds) => seconds ? `${Number(seconds).toFixed(1)}s` : "--";
const datasetFileUrl = (datasetId, path) => `/api/v1/datasets/${encodeURIComponent(datasetId)}/files/${encodeURIComponent(path)}`;

let activeBrowserUpload = null;
let browserUploadResumeTarget = null;

const syncPendingBrowserUploads = () => {
  state.pendingUploads = listBrowserUploadSessions(state.currentUser?.username || null);
};

const pendingUploadProgress = (session) => {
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

const uploadStatusText = (progress) => {
  if (progress.status === "retrying") {
    const attempt = progress.retry?.attempt ? `（第 ${progress.retry.attempt} 次）` : "";
    return `网络中断，正在自动重试${attempt}`;
  }
  if (progress.status === "paused") return "上传已暂停，可点击继续上传";
  if (progress.status === "failed") return "上传失败，请重新选择原目录";
  if (progress.status === "completed") return "上传完成，数据集已登记";
  return progress.currentPath ? `正在上传 ${progress.currentPath}` : "正在准备上传";
};

const renderBrowserUploadNotice = () => {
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

const updateBrowserUploadNotice = () => {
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

const setBrowserUploadProgress = (progress) => {
  state.assetUploadProgress = progress;
  if (progress?.clientKey && activeBrowserUpload) activeBrowserUpload.clientKey = progress.clientKey;
  syncPendingBrowserUploads();
  updateBrowserUploadNotice();
};

const runBrowserUpload = async (selection, session = null) => {
  state.assetUploading = true;
  state.assetUploadProgress = pendingUploadProgress(session || {
    clientKey: null,
    name: selection.rootName,
    manifest: { files: selection.files.map(({ path, sizeBytes }) => ({ path, sizeBytes })) },
    files: {},
    status: "uploading",
  });
  const controller = new AbortController();
  activeBrowserUpload = { selection, session, clientKey: session?.clientKey || null, controller };
  let keepSelectionForResume = false;
  renderAndBind();
  try {
    const result = await uploadBrowserDataset({
      api,
      selection,
      session,
      stationId: state.selectedStationId || state.boundStationId || "",
      ownerUsername: state.currentUser?.username || null,
      name: session?.name || selection.rootName,
      onProgress: setBrowserUploadProgress,
      signal: controller.signal,
    });
    state.assetDetailId = result.dataset.id;
    state.assetFiles = result.dataset.manifest?.files || [];
    state.assetUploadProgress = { ...state.assetUploadProgress, status: "completed", percent: 100 };
    await refreshData({ silent: true });
    showToast("数据集上传、校验并登记成功");
    activeBrowserUpload = null;
  } catch (error) {
    keepSelectionForResume = error.code === "UPLOAD_PAUSED";
    const failedSession = error.uploadSession;
    if (failedSession) {
      activeBrowserUpload.clientKey = failedSession.clientKey;
      state.assetUploadProgress = pendingUploadProgress(failedSession);
    } else if (session) {
      state.assetUploadProgress = {
        ...pendingUploadProgress(session),
        status: "failed",
        lastError: { code: error.code || "UPLOAD_FAILED", message: error.message, retryable: false },
      };
    } else {
      state.assetUploadProgress = null;
    }
    if (error.code !== "UPLOAD_PAUSED") showToast(error.retryable === true || failedSession?.lastError?.retryable
      ? "网络中断，上传已暂停；可以直接点击重试"
      : `数据集上传失败：${error.message}`);
  } finally {
    state.assetUploading = false;
    if (activeBrowserUpload?.controller === controller && !keepSelectionForResume) activeBrowserUpload = null;
    syncPendingBrowserUploads();
    renderAndBind();
  }
};

const renderAssetManagementPage = () => {
  const datasets = state.datasets || [];
  const listedDatasets = state.assetPageData ? (state.assetPageData.items || []) : datasets;
  const episodes = state.episodes || [];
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
  const selected = datasets.find((dataset) => dataset.id === state.assetDetailId) || filteredDatasets[0] || datasets[0];
  const selectedEpisodes = selected
    ? (state.assetEpisodes?.datasetId === selected.id ? state.assetEpisodes.items : episodes.filter((episode) => episode.datasetId === selected.id))
    : [];
  const selectedFiles = selected ? (state.assetFiles.length && state.assetDetailId === selected.id ? state.assetFiles : selected.manifest?.files || []) : [];
  const selectedSize = selectedFiles.length
    ? selectedFiles.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0)
    : selectedEpisodes.reduce((sum, episode) => sum + (Number(episode.sizeBytes) || 0), 0);
  const selectedOwner = selected?.requestedByName || selected?.requestedBy || "--";
  const filters = [
    ["all", "全部", datasets.length],
    ["ready", "已就绪", readyCount],
    ["collecting", "采集中", collectingCount],
    ["partial", "需检查", partialCount],
  ];

  return `
    <div class="page-heading asset-page-heading">
      <div><span class="eyebrow">DATA ASSETS</span><h1>数据资产</h1><p>统一查看采集数据集、文件、轨迹和当前处理状态。</p></div>
      <div class="asset-actions">${["admin", "operator"].includes(state.currentUser?.role) ? `<button class="primary-button" id="upload-dataset" ${state.assetUploading ? "disabled" : ""}>${icon("plus")}上传数据集</button><input id="dataset-upload-input" type="file" webkitdirectory multiple hidden />` : ""}<button class="ghost-button" id="refresh-assets">${icon("activity")}刷新数据</button></div>
    </div>
    ${renderBrowserUploadNotice()}

    <section class="metrics asset-overview" aria-label="数据资产概览">
      <article><span class="metric-icon green">${icon("database")}</span><div><small>数据集</small><strong>${datasets.length}</strong></div><span class="trend">服务端记录</span></article>
      <article><span class="metric-icon cyan">${icon("layers")}</span><div><small>已登记轨迹</small><strong>${episodes.length}</strong></div><span class="trend cyan">Episode</span></article>
      <article><span class="metric-icon violet">${icon("archive")}</span><div><small>已就绪数据集</small><strong>${readyCount}</strong></div><span class="trend">可使用</span></article>
      <article class="storage-metric"><div class="storage-heading"><span class="metric-icon orange">${icon("database")}</span><small>轨迹记录大小</small></div><div class="storage-compact"><strong>${formatBytes(totalBytes)}</strong><span>当前已登记</span></div></article>
    </section>

    <div class="asset-management-grid">
      <section class="panel asset-list-panel">
        <div class="panel-heading asset-list-heading"><div><span>数据集列表</span><small>当前平台登记的数据采集结果</small></div><label class="search-box asset-search">${icon("search")}<input id="asset-search" value="${escapeHtml(state.assetSearch)}" placeholder="搜索数据集、任务或工位" /></label></div>
        <div class="asset-filters">${filters.map(([value, label, count]) => `<button class="asset-filter ${state.assetFilter === value ? "active" : ""}" data-asset-filter="${value}">${label}<b>${count}</b></button>`).join("")}</div>
        <div class="asset-list">
          ${filteredDatasets.length ? filteredDatasets.map((dataset) => {
            const datasetEpisodes = episodes.filter((episode) => episode.datasetId === dataset.id);
            const size = datasetEpisodes.reduce((sum, episode) => sum + (Number(episode.sizeBytes) || 0), 0);
            return `<div class="asset-row-entry ${selected?.id === dataset.id ? "selected" : ""}"><button class="asset-row" data-asset-detail="${escapeHtml(dataset.id)}">
              <span class="asset-row-icon ${assetStatusClass(dataset.status)}">${icon("database")}</span>
              <span class="asset-row-main"><strong>${escapeHtml(dataset.name)}</strong><small>${escapeHtml(dataset.id)} · ${escapeHtml(dataset.taskName || "RoboTwin")}</small><span class="data-kind-badge ${isConvertedDataset(dataset) ? "converted" : "source"}">${escapeHtml(datasetKindLabel(dataset))}</span></span>
              <span class="asset-row-owner"><small>采集人</small><strong>${escapeHtml(dataset.requestedByName || dataset.requestedBy || "--")}</strong></span>
              <span class="asset-row-station"><small>工位</small><strong>${escapeHtml(dataset.stationId || "--")}</strong></span>
              <span class="asset-row-count"><strong>${dataset.episodeCount || datasetEpisodes.length}</strong><small>轨迹</small></span>
              <span class="asset-row-size"><strong>${formatBytes(size)}</strong><small>${escapeHtml(datasetKindLabel(dataset))}</small></span>
              <span class="asset-row-arrow">${icon("chevron")}</span>
            </button><span class="asset-row-controls"><span class="asset-status ${assetStatusClass(dataset.status)}">${assetStatusLabel(dataset.status)}</span>${["admin", "operator"].includes(state.currentUser?.role) ? `<button type="button" class="asset-row-delete" data-delete-dataset="${escapeHtml(dataset.id)}" aria-label="删除数据集 ${escapeHtml(dataset.name)}">${icon("x")}<span>删除</span></button>` : ""}</span></div>`;
          }).join("") : `<div class="asset-empty"><span>${icon("database")}</span><h2>${datasets.length ? "没有匹配的数据集" : "暂无数据集"}</h2><p>${datasets.length ? "调整搜索关键词或筛选条件后重试。" : "完成采集或上传真实数据后，数据集会显示在这里。"}</p></div>`}
        </div>
        ${state.assetPageData.total > state.assetPageData.pageSize ? `<div class="asset-pagination"><button class="ghost-button" data-asset-page="prev" ${state.assetPageData.page <= 1 ? "disabled" : ""}>上一页</button><span>第 ${state.assetPageData.page} / ${Math.ceil(state.assetPageData.total / state.assetPageData.pageSize)} 页，共 ${state.assetPageData.total} 条</span><button class="ghost-button" data-asset-page="next" ${state.assetPageData.page >= Math.ceil(state.assetPageData.total / state.assetPageData.pageSize) ? "disabled" : ""}>下一页</button></div>` : ""}
      </section>

      <section class="panel asset-detail-panel">
        <div class="panel-heading"><div><span>数据集详情</span><small>${selected ? escapeHtml(selected.id) : "未选择"}</small></div>${selected ? `<div class="panel-heading-actions"><span class="asset-status ${assetStatusClass(selected.status)}">${assetStatusLabel(selected.status)}</span>${["admin", "operator"].includes(state.currentUser?.role) ? `<button class="ghost-button" data-rename-dataset="${escapeHtml(selected.id)}">${icon("settings")}重命名</button>` : ""}</div>` : ""}</div>
        ${selected ? `<div class="asset-detail-body">
          <div class="asset-detail-title"><span class="asset-detail-icon ${assetStatusClass(selected.status)}">${icon("database")}</span><div><h2>${escapeHtml(selected.name)}</h2><p>${escapeHtml(datasetKindLabel(selected))} · ${escapeHtml(selected.taskName || "--")}</p></div></div>
          <div class="asset-detail-grid"><div><small>数据类型</small><strong>${escapeHtml(datasetKindLabel(selected))}</strong></div><div><small>采集人</small><strong>${escapeHtml(selectedOwner)}</strong></div><div><small>采集工位</small><strong>${escapeHtml(selected.stationId || "--")}</strong></div><div><small>所属任务</small><strong>${escapeHtml(selected.jobId || "--")}</strong></div><div><small>采集场景</small><strong>${escapeHtml(selected.taskName || "--")}</strong></div><div><small>任务配置</small><strong>${escapeHtml(selected.taskConfig || "--")}</strong></div><div><small>轨迹数量</small><strong>${selected.episodeCount || selectedEpisodes.length}</strong></div><div><small>存储后端</small><strong>${escapeHtml(selected.storage?.backend || "local")}</strong></div><div><small>数据大小</small><strong>${formatBytes(selectedSize)}</strong></div>${isConvertedDataset(selected) ? `<div><small>转换策略</small><strong>${escapeHtml(selected.conversionPolicy || selected.strategy || "--")}</strong></div><div><small>来源数据</small><strong>${escapeHtml(selected.sourceDatasetName || selected.sourceDatasetId || "--")}</strong></div><div><small>来源类型</small><strong>${escapeHtml(selected.sourceDataKindLabel || "--")}</strong></div>` : ""}</div>
          <div class="asset-files-heading"><span>数据文件</span><small>${selectedFiles.length ? `${selectedFiles.length} 个文件` : "暂无文件"}</small></div>
          ${selectedFiles.length ? `<div class="asset-download-card"><span class="asset-download-icon">${icon("archive")}</span><div class="asset-download-copy"><strong>完整数据集</strong><span>${selectedFiles.length} 个文件 · ${formatBytes(selectedSize)}</span><small>包含完整目录结构，已自动排除 .cache 缓存文件</small></div><a class="asset-download-button" href="${api.getDatasetArchiveUrl(selected.id)}" download aria-label="下载完整数据集 ZIP">${icon("download")}<span>下载 ZIP</span></a></div>` : `<div class="asset-file-empty">该数据集暂无可下载文件。</div>`}
          <div class="asset-detail-note">${icon(isConvertedDataset(selected) ? "check" : "activity")}${isConvertedDataset(selected) ? `该数据集已经是${escapeHtml(selected.conversionPolicy || selected.strategy || "目标策略")}转换产物。` : "采集数据保持只读；数据转换与模型训练请进入“模型训练”模块。"}</div>
        </div>` : `<div class="asset-empty"><span>${icon("database")}</span><h2>暂无数据集</h2><p>完成一次采集后，数据集会显示在这里。</p></div>`}
      </section>
    </div>
  `;
};
const renderTrajectories = () => state.episodes.length ? state.episodes.map((trajectory) => `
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
`).join("") : `<tr><td colspan="8"><div class="table-empty"><span>${icon("layers")}</span><strong>暂无采集轨迹</strong><small>完成采集任务并通过校验后，轨迹会显示在这里。</small></div></td></tr>`;

const trajectorySourceLabel = (episode) => episode?.dataKindLabel || (episode?.artifacts?.simulated || episode?.source === "simulation" ? "仿真采集" : episode?.artifacts?.derivedFromDatasetId ? "转换数据" : "真机采集");
const trajectoryStatus = (available, label) => `<span class="trajectory-data-status ${available ? "available" : "missing"}"><i></i>${label}</span>`;
const robotwinTaskLabel = (task) => task?.label && task.label !== task.taskName
  ? task.label
  : String(task?.taskName || "").replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
const episodeVideoFiles = (episode) => {
  const dataset = state.datasets.find((item) => item.id === episode?.datasetId);
  if (episode?.artifacts?.format === "lerobot-v3") {
    const chunk = `chunk-${String(episode.artifacts.dataChunkIndex ?? 0).padStart(3, "0")}`;
    const file = `file-${String(episode.artifacts.dataFileIndex ?? 0).padStart(3, "0")}.mp4`;
    return (dataset?.manifest?.files || []).filter((entry) => /.mp4$/i.test(entry.path || "") && String(entry.path).includes(`/${chunk}/${file}`));
  }
  const token = `episode${episode?.sequence}`;
  return (dataset?.manifest?.files || []).filter((file) => /\.mp4$/i.test(file.path || "") && String(file.path).toLowerCase().includes(token));
};
const episodeVideoEntries = (episode, videoFiles, cameras, roleLabels) => cameras.length
  ? cameras.map(({ role, serial }, index) => ({ label: roleLabels[role] || role, serial, file: videoFiles[index] || videoFiles[0] }))
  : videoFiles.map((file) => ({ label: "仿真视角", serial: file.path, file }));
const renderTrajectoryPage = () => {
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
    const title = selectedGroup ? "选择轨迹" : "选择数据集";
    const back = selectedGroup ? `<button class="ghost-button" data-trajectory-picker-back>${icon("chevron")}返回数据集</button>` : "";
    return `<div class="trajectory-inspection-page trajectory-picker-page"><div class="page-heading"><div><span class="eyebrow">TRAJECTORY INSPECTION</span><h1>${title}</h1><p>${selectedGroup ? "选择一个 Episode 进入轨迹回放。" : "先选择数据集，再查看其中的 Episode。"}</p></div>${back}</div>${selectedGroup ? "" : `<section class="trajectory-picker-summary"><div><small>数据集</small><strong>${groups.size}</strong></div><div><small>可检查轨迹</small><strong>${state.episodes.length}</strong></div><div><small>当前来源</small><strong>仿真 / 真实采集</strong></div></section>`}<div class="trajectory-picker-scroll">${episodeContent || `<section class="panel trajectory-picker-panel"><div class="table-empty"><span>${icon("layers")}</span><strong>暂无采集轨迹</strong><small>完成采集或上传数据集后，Episode 会显示在这里。</small></div></section>`}</div></div>`;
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
  const hasTrajectory = Boolean(episode.artifacts?.trajectoryPath || episode.artifacts?.hdf5Path || episode.artifacts?.format === "lerobot-v3");
  const hasVideo = videoFiles.length > 0 || Boolean((episode.artifacts?.videos || []).length || episode.artifacts?.videoPath);
  return `<div class="trajectory-inspection-page" data-trajectory-page="${escapeHtml(episode.id)}">
    <div class="page-heading"><div><span class="eyebrow">TRAJECTORY INSPECTION</span><h1>${escapeHtml(episode.id)}</h1><p>${escapeHtml(dataset?.name || episode.datasetId || "未命名数据集")} · ${escapeHtml(episode.taskName || episode.task || "未命名任务")} · ${escapeHtml(episode.stationId || "未知工位")} · ${trajectorySourceLabel(episode)}</p></div><button class="ghost-button" data-trajectory-back>${icon("chevron")}返回轨迹检查</button></div>
    <section class="trajectory-summary-bar"><div><small>Episode</small><strong>${escapeHtml(String(episode.sequence ?? "--"))}</strong></div><div><small>数据来源</small><strong>${trajectorySourceLabel(episode)}</strong></div><div><small>帧数</small><strong data-inspection-frame-count>${frameCount || "--"}</strong></div><div><small>时长</small><strong>${formatDuration(duration)}</strong></div><div><small>采集帧率</small><strong>${frameCount && duration ? `${(frameCount / duration).toFixed(1)} FPS` : "--"}</strong></div><div><small>相机</small><strong>${videoFiles.length} 路</strong></div></section>
    <div class="trajectory-inspection-grid">
      <section class="panel inspection-plot-panel"><div class="panel-heading"><div><span>三维轨迹</span><small>与底部时间轴联动</small></div>${trajectoryStatus(hasTrajectory, hasTrajectory ? "轨迹数据已登记" : "三维轨迹未扫描")}</div><div class="inspection-3d-stage" data-inspection-viewer><div class="capture-camera-empty">${icon("activity")}<strong>${hasTrajectory ? "正在加载三维轨迹" : "三维轨迹数据不可用"}</strong><small>${hasTrajectory ? "当前帧位置将随时间轴更新" : "不影响其他数据区域继续展示"}</small></div></div></section>
      <div class="trajectory-side-column">
        <section class="panel inspection-video-panel"><div class="panel-heading"><div><span>相机图像 / 视频</span><small data-inspection-video-label>${selectedVideo ? `${escapeHtml(selectedVideo.label)} · ${escapeHtml(selectedVideo.serial)}` : "没有可用视频"}</small></div><div class="inspection-video-actions">${videoEntries.length > 1 ? `<button class="ghost-button" data-video-switch>切换视频</button>` : ""}${trajectoryStatus(hasVideo, hasVideo ? `${videoEntries.length} 路视频` : "视频未找到")}</div></div><div class="inspection-camera-grid">${selectedVideo?.file ? `<video class="inspection-video" data-inspection-video controls playsinline muted preload="auto" src="${datasetFileUrl(episode.datasetId, selectedVideo.file.path)}"></video>` : `<div class="inspection-video-empty large">${icon("monitor")}<strong>视频未找到</strong><span>数据集清单中没有对应 Episode 视频</span></div>`}</div></section>
        <section class="panel inspection-quality-panel"><div class="panel-heading"><div><span>数据完整性</span><small>采集数据检查简报</small></div><span class="status-chip ok">检查</span></div><div class="inspection-quality-grid" data-inspection-quality><div class="inspection-quality-empty">正在计算数据完整性</div></div></section>
      </div>
    </div>
    <section class="panel inspection-timeline-panel"><div class="inspection-timeline-meta"><span><strong data-inspection-frame>第 0 帧</strong> / ${frameCount || "--"}</span><span><strong data-inspection-time>00:00.0</strong> / ${formatDuration(duration)}</span><span>轨迹：${trajectoryStatus(hasTrajectory, hasTrajectory ? "可用" : "缺失")} · 视频：${trajectoryStatus(hasVideo, hasVideo ? "可用" : "缺失")}</span></div><input class="inspection-range" data-inspection-range type="range" min="0" max="${Math.max(frameCount - 1, 0)}" value="0" ${frameCount ? "" : "disabled"} /><div class="inspection-controls"><button class="primary-button" data-inspection-play>${icon("play")}播放</button><span>当前帧变化时，三维视图和视频窗口同步更新。</span></div></section>
  </div>`;
};

const lerobotPhaseLabel = (phase) => ({
  connecting: "正在连接设备",
  ready: "等待开始本条",
  recording: "正在录制",
  saving: "正在保存",
  resetting: "机械臂复位中",
  finalizing: "正在完成数据集",
  completed: "任务已完成",
  cancelled: "任务已取消",
  failed: "任务失败",
}[phase] || "等待 Agent 更新");

const hardwareHealthLabel = (health, error = null) => {
  if (error?.message) return `异常：${error.message}`;
  const statuses = Object.values(health || {}).map((item) => item?.status).filter(Boolean);
  if (!statuses.length) return "等待链路状态";
  if (statuses.includes("failed")) return "链路异常";
  if (statuses.includes("degraded")) return "链路降级";
  return "链路正常";
};

const preferredCamera = (names) => {
  const preferences = [state.captureCamera, "wrist", "right_wrist", "left_wrist", "top", "side"];
  return preferences.find((name) => names.includes(name)) || names[0] || "";
};

const renderCapturePage = () => {
  const job = state.jobs.find((item) => item.id === state.captureJobId && item.kind === "lerobot.collection");
  if (!job) return `<div class="page-heading"><div><span class="eyebrow">LEROBOT COLLECTION</span><h1>采集任务不存在</h1><p>任务可能已经结束或当前账户无权访问。</p></div><button class="ghost-button" data-capture-back>返回采集中心</button></div>`;
  const terminal = ["completed", "cancelled", "failed"].includes(job.status);
  const phase = terminal
    ? job.status
    : job.runtime?.phase || "connecting";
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

const cleanupCaptureRuntime = () => {
  captureSocket?.close();
  captureSocket = null;
  captureViewer?.dispose?.();
  captureViewer = null;
  captureRuntimeJobId = null;
  captureFrameSequence += 1;
  if (captureClockTimer) window.clearInterval(captureClockTimer);
  captureClockTimer = null;
};

const cleanupTrajectoryRuntime = () => {
  trajectoryViewer?.dispose?.();
  trajectoryViewer = null;
  if (trajectoryPlayTimer) window.clearInterval(trajectoryPlayTimer);
  trajectoryPlayTimer = null;
  cancelTrajectoryVideoSync();
};

const updateInspectionFrame = (frame, { syncVideo = true, updateUi = true } = {}) => {
  const range = document.querySelector("[data-inspection-range]");
  const max = Number(range?.max || 0);
  const next = Math.max(0, Math.min(max, Number(frame) || 0));
  if (updateUi && range) range.value = String(Math.round(next));
  const episode = state.episodes.find((item) => item.id === state.trajectoryId);
  const duration = Number(episode?.durationSeconds) || 0;
  const frames = Number(episode?.frames) || 0;
  const seconds = frames > 1 ? (next / (frames - 1)) * duration : 0;
  const frameLabel = document.querySelector("[data-inspection-frame]");
  const timeLabel = document.querySelector("[data-inspection-time]");
  if (updateUi && frameLabel) frameLabel.textContent = `第 ${Math.round(next)} 帧`;
  if (updateUi && timeLabel) timeLabel.textContent = `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toFixed(1).padStart(4, "0")}`;
  if (syncVideo) document.querySelectorAll("[data-inspection-video]").forEach((video) => {
    video.dataset.pendingTime = String(seconds);
    if (Number.isFinite(video.duration) && video.duration > 0) {
      const target = Math.min(video.duration, seconds);
      if (Math.abs(video.currentTime - target) > 0.08 || video.paused) video.currentTime = target;
    }
  });
  const inspection = state.trajectoryInspection;
  const expectedSource = inspection?.expected || [];
  const actualSource = inspection?.actual || [];
  const expectedWidth = expectedSource[0]?.length || 0;
  const actualWidth = actualSource[0]?.length || 0;
  const source = actualSource.length && actualWidth >= expectedWidth ? actualSource : expectedSource;
  if (source?.length) {
    const sample = frames > 1 ? (next / (frames - 1)) * (source.length - 1) : 0;
    const lowerIndex = Math.max(0, Math.min(source.length - 1, Math.floor(sample)));
    const upperIndex = Math.max(0, Math.min(source.length - 1, lowerIndex + 1));
    const blend = sample - lowerIndex;
    const lower = source[lowerIndex] || [];
    const upper = source[upperIndex] || lower;
    const values = lower.length > 7 ? lower.slice(0, 14) : lower.slice(0, 7);
    const upperValues = upper.length > 7 ? upper.slice(0, 14) : upper.slice(0, 7);
    const joints = Object.fromEntries(values.map((value, index) => {
      const a = Number(value);
      const b = Number(upperValues[index]);
      const interpolated = Number.isFinite(a) && Number.isFinite(b) ? a + (b - a) * blend : a;
      const dualArm = values.length > 7;
      const arm = dualArm ? (index < 7 ? "left" : "right") : "";
      const localIndex = dualArm ? index % 7 : index;
      const joint = localIndex < 6 ? `joint${localIndex + 1}` : "gripper";
      return [`${arm ? `${arm}.` : ""}${joint}.pos`, interpolated];
    }).filter(([, value]) => Number.isFinite(value)));
    trajectoryViewer?.setJoints?.(joints, { smooth: next !== 0 });
  }
  trajectoryViewer?.setFrame?.(next);
};

const syncTrajectoryToVideo = (video) => {
  if (!video || video.paused || !Number.isFinite(video.duration) || video.duration <= 0) {
    trajectorySyncFrame = null;
    trajectorySyncVideo = null;
    return;
  }
  const episode = state.episodes.find((item) => item.id === state.trajectoryId);
  const frames = Number(episode?.frames) || 0;
  const duration = Number(episode?.durationSeconds) || video.duration;
  if (frames > 1 && duration > 0) updateInspectionFrame((video.currentTime / duration) * (frames - 1), { syncVideo: false, updateUi: false });
  trajectorySyncVideo = video;
  if (typeof video.requestVideoFrameCallback === "function") {
    trajectorySyncFrame = video.requestVideoFrameCallback(() => syncTrajectoryToVideo(video));
  } else {
    trajectorySyncFrame = window.requestAnimationFrame(() => syncTrajectoryToVideo(video));
  }
};

const cancelTrajectoryVideoSync = () => {
  if (!trajectorySyncFrame) return;
  if (trajectorySyncVideo?.cancelVideoFrameCallback && typeof trajectorySyncVideo.requestVideoFrameCallback === "function") {
    trajectorySyncVideo.cancelVideoFrameCallback(trajectorySyncFrame);
  } else {
    window.cancelAnimationFrame(trajectorySyncFrame);
  }
  trajectorySyncFrame = null;
  trajectorySyncVideo = null;
  trajectoryLastUiUpdate = 0;
};

const setInspectionPlayButton = (playing) => {
  const button = document.querySelector("[data-inspection-play]");
  if (!button) return;
  button.innerHTML = playing ? `${icon("pause")}暂停` : `${icon("play")}播放`;
};

const startTrajectoryVideoSync = (video) => {
  cancelTrajectoryVideoSync();
  trajectorySyncVideo = video;
  trajectorySyncFrame = typeof video.requestVideoFrameCallback === "function"
    ? video.requestVideoFrameCallback(() => syncTrajectoryToVideo(video))
    : window.requestAnimationFrame(() => syncTrajectoryToVideo(video));
};

const renderInspectionQuality = (quality = {}, expectedFrames = 0, actualFrames = 0) => {
  if (!quality || (!expectedFrames && !actualFrames)) return `<div class="inspection-quality-empty">暂无足够的 Expected / Actual 数据，无法计算质检摘要</div>`;
  const actualReady = expectedFrames > 0 && actualFrames > 0;
  const invalid = Number(quality.invalidValueCount || 0);
  const status = quality.status || (actualReady ? (invalid === 0 ? "ok" : "invalid") : "missing_actual");
  const healthy = status === "ok" || status === "not_applicable" || Boolean(quality.dataComplete && !actualReady);
  const item = (label, value, detail, ok = true) => `<div class="inspection-quality-item ${ok ? "ok" : "warn"}"><small>${label}</small><strong>${value}</strong><span>${detail}</span></div>`;
  const [value, detail] = status === "not_applicable"
    ? ["轨迹完整", `${expectedFrames} 帧目标动作；仿真未提供独立 Actual`]
    : status === "ok"
      ? ["检查通过", `${quality.alignedFrames || Math.min(expectedFrames, actualFrames)} 帧 Expected / Actual 完整对齐`]
      : status === "invalid"
        ? ["需要检查", invalid ? `${invalid} 个无效值或帧数不一致` : "Expected / Actual 数据未完整对齐"]
        : ["需要检查", "缺少可用于完整性核对的 Actual 状态数据"];
  return item("数据完整性", value, detail, healthy) + `<span class="inspection-quality-summary ${healthy ? "ok" : "warn"}">${healthy ? "数据完整性正常" : "数据完整性需要检查"}</span>`;
};

const applyInspectionData = (inspection) => {
  state.trajectoryInspection = inspection;
  const quality = document.querySelector("[data-inspection-quality]");
  if (quality) quality.innerHTML = renderInspectionQuality(inspection?.quality, inspection?.expectedFrames || 0, inspection?.actualFrames || 0);
};

const startTrajectoryRuntime = async () => {
  cleanupTrajectoryRuntime();
  const container = document.querySelector("[data-inspection-viewer]");
  if (container) {
    import("./robot-viewer.js").then(async ({ createPantheraViewer }) => {
      trajectoryViewer = await createPantheraViewer(container);
      updateInspectionFrame(0);
    }).catch((error) => {
      container.innerHTML = `<div class="capture-camera-empty">${icon("activity")}<strong>3D 模型加载失败</strong><small>${escapeHtml(error.message)}</small></div>`;
    });
  }
  updateInspectionFrame(0);
  const episodeId = state.trajectoryId;
  document.querySelector("[data-inspection-video]")?.addEventListener("loadedmetadata", (event) => {
    const pending = Number(event.currentTarget.dataset.pendingTime || 0);
    if (Number.isFinite(pending)) event.currentTarget.currentTime = Math.min(event.currentTarget.duration || pending, pending);
  });
  document.querySelector("[data-inspection-video]")?.addEventListener("play", (event) => {
    setInspectionPlayButton(true);
    startTrajectoryVideoSync(event.currentTarget);
  });
  document.querySelector("[data-inspection-video]")?.addEventListener("pause", () => {
    cancelTrajectoryVideoSync();
    setInspectionPlayButton(false);
  });
  document.querySelector("[data-inspection-video]")?.addEventListener("timeupdate", (event) => {
    const episode = state.episodes.find((item) => item.id === state.trajectoryId);
    const frames = Number(episode?.frames) || 0;
    const duration = Number(episode?.durationSeconds) || 0;
    if (frames > 1 && duration > 0) {
      const now = performance.now();
      const updateUi = now - trajectoryLastUiUpdate >= 100;
      updateInspectionFrame((event.currentTarget.currentTime / duration) * (frames - 1), { syncVideo: false, updateUi });
      if (updateUi) trajectoryLastUiUpdate = now;
    }
  });
  document.querySelector("[data-inspection-video]")?.addEventListener("ended", () => {
    if (trajectoryPlayTimer) window.clearInterval(trajectoryPlayTimer);
    trajectoryPlayTimer = null;
    cancelTrajectoryVideoSync();
    const range = document.querySelector("[data-inspection-range]");
    if (range) updateInspectionFrame(Number(range.max || 0), { syncVideo: false });
    setInspectionPlayButton(false);
  });
  if (episodeId) {
    try {
      applyInspectionData(await api.getEpisodeInspection(episodeId));
    } catch (error) {
      applyInspectionData({ available: false, reason: error.message });
    }
    updateInspectionFrame(0);
  }
};

const updateCameraTabs = (names) => {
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

const startCaptureRuntime = async () => {
  const jobId = state.captureJobId;
  if (!jobId || !document.querySelector("[data-capture-job]")) return;
  cleanupCaptureRuntime();
  const job = state.jobs.find((item) => item.id === jobId);
  captureRuntimeJobId = jobId;
  const updateClock = () => {
    const job = state.jobs.find((item) => item.id === jobId);
    const target = document.querySelector("[data-record-elapsed]");
    if (!target) return;
    if (job?.runtime?.phase !== "recording" || !job.runtime.episodeStartedAt) {
      target.textContent = "--:--";
      return;
    }
    const seconds = Math.max(0, Math.floor((Date.now() - new Date(job.runtime.episodeStartedAt).getTime()) / 1000));
    target.textContent = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  };
  updateClock();
  captureClockTimer = window.setInterval(updateClock, 250);
  const viewerContainer = document.querySelector("[data-robot-viewer]");
  if (viewerContainer) {
    import("./robot-viewer.js").then(async ({ createPantheraViewer }) => {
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

const overviewJobStatus = {
  queued: ["排队中", "cyan"], preparing: ["准备中", "violet"], running: ["运行中", "green"], uploading: ["上传中", "cyan"],
  stopping: ["停止中", "orange"], completed: ["已完成", "green"], cancelled: ["已取消", "muted"], failed: ["失败", "red"],
};

const renderOverviewPage = () => {
  const stations = state.stations || [];
  const currentStationId = state.selectedStationId || state.currentUser?.currentStationId || null;
  const currentStation = stations.find((station) => station.id === currentStationId) || null;
  const jobs = state.jobs || [];
  const datasets = state.datasets || [];
  const episodes = state.episodes || [];
  const storage = state.system.storage;
  const online = stations.filter((station) => stationStatus(station) !== "offline").length;
  const active = jobs.filter((job) => activeJobStatuses.has(job.status)).length;
  const failedJobs = jobs.filter((job) => ["failed", "interrupted", "agent_lost"].includes(job.status));
  const problemDatasets = datasets.filter((dataset) => ["partial", "failed", "cancelled"].includes(dataset.status));
  const offlineStations = stations.filter((station) => stationStatus(station) === "offline");
  const storagePercent = Number.isFinite(Number(storage?.usedPercent)) ? Number(storage.usedPercent) : null;
  const storageTone = storage?.blocked || storage?.critical ? "critical" : storage?.warning ? "warning" : "";
  const statusCounts = Object.keys(overviewJobStatus).map((status) => ({ status, count: jobs.filter((job) => job.status === status).length, ...Object.fromEntries(["label", "tone"].map((key, index) => [key, overviewJobStatus[status][index]])) })).filter((item) => item.count > 0);
  const recentDatasets = [...datasets].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 5);
  const attention = [
    ...offlineStations.map((station) => ({ tone: "red", title: `${station.name || station.id} 已离线`, detail: `最近心跳：${formatLastSeen(station.lastSeenAt)}`, route: "stations" })),
    ...failedJobs.map((job) => ({ tone: "red", title: `任务 ${job.id} ${job.status === "failed" ? "执行失败" : "状态异常"}`, detail: job.error?.message || "请进入采集中心查看详情", route: "collection" })),
    ...problemDatasets.map((dataset) => ({ tone: "orange", title: `${dataset.name || dataset.id} 需要检查`, detail: `数据集状态：${assetStatusLabel(dataset.status)}`, route: "datasets" })),
    ...(storagePercent !== null && storagePercent >= 80 ? [{ tone: storageTone || "orange", title: "存储空间需要关注", detail: `文件系统已使用 ${storagePercent.toFixed(1)}%`, route: "datasets" }] : []),
  ].slice(0, 5);
  const healthRows = stations.slice(0, 6).map((station) => {
    const status = stationStatus(station);
    const activeJob = jobs.find((job) => job.stationId === station.id && activeJobStatuses.has(job.status));
    return `<button class="overview-health-row" data-overview-route="stations"><span class="station-mini ${status}">${icon("monitor")}</span><span><strong>${escapeHtml(station.name || station.id)}</strong><small>${escapeHtml(station.id)} · ${escapeHtml(station.host || "未上报")}</small></span><span class="health-state ${status}">${stationLabel(status) || "未知"}</span><span class="overview-health-job">${activeJob ? escapeHtml(activeJob.name || activeJob.id) : "空闲"}</span></button>`;
  }).join("");
  const datasetRows = recentDatasets.map((dataset) => `<button class="overview-dataset-row" data-overview-route="datasets"><span class="asset-row-icon ${assetStatusClass(dataset.status)}">${icon("database")}</span><span><strong>${escapeHtml(dataset.name || dataset.id)}</strong><small>${escapeHtml(dataset.taskName || "RoboTwin")} · ${dataset.episodeCount || 0} 条轨迹</small></span><span class="asset-status ${assetStatusClass(dataset.status)}">${assetStatusLabel(dataset.status)}</span></button>`).join("");
  const currentHardware = currentStation?.hardwareSummary;
  const hardwareCard = `<section class="panel overview-hardware-card"><div class="panel-heading"><div><span>当前工位硬件</span><small>${currentStation ? escapeHtml(`${currentStation.name} · ${currentStation.id}`) : "尚未选择工位"}</small></div><span class="status-pill ${currentHardware?.hardwareReady ? "online" : "offline"}"><i></i>${currentHardware ? (currentHardware.hardwareReady ? "可采集" : "需检查") : "未检测"}</span></div>${currentStation ? `<div class="overview-hardware-grid"><div><small>机械臂</small><strong>${currentHardware ? `${currentHardware.connectedArmCount || 0} 台 · ${hardwareStatusLabel(currentHardware.armConnectionStatus)}` : "未检测"}</strong></div><div><small>相机</small><strong>${currentHardware ? `${currentHardware.readyCameraCount || 0}/${currentHardware.cameraCount || 0} 台就绪` : "未检测"}</strong></div><div><small>最近检测</small><strong>${currentHardware?.checkedAt ? formatLastSeen(currentHardware.checkedAt) : "--"}</strong></div></div>` : `<div class="overview-empty">${icon("monitor")}<strong>尚未绑定或选择工位</strong><small>登录并绑定工位后，这里会显示机械臂和相机状态。</small></div>`}</section>`;
  return `<div class="page-heading overview-page-heading"><div><span class="eyebrow">PLATFORM OVERVIEW</span><h1>平台总览</h1><p>快速了解工位、采集任务与数据资产的整体状态。</p></div><button class="ghost-button" id="refresh-overview">${icon("activity")}刷新数据</button></div>
    <section class="metrics overview-metrics" aria-label="平台核心指标">
      <article class="overview-metric-card" data-overview-route="stations"><span class="metric-icon green">${icon("monitor")}</span><div><small>在线工位</small><strong>${stations.length ? `${online} <em>/ ${stations.length}</em>` : "--"}</strong></div><span class="trend">${stations.length ? "实时同步" : "暂无工位"}</span></article>
      <article class="overview-metric-card" data-overview-route="collection"><span class="metric-icon cyan">${icon("activity")}</span><div><small>进行中任务</small><strong>${state.apiOnline ? active : "--"}</strong></div><span class="trend cyan">排队 / 执行</span></article>
      <article class="overview-metric-card" data-overview-route="datasets"><span class="metric-icon violet">${icon("layers")}</span><div><small>已登记轨迹</small><strong>${state.apiOnline ? episodes.length : "--"}</strong></div><span class="trend">Episode</span></article>
      <article class="overview-metric-card storage-metric ${storageTone}"><div class="storage-heading"><span class="metric-icon orange">${icon("database")}</span><small>HTStation 存储用量</small></div><div class="storage-compact"><strong>${storagePercent === null ? "--" : `${storagePercent.toFixed(2)}%`}</strong><span>${storage ? `${formatCapacity(storage.usedBytes)}/${formatCapacity(storage.totalBytes)}` : "数据暂不可用"}</span></div></article>
    </section>
    ${hardwareCard}
    <div class="overview-grid overview-grid-top"><section class="panel overview-panel"><div class="panel-heading"><div><span>工位运行状态</span><small>${online}/${stations.length || 0} 个在线或执行中</small></div><button class="ghost-button" data-overview-route="stations">查看全部${icon("chevron")}</button></div><div class="overview-health-list">${healthRows || `<div class="overview-empty">${icon("monitor")}<strong>暂无已登记工位</strong><small>请先在工位管理中登记工位。</small></div>`}</div></section><section class="panel overview-panel"><div class="panel-heading"><div><span>需要关注</span><small>${attention.length ? `${attention.length} 项待处理` : "当前无异常"}</small></div></div><div class="overview-attention-list">${attention.length ? attention.map((item) => `<button class="overview-attention ${item.tone}" data-overview-route="${item.route}"><span class="attention-icon">${icon("activity")}</span><span><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.detail)}</small></span>${icon("chevron")}</button>`).join("") : `<div class="overview-empty success">${icon("wifi")}<strong>平台运行正常</strong><small>暂无离线工位、失败任务或存储风险。</small></div>`}</div></section></div>
    <div class="overview-grid overview-grid-bottom"><section class="panel overview-panel"><div class="panel-heading"><div><span>任务状态分布</span><small>${jobs.length} 个任务</small></div><button class="ghost-button" data-overview-route="collection">进入采集中心${icon("chevron")}</button></div><div class="overview-status-list">${statusCounts.length ? statusCounts.map((item) => `<button class="overview-status-row" data-overview-route="collection"><span class="status-dot ${item.tone}"></span><span>${item.label}</span><strong>${item.count}</strong><i><b class="${item.tone}" style="width:${Math.max(8, Math.round((item.count / jobs.length) * 100))}%"></b></i></button>`).join("") : `<div class="overview-empty">${icon("activity")}<strong>暂无任务记录</strong><small>创建采集任务后会显示状态分布。</small></div>`}</div></section><section class="panel overview-panel"><div class="panel-heading"><div><span>最近数据资产</span><small>${datasets.length} 个数据集 · ${episodes.length} 条 Episode</small></div><button class="ghost-button" data-overview-route="datasets">查看全部${icon("chevron")}</button></div><div class="overview-dataset-list">${datasetRows || `<div class="overview-empty">${icon("database")}<strong>暂无数据集</strong><small>完成采集或上传数据后会显示在这里。</small></div>`}</div></section></div>
  `;
};

const trainingStatusLabel = (status) => ({ queued: "等待执行", preparing: "准备中", running: "训练中", completed: "已完成", failed: "失败", cancelled: "已取消", stopping: "停止中" }[status] || status || "未知");
const trainingStatusClass = (status) => ["queued", "preparing", "running", "completed", "failed", "cancelled", "stopping"].includes(status) ? status : "queued";
const trainingDataset = (job) => state.datasets.find((dataset) => dataset.id === (job?.spec?.datasetId || job?.datasetId)) || null;
const trainingPolicy = (job) => state.lerobotPolicies.policies?.find((policy) => policy.id === job?.spec?.strategy) || null;
const isConvertedDatasetForTraining = (dataset) => Boolean(dataset?.dataKind === "converted" || dataset?.sourceDatasetId || dataset?.manifest?.conversion?.sourceDatasetId || dataset?.storage?.class === "derived" || dataset?.conversionId);
const trainingCommandPreview = (draft, datasetId = draft.datasetId) => `lerobot-train --policy ${draft.strategy || "act"} --dataset ${datasetId || "<dataset>"} --batch-size ${draft.params?.batchSize || 8} --steps ${draft.params?.steps || 1000}`;
const trainingOperationStepClass = (step, operation) => {
  if (!operation) return "pending";
  if (operation.status === "failed" && operation.phase === step) return "failed";
  if (operation.phase === "training" && step === "conversion") return "done";
  if (operation.phase === step) return "active";
  return "pending";
};
const renderTrainingOperation = (operation) => {
  if (!operation) return "";
  const conversionClass = trainingOperationStepClass("conversion", operation);
  const trainingClass = trainingOperationStepClass("training", operation);
  const conversionLabel = conversionClass === "done" ? "已完成" : conversionClass === "active" ? "进行中" : conversionClass === "failed" ? "失败" : "待开始";
  const trainingLabel = trainingClass === "active" ? (operation.status === "queued" ? "已登记" : "进行中") : trainingClass === "failed" ? "失败" : "待开始";
  return `<div class="training-operation" data-training-operation><div class="training-operation-head"><strong>处理进度</strong><span>${escapeHtml(operation.message || "正在处理…")}</span></div><div class="training-operation-steps"><div class="training-operation-step ${conversionClass}"><b>1</b><span>数据转换</span><small>${conversionLabel}</small></div><i></i><div class="training-operation-step ${trainingClass}"><b>2</b><span>模型训练</span><small>${trainingLabel}</small></div></div>${operation.jobId ? `<small class="training-operation-id">任务号：${escapeHtml(operation.jobId)}</small>` : ""}</div>`;
};
const trainingTerminalText = (job, events) => {
  const lines = events.map((event) => {
    const time = event.createdAt ? new Date(event.createdAt).toLocaleTimeString("zh-CN", { hour12: false }) : "--:--:--";
    const level = event.type ? event.type.toUpperCase() : "EVENT";
    return `[${time}] [${level}] ${event.message || "任务事件"}`;
  });
  if (!lines.length) lines.push(`[${job.createdAt ? new Date(job.createdAt).toLocaleTimeString("zh-CN", { hour12: false }) : "--:--:--"}] [REGISTERED] 训练任务已创建`);
  const runtimeStatus = job.runtime?.executorStatus;
  if (job.status === "queued" || runtimeStatus === "not_configured") lines.push("[WAIT] 等待 LeRobot 训练执行器，当前尚未启动训练进程");
  else if (job.status === "preparing") lines.push("[INIT] 正在准备训练环境");
  else if (job.status === "running") lines.push("[RUN] 训练已启动，等待实时指标");
  else if (job.status === "completed") lines.push("[DONE] 训练已完成");
  else if (job.status === "failed") lines.push(`[ERROR] ${job.error?.message || "训练失败"}`);
  else if (job.status === "cancelled") lines.push("[STOP] 训练任务已取消");
  return lines.join("\n");
};

const renderTrainingSteps = (step) => `<div class="training-stepper"><div class="training-step ${step >= 1 ? "active" : ""} ${step > 1 ? "done" : ""}"><b>${step > 1 ? "✓" : "1"}</b><span>配置选择</span></div><i></i><div class="training-step ${step >= 2 ? "active" : ""} ${step > 2 ? "done" : ""}"><b>${step > 2 ? "✓" : "2"}</b><span>参数命令</span></div><i></i><div class="training-step ${step >= 3 ? "active" : ""}"><b>3</b><span>确认并提交</span></div></div>`;

const renderTrainingListPage = () => {
  const jobs = state.jobs.filter((job) => job.kind === "model.training");
  const active = jobs.filter((job) => activeJobStatuses.has(job.status)).length;
  const modelAssets = state.modelAssets || [];
  const deploymentJobs = state.jobs.filter((job) => job.kind === "model.deployment");
  const canManageTraining = ["admin", "operator"].includes(state.currentUser?.role);
  return `<div class="training-page">
    <div class="page-heading training-page-heading"><div><span class="eyebrow">MODEL TRAINING</span><h1>模型训练</h1><p>从原始采集数据开始，完成数据转换、训练配置和任务管理。</p></div><button class="primary-button" data-training-new ${["admin", "operator"].includes(state.currentUser?.role) ? "" : "disabled title=\"只读账户不能创建训练任务\""}>${icon("plus")}新建训练</button></div>
    <section class="metrics training-overview" aria-label="训练概览"><article><span class="metric-icon green">${icon("flask")}</span><div><small>训练任务</small><strong>${jobs.length}</strong></div><span class="trend">历史记录</span></article><article><span class="metric-icon cyan">${icon("activity")}</span><div><small>执行中</small><strong>${active}</strong></div><span class="trend cyan">队列同步</span></article><article><span class="metric-icon violet">${icon("layers")}</span><div><small>可训练数据</small><strong>${state.datasets.filter((dataset) => dataset.status === "ready" && isConvertedDatasetForTraining(dataset)).length}</strong></div><span class="trend">已转换</span></article></section>
    <section class="panel training-list-panel"><div class="panel-heading"><div><span>训练记录</span><small>训练任务、用途、策略和数据集状态</small></div><button class="ghost-button" data-training-refresh>${icon("activity")}刷新</button></div>
      ${jobs.length ? `<div class="table-wrap"><table class="training-table"><thead><tr><th>训练名称 / 用途</th><th>模型</th><th>数据集</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead><tbody>${jobs.map((job) => { const dataset = trainingDataset(job); const policy = trainingPolicy(job); return `<tr><td><strong>${escapeHtml(job.name)}</strong><small>${escapeHtml(job.spec?.taskDescription || dataset?.taskName || job.id)}</small><small>${escapeHtml(job.id)}</small></td><td><span class="training-model-tag">${escapeHtml(policy?.label || job.spec?.strategy || "--")}</span></td><td><strong>${escapeHtml(dataset?.name || job.spec?.datasetId || "--")}</strong><small>${escapeHtml(dataset?.dataKindLabel || "训练数据")}</small></td><td><span class="training-status ${trainingStatusClass(job.status)}"><i></i>${trainingStatusLabel(job.status)}</span></td><td>${escapeHtml(job.createdAt ? new Date(job.createdAt).toLocaleString("zh-CN", { hour12: false }) : "--")}</td><td><button class="table-action" data-training-detail="${escapeHtml(job.id)}">${icon("activity")}详情</button>${canManageTraining && activeJobStatuses.has(job.status) ? `<button class="table-action danger" data-training-stop="${escapeHtml(job.id)}">${icon("x")}停止</button>` : canManageTraining ? `<button class="table-action danger" data-training-delete="${escapeHtml(job.id)}">${icon("trash")}删除</button>` : ""}</td></tr>`; }).join("")}</tbody></table></div>` : `<div class="training-empty"><span>${icon("flask")}</span><h2>暂无训练记录</h2><p>选择已采集的数据，在新建训练中完成转换和训练配置。</p><button class="secondary-button" data-training-new>开始配置</button></div>`}
    </section>
    <section class="panel training-list-panel"><div class="panel-heading"><div><span>模型资产</span><small>训练完成后自动登记的权重版本</small></div></div>
      ${modelAssets.length ? `<div class="table-wrap"><table class="training-table"><thead><tr><th>模型版本 / 用途</th><th>策略</th><th>数据集</th><th>状态</th><th>登记时间</th><th>操作</th></tr></thead><tbody>${modelAssets.map((asset) => `<tr><td><strong>${escapeHtml(asset.name)}</strong><small>${escapeHtml(asset.purpose || asset.taskName || "未说明用途")}</small><small>${escapeHtml(asset.id)}</small></td><td><span class="training-model-tag">${escapeHtml(asset.lerobotPolicy || asset.strategy || "--")}</span></td><td><strong>${escapeHtml(asset.datasetName || asset.datasetId || "--")}</strong><small>${escapeHtml(asset.sourceDatasetName || "")}</small></td><td><span class="training-status ${asset.status === "ready" ? "completed" : "failed"}"><i></i>${asset.status === "ready" ? "可部署" : "不可用"}</span></td><td>${escapeHtml(asset.createdAt ? new Date(asset.createdAt).toLocaleString("zh-CN", { hour12: false }) : "--")}</td><td>${canManageTraining ? `<button class="table-action danger" data-model-delete="${escapeHtml(asset.id)}">${icon("trash")}删除</button>` : ""}</td></tr>`).join("")}</tbody></table></div>` : `<div class="training-empty"><span>${icon("layers")}</span><h2>暂无可部署模型</h2><p>训练完成并找到权重后，会自动登记到这里。</p></div>`}
    </section>
    <section class="panel training-list-panel"><div class="panel-heading"><div><span>部署到机械臂</span><small>选择模型、工位和任务后启动 LeRobot rollout</small></div></div>
      ${modelAssets.length ? `<form id="model-deploy-form" class="training-form"><label><span>选择模型版本</span><select name="modelId" required>${modelAssets.filter((asset) => asset.status === "ready").map((asset) => `<option value="${escapeHtml(asset.id)}">${escapeHtml(asset.name)} · ${escapeHtml(asset.purpose || asset.taskName || "未说明用途")} · ${escapeHtml(asset.id)}</option>`).join("")}</select></label><label><span>目标工位</span><select name="stationId" required><option value="">请选择已启用部署能力的工位</option>${state.stations.filter((station) => stationStatus(station) !== "offline" && (station.capabilities || []).some((capability) => ["lerobot.deployment", "lerobot.rollout"].includes(capability))).map((station) => `<option value="${escapeHtml(station.id)}" ${station.id === state.selectedStationId ? "selected" : ""}>${escapeHtml(station.name)} · ${escapeHtml(station.id)}</option>`).join("")}</select></label><label><span>任务描述</span><input name="task" placeholder="例如：移动药瓶到托盘" required /></label><div class="training-params-grid"><label><span>运行时长（秒）</span><input name="duration" type="number" min="1" max="3600" value="60" required /></label><label><span>推理帧率</span><input name="fps" type="number" min="1" max="60" value="30" required /></label></div><label class="training-confirm-check"><input name="confirmMotion" type="checkbox" required /><span>我已确认工作区安全，并明确允许机械臂实际运动</span></label><footer><button type="submit" class="primary-button">${icon("play")}启动部署</button></footer></form>` : `<div class="training-info-note">当前没有可部署模型。</div>`}
    </section>
    ${deploymentJobs.length ? `<section class="panel training-list-panel"><div class="panel-heading"><div><span>部署记录</span><small>模型部署任务状态</small></div></div><div class="table-wrap"><table class="training-table"><thead><tr><th>任务</th><th>模型</th><th>工位</th><th>状态</th><th>操作</th></tr></thead><tbody>${deploymentJobs.map((job) => `<tr><td><strong>${escapeHtml(job.name)}</strong><small>${escapeHtml(job.id)}</small></td><td>${escapeHtml(job.spec?.modelName || job.spec?.modelId || "--")}</td><td>${escapeHtml(job.stationId || "--")}</td><td><span class="training-status ${trainingStatusClass(job.status)}"><i></i>${trainingStatusLabel(job.status)}</span></td><td>${activeJobStatuses.has(job.status) ? `<button class="table-action danger" data-job-stop="${escapeHtml(job.id)}">${icon("x")}停止</button>` : "--"}</td></tr>`).join("")}</tbody></table></div></section>` : ""}
  </div>`;
};

const renderTrainingNewPage = () => {
  const draft = state.trainingDraft;
  const policies = state.lerobotPolicies.policies || [];
  const datasets = state.datasets.filter((dataset) => dataset.status === "ready");
  const selectedDataset = datasets.find((dataset) => dataset.id === draft.datasetId) || null;
  const preflight = state.trainingPreflight;
  const step = state.trainingStep;
  const preflightContent = preflight
    ? preflight.status === "compatible"
      ? `<strong class="status-chip ok">可以继续</strong><span>${escapeHtml(preflight.message || "当前数据满足策略要求")}</span><small>${escapeHtml(preflight.sourceType === "robotwin-hdf5" ? "将先转换为独立 LeRobot v3 训练数据" : "当前数据已满足 LeRobot v0.6.1 策略契约")}</small>`
      : `<strong class="status-chip warn">暂不支持</strong><span>${escapeHtml(preflight.message || "当前数据不满足策略要求")}</span><small>缺少：${escapeHtml((preflight.missing || []).join("、") || "源数据格式不支持")}</small>`
    : `<span>请先检查数据契约。缺少必需字段时不会强行生成。</span>`;
  return `<div class="training-page training-new-page"><div class="page-heading"><div><button class="ghost-button" data-training-back>${icon("chevron")}返回训练记录</button><span class="eyebrow">NEW MODEL TRAINING</span><h1>新建模型训练</h1><p>选择数据集和策略，平台会在提交前完成转换检查。</p></div></div><section class="panel training-wizard"><div class="training-wizard-heading"><h2>新建模型训练</h2>${renderTrainingSteps(step)}</div>
    ${step === 1 ? `<form id="training-config-form" class="training-form"><label><span>训练名称</span><input name="name" value="${escapeHtml(draft.name)}" placeholder="例如：stack_bowls_act" required /></label><label><span>模型用途 / 任务描述</span><input name="taskDescription" value="${escapeHtml(draft.taskDescription || selectedDataset?.taskName || "")}" placeholder="例如：将三个碗依次堆叠到目标区域" required /><small class="field-note">这段描述会保存到模型资产，帮助以后区分多个 ACT 或其他策略模型。</small></label><label><span>选择数据集</span><select name="datasetId" required><option value="">请选择原始或转换数据集</option>${datasets.map((dataset) => `<option value="${escapeHtml(dataset.id)}" ${draft.datasetId === dataset.id ? "selected" : ""}>${escapeHtml(dataset.name || dataset.id)} · ${escapeHtml(dataset.dataKindLabel || "数据集")}</option>`).join("")}</select><small class="field-note">原始真机/仿真数据会在本流程内先转换；已转换数据可直接进入训练。</small></label><label><span>选择模型</span><select name="strategy" required>${policies.map((policy) => `<option value="${escapeHtml(policy.id)}" ${draft.strategy === policy.id ? "selected" : ""}>${escapeHtml(policy.label)} · ${escapeHtml(policy.description)}</option>`).join("")}</select></label>${selectedDataset ? `<div class="training-dataset-summary"><span class="data-kind-badge ${isConvertedDatasetForTraining(selectedDataset) ? "converted" : "source"}">${escapeHtml(selectedDataset.dataKindLabel || "数据集")}</span><div><strong>${escapeHtml(selectedDataset.name || selectedDataset.id)}</strong><small>${escapeHtml(selectedDataset.id)} · ${selectedDataset.episodeCount || 0} 条 Episode</small></div></div>` : `<div class="training-info-note">请选择数据集后继续。模型训练只接受通过数据契约检查的数据。</div>`}<footer><span></span><button type="submit" class="primary-button">下一步${icon("chevron")}</button></footer></form>`
      : step === 2 ? `<form id="training-params-form" class="training-form"><label><span>训练命令预览</span><textarea name="command" readonly>${escapeHtml(trainingCommandPreview(draft))}</textarea><small class="field-note">平台生成结构化训练参数，不直接执行用户输入的 Shell 命令。</small></label><div class="training-params-grid"><label><span>BATCH_SIZE</span><input name="batchSize" type="number" min="1" max="512" value="${escapeHtml(draft.params?.batchSize || 8)}" required /></label><label><span>STEPS</span><input name="steps" type="number" min="1" max="10000000" value="${escapeHtml(draft.params?.steps || 1000)}" required /></label><label><span>OPTIMIZER_LR</span><input name="learningRate" value="${escapeHtml(draft.params?.learningRate || "1e-4")}" required /></label><label><span>LOG_FREQ</span><input name="logFreq" type="number" min="1" value="${escapeHtml(draft.params?.logFreq || 100)}" required /></label></div><footer><button type="button" class="secondary-button" data-training-step-back>上一步</button><button type="submit" class="primary-button">下一步${icon("chevron")}</button></footer></form>`
      : `<div class="training-confirm"><div class="training-confirm-grid"><div><small>训练名称</small><strong>${escapeHtml(draft.name || "--")}</strong></div><div><small>模型策略</small><strong>${escapeHtml(policies.find((policy) => policy.id === draft.strategy)?.label || draft.strategy || "--")}</strong></div><div><small>数据集</small><strong>${escapeHtml(selectedDataset?.name || draft.datasetId || "--")}</strong></div><div><small>训练参数</small><strong>Batch ${escapeHtml(draft.params?.batchSize || 8)} · Steps ${escapeHtml(draft.params?.steps || 1000)}</strong></div></div><div class="training-preflight" data-training-preflight>${preflightContent}</div>${renderTrainingOperation(state.trainingOperation)}<footer><button type="button" class="secondary-button" data-training-step-back>上一步</button><button type="button" class="secondary-button" data-training-check ${state.trainingSubmitting ? "disabled" : ""}>检查数据</button><button type="button" class="primary-button" data-training-submit ${preflight?.status !== "compatible" || state.trainingSubmitting ? "disabled" : ""}>${state.trainingSubmitting ? "正在提交…" : "转换并创建训练"}</button></footer></div>`}
  </section></div>`;
};

const renderTrainingDetailPage = () => {
  const job = state.jobs.find((item) => item.id === state.trainingJobId && item.kind === "model.training");
  if (!job) return renderTrainingListPage();
  const dataset = trainingDataset(job);
  const policy = trainingPolicy(job);
  const events = state.trainingEvents.length ? state.trainingEvents : (job.lastEvent ? [job.lastEvent] : []);
  const terminalText = trainingTerminalText(job, events);
  const conversionDone = Boolean(dataset && isConvertedDatasetForTraining(dataset));
  const executorStatus = job.runtime?.executorStatus || "not_configured";
  const executorTitle = executorStatus === "completed" ? "训练已完成" : executorStatus === "failed" ? "训练执行失败" : executorStatus === "stopped" ? "训练已停止" : executorStatus === "running" ? "训练执行器已启动" : executorStatus === "preparing" ? "正在准备训练环境" : executorStatus === "queued" ? "训练执行器排队中" : "等待训练执行器";
  const executorMessage = executorStatus === "completed" ? "LeRobot 已完成训练并写入训练输出目录。" : executorStatus === "failed" ? "训练进程已退出，请查看上方训练终端中的错误信息。" : executorStatus === "stopped" ? "训练进程已停止。" : executorStatus === "running" ? "当前会话已进入训练阶段，日志会持续同步。" : executorStatus === "preparing" ? "正在启动 LeRobot 训练进程。" : executorStatus === "queued" ? "任务已登记，等待服务端启动 LeRobot 训练进程。" : "当前环境未配置 LeRobot 训练执行器。";
  return `<div class="training-page training-detail-page"><div class="page-heading"><div><span class="eyebrow">TRAINING DETAIL</span><h1>${escapeHtml(job.name)}</h1><p>${escapeHtml(job.id)} · ${escapeHtml(policy?.label || job.spec?.strategy || "--")}</p></div><div class="page-heading-actions"><button class="ghost-button" data-training-back>${icon("chevron")}返回训练记录</button>${activeJobStatuses.has(job.status) ? `<button class="danger-button" data-training-stop="${escapeHtml(job.id)}">${icon("x")}停止训练</button>` : ""}</div></div><section class="training-detail-summary"><div><small>状态</small><strong class="training-status ${trainingStatusClass(job.status)}"><i></i>${trainingStatusLabel(job.status)}</strong></div><div><small>模型</small><strong>${escapeHtml(policy?.label || job.spec?.strategy || "--")}</strong></div><div><small>训练数据</small><strong>${escapeHtml(dataset?.name || job.spec?.datasetId || "--")}</strong></div><div><small>数据来源</small><strong>${escapeHtml(dataset?.sourceDataKindLabel || "转换数据")}</strong></div><div><small>创建人</small><strong>${escapeHtml(job.requestedByName || job.requestedBy || "--")}</strong></div><div><small>创建时间</small><strong>${escapeHtml(job.createdAt ? new Date(job.createdAt).toLocaleString("zh-CN", { hour12: false }) : "--")}</strong></div></section><div class="training-pipeline"><div class="training-pipeline-step done"><b>1</b><span>数据转换</span><small>${conversionDone ? "已完成" : "未记录"}</small></div><i></i><div class="training-pipeline-step ${trainingStatusClass(job.status)}"><b>2</b><span>模型训练</span><small>${trainingStatusLabel(job.status)}</small></div></div><section class="panel training-terminal-panel"><div class="panel-heading"><div><span>训练终端</span><small>转换与训练事件实时同步</small></div><div class="training-terminal-actions"><span class="status-pill ${trainingStatusClass(job.status)}"><i></i>${trainingStatusLabel(job.status)}</span><button class="ghost-button" data-training-refresh>${icon("activity")}刷新日志</button></div></div><pre class="training-terminal" data-training-terminal>${escapeHtml(terminalText)}</pre></section><div class="training-detail-grid"><section class="panel training-log-panel"><div class="panel-heading"><div><span>事件明细</span><small>${events.length} 条任务事件</small></div></div><div class="training-log">${events.length ? events.map((event) => `<div class="training-log-row"><time>${escapeHtml(event.createdAt ? new Date(event.createdAt).toLocaleTimeString("zh-CN", { hour12: false }) : "--")}</time><span>${escapeHtml(event.message || event.type || "任务事件")}</span></div>`).join("") : `<div class="training-log-empty">暂无额外事件</div>`}</div></section><section class="panel training-metrics-panel"><div class="panel-heading"><div><span>训练指标</span><small>执行器接入后实时更新</small></div></div><div class="training-executor-note">${icon("activity")}<strong>${executorTitle}</strong><p>${executorMessage}</p></div><div class="training-config-summary"><div><small>策略</small><strong>${escapeHtml(job.spec?.lerobotPolicy || job.spec?.strategy || "--")}</strong></div><div><small>参数</small><strong>Batch ${escapeHtml(job.spec?.params?.batchSize || "--")} · Steps ${escapeHtml(job.spec?.params?.steps || "--")}</strong></div></div></section></div></div>`;
};

const renderModelTrainingPage = () => state.trainingMode === "new" ? renderTrainingNewPage() : state.trainingMode === "detail" ? renderTrainingDetailPage() : renderTrainingListPage();

const renderApp = () => {
  const selectedStation = state.stations.find((station) => station.id === state.selectedStationId);
  const onlineStations = state.stations.filter((station) => stationStatus(station) !== "offline").length;
  const canSelectStation = state.currentUser?.role === "admin";
  const robotwinTasks = state.catalog.collection?.tasks || [];
  const firstRobotwinTask = robotwinTasks[0] || { taskName: "", configs: [] };
  const stationLabelText = selectedStation ? `${selectedStation.name} · ${selectedStation.id}` : "未绑定工位";
  const canOperate = ["admin", "operator"].includes(state.currentUser?.role);
  const readyCameras = (selectedStation?.hardwareDevices || []).filter((device) => device.kind === "camera" && device.ready);
  const currentViewLabel = {
    overview: "总览",
    collection: "采集中心",
    capture: "单臂手动示教",
    datasets: "数据资产",
    trajectory: "轨迹检查",
    training: "模型训练",
    stations: "工位管理",
    catalog: "采集配置",
    accounts: "账户管理",
  }[state.currentView] || "工作区";
  const currentViewGroup = ["stations", "catalog", "accounts"].includes(state.currentView)
    ? "系统"
    : ["datasets", "trajectory"].includes(state.currentView)
      ? "数据管理"
      : state.currentView === "training" ? "训练平台" : "数据采集平台";
  const cameraRoleLabels = { left_wrist: "左腕", right_wrist: "右腕", wrist: "腕部", top: "顶部" };
  const defaultCameraRoles = readyCameras.length >= 3
    ? ["left_wrist", "right_wrist", "top"]
    : readyCameras.length === 2 && readyCameras.filter((camera) => /D405/i.test(camera.model || "")).length === 1 && readyCameras.some((camera) => /D435|D455/i.test(camera.model || ""))
      ? ["wrist", "top"]
      : readyCameras.length === 2
        ? ["left_wrist", "right_wrist"]
        : readyCameras.length === 1 && /D435|D455/i.test(readyCameras[0].model || "")
          ? ["top"]
          : ["wrist"];
  const cameraViewOptions = ["left_wrist", "right_wrist", "wrist", "top"];
  const cameraRoleRows = readyCameras.map((camera, index) => {
    const defaultRole = defaultCameraRoles[index] || "wrist";
    const cameraId = camera.serialNumber || camera.id;
    return `<div class="form-row camera-mapping-row"><label><span>视角</span><select name="cameraView_${index}"><option value="">不启用</option>${cameraViewOptions.map((role) => `<option value="${role}" ${defaultRole === role ? "selected" : ""}>${cameraRoleLabels[role]}</option>`).join("")}</select></label><label><span>对应相机</span><select name="cameraDevice_${index}"><option value="">不启用</option>${readyCameras.map((item) => `<option value="${escapeHtml(item.serialNumber || item.id)}" ${camera.id === item.id ? "selected" : ""}>${escapeHtml(item.model || "相机")} · ${escapeHtml(item.serialNumber || item.id)}</option>`).join("")}</select></label></div>`;
  }).join("");
  app.innerHTML = `
    <div class="app-shell">
      <aside class="sidebar" aria-label="主导航">
        <a class="brand" href="#overview" aria-label="HTStation 总览">${brandLogo()}<span><strong>HT</strong>Station</span></a>
        <div class="scope-label">工作区</div>
        <nav>
          <a class="${state.currentView === "overview" ? "active" : ""}" href="#overview">${icon("grid")}<span>总览</span></a>
          <a class="${["collection", "capture"].includes(state.currentView) ? "active" : ""}" href="#collection">${icon("radio")}<span>采集中心</span></a>
          <a class="${state.currentView === "datasets" ? "active" : ""}" href="#datasets">${icon("database")}<span>数据资产</span></a>
          <a class="${state.currentView === "trajectory" ? "active" : ""}" href="#trajectory">${icon("activity")}<span>轨迹检查</span></a>
          <a class="${state.currentView === "training" ? "active" : ""}" href="#training">${icon("flask")}<span>模型训练</span></a>
        </nav>
        <div class="scope-label secondary">系统</div>
        <nav>
          <a class="${state.currentView === "stations" ? "active" : ""}" href="#stations">${icon("monitor")}<span>工位管理</span></a>
          ${state.currentUser?.role === "admin" ? `<a class="${state.currentView === "catalog" ? "active" : ""}" href="#catalog">${icon("layers")}<span>采集配置</span></a>` : ""}
          ${state.currentUser?.role === "admin" ? `<a class="${state.currentView === "accounts" ? "active" : ""}" href="#accounts">${icon("user")}<span>账户管理</span></a>` : ""}
        </nav>
        <div class="sidebar-foot"><span class="agent-dot"></span><span><strong>${state.apiOnline ? "服务端同步正常" : "服务端未连接"}</strong><small>${state.stations.length} 个工位 · ${onlineStations} 个在线</small></span></div>
      </aside>
      <main class="workspace">
        <header class="toolbar">
          <div class="toolbar-context"><span>${currentViewGroup}</span>${icon("chevron")}<strong>${currentViewLabel}</strong></div>
          <div class="top-actions">
            <span class="network-state">${icon("wifi")}${state.apiOnline ? "服务端在线" : "服务端未连接"}</span>
            <button class="station-switch ${canSelectStation ? "" : "locked"}" id="station-switch" ${canSelectStation ? "" : "disabled title=\"普通操作员使用绑定工位\""}>${icon("monitor")}<span>${stationLabelText}</span>${canSelectStation ? icon("chevron") : icon("archive")}</button>
            <button class="avatar" id="account-button" title="${state.currentUser ? `${escapeHtml(state.currentUser.displayName)} · 退出登录` : "账户"}">${escapeHtml(accountInitials(state.currentUser))}</button>
          </div>
        </header>

        <section class="page page-${state.currentView}" id="page-content">
          <div class="page-heading">
            <div><span class="eyebrow">COLLECTION CENTER</span><h1>采集中心</h1><p>统一管理 RoboTwin 仿真和 LeRobot 实机采集任务。</p></div>
            <div class="page-heading-actions"><button class="secondary-button" id="create-lerobot-task" ${canOperate && state.boundStationId ? "" : "disabled title=\"需要在已绑定 Agent 的本机工位创建\""}>${icon("radio")}单臂手动示教</button><button class="secondary-button" id="create-lerobot-teleop-task" ${canOperate && state.boundStationId ? "" : "disabled title=\"需要在已绑定 Agent 的本机工位创建\""}>${icon("radio")}主从摇操采集</button><button class="primary-button" id="create-task" ${canOperate ? "" : "disabled title=\"只读账户不能创建任务\""}>${icon("plus")}新建仿真采集</button></div>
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
            <div class="panel-heading"><div><span>最近采集轨迹</span><small>原采集数据与转换数据分开标记</small></div><div class="panel-tools"><label class="search-box">${icon("search")}<input placeholder="搜索轨迹 ID 或任务" /></label><button class="ghost-button">查看全部${icon("chevron")}</button></div></div>
            <div class="table-wrap"><table><thead><tr><th>轨迹 ID</th><th>所属任务</th><th>数据类型</th><th>数据帧</th><th>时长</th><th>大小</th><th>检查状态</th><th>操作</th></tr></thead><tbody>${renderTrajectories()}</tbody></table></div>
          </section>
        </section>
      </main>
    </div>

    <div class="auth-screen ${state.currentUser ? "hidden" : ""}" id="auth-screen">
      <div class="auth-visual">
        <figure class="auth-product">
          <img src="/assets/panthera-arm-cutout.png" alt="Panthera 六轴机械臂" />
        </figure>
        <div class="auth-copy"><span class="eyebrow">EMBODIED DATA OPERATIONS</span><h1>让每一次采集<br />都有迹可循</h1><p>连接仿真与真实工位，统一任务状态、轨迹数据和采集流程。</p><div class="auth-features"><span>${icon("radio")}实时任务同步</span><span>${icon("layers")}轨迹资产管理</span><span>${icon("monitor")}多工位协同</span></div></div>
      </div>
      <div class="auth-panel">
        <div class="login-card">
          <div class="brand login-brand">${brandLogo()}<span><strong>HT</strong>Station</span></div>
          <div class="auth-tabs" role="tablist" aria-label="账户操作"><button type="button" class="${state.authMode === "login" ? "active" : ""}" data-auth-mode="login">登录</button><button type="button" class="${state.authMode === "register" ? "active" : ""}" data-auth-mode="register">注册账户</button></div>
          <form id="login-form" class="${state.authMode === "login" ? "" : "hidden"}">
            <span class="eyebrow">INTERNAL ACCESS</span><h2>登录采集平台</h2><p>使用个人账户登录，任务将记录实际操作人。</p>
            <label><span>账户</span><div class="login-input">${icon("user")}<input name="username" autocomplete="username" required /></div></label>
            <label><span>密码</span><div class="login-input">${icon("archive")}<input name="password" type="password" autocomplete="current-password" required /></div></label>
            <button class="primary-button login-button" type="submit">登录并选择工位${icon("chevron")}</button>
            ${renderAgentStatus()}
            <div class="login-note"><i></i>${state.apiOnline ? "身份服务已连接" : "等待身份服务连接"}</div>
          </form>
          <form id="register-form" class="${state.authMode === "register" ? "" : "hidden"}">
            <span class="eyebrow">REQUEST ACCESS</span><h2>注册账户</h2><p>提交后由管理员审核，审核通过后即可登录。</p>
            <label><span>用户名</span><div class="login-input">${icon("user")}<input name="username" autocomplete="username" minlength="3" maxlength="32" required /></div></label>
            <label><span>显示名称</span><div class="login-input">${icon("user")}<input name="displayName" maxlength="64" required /></div></label>
            <label><span>密码</span><div class="login-input">${icon("archive")}<input name="password" type="password" autocomplete="new-password" minlength="8" required /></div></label>
            <label><span>确认密码</span><div class="login-input">${icon("archive")}<input name="confirmPassword" type="password" autocomplete="new-password" minlength="8" required /></div></label>
            <label><span>工号（可选）</span><div class="login-input">${icon("layers")}<input name="employeeId" maxlength="64" /></div></label>
            <button class="primary-button login-button" type="submit">提交注册申请${icon("chevron")}</button>
            <div class="registration-feedback hidden" id="registration-feedback" role="alert"></div>
            ${state.registrationResult ? `<div class="login-note registration-success"><i></i>申请已提交：${escapeHtml(state.registrationResult.requestId)}，审核通过后可登录。</div>` : ""}
          </form>
        </div>
      </div>
    </div>

    <div class="modal-backdrop hidden" id="station-modal" role="dialog" aria-modal="true" aria-label="选择工位">
      <section class="modal station-modal">
        <header><div><span class="eyebrow">WORKSTATION ACCESS</span><h2>选择当前工位</h2><p>绑定本次操作工位，任务状态将同步给局域网内其他用户。</p></div><button class="modal-close" data-close="station-modal">${icon("x")}</button></header>
        <div class="station-grid">${renderStationCards()}</div>
        <footer><span>${icon("wifi")}已发现 ${state.stations.length} 个工位，其中 ${onlineStations} 个在线</span><button class="secondary-button" data-close="station-modal">暂不选择</button></footer>
      </section>
    </div>

    <div class="modal-backdrop hidden" id="task-modal" role="dialog" aria-modal="true" aria-label="新建采集任务">
      <section class="modal task-modal">
        <header><div><span class="eyebrow">NEW COLLECTION</span><h2>新建仿真采集任务</h2><p>配置 RoboTwin 预设与采集数量，Agent 可在目标工位启动真实采集。</p></div><button class="modal-close" data-close="task-modal">${icon("x")}</button></header>
        <form id="task-form">
          <label><span>任务名称</span><input name="name" placeholder="填写本次采集任务名称" required /></label>
          <div class="form-row"><label><span>采集方式</span><select name="collectionMode">${(state.catalog.collection?.methods || []).map((method) => `<option value="${escapeHtml(method.id)}" ${method.id === "agent" ? "selected" : ""}>${escapeHtml(method.label)}</option>`).join("")}</select><small class="field-note">人工采集不要求 Agent 在线；Agent 采集由目标工位领取任务。</small></label><label><span>执行工位</span><select name="station" ${canSelectStation ? "" : "disabled"}>${state.stations.filter((station) => canSelectStation || station.id === state.boundStationId).map((station) => `<option value="${station.id}" ${state.selectedStationId === station.id ? "selected" : ""}>${station.name} · ${station.id} · ${stationLabel(stationStatus(station))}</option>`).join("")}</select>${canSelectStation ? "" : `<input type="hidden" name="station" value="${escapeHtml(state.boundStationId)}" />`}<small class="field-note">${canSelectStation ? "管理员可调度其他工位，人工采集可使用离线工位" : `当前账户绑定：${escapeHtml(state.boundStationId || "未绑定")}`}</small></label></div>
          <label><span>仿真场景</span><input data-robotwin-task-search placeholder="搜索场景名称或任务关键词" autocomplete="off" /><select name="scene" data-robotwin-scene>${robotwinTasks.map((task) => `<option value="${escapeHtml(task.taskName)}">${escapeHtml(robotwinTaskLabel(task))}</option>`).join("")}</select><small class="field-note">共 ${robotwinTasks.length} 个场景；输入关键词可快速筛选。</small></label>
          <label><span>任务配置</span><select name="taskConfig" data-robotwin-task-config>${(firstRobotwinTask.configs || []).map((config) => `<option value="${escapeHtml(config)}">${escapeHtml(config)}</option>`).join("")}</select></label>
          <div class="form-row"><label><span>目标轨迹数</span><input name="target" type="number" min="1" max="1000" value="50" /></label><label><span>GPU 编号</span><input name="gpuId" type="number" min="0" max="15" value="0" /></label></div>
          <div class="form-row"><label><span>渲染频率</span><input name="renderFreq" type="number" min="0" max="1000" value="0" /><small class="field-note">0 表示按 RoboTwin 默认策略。</small></label><label><span>保存频率</span><input name="saveFreq" type="number" min="1" max="10000" value="15" /></label></div>
          <div class="form-row"><label><span>清理缓存频率</span><input name="clearCacheFreq" type="number" min="0" max="10000" value="1" /></label><label><span>语言数量</span><input name="languageNum" type="number" min="1" max="1000" value="1" /></label></div>
          <label class="safety-confirm"><input name="useSeed" type="checkbox" /><span>启用固定种子流程（use_seed）</span></label>
          <details class="task-section" open><summary><span>领域随机化</span><small>背景、桌面、灯光和相机扰动</small></summary><div class="task-section-body">
            <div class="form-row"><label class="safety-confirm"><input name="randomBackground" type="checkbox" checked /><span>随机背景</span></label><label class="safety-confirm"><input name="clutteredTable" type="checkbox" checked /><span>桌面杂物</span></label></div>
            <div class="form-row"><label><span>干净背景比例</span><input name="cleanBackgroundRate" type="number" min="0" max="1" step="0.05" value="0.6" /></label><label><span>随机头部相机距离</span><input name="randomHeadCameraDis" type="number" min="0" max="10" step="0.01" value="0" /></label></div>
            <div class="form-row"><label><span>随机桌面高度</span><input name="randomTableHeight" type="number" min="0" max="1" step="0.01" value="0" /></label><label><span>疯狂灯光比例</span><input name="crazyRandomLightRate" type="number" min="0" max="1" step="0.05" value="0" /></label></div>
            <label class="safety-confirm"><input name="randomLight" type="checkbox" checked /><span>随机灯光</span></label>
          </div></details>
          <details class="task-section"><summary><span>相机与数据字段</span><small>视频、RGB、深度、点云和状态记录</small></summary><div class="task-section-body">
            <div class="form-row"><label><span>头部相机</span><select name="headCameraType">${robotwinCameraOptions.map((camera) => `<option value="${camera}" ${camera === "D435" ? "selected" : ""}>${camera}</option>`).join("")}</select></label><label><span>腕部相机</span><select name="wristCameraType">${robotwinCameraOptions.map((camera) => `<option value="${camera}" ${camera === "D405" ? "selected" : ""}>${camera}</option>`).join("")}</select></label></div>
            <div class="form-row"><label class="safety-confirm"><input name="collectHeadCamera" type="checkbox" checked /><span>采集头部视频</span></label><label class="safety-confirm"><input name="collectWristCamera" type="checkbox" checked /><span>采集腕部视频</span></label></div>
            <div class="form-row"><label class="safety-confirm"><input name="rgb" type="checkbox" checked /><span>RGB</span></label><label class="safety-confirm"><input name="depth" type="checkbox" /><span>深度</span></label></div>
            <div class="form-row"><label class="safety-confirm"><input name="thirdView" type="checkbox" /><span>第三视角</span></label><label class="safety-confirm"><input name="pointcloud" type="checkbox" /><span>点云</span></label></div>
            <div class="form-row"><label class="safety-confirm"><input name="observer" type="checkbox" /><span>观察者数据</span></label><label class="safety-confirm"><input name="endpose" type="checkbox" checked /><span>末端位姿</span></label></div>
            <div class="form-row"><label class="safety-confirm"><input name="qpos" type="checkbox" checked /><span>关节位置</span></label><label><span>点云下采样数</span><input name="pcdDownSampleNum" type="number" min="1" max="1000000" value="1024" /></label></div>
            <div class="form-row"><label class="safety-confirm"><input name="meshSegmentation" type="checkbox" /><span>网格分割</span></label><label class="safety-confirm"><input name="actorSegmentation" type="checkbox" /><span>Actor 分割</span></label></div>
            <div class="form-row"><label class="safety-confirm"><input name="pcdCrop" type="checkbox" checked /><span>裁剪点云</span></label><label class="safety-confirm"><input name="evalVideoLog" type="checkbox" checked /><span>保留评估视频日志</span></label></div>
            <label class="safety-confirm"><input name="physicsValidation" type="checkbox" /><span>启用物理校验（physics_validation）</span></label>
          </div></details>
          <details class="task-section"><summary><span>高级 JSON 覆盖</span><small>覆盖尚未结构化的 RoboTwin 参数</small></summary><div class="task-section-body"><label><textarea name="advancedOverrides" rows="5" placeholder='{"domain_randomization":{"random_light":false}}'></textarea><small class="field-note">填写 JSON 对象；同名字段会覆盖上面的常用参数。</small></label></div></details>
          <label><span>备注</span><textarea name="note" rows="3" placeholder="记录本次采集参数或目的"></textarea></label>
          <div class="form-note">${icon("activity")}提交后将由所选工位的 Agent 领取并启动 RoboTwin 任务。</div>
          <footer><button type="button" class="secondary-button" data-close="task-modal">取消</button><button type="submit" class="primary-button">${icon("play")}启动仿真采集</button></footer>
        </form>
      </section>
    </div>

    <div class="modal-backdrop hidden" id="lerobot-task-modal" role="dialog" aria-modal="true" aria-label="新建单臂手动示教任务">
      <section class="modal task-modal">
        <header><div><span class="eyebrow">LEROBOT COLLECTION</span><h2>新建单臂手动示教</h2><p>连接 Panthera Follower 和采集相机，进入等待开始状态。</p></div><button class="modal-close" data-close="lerobot-task-modal">${icon("x")}</button></header>
        <form id="lerobot-task-form">
          <label><span>任务名称</span><input name="name" placeholder="例如：抓取香蕉手动示教" required /></label>
          <label><span>任务描述</span><input name="singleTask" placeholder="例如：抓取香蕉并放到盘中" required /></label>
          <label><span>执行工位</span><select name="station" disabled>${state.stations.filter((station) => station.id === state.boundStationId).map((station) => `<option value="${escapeHtml(station.id)}">${escapeHtml(station.name)} · ${escapeHtml(station.id)}</option>`).join("")}</select><input type="hidden" name="station" value="${escapeHtml(state.boundStationId)}" /><small class="field-note">真实机械臂任务只能在当前浏览器绑定的本机工位执行。</small></label>
          <div class="form-row"><label><span>目标 Episode</span><input name="episodeCount" type="number" min="1" max="1000" value="20" required /></label><label><span>采集 FPS</span><input name="fps" type="number" min="1" max="60" value="30" required /></label></div>
          <div class="form-row"><label><span>单条最长时长</span><input name="episodeTimeS" type="number" min="1" max="600" value="30" required /><small class="field-note">手动结束为主，超时自动保存。</small></label><label><span>复位等待</span><input name="resetTimeS" type="number" min="0" max="600" value="10" required /></label></div>
          <details class="task-section" open><summary><span>采集相机</span><small>自动推荐，启动前可调整视角</small></summary><div class="task-section-body">${cameraRoleRows || `<div class="form-note">当前没有完成首帧验证的相机，请先在工位管理中刷新硬件。</div>`}<small class="field-note">LeRobot 使用这里的序列号和稳定视角名称记录视频；未选择的相机不会主动加入本次任务。</small></div></details>
          <div class="form-note">${icon("activity")}任务启动会按照 LeRobot Panthera 接口连接 ${state.lerobotMode === "teleoperation" ? "Leader 和 Follower，并进入主从摇操" : "Follower 并进入手动示教"}。请先清空机械臂工作空间并确认急停可用。</div>
          <label class="safety-confirm"><input name="safetyConfirmed" type="checkbox" required /><span>我已确认机械臂工作空间安全，可以执行自动初始位和退出归零动作。</span></label>
          <footer><button type="button" class="secondary-button" data-close="lerobot-task-modal">取消</button><button type="submit" class="primary-button">${icon("play")}连接设备并进入采集</button></footer>
        </form>
      </section>
    </div>

    <div class="modal-backdrop hidden" id="preview-modal" role="dialog" aria-modal="true" aria-label="轨迹预览">
      <section class="modal preview-modal"><header><div><span class="eyebrow">TRAJECTORY PREVIEW</span><h2>轨迹预览</h2><p id="preview-subtitle">尚未选择轨迹</p></div><button class="modal-close" data-close="preview-modal">${icon("x")}</button></header><div class="preview-stage"><div class="sim-grid"></div><div class="sim-object object-a"></div><div class="sim-object object-b"></div><div class="robot-arm arm-left"><i></i><b></b></div><div class="robot-arm arm-right"><i></i><b></b></div><span class="camera-label">SAPIEN VIEWER</span><button class="preview-play">${icon("play")}</button><div class="timeline"><i></i></div></div><div class="preview-meta"><span><small>数据帧</small><strong class="preview-frames">--</strong></span><span><small>轨迹时长</small><strong class="preview-duration">--</strong></span><span><small>数据大小</small><strong class="preview-size">--</strong></span><span><small>质量状态</small><strong class="preview-quality">--</strong></span></div></section>
    </div>

    <div class="modal-backdrop hidden" id="account-modal" role="dialog" aria-modal="true" aria-label="个人信息">
      <section class="modal account-modal">
        <header><div><span class="eyebrow">PERSONAL PROFILE</span><h2>个人信息</h2><p>当前登录账户和权限信息。</p></div><button class="modal-close" data-close="account-modal">${icon("x")}</button></header>
        <div class="account-profile">
          <div class="account-profile-head"><span class="account-profile-avatar">${escapeHtml(accountInitials(state.currentUser))}</span><div><h3>${escapeHtml(state.currentUser?.displayName || "未登录")}</h3><p>${escapeHtml(state.currentUser?.username || "--")}</p></div><span class="status-pill ${state.currentUser?.status || "active"}"><i></i>${state.currentUser?.status === "disabled" ? "已停用" : "正常"}</span></div>
          <div class="account-profile-grid"><div><small>用户 ID</small><strong>${escapeHtml(state.currentUser?.id || "--")}</strong></div><div><small>身份</small><strong>${escapeHtml(roleLabel(state.currentUser?.role))}</strong></div><div><small>用户名</small><strong>${escapeHtml(state.currentUser?.username || "--")}</strong></div><div><small>当前会话工位</small><strong>${escapeHtml(state.currentUser?.currentStationId || "未匹配工位")}</strong></div></div>
        </div>
        <footer><span>${icon("user")}账户权限由管理员统一维护</span><button class="danger-button" id="logout-button">${icon("logout")}退出登录</button></footer>
      </section>
    </div>

    <div class="context-menu user-context-menu hidden" id="user-context-menu" role="menu"><button type="button" data-set-user-role="admin">${icon("user")}设为管理员</button><button type="button" data-set-user-role="operator">${icon("monitor")}设为操作员</button><button type="button" data-set-user-role="viewer">${icon("archive")}设为查看者</button><hr /><button type="button" class="context-danger" data-delete-user>${icon("x")}删除用户</button></div>
    <div class="toast-region" aria-live="polite"></div>
  `;
};

const openModal = (id) => {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.classList.remove("hidden", "closing");
};

const closeModal = (id) => {
  const modal = document.getElementById(id);
  if (!modal || modal.classList.contains("hidden")) return;
  modal.classList.add("closing");
  window.setTimeout(() => {
    if (!modal.classList.contains("closing")) return;
    modal.classList.add("hidden");
    modal.classList.remove("closing");
  }, 180);
};

const showToast = (message) => {
  const region = document.querySelector(".toast-region");
  if (!region) return;
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.textContent = message;
  region.append(toast);
  window.setTimeout(() => {
    toast.classList.add("is-leaving");
    window.setTimeout(() => toast.remove(), 160);
  }, 3040);
};

const waitForJobTerminal = async (jobId, timeoutMs = 120000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await api.getJob(jobId);
    if (["completed", "failed", "cancelled"].includes(job.status)) return job;
    await new Promise((resolve) => window.setTimeout(resolve, 800));
  }
  throw new Error("等待任务完成超时，请稍后在任务列表查看状态");
};

const logoutCurrentUser = async () => {
  try {
    await api.logout();
  } catch {
    // 服务端不可用时也清理本地界面，避免继续显示已登录状态。
  }
  state.currentUser = null;
  state.boundStationId = "";
  state.selectedStationId = "";
  state.registrationRequests = [];
  state.users = [];
  state.sessions = [];
  state.currentSession = null;
  state.pendingUploads = [];
  state.assetUploadProgress = null;
  sessionStorage.removeItem("htstation.auth");
  sessionStorage.removeItem("htstation.user");
  sessionStorage.removeItem("htstation.station");
  renderAndBind();
};

let userContextTarget = null;
let userContextMenuBound = false;

const hideUserContextMenu = () => {
  document.querySelector("#user-context-menu")?.classList.add("hidden");
  userContextTarget = null;
};

const bindUserContextMenu = () => {
  if (userContextMenuBound) return;
  userContextMenuBound = true;
  document.addEventListener("contextmenu", (event) => {
    const row = event.target.closest?.("[data-user-manage-id]");
    if (!row || state.currentUser?.role !== "admin") return;
    event.preventDefault();
    const menu = document.querySelector("#user-context-menu");
    if (!menu) return;
    userContextTarget = {
      id: row.dataset.userManageId,
      role: row.dataset.userRole,
    };
    menu.querySelectorAll("[data-set-user-role]").forEach((button) => {
      button.disabled = button.dataset.setUserRole === userContextTarget.role || userContextTarget.id === state.currentUser.id;
    });
    const deleteButton = menu.querySelector("[data-delete-user]");
    if (deleteButton) deleteButton.disabled = userContextTarget.id === state.currentUser.id;
    menu.classList.remove("hidden");
    menu.style.left = `${Math.min(event.clientX, window.innerWidth - 210)}px`;
    menu.style.top = `${Math.min(event.clientY, window.innerHeight - 190)}px`;
  });
  document.addEventListener("click", (event) => {
    if (event.target.closest?.("#user-context-menu")) return;
    hideUserContextMenu();
  });
  document.addEventListener("scroll", hideUserContextMenu, true);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") hideUserContextMenu();
  });
  document.addEventListener("click", async (event) => {
    const roleButton = event.target.closest?.("[data-set-user-role]");
    const deleteButton = event.target.closest?.("[data-delete-user]");
    if ((!roleButton && !deleteButton) || !userContextTarget) return;
    const target = userContextTarget;
    hideUserContextMenu();
    try {
      if (roleButton) {
        const role = roleButton.dataset.setUserRole;
        await api.updateUserRole(target.id, { role });
        showToast(`用户身份已修改为${roleLabel(role)}`);
      } else {
        if (!window.confirm("确认删除该用户？其会话和未完成注册申请也会被删除。")) return;
        await api.deleteUser(target.id);
        showToast("用户已删除");
      }
      await refreshData({ silent: true });
    } catch (error) {
      showToast(`用户操作失败：${error.message}`);
    }
  });
};

const applyCurrentView = () => {
  const page = document.querySelector("#page-content");
  if (!page) return;
  if (state.currentView === "overview") page.innerHTML = renderOverviewPage();
  if (state.currentView === "stations") page.innerHTML = renderStationManagementPage();
  if (state.currentView === "datasets") page.innerHTML = renderAssetManagementPage();
  if (state.currentView === "trajectory") page.innerHTML = renderTrajectoryPage();
  if (state.currentView === "training") page.innerHTML = renderModelTrainingPage();
  if (state.currentView === "catalog") page.innerHTML = renderCatalogSettingsPage();
  if (state.currentView === "accounts") page.innerHTML = renderAccountManagementPage();
  if (state.currentView === "capture") page.innerHTML = renderCapturePage();
};

const captureTrainingScrollPositions = () => {
  if (state.currentView !== "training" || state.trainingMode !== "detail") return null;
  const terminal = document.querySelector("[data-training-terminal]");
  const events = document.querySelector(".training-log");
  const readPosition = (element) => element ? {
    top: element.scrollTop,
    atBottom: element.scrollHeight - element.scrollTop - element.clientHeight <= 4,
  } : null;
  return {
    terminal: readPosition(terminal),
    events: readPosition(events),
  };
};

const restoreTrainingScrollPositions = (positions) => {
  if (!positions || state.currentView !== "training" || state.trainingMode !== "detail") return;
  const terminal = document.querySelector("[data-training-terminal]");
  const events = document.querySelector(".training-log");
  const restorePosition = (element, position) => {
    if (!element || !position) return;
    element.scrollTop = position.atBottom ? element.scrollHeight : position.top;
  };
  restorePosition(terminal, positions.terminal);
  restorePosition(events, positions.events);
};

const renderAndBind = () => {
  const trainingScrollPositions = captureTrainingScrollPositions();
  const viewChanged = lastRenderedView !== null && lastRenderedView !== state.currentView;
  cleanupCaptureRuntime();
  cleanupTrajectoryRuntime();
  const renderView = () => {
    renderApp();
    applyCurrentView();
    if (viewChanged && typeof document.startViewTransition !== "function") {
      document.querySelector("#page-content")?.classList.add("page-view-enter");
    }
    bindInteractions();
    restoreTrainingScrollPositions(trainingScrollPositions);
  };
  if (viewChanged && typeof document.startViewTransition === "function") {
    try {
      document.startViewTransition(renderView);
    } catch {
      renderView();
    }
  } else {
    renderView();
  }
  lastRenderedView = state.currentView;
  if (state.currentView === "capture") void startCaptureRuntime();
  if (state.currentView === "trajectory") void startTrajectoryRuntime();
  if (state.currentUser) stopAgentStatusPolling();
  else startAgentStatusPolling();
};

const isModalOpen = () => Boolean(document.querySelector(".modal-backdrop:not(.hidden)"));
const isUserContextMenuOpen = () => {
  const menu = document.querySelector("#user-context-menu");
  return Boolean(menu && !menu.classList.contains("hidden"));
};
const hasFocusedForm = () => Boolean(document.querySelector("form:focus-within"));
const hasActiveTextSelection = () => {
  const selection = window.getSelection?.();
  return Boolean(selection && !selection.isCollapsed && selection.toString().trim());
};

const sameJson = (left, right) => JSON.stringify(left) === JSON.stringify(right);

const refreshData = async ({ silent = false, forceRender = false } = {}) => {
  if (!state.currentUser) return { ok: false, skipped: "unauthenticated" };
  if (isModalOpen()) return { ok: false, skipped: "modal" };
  try {
    const previousCaptureJob = state.jobs.find((job) => job.id === state.captureJobId) || null;
    const [stations, jobs, datasets, episodes, catalog, lerobotPolicies, storage, resources, modelAssets] = await Promise.all([
      api.getStations(),
      api.getJobs(),
      api.getDatasets(),
      api.getEpisodes({ source: "original" }),
      api.getCatalog(),
      api.getLerobotPolicies(),
      api.getStorage(),
      api.getResources(),
      api.getModels(),
    ]);
    let dataChanged = !sameJson(state.stations, stations)
      || !sameJson(state.jobs, jobs)
      || !sameJson(state.datasets, datasets)
      || !sameJson(state.episodes, episodes)
      || !sameJson(state.catalog, catalog)
      || !sameJson(state.lerobotPolicies, lerobotPolicies)
      || !sameJson(state.modelAssets, modelAssets)
      || !sameJson(state.system, { storage, resources });
    state.stations = stations;
    state.jobs = jobs;
    state.datasets = datasets;
    state.episodes = episodes;
    if (state.currentView === "datasets") {
      const previousAssetPageData = state.assetPageData;
      const pageData = await api.getDatasets({
        q: state.assetSearch.trim(),
        status: state.assetFilter === "all" ? "" : state.assetFilter,
        page: state.assetPage,
        pageSize: state.assetPageSize,
      });
      state.assetPageData = Array.isArray(pageData)
        ? { items: pageData, total: pageData.length, page: 1, pageSize: pageData.length || state.assetPageSize }
        : pageData;
      dataChanged = dataChanged || !sameJson(previousAssetPageData, state.assetPageData);
    }
    state.catalog = catalog;
    state.lerobotPolicies = lerobotPolicies;
    state.modelAssets = modelAssets;
    state.system = { storage, resources };
    if (state.currentUser.role === "admin") {
      const previousRequests = state.registrationRequests;
      const previousUsers = state.users;
      const previousSessions = state.sessions;
      [state.registrationRequests, state.users, state.sessions] = await Promise.all([
        api.getRegistrationRequests(),
        api.getUsers(),
        api.getSessions(),
      ]);
      dataChanged = dataChanged
        || !sameJson(previousRequests, state.registrationRequests)
        || !sameJson(previousUsers, state.users)
        || !sameJson(previousSessions, state.sessions);
    } else {
      state.registrationRequests = [];
      state.users = [];
      state.sessions = [];
    }
    state.apiOnline = true;
    const nextCaptureJob = jobs.find((job) => job.id === state.captureJobId) || null;
    const captureJobChanged = !sameJson(previousCaptureJob, nextCaptureJob);
    if (state.selectedStationId && !state.stations.some((station) => station.id === state.selectedStationId)) {
      state.selectedStationId = "";
      sessionStorage.removeItem("htstation.station");
    }
    // 轮询期间不要重绘正在编辑的表单，否则会丢失用户名、工位和任务草稿。
    // 没有数据变化时不重绘；用户选中文字、复制或编辑表单时绝不替换 DOM。
    if ((dataChanged || forceRender) && (state.currentView !== "capture" || captureJobChanged) && state.currentView !== "trajectory" && !isModalOpen() && !isUserContextMenuOpen() && !hasFocusedForm() && !hasActiveTextSelection()) renderAndBind();
    return { ok: true, changed: dataChanged };
  } catch (error) {
    state.apiOnline = false;
    if (error instanceof ApiError && error.code === "AUTH_REQUIRED") {
      state.currentUser = null;
      state.currentSession = null;
      state.boundStationId = "";
      state.selectedStationId = "";
      sessionStorage.removeItem("htstation.auth");
      sessionStorage.removeItem("htstation.user");
      sessionStorage.removeItem("htstation.station");
      renderAndBind();
      if (!silent) showToast("登录会话已失效，请重新登录");
      return { ok: false, skipped: "auth" };
    }
    if (!silent && !(error instanceof ApiError && error.code === "STATION_NOT_FOUND")) {
      showToast(`服务端暂不可用，列表保持为空：${error.message}`);
    }
    return { ok: false, error };
  }
};

const openTaskForm = () => {
  if (!state.selectedStationId) {
    if (state.currentUser?.role === "admin") openModal("station-modal");
    showToast(state.currentUser?.role === "operator" ? "当前操作员尚未绑定工位" : "请先选择执行工位");
    return;
  }
  openModal("task-modal");
};

const bindInteractions = () => {
  bindUserContextMenu();
  document.querySelectorAll("[data-training-new]").forEach((button) => button.addEventListener("click", () => {
    state.trainingMode = "new";
    state.trainingStep = 1;
    state.trainingPreflight = null;
    state.trainingSubmitting = false;
    state.trainingOperation = null;
    window.history.replaceState(null, "", "#training/new");
    renderAndBind();
  }));
  document.querySelectorAll("[data-training-back]").forEach((button) => button.addEventListener("click", () => {
    state.trainingMode = "list";
    state.trainingJobId = "";
    state.trainingEvents = [];
    state.trainingOperation = null;
    window.history.replaceState(null, "", "#training");
    renderAndBind();
  }));
  document.querySelectorAll("[data-training-detail]").forEach((button) => button.addEventListener("click", async () => {
    state.trainingMode = "detail";
    state.trainingJobId = button.dataset.trainingDetail || "";
    state.trainingEvents = [];
    window.history.replaceState(null, "", `#training/detail/${encodeURIComponent(state.trainingJobId)}`);
    renderAndBind();
    try {
      state.trainingEvents = await api.getTrainingEvents(state.trainingJobId);
      if (state.currentView === "training" && state.trainingMode === "detail") renderAndBind();
    } catch (error) {
      showToast(`读取训练日志失败：${error.message}`);
    }
  }));
  document.querySelectorAll("[data-training-refresh]").forEach((button) => button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await refreshData({ silent: true, forceRender: true });
      if (state.trainingMode === "detail" && state.trainingJobId) state.trainingEvents = await api.getTrainingEvents(state.trainingJobId);
      renderAndBind();
    } finally {
      button.disabled = false;
    }
  }));
  document.querySelectorAll("[data-training-stop]").forEach((button) => button.addEventListener("click", async () => {
    const jobId = button.dataset.trainingStop;
    if (!jobId || !window.confirm("确认停止这个训练任务？")) return;
    button.disabled = true;
    try {
      const stopped = await api.stopJob(jobId);
      const finished = ["completed", "failed", "cancelled"].includes(stopped.status)
        ? stopped
        : await waitForJobTerminal(jobId);
      if (finished.status !== "cancelled") throw new Error(`训练未停止，当前状态：${trainingStatusLabel(finished.status)}`);
      state.trainingMode = "list";
      state.trainingJobId = "";
      state.trainingEvents = [];
      state.trainingOperation = null;
      window.history.replaceState(null, "", "#training");
      await refreshData({ silent: true, forceRender: true });
      showToast("训练已停止，已返回训练记录");
    } catch (error) {
      showToast(`停止训练失败：${error.message}`);
      button.disabled = false;
    }
  }));
  document.querySelectorAll("[data-training-delete]").forEach((button) => button.addEventListener("click", async () => {
    const jobId = button.dataset.trainingDelete;
    if (!jobId || !window.confirm("确认删除这条训练记录及其训练输出？文件会先移入回收目录。")) return;
    button.disabled = true;
    try {
      await api.deleteTraining(jobId);
      await refreshData({ silent: true, forceRender: true });
      showToast("训练记录已删除，训练输出已移入回收目录");
    } catch (error) {
      showToast(`删除训练记录失败：${error.message}`);
      button.disabled = false;
    }
  }));
  document.querySelectorAll("[data-model-delete]").forEach((button) => button.addEventListener("click", async () => {
    const modelId = button.dataset.modelDelete;
    if (!modelId || !window.confirm("确认删除这个模型资产？权重目录会先移入回收目录。")) return;
    button.disabled = true;
    try {
      await api.deleteModel(modelId);
      await refreshData({ silent: true, forceRender: true });
      showToast("模型资产已删除，权重目录已移入回收目录");
    } catch (error) {
      showToast(`删除模型资产失败：${error.message}`);
      button.disabled = false;
    }
  }));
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

  document.querySelector("#training-config-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const data = new FormData(form);
    state.trainingDraft = { ...state.trainingDraft, name: String(data.get("name") || "").trim(), taskDescription: String(data.get("taskDescription") || "").trim(), datasetId: String(data.get("datasetId") || ""), strategy: String(data.get("strategy") || "act") };
    state.trainingPreflight = null;
    state.trainingStep = 2;
    renderAndBind();
  });
  document.querySelectorAll("#training-config-form select[name=datasetId], #training-config-form select[name=strategy]").forEach((select) => select.addEventListener("change", (event) => {
    const form = event.currentTarget.closest("form");
    const data = new FormData(form);
    state.trainingDraft = {
      ...state.trainingDraft,
      name: String(data.get("name") || "").trim(),
      datasetId: String(data.get("datasetId") || ""),
      strategy: String(data.get("strategy") || "act"),
    };
    state.trainingPreflight = null;
    renderAndBind();
  }));
  document.querySelector("#training-params-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const data = new FormData(form);
    state.trainingDraft = { ...state.trainingDraft, params: { batchSize: Number(data.get("batchSize")), steps: Number(data.get("steps")), learningRate: String(data.get("learningRate") || "1e-4").trim(), logFreq: Number(data.get("logFreq")) } };
    state.trainingPreflight = null;
    state.trainingStep = 3;
    renderAndBind();
  });
  document.querySelectorAll("[data-training-step-back]").forEach((button) => button.addEventListener("click", () => {
    state.trainingStep = Math.max(1, state.trainingStep - 1);
    renderAndBind();
  }));
  document.querySelector("[data-training-check]")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    const dataset = state.datasets.find((item) => item.id === state.trainingDraft.datasetId);
    if (!dataset) {
      showToast("请先选择数据集");
      return;
    }
    button.disabled = true;
    state.trainingPreflight = { status: "checking", message: "正在检查数据字段和文件…" };
    renderAndBind();
    try {
      const convertedPolicy = dataset.conversionPolicy || dataset.strategy || dataset.manifest?.conversion?.strategy || null;
      state.trainingPreflight = isConvertedDatasetForTraining(dataset) && convertedPolicy && convertedPolicy !== state.trainingDraft.strategy
        ? { status: "unsupported", message: `当前数据集已转换为 ${convertedPolicy}，不能直接用于 ${state.trainingDraft.strategy} 训练`, missing: ["匹配的转换策略"] }
        : await api.inspectDatasetForPolicy(dataset.id, state.trainingDraft.strategy);
    } catch (error) {
      state.trainingPreflight = { status: "unsupported", message: `检查失败：${error.message}`, missing: [] };
    }
    renderAndBind();
  });
  document.querySelector("[data-training-submit]")?.addEventListener("click", async () => {
    const dataset = state.datasets.find((item) => item.id === state.trainingDraft.datasetId);
    if (!dataset || state.trainingPreflight?.status !== "compatible") return;
    state.trainingSubmitting = true;
    state.trainingPreflight = { ...state.trainingPreflight, message: isConvertedDatasetForTraining(dataset) ? "正在登记训练任务…" : "正在转换并登记独立训练数据…" };
    state.trainingOperation = isConvertedDatasetForTraining(dataset)
      ? { phase: "training", status: "queued", message: "数据已满足策略要求，正在登记训练任务…" }
      : { phase: "conversion", status: "running", message: "正在创建独立 LeRobot 训练数据…" };
    renderAndBind();
    try {
      let trainingDatasetId = dataset.id;
      if (!isConvertedDatasetForTraining(dataset)) {
        const conversion = await api.createDatasetConversion(dataset.id, { strategy: state.trainingDraft.strategy });
        state.trainingOperation = { phase: "conversion", status: "running", jobId: conversion.id, message: "数据转换进行中：正在生成独立 LeRobot v3 数据…" };
        renderAndBind();
        const finished = await waitForJobTerminal(conversion.id);
        if (finished.status !== "completed" || !finished.datasetId) throw new Error(finished.error?.message || "数据转换未完成");
        trainingDatasetId = finished.datasetId;
        state.trainingOperation = { phase: "training", status: "queued", message: "数据转换已完成，正在登记训练任务…" };
        state.trainingPreflight = { ...state.trainingPreflight, message: "数据转换已完成，正在登记训练任务…" };
        renderAndBind();
      }
      const training = await api.createTraining({ name: state.trainingDraft.name, taskDescription: state.trainingDraft.taskDescription, datasetId: trainingDatasetId, strategy: state.trainingDraft.strategy, params: state.trainingDraft.params });
      state.trainingOperation = { phase: "training", status: "queued", jobId: training.id, message: "训练任务已创建，等待 LeRobot 训练执行器…" };
      state.trainingJobId = training.id;
      state.trainingMode = "detail";
      state.trainingEvents = await api.getTrainingEvents(training.id);
      window.history.replaceState(null, "", `#training/detail/${encodeURIComponent(training.id)}`);
      await refreshData({ silent: true, forceRender: true });
      showToast(`训练任务 ${training.id} 已创建`);
    } catch (error) {
      state.trainingSubmitting = false;
      state.trainingOperation = { ...(state.trainingOperation || {}), status: "failed", message: error.message || "处理失败" };
      showToast(`创建训练失败：${error.message}`);
      renderAndBind();
    }
  });
  document.querySelectorAll("[data-auth-mode]").forEach((button) => {
    button.addEventListener("click", () => {
      state.authMode = button.dataset.authMode || "login";
      renderAndBind();
    });
  });

  const loginForm = document.querySelector("#login-form");
  loginForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const formData = new FormData(loginForm);
    const submitButton = loginForm.querySelector("button[type=submit]");
    submitButton.disabled = true;
    try {
      const session = await api.login(String(formData.get("username") || ""), String(formData.get("password") || ""));
      applySession(session);
      sessionStorage.setItem("htstation.auth", "true");
      sessionStorage.setItem("htstation.user", session.user.username);
      renderAndBind();
      await refreshData({ silent: true });
      let matchedSession = null;
      try {
        matchedSession = await bindLocalAgentToSession();
        if (matchedSession) {
          renderAndBind();
          await refreshData({ silent: true });
        }
      } catch (error) {
        // 请求超时不等于服务端绑定失败，先同步一次权威会话状态。
        try {
          const recoveredSession = await api.getCurrentUser();
          applySession(recoveredSession);
          if (recoveredSession.user.currentStationId) matchedSession = recoveredSession;
          renderAndBind();
        } catch { /* 身份失败仍由服务端权限校验保护。 */ }
        if (!matchedSession) showToast(`工位绑定失败：${error.message || "本机 Agent 未返回绑定结果"}。请检查本机 Agent 后刷新页面。`);
      }
      showToast(matchedSession?.user?.currentStationId
        ? `${matchedSession.user.displayName} 登录成功，已自动进入工位 ${matchedSession.user.currentStationId}`
        : `${session.user.displayName} 登录成功`);
    } catch (error) {
      showToast(`登录失败：${error.message}`);
      submitButton.disabled = false;
    }
  });

  const registerForm = document.querySelector("#register-form");
  const showRegistrationFeedback = (message, tone = "error") => {
    const feedback = document.querySelector("#registration-feedback");
    if (!feedback) return;
    feedback.textContent = message;
    feedback.className = `registration-feedback ${tone}`;
  };
  registerForm?.addEventListener("invalid", (event) => {
    const label = event.target.closest("label")?.querySelector(":scope > span")?.textContent || "注册信息";
    showRegistrationFeedback(`请检查“${label}”：${event.target.validationMessage}`);
  }, true);
  registerForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const formData = new FormData(registerForm);
    const submitButton = registerForm.querySelector("button[type=submit]");
    submitButton.disabled = true;
    submitButton.textContent = "正在提交注册申请…";
    showRegistrationFeedback("正在连接身份服务，请稍候…", "pending");
    try {
      state.registrationResult = await api.register({
        username: String(formData.get("username") || ""),
        displayName: String(formData.get("displayName") || ""),
        password: String(formData.get("password") || ""),
        confirmPassword: String(formData.get("confirmPassword") || ""),
        employeeId: String(formData.get("employeeId") || "") || null,
      });
      registerForm.reset();
      renderAndBind();
      showToast(`注册申请已提交：${state.registrationResult.requestId}`);
    } catch (error) {
      showRegistrationFeedback(`注册失败：${error.message}`);
      showToast(`注册失败：${error.message}`);
      submitButton.disabled = false;
      submitButton.innerHTML = `提交注册申请${icon("chevron")}`;
    }
  });

  document.querySelector("#account-button")?.addEventListener("click", () => openModal("account-modal"));
  document.querySelector("#logout-button")?.addEventListener("click", () => void logoutCurrentUser());

  document.querySelectorAll("#station-switch, #open-stations").forEach((button) => {
    button.addEventListener("click", () => {
      if (state.currentUser?.role !== "admin") {
        showToast(`普通操作员使用绑定工位 ${state.boundStationId || "未绑定"}`);
        return;
      }
      openModal("station-modal");
    });
  });

  document.querySelectorAll("[data-select-station]").forEach((button) => {
    button.addEventListener("click", () => {
      if (state.currentUser?.role !== "admin") {
        showToast(`普通操作员不能切换工位，当前绑定 ${state.boundStationId || "未绑定"}`);
        return;
      }
      state.selectedStationId = button.dataset.selectStation;
      sessionStorage.setItem("htstation.station", state.selectedStationId);
      const selectedStation = state.stations.find((station) => station.id === state.selectedStationId);
      const isBusy = stationStatus(selectedStation) === "busy";
      renderAndBind();
      showToast(isBusy
        ? `已进入 ${selectedStation.name}，该工位当前为监控模式`
        : stationStatus(selectedStation) === "offline"
          ? `已选择 ${selectedStation.name}，但该工位当前离线`
        : `已切换至 ${selectedStation.name}`);
    });
  });

  document.querySelectorAll("[data-station-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      state.stationDetailId = button.dataset.stationDetail;
      if (state.currentUser?.role === "admin") {
        sessionStorage.setItem("htstation.station", state.stationDetailId);
        state.selectedStationId = state.stationDetailId;
      }
      renderAndBind();
    });
  });

  document.querySelector("#refresh-stations")?.addEventListener("click", async (event) => {
    event.currentTarget.disabled = true;
    await refreshData({ silent: true });
    showToast("工位状态已刷新");
  });

  document.querySelector("#scan-hardware")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await api.scanHardware(button.dataset.stationId);
      await refreshData({ silent: true });
      showToast("硬件识别任务已提交");
    } catch (error) {
      showToast(`提交硬件识别失败：${error.message}`);
    } finally {
      button.disabled = false;
    }
  });

  document.querySelector("#refresh-overview")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await refreshData({ forceRender: true });
      if (result?.ok) showToast("总览数据已刷新");
    } finally {
      button.disabled = false;
    }
  });

  document.querySelectorAll("[data-overview-route]").forEach((element) => {
    element.addEventListener("click", () => {
      const view = element.dataset.overviewRoute;
      if (!["overview", "collection", "stations", "datasets"].includes(view)) return;
      state.currentView = view;
      window.history.replaceState(null, "", `#${view}`);
      renderAndBind();
    });
    if (element.matches(".overview-metric-card")) {
      element.setAttribute("role", "button");
      element.setAttribute("tabindex", "0");
      element.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          element.click();
        }
      });
    }
  });
  document.querySelector("#refresh-accounts")?.addEventListener("click", async (event) => {
    event.currentTarget.disabled = true;
    await refreshData({ silent: true });
    showToast("账户数据已刷新");
  });

  document.querySelector("#save-catalog")?.addEventListener("click", async () => {
    const form = document.querySelector("#catalog-form");
    if (!form?.reportValidity()) return;
    const methods = [...form.querySelectorAll("[data-method-id]")].map((input) => ({
      id: input.dataset.methodId,
      label: input.value.trim(),
      requiresAgent: input.dataset.methodId === "agent",
    }));
    const tasks = [...form.querySelectorAll("[data-task-index]")].map((row) => ({
      taskName: row.querySelector("[data-task-name]").value.trim(),
      label: row.querySelector("[data-task-label]").value.trim(),
      configs: row.querySelector("[data-task-configs]").value.split(",").map((item) => item.trim()).filter(Boolean),
    }));
    try {
      state.catalog = await api.updateCatalog({ ...state.catalog, collection: { ...state.catalog.collection, methods, tasks } });
      renderAndBind();
      showToast("采集配置已保存");
    } catch (error) {
      showToast(`保存采集配置失败：${error.message}`);
    }
  });

  document.querySelector("#add-catalog-task")?.addEventListener("click", () => {
    const container = document.querySelector("#catalog-tasks");
    if (!container) return;
    const index = container.querySelectorAll("[data-task-index]").length;
    const row = document.createElement("div");
    row.className = "catalog-task-row";
    row.dataset.taskIndex = index;
    row.innerHTML = `<label><span>场景标识</span><input data-task-name required /></label><label><span>场景名称</span><input data-task-label required /></label><label><span>任务配置（逗号分隔）</span><input data-task-configs required /></label><button type="button" class="danger-button" data-remove-catalog-task>删除</button>`;
    container.append(row);
    row.querySelector("[data-task-name]")?.focus();
  });

  document.querySelectorAll("[data-remove-catalog-task]").forEach((button) => {
    button.addEventListener("click", (event) => {
      const rows = document.querySelectorAll("[data-task-index]");
      if (rows.length <= 1) {
        showToast("至少保留一个仿真场景");
        return;
      }
      event.currentTarget.closest("[data-task-index]")?.remove();
    });
  });

  document.querySelectorAll("[data-delete-station]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      const stationId = event.currentTarget.dataset.deleteStation;
      if (!window.confirm(`确认删除工位 ${stationId}？有历史任务或数据的工位会被安全停用。`)) return;
      event.currentTarget.disabled = true;
      try {
        const result = await api.deleteStation(stationId);
        if (state.selectedStationId === stationId) {
          state.selectedStationId = "";
          sessionStorage.removeItem("htstation.station");
        }
        if (state.stationDetailId === stationId) state.stationDetailId = "";
        await refreshData({ silent: true });
        renderAndBind();
        showToast(result.mode === "disabled" ? `${stationId} 已停用并保留历史数据` : `${stationId} 已删除`);
      } catch (error) {
        showToast(`删除工位失败：${error.message}`);
        event.currentTarget.disabled = false;
      }
    });
  });

  document.querySelectorAll("[data-rename-station]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      const stationId = event.currentTarget.dataset.renameStation;
      const station = state.stations.find((item) => item.id === stationId);
      if (!station) return;
      const name = window.prompt(`请输入工位 ${stationId} 的新名称`, station.name)?.trim();
      if (!name || name === station.name) return;
      event.currentTarget.disabled = true;
      try {
        await api.renameStation(stationId, name);
        await refreshData({ silent: true });
        renderAndBind();
        showToast(`工位 ${stationId} 已重命名`);
      } catch (error) {
        showToast(`重命名工位失败：${error.message}`);
        event.currentTarget.disabled = false;
      }
    });
  });

  document.querySelectorAll("[data-delete-dataset]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      const datasetId = event.currentTarget.dataset.deleteDataset;
      if (!window.confirm(`确认删除数据集 ${datasetId}？数据集文件和轨迹元数据会一起删除。`)) return;
      event.currentTarget.disabled = true;
      try {
        await api.deleteDataset(datasetId);
        if (state.assetDetailId === datasetId) {
          state.assetDetailId = "";
          state.assetFiles = [];
        }
        await refreshData({ silent: true });
        renderAndBind();
        showToast(`数据集 ${datasetId} 已删除`);
      } catch (error) {
        showToast(`删除数据集失败：${error.message}`);
        event.currentTarget.disabled = false;
      }
    });
  });

  document.querySelectorAll("[data-rename-dataset]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      const datasetId = event.currentTarget.dataset.renameDataset;
      const dataset = state.datasets.find((item) => item.id === datasetId);
      if (!dataset) return;
      const name = window.prompt(`请输入数据集 ${datasetId} 的新名称`, dataset.name || dataset.taskName || datasetId)?.trim();
      if (!name || name === dataset.name) return;
      event.currentTarget.disabled = true;
      try {
        await api.renameDataset(datasetId, name);
        await refreshData({ silent: true, forceRender: true });
        showToast(`数据集 ${datasetId} 已重命名`);
      } catch (error) {
        showToast(`重命名数据集失败：${error.message}`);
        event.currentTarget.disabled = false;
      }
    });
  });

  document.querySelectorAll("[data-review]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      const row = event.currentTarget.closest("[data-request-id]");
      if (!row) return;
      const decision = event.currentTarget.dataset.review;
      const role = row.querySelector("[data-review-role]")?.value || "viewer";
      event.currentTarget.disabled = true;
      try {
        await api.reviewRegistration(row.dataset.requestId, {
          decision,
          role,
          rejectionReason: decision === "reject" ? "管理员审核未通过" : null,
        });
        await refreshData({ silent: true });
        showToast(decision === "approve" ? "注册申请已通过" : "注册申请已拒绝");
      } catch (error) {
        showToast(`处理注册申请失败：${error.message}`);
        event.currentTarget.disabled = false;
      }
    });
  });

  document.querySelectorAll("[data-user-status]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      const target = event.currentTarget;
      target.disabled = true;
      try {
        await api.setUserStatus(target.dataset.userStatus, target.dataset.status);
        await refreshData({ silent: true });
        showToast("用户状态已更新");
      } catch (error) {
        showToast(`更新用户状态失败：${error.message}`);
        target.disabled = false;
      }
    });
  });

  document.querySelectorAll("[data-asset-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      state.assetDetailId = button.dataset.assetDetail || "";
      state.assetFiles = [];
      state.assetEpisodes = null;
      sessionStorage.setItem("htstation.asset", state.assetDetailId);
      renderAndBind();
      void Promise.all([
        api.getDatasetFiles(state.assetDetailId, { page: 1, pageSize: 50 }),
        api.getEpisodes({ datasetId: state.assetDetailId, page: 1, pageSize: 20 }),
      ]).then(([files, episodePage]) => {
        if (state.assetDetailId !== button.dataset.assetDetail) return;
        state.assetFiles = Array.isArray(files) ? files : (files?.items || []);
        state.assetEpisodes = { datasetId: state.assetDetailId, items: Array.isArray(episodePage) ? episodePage : (episodePage?.items || []), total: episodePage?.total ?? 0 };
        renderAndBind();
      }).catch(() => {});
    });
  });

  document.querySelectorAll("[data-open-conversion]").forEach((button) => {
    button.addEventListener("click", () => {
      const form = document.querySelector("#conversion-form");
      if (!form) return;
      state.conversionDatasetId = button.dataset.openConversion || "";
      form.dataset.datasetId = state.conversionDatasetId;
      form.elements.datasetId.value = state.conversionDatasetId;
      form.elements.strategy.selectedIndex = 0;
      form.elements.fps.value = "";
      form.querySelector("[data-conversion-preflight]").textContent = "选择策略后点击检查。";
      form.querySelector("[data-conversion-check]").disabled = false;
      form.querySelector("button[type=submit]").disabled = true;
      openModal("conversion-modal");
    });
  });

  const runConversionPreflight = async (form, trigger = null) => {
    const datasetId = form?.elements.datasetId.value;
    const strategy = form?.elements.strategy.value;
    const fps = form?.elements.fps?.value || "";
    const output = form?.querySelector("[data-conversion-preflight]");
    if (!datasetId || !strategy || !output) return;
    if (trigger) trigger.disabled = true;
    form.querySelector("button[type=submit]").disabled = true;
    output.textContent = "正在检查数据字段和文件…";
    try {
      const result = await api.inspectDatasetForPolicy(datasetId, strategy, { fps });
      if (result.status === "compatible") {
        const source = result.sourceType === "robotwin-hdf5" ? "RoboTwin HDF5 → LeRobot v3" : "LeRobot v3 独立产物";
        output.innerHTML = `<strong class="status-chip ok">可以转换</strong><span>${escapeHtml(result.message)}</span><small>来源：${escapeHtml(source)}；Episode ${escapeHtml(String(result.episodeCount || 0))}；动作维度 ${escapeHtml(String(result.detectedInfo?.actionDimension || "--"))}</small>${result.warnings?.length ? `<small>${escapeHtml(result.warnings.join("；"))}</small>` : ""}`;
        form.querySelector("button[type=submit]").disabled = false;
      } else {
        output.innerHTML = `<strong class="status-chip warn">暂不支持</strong><span>${escapeHtml(result.message || "当前数据不满足策略要求")}</span><small>${escapeHtml(result.sourceType === "robotwin-hdf5" ? "检查项：" : "缺少：")}${escapeHtml((result.missing || []).join("、") || "源数据存储或格式不支持")}</small>`;
      }
    } catch (error) {
      output.textContent = `检查失败：${error.message}`;
      form.querySelector("button[type=submit]").disabled = true;
    } finally {
      if (trigger) trigger.disabled = false;
    }
  };

  document.querySelector("[data-conversion-check]")?.addEventListener("click", async (event) => {
    await runConversionPreflight(event.currentTarget.closest("form"), event.currentTarget);
  });
  document.querySelector("#conversion-form select[name=strategy]")?.addEventListener("change", async (event) => {
    const form = event.currentTarget.closest("form");
    form.querySelector("[data-conversion-preflight]").textContent = "策略已切换，正在重新检查…";
    await runConversionPreflight(form, form.querySelector("[data-conversion-check]"));
  });
  document.querySelector("#conversion-form input[name=fps]")?.addEventListener("change", async (event) => {
    const form = event.currentTarget.closest("form");
    await runConversionPreflight(form, form.querySelector("[data-conversion-check]"));
  });

  document.querySelector("#conversion-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const datasetId = form.elements.datasetId.value;
    const strategy = form.elements.strategy.value;
    const fps = form.elements.fps?.value || "";
    const submit = form.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      const job = await api.createDatasetConversion(datasetId, { strategy, ...(fps ? { fps: Number(fps) } : {}) });
      closeModal("conversion-modal");
      await refreshData({ silent: true });
      showToast(`已创建转换任务 ${job.id}，产物将独立保存`);
    } catch (error) {
      showToast(`数据转换失败：${error.message}`);
      submit.disabled = false;
    }
  });

  document.querySelectorAll("[data-asset-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      state.assetFilter = button.dataset.assetFilter || "all";
      state.assetPage = 1;
      renderAndBind();
      void refreshData({ silent: true });
    });
  });

  document.querySelector("#asset-search")?.addEventListener("input", (event) => {
    state.assetSearch = event.currentTarget.value;
    state.assetPage = 1;
    renderAndBind();
    const input = document.querySelector("#asset-search");
    input?.focus();
    input?.setSelectionRange(state.assetSearch.length, state.assetSearch.length);
    void refreshData({ silent: true });
  });

  document.querySelectorAll("[data-asset-page]").forEach((button) => {
    button.addEventListener("click", () => {
      const totalPages = Math.ceil(state.assetPageData.total / state.assetPageData.pageSize);
      state.assetPage = button.dataset.assetPage === "next"
        ? Math.min(totalPages, state.assetPage + 1)
        : Math.max(1, state.assetPage - 1);
      renderAndBind();
      void refreshData({ silent: true });
    });
  });

  document.querySelector("#refresh-assets")?.addEventListener("click", async (event) => {
    event.currentTarget.disabled = true;
    await refreshData({ silent: true });
    showToast("数据资产已刷新");
  });

  document.querySelector("#upload-dataset")?.addEventListener("click", () => document.querySelector("#dataset-upload-input")?.click());
  document.querySelectorAll("[data-pause-upload]").forEach((button) => {
    button.addEventListener("click", () => {
      const clientKey = button.dataset.pauseUpload;
      if (activeBrowserUpload?.clientKey === clientKey) {
        activeBrowserUpload.controller.abort();
        showToast("上传已暂停");
      }
    });
  });
  document.querySelectorAll("[data-cancel-upload]").forEach((button) => {
    button.addEventListener("click", async () => {
      const clientKey = button.dataset.cancelUpload;
      const session = state.pendingUploads.find((item) => item.clientKey === clientKey)
        || (activeBrowserUpload?.clientKey === clientKey ? activeBrowserUpload.session : null)
        || (state.assetUploadProgress?.clientKey === clientKey ? state.assetUploadProgress : null);
      if (!session) return;
      if (!window.confirm("取消后将删除已上传的临时数据，且无法继续恢复，确定取消吗？")) return;
      if (activeBrowserUpload?.clientKey === clientKey) activeBrowserUpload.controller.abort();
      try {
        if (session.uploadId) await api.deleteUpload(session.uploadId);
        removeBrowserUploadSession(clientKey);
        if (activeBrowserUpload?.clientKey === clientKey) activeBrowserUpload = null;
        state.assetUploadProgress = null;
        syncPendingBrowserUploads();
        renderAndBind();
        showToast("上传已取消，临时数据已清理");
      } catch (error) {
        showToast(`取消上传失败：${error.message}`);
      }
    });
  });
  document.querySelectorAll("[data-resume-upload]").forEach((button) => {
    button.addEventListener("click", () => {
      const clientKey = button.dataset.resumeUpload;
      const session = state.pendingUploads.find((item) => item.clientKey === clientKey);
      if (!session) {
        syncPendingBrowserUploads();
        renderAndBind();
        return;
      }
      if (activeBrowserUpload?.clientKey === clientKey && activeBrowserUpload.selection) {
        void runBrowserUpload(activeBrowserUpload.selection, session);
        return;
      }
      browserUploadResumeTarget = clientKey;
      document.querySelector("#dataset-upload-input")?.click();
    });
  });
  document.querySelector("#dataset-upload-input")?.addEventListener("change", async (event) => {
    const input = event.currentTarget;
    if (!input.files?.length) return;
    const resumeTarget = browserUploadResumeTarget;
    browserUploadResumeTarget = null;
    try {
      const selection = browserFileSelection(input.files);
      const session = resumeTarget ? state.pendingUploads.find((item) => item.clientKey === resumeTarget) || null : null;
      if (resumeTarget && !session) throw new Error("未找到对应的未完成上传记录，请重新选择目录开始上传");
      await runBrowserUpload(selection, session);
    } catch (error) {
      showToast(`数据集上传失败：${error.message}`);
    }
    input.value = "";
  });

  document.querySelectorAll("[data-close]").forEach((button) => {
    button.addEventListener("click", () => closeModal(button.dataset.close));
  });

  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (event) => {
      if (["task-modal", "lerobot-task-modal"].includes(backdrop.id)) return;
      if (event.target === backdrop) closeModal(backdrop.id);
    });
  });

  document.querySelector("#create-task")?.addEventListener("click", openTaskForm);
  const openLerobotModal = (mode) => {
    state.lerobotMode = mode;
    const modal = document.querySelector("#lerobot-task-modal");
    const title = modal?.querySelector("h2");
    const description = modal?.querySelector("header p");
    if (title) title.textContent = mode === "teleoperation" ? "新建主从摇操采集" : "新建单臂手动示教";
    if (description) description.textContent = mode === "teleoperation"
      ? "连接 Panthera Leader、Follower 和采集相机，进入主从摇操状态。"
      : "连接 Panthera Follower 和采集相机，进入等待开始状态。";
    openModal("lerobot-task-modal");
  };
  document.querySelector("#create-lerobot-task")?.addEventListener("click", () => openLerobotModal("manual_teaching"));
  document.querySelector("#create-lerobot-teleop-task")?.addEventListener("click", () => openLerobotModal("teleoperation"));
  document.querySelectorAll("[data-open-task]").forEach((button) => button.addEventListener("click", openTaskForm));

  const robotwinSceneSelect = document.querySelector("[data-robotwin-scene]");
  const robotwinConfigSelect = document.querySelector("[data-robotwin-task-config]");
  const robotwinTaskSearch = document.querySelector("[data-robotwin-task-search]");
  const renderRobotwinSceneOptions = (query = "") => {
    if (!robotwinSceneSelect) return;
    const normalizedQuery = query.trim().toLowerCase();
    const tasks = (state.catalog.collection?.tasks || []).filter((task) => `${task.taskName} ${robotwinTaskLabel(task)}`.toLowerCase().includes(normalizedQuery));
    const previous = robotwinSceneSelect.value;
    robotwinSceneSelect.innerHTML = tasks.map((task) => `<option value="${escapeHtml(task.taskName)}">${escapeHtml(robotwinTaskLabel(task))}</option>`).join("");
    if (tasks.some((task) => task.taskName === previous)) robotwinSceneSelect.value = previous;
    refreshRobotwinConfigs();
  };
  const refreshRobotwinConfigs = () => {
    if (!robotwinSceneSelect || !robotwinConfigSelect) return;
    const task = (state.catalog.collection?.tasks || []).find((item) => item.taskName === robotwinSceneSelect.value);
    robotwinConfigSelect.innerHTML = (task?.configs || []).map((config) => `<option value="${escapeHtml(config)}">${escapeHtml(config)}</option>`).join("");
  };
  robotwinSceneSelect?.addEventListener("change", refreshRobotwinConfigs);
  robotwinTaskSearch?.addEventListener("input", (event) => renderRobotwinSceneOptions(event.currentTarget.value));

  document.querySelector("#task-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const stationId = String(formData.get("station"));
    const occupiedTask = state.jobs.find((task) => task.stationId === stationId && activeJobStatuses.has(task.status));

    if (occupiedTask) {
      showToast(`${stationId} 正在执行 ${occupiedTask.id}，请更换工位`);
      form.elements.station.focus();
      return;
    }

    const submitButton = form.querySelector("button[type=submit]");
    submitButton.disabled = true;
    try {
      const numberField = (name) => {
        const value = Number(formData.get(name));
        if (!Number.isFinite(value)) throw new Error(`${name} 必须是有限数字`);
        return value;
      };
      const booleanField = (name) => form.elements[name]?.checked === true;
      const structuredOverrides = {
        render_freq: numberField("renderFreq"),
        save_freq: numberField("saveFreq"),
        use_seed: booleanField("useSeed"),
        clear_cache_freq: numberField("clearCacheFreq"),
        language_num: numberField("languageNum"),
        domain_randomization: {
          random_background: booleanField("randomBackground"),
          cluttered_table: booleanField("clutteredTable"),
          clean_background_rate: numberField("cleanBackgroundRate"),
          random_head_camera_dis: numberField("randomHeadCameraDis"),
          random_table_height: numberField("randomTableHeight"),
          random_light: booleanField("randomLight"),
          crazy_random_light_rate: numberField("crazyRandomLightRate"),
        },
        camera: {
          head_camera_type: String(formData.get("headCameraType") || "D435"),
          wrist_camera_type: String(formData.get("wristCameraType") || "D405"),
          collect_head_camera: booleanField("collectHeadCamera"),
          collect_wrist_camera: booleanField("collectWristCamera"),
        },
        data_type: {
          rgb: booleanField("rgb"),
          third_view: booleanField("thirdView"),
          depth: booleanField("depth"),
          pointcloud: booleanField("pointcloud"),
          observer: booleanField("observer"),
          endpose: booleanField("endpose"),
          qpos: booleanField("qpos"),
          mesh_segmentation: booleanField("meshSegmentation"),
          actor_segmentation: booleanField("actorSegmentation"),
        },
        pcd_down_sample_num: numberField("pcdDownSampleNum"),
        pcd_crop: booleanField("pcdCrop"),
        eval_video_log: booleanField("evalVideoLog"),
        physics_validation: booleanField("physicsValidation"),
      };
      const advancedText = String(formData.get("advancedOverrides") || "").trim();
      let advancedOverrides = {};
      if (advancedText) {
        try {
          advancedOverrides = JSON.parse(advancedText);
        } catch (error) {
          throw new Error(`高级 JSON 覆盖格式错误：${error.message}`);
        }
        if (!advancedOverrides || typeof advancedOverrides !== "object" || Array.isArray(advancedOverrides)) {
          throw new Error("高级 JSON 覆盖必须是对象");
        }
      }
      const task = await api.createCollection({
        name: String(formData.get("name")),
        stationId,
        spec: {
          taskName: String(formData.get("scene")),
          taskConfig: String(formData.get("taskConfig")),
          gpuId: Number(formData.get("gpuId")),
          episodeCount: Number(formData.get("target")),
          collectionMode: String(formData.get("collectionMode") || "manual"),
          overrides: mergePlainObjects(structuredOverrides, advancedOverrides),
        },
      });
      state.selectedStationId = stationId;
      sessionStorage.setItem("htstation.station", stationId);
      closeModal("task-modal");
      await refreshData({ silent: true });
      showToast(`${task.id} 已提交到 ${stationId}，服务端正在准备 RoboTwin`);
    } catch (error) {
      showToast(error instanceof ApiError && error.code === "STATION_OCCUPIED"
        ? `${stationId} 已被其他任务占用，请更换工位`
        : `启动任务失败：${error.message}`);
    } finally {
      submitButton.disabled = false;
    }
  });

  document.querySelector("#lerobot-task-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const stationId = String(formData.get("station") || "");
    const cameraMapping = {};
    for (let index = 0; index < 8; index += 1) {
      const role = String(formData.get(`cameraView_${index}`) || "");
      const serial = String(formData.get(`cameraDevice_${index}`) || "");
      if (role && serial) {
        if (cameraMapping[role]) {
          showToast("相机视角不能重复，请调整视角配置");
          return;
        }
        cameraMapping[role] = serial;
      }
    }
    const submitButton = form.querySelector("button[type=submit]");
    submitButton.disabled = true;
    try {
      const task = await api.createLerobotCollection({
        name: String(formData.get("name") || ""),
        stationId,
        spec: {
          mode: state.lerobotMode,
          singleTask: String(formData.get("singleTask") || ""),
          episodeCount: Number(formData.get("episodeCount")),
          episodeTimeS: Number(formData.get("episodeTimeS")),
          resetTimeS: Number(formData.get("resetTimeS")),
          fps: Number(formData.get("fps")),
          video: true,
          cameraMapping,
        },
      });
      state.selectedStationId = stationId;
      state.captureJobId = task.id;
      state.currentView = "capture";
      sessionStorage.setItem("htstation.station", stationId);
      closeModal("lerobot-task-modal");
      window.history.replaceState(null, "", `#capture/${encodeURIComponent(task.id)}`);
      await refreshData({ silent: true });
      renderAndBind();
    } catch (error) {
      showToast(`启动 LeRobot 任务失败：${error.message}`);
    } finally {
      submitButton.disabled = false;
    }
  });

  document.querySelectorAll("[data-enter-capture]").forEach((button) => button.addEventListener("click", () => {
    state.captureJobId = button.dataset.enterCapture;
    state.currentView = "capture";
    window.history.replaceState(null, "", `#capture/${encodeURIComponent(state.captureJobId)}`);
    renderAndBind();
  }));

  document.querySelector("[data-capture-back]")?.addEventListener("click", () => {
    state.currentView = "collection";
    window.history.replaceState(null, "", "#collection");
    renderAndBind();
  });

  document.querySelector("[data-camera-tabs]")?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-camera-name]");
    if (!button) return;
    state.captureCamera = button.dataset.cameraName;
    sessionStorage.setItem("htstation.captureCamera", state.captureCamera);
    updateCameraTabs([...document.querySelectorAll("[data-camera-name]")].map((item) => item.dataset.cameraName));
  });
  document.querySelector("[data-reset-robot-view]")?.addEventListener("click", () => captureViewer?.resetView?.());
  document.querySelectorAll("[data-lerobot-control]").forEach((button) => button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await api.controlLerobotJob(state.captureJobId, button.dataset.lerobotControl);
      await refreshData({ silent: true });
    } catch (error) {
      showToast(`控制失败：${error.message}`);
      button.disabled = false;
    }
  }));

  document.querySelectorAll(".danger-button[data-task-id]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      const taskId = event.currentTarget.dataset.taskId;
      event.currentTarget.disabled = true;
      try {
        await api.stopJob(taskId);
        await refreshData({ silent: true });
        showToast(`${taskId} 已请求停止`);
      } catch (error) {
        showToast(`停止任务失败：${error.message}`);
      }
    });
  });

  document.querySelectorAll("[data-preview]").forEach((button) => {
    button.addEventListener("click", () => {
      const trajectory = state.episodes.find((item) => item.id === button.dataset.preview);
      if (!trajectory) return;
      state.previewEpisodeId = trajectory.id;
      document.querySelector("#preview-subtitle").textContent = `${trajectory.id} · ${trajectory.stationId} · RoboTwin`;
      document.querySelector(".preview-frames").textContent = `${trajectory.frames || 0} 帧`;
      document.querySelector(".preview-duration").textContent = formatDuration(trajectory.durationSeconds);
      document.querySelector(".preview-size").textContent = formatBytes(trajectory.sizeBytes);
      document.querySelector(".preview-quality").textContent = trajectory.quality === "passed" ? "通过" : "待检查";
      document.querySelector(".preview-stage")?.classList.remove("playing");
      openModal("preview-modal");
    });
  });

  document.querySelectorAll("[data-trajectory-dataset]").forEach((button) => button.addEventListener("click", () => {
    state.trajectoryDatasetId = button.dataset.trajectoryDataset;
    state.trajectoryId = "";
    state.currentView = "trajectory";
    window.history.replaceState(null, "", `#trajectory/dataset/${encodeURIComponent(state.trajectoryDatasetId)}`);
    renderAndBind();
  }));
  document.querySelectorAll("[data-trajectory]").forEach((button) => button.addEventListener("click", () => {
    state.trajectoryId = button.dataset.trajectory;
    state.trajectoryDatasetId = state.episodes.find((item) => item.id === state.trajectoryId)?.datasetId || state.trajectoryDatasetId;
    state.currentView = "trajectory";
    window.history.replaceState(null, "", `#trajectory/episode/${encodeURIComponent(state.trajectoryId)}`);
    renderAndBind();
  }));
  document.querySelector("[data-trajectory-picker-back]")?.addEventListener("click", () => {
    state.trajectoryDatasetId = "";
    state.trajectoryId = "";
    window.history.replaceState(null, "", "#trajectory");
    renderAndBind();
  });
  document.querySelector("[data-trajectory-back]")?.addEventListener("click", () => {
    const datasetId = state.trajectoryDatasetId || state.episodes.find((item) => item.id === state.trajectoryId)?.datasetId || "";
    state.trajectoryId = "";
    state.trajectoryDatasetId = datasetId;
    state.currentView = "trajectory";
    window.history.replaceState(null, "", datasetId ? `#trajectory/dataset/${encodeURIComponent(datasetId)}` : "#trajectory");
    renderAndBind();
  });
  document.querySelector("[data-inspection-range]")?.addEventListener("input", (event) => updateInspectionFrame(event.currentTarget.value));
  document.querySelector("[data-video-switch]")?.addEventListener("click", () => {
    const episode = state.episodes.find((item) => item.id === state.trajectoryId);
    if (!episode) return;
    const roleLabels = { wrist: "腕部相机", left_wrist: "左腕相机", right_wrist: "右腕相机", top: "顶部相机" };
    const entries = episodeVideoEntries(episode, episodeVideoFiles(episode), Object.entries(state.jobs.find((item) => item.id === episode.jobId)?.spec?.cameraMapping || {}).map(([role, serial]) => ({ role, serial })), roleLabels);
    if (entries.length < 2) return;
    state.trajectoryVideoIndex = (state.trajectoryVideoIndex + 1) % entries.length;
    const selected = entries[state.trajectoryVideoIndex];
    const video = document.querySelector("[data-inspection-video]");
    const label = document.querySelector("[data-inspection-video-label]");
    if (video && selected.file) {
      video.pause();
      setInspectionPlayButton(false);
      video.src = datasetFileUrl(episode.datasetId, selected.file.path);
      video.load();
      updateInspectionFrame(document.querySelector("[data-inspection-range]")?.value || 0);
    }
    if (label) label.textContent = `${selected.label} · ${selected.serial}`;
  });
  document.querySelector("[data-inspection-play]")?.addEventListener("click", () => {
    const video = document.querySelector("[data-inspection-video]");
    if (video) {
      if (!video.paused) {
        video.pause();
        setInspectionPlayButton(false);
        return;
      }
      video.muted = true;
      const episode = state.episodes.find((item) => item.id === state.trajectoryId);
      const frames = Number(episode?.frames) || 0;
      const duration = Number(episode?.durationSeconds) || video.duration || 0;
      if (frames > 1 && duration > 0 && Number.isFinite(video.currentTime)) {
        updateInspectionFrame((video.currentTime / duration) * (frames - 1), { syncVideo: false });
      }
      video.play().then(() => {
        setInspectionPlayButton(true);
      }).catch(() => {
        setInspectionPlayButton(false);
      });
      return;
    }
    if (trajectoryPlayTimer) {
      window.clearInterval(trajectoryPlayTimer);
      trajectoryPlayTimer = null;
      setInspectionPlayButton(false);
      return;
    }
    setInspectionPlayButton(true);
    trajectoryPlayTimer = window.setInterval(() => {
      const range = document.querySelector("[data-inspection-range]");
      const next = Number(range?.value || 0) + 1;
      if (!range || next > Number(range.max || 0)) {
        window.clearInterval(trajectoryPlayTimer);
        trajectoryPlayTimer = null;
        if (range) updateInspectionFrame(Number(range.max || 0), { syncVideo: false });
        setInspectionPlayButton(false);
        return;
      }
      updateInspectionFrame(next);
    }, 1000 / 15);
  });

  document.querySelector(".preview-play")?.addEventListener("click", async () => {
    const stage = document.querySelector(".preview-stage");
    stage.classList.remove("playing");
    void stage.offsetWidth;
    stage.classList.add("playing");
    if (!state.selectedStationId || !state.previewEpisodeId) return;
    try {
      const replay = await api.createReplay({ episodeId: state.previewEpisodeId, stationId: state.selectedStationId, renderFrequency: 5 });
      showToast(`${replay.id} 已启动 SAPIEN 回放`);
    } catch (error) {
      showToast(`启动回放失败：${error.message}`);
    }
  });

  document.querySelector(".search-box input")?.addEventListener("input", (event) => {
    const keyword = event.currentTarget.value.trim().toLowerCase();
    document.querySelectorAll(".trajectory-panel tbody tr").forEach((row) => {
      row.hidden = !row.textContent.toLowerCase().includes(keyword);
    });
  });

  document.querySelectorAll(".sidebar a").forEach((link) => {
    link.addEventListener("click", (event) => {
      const view = link.getAttribute("href")?.replace(/^#/, "");
      if (["overview", "collection", "stations", "datasets", "trajectory", "training", "catalog", "accounts"].includes(view)) {
        event.preventDefault();
        state.currentView = view;
        if (view === "trajectory") {
          state.trajectoryId = "";
          state.trajectoryDatasetId = "";
        }
        if (state.captureJobId && state.jobs.find((job) => job.id === state.captureJobId)?.runtime?.phase === "recording") showToast("当前 Episode 仍在录制，离开页面不会中断采集");
        if (view === "stations" && !state.stationDetailId) {
          state.stationDetailId = state.selectedStationId || state.stations[0]?.id || "";
        }
        window.history.replaceState(null, "", `#${view}`);
        renderAndBind();
        if (view === "datasets") void refreshData({ silent: true });
        return;
      }
      event.preventDefault();
      showToast(`${link.textContent.trim()}将在后续阶段接入`);
    });
  });
};

window.addEventListener("keydown", (event) => {
  const targetTag = event.target?.tagName?.toLowerCase();
  if (state.currentView === "capture" && !["input", "textarea", "select"].includes(targetTag)) {
    const phase = state.jobs.find((job) => job.id === state.captureJobId)?.runtime?.phase;
    const pendingControl = state.jobs.find((job) => job.id === state.captureJobId)?.runtime?.pendingControl;
    const key = event.key.toLowerCase();
    const command = phase === "ready" && [" ", "enter"].includes(key)
      ? "start_episode"
      : phase === "recording" && ["arrowright", "n"].includes(key)
        ? "end_episode"
        : phase === "recording" && ["arrowleft", "r"].includes(key)
          ? "rerecord_episode"
          : ["escape", "q"].includes(key) ? "stop_recording" : null;
    if (command && !pendingControl && !event.repeat) {
      event.preventDefault();
      void api.controlLerobotJob(state.captureJobId, command).then(() => refreshData({ silent: true })).catch((error) => showToast(`快捷键控制失败：${error.message}`));
      return;
    }
  }
  if (event.key !== "Escape") return;
  document.querySelectorAll(".modal-backdrop:not(.hidden)").forEach((modal) => closeModal(modal.id));
});

window.addEventListener("beforeunload", (event) => {
  if (!state.assetUploading) return;
  event.preventDefault();
  event.returnValue = "数据集上传尚未完成，确定要离开吗？";
});

renderAndBind();

const restoreSession = async () => {
  if (!sessionStorage.getItem("htstation.auth")) return;
  try {
    const session = await api.getCurrentUser();
    applySession(session);
    sessionStorage.setItem("htstation.user", session.user.username);
    renderAndBind();
    await refreshData({ silent: true });
    try {
      const matchedSession = await bindLocalAgentToSession();
      if (matchedSession) {
        renderAndBind();
        await refreshData({ silent: true });
      }
    } catch (error) {
      if (!state.boundStationId) showToast(`工位绑定失败：${error.message || "本机 Agent 未返回绑定结果"}。`);
    }
  } catch {
    sessionStorage.removeItem("htstation.auth");
    sessionStorage.removeItem("htstation.user");
    sessionStorage.removeItem("htstation.station");
    state.currentSession = null;
    state.boundStationId = "";
    state.selectedStationId = "";
    renderAndBind();
  }
};

void restoreSession();
refreshTimer = window.setInterval(() => void refreshData({ silent: true }), 2000);
