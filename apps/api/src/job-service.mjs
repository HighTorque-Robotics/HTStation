import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { access, mkdir, readdir, readFile, rename } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { invariant } from "./errors.mjs";
import { createAgentToken, hashAgentToken } from "./auth-service.mjs";
import { getPolicy, listPolicies } from "./policy-catalog.mjs";

export const activeJobStatuses = new Set(["queued", "preparing", "running", "uploading", "stopping"]);
const stoppableJobStatuses = new Set(["queued", "preparing", "running", "stopping"]);
const lerobotPhases = new Set(["connecting", "ready", "recording", "saving", "resetting", "finalizing"]);
const lerobotControlCommands = new Set(["start_episode", "end_episode", "rerecord_episode", "stop_recording", "stop_deployment"]);

const allowedTransitions = {
  queued: new Set(["preparing", "running", "stopping", "cancelled", "failed"]),
  preparing: new Set(["running", "stopping", "cancelled", "failed"]),
  running: new Set(["uploading", "stopping", "completed", "cancelled", "failed"]),
  uploading: new Set(["stopping", "completed", "cancelled", "failed"]),
  stopping: new Set(["completed", "cancelled", "failed"]),
  completed: new Set(),
  cancelled: new Set(),
  failed: new Set(),
};

const isoNow = () => new Date().toISOString();
const createId = (prefix) => `${prefix}-${new Date().toISOString().slice(2, 10).replaceAll("-", "")}-${randomUUID().slice(0, 6).toUpperCase()}`;
const isPlainObject = (value) => value && typeof value === "object" && !Array.isArray(value);
const nonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;
const isPathWithin = (path, root) => path === root || path.startsWith(`${root}${sep}`);
const findTrainingCheckpoint = async (outputDir) => {
  const checkpointsRoot = join(outputDir, "checkpoints");
  const candidates = [join(checkpointsRoot, "last", "pretrained_model")];
  const entries = await readdir(checkpointsRoot, { withFileTypes: true }).catch(() => []);
  entries
    .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
    .sort((left, right) => Number(right.name) - Number(left.name))
    .forEach((entry) => candidates.push(join(checkpointsRoot, entry.name, "pretrained_model")));
  for (const candidate of candidates) {
    if (await access(join(candidate, "config.json")).then(() => true).catch(() => false)) return candidate;
  }
  return null;
};
const isoOrNow = (value) => nonEmptyString(value) && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : isoNow();
const normalizeHardwareHealth = (value) => {
  if (!isPlainObject(value)) return {};
  const normalized = {};
  for (const role of ["follower", "leader"]) {
    const source = value[role];
    if (!isPlainObject(source)) continue;
    const arm = isPlainObject(source.arm) ? source.arm : {};
    normalized[role] = {
      role: nonEmptyString(source.role) ? source.role.trim() : role,
      status: nonEmptyString(source.status) ? source.status.trim() : "unknown",
      arm: {
        status: nonEmptyString(arm.status) ? arm.status.trim() : "unknown",
        readAttempts: Number.isInteger(arm.readAttempts) ? arm.readAttempts : null,
        successfulReads: Number.isInteger(arm.successfulReads) ? arm.successfulReads : null,
        successRate: typeof arm.successRate === "number" && Number.isFinite(arm.successRate) ? arm.successRate : null,
        consecutiveFailures: Number.isInteger(arm.consecutiveFailures) ? arm.consecutiveFailures : null,
        lastReadDurationMs: typeof arm.lastReadDurationMs === "number" && Number.isFinite(arm.lastReadDurationMs) ? arm.lastReadDurationMs : null,
        lastReadAt: nonEmptyString(arm.lastReadAt) ? arm.lastReadAt.trim() : null,
        lastError: nonEmptyString(arm.lastError) ? arm.lastError.trim().slice(0, 512) : null,
        motorCount: Number.isInteger(arm.motorCount) ? arm.motorCount : null,
      },
      cameras: Object.fromEntries(Object.entries(isPlainObject(source.cameras) ? source.cameras : {}).slice(0, 16).map(([name, camera]) => [
        name.slice(0, 64),
        isPlainObject(camera) ? {
          connected: camera.connected === true,
          recoveryAttempts: Number.isInteger(camera.recoveryAttempts) ? camera.recoveryAttempts : 0,
          status: nonEmptyString(camera.status) ? camera.status.trim() : "unknown",
          serialNumber: nonEmptyString(camera.serialNumber) ? camera.serialNumber.trim().slice(0, 64) : null,
        } : { connected: false, recoveryAttempts: 0, status: "unknown", serialNumber: null },
      ])),
    };
  }
  return normalized;
};
const forbiddenOverrideKeys = new Set(["__proto__", "prototype", "constructor"]);
const validateOverrideValue = (value, path = "overrides", depth = 0) => {
  invariant(depth <= 8, 400, "INVALID_ROBOTWIN_OVERRIDES", `${path} 嵌套层级不能超过 8 层`);
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    invariant(typeof value !== "number" || Number.isFinite(value), 400, "INVALID_ROBOTWIN_OVERRIDES", `${path} 不能包含非有限数字`);
    invariant(typeof value !== "string" || value.length <= 4096, 400, "INVALID_ROBOTWIN_OVERRIDES", `${path} 字符串不能超过 4096 个字符`);
    return;
  }
  if (Array.isArray(value)) {
    invariant(value.length <= 256, 400, "INVALID_ROBOTWIN_OVERRIDES", `${path} 数组不能超过 256 项`);
    value.forEach((item, index) => validateOverrideValue(item, `${path}[${index}]`, depth + 1));
    return;
  }
  invariant(isPlainObject(value), 400, "INVALID_ROBOTWIN_OVERRIDES", `${path} 只能包含 JSON 基本类型、数组或对象`);
  const entries = Object.entries(value);
  invariant(entries.length <= 128, 400, "INVALID_ROBOTWIN_OVERRIDES", `${path} 对象字段不能超过 128 个`);
  entries.forEach(([key, item]) => {
    invariant(!forbiddenOverrideKeys.has(key), 400, "INVALID_ROBOTWIN_OVERRIDES", `${path}.${key} 不是允许的字段名`);
    validateOverrideValue(item, `${path}.${key}`, depth + 1);
  });
};
const normalizeRobotwinOverrides = (value) => {
  const overrides = value === undefined ? {} : value;
  validateOverrideValue(overrides);
  return structuredClone(overrides);
};
const normalizeCameraMapping = (value) => {
  if (value === undefined || value === null) return {};
  invariant(isPlainObject(value), 400, "INVALID_CAMERA_MAPPING", "相机映射必须是 JSON 对象");
  const allowedRoles = new Set(["left_wrist", "right_wrist", "wrist", "top", "side"]);
  const entries = Object.entries(value);
  invariant(entries.length <= 8, 400, "INVALID_CAMERA_MAPPING", "相机数量不能超过 8 个");
  const result = {};
  for (const [role, serial] of entries) {
    invariant(allowedRoles.has(role), 400, "INVALID_CAMERA_MAPPING", `不支持的相机视角：${role}`);
    invariant(nonEmptyString(serial) && serial.trim().length <= 128, 400, "INVALID_CAMERA_MAPPING", `相机 ${role} 缺少有效序列号`);
    result[role] = serial.trim();
  }
  invariant(new Set(Object.values(result)).size === Object.values(result).length, 400, "INVALID_CAMERA_MAPPING", "同一相机不能分配给多个视角");
  return result;
};
const requesterName = (draft, requestedBy, requestedByName) => (
  nonEmptyString(requestedByName)
    ? requestedByName.trim()
    : draft.users?.find((user) => user.username === requestedBy)?.displayName || null
);

const dataKindLabel = {
  real: "真机采集",
  simulation: "仿真采集",
  converted: "转换数据",
  uploaded: "上传数据",
};

const datasetKind = (dataset, jobsById, datasetsById, seen = new Set()) => {
  if (!dataset) return "uploaded";
  if (dataset.sourceDatasetId || dataset.storage?.class === "derived" || dataset.conversionId || dataset.manifest?.conversion?.sourceDatasetId) return "converted";
  const job = dataset.jobId ? jobsById.get(dataset.jobId) : null;
  if (job?.kind === "robotwin.collection" || dataset.provider === "robotwin") return "simulation";
  if (job?.kind === "lerobot.collection" || dataset.provider === "lerobot") return "real";
  if (dataset.format === "lerobot-v3") return "real";
  if (dataset.provider === "local" && dataset.format !== "lerobot-v3") return "simulation";
  if (dataset.sourceDatasetId && !seen.has(dataset.sourceDatasetId)) return datasetKind(datasetsById.get(dataset.sourceDatasetId), jobsById, datasetsById, new Set([...seen, dataset.id]));
  return "uploaded";
};

const decorateDataset = (dataset, jobsById, datasetsById) => {
  const kind = datasetKind(dataset, jobsById, datasetsById);
  const sourceDatasetId = dataset.sourceDatasetId || dataset.manifest?.conversion?.sourceDatasetId || null;
  const source = sourceDatasetId ? datasetsById.get(sourceDatasetId) : null;
  return {
    ...dataset,
    dataKind: kind,
    dataKindLabel: dataKindLabel[kind],
    sourceDatasetId,
    sourceDatasetName: source?.name || null,
    sourceDataKind: source ? datasetKind(source, jobsById, datasetsById) : null,
    sourceDataKindLabel: source ? dataKindLabel[datasetKind(source, jobsById, datasetsById)] : null,
    conversionPolicy: dataset.strategy || dataset.manifest?.conversion?.strategy || null,
  };
};

const publicStation = (station, { includeHardware = false } = {}) => {
  const { agentTokenHash, hardwareFingerprintHash, hardwareSnapshot, hardwareSummary, ...safeStation } = station;
  if (includeHardware) {
    safeStation.hardwareSummary = hardwareSummary || null;
    safeStation.hardwareDevices = (hardwareSnapshot?.devices || []).map((device) => ({
      id: device.id,
      kind: device.kind,
      family: device.family || null,
      role: device.role || null,
      model: device.model || null,
      serialNumber: device.serialNumber || null,
      connected: device.connected === true,
      ready: device.ready === true,
      frameVerified: device.frameVerified === true,
    }));
  }
  return safeStation;
};

const validateHardwareReport = (hardware) => {
  invariant(isPlainObject(hardware), 400, "INVALID_HARDWARE_REPORT", "硬件识别结果必须是 JSON 对象");
  invariant(Array.isArray(hardware.devices), 400, "INVALID_HARDWARE_REPORT", "硬件识别结果必须包含设备列表");
  const devices = hardware.devices.map((device) => {
    invariant(isPlainObject(device), 400, "INVALID_HARDWARE_REPORT", "设备记录必须是 JSON 对象");
    invariant(nonEmptyString(device.id), 400, "INVALID_HARDWARE_REPORT", "设备 ID 不能为空");
    invariant(["robot", "camera"].includes(device.kind), 400, "INVALID_HARDWARE_REPORT", "设备类型无效");
    invariant(typeof device.connected === "boolean" && typeof device.ready === "boolean", 400, "INVALID_HARDWARE_REPORT", "设备连接状态无效");
    return {
      id: device.id.trim(),
      kind: device.kind,
      family: nonEmptyString(device.family) ? device.family.trim() : null,
      role: nonEmptyString(device.role) ? device.role.trim() : null,
      model: nonEmptyString(device.model) ? device.model.trim() : null,
      serialNumber: nonEmptyString(device.serialNumber) ? device.serialNumber.trim().slice(0, 128) : null,
      connected: device.connected,
      ready: device.ready,
      motorCount: Number.isInteger(device.motorCount) ? device.motorCount : null,
      frameVerified: typeof device.frameVerified === "boolean" ? device.frameVerified : null,
      jointNames: Array.isArray(device.jointNames) ? device.jointNames.filter(nonEmptyString).slice(0, 32) : [],
    };
  });
  invariant(new Set(devices.map((device) => device.id)).size === devices.length, 409, "DUPLICATE_HARDWARE_DEVICE", "设备 ID 不能重复");
  const errors = Array.isArray(hardware.errors) ? hardware.errors.slice(0, 16).map((error) => ({
    code: nonEmptyString(error?.code) ? error.code.trim() : "HARDWARE_PROBE_FAILED",
    message: nonEmptyString(error?.message) ? error.message.trim() : "硬件探测失败",
  })) : [];
  const robots = devices.filter((device) => device.kind === "robot");
  const cameras = devices.filter((device) => device.kind === "camera");
  const connectedArmCount = robots.filter((device) => device.connected).length;
  const readyCameraCount = cameras.filter((device) => device.ready).length;
  const armConnectionStatus = robots.length === 0
    ? errors.length ? "error" : "disconnected"
    : connectedArmCount === robots.length ? "connected" : connectedArmCount > 0 ? "partial" : "disconnected";
  return {
    schemaVersion: Number(hardware.schemaVersion) || 1,
    scannedAt: nonEmptyString(hardware.scannedAt) ? new Date(hardware.scannedAt).toISOString() : isoNow(),
    devices,
    errors,
    summary: {
      armCount: robots.length,
      connectedArmCount,
      armConnectionStatus,
      cameraCount: cameras.length,
      readyCameraCount,
      hardwareReady: robots.length > 0 && cameras.length > 0
        && connectedArmCount === robots.length
        && readyCameraCount === cameras.length,
    },
  };
};

const appendEvent = (draft, job, event) => {
  const createdAt = isoNow();
  const type = event.type || "status.changed";
  const message = nonEmptyString(event.message)
    ? event.message
    : type === "episode.completed" && job.lastEvent?.type === type && job.lastEvent.message
      ? job.lastEvent.message
      : type === "episode.completed" && job.progress?.completed
        ? `已生成第 ${job.progress.completed} 条轨迹`
        : null;
  job.lastEvent = { type, message, createdAt };
  draft.events.push({
    id: createId("EVT"),
    jobId: job.id,
    stationId: job.stationId,
    status: job.status,
    type,
    message,
    createdAt,
  });
  if (draft.events.length > 1000) draft.events.splice(0, draft.events.length - 1000);
};

const setJobStatus = (job, status) => {
  if (job.status === status) return;
  invariant(
    allowedTransitions[job.status]?.has(status),
    409,
    "INVALID_JOB_TRANSITION",
    `任务不能从 ${job.status} 转换为 ${status}`,
  );

  job.status = status;
  job.updatedAt = isoNow();
  if (status === "running" && !job.startedAt) job.startedAt = job.updatedAt;
  if (["completed", "cancelled", "failed"].includes(status)) job.endedAt = job.updatedAt;
};

export class JobService {
  constructor({ store, adapter, catalog, systemInfo, storage = null, estimatedEpisodeBytes = 0, executionMode = "server_mock", heartbeatTimeoutMs = 15000, dataRoot = process.env.HTSTATION_DATA_ROOT || join(process.cwd(), "HTStationData"), lerobotPython = null, lerobotRoot = null }) {
    this.store = store;
    this.adapter = adapter;
    this.catalog = catalog;
    this.systemInfo = systemInfo;
    this.storage = storage;
    this.estimatedEpisodeBytes = Number.isSafeInteger(Number(estimatedEpisodeBytes)) ? Number(estimatedEpisodeBytes) : 0;
    this.executionMode = executionMode;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.dataRoot = resolve(dataRoot);
    this.trainingRoot = join(this.dataRoot, "training-runs");
    this.trainingTrashRoot = join(this.dataRoot, "training-trash");
    this.lerobotPython = lerobotPython;
    this.lerobotRoot = lerobotRoot;
    this.trainingRuntimes = new Map();
  }

  async recoverInterruptedJobs() {
    const recovered = await this.store.transaction((draft) => {
      const recovered = [];
      draft.jobs.forEach((job) => {
        // 尚未被 Agent 领取的 queued 任务可以在服务重启后继续排队。
        if (!activeJobStatuses.has(job.status) || job.status === "queued") return;
        job.status = "failed";
        job.updatedAt = isoNow();
        job.endedAt = job.updatedAt;
        job.error = { code: "SERVER_RESTARTED", message: "平台服务重启，任务已中断" };
        const dataset = draft.datasets.find((item) => item.jobId === job.id);
        if (dataset) {
          dataset.status = job.progress.completed > 0 ? "partial" : "failed";
          dataset.updatedAt = job.updatedAt;
        }
        appendEvent(draft, job, { type: "job.recovered", message: job.error.message });
        recovered.push(job.id);
      });
      return recovered;
    });
    if (this.lerobotPython) {
      const queuedTrainingJobs = this.store.snapshot().jobs.filter((job) => job.kind === "model.training" && job.status === "queued");
      for (const job of queuedTrainingJobs) void this.#runModelTraining(job);
    }
    for (const job of this.store.snapshot().jobs.filter((item) => item.kind === "model.training" && item.status === "completed")) {
      await this.#registerModelAsset(job, job.runtime?.outputDir || join(this.trainingRoot, job.id));
    }
    return recovered;
  }

  getHealth() {
    const state = this.store.snapshot();
    return {
      status: "ok",
      adapter: "mock",
      executionMode: this.executionMode,
      stateVersion: state.version,
      timestamp: isoNow(),
    };
  }

  getCatalog() {
    return structuredClone(this.store.snapshot().catalog || this.catalog);
  }

  getPolicyCatalog() {
    return { version: "lerobot-0.6.1", policies: listPolicies() };
  }

  async updateCatalog(input, updatedBy = "admin") {
    invariant(isPlainObject(input?.collection), 400, "INVALID_CATALOG", "采集配置必须包含 collection");
    invariant(Array.isArray(input.collection.methods) && input.collection.methods.length > 0, 400, "COLLECTION_METHODS_REQUIRED", "至少保留一种采集方式");
    invariant(Array.isArray(input.collection.tasks) && input.collection.tasks.length > 0, 400, "COLLECTION_TASKS_REQUIRED", "至少保留一个仿真场景");
    const currentCatalog = this.getCatalog();
    const methods = input.collection.methods.map((method) => {
      invariant(nonEmptyString(method.id) && nonEmptyString(method.label), 400, "INVALID_COLLECTION_METHOD", "采集方式 ID 和名称不能为空");
      invariant(["agent", "manual"].includes(method.id), 400, "INVALID_COLLECTION_METHOD", "第一阶段只支持 agent 和 manual 两种采集方式");
      return { id: method.id, label: method.label.trim(), requiresAgent: method.id === "agent" };
    });
    invariant(new Set(methods.map((method) => method.id)).size === methods.length, 409, "DUPLICATE_COLLECTION_METHOD", "采集方式不能重复");
    const tasks = input.collection.tasks.map((task) => {
      invariant(nonEmptyString(task.taskName) && nonEmptyString(task.label), 400, "INVALID_CATALOG_TASK", "场景标识和名称不能为空");
      invariant(Array.isArray(task.configs) && task.configs.length > 0 && task.configs.every(nonEmptyString), 400, "TASK_CONFIG_REQUIRED", `场景 ${task.taskName} 至少需要一个任务配置`);
      return { taskName: task.taskName.trim(), label: task.label.trim(), configs: [...new Set(task.configs.map((config) => config.trim()))] };
    });
    invariant(new Set(tasks.map((task) => task.taskName)).size === tasks.length, 409, "DUPLICATE_CATALOG_TASK", "仿真场景标识不能重复");
    const referencedJobs = this.store.snapshot().jobs.filter((job) => job.kind === "robotwin.collection");
    for (const job of referencedJobs) {
      const task = tasks.find((item) => item.taskName === job.spec.taskName);
      invariant(task, 409, "CATALOG_ITEM_IN_USE", `场景 ${job.spec.taskName} 已被历史任务引用，不能删除`);
      invariant(task.configs.includes(job.spec.taskConfig), 409, "CATALOG_ITEM_IN_USE", `配置 ${job.spec.taskConfig} 已被历史任务引用，不能删除`);
    }
    for (const job of referencedJobs) {
      const methodId = job.spec.collectionMode || (this.executionMode === "agent" ? "agent" : "manual");
      invariant(methods.some((method) => method.id === methodId), 409, "CATALOG_ITEM_IN_USE", `采集方式 ${methodId} 已被历史任务引用，不能删除`);
    }
    const catalog = {
      ...currentCatalog,
      ...input,
      provider: "robotwin",
      collection: { ...currentCatalog.collection, ...input.collection, methods, tasks },
    };
    return this.store.transaction((draft) => {
      draft.catalog = catalog;
      draft.auditLogs ||= [];
      draft.auditLogs.push({ id: createId("AUD"), action: "catalog.updated", actorId: updatedBy, targetId: "robotwin", createdAt: isoNow() });
      return catalog;
    });
  }

  getSystemStorage() {
    return this.systemInfo.getStorage();
  }

  getSystemResources() {
    return this.systemInfo.getResources();
  }

  listStations({ includeHardware = false, hardwareStationId = null } = {}) {
    const state = this.store.snapshot();
    const now = Date.now();
    return state.stations.filter((station) => !station.deletedAt).map((station) => {
      const activeJob = state.jobs.find((job) => job.stationId === station.id && activeJobStatuses.has(job.status));
      const heartbeatExpired = !station.lastSeenAt
        || now - new Date(station.lastSeenAt).getTime() > this.heartbeatTimeoutMs;
      return publicStation({
        ...station,
        status: station.availability === "offline" || heartbeatExpired ? "offline" : activeJob ? "busy" : "online",
        activeJobId: activeJob?.id || null,
      }, { includeHardware: includeHardware && (!hardwareStationId || station.id === hardwareStationId) });
    });
  }

  async registerStation(input, registeredBy = "admin") {
    invariant(isPlainObject(input), 400, "INVALID_BODY", "工位注册请求必须是 JSON 对象");
    invariant(nonEmptyString(input.name), 400, "STATION_NAME_REQUIRED", "必须填写工位名称");
    const requestedId = nonEmptyString(input.stationId) ? input.stationId.trim().toUpperCase() : null;
    const token = createAgentToken();
    const createdAt = isoNow();
    return this.store.transaction((draft) => {
      const id = requestedId || `ST-${String(draft.stations.length + 1).padStart(2, "0")}`;
      invariant(!draft.stations.some((station) => station.id === id), 409, "STATION_EXISTS", `工位 ${id} 已存在`);
      const station = {
        id,
        name: input.name.trim(),
        host: nonEmptyString(input.host) ? input.host.trim() : id.toLowerCase(),
        ip: nonEmptyString(input.ip) ? input.ip.trim() : null,
        availability: "offline",
        gpu: nonEmptyString(input.gpu) ? input.gpu.trim() : "未上报",
        gpuCount: Number.isInteger(input.gpuCount) ? input.gpuCount : 0,
        load: null,
        capabilities: Array.isArray(input.capabilities) ? input.capabilities.filter(nonEmptyString) : [],
        agentTokenHash: hashAgentToken(token),
        agentTokenHint: `...${token.slice(-6)}`,
        registeredAt: createdAt,
        registeredBy,
        lastSeenAt: null,
      };
      draft.stations.push(station);
      return { station: publicStation(station), agentToken: token };
    });
  }

  async renameStation(stationId, name, renamedBy = "admin") {
    invariant(nonEmptyString(name), 400, "STATION_NAME_REQUIRED", "必须填写工位名称");
    const normalizedName = name.trim();
    invariant(normalizedName.length <= 80, 400, "STATION_NAME_TOO_LONG", "工位名称不能超过 80 个字符");
    return this.store.transaction((draft) => {
      const station = draft.stations.find((item) => item.id === stationId && !item.deletedAt);
      invariant(station, 404, "STATION_NOT_FOUND", `工位 ${stationId} 不存在`);
      station.name = normalizedName;
      station.renamedAt = isoNow();
      station.renamedBy = renamedBy;
      return publicStation(station);
    });
  }

  async deleteStation(stationId, deletedBy = "admin") {
    const deletedAt = isoNow();
    return this.store.transaction((draft) => {
      const station = draft.stations.find((item) => item.id === stationId);
      invariant(station && !station.deletedAt, 404, "STATION_NOT_FOUND", `工位 ${stationId} 不存在`);
      const activeJob = draft.jobs.find((job) => job.stationId === stationId && activeJobStatuses.has(job.status));
      invariant(!activeJob, 409, "STATION_OCCUPIED", `工位 ${stationId} 正在执行任务，不能删除`, { activeJobId: activeJob?.id });
      const hasHistory = draft.jobs.some((job) => job.stationId === stationId)
        || draft.datasets.some((dataset) => dataset.stationId === stationId)
        || draft.episodes.some((episode) => episode.stationId === stationId);
      draft.sessions?.forEach((session) => {
        if (session.stationId === stationId) session.stationId = null;
      });
      if (hasHistory) {
        station.deletedAt = deletedAt;
        station.deletedBy = deletedBy;
        station.availability = "offline";
        station.agentTokenHash = null;
        station.agentTokenHint = null;
        return { stationId, mode: "disabled", deletedAt };
      }
      draft.stations = draft.stations.filter((item) => item.id !== stationId);
      return { stationId, mode: "deleted", deletedAt };
    });
  }

  async heartbeat(stationId, payload, agentToken = null) {
    invariant(isPlainObject(payload), 400, "INVALID_BODY", "心跳请求必须是 JSON 对象");
    return this.store.transaction((draft) => {
      const station = draft.stations.find((item) => item.id === stationId);
      invariant(station, 404, "STATION_NOT_FOUND", `工位 ${stationId} 不存在`);
      invariant(!station.deletedAt, 404, "STATION_NOT_FOUND", `工位 ${stationId} 不存在`);
      invariant(nonEmptyString(agentToken), 401, "INVALID_AGENT_TOKEN", "工位 Agent 凭证缺失");
      invariant(station.agentTokenHash && hashAgentToken(agentToken) === station.agentTokenHash, 401, "INVALID_AGENT_TOKEN", "工位 Agent 凭证无效");
      if (typeof payload.load === "number") station.load = Math.max(0, Math.min(100, payload.load));
      if (nonEmptyString(payload.host)) station.host = payload.host.trim();
      if (nonEmptyString(payload.ip)) station.ip = payload.ip.trim();
      if (Array.isArray(payload.capabilities)) {
        station.capabilities = payload.capabilities.filter(nonEmptyString);
      }
      if (nonEmptyString(payload.gpu)) station.gpu = payload.gpu.trim();
      if (Number.isInteger(payload.gpuCount) && payload.gpuCount >= 0) station.gpuCount = payload.gpuCount;
      station.availability = "online";
      station.lastSeenAt = isoNow();
      return publicStation(station);
    });
  }

  async updateStationHardware(stationId, payload, agentToken = null) {
    invariant(nonEmptyString(agentToken), 401, "INVALID_AGENT_TOKEN", "工位 Agent 凭证缺失");
    const hardware = validateHardwareReport(payload);
    return this.store.transaction((draft) => {
      const station = draft.stations.find((item) => item.id === stationId && !item.deletedAt);
      invariant(station, 404, "STATION_NOT_FOUND", `工位 ${stationId} 不存在`);
      invariant(station.agentTokenHash && hashAgentToken(agentToken) === station.agentTokenHash, 401, "INVALID_AGENT_TOKEN", "工位 Agent 凭证无效");
      station.hardwareSnapshot = { ...hardware, stationId };
      station.hardwareSummary = { ...hardware.summary, checkedAt: hardware.scannedAt };
      return publicStation(station, { includeHardware: true });
    });
  }

  listJobs(filters = {}) {
    let jobs = this.store.snapshot().jobs;
    if (filters.stationId) jobs = jobs.filter((job) => job.stationId === filters.stationId);
    if (filters.status) jobs = jobs.filter((job) => job.status === filters.status);
    if (filters.kind) jobs = jobs.filter((job) => job.kind === filters.kind);
    return jobs.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  listTrainingJobs(filters = {}) {
    return this.listJobs({ ...filters, kind: "model.training" });
  }

  listModelAssets(filters = {}) {
    let assets = (this.store.snapshot().modelAssets || []).map((asset) => structuredClone(asset));
    if (filters.status) assets = assets.filter((asset) => asset.status === filters.status);
    if (filters.strategy) assets = assets.filter((asset) => asset.strategy === filters.strategy);
    assets.sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
    return assets;
  }

  getModelAsset(modelId) {
    const asset = (this.store.snapshot().modelAssets || []).find((item) => item.id === modelId);
    invariant(asset, 404, "MODEL_NOT_FOUND", `模型 ${modelId} 不存在`);
    return asset;
  }

  async deleteModelAsset(modelId, deletedBy = "operator") {
    const snapshot = this.store.snapshot();
    const asset = this.getModelAsset(modelId);
    const activeDeployment = snapshot.jobs.find((job) => job.kind === "model.deployment" && job.spec?.modelId === asset.id && activeJobStatuses.has(job.status));
    invariant(!activeDeployment, 409, "MODEL_IN_USE", `模型正在部署任务 ${activeDeployment?.id || ""} 中，不能删除`.trim());
    const trashPath = await this.#moveTrainingOutput(asset.outputDir, `model-${asset.id}`);
    return this.store.transaction((draft) => {
      draft.modelAssets = (draft.modelAssets || []).filter((item) => item.id !== asset.id);
      const currentTraining = draft.jobs.find((job) => job.id === asset.trainingJobId);
      if (currentTraining) {
        currentTraining.runtime = { ...(currentTraining.runtime || {}), modelAssetId: null, modelAssetStatus: "deleted", updatedAt: isoNow() };
      }
      draft.trainingTrash ||= [];
      draft.trainingTrash.push({ id: createId("TRASH"), kind: "model.asset", assetId: asset.id, trainingJobId: asset.trainingJobId, originalPath: asset.outputDir, trashPath, deletedAt: isoNow(), deletedBy });
      draft.auditLogs ||= [];
      draft.auditLogs.push({ id: createId("AUD"), action: "model.asset.deleted", actorId: deletedBy, targetId: asset.id, createdAt: isoNow(), data: { trainingJobId: asset.trainingJobId, trashPath } });
      return { modelId: asset.id, trainingJobId: asset.trainingJobId, trashPath };
    });
  }

  async deleteTrainingJob(jobId, deletedBy = "operator") {
    const snapshot = this.store.snapshot();
    const job = this.getJob(jobId);
    invariant(job.kind === "model.training", 404, "TRAINING_NOT_FOUND", "训练任务不存在");
    invariant(!activeJobStatuses.has(job.status), 409, "TRAINING_ACTIVE", "训练任务正在执行，不能删除");
    const asset = (snapshot.modelAssets || []).find((item) => item.trainingJobId === job.id);
    const activeDeployment = snapshot.jobs.find((item) => item.kind === "model.deployment" && item.spec?.modelId === asset?.id && activeJobStatuses.has(item.status));
    invariant(!activeDeployment, 409, "MODEL_IN_USE", `对应模型正在部署任务 ${activeDeployment?.id || ""} 中，不能删除`.trim());
    const outputDir = asset?.outputDir || job.runtime?.outputDir || join(this.trainingRoot, job.id);
    const trashPath = await this.#moveTrainingOutput(outputDir, `training-${job.id}`);
    return this.store.transaction((draft) => {
      draft.jobs = draft.jobs.filter((item) => item.id !== job.id);
      draft.events = (draft.events || []).filter((event) => event.jobId !== job.id);
      draft.modelAssets = (draft.modelAssets || []).filter((item) => item.trainingJobId !== job.id);
      draft.trainingTrash ||= [];
      draft.trainingTrash.push({ id: createId("TRASH"), kind: "model.training", trainingJobId: job.id, modelAssetId: asset?.id || null, originalPath: outputDir, trashPath, deletedAt: isoNow(), deletedBy });
      draft.auditLogs ||= [];
      draft.auditLogs.push({ id: createId("AUD"), action: "model.training.deleted", actorId: deletedBy, targetId: job.id, createdAt: isoNow(), data: { modelAssetId: asset?.id || null, trashPath } });
      return { trainingJobId: job.id, modelAssetId: asset?.id || null, trashPath };
    });
  }

  async #moveTrainingOutput(sourcePath, prefix) {
    const resolvedSource = sourcePath ? resolve(sourcePath) : null;
    if (!resolvedSource || resolvedSource === this.dataRoot || resolvedSource === this.trainingTrashRoot || !isPathWithin(resolvedSource, this.dataRoot)) return null;
    await mkdir(this.trainingTrashRoot, { recursive: true });
    const target = join(this.trainingTrashRoot, `${prefix}-${Date.now()}`);
    await rename(sourcePath, target).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    return target;
  }

  listJobEvents(jobId) {
    this.getJob(jobId);
    return this.store.snapshot().events.filter((event) => event.jobId === jobId).sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  getJob(jobId) {
    const job = this.store.snapshot().jobs.find((item) => item.id === jobId);
    invariant(job, 404, "JOB_NOT_FOUND", `任务 ${jobId} 不存在`);
    return job;
  }

  assertAgentDatasetAccess(datasetId, stationId) {
    const dataset = this.store.snapshot().datasets.find((item) => item.id === datasetId);
    invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${datasetId} 不存在`);
    invariant(dataset.stationId === stationId, 403, "STATION_BINDING_MISMATCH", "Agent 只能访问自身工位的数据集");
    return dataset;
  }

  listDatasets(filters = {}) {
    const snapshot = this.store.snapshot();
    const jobsById = new Map((snapshot.jobs || []).map((job) => [job.id, job]));
    const datasetsById = new Map((snapshot.datasets || []).map((dataset) => [dataset.id, dataset]));
    let datasets = snapshot.datasets.map((dataset) => decorateDataset(dataset, jobsById, datasetsById));
    if (filters.stationId) datasets = datasets.filter((dataset) => dataset.stationId === filters.stationId);
    if (filters.status) datasets = datasets.filter((dataset) => dataset.status === filters.status);
    if (filters.q) {
      const query = String(filters.q).trim().toLowerCase();
      datasets = datasets.filter((dataset) => `${dataset.id} ${dataset.name || ""} ${dataset.jobId || ""} ${dataset.taskName || ""} ${dataset.stationId || ""}`.toLowerCase().includes(query));
    }
    if (filters.jobId) datasets = datasets.filter((dataset) => dataset.jobId === filters.jobId);
    if (filters.from) datasets = datasets.filter((dataset) => dataset.createdAt >= filters.from);
    if (filters.to) datasets = datasets.filter((dataset) => dataset.createdAt <= filters.to);
    const sort = filters.sort || "createdAt";
    const direction = filters.order === "asc" ? 1 : -1;
    datasets.sort((left, right) => {
      const leftValue = sort === "episodeCount" ? Number(left.episodeCount || 0) : sort === "sizeBytes" ? Number(left.manifest?.totalBytes || 0) : String(left[sort] || "");
      const rightValue = sort === "episodeCount" ? Number(right.episodeCount || 0) : sort === "sizeBytes" ? Number(right.manifest?.totalBytes || 0) : String(right[sort] || "");
      return (leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0) * direction;
    });
    if (!filters.page && !filters.pageSize) return datasets;
    const pageSize = Math.min(100, Math.max(1, Number(filters.pageSize) || 20));
    const page = Math.max(1, Number(filters.page) || 1);
    return { items: datasets.slice((page - 1) * pageSize, page * pageSize), total: datasets.length, page, pageSize };
  }

  listEpisodes(filters = {}) {
    const snapshot = this.store.snapshot();
    const jobsById = new Map((snapshot.jobs || []).map((job) => [job.id, job]));
    const datasetsById = new Map((snapshot.datasets || []).map((dataset) => [dataset.id, dataset]));
    let episodes = snapshot.episodes.map((episode) => {
      const dataset = datasetsById.get(episode.datasetId);
      const decorated = decorateDataset(dataset, jobsById, datasetsById);
      return {
        ...episode,
        datasetName: dataset?.name || null,
        dataKind: decorated.dataKind,
        dataKindLabel: decorated.dataKindLabel,
        sourceDatasetId: decorated.sourceDatasetId || null,
        sourceDatasetName: decorated.sourceDatasetName,
        sourceDataKind: decorated.sourceDataKind,
        sourceDataKindLabel: decorated.sourceDataKindLabel,
        conversionPolicy: decorated.conversionPolicy,
      };
    });
    if (filters.source === "original") {
      episodes = episodes.filter((episode) => {
        const dataset = datasetsById.get(episode.datasetId);
        return !dataset?.sourceDatasetId
          && dataset?.storage?.class !== "derived"
          && !dataset?.conversionId
          && !dataset?.manifest?.conversion?.sourceDatasetId;
      });
    }
    if (filters.datasetId) episodes = episodes.filter((episode) => episode.datasetId === filters.datasetId);
    if (filters.jobId) episodes = episodes.filter((episode) => episode.jobId === filters.jobId);
    if (filters.stationId) episodes = episodes.filter((episode) => episode.stationId === filters.stationId);
    if (filters.quality) episodes = episodes.filter((episode) => episode.quality === filters.quality);
    episodes.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    if (!filters.page && !filters.pageSize) return episodes;
    const pageSize = Math.min(100, Math.max(1, Number(filters.pageSize) || 20));
    const page = Math.max(1, Number(filters.page) || 1);
    return { items: episodes.slice((page - 1) * pageSize, page * pageSize), total: episodes.length, page, pageSize };
  }

  async createCollection(input, requestedBy = "operator", requestedByName = null) {
    this.#validateCollection(input);
    const overrides = normalizeRobotwinOverrides(input.spec.overrides);
    const collectionMode = input.spec.collectionMode || (this.executionMode === "agent" ? "agent" : "manual");
    const createdAt = isoNow();
    const jobId = createId("COL");
    const datasetId = createId("DS");
    await this.storage?.reserveJobCapacity({
      jobId,
      datasetId,
      stationId: input.stationId,
      bytes: input.spec.episodeCount * this.estimatedEpisodeBytes,
    });
    let job;
    try {
      job = await this.store.transaction((draft) => {
        const station = draft.stations.find((item) => item.id === input.stationId);
        invariant(station, 404, "STATION_NOT_FOUND", `工位 ${input.stationId} 不存在`);
        if (collectionMode === "agent") {
          const heartbeatActive = station.lastSeenAt
            && Date.now() - new Date(station.lastSeenAt).getTime() <= this.heartbeatTimeoutMs;
          invariant(station.availability !== "offline" && heartbeatActive, 409, "STATION_OFFLINE", `工位 ${input.stationId} 当前离线`);
          invariant(station.capabilities.includes("robotwin.collection"), 409, "CAPABILITY_UNAVAILABLE", "该工位不支持 RoboTwin 仿真采集");
        }
        this.#assertStationAvailable(draft, input.stationId);

        const nextJob = {
          id: jobId,
          kind: "robotwin.collection",
          stationId: input.stationId,
          name: input.name.trim(),
          requestedBy,
          requestedByName: requesterName(draft, requestedBy, requestedByName),
          status: "queued",
          progress: { completed: 0, target: input.spec.episodeCount, percent: 0 },
          spec: {
            taskName: input.spec.taskName,
            taskConfig: input.spec.taskConfig,
            gpuId: input.spec.gpuId,
            episodeCount: input.spec.episodeCount,
            collectionMode,
            overrides,
          },
          datasetId,
          createdAt,
          updatedAt: createdAt,
          startedAt: null,
          endedAt: null,
          error: null,
        };
        draft.jobs.push(nextJob);
        draft.datasets.push({
          id: datasetId,
          jobId,
          stationId: input.stationId,
          name: input.name.trim(),
          provider: "robotwin",
          requestedBy,
          requestedByName: requesterName(draft, requestedBy, requestedByName),
          status: "collecting",
          taskName: input.spec.taskName,
          taskConfig: input.spec.taskConfig,
          configOverrides: structuredClone(overrides),
          episodeCount: 0,
          storage: { backend: "local", rootPath: null },
          createdAt,
          updatedAt: createdAt,
        });
        appendEvent(draft, nextJob, { type: "job.created", message: "仿真采集任务已创建" });
        return nextJob;
      });
    } catch (error) {
      await this.storage?.releaseJobCapacity(jobId);
      throw error;
    }

    const useAgent = job.spec.collectionMode === "agent"
      || (!job.spec.collectionMode && this.executionMode === "agent");
    if (!useAgent) {
      void this.adapter.startCollection(job, (event) => this.reportJobEvent(job.id, event))
        .catch((error) => this.reportJobEvent(job.id, {
          status: "failed",
          message: error instanceof Error ? error.message : String(error),
        }));
    }
    return job;
  }

  async createLerobotCollection(input, requestedBy = "operator", requestedByName = null) {
    this.#validateLerobotCollection(input);
    const mode = input.spec.mode || "manual_teaching";
    const createdAt = isoNow();
    const jobId = createId("LRC");
    const datasetId = createId("DS");
    await this.storage?.reserveJobCapacity({
      jobId,
      datasetId,
      stationId: input.stationId,
      bytes: input.spec.episodeCount * this.estimatedEpisodeBytes,
    });
    try {
      return await this.store.transaction((draft) => {
        const station = draft.stations.find((item) => item.id === input.stationId && !item.deletedAt);
        invariant(station, 404, "STATION_NOT_FOUND", `工位 ${input.stationId} 不存在`);
        const heartbeatActive = station.lastSeenAt
          && Date.now() - new Date(station.lastSeenAt).getTime() <= this.heartbeatTimeoutMs;
        invariant(station.availability !== "offline" && heartbeatActive, 409, "STATION_OFFLINE", `工位 ${input.stationId} 当前离线`);
        invariant(station.capabilities.includes("lerobot.collection"), 409, "CAPABILITY_UNAVAILABLE", "该工位不支持 LeRobot 采集");
        invariant(station.hardwareSummary?.checkedAt && Date.now() - new Date(station.hardwareSummary.checkedAt).getTime() <= 60000, 409, "HARDWARE_STATUS_STALE", "硬件状态已过期，请等待 Agent 重新检测");
        const follower = station.hardwareSnapshot?.devices?.find((device) => device.kind === "robot" && device.role === "follower");
        const leader = station.hardwareSnapshot?.devices?.find((device) => device.kind === "robot" && device.role === "leader");
        const readyCameras = station.hardwareSnapshot?.devices?.filter((device) => device.kind === "camera" && device.ready) || [];
        invariant(follower?.ready, 409, "FOLLOWER_NOT_READY", "Panthera Follower 尚未就绪，不能开始采集");
        invariant(mode !== "teleoperation" || leader?.ready, 409, "LEADER_NOT_READY", "Panthera Leader 尚未就绪，不能开始主从摇操采集");
        invariant(readyCameras.length > 0, 409, "CAMERA_NOT_READY", "没有可用的采集相机，不能开始采集");
        this.#assertStationAvailable(draft, input.stationId);
        const job = {
          id: jobId,
          kind: "lerobot.collection",
          stationId: input.stationId,
          name: input.name.trim(),
          requestedBy,
          requestedByName: requesterName(draft, requestedBy, requestedByName),
          status: "queued",
          progress: { completed: 0, target: input.spec.episodeCount, percent: 0 },
          spec: {
            mode,
            singleTask: input.spec.singleTask.trim(),
            episodeCount: input.spec.episodeCount,
            episodeTimeS: Number(input.spec.episodeTimeS),
            resetTimeS: Number(input.spec.resetTimeS),
            fps: Number(input.spec.fps),
            video: input.spec.video !== false,
            cameraMapping: normalizeCameraMapping(input.spec.cameraMapping),
          },
          runtime: { phase: "connecting", episodeIndex: 0, cameras: [], updatedAt: createdAt },
          controls: [],
          datasetId,
          createdAt,
          updatedAt: createdAt,
          startedAt: null,
          endedAt: null,
          error: null,
        };
        draft.jobs.push(job);
        draft.datasets.push({
          id: datasetId,
          jobId,
          stationId: input.stationId,
          name: input.name.trim(),
          provider: "lerobot",
          format: "lerobot-v3",
          requestedBy,
          requestedByName: requesterName(draft, requestedBy, requestedByName),
          status: "collecting",
          taskName: input.spec.singleTask.trim(),
          taskConfig: mode,
          episodeCount: 0,
          storage: { backend: "local", rootPath: null },
          createdAt,
          updatedAt: createdAt,
        });
        appendEvent(draft, job, {
          type: "job.created",
          message: mode === "teleoperation" ? "LeRobot 主从摇操采集任务已创建" : "LeRobot 单臂手动示教任务已创建",
        });
        return job;
      });
    } catch (error) {
      await this.storage?.releaseJobCapacity(jobId);
      throw error;
    }
  }

  async queueLerobotControl(jobId, input, requestedBy = "operator") {
    invariant(isPlainObject(input) && lerobotControlCommands.has(input.command), 400, "INVALID_LEROBOT_CONTROL", "LeRobot 控制命令无效");
    return this.store.transaction((draft) => {
      const job = draft.jobs.find((item) => item.id === jobId);
      invariant(job, 404, "JOB_NOT_FOUND", `任务 ${jobId} 不存在`);
      invariant(["lerobot.collection", "model.deployment"].includes(job.kind), 409, "INVALID_JOB_KIND", "该任务不是可控制的 LeRobot 任务");
      invariant(["preparing", "running"].includes(job.status), 409, "JOB_NOT_ACTIVE", "LeRobot 任务当前不可控制");
      if (job.kind === "model.deployment") {
        invariant(input.command === "stop_deployment", 400, "INVALID_DEPLOYMENT_CONTROL", "模型部署只支持停止命令");
      }
      invariant(!job.runtime?.pendingControl, 409, "LEROBOT_CONTROL_PENDING", "上一条控制命令仍在处理中");
      const phase = job.runtime?.phase;
      if (job.kind === "lerobot.collection" && input.command === "start_episode") invariant(phase === "ready", 409, "LEROBOT_NOT_READY", "当前不能开始 Episode");
      if (job.kind === "lerobot.collection" && ["end_episode", "rerecord_episode"].includes(input.command)) invariant(phase === "recording", 409, "LEROBOT_NOT_RECORDING", "当前没有正在录制的 Episode");
      const sequence = Number(job.controls?.at(-1)?.sequence || 0) + 1;
      const control = { sequence, command: input.command, requestedBy, createdAt: isoNow() };
      job.controls ||= [];
      job.controls.push(control);
      if (job.controls.length > 100) job.controls.splice(0, job.controls.length - 100);
      job.updatedAt = control.createdAt;
      job.runtime = { ...(job.runtime || {}), pendingControl: input.command, updatedAt: control.createdAt };
      if (input.command === "stop_recording" || input.command === "stop_deployment") job.runtime.stopRequested = true;
      appendEvent(draft, job, { type: "lerobot.control.queued", message: `已发送控制命令：${input.command}` });
      return { jobId, ...control };
    });
  }

  getAgentLerobotControls(jobId, stationId, after = 0) {
    const job = this.getJob(jobId);
    invariant(job.stationId === stationId, 403, "STATION_BINDING_MISMATCH", "Agent 只能读取自身工位的任务控制命令");
    invariant(["lerobot.collection", "model.deployment"].includes(job.kind), 409, "INVALID_JOB_KIND", "该任务不是可控制的 LeRobot 任务");
    return (job.controls || []).filter((control) => control.sequence > Number(after || 0));
  }

  async createHardwareDiscovery(input, requestedBy = "admin", requestedByName = null) {
    invariant(isPlainObject(input), 400, "INVALID_BODY", "硬件识别请求必须是 JSON 对象");
    invariant(nonEmptyString(input.stationId), 400, "STATION_REQUIRED", "必须选择执行识别的工位");
    const createdAt = isoNow();
    const jobId = createId("HW");
    return this.store.transaction((draft) => {
      const station = draft.stations.find((item) => item.id === input.stationId && !item.deletedAt);
      invariant(station, 404, "STATION_NOT_FOUND", `工位 ${input.stationId} 不存在`);
      const heartbeatActive = station.lastSeenAt
        && Date.now() - new Date(station.lastSeenAt).getTime() <= this.heartbeatTimeoutMs;
      invariant(station.availability !== "offline" && heartbeatActive, 409, "STATION_OFFLINE", `工位 ${input.stationId} 当前离线`);
      invariant(station.capabilities.includes("hardware.discovery"), 409, "CAPABILITY_UNAVAILABLE", "该工位不支持硬件识别");
      this.#assertStationAvailable(draft, input.stationId);
      const job = {
        id: jobId,
        kind: "hardware.discovery",
        stationId: input.stationId,
        name: nonEmptyString(input.name) ? input.name.trim() : `工位 ${input.stationId} 硬件识别`,
        requestedBy,
        requestedByName: requesterName(draft, requestedBy, requestedByName),
        status: "queued",
        progress: { completed: 0, target: 1, percent: 0 },
        spec: { verifyCommunication: input.verifyCommunication !== false, verifyCameraFrame: input.verifyCameraFrame !== false },
        datasetId: null,
        createdAt,
        updatedAt: createdAt,
        startedAt: null,
        endedAt: null,
        error: null,
      };
      draft.jobs.push(job);
      appendEvent(draft, job, { type: "job.created", message: "硬件识别任务已创建" });
      return job;
    });
  }

  async createReplay(input, requestedBy = "operator", requestedByName = null) {
    invariant(isPlainObject(input), 400, "INVALID_BODY", "回放请求必须是 JSON 对象");
    invariant(nonEmptyString(input.episodeId), 400, "EPISODE_REQUIRED", "必须选择一条轨迹");
    invariant(nonEmptyString(input.stationId), 400, "STATION_REQUIRED", "必须选择执行回放的工位");
    const renderFrequency = Number(input.renderFrequency ?? this.getCatalog().replay.renderFrequency.default);
    invariant(Number.isInteger(renderFrequency) && renderFrequency >= 1 && renderFrequency <= 120, 400, "INVALID_RENDER_FREQUENCY", "回放渲染频率必须为 1 到 120 的整数");

    const createdAt = isoNow();
    const jobId = createId("REP");
    const job = await this.store.transaction((draft) => {
      const episode = draft.episodes.find((item) => item.id === input.episodeId);
      invariant(episode, 404, "EPISODE_NOT_FOUND", `轨迹 ${input.episodeId} 不存在`);
      const station = draft.stations.find((item) => item.id === input.stationId);
      invariant(station, 404, "STATION_NOT_FOUND", `工位 ${input.stationId} 不存在`);
      invariant(station.availability !== "offline", 409, "STATION_OFFLINE", `工位 ${input.stationId} 当前离线`);
      invariant(station.capabilities.includes("robotwin.replay"), 409, "CAPABILITY_UNAVAILABLE", "该工位不支持 SAPIEN 回放");
      this.#assertStationAvailable(draft, input.stationId);

      const nextJob = {
        id: jobId,
        kind: "robotwin.replay",
        stationId: input.stationId,
        name: `回放 ${episode.id}`,
        requestedBy,
        requestedByName: requesterName(draft, requestedBy, requestedByName),
        status: "queued",
        progress: { completed: 0, target: 1, percent: 0 },
        spec: {
          episodeId: episode.id,
          renderFrequency,
          holdViewer: input.holdViewer !== false,
        },
        createdAt,
        updatedAt: createdAt,
        startedAt: null,
        endedAt: null,
        error: null,
      };
      draft.jobs.push(nextJob);
      appendEvent(draft, nextJob, { type: "job.created", message: "轨迹回放任务已创建" });
      return nextJob;
    });

    if (this.executionMode !== "agent") {
      void this.adapter.startReplay(job, (event) => this.reportJobEvent(job.id, event))
        .catch((error) => this.reportJobEvent(job.id, {
          status: "failed",
          message: error instanceof Error ? error.message : String(error),
        }));
    }
    return job;
  }

  async inspectDatasetForPolicy(datasetId, policyId, options = {}) {
    return this.storage.inspectDatasetForPolicy(datasetId, policyId, options);
  }

  async createDatasetConversion(input, requestedBy = "operator", requestedByName = null) {
    invariant(isPlainObject(input), 400, "INVALID_BODY", "数据转换请求必须是 JSON 对象");
    invariant(nonEmptyString(input.datasetId), 400, "DATASET_REQUIRED", "必须选择源数据集");
    invariant(nonEmptyString(input.strategy), 400, "POLICY_REQUIRED", "必须选择训练策略");
    const policy = getPolicy(input.strategy);
    invariant(policy, 400, "POLICY_NOT_SUPPORTED", `当前版本未登记策略：${input.strategy}`);
    const fps = input.fps === undefined || input.fps === null || input.fps === "" ? null : Number(input.fps);
    invariant(fps === null || (Number.isInteger(fps) && fps > 0 && fps <= 240), 400, "INVALID_FPS", "fps 必须是 1 到 240 之间的整数");
    const preflight = await this.storage.inspectDatasetForPolicy(input.datasetId.trim(), policy.id, { fps });
    invariant(preflight.status === "compatible", 422, preflight.code || "DATASET_NOT_CONVERTIBLE", preflight.message, {
      sourceDatasetId: input.datasetId,
      strategy: policy.id,
      missing: preflight.missing,
      warnings: preflight.warnings,
    });
    const createdAt = isoNow();
    const effectiveFps = preflight.fps || fps;
    const jobId = createId("CON");
    const conversionId = jobId;
    const outputDatasetId = createId("DS");
    const job = await this.store.transaction((draft) => {
      const source = draft.datasets.find((item) => item.id === input.datasetId);
      invariant(source, 404, "DATASET_NOT_FOUND", `数据集 ${input.datasetId} 不存在`);
      invariant(source.status === "ready", 409, "DATASET_NOT_READY", "只有已就绪数据集可以转换");
      const nextJob = {
        id: jobId,
        kind: "dataset.conversion",
        stationId: null,
        name: nonEmptyString(input.name) ? input.name.trim() : `${source.name || source.id} → ${policy.label}`,
        requestedBy,
        requestedByName: requesterName(draft, requestedBy, requestedByName),
        status: "queued",
        progress: { completed: 0, target: 1, percent: 0 },
        spec: {
          sourceDatasetId: source.id,
          outputDatasetId,
          conversionId,
          strategy: policy.id,
          fps: effectiveFps,
          lerobotPolicy: policy.lerobotPolicy,
          preflight,
        },
        datasetId: null,
        createdAt,
        updatedAt: createdAt,
        startedAt: null,
        endedAt: null,
        error: null,
      };
      draft.jobs.push(nextJob);
      appendEvent(draft, nextJob, { type: "job.created", message: `已通过 ${policy.label} 数据契约检查，等待转换` });
      return nextJob;
    });
    void this.#runDatasetConversion(job);
    return { ...job, preflight };
  }

  async createModelTraining(input, requestedBy = "operator", requestedByName = null) {
    invariant(isPlainObject(input), 400, "INVALID_BODY", "模型训练请求必须是 JSON 对象");
    invariant(nonEmptyString(input.name), 400, "NAME_REQUIRED", "必须填写训练名称");
    invariant(nonEmptyString(input.datasetId), 400, "DATASET_REQUIRED", "必须选择训练数据集");
    invariant(nonEmptyString(input.strategy), 400, "POLICY_REQUIRED", "必须选择训练策略");
    const policy = getPolicy(input.strategy);
    invariant(policy, 400, "POLICY_NOT_SUPPORTED", `当前版本未登记策略：${input.strategy}`);
    const snapshot = this.store.snapshot();
    const dataset = snapshot.datasets.find((item) => item.id === input.datasetId.trim());
    invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${input.datasetId} 不存在`);
    invariant(dataset.status === "ready", 409, "DATASET_NOT_READY", "只有已就绪数据集可以训练");
    const converted = Boolean(dataset.sourceDatasetId || dataset.storage?.class === "derived" || dataset.conversionId || dataset.manifest?.conversion?.sourceDatasetId);
    invariant(converted, 422, "DATASET_NOT_CONVERTED", "训练必须使用已转换的独立 LeRobot 数据，请先完成数据转换");
    const datasetPolicy = dataset.strategy || dataset.manifest?.conversion?.strategy || null;
    invariant(datasetPolicy === policy.id, 422, "POLICY_DATASET_MISMATCH", `当前数据集已转换为 ${datasetPolicy || "未知策略"}，不能直接用于 ${policy.label} 训练`);
    const params = isPlainObject(input.params) ? structuredClone(input.params) : {};
    const taskDescription = nonEmptyString(input.taskDescription)
      ? input.taskDescription.trim().slice(0, 256)
      : (dataset.taskName || dataset.name || "未说明任务");
    const createdAt = isoNow();
    const jobId = createId("TRN");
    const job = await this.store.transaction((draft) => {
      const nextJob = {
        id: jobId,
        kind: "model.training",
        stationId: null,
        name: input.name.trim(),
        requestedBy,
        requestedByName: requesterName(draft, requestedBy, requestedByName),
        status: "queued",
        progress: { completed: 0, target: 1, percent: 0 },
        spec: {
          datasetId: dataset.id,
          sourceDatasetId: dataset.sourceDatasetId || dataset.manifest?.conversion?.sourceDatasetId || null,
          strategy: policy.id,
          lerobotPolicy: policy.lerobotPolicy,
          params,
          taskDescription,
          executor: "lerobot-v0.6.1",
        },
        datasetId: dataset.id,
        runtime: { executorStatus: this.lerobotPython ? "queued" : "not_configured", logs: [] },
        createdAt,
        updatedAt: createdAt,
        startedAt: null,
        endedAt: null,
        error: null,
      };
      draft.jobs.push(nextJob);
      appendEvent(draft, nextJob, { type: "training.created", message: this.lerobotPython ? "训练任务已登记，等待 LeRobot 执行器启动" : "训练任务已登记，等待 LeRobot 训练执行器" });
      return nextJob;
    });
    if (this.lerobotPython) void this.#runModelTraining(job);
    return job;
  }

  async createModelDeployment(input, requestedBy = "operator", requestedByName = null) {
    invariant(isPlainObject(input), 400, "INVALID_BODY", "模型部署请求必须是 JSON 对象");
    invariant(nonEmptyString(input.modelId), 400, "MODEL_REQUIRED", "必须选择一个模型版本");
    invariant(nonEmptyString(input.stationId), 400, "STATION_REQUIRED", "必须选择部署工位");
    invariant(nonEmptyString(input.task), 400, "TASK_REQUIRED", "必须填写部署任务描述");
    invariant(input.confirmMotion === true, 400, "MOTION_CONFIRMATION_REQUIRED", "启动真实机械臂前必须明确确认允许运动");
    const model = this.getModelAsset(input.modelId.trim());
    invariant(model.status === "ready", 409, "MODEL_NOT_READY", "当前模型版本不可部署");
    invariant(isPathWithin(resolve(model.checkpointPath), this.dataRoot), 422, "MODEL_PATH_UNSAFE", "模型权重路径不在平台数据目录内");
    await access(model.checkpointPath).catch(() => invariant(false, 409, "MODEL_ARTIFACT_MISSING", "模型权重文件已不存在，请重新训练或重新登记模型"));
    const stationId = input.stationId.trim().toUpperCase();
    const task = input.task.trim().slice(0, 512);
    const duration = Number(input.duration ?? 60);
    const fps = Number(input.fps ?? 30);
    const device = nonEmptyString(input.device) && input.device.trim().toLowerCase() !== "auto" ? input.device.trim() : null;
    invariant(Number.isFinite(duration) && duration >= 1 && duration <= 3600, 400, "INVALID_DURATION", "部署时长必须为 1 到 3600 秒");
    invariant(Number.isFinite(fps) && fps >= 1 && fps <= 60, 400, "INVALID_FPS", "部署帧率必须为 1 到 60");
    const cameraMapping = normalizeCameraMapping(input.cameraMapping);
    const createdAt = isoNow();
    const jobId = createId("DEP");
    return this.store.transaction((draft) => {
      const station = draft.stations.find((item) => item.id === stationId && !item.deletedAt);
      invariant(station, 404, "STATION_NOT_FOUND", `工位 ${stationId} 不存在`);
      const heartbeatActive = station.lastSeenAt && Date.now() - new Date(station.lastSeenAt).getTime() <= this.heartbeatTimeoutMs;
      invariant(station.availability !== "offline" && heartbeatActive, 409, "STATION_OFFLINE", `工位 ${stationId} 当前离线`);
      invariant(station.capabilities.includes("lerobot.deployment") || station.capabilities.includes("lerobot.rollout"), 409, "CAPABILITY_UNAVAILABLE", "该工位不支持 LeRobot 模型部署");
      invariant(station.hardwareSummary?.checkedAt && Date.now() - new Date(station.hardwareSummary.checkedAt).getTime() <= 60000, 409, "HARDWARE_STATUS_STALE", "硬件状态已过期，请等待 Agent 重新检测");
      const follower = station.hardwareSnapshot?.devices?.find((item) => item.kind === "robot" && item.role === "follower");
      const cameras = station.hardwareSnapshot?.devices?.filter((item) => item.kind === "camera" && item.ready) || [];
      invariant(follower?.ready, 409, "FOLLOWER_NOT_READY", "Panthera Follower 尚未就绪，不能部署模型");
      invariant(cameras.length > 0, 409, "CAMERA_NOT_READY", "没有可用相机，不能部署模型");
      this.#assertStationAvailable(draft, stationId);
      const job = {
        id: jobId,
        kind: "model.deployment",
        stationId,
        name: nonEmptyString(input.name) ? input.name.trim() : `${model.name} · 部署`,
        requestedBy,
        requestedByName: requesterName(draft, requestedBy, requestedByName),
        status: "queued",
        progress: { completed: 0, target: 1, percent: 0 },
        spec: {
          modelId: model.id,
          modelName: model.name,
          strategy: model.strategy,
          checkpointPath: model.checkpointPath,
          task,
          duration,
          fps,
          device,
          cameraMapping,
          motionAuthorized: true,
          executor: "lerobot-rollout-v0.6.1",
        },
        runtime: { phase: "queued", executorStatus: "queued", updatedAt: createdAt },
        controls: [],
        datasetId: null,
        createdAt,
        updatedAt: createdAt,
        startedAt: null,
        endedAt: null,
        error: null,
      };
      draft.jobs.push(job);
      appendEvent(draft, job, { type: "deployment.created", message: `已选择模型 ${model.name}，等待工位 Agent 启动` });
      return job;
    });
  }

  async #runDatasetConversion(job) {
    try {
      await this.reportJobEvent(job.id, { status: "running", message: "正在复制并登记独立的 LeRobot 转换产物" });
      const dataset = await this.storage.convertDataset({
        sourceDatasetId: job.spec.sourceDatasetId,
        outputDatasetId: job.spec.outputDatasetId,
        conversionId: job.spec.conversionId,
        policyId: job.spec.strategy,
        fps: job.spec.fps,
        jobId: job.id,
        requestedBy: job.requestedBy,
        requestedByName: job.requestedByName,
      });
      await this.store.transaction((draft) => {
        const current = draft.jobs.find((item) => item.id === job.id);
        if (current) current.datasetId = dataset.id;
        return current;
      });
      await this.reportJobEvent(job.id, { status: "completed", message: `转换完成，产物已写入独立目录 ${dataset.id}` });
    } catch (error) {
      await this.reportJobEvent(job.id, {
        status: "failed",
        code: error.code || "DATASET_CONVERSION_FAILED",
        message: error.message || String(error),
      }).catch(() => undefined);
    }
  }

  async #registerModelAsset(job, outputDir) {
    const snapshot = this.store.snapshot();
    const dataset = snapshot.datasets.find((item) => item.id === (job.spec?.datasetId || job.datasetId));
    const sourceDataset = dataset?.sourceDatasetId ? snapshot.datasets.find((item) => item.id === dataset.sourceDatasetId) : null;
    const taskName = dataset?.taskName || sourceDataset?.taskName || null;
    const purpose = nonEmptyString(job.spec?.taskDescription)
      ? job.spec.taskDescription.trim().slice(0, 256)
      : taskName || dataset?.name || sourceDataset?.name || "未说明任务";
    const existing = (snapshot.modelAssets || []).find((asset) => asset.trainingJobId === job.id);
    const datasetName = dataset?.name || dataset?.taskName || dataset?.id || null;
    const sourceDatasetName = sourceDataset?.name || null;
    if (existing && existing.purpose && existing.taskName && existing.datasetName === datasetName && existing.sourceDatasetName === sourceDatasetName) return existing;
    if (existing) {
      return this.store.transaction((draft) => {
        const current = draft.modelAssets.find((asset) => asset.id === existing.id);
        if (!current) return existing;
        current.purpose ||= purpose;
        current.taskName ||= taskName;
        current.datasetName ||= datasetName;
        current.sourceDatasetName ||= sourceDatasetName;
        current.updatedAt = isoNow();
        return current;
      });
    }
    const checkpointPath = await findTrainingCheckpoint(outputDir);
    if (!checkpointPath || !isPathWithin(resolve(checkpointPath), this.dataRoot)) return null;
    let config = {};
    try {
      config = JSON.parse(await readFile(join(checkpointPath, "config.json"), "utf8"));
    } catch {
      config = {};
    }
    const createdAt = isoNow();
    const assetId = createId("MDL");
    return this.store.transaction((draft) => {
      draft.modelAssets ||= [];
      const duplicate = draft.modelAssets.find((asset) => asset.trainingJobId === job.id);
      if (duplicate) return duplicate;
      const asset = {
        id: assetId,
        name: job.name,
        version: "v1",
        status: "ready",
        strategy: job.spec?.strategy || job.spec?.lerobotPolicy || null,
        lerobotPolicy: job.spec?.lerobotPolicy || job.spec?.strategy || null,
        purpose,
        taskName,
        datasetName,
        sourceDatasetName,
        trainingJobId: job.id,
        datasetId: job.spec?.datasetId || job.datasetId || null,
        checkpointPath,
        checkpointRelativePath: checkpointPath.startsWith(`${this.dataRoot}${sep}`) ? checkpointPath.slice(this.dataRoot.length + 1) : checkpointPath,
        outputDir,
        policyConfig: {
          type: config.type || null,
          device: config.device || null,
          inputFeatures: Object.keys(config.input_features || config.inputFeatures || {}),
          outputFeatures: Object.keys(config.output_features || config.outputFeatures || {}),
        },
        createdAt,
        updatedAt: createdAt,
      };
      draft.modelAssets.push(asset);
      const current = draft.jobs.find((item) => item.id === job.id);
      if (current) {
        current.runtime = { ...(current.runtime || {}), modelAssetId: asset.id, modelAssetStatus: "ready", updatedAt: createdAt };
      }
      return asset;
    });
  }

  async #runModelTraining(job) {
    const runtime = {
      child: null,
      stopRequested: false,
      reportQueue: Promise.resolve(),
      outputDir: join(this.trainingRoot, job.id),
      lineBuffer: "",
    };
    this.trainingRuntimes.set(job.id, runtime);
    const report = (event) => {
      runtime.reportQueue = runtime.reportQueue.then(() => this.reportJobEvent(job.id, event)).catch(() => undefined);
      return runtime.reportQueue;
    };
    const reportLog = (line) => {
      const message = String(line || "").trimEnd();
      if (!message) return;
      void report({ type: "training.log", message: message.slice(0, 2000) });
    };
    const consumeChunk = (chunk) => {
      runtime.lineBuffer += String(chunk);
      const lines = runtime.lineBuffer.split(/\r?\n/);
      runtime.lineBuffer = lines.pop() || "";
      lines.forEach(reportLog);
    };
    try {
      const current = this.getJob(job.id);
      if (current.status !== "queued") {
        if (current.status === "stopping") await report({ status: "cancelled", runtime: { executorStatus: "stopped" }, message: "训练任务尚未启动，已取消" });
        return;
      }
      const dataset = this.store.snapshot().datasets.find((item) => item.id === job.spec?.datasetId);
      invariant(dataset, 404, "DATASET_NOT_FOUND", `训练数据集 ${job.spec?.datasetId || ""} 不存在`);
      invariant(dataset.storage?.backend !== "s3", 422, "REMOTE_DATASET_UNSUPPORTED", "当前训练执行器需要本地数据集");
      const datasetRoot = resolve(dataset.storage?.rootPath || join(this.dataRoot, "datasets", dataset.id));
      invariant(isPathWithin(datasetRoot, this.dataRoot), 422, "DATASET_PATH_UNSAFE", "训练数据集路径不在平台数据目录内");
      await access(datasetRoot);
      await mkdir(this.trainingRoot, { recursive: true });
      await report({ status: "preparing", type: "training.executor", runtime: { executorStatus: "preparing", outputDir: runtime.outputDir }, message: "正在准备 LeRobot 训练环境" });
      if (this.getJob(job.id).status !== "preparing") return;

      const params = isPlainObject(job.spec?.params) ? job.spec.params : {};
      const args = [
        "-u",
        "-m",
        "lerobot.scripts.lerobot_train",
        `--dataset.repo_id=local/${dataset.id}`,
        `--dataset.root=${datasetRoot}`,
        `--policy.type=${job.spec.lerobotPolicy || job.spec.strategy}`,
        `--output_dir=${runtime.outputDir}`,
        `--job_name=${job.id}`,
        `--batch_size=${Number.isInteger(Number(params.batchSize)) ? Number(params.batchSize) : 8}`,
        `--steps=${Number.isInteger(Number(params.steps)) ? Number(params.steps) : 1000}`,
        `--log_freq=${Number.isInteger(Number(params.logFreq)) ? Number(params.logFreq) : 100}`,
        "--save_checkpoint=true",
        "--policy.push_to_hub=false",
        "--num_workers=0",
        "--wandb.enable=false",
        "--job.target=local",
      ];
      if (nonEmptyString(params.learningRate)) args.push(`--policy.optimizer_lr=${params.learningRate.trim()}`);
      if (nonEmptyString(params.device)) args.push(`--policy.device=${params.device.trim()}`);
      runtime.child = spawn(this.lerobotPython, args, {
        cwd: this.lerobotRoot || process.cwd(),
        env: { ...process.env, PYTHONUNBUFFERED: "1", HF_LEROBOT_HOME: join(runtime.outputDir, "hf-home") },
        stdio: ["ignore", "pipe", "pipe"],
      });
      runtime.child.stdout?.on("data", consumeChunk);
      runtime.child.stderr?.on("data", consumeChunk);
      runtime.child.on("error", (error) => reportLog(`训练进程启动失败：${error.message}`));
      await report({ status: "running", type: "training.started", runtime: { executorStatus: "running", outputDir: runtime.outputDir }, message: `LeRobot ${job.spec.lerobotPolicy || job.spec.strategy} 训练已启动` });
      const exit = await new Promise((resolveExit) => runtime.child.once("close", (code, signal) => resolveExit({ code, signal })));
      if (runtime.lineBuffer) {
        reportLog(runtime.lineBuffer);
        runtime.lineBuffer = "";
      }
      await runtime.reportQueue;
      const currentAfterExit = this.getJob(job.id);
      if (runtime.stopRequested || currentAfterExit.status === "stopping") {
        await report({ status: "cancelled", runtime: { executorStatus: "stopped", exitCode: exit.code, signal: exit.signal }, message: "训练已停止" });
      } else if (exit.code === 0) {
        const asset = await this.#registerModelAsset(job, runtime.outputDir);
        if (!asset) throw Object.assign(new Error("训练已完成，但未找到可登记的模型权重"), { code: "MODEL_ARTIFACT_MISSING" });
        await report({ status: "completed", runtime: { executorStatus: "completed", outputDir: runtime.outputDir }, message: "LeRobot 训练已完成" });
      } else {
        await report({ status: "failed", code: "LEROBOT_TRAIN_FAILED", runtime: { executorStatus: "failed", exitCode: exit.code, signal: exit.signal, outputDir: runtime.outputDir }, message: `LeRobot 训练进程失败（退出码 ${exit.code ?? "未知"}），详见训练终端日志` });
      }
    } catch (error) {
      await report({ status: "failed", code: error.code || "LEROBOT_TRAIN_FAILED", runtime: { executorStatus: "failed", outputDir: runtime.outputDir }, message: error.message || String(error) });
    } finally {
      await runtime.reportQueue;
      this.trainingRuntimes.delete(job.id);
    }
  }

  getNextAgentJob(stationId) {
    const job = this.store.snapshot().jobs.find((item) => item.stationId === stationId && item.status === "queued");
    return job || null;
  }

  async acceptAgentJob(jobId, stationId) {
    return this.store.transaction((draft) => {
      const job = draft.jobs.find((item) => item.id === jobId);
      invariant(job, 404, "JOB_NOT_FOUND", `任务 ${jobId} 不存在`);
      invariant(job.stationId === stationId, 403, "STATION_BINDING_MISMATCH", "Agent 只能领取自身工位的任务");
      invariant(job.status === "queued", 409, "JOB_NOT_QUEUED", "任务当前不可领取");
      setJobStatus(job, "preparing");
      appendEvent(draft, job, { type: "job.accepted", message: `工位 ${stationId} 已领取任务` });
      return job;
    });
  }

  async reportAgentEvent(jobId, stationId, event) {
    const job = this.getJob(jobId);
    invariant(job.stationId === stationId, 403, "STATION_BINDING_MISMATCH", "Agent 只能上报自身工位的任务");
    return this.reportJobEvent(jobId, event);
  }

  async stopJob(jobId) {
    const job = await this.store.transaction((draft) => {
      const current = draft.jobs.find((item) => item.id === jobId);
      invariant(current, 404, "JOB_NOT_FOUND", `任务 ${jobId} 不存在`);
      invariant(stoppableJobStatuses.has(current.status), 409, "JOB_NOT_ACTIVE", "任务当前不处于可停止状态");
      if (current.kind === "model.deployment" && current.status !== "stopping") {
        const sequence = Number(current.controls?.at(-1)?.sequence || 0) + 1;
        const control = { sequence, command: "stop_deployment", requestedBy: "platform", createdAt: isoNow() };
        current.controls ||= [];
        current.controls.push(control);
        current.runtime = { ...(current.runtime || {}), pendingControl: "stop_deployment", stopRequested: true, updatedAt: control.createdAt };
      }
      setJobStatus(current, "stopping");
      appendEvent(draft, current, { type: "job.stop_requested", message: "用户请求停止任务" });
      return current;
    });

    if (job.kind === "model.training") {
      const runtime = this.trainingRuntimes.get(jobId);
      if (runtime?.child) {
        runtime.stopRequested = true;
        runtime.child.kill("SIGTERM");
        return this.getJob(jobId);
      }
      return this.reportJobEvent(jobId, { status: "cancelled", runtime: { executorStatus: "stopped" }, message: "训练任务尚未启动，已取消" });
    }

    if (job.kind === "model.deployment") return this.getJob(jobId);

    const stopped = await this.adapter.stop(jobId);
    if (!stopped) {
      return this.reportJobEvent(jobId, { status: "cancelled", message: "任务运行时不存在，已清理服务端状态" });
    }
    return this.getJob(jobId);
  }

  async resumeAgentUpload(jobId, stationId) {
    return this.store.transaction((draft) => {
      const job = draft.jobs.find((item) => item.id === jobId);
      invariant(job, 404, "JOB_NOT_FOUND", `任务 ${jobId} 不存在`);
      invariant(job.stationId === stationId, 403, "STATION_BINDING_MISMATCH", "Agent 只能恢复自身工位的上传");
      if (job.status === "completed") return job;
      invariant(job.progress?.completed >= job.progress?.target, 409, "UPLOAD_NOT_READY", "采集任务尚未生成完整的本地数据，不能恢复上传");
      if (job.status === "uploading" || job.status === "running") return job;
      invariant(job.status === "failed", 409, "JOB_NOT_RETRYABLE", "任务当前不能恢复上传");
      invariant(
        String(job.error?.code || "").startsWith("UPLOAD_") || job.error?.code === "SERVER_RESTARTED",
        409,
        "JOB_NOT_RETRYABLE",
        "该失败任务不是可恢复的上传任务",
      );
      job.status = "uploading";
      job.error = null;
      job.endedAt = null;
      job.updatedAt = isoNow();
      appendEvent(draft, job, { type: "upload.resumed", message: "Agent 已恢复数据集上传" });
      const dataset = draft.datasets.find((item) => item.jobId === job.id);
      if (dataset) {
        dataset.status = "uploading";
        dataset.updatedAt = job.updatedAt;
      }
      return job;
    });
  }

  async reportJobEvent(jobId, event) {
    invariant(isPlainObject(event), 400, "INVALID_EVENT", "任务事件必须是 JSON 对象");
    const result = await this.store.transaction((draft) => {
      const job = draft.jobs.find((item) => item.id === jobId);
      invariant(job, 404, "JOB_NOT_FOUND", `任务 ${jobId} 不存在`);

      // 适配器停止时，已经进入终态的任务可能仍有一个在途事件；终态任务不再接受后续进度或失败事件。
      if (["completed", "cancelled", "failed"].includes(job.status)) return job;

      if (["model.training", "model.deployment"].includes(job.kind) && isPlainObject(event.runtime)) {
        job.runtime = { ...(job.runtime || {}), ...structuredClone(event.runtime), updatedAt: isoNow() };
        job.updatedAt = job.runtime.updatedAt;
      }

      if (event.type === "lerobot.cameras.updated") {
        invariant(job.kind === "lerobot.collection", 409, "INVALID_EVENT", "只有 LeRobot 任务可以上报相机列表");
        job.runtime = { ...(job.runtime || {}), cameras: Array.isArray(event.cameras) ? event.cameras.filter(nonEmptyString).slice(0, 16) : [], updatedAt: isoNow() };
        job.updatedAt = job.runtime.updatedAt;
      } else if (event.type === "lerobot.phase.updated") {
        invariant(job.kind === "lerobot.collection", 409, "INVALID_EVENT", "只有 LeRobot 任务可以上报采集阶段");
        invariant(lerobotPhases.has(event.phase), 400, "INVALID_LEROBOT_PHASE", "LeRobot 采集阶段无效");
        if (job.status === "preparing") setJobStatus(job, "running");
        invariant(job.status === "running", 409, "INVALID_EVENT", "LeRobot 任务当前不能更新采集阶段");
        job.runtime = {
          ...(job.runtime || {}),
          phase: event.phase,
          episodeIndex: Number.isInteger(event.episodeIndex) ? event.episodeIndex : job.progress.completed,
          cameras: Array.isArray(event.cameras) ? event.cameras.filter(nonEmptyString).slice(0, 16) : job.runtime?.cameras || [],
          episodeStartedAt: event.phase === "recording" ? isoNow() : event.phase === "ready" ? null : job.runtime?.episodeStartedAt || null,
          updatedAt: isoNow(),
          pendingControl: null,
        };
        job.updatedAt = job.runtime.updatedAt;
      } else if (event.type === "lerobot.hardware.updated") {
        invariant(job.kind === "lerobot.collection", 409, "INVALID_EVENT", "只有 LeRobot 任务可以上报硬件链路状态");
        invariant(["preparing", "running"].includes(job.status), 409, "INVALID_EVENT", "LeRobot 任务当前不能更新硬件链路状态");
        job.runtime = {
          ...(job.runtime || {}),
          hardwareHealth: normalizeHardwareHealth(event.health),
          hardwareError: null,
          hardwareHealthAt: isoOrNow(event.timestamp),
          updatedAt: isoNow(),
        };
        job.updatedAt = job.runtime.updatedAt;
      } else if (event.type === "lerobot.hardware.error") {
        invariant(job.kind === "lerobot.collection", 409, "INVALID_EVENT", "只有 LeRobot 任务可以上报硬件链路异常");
        invariant(["preparing", "running"].includes(job.status), 409, "INVALID_EVENT", "LeRobot 任务当前不能上报硬件链路异常");
        job.runtime = {
          ...(job.runtime || {}),
          hardwareHealth: normalizeHardwareHealth(event.health),
          hardwareError: {
            code: nonEmptyString(event.code) ? event.code.trim().slice(0, 128) : "HARDWARE_CONNECTION_FAILED",
            message: nonEmptyString(event.message) ? event.message.trim().slice(0, 512) : "采集硬件链路异常",
            recovered: event.recovered === true,
            at: isoOrNow(event.timestamp),
          },
          updatedAt: isoNow(),
        };
        job.updatedAt = job.runtime.updatedAt;
      } else if (event.type === "lerobot.episode.saved") {
        invariant(job.kind === "lerobot.collection" && job.status === "running", 409, "INVALID_EVENT", "当前任务不能登记 LeRobot Episode");
        if (job.progress.completed < job.progress.target) job.progress.completed += 1;
        job.progress.percent = Math.round((job.progress.completed / job.progress.target) * 100);
        job.runtime = { ...(job.runtime || {}), phase: job.progress.completed >= job.progress.target ? "finalizing" : "ready", episodeIndex: job.progress.completed, episodeStartedAt: null, pendingControl: null, updatedAt: isoNow() };
        job.updatedAt = job.runtime.updatedAt;
      } else if (event.type === "deployment.phase.updated") {
        invariant(job.kind === "model.deployment", 409, "INVALID_EVENT", "只有模型部署任务可以上报部署阶段");
        invariant(["preflight", "connecting", "running", "stopping", "completed"].includes(event.phase), 400, "INVALID_DEPLOYMENT_PHASE", "模型部署阶段无效");
        job.runtime = { ...(job.runtime || {}), phase: event.phase, updatedAt: isoNow(), pendingControl: event.phase === "stopping" ? null : job.runtime?.pendingControl || null };
        job.updatedAt = job.runtime.updatedAt;
      } else if (event.type === "hardware.discovery.completed") {
        invariant(job.kind === "hardware.discovery", 409, "INVALID_EVENT", "只有硬件识别任务可以上报硬件结果");
        invariant(["preparing", "running"].includes(job.status), 409, "INVALID_EVENT", "任务当前不能上报硬件结果");
        const hardware = validateHardwareReport(event.hardware);
        const station = draft.stations.find((item) => item.id === job.stationId);
        invariant(station, 404, "STATION_NOT_FOUND", `工位 ${job.stationId} 不存在`);
        station.hardwareSnapshot = { ...hardware, stationId: station.id };
        station.hardwareSummary = { ...hardware.summary, checkedAt: hardware.scannedAt };
        setJobStatus(job, "completed");
        job.progress.completed = 1;
        job.progress.percent = 100;
      } else if (event.type === "episode.completed") {
        invariant(job.kind === "robotwin.collection", 409, "INVALID_EVENT", "只有采集任务可以上报轨迹完成事件");
        invariant(job.status === "running", 409, "INVALID_EVENT", "采集任务未运行，不能登记轨迹");
        if (job.progress.completed < job.progress.target) {
          job.progress.completed += 1;
          job.progress.percent = Math.round((job.progress.completed / job.progress.target) * 100);
          job.updatedAt = isoNow();
          this.#createMockEpisode(draft, job);
        }
        if (job.progress.completed >= job.progress.target) setJobStatus(job, "completed");
      } else if (event.type === "progress.updated") {
        invariant(job.kind === "robotwin.collection", 409, "INVALID_EVENT", "只有采集任务可以上报采集进度");
        const completed = Number(event.completed);
        const target = Number(event.target ?? job.progress.target);
        invariant(Number.isInteger(completed) && completed >= 0 && completed <= job.progress.target, 400, "INVALID_PROGRESS", "采集进度无效");
        invariant(target === job.progress.target, 409, "INVALID_PROGRESS", "采集目标数量与任务不一致");
        invariant(["preparing", "running", "stopping"].includes(job.status), 409, "INVALID_EVENT", "任务当前不能上报采集进度");
        job.progress.completed = Math.max(job.progress.completed, completed);
        job.progress.percent = Math.round((job.progress.completed / job.progress.target) * 100);
        job.updatedAt = isoNow();
      } else if (event.type === "upload.progress") {
        const uploadedBytes = Number(event.uploadedBytes);
        const totalBytes = Number(event.totalBytes);
        const completedFiles = Number(event.completedFiles);
        const totalFiles = Number(event.totalFiles);
        invariant(Number.isSafeInteger(uploadedBytes) && uploadedBytes >= 0, 400, "INVALID_UPLOAD_PROGRESS", "上传进度无效");
        invariant(Number.isSafeInteger(totalBytes) && totalBytes >= 0, 400, "INVALID_UPLOAD_PROGRESS", "上传总大小无效");
        invariant(Number.isSafeInteger(completedFiles) && completedFiles >= 0, 400, "INVALID_UPLOAD_PROGRESS", "已完成文件数无效");
        invariant(Number.isSafeInteger(totalFiles) && totalFiles >= 0 && completedFiles <= totalFiles, 400, "INVALID_UPLOAD_PROGRESS", "上传文件总数无效");
        job.uploadProgress = {
          uploadedBytes,
          totalBytes,
          completedFiles,
          totalFiles,
          currentPath: nonEmptyString(event.path) ? event.path : null,
          percent: totalBytes ? Math.floor((uploadedBytes / totalBytes) * 100) : 100,
          updatedAt: isoNow(),
        };
        job.updatedAt = isoNow();
      } else if (event.type === "upload.retrying") {
        job.uploadProgress = {
          ...(job.uploadProgress || {}),
          currentPath: nonEmptyString(event.path) ? event.path : job.uploadProgress?.currentPath || null,
          retryAttempt: Number(event.attempt) || 0,
          retryMessage: event.message || null,
          retryAt: isoNow(),
        };
        job.updatedAt = isoNow();
      } else if (event.status) {
        setJobStatus(job, event.status);
        if (event.status === "completed") {
          if (job.kind === "lerobot.collection") {
            job.progress.percent = Math.round((job.progress.completed / job.progress.target) * 100);
          } else {
            job.progress.completed = job.progress.target;
            job.progress.percent = 100;
          }
        }
        if (event.status === "failed") {
          job.error = { code: event.code || "ADAPTER_FAILED", message: event.message || "任务执行失败" };
        }
      }

      const dataset = draft.datasets.find((item) => item.jobId === job.id);
      if (dataset) {
        if (job.kind !== "dataset.conversion") dataset.episodeCount = job.progress.completed;
        dataset.updatedAt = isoNow();
        if (job.status === "completed") dataset.status = "ready";
        if (job.status === "uploading") dataset.status = "uploading";
        if (job.status === "cancelled") dataset.status = job.progress.completed > 0 ? "partial" : "cancelled";
        if (job.status === "failed") dataset.status = job.progress.completed > 0 ? "partial" : "failed";
      }

      appendEvent(draft, job, event);
      return job;
    });
    if (["completed", "cancelled", "failed"].includes(result.status) && ["robotwin.collection", "lerobot.collection"].includes(result.kind)) {
      await this.storage?.releaseJobCapacity(result.id);
    }
    return result;
  }

  #validateCollection(input) {
    invariant(isPlainObject(input), 400, "INVALID_BODY", "采集任务请求必须是 JSON 对象");
    invariant(nonEmptyString(input.name), 400, "NAME_REQUIRED", "必须填写任务名称");
    invariant(nonEmptyString(input.stationId), 400, "STATION_REQUIRED", "必须选择执行工位");
    invariant(isPlainObject(input.spec), 400, "SPEC_REQUIRED", "必须提供 RoboTwin 任务参数");
    invariant(nonEmptyString(input.spec.taskName), 400, "TASK_NAME_REQUIRED", "必须选择 RoboTwin 任务");
    invariant(nonEmptyString(input.spec.taskConfig), 400, "TASK_CONFIG_REQUIRED", "必须选择 RoboTwin 任务配置");
    invariant(["agent", "manual"].includes(input.spec.collectionMode || (this.executionMode === "agent" ? "agent" : "manual")), 400, "INVALID_COLLECTION_MODE", "采集模式必须为 agent 或 manual");
    const catalogTask = this.getCatalog().collection.tasks.find((task) => task.taskName === input.spec.taskName);
    invariant(catalogTask, 400, "UNKNOWN_TASK", `未登记的 RoboTwin 任务：${input.spec.taskName}`);
    invariant(catalogTask.configs.includes(input.spec.taskConfig), 400, "UNKNOWN_TASK_CONFIG", `任务配置 ${input.spec.taskConfig} 不属于 ${input.spec.taskName}`);
    invariant(Number.isInteger(input.spec.episodeCount) && input.spec.episodeCount >= 1 && input.spec.episodeCount <= 1000, 400, "INVALID_EPISODE_COUNT", "目标轨迹数必须为 1 到 1000 的整数");
    invariant(Number.isInteger(input.spec.gpuId) && input.spec.gpuId >= 0 && input.spec.gpuId <= 15, 400, "INVALID_GPU_ID", "GPU 编号必须为 0 到 15 的整数");
    normalizeRobotwinOverrides(input.spec.overrides);
  }

  #validateLerobotCollection(input) {
    invariant(isPlainObject(input), 400, "INVALID_BODY", "LeRobot 采集请求必须是 JSON 对象");
    invariant(nonEmptyString(input.name), 400, "NAME_REQUIRED", "必须填写任务名称");
    invariant(nonEmptyString(input.stationId), 400, "STATION_REQUIRED", "必须选择执行工位");
    invariant(isPlainObject(input.spec), 400, "SPEC_REQUIRED", "必须提供 LeRobot 采集参数");
    invariant(["manual_teaching", "teleoperation"].includes(input.spec.mode || "manual_teaching"), 400, "INVALID_LEROBOT_MODE", "LeRobot 采集模式无效");
    invariant(nonEmptyString(input.spec.singleTask), 400, "TASK_NAME_REQUIRED", "必须填写示教任务描述");
    invariant(Number.isInteger(input.spec.episodeCount) && input.spec.episodeCount >= 1 && input.spec.episodeCount <= 1000, 400, "INVALID_EPISODE_COUNT", "目标 Episode 数必须为 1 到 1000 的整数");
    invariant(Number.isFinite(Number(input.spec.episodeTimeS)) && Number(input.spec.episodeTimeS) >= 1 && Number(input.spec.episodeTimeS) <= 600, 400, "INVALID_EPISODE_TIME", "单条最长时长必须为 1 到 600 秒");
    invariant(Number.isFinite(Number(input.spec.resetTimeS)) && Number(input.spec.resetTimeS) >= 0 && Number(input.spec.resetTimeS) <= 600, 400, "INVALID_RESET_TIME", "复位等待必须为 0 到 600 秒");
    invariant(Number.isInteger(input.spec.fps) && input.spec.fps >= 1 && input.spec.fps <= 60, 400, "INVALID_FPS", "采集帧率必须为 1 到 60 的整数");
    normalizeCameraMapping(input.spec.cameraMapping);
  }

  #assertStationAvailable(draft, stationId) {
    const activeJob = draft.jobs.find((job) => job.stationId === stationId && activeJobStatuses.has(job.status));
    invariant(!activeJob, 409, "STATION_OCCUPIED", `工位 ${stationId} 正在执行任务 ${activeJob?.id || ""}`.trim(), {
      activeJobId: activeJob?.id,
    });
  }

  #createMockEpisode(draft, job) {
    const sequence = job.progress.completed;
    const createdAt = isoNow();
    const episode = {
      id: `${job.datasetId}-EP-${String(sequence).padStart(6, "0")}`,
      datasetId: job.datasetId,
      jobId: job.id,
      stationId: job.stationId,
      sequence,
      task: job.name,
      taskName: job.spec.taskName,
      frames: 390 + (sequence * 17) % 90,
      durationSeconds: Number((15.6 + (sequence % 8) * 0.4).toFixed(1)),
      sizeBytes: (168 + (sequence % 7) * 6) * 1024 * 1024,
      quality: "pending",
      artifacts: {
        hdf5Path: null,
        trajectoryPath: null,
        simulated: true,
      },
      createdAt,
    };
    draft.episodes.push(episode);
    appendEvent(draft, job, { type: "episode.completed", message: `已生成第 ${sequence} 条模拟轨迹` });
    return episode;
  }
}
