import { activeJobStatuses, state } from "./state.js";

export const accountInitials = (user) => {
  if (!user) return "--";
  const source = user.displayName || user.username || "用户";
  return /^[\u4e00-\u9fff]/.test(source)
    ? source.slice(0, 1)
    : source.split(/[\s_-]+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase();
};

export const roleLabel = (role) => ({ admin: "管理员", operator: "操作员", viewer: "查看者" }[role] || role || "未知");
export const deviceLabel = (deviceType) => ({ Mac: "Mac", Windows: "Windows", Linux: "Linux", iOS: "iPhone / iPad", Android: "Android", Unknown: "未知设备" }[deviceType] || deviceType || "未知设备");

export const escapeHtml = (value) => String(value)
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;")
  .replaceAll("'", "&#039;");

export const mergePlainObjects = (base, override) => {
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

export const robotwinCameraOptions = ["D435", "D405", "L515", "Large_D435", "Large_L515"];

export const icon = (name) => {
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

export const brandLogo = () => '<img class="brand-logo" src="/assets/htstation-gear-logo.png" alt="" aria-hidden="true" />';

export const stationLabel = (status) => ({
  online: "可用",
  busy: "执行中",
  offline: "离线",
  unknown: "未知",
}[status]);

export const stationStatus = (station) => {
  if (!station) return "unknown";
  if (station.availability === "offline" || station.status === "offline") return "offline";
  return station.status || (state.jobs.some((job) => job.stationId === station.id && activeJobStatuses.has(job.status)) ? "busy" : "online");
};

export const stationRoleLabel = (role) => ({
  sim: "仿真",
  "real-collect": "真机采集",
  eval: "真机评测",
  dagger: "DAgger 协同",
}[role] || role);

export const stationType = (station) => {
  if (Array.isArray(station?.roles) && station.roles.length) {
    return station.roles.map(stationRoleLabel).join(" / ");
  }
  return station?.capabilities?.some((capability) => capability.startsWith("robotwin"))
    ? "RoboTwin 仿真"
    : station?.capabilities?.some((capability) => capability.includes("panthera"))
      ? "Panthera 摇操"
      : "待配置";
};

export const hardwareStatusLabel = (status) => ({
  connected: "已连接",
  partial: "部分连接",
  disconnected: "未连接",
  error: "检测异常",
  unknown: "未检测",
}[status] || "未检测");

export const formatLastSeen = (value) => {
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

export const formatSessionTime = (value) => {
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

export const formatBytes = (bytes) => (bytes ? `${(bytes / (1024 * 1024)).toFixed(0)} MB` : "--");

export const assetStatusLabel = (status) => ({
  ready: "已就绪",
  collecting: "采集中",
  uploading: "上传中",
  partial: "部分完成",
  failed: "失败",
  cancelled: "已取消",
}[status] || "待处理");

export const assetStatusClass = (status) => (["ready", "collecting", "uploading", "partial", "failed", "cancelled"].includes(status) ? status : "pending");

export const datasetKindLabel = (dataset) => dataset?.dataKindLabel || (
  dataset?.sourceType === "dagger" || dataset?.lineage?.sourceType === "dagger"
    ? "DAgger 纠偏"
    : dataset?.sourceDatasetId || dataset?.manifest?.conversion?.sourceDatasetId || dataset?.storage?.class === "derived"
      ? "转换数据"
      : dataset?.provider === "lerobot" || dataset?.format === "lerobot-v3" || dataset?.format === "lerobot-v2.1"
        ? "真机采集"
        : dataset?.provider === "local" || dataset?.provider === "robotwin"
          ? "仿真采集"
          : "上传数据"
);

export const isConvertedDataset = (dataset) => dataset?.dataKind === "converted"
  || Boolean(dataset?.sourceDatasetId || dataset?.manifest?.conversion?.sourceDatasetId || dataset?.storage?.class === "derived" || dataset?.conversionId);

export const formatCapacity = (bytes) => {
  if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return "--";
  const value = Number(bytes);
  const compactNumber = (number) => (Number.isInteger(number) ? String(number) : number.toFixed(1));
  if (value >= 1024 ** 4) return `${compactNumber(value / (1024 ** 4))}TB`;
  if (value >= 1024 ** 3) return `${compactNumber(value / (1024 ** 3))}GB`;
  if (value >= 1024 ** 2) return `${compactNumber(value / (1024 ** 2))}MB`;
  if (value >= 1024) return `${compactNumber(value / 1024)}KB`;
  return `${value}B`;
};

export const formatDuration = (seconds) => (seconds ? `${Number(seconds).toFixed(1)}s` : "--");
export const datasetFileUrl = (datasetId, path) => `/api/v1/datasets/${encodeURIComponent(datasetId)}/files/${encodeURIComponent(path)}`;

export const lerobotPhaseLabel = (phase) => ({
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

export const hardwareHealthLabel = (health, error = null) => {
  if (error?.message) return `异常：${error.message}`;
  const statuses = Object.values(health || {}).map((item) => item?.status).filter(Boolean);
  if (!statuses.length) return "等待链路状态";
  if (statuses.includes("failed")) return "链路异常";
  if (statuses.includes("degraded")) return "链路降级";
  return "链路正常";
};

export const preferredCamera = (names) => {
  const preferences = [state.captureCamera, "wrist", "right_wrist", "left_wrist", "top", "side"];
  return preferences.find((name) => names.includes(name)) || names[0] || "";
};

export const taskSource = (task) => (task.kind === "robotwin.replay"
  ? "SAPIEN 回放"
  : task.kind === "lerobot.collection"
    ? "LeRobot 实机"
    : task.kind === "model.deployment"
      ? "模型部署"
      : task.kind === "dataset.conversion"
        ? "数据转换"
        : "RoboTwin");

export const taskScene = (task) => task.spec?.singleTask
  || task.spec?.taskName
  || (task.kind === "model.deployment"
    ? `${task.spec?.modelName || "模型"} · ${task.spec?.task || "部署"}`
    : task.kind === "dataset.conversion"
      ? `${task.spec?.strategy || "策略"} · 独立产物`
      : task.scene)
  || "--";

export const taskCompleted = (task) => task.progress?.completed ?? task.completed ?? 0;
export const taskTarget = (task) => task.progress?.target ?? task.target ?? 0;
export const taskPercent = (task) => task.progress?.percent ?? task.progress ?? 0;
export const taskOwner = (task) => task.requestedBy || task.owner || "operator";
export const taskStartedAt = (task) => (task.startedAt ? new Date(task.startedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }) : "待启动");

export const taskStatusLabel = (status, kind = "") => ({
  queued: "排队中",
  preparing: "准备中",
  running: kind === "model.deployment" ? "部署中" : "采集中",
  uploading: "上传中",
  stopping: "停止中",
  completed: "已完成",
  cancelled: "已取消",
  failed: "失败",
}[status] || status || "处理中");

export const taskUpdatedAt = (task) => {
  const value = task.lastEvent?.createdAt || task.updatedAt;
  if (!value) return "等待更新";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "更新时间未知";
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
};

export const taskStatusMessage = (task) => {
  const uploadProgress = task.uploadProgress || {};
  if (task.status === "uploading" && uploadProgress.retryMessage) {
    const attempt = uploadProgress.retryAttempt ? `（第 ${uploadProgress.retryAttempt} 次）` : "";
    return `网络中断，正在重试${attempt}`;
  }
  if (task.lastEvent?.message) return task.lastEvent.message;
  if (task.status === "queued") return task.kind === "dataset.conversion" ? "等待开始转换" : task.kind === "model.deployment" ? "等待工位 Agent 领取部署任务" : "等待 Station Agent 领取任务";
  if (task.status === "preparing") return task.kind === "lerobot.collection" || task.kind === "model.deployment" ? "正在连接机械臂和相机" : task.kind === "dataset.conversion" ? "正在检查转换条件" : "正在准备 RoboTwin 运行环境";
  if (task.status === "running") {
    if (task.kind === "lerobot.collection") return `${lerobotPhaseLabel(task.runtime?.phase)}，已完成 ${taskCompleted(task)}/${taskTarget(task)} 条 Episode`;
    return task.kind === "dataset.conversion" ? "正在复制并登记独立训练数据" : task.kind === "model.deployment" ? "LeRobot 推理正在执行" : `正在采集，已完成 ${taskCompleted(task)}/${taskTarget(task)} 条 Episode`;
  }
  if (task.status === "uploading") {
    return uploadProgress.currentPath ? `正在上传 ${uploadProgress.currentPath}` : "采集结果正在上传";
  }
  if (task.status === "stopping") return "正在停止任务，保留已生成的数据";
  return "服务端已同步任务状态";
};

export const trajectorySourceLabel = (episode) => episode?.dataKindLabel || (
  episode?.artifacts?.simulated || episode?.source === "simulation"
    ? "仿真采集"
    : episode?.artifacts?.derivedFromDatasetId
      ? "转换数据"
      : "真机采集"
);

export const trajectoryStatus = (available, label) => `<span class="trajectory-data-status ${available ? "available" : "missing"}"><i></i>${label}</span>`;

export const robotwinTaskLabel = (task) => (task?.label && task.label !== task.taskName
  ? task.label
  : String(task?.taskName || "").replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase()));

export const modelJobStatusLabel = (status) => ({
  queued: "等待执行",
  preparing: "准备中",
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  stopping: "停止中",
}[status] || status || "未知");

export const modelJobStatusClass = (status) => (["queued", "preparing", "running", "completed", "failed", "cancelled", "stopping"].includes(status) ? status : "queued");

export const qcStatusLabel = (status) => ({
  pending: "待质检",
  running: "质检中",
  passed: "已通过",
  warn: "需复核",
  failed: "未通过",
}[status] || status || "待质检");

export const auditStatusLabel = (status) => ({
  pending: "待审计",
  passed: "通过",
  warn: "告警",
  failed: "拦截",
}[status] || status || "待审计");

export const openModal = (id) => {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.classList.remove("hidden", "closing");
};

export const closeModal = (id) => {
  const modal = document.getElementById(id);
  if (!modal || modal.classList.contains("hidden")) return;
  modal.classList.add("closing");
  window.setTimeout(() => {
    if (!modal.classList.contains("closing")) return;
    modal.classList.add("hidden");
    modal.classList.remove("closing");
  }, 180);
};

export const showToast = (message) => {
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
