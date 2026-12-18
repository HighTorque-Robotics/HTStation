import { api } from "../api.js";
import { activeJobStatuses, state } from "../state.js";
import {
  assetStatusClass,
  assetStatusLabel,
  escapeHtml,
  formatCapacity,
  formatLastSeen,
  hardwareStatusLabel,
  icon,
  isConvertedDataset,
  showToast,
  stationLabel,
  stationRoleLabel,
  stationStatus,
  stationType,
} from "../ui-helpers.js";

const cancelableAnalysisKinds = new Set(["dataset.qc", "model.audit", "eval.analysis"]);

const overviewJobStatus = {
  queued: ["排队中", "cyan"],
  preparing: ["准备中", "violet"],
  running: ["运行中", "green"],
  uploading: ["上传中", "cyan"],
  stopping: ["停止中", "orange"],
  completed: ["已完成", "green"],
  cancelled: ["已取消", "muted"],
  failed: ["失败", "red"],
};

const jobKindMeta = (kind) => {
  if (kind === "dataset.conversion") return { label: "数据转换", route: "datasets", tone: "violet" };
  if (kind === "dataset.qc") return { label: "入库质检", route: "datasets", tone: "cyan" };
  if (kind === "model.audit") return { label: "权重审计", route: "models", tone: "cyan" };
  if (kind === "eval.analysis") return { label: "评测分析", route: "eval", tone: "violet" };
  if (kind === "lerobot.collection") return { label: "真机采集", route: "collection", tone: "cyan" };
  if (kind === "robotwin.collection") return { label: "仿真采集", route: "collection", tone: "blue" };
  if (kind === "model.deployment") return { label: "模型部署", route: "eval", tone: "green" };
  if (kind === "robotwin.replay") return { label: "轨迹回放", route: "trajectory", tone: "cyan" };
  if (kind === "hardware.discovery") return { label: "硬件识别", route: "stations", tone: "muted" };
  return { label: "平台任务", route: "collection", tone: "muted" };
};

export const renderStationCards = () => (state.stations.length ? state.stations.map((station) => {
  const status = stationStatus(station);
  return `
  <button class="station-card ${status} ${state.selectedStationId === station.id ? "selected" : ""}" data-select-station="${station.id}">
    <span class="station-card__top">
      <span class="station-icon">${icon("monitor")}</span>
      <span class="status-pill ${status}"><i></i>${state.selectedStationId === station.id ? "当前工位" : stationLabel(status)}</span>
    </span>
    <strong>${escapeHtml(station.name)}</strong>
    <small>${escapeHtml(station.id)} · ${escapeHtml(station.ip || "未上报")}</small>
    <span class="station-meta"><span>${escapeHtml(station.gpu || "未上报")}</span><span>负载 ${Number.isFinite(Number(station.load)) ? `${station.load}%` : "--"}</span></span>
    <span class="load-track"><i style="width:${Number.isFinite(Number(station.load)) ? Math.max(0, Math.min(100, Number(station.load))) : 0}%"></i></span>
  </button>
  `;
}).join("") : `<div class="empty-task station-empty"><span>${icon("monitor")}</span><h2>暂无已登记工位</h2><p>请管理员先登记工位，Station Agent 上线后会在这里显示。</p></div>`);

export const renderStationHealth = () => (state.stations.length ? state.stations.map((station) => {
  const status = stationStatus(station);
  return `<div class="health-row"><span class="station-mini ${status}">${icon("monitor")}</span><div><strong>${escapeHtml(station.id)}</strong><small>${escapeHtml(station.host)}</small></div><span class="health-state ${status}">${stationLabel(status)}</span></div>`;
}).join("") : `<div class="empty-task station-empty"><span>${icon("wifi")}</span><h2>暂无工位心跳</h2><p>登记工位并启动 Agent 后，状态会自动同步。</p></div>`);

export const renderOverviewPage = () => {
  const stations = state.stations || [];
  const currentStationId = state.selectedStationId || state.currentUser?.currentStationId || null;
  const currentStation = stations.find((station) => station.id === currentStationId) || null;
  const jobs = state.jobs || [];
  const datasets = state.datasets || [];
  const episodes = state.episodes || [];
  const modelAssets = state.modelAssets || [];
  const pendingUploads = (state.pendingUploads || []).filter((item) => item.status !== "completed");
  const pendingRegistrations = state.currentUser?.role === "admin"
    ? (state.registrationRequests || []).filter((item) => item.status === "pending")
    : [];
  const failedQcReports = (state.qcReports || []).filter((item) => item.status === "failed");
  const alertAudits = (state.modelAudits || []).filter((item) => item.status === "failed" || (item.frozenLayerAlerts || []).length > 0);
  const storage = state.system.storage;
  const resources = state.system.resources;
  const online = stations.filter((station) => stationStatus(station) !== "offline").length;
  const active = jobs.filter((job) => activeJobStatuses.has(job.status)).length;
  const failedJobs = jobs.filter((job) => ["failed", "interrupted", "agent_lost"].includes(job.status));
  const problemDatasets = datasets.filter((dataset) => ["partial", "failed", "cancelled"].includes(dataset.status));
  const offlineStations = stations.filter((station) => stationStatus(station) === "offline");
  const storagePercent = Number.isFinite(Number(storage?.usedPercent)) ? Number(storage.usedPercent) : null;
  const storageTone = storage?.blocked || storage?.critical ? "critical" : storage?.warning ? "warning" : "";
  const simDatasetCount = datasets.filter((dataset) => !isConvertedDataset(dataset) && !["lerobot-v3", "lerobot-v2.1"].includes(dataset.format)).length;
  const realDatasetCount = datasets.filter((dataset) => !isConvertedDataset(dataset) && ["lerobot-v3", "lerobot-v2.1"].includes(dataset.format)).length;
  const convertedDatasetCount = datasets.filter((dataset) => isConvertedDataset(dataset) || dataset.format === "lerobot-v2.1").length;
  const statusCounts = Object.keys(overviewJobStatus)
    .map((status) => ({ status, count: jobs.filter((job) => job.status === status).length, ...Object.fromEntries(["label", "tone"].map((key, index) => [key, overviewJobStatus[status][index]])) }))
    .filter((item) => item.count > 0);
  const recentDatasets = [...datasets].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 5);
  const attention = [
    ...offlineStations.map((station) => ({ tone: "red", title: `${station.name || station.id} 已离线`, detail: `最近心跳：${formatLastSeen(station.lastSeenAt)}`, route: "stations" })),
    ...failedJobs.map((job) => {
      const meta = jobKindMeta(job.kind);
      return {
        tone: "red",
        title: `${job.stationId ? `${job.stationId} · ` : ""}${meta.label} ${job.id} ${job.status === "failed" ? "执行失败" : "状态异常"}`,
        detail: job.error?.message || (job.kind === "dataset.conversion" ? "请进入数据资产查看转换详情" : "请进入采集中心查看详情"),
        route: meta.route,
      };
    }),
    ...pendingUploads.map((upload) => ({ tone: "orange", title: `未完成上传：${upload.name || upload.uploadId}`, detail: "存在暂停或中断的数据集上传，点击前往续传", route: "datasets" })),
    ...(pendingRegistrations.length ? [{ tone: "orange", title: `${pendingRegistrations.length} 条账号注册待审批`, detail: "进入系统治理审核新用户申请", route: "accounts" }] : []),
    ...failedQcReports.map((report) => ({ tone: "red", title: `质检未通过：${report.datasetId || report.id}`, detail: `发现 ${report.issueCount || 0} 项异常，请进入数据质检核查`, route: "datasets" })),
    ...alertAudits.map((audit) => ({ tone: "orange", title: `权重审计告警：${audit.modelId || audit.id}`, detail: "检测到冻结层或导出一致性异常，请前往模型审计确认", route: "models" })),
    ...problemDatasets.map((dataset) => ({ tone: "orange", title: `${dataset.name || dataset.id} 需要检查`, detail: `数据集状态：${assetStatusLabel(dataset.status)}`, route: "datasets" })),
    ...(storagePercent !== null && storagePercent >= 80 ? [{ tone: storageTone || "orange", title: "存储空间需要关注", detail: `文件系统已使用 ${storagePercent.toFixed(1)}%`, route: "datasets" }] : []),
  ].slice(0, 6);
  const healthRows = stations.slice(0, 6).map((station) => {
    const status = stationStatus(station);
    const activeJob = jobs.find((job) => job.stationId === station.id && activeJobStatuses.has(job.status));
    const activeMeta = activeJob ? jobKindMeta(activeJob.kind) : null;
    return `<button class="overview-health-row" data-overview-route="${activeMeta ? activeMeta.route : "stations"}"><span class="station-mini ${status}">${icon("monitor")}</span><span><strong>${escapeHtml(station.name || station.id)}</strong><small>${escapeHtml(station.id)} · ${escapeHtml(stationType(station))}</small></span><span class="health-state ${status}">${stationLabel(status) || "未知"}</span><span class="overview-health-job">${activeJob ? `<em class="overview-job-kind ${activeMeta.tone}">${activeMeta.label}</em> ${escapeHtml(activeJob.name || activeJob.id)}` : "空闲"}</span></button>`;
  }).join("");
  const orderedJobs = [...jobs].sort((left, right) => {
    const leftActive = activeJobStatuses.has(left.status) ? 1 : 0;
    const rightActive = activeJobStatuses.has(right.status) ? 1 : 0;
    if (leftActive !== rightActive) return rightActive - leftActive;
    return new Date(right.updatedAt || right.createdAt || 0) - new Date(left.updatedAt || left.createdAt || 0);
  }).slice(0, 6);
  const canCancelJobs = ["admin", "operator"].includes(state.currentUser?.role);
  const jobActivityRows = orderedJobs.map((job) => {
    const meta = jobKindMeta(job.kind);
    const isCancelableAnalysis = cancelableAnalysisKinds.has(job.kind);
    const [rawStatusLabel, statusTone] = overviewJobStatus[job.status] || [job.status || "未知", "muted"];
    const statusLabel = isCancelableAnalysis && job.status === "cancelled" ? "已取消" : rawStatusLabel;
    const stationLabelText = job.stationId || job.spec?.initiatedStationId || "平台服务";
    const ownerText = job.requestedByName || job.requestedBy || "--";
    const progressText = activeJobStatuses.has(job.status) && job.progress?.target > 0
      ? ` ${job.progress.completed ?? 0}/${job.progress.target} (${job.progress.percent ?? 0}%)`
      : "";
    const showCancelAction = canCancelJobs && isCancelableAnalysis && ["queued", "preparing", "running"].includes(job.status);
    if (showCancelAction) {
      return `<div class="overview-job-row" role="button" tabindex="0" data-overview-route="${meta.route}">
        <span class="overview-job-kind ${meta.tone}">${meta.label}</span>
        <span class="overview-job-main"><strong>${escapeHtml(job.name || job.id)}</strong><small>${escapeHtml(stationLabelText)} · ${escapeHtml(ownerText)} · ${escapeHtml(job.id)}</small></span>
        <span style="display:inline-flex;align-items:center;gap:8px">
          <span class="overview-job-status ${statusTone}"><i></i>${statusLabel}${progressText}</span>
          <button type="button" class="ghost-button compact" data-cancel-analysis-job="${escapeHtml(job.id)}">取消</button>
        </span>
      </div>`;
    }
    return `<button class="overview-job-row" data-overview-route="${meta.route}">
      <span class="overview-job-kind ${meta.tone}">${meta.label}</span>
      <span class="overview-job-main"><strong>${escapeHtml(job.name || job.id)}</strong><small>${escapeHtml(stationLabelText)} · ${escapeHtml(ownerText)} · ${escapeHtml(job.id)}</small></span>
      <span class="overview-job-status ${statusTone}"><i></i>${statusLabel}${progressText}</span>
    </button>`;
  }).join("");
  const datasetRows = recentDatasets.map((dataset) => `<button class="overview-dataset-row" data-overview-route="datasets"><span class="asset-row-icon ${assetStatusClass(dataset.status)}">${icon("database")}</span><span><strong>${escapeHtml(dataset.name || dataset.id)}</strong><small>${escapeHtml(dataset.taskName || "RoboTwin")} · ${dataset.episodeCount || 0} 条轨迹</small></span><span class="asset-status ${assetStatusClass(dataset.status)}">${assetStatusLabel(dataset.status)}</span></button>`).join("");
  const currentHardware = currentStation?.hardwareSummary;
  const hardwareCard = `<section class="panel overview-hardware-card"><div class="panel-heading"><div><span>当前工位硬件</span><small>${currentStation ? escapeHtml(`${currentStation.name} · ${currentStation.id}`) : "尚未选择工位"}</small></div><span class="status-pill ${currentHardware?.hardwareReady ? "online" : "offline"}"><i></i>${currentHardware ? (currentHardware.hardwareReady ? "可采集" : "需检查") : "未检测"}</span></div>${currentStation ? `<div class="overview-hardware-grid"><div><small>机械臂</small><strong>${currentHardware ? `${currentHardware.connectedArmCount || 0} 台 · ${hardwareStatusLabel(currentHardware.armConnectionStatus)}` : "未检测"}</strong></div><div><small>相机</small><strong>${currentHardware ? `${currentHardware.readyCameraCount || 0}/${currentHardware.cameraCount || 0} 台就绪` : "未检测"}</strong></div><div><small>最近检测</small><strong>${currentHardware?.checkedAt ? formatLastSeen(currentHardware.checkedAt) : "--"}</strong></div></div>` : `<div class="overview-empty">${icon("monitor")}<strong>尚未绑定或选择工位</strong><small>登录并绑定工位后，这里会显示机械臂和相机状态。</small></div>`}</section>`;
  const primaryGpu = (resources?.gpus || [])[0] || null;
  const cpuPercent = Number.isFinite(Number(resources?.cpu?.usagePercent)) ? `${Number(resources.cpu.usagePercent).toFixed(1)}%` : "--";
  const memText = resources?.memory?.totalBytes
    ? `${formatCapacity(resources.memory.usedBytes)} / ${formatCapacity(resources.memory.totalBytes)} (${resources.memory.usedPercent ?? "--"}%)`
    : "--";
  const gpuText = primaryGpu
    ? `${primaryGpu.utilizationPercent ?? "--"}% · ${formatCapacity(primaryGpu.memoryUsedBytes || 0)} / ${formatCapacity(primaryGpu.memoryTotalBytes || 0)}`
    : "未检测到 GPU";
  const resourcesCard = `<section class="panel overview-hardware-card"><div class="panel-heading"><div><span>平台主机算力</span><small>${primaryGpu ? escapeHtml(primaryGpu.name) : "服务端 CPU / 内存监控"}</small></div><span class="status-pill ${state.apiOnline ? "online" : "offline"}"><i></i>${state.apiOnline ? "实时监控" : "离线"}</span></div><div class="overview-hardware-grid"><div><small>CPU 利用率</small><strong>${cpuPercent}</strong></div><div><small>内存占用</small><strong>${memText}</strong></div><div><small>GPU 与显存</small><strong>${escapeHtml(gpuText)}</strong></div></div></section>`;
  const assetStrip = `<section class="overview-asset-strip" aria-label="资产构成摘要">
    <button type="button" class="overview-asset-pill" data-overview-route="datasets"><small>仿真 HDF5</small><strong>${simDatasetCount}</strong></button>
    <button type="button" class="overview-asset-pill" data-overview-route="datasets"><small>真机采集</small><strong>${realDatasetCount}</strong></button>
    <button type="button" class="overview-asset-pill" data-overview-route="datasets"><small>LeRobot v2.1 / 衍生</small><strong>${convertedDatasetCount}</strong></button>
    <button type="button" class="overview-asset-pill" data-overview-route="models"><small>已登记模型</small><strong>${modelAssets.length}</strong></button>
  </section>`;
  return `<div class="page-heading overview-page-heading"><div><span class="eyebrow">FLEET & OVERVIEW</span><h1>工位与总览</h1><p>统一监控多角色工位、采集运营、数据质检与评测飞轮状态。</p></div><div class="page-heading-actions"><button class="secondary-button" data-overview-route="stations">${icon("monitor")}工位详情</button><button class="ghost-button" id="refresh-overview">${icon("activity")}刷新数据</button></div></div>
    <section class="metrics overview-metrics" aria-label="平台核心指标">
      <article class="overview-metric-card" data-overview-route="stations"><span class="metric-icon green">${icon("monitor")}</span><div><small>在线工位</small><strong>${stations.length ? `${online} <em>/ ${stations.length}</em>` : "--"}</strong></div><span class="trend">${stations.length ? "实时同步" : "暂无工位"}</span></article>
      <article class="overview-metric-card" data-overview-route="collection"><span class="metric-icon cyan">${icon("activity")}</span><div><small>进行中任务</small><strong>${state.apiOnline ? active : "--"}</strong></div><span class="trend cyan">排队 / 执行</span></article>
      <article class="overview-metric-card" data-overview-route="datasets"><span class="metric-icon violet">${icon("layers")}</span><div><small>已登记轨迹</small><strong>${state.apiOnline ? episodes.length : "--"}</strong></div><span class="trend">Episode</span></article>
      <article class="overview-metric-card storage-metric ${storageTone}"><div class="storage-heading"><span class="metric-icon orange">${icon("database")}</span><small>HTStation 存储用量</small></div><div class="storage-compact"><strong>${storagePercent === null ? "--" : `${storagePercent.toFixed(2)}%`}</strong><span>${storage ? `${formatCapacity(storage.usedBytes)}/${formatCapacity(storage.totalBytes)}` : "数据暂不可用"}</span></div></article>
    </section>
    ${assetStrip}
    <div class="overview-grid overview-grid-hardware">${hardwareCard}${resourcesCard}</div>
    <div class="overview-grid overview-grid-top"><section class="panel overview-panel"><div class="panel-heading"><div><span>工位运行状态</span><small>${online}/${stations.length || 0} 个在线或执行中</small></div><button class="ghost-button" data-overview-route="stations">查看全部${icon("chevron")}</button></div><div class="overview-health-list">${healthRows || `<div class="overview-empty">${icon("monitor")}<strong>暂无已登记工位</strong><small>请先在工位管理中登记工位。</small></div>`}</div></section><section class="panel overview-panel"><div class="panel-heading"><div><span>需要关注</span><small>${attention.length ? `${attention.length} 项待处理` : "当前无异常"}</small></div></div><div class="overview-attention-list">${attention.length ? attention.map((item) => `<button class="overview-attention ${item.tone}" data-overview-route="${item.route}"><span class="attention-icon">${icon("activity")}</span><span><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.detail)}</small></span>${icon("chevron")}</button>`).join("") : `<div class="overview-empty success">${icon("wifi")}<strong>平台运行正常</strong><small>暂无离线工位、失败任务或存储风险。</small></div>`}</div></section></div>
    <div class="overview-grid overview-grid-bottom"><section class="panel overview-panel"><div class="panel-heading"><div><span>工位任务动态</span><small>${active ? `${active} 个执行中 · ` : ""}共 ${jobs.length} 个任务</small></div><button class="ghost-button" data-overview-route="collection">进入采集中心${icon("chevron")}</button></div><div class="overview-job-list">${jobActivityRows || `<div class="overview-empty">${icon("activity")}<strong>暂无任务记录</strong><small>启动采集、数据转换或模型部署后，这里会实时显示工位与任务状态。</small></div>`}</div>${statusCounts.length ? `<div class="overview-status-summary">${statusCounts.map((item) => `<span class="overview-status-chip"><i class="status-dot ${item.tone}"></i>${item.label} <b>${item.count}</b></span>`).join("")}</div>` : ""}</section><section class="panel overview-panel"><div class="panel-heading"><div><span>最近数据资产</span><small>${datasets.length} 个数据集 · ${episodes.length} 条 Episode</small></div><button class="ghost-button" data-overview-route="datasets">查看全部${icon("chevron")}</button></div><div class="overview-dataset-list">${datasetRows || `<div class="overview-empty">${icon("database")}<strong>暂无数据集</strong><small>完成采集或上传数据后会显示在这里。</small></div>`}</div></section></div>
  `;
};

export const renderStationManagementPage = () => {
  const onlineStations = state.stations.filter((station) => stationStatus(station) !== "offline").length;
  const busyStations = state.stations.filter((station) => stationStatus(station) === "busy").length;
  const offlineStations = state.stations.length - onlineStations;
  const selected = state.stations.find((station) => station.id === state.stationDetailId) || state.stations[0];
  const selectedStatus = selected ? stationStatus(selected) : "unknown";
  const selectedJob = state.jobs.find((job) => job.id === selected?.activeJobId)
    || state.jobs.find((job) => job.stationId === selected?.id && activeJobStatuses.has(job.status));

  return `
    <div class="page-heading station-page-heading">
      <div><span class="eyebrow">WORKSTATION MANAGEMENT</span><h1>工位管理</h1><p>查看局域网内多角色工位状态（sim / real-collect / eval / dagger）、硬件体检与占用锁。</p></div>
      <div class="page-heading-actions"><button class="ghost-button" data-overview-route="overview">${icon("grid")}返回总览</button><button class="ghost-button" id="refresh-stations">${icon("activity")}刷新状态</button></div>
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
            <div><small>当前任务</small><strong>${selectedJob ? `${jobKindMeta(selectedJob.kind).label} · ${escapeHtml(selectedJob.name || selectedJob.id)}` : "空闲"}</strong></div>
          </div>
          <div class="station-capabilities"><small>工位角色</small><div>${(selected.roles || []).length ? selected.roles.map((role) => `<span>${escapeHtml(stationRoleLabel(role))} (${escapeHtml(role)})</span>`).join("") : "<span>未声明角色</span>"}</div></div>
          <div class="station-capabilities"><small>已登记能力</small><div>${(selected.capabilities || []).length ? selected.capabilities.map((capability) => `<span>${escapeHtml(capability)}</span>`).join("") : "<span>尚未登记执行能力</span>"}</div></div>
          ${selected.hardwareSummary ? `<div class="station-hardware-summary"><div><small>机械臂连接</small><strong>${selected.hardwareSummary.connectedArmCount || 0} 台</strong></div><div><small>相机就绪</small><strong>${selected.hardwareSummary.readyCameraCount || 0}/${selected.hardwareSummary.cameraCount || 0} 台</strong></div><div><small>连接状态</small><strong>${hardwareStatusLabel(selected.hardwareSummary.armConnectionStatus)}</strong></div><div><small>最近检测</small><strong>${selected.hardwareSummary.checkedAt ? formatLastSeen(selected.hardwareSummary.checkedAt) : "未检测"}</strong></div>${state.currentUser?.role === "admin" ? `<button class="ghost-button" id="scan-hardware" data-station-id="${escapeHtml(selected.id)}">${icon("activity")}扫描硬件</button>` : ""}</div>` : state.currentUser?.role === "admin" ? `<div class="station-hardware-summary"><div><small>机械臂连接</small><strong>--</strong></div><div><small>相机就绪</small><strong>--</strong></div><div><small>连接状态</small><strong>未检测</strong></div><div><small>最近检测</small><strong>未检测</strong></div><button class="ghost-button" id="scan-hardware" data-station-id="${escapeHtml(selected.id)}">${icon("activity")}扫描硬件</button></div>` : ""}
          <div class="station-detail-note">${selectedStatus === "offline" ? `${icon("activity")}工位当前离线，后续 Agent 接入后将自动更新心跳。` : selectedJob ? `${icon("activity")}该工位正在执行任务，其他用户将看到相同状态。` : `${icon("wifi")}工位当前空闲，可用于采集、评测或 DAgger 协同。`}</div>
        </div>` : `<div class="empty-task"><span>${icon("monitor")}</span><h2>暂无工位</h2><p>等待管理员登记工位。</p></div>`}
      </section>
    </div>
  `;
};

let latestFleetRefreshData = null;
let fleetCancelDelegated = false;

const cancelFleetAnalysisFromButton = async (button) => {
  const jobId = button?.dataset?.cancelAnalysisJob;
  if (!jobId || button.disabled) return;
  button.disabled = true;
  try {
    await api.stopJob(jobId);
    showToast(`已取消后台分析任务 ${jobId}`);
    await latestFleetRefreshData?.({ silent: true, forceRender: true });
  } catch (error) {
    showToast(`取消分析任务失败：${error.message}`);
    button.disabled = false;
  }
};

const ensureFleetCancelDelegation = () => {
  if (fleetCancelDelegated || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  fleetCancelDelegated = true;
  document.addEventListener("click", (event) => {
    const button = event.target?.closest?.("[data-cancel-analysis-job]");
    if (!button || button.dataset.cancelBound === "1") return;
    event.stopPropagation();
    void cancelFleetAnalysisFromButton(button);
  });
};
ensureFleetCancelDelegation();

export const bindFleetCancelEvents = ({ refreshData } = {}) => {
  if (refreshData) latestFleetRefreshData = refreshData;
  ensureFleetCancelDelegation();
  if (typeof document === "undefined") return;
  document.querySelectorAll("[data-cancel-analysis-job]").forEach((button) => {
    if (button.dataset.cancelBound === "1") return;
    button.dataset.cancelBound = "1";
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      void cancelFleetAnalysisFromButton(button);
    });
  });
};
