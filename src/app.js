import { api, ApiError } from "./api.js";
import { stations as fallbackStations, tasks as fallbackTasks, trajectories as fallbackTrajectories } from "./data.js";

const app = document.querySelector("#app");

const activeJobStatuses = new Set(["queued", "preparing", "running", "stopping"]);

const fallbackJobs = fallbackTasks.map((task) => ({
  ...task,
  kind: "robotwin.collection",
  requestedBy: task.owner,
  progress: { completed: task.completed, target: task.target, percent: task.progress },
  spec: { taskName: task.scene, taskConfig: "move_pillbottle_pad_panthera_single", episodeCount: task.target, gpuId: 0 },
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
}));

const fallbackEpisodes = fallbackTrajectories.map((trajectory, index) => ({
  ...trajectory,
  datasetId: `DEMO-${trajectory.id}`,
  jobId: fallbackJobs[0]?.id || `DEMO-JOB-${index}`,
  sequence: index + 1,
  taskName: "move_pillbottle_pad",
  durationSeconds: Number.parseFloat(trajectory.duration) || 0,
  sizeBytes: Number.parseFloat(trajectory.size) * 1024 * 1024 || 0,
  artifacts: { hdf5Path: null, trajectoryPath: null, simulated: true },
}));

const fallbackDatasets = fallbackJobs.map((job, index) => ({
  id: `DEMO-DS-${String(index + 1).padStart(3, "0")}`,
  jobId: job.id,
  stationId: job.stationId,
  name: job.name,
  provider: "robotwin",
  status: job.status === "completed" ? "ready" : "collecting",
  taskName: job.spec.taskName,
  taskConfig: job.spec.taskConfig,
  episodeCount: fallbackEpisodes.filter((episode) => episode.jobId === job.id).length,
  storage: { backend: "local", rootPath: null },
  createdAt: job.createdAt,
  updatedAt: job.updatedAt,
}));

const initialView = window.location.hash.replace(/^#/, "");

const state = {
  stations: fallbackStations.map((station) => ({
    ...station,
    availability: station.status === "offline" ? "offline" : "online",
  })),
  jobs: fallbackJobs,
  episodes: fallbackEpisodes,
  catalog: {
    collection: {
      tasks: [{ taskName: "move_pillbottle_pad", label: "抓取药瓶并放置到托盘", configs: ["move_pillbottle_pad_panthera_single"] }],
    },
  },
  system: { storage: null, resources: null },
  selectedStationId: sessionStorage.getItem("htstation.station") || "",
  currentView: ["stations", "datasets", "collection"].includes(initialView) ? initialView : "collection",
  stationDetailId: sessionStorage.getItem("htstation.station") || "",
  datasets: fallbackDatasets,
  assetFilter: "all",
  assetSearch: "",
  assetDetailId: sessionStorage.getItem("htstation.asset") || "",
  assetFiles: [],
  assetUploading: false,
  currentUser: null,
  boundStationId: "",
  apiOnline: false,
  previewEpisodeId: "",
};

let refreshTimer;

const accountInitials = (user) => {
  if (!user) return "--";
  const source = user.displayName || user.username || "用户";
  return /^[\u4e00-\u9fff]/.test(source)
    ? source.slice(0, 1)
    : source.split(/[\s_-]+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase();
};

const escapeHtml = (value) => String(value)
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;")
  .replaceAll("'", "&#039;");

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
    play: '<path d="m8 5 11 7-11 7V5Z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    radio: '<circle cx="12" cy="12" r="2"/><path d="M5.6 18.4a9 9 0 0 1 0-12.8M18.4 5.6a9 9 0 0 1 0 12.8M8.5 15.5a5 5 0 0 1 0-7M15.5 8.5a5 5 0 0 1 0 7"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
    download: '<path d="M12 3v12M7 10l5 5 5-5M4 21h16"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3A1.7 1.7 0 0 0 10 3V2.8h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1Z"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    wifi: '<path d="M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M12 20h.01"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
  };
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name] || ""}</svg>`;
};

const brandLogo = () => '<img class="brand-logo" src="/assets/htstation-gear-logo.png" alt="" aria-hidden="true" />';

const stationLabel = (status) => ({
  online: "可用",
  busy: "执行中",
  offline: "离线",
}[status]);

const stationStatus = (station) => {
  if (!station || station.availability === "offline" || station.status === "offline") return "offline";
  return station.status || (state.jobs.some((job) => job.stationId === station.id && activeJobStatuses.has(job.status)) ? "busy" : "online");
};

const renderStationCards = () => state.stations.map((station) => {
  const status = stationStatus(station);
  return `
  <button class="station-card ${status} ${state.selectedStationId === station.id ? "selected" : ""}" data-select-station="${station.id}" ${status === "offline" ? "disabled" : ""}>
    <span class="station-card__top">
      <span class="station-icon">${icon("monitor")}</span>
      <span class="status-pill ${status}"><i></i>${state.selectedStationId === station.id ? "当前工位" : stationLabel(status)}</span>
    </span>
    <strong>${station.name}</strong>
    <small>${station.id} · ${station.ip}</small>
    <span class="station-meta"><span>${station.gpu}</span><span>负载 ${station.load}%</span></span>
    <span class="load-track"><i style="width:${station.load}%"></i></span>
  </button>
  `;
}).join("");

const taskSource = (task) => task.kind === "robotwin.replay" ? "SAPIEN 回放" : "RoboTwin";
const taskScene = (task) => task.spec?.taskName || task.scene || "--";
const taskCompleted = (task) => task.progress?.completed ?? task.completed ?? 0;
const taskTarget = (task) => task.progress?.target ?? task.target ?? 0;
const taskPercent = (task) => task.progress?.percent ?? task.progress ?? 0;
const taskOwner = (task) => task.requestedBy || task.owner || "operator";
const taskStartedAt = (task) => task.startedAt ? new Date(task.startedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }) : "待启动";

const renderActiveTask = (task, { embedded = false } = {}) => {
  if (!task) {
    return `
      <div class="panel-heading"><div><span class="idle-dot"></span><span>任务待命</span></div><button class="ghost-button" data-open-task>${icon("plus")}创建任务</button></div>
      <div class="empty-task"><span>${icon("radio")}</span><h2>当前没有正在执行的采集任务</h2><p>选择一个可用工位并创建 RoboTwin 仿真采集任务。</p><button class="secondary-button" data-open-task>开始配置</button></div>
    `;
  }

  const wrapper = embedded ? "article" : "div";
  return `<${wrapper} class="active-task-card">${embedded ? "" : `<div class="panel-heading"><div><span class="live-dot"></span><span>正在执行</span></div><button class="ghost-button">任务详情${icon("chevron")}</button></div>`}
    <div class="task-title"><span class="task-symbol">${icon("radio")}</span><div><small>${escapeHtml(task.id)}</small><h2>${escapeHtml(task.name)}</h2><p>${escapeHtml(taskSource(task))} · ${escapeHtml(taskScene(task))}</p></div><span class="running-badge">${task.status === "stopping" ? "停止中" : task.status === "preparing" ? "准备中" : "运行中"}</span></div>
    <div class="progress-copy"><span>采集进度</span><strong>${taskCompleted(task)} / ${taskTarget(task)} 条</strong></div>
    <div class="progress-track"><i style="width:${taskPercent(task)}%"></i></div>
    <div class="task-stats"><div><small>当前工位</small><strong>${escapeHtml(task.stationId)}</strong></div><div><small>任务负责人</small><strong>${escapeHtml(taskOwner(task))}</strong></div><div><small>启动时间</small><strong>${escapeHtml(taskStartedAt(task))}</strong></div><div><small>成功率</small><strong>${taskCompleted(task) ? "模拟" : "--"}</strong></div></div>
    <div class="task-foot"><span>${icon("activity")} ${task.status === "preparing" ? "正在准备 RoboTwin 运行环境" : "服务端已同步任务状态"}</span><button class="danger-button" id="stop-task" data-task-id="${escapeHtml(task.id)}" ${task.status === "stopping" ? "disabled" : ""}>停止任务</button></div>
  </${wrapper}>`;
};

const renderActiveTasks = (tasks) => {
  if (!tasks.length) return renderActiveTask(null);
  return `
    <div class="panel-heading"><div><span class="live-dot"></span><span>正在执行</span><small>${tasks.length} 个工位任务同步中</small></div><button class="ghost-button" data-open-task>${icon("plus")}创建任务</button></div>
    <div class="active-task-list">${tasks.map((task) => renderActiveTask(task, { embedded: true })).join("")}</div>
  `;
};

const renderStationHealth = () => state.stations.map((station) => {
  const status = stationStatus(station);
  return `<div class="health-row"><span class="station-mini ${status}">${icon("monitor")}</span><div><strong>${station.id}</strong><small>${station.host}</small></div><span class="health-state ${status}">${stationLabel(status)}</span></div>`;
}).join("");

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

const stationType = (station) => station?.capabilities?.some((capability) => capability.startsWith("robotwin"))
  ? "RoboTwin 仿真"
  : station?.capabilities?.some((capability) => capability.includes("panthera"))
    ? "Panthera 摇操"
    : "待配置";

const renderStationManagementPage = () => {
  const onlineStations = state.stations.filter((station) => stationStatus(station) !== "offline").length;
  const busyStations = state.stations.filter((station) => stationStatus(station) === "busy").length;
  const offlineStations = state.stations.length - onlineStations;
  const selected = state.stations.find((station) => station.id === state.stationDetailId) || state.stations[0];
  const selectedStatus = stationStatus(selected);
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
          ${state.stations.map((station) => {
            const status = stationStatus(station);
            return `<button class="station-directory-row ${state.stationDetailId === station.id ? "selected" : ""}" data-station-detail="${escapeHtml(station.id)}">
              <span class="station-directory-icon ${status}">${icon("monitor")}</span>
              <span class="station-directory-main"><strong>${escapeHtml(station.name)}</strong><small>${escapeHtml(station.id)} · ${escapeHtml(station.host || "未上报")}</small></span>
              <span class="station-directory-type">${escapeHtml(stationType(station))}</span>
              <span class="status-pill ${status}"><i></i>${stationLabel(status) || "未知"}</span>
              <span class="station-directory-arrow">${icon("chevron")}</span>
            </button>`;
          }).join("")}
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
          <div class="station-detail-note">${selectedStatus === "offline" ? `${icon("activity")}工位当前离线，后续 Agent 接入后将自动更新心跳。` : selectedJob ? `${icon("activity")}该工位正在执行任务，其他用户将看到相同状态。` : `${icon("wifi")}工位当前可用于创建 RoboTwin 仿真采集任务。`}</div>
        </div>` : `<div class="empty-task"><span>${icon("monitor")}</span><h2>暂无工位</h2><p>等待管理员登记工位。</p></div>`}
      </section>
    </div>
  `;
};

const formatBytes = (bytes) => bytes ? `${(bytes / (1024 * 1024)).toFixed(0)} MB` : "--";
const assetStatusLabel = (status) => ({
  ready: "已就绪",
  collecting: "采集中",
  partial: "部分完成",
  failed: "失败",
  cancelled: "已取消",
}[status] || "待处理");
const assetStatusClass = (status) => ["ready", "collecting", "partial", "failed", "cancelled"].includes(status) ? status : "pending";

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

const uploadDatasetFiles = async (fileList) => {
  const files = [...fileList]
    .map((file) => ({ file, fullPath: file.webkitRelativePath || file.name }))
    .filter(({ fullPath }) => !fullPath.split("/").includes(".cache"));
  if (!files.length) throw new Error("没有可上传的正式数据文件");
  const firstRoot = files[0].fullPath.includes("/") ? files[0].fullPath.split("/")[0] : "";
  const manifestFiles = files.map(({ file, fullPath }) => ({
    path: firstRoot ? fullPath.slice(firstRoot.length + 1) : fullPath,
    sizeBytes: file.size,
    sha256: "",
    file,
  }));
  const upload = await api.createUpload({
    stationId: state.selectedStationId || state.boundStationId || "",
    name: firstRoot || "浏览器上传数据集",
    manifest: { sourceName: firstRoot || "browser-upload", files: manifestFiles.map(({ file, ...item }) => item) },
  });
  for (let index = 0; index < manifestFiles.length; index += 1) {
    const item = manifestFiles[index];
    showToast(`正在上传 ${index + 1}/${manifestFiles.length}：${item.path}`);
    await api.uploadFile(upload.id, item.path, item.file);
  }
  const dataset = await api.completeUpload(upload.id);
  state.assetDetailId = dataset.id;
  state.assetFiles = dataset.manifest?.files || [];
  await refreshData({ silent: true });
  return dataset;
};

const renderAssetManagementPage = () => {
  const datasets = state.datasets || [];
  const episodes = state.episodes || [];
  const readyCount = datasets.filter((dataset) => dataset.status === "ready").length;
  const collectingCount = datasets.filter((dataset) => dataset.status === "collecting").length;
  const partialCount = datasets.filter((dataset) => ["partial", "failed", "cancelled"].includes(dataset.status)).length;
  const totalBytes = episodes.reduce((sum, episode) => sum + (Number(episode.sizeBytes) || 0), 0);
  const keyword = state.assetSearch.trim().toLowerCase();
  const filteredDatasets = datasets.filter((dataset) => {
    const matchesStatus = state.assetFilter === "all" || dataset.status === state.assetFilter;
    const haystack = `${dataset.id} ${dataset.name} ${dataset.stationId} ${dataset.taskName} ${dataset.taskConfig}`.toLowerCase();
    return matchesStatus && (!keyword || haystack.includes(keyword));
  });
  const selected = datasets.find((dataset) => dataset.id === state.assetDetailId) || filteredDatasets[0] || datasets[0];
  const selectedEpisodes = selected ? episodes.filter((episode) => episode.datasetId === selected.id) : [];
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
            return `<button class="asset-row ${selected?.id === dataset.id ? "selected" : ""}" data-asset-detail="${escapeHtml(dataset.id)}">
              <span class="asset-row-icon ${assetStatusClass(dataset.status)}">${icon("database")}</span>
              <span class="asset-row-main"><strong>${escapeHtml(dataset.name)}</strong><small>${escapeHtml(dataset.id)} · ${escapeHtml(dataset.taskName || "RoboTwin")}</small></span>
              <span class="asset-row-owner"><small>采集人</small><strong>${escapeHtml(dataset.requestedByName || dataset.requestedBy || "--")}</strong></span>
              <span class="asset-row-station"><small>工位</small><strong>${escapeHtml(dataset.stationId || "--")}</strong></span>
              <span class="asset-row-count"><strong>${dataset.episodeCount || datasetEpisodes.length}</strong><small>轨迹</small></span>
              <span class="asset-row-size"><strong>${formatBytes(size)}</strong><small>${escapeHtml(dataset.provider || "local")}</small></span>
              <span class="asset-status ${assetStatusClass(dataset.status)}">${assetStatusLabel(dataset.status)}</span>
              <span class="asset-row-arrow">${icon("chevron")}</span>
            </button>`;
          }).join("") : `<div class="asset-empty"><span>${icon("database")}</span><h2>没有匹配的数据集</h2><p>调整搜索关键词或筛选条件后重试。</p></div>`}
        </div>
      </section>

      <section class="panel asset-detail-panel">
        <div class="panel-heading"><div><span>数据集详情</span><small>${selected ? escapeHtml(selected.id) : "未选择"}</small></div>${selected ? `<span class="asset-status ${assetStatusClass(selected.status)}">${assetStatusLabel(selected.status)}</span>` : ""}</div>
        ${selected ? `<div class="asset-detail-body">
          <div class="asset-detail-title"><span class="asset-detail-icon ${assetStatusClass(selected.status)}">${icon("database")}</span><div><h2>${escapeHtml(selected.name)}</h2><p>${escapeHtml(selected.provider || "RoboTwin")} · ${escapeHtml(selected.taskName || "--")}</p></div></div>
          <div class="asset-detail-grid"><div><small>采集人</small><strong>${escapeHtml(selectedOwner)}</strong></div><div><small>采集工位</small><strong>${escapeHtml(selected.stationId || "--")}</strong></div><div><small>所属任务</small><strong>${escapeHtml(selected.jobId || "--")}</strong></div><div><small>采集场景</small><strong>${escapeHtml(selected.taskName || "--")}</strong></div><div><small>任务配置</small><strong>${escapeHtml(selected.taskConfig || "--")}</strong></div><div><small>轨迹数量</small><strong>${selected.episodeCount || selectedEpisodes.length}</strong></div><div><small>存储后端</small><strong>${escapeHtml(selected.storage?.backend || "local")}</strong></div><div><small>数据大小</small><strong>${formatBytes(selectedSize)}</strong></div></div>
          <div class="asset-files-heading"><span>数据文件</span><small>${selectedFiles.length ? `${selectedFiles.length} 个文件` : "暂无文件"}</small></div>
          ${selectedFiles.length ? `<div class="asset-download-card"><span class="asset-download-icon">${icon("archive")}</span><div class="asset-download-copy"><strong>完整数据集</strong><span>${selectedFiles.length} 个文件 · ${formatBytes(selectedSize)}</span><small>包含完整目录结构，已自动排除 .cache 缓存文件</small></div><a class="asset-download-button" href="${api.getDatasetArchiveUrl(selected.id)}" download aria-label="下载完整数据集 ZIP">${icon("download")}<span>下载 ZIP</span></a></div>` : `<div class="asset-file-empty">该数据集暂无可下载文件。</div>`}
          <div class="asset-episodes-heading"><span>包含轨迹</span><small>${selectedEpisodes.length} 条</small></div>
          <div class="asset-episodes">${selectedEpisodes.length ? selectedEpisodes.slice(0, 8).map((episode) => `<div class="asset-episode-row"><span>${icon("layers")}</span><div><strong>${escapeHtml(episode.id)}</strong><small>${episode.frames || 0} 帧 · ${formatDuration(episode.durationSeconds)} · ${formatBytes(episode.sizeBytes)}</small></div><span class="quality ${episode.quality === "passed" ? "passed" : "pending"}">${episode.quality === "passed" ? "通过" : "待检查"}</span></div>`).join("") : `<div class="asset-episode-empty">当前数据集还没有登记轨迹。</div>`}</div>
          <div class="asset-detail-note">${icon("activity")}文件上传、目录扫描和校验链路已可用；真实 RoboTwin 任务完成后的 Agent 自动关联仍待接入。</div>
        </div>` : `<div class="asset-empty"><span>${icon("database")}</span><h2>暂无数据集</h2><p>完成一次采集后，数据集会显示在这里。</p></div>`}
      </section>
    </div>
  `;
};
const renderTrajectories = () => state.episodes.map((trajectory) => `
  <tr>
    <td><strong>${escapeHtml(trajectory.id)}</strong><small>${escapeHtml(new Date(trajectory.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }))}</small></td>
    <td>${escapeHtml(trajectory.task || trajectory.taskName || "RoboTwin 轨迹")}</td>
    <td><span class="source-tag">${escapeHtml(trajectory.stationId)}</span></td>
    <td>${trajectory.frames} 帧</td>
    <td>${formatDuration(trajectory.durationSeconds)}</td>
    <td>${formatBytes(trajectory.sizeBytes)}</td>
    <td><span class="quality ${trajectory.quality === "passed" || trajectory.quality === "通过" ? "passed" : "pending"}">${trajectory.quality === "passed" || trajectory.quality === "通过" ? "通过" : "待检查"}</span></td>
    <td><button class="table-action" data-preview="${escapeHtml(trajectory.id)}">${icon("play")}预览</button></td>
  </tr>
`).join("");

const renderApp = () => {
  const selectedStation = state.stations.find((station) => station.id === state.selectedStationId);
  const onlineStations = state.stations.filter((station) => stationStatus(station) !== "offline").length;
  const activeJobs = state.jobs.filter((job) => activeJobStatuses.has(job.status)).length;
  const canSelectStation = state.currentUser?.role === "admin";
  const stationLabelText = selectedStation ? `${selectedStation.name} · ${selectedStation.id}` : "未绑定工位";
  const storage = state.system.storage;
  const storageUsedPercent = Number.isFinite(Number(storage?.usedPercent)) ? Math.max(0, Math.min(100, Number(storage.usedPercent))) : 0;
  const storageTone = storage?.critical ? "critical" : storage?.warning ? "warning" : "";
  const canOperate = ["admin", "operator"].includes(state.currentUser?.role);
  app.innerHTML = `
    <div class="app-shell">
      <aside class="sidebar" aria-label="主导航">
        <div class="brand">${brandLogo()}<span><strong>HT</strong>Station</span></div>
        <div class="scope-label">数据采集平台</div>
        <nav>
          <a class="${state.currentView === "overview" ? "active" : ""}" href="#overview">${icon("grid")}<span>总览</span></a>
          <a class="${state.currentView === "collection" ? "active" : ""}" href="#collection">${icon("radio")}<span>采集中心</span><b>2</b></a>
          <a class="${state.currentView === "datasets" ? "active" : ""}" href="#datasets">${icon("database")}<span>数据资产</span></a>
          <a href="#playback">${icon("play")}<span>轨迹回放</span></a>
        </nav>
        <div class="scope-label secondary">系统</div>
        <nav>
          <a class="${state.currentView === "stations" ? "active" : ""}" href="#stations">${icon("monitor")}<span>工位管理</span></a>
          <a href="#settings">${icon("settings")}<span>平台设置</span></a>
        </nav>
        <div class="sidebar-foot">
          <span class="agent-dot"></span>
          <span><strong>${state.apiOnline ? "服务端同步正常" : "演示数据模式"}</strong><small>${state.stations.length} 个工位 · ${onlineStations} 个在线</small></span>
        </div>
      </aside>

      <main class="workspace">
        <header class="topbar">
          <div class="breadcrumb"><span>${state.currentView === "stations" ? "系统" : state.currentView === "datasets" ? "数据管理" : "采集中心"}</span>${icon("chevron")}<strong>${state.currentView === "stations" ? "工位管理" : state.currentView === "datasets" ? "数据资产" : "仿真采集"}</strong></div>
          <div class="top-actions">
            <span class="network-state">${icon("wifi")}${state.apiOnline ? "服务端在线" : "演示数据"}</span>
            <button class="station-switch ${canSelectStation ? "" : "locked"}" id="station-switch" ${canSelectStation ? "" : "disabled title=\"普通操作员使用绑定工位\""}>${icon("monitor")}<span>${stationLabelText}</span>${canSelectStation ? icon("chevron") : icon("archive")}</button>
            <button class="avatar" id="account-button" title="${state.currentUser ? `${escapeHtml(state.currentUser.displayName)} · 退出登录` : "账户"}">${escapeHtml(accountInitials(state.currentUser))}</button>
          </div>
        </header>

        <section class="page" id="page-content">
          <div class="page-heading">
            <div><span class="eyebrow">ROBOTWIN SIMULATION</span><h1>仿真采集中心</h1><p>统一管理本机仿真任务，实时同步所有工位的采集状态。</p></div>
            <button class="primary-button" id="create-task" ${canOperate ? "" : "disabled title=\"只读账户不能创建任务\""}>${icon("plus")}新建采集任务</button>
          </div>

          <section class="metrics" aria-label="今日采集概览">
            <article><span class="metric-icon green">${icon("monitor")}</span><div><small>在线工位</small><strong>${onlineStations} <em>/ ${state.stations.length}</em></strong></div><span class="trend">运行正常</span></article>
            <article><span class="metric-icon cyan">${icon("activity")}</span><div><small>执行中任务</small><strong>${activeJobs}</strong></div><span class="trend cyan">实时同步</span></article>
            <article><span class="metric-icon violet">${icon("layers")}</span><div><small>已登记轨迹</small><strong>${state.episodes.length}</strong></div><span class="trend">服务端记录</span></article>
            <article class="storage-metric ${storageTone}" aria-label="服务器数据空间">
              <div class="storage-heading"><span class="metric-icon orange">${icon("database")}</span><small>HTStation 存储用量</small></div>
              <div class="storage-compact"><strong>${storage ? `${storageUsedPercent.toFixed(2)}%` : "--"}</strong><span>${storage ? `${formatCapacity(storage.usedBytes)}/${formatCapacity(storage.totalBytes)}` : "等待读取"}</span></div>
            </article>
          </section>

          <div class="content-grid">
            <section class="panel task-panel" id="active-task-panel">${renderActiveTasks(state.jobs.filter((job) => activeJobStatuses.has(job.status)))}</section>

            <section class="panel health-panel">
              <div class="panel-heading"><div><span>工位运行状态</span></div><button class="icon-button" id="open-stations">${icon("grid")}</button></div>
              <div class="health-list">${renderStationHealth()}</div>
            </section>
          </div>

          <section class="panel trajectory-panel">
            <div class="panel-heading"><div><span>最近采集轨迹</span><small>来自所有在线工位</small></div><div class="panel-tools"><label class="search-box">${icon("search")}<input placeholder="搜索轨迹 ID 或任务" /></label><button class="ghost-button">查看全部${icon("chevron")}</button></div></div>
            <div class="table-wrap"><table><thead><tr><th>轨迹 ID</th><th>所属任务</th><th>工位</th><th>数据帧</th><th>时长</th><th>大小</th><th>检查状态</th><th>操作</th></tr></thead><tbody>${renderTrajectories()}</tbody></table></div>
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
        <form class="login-card" id="login-form">
          <div class="brand login-brand">${brandLogo()}<span><strong>HT</strong>Station</span></div>
          <span class="eyebrow">INTERNAL ACCESS</span><h2>登录采集平台</h2><p>使用个人账户登录，任务将记录实际操作人。</p>
          <label><span>账户</span><div class="login-input">${icon("user")}<input name="username" autocomplete="username" value="operator" required /></div></label>
          <label><span>密码</span><div class="login-input">${icon("archive")}<input name="password" type="password" autocomplete="current-password" value="htstation" required /></div></label>
          <button class="primary-button login-button" type="submit">登录并选择工位${icon("chevron")}</button>
          <div class="login-note"><i></i>局域网身份服务已连接 · 第一版</div>
        </form>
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
        <header><div><span class="eyebrow">NEW COLLECTION</span><h2>新建仿真采集任务</h2><p>配置 RoboTwin 场景与采集数量，首版使用模拟进程。</p></div><button class="modal-close" data-close="task-modal">${icon("x")}</button></header>
        <form id="task-form">
          <label><span>任务名称</span><input name="name" value="抓取药瓶并放置到托盘" required /></label>
          <div class="form-row"><label><span>采集方式</span><select name="source"><option>RoboTwin 仿真采集</option><option disabled>Panthera 摇操采集（后续）</option></select></label><label><span>执行工位</span><select name="station" ${canSelectStation ? "" : "disabled"}>${state.stations.filter((station) => stationStatus(station) !== "offline" && (canSelectStation || station.id === state.boundStationId)).map((station) => `<option value="${station.id}" ${state.selectedStationId === station.id ? "selected" : ""}>${station.name} · ${station.id}</option>`).join("")}</select>${canSelectStation ? "" : `<input type="hidden" name="station" value="${escapeHtml(state.boundStationId)}" />`}<small class="field-note">${canSelectStation ? "管理员可调度其他工位" : `当前账户绑定：${escapeHtml(state.boundStationId || "未绑定")}`}</small></label></div>
          <label><span>仿真场景</span><select name="scene">${(state.catalog.collection?.tasks || []).map((task) => `<option value="${escapeHtml(task.taskName)}">${escapeHtml(task.taskName)} · ${escapeHtml(task.label || "")}</option>`).join("")}</select></label>
          <label><span>任务配置</span><select name="taskConfig">${(state.catalog.collection?.tasks || []).flatMap((task) => (task.configs || []).map((config) => `<option value="${escapeHtml(config)}">${escapeHtml(config)}</option>`)).join("")}</select></label>
          <div class="form-row"><label><span>目标轨迹数</span><input name="target" type="number" min="1" max="1000" value="50" /></label><label><span>GPU 编号</span><input name="gpuId" type="number" min="0" max="15" value="0" /></label></div>
          <label><span>备注</span><textarea name="note" rows="3" placeholder="记录本次采集参数或目的"></textarea></label>
          <div class="form-note">${icon("activity")}提交后将在所选工位模拟启动 RoboTwin 任务，并同步到任务看板。</div>
          <footer><button type="button" class="secondary-button" data-close="task-modal">取消</button><button type="submit" class="primary-button">${icon("play")}启动仿真采集</button></footer>
        </form>
      </section>
    </div>

    <div class="modal-backdrop hidden" id="preview-modal" role="dialog" aria-modal="true" aria-label="轨迹预览">
      <section class="modal preview-modal"><header><div><span class="eyebrow">TRAJECTORY PREVIEW</span><h2>轨迹预览</h2><p id="preview-subtitle">EP-000034 · RoboTwin</p></div><button class="modal-close" data-close="preview-modal">${icon("x")}</button></header><div class="preview-stage"><div class="sim-grid"></div><div class="sim-object object-a"></div><div class="sim-object object-b"></div><div class="robot-arm arm-left"><i></i><b></b></div><div class="robot-arm arm-right"><i></i><b></b></div><span class="camera-label">CAMERA / HEAD</span><button class="preview-play">${icon("play")}</button><div class="timeline"><i></i></div></div><div class="preview-meta"><span><small>帧</small><strong>001 / 428</strong></span><span><small>关节数</small><strong>14 DoF</strong></span><span><small>图像流</small><strong>3 路</strong></span><span><small>采样频率</small><strong>25 Hz</strong></span></div></section>
    </div>

    <div class="toast-region" aria-live="polite"></div>
  `;
};

const openModal = (id) => {
  document.getElementById(id)?.classList.remove("hidden");
};

const closeModal = (id) => {
  document.getElementById(id)?.classList.add("hidden");
};

const showToast = (message) => {
  const region = document.querySelector(".toast-region");
  if (!region) return;
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.textContent = message;
  region.append(toast);
  window.setTimeout(() => toast.remove(), 3200);
};

const applyCurrentView = () => {
  const page = document.querySelector("#page-content");
  if (!page) return;
  if (state.currentView === "stations") page.innerHTML = renderStationManagementPage();
  if (state.currentView === "datasets") page.innerHTML = renderAssetManagementPage();
};

const renderAndBind = () => {
  renderApp();
  applyCurrentView();
  bindInteractions();
};

const isModalOpen = () => Boolean(document.querySelector(".modal-backdrop:not(.hidden)"));

const refreshData = async ({ silent = false } = {}) => {
  if (!state.currentUser) return;
  if (isModalOpen()) return;
  try {
    const [stations, jobs, datasets, episodes, catalog, storage, resources] = await Promise.all([
      api.getStations(),
      api.getJobs(),
      api.getDatasets(),
      api.getEpisodes(),
      api.getCatalog(),
      api.getStorage(),
      api.getResources(),
    ]);
    state.stations = stations;
    state.jobs = jobs;
    state.datasets = datasets;
    state.episodes = episodes;
    state.catalog = catalog;
    state.system = { storage, resources };
    state.apiOnline = true;
    if (state.selectedStationId && !state.stations.some((station) => station.id === state.selectedStationId)) {
      state.selectedStationId = "";
      sessionStorage.removeItem("htstation.station");
    }
    renderAndBind();
  } catch (error) {
    state.apiOnline = false;
    if (error instanceof ApiError && error.code === "AUTH_REQUIRED") {
      state.currentUser = null;
      state.boundStationId = "";
      state.selectedStationId = "";
      sessionStorage.removeItem("htstation.auth");
      sessionStorage.removeItem("htstation.user");
      sessionStorage.removeItem("htstation.station");
      renderAndBind();
      if (!silent) showToast("登录会话已失效，请重新登录");
      return;
    }
    if (!silent && !(error instanceof ApiError && error.code === "STATION_NOT_FOUND")) {
      showToast(`服务端暂不可用，当前显示演示数据：${error.message}`);
    }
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
  const loginForm = document.querySelector("#login-form");
  loginForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const formData = new FormData(loginForm);
    const submitButton = loginForm.querySelector("button[type=submit]");
    submitButton.disabled = true;
    try {
      const session = await api.login(String(formData.get("username") || ""), String(formData.get("password") || ""));
      state.currentUser = session.user;
      state.boundStationId = session.user.assignedStationId || "";
      if (state.currentUser.role === "operator") {
        state.selectedStationId = state.boundStationId;
        sessionStorage.setItem("htstation.station", state.selectedStationId);
      }
      sessionStorage.setItem("htstation.auth", "true");
      sessionStorage.setItem("htstation.user", session.user.username);
      renderAndBind();
      await refreshData({ silent: true });
      showToast(`${session.user.displayName} 登录成功，正在发现局域网工位`);
      if (!state.selectedStationId) openModal("station-modal");
    } catch (error) {
      showToast(`登录失败：${error.message}`);
      submitButton.disabled = false;
    }
  });

  document.querySelector("#account-button")?.addEventListener("click", async () => {
    try {
      await api.logout();
    } catch {
      // 即使服务端暂时不可用，也清理本地界面状态，避免误以为仍在登录。
    }
    state.currentUser = null;
    state.boundStationId = "";
    state.selectedStationId = "";
    sessionStorage.removeItem("htstation.auth");
    sessionStorage.removeItem("htstation.user");
    sessionStorage.removeItem("htstation.station");
    renderAndBind();
  });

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

  document.querySelectorAll("[data-asset-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      state.assetDetailId = button.dataset.assetDetail || "";
      state.assetFiles = [];
      sessionStorage.setItem("htstation.asset", state.assetDetailId);
      renderAndBind();
      void api.getDatasetFiles(state.assetDetailId).then((files) => {
        if (state.assetDetailId !== button.dataset.assetDetail) return;
        state.assetFiles = files;
        renderAndBind();
      }).catch(() => {});
    });
  });

  document.querySelectorAll("[data-asset-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      state.assetFilter = button.dataset.assetFilter || "all";
      renderAndBind();
    });
  });

  document.querySelector("#asset-search")?.addEventListener("input", (event) => {
    state.assetSearch = event.currentTarget.value;
    renderAndBind();
    const input = document.querySelector("#asset-search");
    input?.focus();
    input?.setSelectionRange(state.assetSearch.length, state.assetSearch.length);
  });

  document.querySelector("#refresh-assets")?.addEventListener("click", async (event) => {
    event.currentTarget.disabled = true;
    await refreshData({ silent: true });
    showToast("数据资产已刷新");
  });

  document.querySelector("#upload-dataset")?.addEventListener("click", () => document.querySelector("#dataset-upload-input")?.click());
  document.querySelector("#dataset-upload-input")?.addEventListener("change", async (event) => {
    const input = event.currentTarget;
    if (!input.files?.length) return;
    state.assetUploading = true;
    renderAndBind();
    try {
      await uploadDatasetFiles(input.files);
      showToast("数据集上传、校验并登记成功");
    } catch (error) {
      showToast(`数据集上传失败：${error.message}`);
    } finally {
      state.assetUploading = false;
      input.value = "";
      renderAndBind();
    }
  });

  document.querySelectorAll("[data-close]").forEach((button) => {
    button.addEventListener("click", () => closeModal(button.dataset.close));
  });

  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) closeModal(backdrop.id);
    });
  });

  document.querySelector("#create-task")?.addEventListener("click", openTaskForm);
  document.querySelectorAll("[data-open-task]").forEach((button) => button.addEventListener("click", openTaskForm));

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
      const task = await api.createCollection({
        name: String(formData.get("name")),
        stationId,
        spec: {
          taskName: String(formData.get("scene")),
          taskConfig: String(formData.get("taskConfig")),
          gpuId: Number(formData.get("gpuId")),
          episodeCount: Number(formData.get("target")),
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
      document.querySelector(".preview-meta strong").textContent = `001 / ${trajectory.frames || 0}`;
      document.querySelector(".preview-stage")?.classList.remove("playing");
      openModal("preview-modal");
    });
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
      if (["collection", "stations", "datasets"].includes(view)) {
        event.preventDefault();
        state.currentView = view;
        if (view === "stations" && !state.stationDetailId) {
          state.stationDetailId = state.selectedStationId || state.stations[0]?.id || "";
        }
        window.history.replaceState(null, "", `#${view}`);
        renderAndBind();
        return;
      }
      event.preventDefault();
      showToast(`${link.textContent.trim()}将在后续阶段接入`);
    });
  });
};

window.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  document.querySelectorAll(".modal-backdrop:not(.hidden)").forEach((modal) => modal.classList.add("hidden"));
});

renderAndBind();

const restoreSession = async () => {
  if (!sessionStorage.getItem("htstation.auth")) return;
  try {
    const session = await api.getCurrentUser();
    state.currentUser = session.user;
    state.boundStationId = session.user.assignedStationId || "";
    if (state.currentUser.role === "operator") {
      state.selectedStationId = state.boundStationId;
      sessionStorage.setItem("htstation.station", state.selectedStationId);
    }
    sessionStorage.setItem("htstation.user", session.user.username);
    renderAndBind();
    await refreshData({ silent: true });
    if (!state.selectedStationId) openModal("station-modal");
  } catch {
    sessionStorage.removeItem("htstation.auth");
    sessionStorage.removeItem("htstation.user");
    sessionStorage.removeItem("htstation.station");
    state.boundStationId = "";
    state.selectedStationId = "";
    renderAndBind();
  }
};

void restoreSession();
refreshTimer = window.setInterval(() => void refreshData({ silent: true }), 2000);
