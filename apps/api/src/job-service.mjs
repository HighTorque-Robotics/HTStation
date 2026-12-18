import { randomUUID } from "node:crypto";
import { access, mkdir, rename } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { buildFluxvlaServeArgs, FLUXVLA_INFERENCE_MODES, FLUXVLA_RTC_METHODS, FLUXVLA_SERVE_MODES, fluxvlaProfile, normalizeCameraRoleDefaults, normalizeFluxvlaConfigOverrides, normalizeFluxvlaServeMode, normalizeFluxvlaSpec, normalizeStationRoles } from "../../../packages/contracts/src/index.mjs";
import { isYamlProfilePath } from "../../../packages/fluxvla/profile-path.mjs";
import { invariant } from "./errors.mjs";
import { createAgentToken, hashAgentToken } from "./auth-service.mjs";
import { getPolicy, listPolicies } from "./policy-catalog.mjs";

export const activeJobStatuses = new Set(["queued", "preparing", "running", "uploading", "stopping"]);
const stoppableJobStatuses = new Set(["queued", "preparing", "running", "stopping"]);
const cancelableAnalysisKinds = new Set(["dataset.qc", "model.audit", "eval.analysis"]);
const lerobotPhases = new Set(["connecting", "ready", "recording", "saving", "resetting", "finalizing"]);
const lerobotControlCommands = new Set(["start_episode", "end_episode", "rerecord_episode", "stop_recording", "stop_deployment", "update_task", "emergency_hold"]);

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
const normalizeCameraMapping = (value, fluxvla = false) => {
  if (value === undefined || value === null) return {};
  invariant(isPlainObject(value), 400, "INVALID_CAMERA_MAPPING", "相机映射必须是 JSON 对象");
  const allowedRoles = new Set(["left_wrist", "right_wrist", "wrist", "top", "head", "side"]);
  const entries = Object.entries(value);
  invariant(entries.length <= 8, 400, "INVALID_CAMERA_MAPPING", "相机数量不能超过 8 个");
  const result = {};
  for (const [role, serial] of entries) {
    invariant(allowedRoles.has(role), 400, "INVALID_CAMERA_MAPPING", `不支持的相机视角：${role}`);
    if (fluxvla && (serial === "" || serial === null)) continue;
    invariant(nonEmptyString(serial) && serial.trim().length <= 128, 400, "INVALID_CAMERA_MAPPING", `相机 ${role} 缺少有效序列号`);
    result[role] = serial.trim();
  }
  invariant(fluxvla || new Set(Object.values(result)).size === Object.values(result).length, 400, "INVALID_CAMERA_MAPPING", "同一相机不能分配给多个视角");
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
  dagger: "DAgger 纠偏",
  converted: "转换数据",
  uploaded: "上传数据",
};

const datasetKind = (dataset, jobsById, datasetsById, seen = new Set()) => {
  if (!dataset) return "uploaded";
  if (dataset.sourceType === "dagger" || dataset.lineage?.sourceType === "dagger") return "dagger";
  if (dataset.sourceDatasetId || dataset.storage?.class === "derived" || dataset.conversionId || dataset.manifest?.conversion?.sourceDatasetId) return "converted";
  const job = dataset.jobId ? jobsById.get(dataset.jobId) : null;
  if (job?.kind === "robotwin.collection" || dataset.provider === "robotwin") return "simulation";
  if (job?.kind === "lerobot.collection" || dataset.provider === "lerobot") return "real";
  if (dataset.format === "lerobot-v3" || dataset.format === "lerobot-v2.1") return "real";
  if (dataset.provider === "local" && dataset.format !== "lerobot-v3" && dataset.format !== "lerobot-v2.1") return "simulation";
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
  const { agentTokenHash, hardwareFingerprintHash, hardwareSnapshot, hardwareSummary, modelService, ...safeStation } = station;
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
      motorCount: Number.isInteger(device.motorCount) ? device.motorCount : null,
      ...(device.error ? { error: device.error } : {}),
    }));
    safeStation.hardwareErrors = Array.isArray(hardwareSnapshot?.errors)
      ? hardwareSnapshot.errors.map(({ code, message }) => ({ code, message })) : [];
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
      error: isPlainObject(device.error) ? {
        code: nonEmptyString(device.error.code) ? device.error.code.trim().slice(0, 128) : "DEVICE_ERROR",
        message: nonEmptyString(device.error.message) ? device.error.message.trim().slice(0, 512) : "设备状态异常",
      } : null,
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

const policyFields = { model: "modelClass", model_config: "modelConfig", statistics: "statistics", tokenizer_root: "tokenizerRoot",
  kernel_backend: "kernelBackend", moe_backend: "moeBackend" };

const mergeFluxvlaDeployment = (model, overrides) => {
  invariant(isPlainObject(overrides), 400, "INVALID_FLUXVLA_SPEC", "推理规格必须是 JSON 对象");
  const profile = typeof overrides.profile === "string" ? overrides.profile.trim() : overrides.profile;
  const registered = fluxvlaProfile(model.fluxvlaSpec || {});
  const switched = profile && profile !== registered;
  const fx = switched ? normalizeFluxvlaSpec() : normalizeFluxvlaSpec(model.fluxvlaSpec, model.lineage);
  if (overrides.profile) fx.profile = profile;
  invariant(fx.profile === null || isYamlProfilePath(fx.profile),
    422, "MODEL_PATH_UNSAFE", "部署 Profile 路径必须指向 .yaml 或 .yml 文件");
  for (const [key, choices, fallback] of [
    ["inferenceMode", FLUXVLA_INFERENCE_MODES, fx.defaultInferenceMode],
    ["rtcMethod", FLUXVLA_RTC_METHODS, fx.defaultRtcMethod],
    ["mode", ["rollout", "dagger"], fx.mode],
  ]) {
    const value = overrides[key] ?? fallback;
    invariant(value === null || choices.includes(value), 400, "INVALID_FLUXVLA_SPEC", `无效的 ${key}`);
    fx[key] = value;
  }
  fx.rtcUseVjp = fx.defaultRtcUseVjp;
  for (const key of ["rtcUseVjp", "returnToZeroOnExit", "multiTurn", "dryRun"]) {
    if (overrides[key] === undefined || (key === "rtcUseVjp" && overrides[key] === null)) continue;
    invariant(typeof overrides[key] === "boolean", 400, "INVALID_FLUXVLA_SPEC", `${key} 必须为布尔值`);
    fx[key] = overrides[key];
  }
  fx.cockpitSession = overrides.cockpitSession === true;
  if (overrides.configOverrides !== undefined) {
    let config;
    try {
      config = normalizeFluxvlaConfigOverrides(overrides.configOverrides);
    } catch (error) {
      invariant(false, 400, "INVALID_FLUXVLA_SPEC", error.message);
    }
    if (Object.keys(config).length) fx.configOverrides = config;
    else delete fx.configOverrides;
    fx.returnToZeroOnExit = config["robot.return_to_zero_on_exit"] ?? fx.returnToZeroOnExit;
    invariant(fx.mode !== "dagger" || fx.dryRun || !config["robot.control_hz"] || config["robot.control_hz"] === 30,
      400, "INVALID_FPS", "DAgger 使用 30 Hz");
  }
  return fx;
};

const captureEffectiveConfig = (spec, profile, capturedAt) => {
  const { fluxvlaSpec: fx, serveMode, policyEndpoint, device, checkpointPath, resolvedCameras, fps, duration, task } = spec;
  const configOverrides = { ...fx.configOverrides };
  const sections = structuredClone(profile?.sections || null);
  if (sections) {
    const values = {
      "policy.checkpoint": checkpointPath, "policy.endpoint": policyEndpoint,
      "session.instruction": task, "session.max_steps": Math.max(1, Math.round(duration * fps)),
      "robot.control_hz": fps, "robot.return_to_zero_on_exit": fx.returnToZeroOnExit,
      "cameras.head_serial": resolvedCameras.head, "cameras.wrist_serial": resolvedCameras.wrist,
      "trajectory.inference_mode": fx.inferenceMode, "trajectory.rtc_method": fx.rtcMethod,
      "trajectory.rtc_use_vjp": fx.rtcUseVjp, "dagger.enabled": fx.mode === "dagger" && !fx.dryRun,
      ...(fx.dryRun && { "robot.simulated": true, "cameras.simulated": true }),
    };
    for (const [field, key] of Object.entries(policyFields)) if (fx[key]) values[`policy.${field}`] = fx[key];
    for (const [key, value] of Object.entries({ ...values, ...configOverrides })) {
      if (value == null && !Object.hasOwn(configOverrides, key)) continue;
      const [group, field] = key.split(".");
      (sections[group] ??= {})[field] = value;
    }
  }
  return {
    capturedAt, profilePath: profile?.relativePath || fluxvlaProfile(fx), profileSha256: profile?.sha256 || null,
    serveMode, policyEndpoint, device, checkpointPath, resolvedCameras: { ...resolvedCameras }, configOverrides, sections,
  };
};

export class JobService {
  constructor({ store, adapter, catalog, systemInfo, storage = null, fluxvlaServing = null, qcService = null, modelAuditService = null, evalService = null, estimatedEpisodeBytes = 0, executionMode = "server_mock", heartbeatTimeoutMs = 15000, dataRoot = process.env.HTSTATION_DATA_ROOT || join(process.cwd(), "HTStationData") }) {
    this.store = store;
    this.adapter = adapter;
    this.catalog = catalog;
    this.systemInfo = systemInfo;
    this.storage = storage;
    this.fluxvlaServing = fluxvlaServing;
    this.warmingStations = new Set();
    this.localJobControllers = new Map();
    this.qcService = qcService;
    this.modelAuditService = modelAuditService;
    this.evalService = evalService;
    this.estimatedEpisodeBytes = Number.isSafeInteger(Number(estimatedEpisodeBytes)) ? Number(estimatedEpisodeBytes) : 0;
    this.executionMode = executionMode;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.dataRoot = resolve(dataRoot);
    this.modelTrashRoot = join(this.dataRoot, "model-trash");
  }

  async recoverInterruptedJobs() {
    return this.store.transaction((draft) => {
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
        roles: normalizeStationRoles(station.roles, station.capabilities),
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
      const capabilities = Array.isArray(input.capabilities) ? input.capabilities.filter(nonEmptyString) : [];
      const station = {
        id,
        name: input.name.trim(),
        host: nonEmptyString(input.host) ? input.host.trim() : id.toLowerCase(),
        ip: nonEmptyString(input.ip) ? input.ip.trim() : null,
        availability: "offline",
        gpu: nonEmptyString(input.gpu) ? input.gpu.trim() : "未上报",
        gpuCount: Number.isInteger(input.gpuCount) ? input.gpuCount : 0,
        load: null,
        capabilities,
        ...(input.cameraRoleDefaults && { cameraRoleDefaults: normalizeCameraRoleDefaults(input.cameraRoleDefaults) }),
        roles: normalizeStationRoles(input.roles, capabilities),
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
    const result = await this.store.transaction((draft) => {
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
      if (payload.cameraRoleDefaults) station.cameraRoleDefaults = normalizeCameraRoleDefaults(payload.cameraRoleDefaults);
      if (Array.isArray(payload.roles)) {
        station.roles = normalizeStationRoles(payload.roles, station.capabilities);
      } else if (!Array.isArray(station.roles) || !station.roles.length) {
        station.roles = normalizeStationRoles([], station.capabilities);
      }
      if (nonEmptyString(payload.gpu)) station.gpu = payload.gpu.trim();
      if (Number.isInteger(payload.gpuCount) && payload.gpuCount >= 0) station.gpuCount = payload.gpuCount;
      if (Array.isArray(payload.robotwinTasks) && payload.robotwinTasks.length) {
        const baseCatalog = structuredClone(draft.catalog || this.catalog);
        const existingTasks = Array.isArray(baseCatalog?.collection?.tasks) ? baseCatalog.collection.tasks : [];
        const byName = new Map(existingTasks.map((task) => [task.taskName, { ...task, configs: [...(task.configs || [])] }]));
        let changed = false;
        for (const item of payload.robotwinTasks.slice(0, 500)) {
          if (!isPlainObject(item) || !nonEmptyString(item.taskName) || !Array.isArray(item.configs)) continue;
          const taskName = item.taskName.trim();
          const validConfigs = item.configs.filter(nonEmptyString).map((cfg) => cfg.trim());
          if (!validConfigs.length) continue;
          const existing = byName.get(taskName);
          if (!existing) {
            byName.set(taskName, {
              taskName,
              label: nonEmptyString(item.label) ? item.label.trim() : taskName,
              configs: [...new Set(validConfigs)].sort(),
            });
            changed = true;
          } else {
            const beforeCount = existing.configs.length;
            existing.configs = [...new Set([...existing.configs, ...validConfigs])].sort();
            if (existing.configs.length !== beforeCount) changed = true;
          }
        }
        if (changed) {
          draft.catalog = {
            ...baseCatalog,
            provider: "robotwin",
            collection: {
              ...(baseCatalog.collection || {}),
              tasks: [...byName.values()].sort((left, right) => left.taskName.localeCompare(right.taskName)),
            },
          };
        }
      }
      station.availability = "online";
      station.lastSeenAt = isoNow();
      const service = station.modelService;
      if (service && service.id === payload.modelService?.id) {
        const report = payload.modelService;
        const ready = report.state === "ready" && typeof report.endpoint === "string" && /^ipc:\/\/\/[^\x00-\x1f]+$/.test(report.endpoint);
        service.logs = Array.isArray(report.logs) ? report.logs.slice(-30).map((line) => String(line).slice(-2000)) : [];
        service.managed = report.managed !== false;
        service.startedAt = report.startedAt || null;
        service.state = ["stopping", "stopped"].includes(report.state) ? report.state : ready ? "ready" : report.state === "loading" ? "loading" : "failed";
        service.endpoint = ready ? report.endpoint : null;
        service.modelClass = ready ? report.modelClass : null;
        service.message = typeof report.message === "string" ? report.message.slice(-1200) : null;
        delete service.request;
      } else if (service && !service.request) {
        delete station.modelService;
      }
      return { ...publicStation(station), ...(station.modelService?.request && { modelServiceRequest: station.modelService.request }) };

    });
    if (payload.modelService?.id) this.fluxvlaServing?.liveLogs?.emit(`serve:${payload.modelService.id}`);
    return result;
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

  listModelAssets(filters = {}) {
    let assets = (this.store.snapshot().modelAssets || []).map((asset) => structuredClone(asset));
    for (const asset of assets) {
      if (asset.fluxvlaSpec) asset.fluxvlaSpec = normalizeFluxvlaSpec(asset.fluxvlaSpec, asset.lineage);
    }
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
    const trashPath = await this.#moveModelArtifactToTrash(asset.outputDir, `model-${asset.id}`);
    return this.store.transaction((draft) => {
      draft.modelAssets = (draft.modelAssets || []).filter((item) => item.id !== asset.id);
      draft.modelTrash ||= [];
      draft.modelTrash.push({ id: createId("TRASH"), kind: "model.asset", assetId: asset.id, originalPath: asset.outputDir || null, trashPath, deletedAt: isoNow(), deletedBy });
      draft.auditLogs ||= [];
      draft.auditLogs.push({ id: createId("AUD"), action: "model.asset.deleted", actorId: deletedBy, targetId: asset.id, createdAt: isoNow(), data: { trashPath } });
      return { modelId: asset.id, trashPath };
    });
  }

  async #moveModelArtifactToTrash(sourcePath, prefix) {
    const resolvedSource = sourcePath ? resolve(sourcePath) : null;
    if (!resolvedSource || resolvedSource === this.dataRoot || resolvedSource === this.modelTrashRoot || !isPathWithin(resolvedSource, this.dataRoot)) return null;
    await mkdir(this.modelTrashRoot, { recursive: true });
    const target = join(this.modelTrashRoot, `${prefix}-${Date.now()}`);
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
      const cockpit = job.kind === "model.deployment" && job.spec?.executor === "fluxvla" && job.spec.fluxvlaSpec?.cockpitSession === true;
      if (cockpit) {
        const phases = { start_episode: ["standby"], end_episode: ["running", "homing", "standby"],
          emergency_hold: ["running", "homing", "standby"] };
        if (Object.hasOwn(phases, input.command)) {
          invariant(phases[input.command].includes(job.runtime?.phase), 409, "INVALID_DEPLOYMENT_PHASE", "当前阶段不能执行此操作");
        } else invariant(["update_task", "stop_deployment"].includes(input.command), 400, "INVALID_DEPLOYMENT_CONTROL", "不支持的会话命令");
        if (input.command === "start_episode") {
          invariant(input.maxSteps === undefined || Number.isSafeInteger(input.maxSteps) && input.maxSteps >= 1 && input.maxSteps <= 108000,
            400, "INVALID_MAX_STEPS", "每轮步数必须在 1 到 108000 之间");
          for (const k of ["returnToZeroOnExit", "openGripperOnStart"]) {
            invariant(input[k] === undefined || typeof input[k] === "boolean", 400, "INVALID_DEPLOYMENT_CONTROL", "回合选项必须为布尔值");
          }
        }
      } else if (input.command === "update_task") {
        invariant(job.kind === "model.deployment" && job.spec?.executor === "fluxvla" && job.spec.fluxvlaSpec?.multiTurn,
          400, "INVALID_DEPLOYMENT_CONTROL", "更新指令需要多轮 FluxVLA 部署");
        invariant(job.spec.fluxvlaSpec.mode !== "dagger" || job.spec.fluxvlaSpec.dryRun, 400, "INVALID_DEPLOYMENT_CONTROL", "DAgger 输入用于回合标注");
      } else if (job.kind === "model.deployment" || input.command === "emergency_hold") {
        invariant(input.command === "stop_deployment", 400, "INVALID_DEPLOYMENT_CONTROL", "模型部署只支持停止命令");
      }
      if (input.command === "update_task" || (cockpit && input.command === "start_episode" && input.task !== undefined)) {
        invariant(nonEmptyString(input.task) && input.task.length <= 512 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(input.task)
          && (cockpit || !["q", "quit"].includes(input.task.trim().toLowerCase())), 400, "INVALID_TASK", "请输入单行任务指令（最多 512 字符）");
      }
      invariant(!job.runtime?.pendingControl || cockpit && ["emergency_hold", "stop_deployment"].includes(input.command),
        409, "LEROBOT_CONTROL_PENDING", "上一条控制命令仍在处理中");
      const phase = job.runtime?.phase;
      if (job.kind === "lerobot.collection" && input.command === "start_episode") invariant(phase === "ready", 409, "LEROBOT_NOT_READY", "当前不能开始 Episode");
      if (job.kind === "lerobot.collection" && ["end_episode", "rerecord_episode"].includes(input.command)) invariant(phase === "recording", 409, "LEROBOT_NOT_RECORDING", "当前没有正在录制的 Episode");
      const sequence = Number(job.controls?.at(-1)?.sequence || 0) + 1;
      const control = { sequence, command: input.command, requestedBy, createdAt: isoNow() };
      if (cockpit && input.command === "start_episode") {
        for (const k of ["task", "maxSteps", "returnToZeroOnExit", "openGripperOnStart"]) if (input[k] !== undefined) control[k] = input[k];
      }
      if (input.command === "update_task") control.task = input.task.trim();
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
    const strategyId = nonEmptyString(input.strategy) ? input.strategy.trim() : "lerobot_v21";
    const policy = getPolicy(strategyId);
    invariant(policy, 400, "POLICY_NOT_SUPPORTED", `当前版本未登记策略：${strategyId}`);
    const fps = input.fps === undefined || input.fps === null || input.fps === "" ? null : Number(input.fps);
    invariant(fps === null || (Number.isInteger(fps) && fps > 0 && fps <= 240), 400, "INVALID_FPS", "fps 必须是 1 到 240 之间的整数");
    const storageMode = input.storageMode ? String(input.storageMode).trim().toLowerCase() : "video";
    invariant(["video", "image"].includes(storageMode), 400, "INVALID_STORAGE_MODE", "storageMode 仅支持 video 或 image");
    const cameraProfile = input.cameraProfile ? String(input.cameraProfile).trim().toLowerCase() : "lerobot";
    invariant(["lerobot", "openpi"].includes(cameraProfile), 400, "INVALID_CAMERA_PROFILE", "cameraProfile 仅支持 lerobot 或 openpi");
    const trimIdle = input.trimIdle === true;
    const taskOverride = nonEmptyString(input.taskOverride) ? input.taskOverride.trim().slice(0, 512) : null;
    const preflight = await this.storage.inspectDatasetForPolicy(input.datasetId.trim(), policy.id, { fps, storageMode, cameraProfile });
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
    const requestedStationId = nonEmptyString(input.stationId) ? input.stationId.trim().toUpperCase() : null;
    const job = await this.store.transaction((draft) => {
      const source = draft.datasets.find((item) => item.id === input.datasetId);
      invariant(source, 404, "DATASET_NOT_FOUND", `数据集 ${input.datasetId} 不存在`);
      invariant(source.status === "ready", 409, "DATASET_NOT_READY", "只有已就绪数据集可以转换");
      const stationId = requestedStationId || source.stationId || null;
      const nextJob = {
        id: jobId,
        kind: "dataset.conversion",
        stationId,
        name: nonEmptyString(input.name) ? input.name.trim() : `${source.name || source.id} → ${policy.label}`,
        requestedBy,
        requestedByName: requesterName(draft, requestedBy, requestedByName),
        status: "queued",
        progress: { completed: 0, target: Math.max(1, Number(preflight.episodeCount) || 1), percent: 0 },
        spec: {
          sourceDatasetId: source.id,
          outputDatasetId,
          conversionId,
          initiatedStationId: stationId,
          strategy: policy.id,
          targetFormat: preflight.targetFormat || "lerobot-v2.1",
          storageMode,
          cameraProfile,
          trimIdle,
          taskOverride,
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
      appendEvent(draft, nextJob, { type: "job.created", message: `已通过 ${policy.label}（LeRobot v2.1）数据契约检查，等待转换` });
      return nextJob;
    });
    void this.#runDatasetConversion(job);
    return { ...job, preflight };
  }

  async #servingSpec(model, input) {
    const overrides = input.fluxvlaSpec || {};
    const fx = mergeFluxvlaDeployment(model, overrides);
    const profile = await this.fluxvlaServing?.getDeploymentProfile?.({ fluxvlaSpec: fx });
    // Legacy registrations can supply runner defaults for a station-only YAML.
    if (!profile && fx.profile && !model.fluxvlaSpec?.profile) {
      const legacy = normalizeFluxvlaSpec(model.fluxvlaSpec);
      fx.inferenceMode ??= legacy.defaultInferenceMode;
      fx.rtcMethod ??= legacy.defaultRtcMethod;
      fx.rtcUseVjp ??= legacy.defaultRtcUseVjp;
      fx.multiTurn = overrides.multiTurn ?? legacy.multiTurn;
    }
    // Never turn a YAML value into a registration-derived --set argument.
    for (const [field, key] of Object.entries(policyFields)) {
      if (profile?.explicitPolicyKeys?.includes(field)) fx[key] = null;
      if (nonEmptyString(overrides[key])) fx[key] = overrides[key].trim();
    }
    const dtype = fx.configOverrides?.["policy.param_dtype"];
    const modelClass = fx.modelClass || profile?.sections?.policy?.model;
    invariant(!dtype || !(modelClass?.startsWith("PI05") && dtype === "bf16" || modelClass === "LingBotVLAV2" && dtype === "checkpoint"),
      400, "INVALID_FLUXVLA_SPEC", "精度与模型类型不兼容");
    const yamlMode = !fx.profile && (fx.endpoint || fx.serveMode) ? null
      : profile?.tcpEndpoint ? "remote_tcp" : profile?.yamlEndpoint?.startsWith("ipc://") ? "local_ipc" : null;
    if (yamlMode) fx.endpoint = profile.tcpEndpoint || null;
    const endpoint = input.endpoint ?? overrides.endpoint;
    if (endpoint !== undefined) {
      invariant(typeof endpoint === "string", 422, "INVALID_TCP_ENDPOINT", "推理地址必须为 TCP 地址");
      fx.endpoint = endpoint.trim() || null;
    }
    const serveMode = normalizeFluxvlaServeMode(input.serveMode || overrides.serveMode || (endpoint && "remote_tcp") || yamlMode || fx.serveMode || (fx.endpoint && "remote_tcp")
      || this.fluxvlaServing?.defaultServeMode || "local_ipc");
    fx.serveMode = serveMode;
    invariant(FLUXVLA_SERVE_MODES.includes(serveMode), 400, "INVALID_SERVE_MODE", "不支持的推理拓扑");
    const device = nonEmptyString(input.device) && input.device.trim().toLowerCase() !== "auto" ? input.device.trim() : null;
    const spec = { checkpointPath: model.checkpointPath, fluxvlaSpec: fx, device, normStatsPath: fx.statistics };
    const key = JSON.stringify([model.id, device, buildFluxvlaServeArgs(spec)]);
    const selected = { ...model, fluxvlaSpec: fx, lineage: { ...model.lineage, normStatsPath: fx.statistics } };
    return { spec, serveMode, key, selected, profile };
  }

  modelServiceLogs(id) {
    const central = this.fluxvlaServing.logsFor(id);
    if (central) return central;
    const station = this.store.snapshot().stations.find((item) => item.modelService?.id === id);
    return station ? station.modelService.logs || [] : null;
  }

  deploymentLogs(jobId) {
    return this.store.snapshot().events.filter((event) => event.jobId === jobId).slice(-100)
      .map((event) => event.message || event.type);
  }

  async modelService(input, { start = false, stop = false, background = false } = {}) {
    invariant(isPlainObject(input) && nonEmptyString(input.modelId), 400, "MODEL_REQUIRED", "请选择模型版本");
    const model = this.getModelAsset(input.modelId);
    invariant(model.status === "ready" && (model.executor === "fluxvla" || model.lineage?.framework === "fluxvla"),
      409, "MODEL_NOT_READY", "请选择已就绪的 FluxVLA 模型");
    const { spec, serveMode, key, selected } = await this.#servingSpec(model, input);
    if (serveMode === "local_ipc") {
      const request = (draft) => {
        const station = draft.stations.find((item) => item.id === input.stationId && !item.deletedAt);
        invariant(station && station.lastSeenAt && Date.now() - Date.parse(station.lastSeenAt) <= this.heartbeatTimeoutMs && station.availability !== "offline",
          409, "STATION_OFFLINE", "请选择在线工位");
        invariant(station.capabilities?.includes("fluxvla.serving"), 409, "CAPABILITY_UNAVAILABLE", "工位 Agent 尚未启用独立模型服务");
        const current = station.modelService;
        if (stop) {
          if (current?.modelId && current.modelId !== model.id) return { state: "stopped", serveMode };
          invariant(!draft.jobs.some((j) => j.kind === "model.deployment" && j.stationId === station.id && activeJobStatuses.has(j.status)),
            409, "MODEL_SERVICE_IN_USE", "工位仍有活动的部署任务");
          if (!current || current.state === "stopped") return { state: "stopped", serveMode };
          if (current.state !== "stopping") {
            const id = randomUUID();
            station.modelService = { id, modelId: model.id, key: current.key, state: "stopping", request: { id, action: "stop" } };
          }
          return { state: "stopping", serveMode };
        }
        if (current?.key === key && (!start || ["ready", "loading"].includes(current.state))) return { state: current.state, managed: current.managed, logId: current.id, message: current.message, serveMode, device: spec.device, endpoint: current.endpoint, modelClass: current.modelClass, startedAt: current.startedAt, logs: current.logs || [] };
        if (!start) return { state: "stopped" };
        this.#assertStationAvailable(draft, station.id);
        invariant(!["loading", "stopping"].includes(current?.state), 409, "POLICY_LOADING", "工位正在加载另一个模型，请等待加载结束");
        const id = randomUUID();
        station.modelService = { id, modelId: model.id, key, state: "loading", request: { id, ...spec } };
        return { state: "loading", serveMode, logId: id };
      };
      return start || stop ? this.store.transaction(request) : request(this.store.snapshot());
    }
    invariant(this.fluxvlaServing, 503, "SERVING_UNAVAILABLE", "推理服务未配置");
    const options = { serveMode, device: spec.device };
    if (stop) return this.fluxvlaServing.stopServing(selected, options);
    if (!start) return this.fluxvlaServing.inspectServing(selected, options);
    const identity = await this.fluxvlaServing.resolveServing(selected, { ...options, background });
    if (background || !identity.managed) return { serveMode, ...identity };
    return this.fluxvlaServing.inspectServing(selected, options);
  }

  async createModelDeployment(input, requestedBy = "operator", requestedByName = null) {
    invariant(isPlainObject(input), 400, "INVALID_BODY", "模型部署请求必须是 JSON 对象");
    invariant(nonEmptyString(input.modelId), 400, "MODEL_REQUIRED", "必须选择一个模型版本");
    invariant(nonEmptyString(input.stationId), 400, "STATION_REQUIRED", "必须选择部署工位");
    invariant(nonEmptyString(input.task), 400, "TASK_REQUIRED", "必须填写部署任务描述");
    invariant(input.confirmMotion === true, 400, "MOTION_CONFIRMATION_REQUIRED", "启动真实机械臂前必须明确确认允许运动");
    const model = this.getModelAsset(input.modelId.trim());
    invariant(model.status === "ready", 409, "MODEL_NOT_READY", "当前模型版本不可部署");
    invariant(nonEmptyString(model.checkpointPath), 422, "MODEL_ARTIFACT_MISSING", "当前模型未登记有效权重路径");
    const isFlux = model.executor === "fluxvla" || model.lineage?.framework === "fluxvla";
    const servingSpec = isFlux ? await this.#servingSpec(model, input) : null;
    if (model.storageMode !== "external" && servingSpec?.serveMode !== "remote_tcp") {
      invariant(isPathWithin(resolve(model.checkpointPath), this.dataRoot), 422, "MODEL_PATH_UNSAFE", "本地模型权重路径不在平台数据目录内");
      await access(model.checkpointPath).catch(() => invariant(false, 409, "MODEL_ARTIFACT_MISSING", "模型权重文件已不存在，请重新登记模型"));
    }
    const stationId = input.stationId.trim().toUpperCase();
    const task = input.task.trim().slice(0, 512);
    const duration = Number(input.duration ?? 60);
    const overrideHz = isFlux ? input.fluxvlaSpec?.configOverrides?.["robot.control_hz"] : undefined;
    const fps = Number(overrideHz ?? input.fps ?? 30);
    const device = nonEmptyString(input.device) && input.device.trim().toLowerCase() !== "auto" ? input.device.trim() : null;
    invariant(Number.isFinite(duration) && duration >= 1 && duration <= 3600, 400, "INVALID_DURATION", "部署时长必须为 1 到 3600 秒");
    invariant(Number.isFinite(fps) && fps >= 1 && fps <= 60, 400, "INVALID_FPS", "部署帧率必须为 1 到 60");
    const fx = servingSpec?.spec.fluxvlaSpec;
    const serveMode = servingSpec?.serveMode;
    if (fx) {
      invariant(Number.isInteger(fps) && 180 % fps === 0 && (fx.dryRun || fx.mode !== "dagger" || fps === 30),
        400, "INVALID_FPS", "控制频率必须整除 180 Hz，DAgger 使用 30 Hz");
    }
    const cameraMapping = normalizeCameraMapping(input.cameraMapping, isFlux);
    const createdAt = isoNow();
    const jobId = createId("DEP");
    const checkStation = (draft) => {
      invariant(!this.warmingStations.has(stationId), 409, "STATION_OCCUPIED", `工位 ${stationId} 正在准备部署任务`);
      const station = draft.stations.find((item) => item.id === stationId && !item.deletedAt);
      invariant(station, 404, "STATION_NOT_FOUND", `工位 ${stationId} 不存在`);
      const heartbeatActive = station.lastSeenAt && Date.now() - new Date(station.lastSeenAt).getTime() <= this.heartbeatTimeoutMs;
      invariant(station.availability !== "offline" && heartbeatActive, 409, "STATION_OFFLINE", `工位 ${stationId} 当前离线`);
      const capabilities = station.capabilities || [];
      invariant(capabilities.includes("lerobot.deployment") || capabilities.includes("lerobot.rollout")
        || (isFlux && capabilities.includes("fluxvla.deployment")), 409, "CAPABILITY_UNAVAILABLE", "该工位不支持所选模型部署");
      if (fx) this.#assertStationAvailable(draft, stationId);
      if (fx?.dryRun) return {};
      invariant(station.hardwareSummary?.checkedAt && Date.now() - new Date(station.hardwareSummary.checkedAt).getTime() <= 60000, 409, "HARDWARE_STATUS_STALE", "硬件状态已过期，请等待 Agent 重新检测");
      const follower = station.hardwareSnapshot?.devices?.find((item) => item.kind === "robot" && item.role === "follower");
      const cameras = station.hardwareSnapshot?.devices?.filter((item) => item.kind === "camera" && item.ready) || [];
      invariant(follower?.ready, 409, "FOLLOWER_NOT_READY", "Panthera Follower 尚未就绪，不能部署模型");
      if (fx) {
        if (fx.mode === "dagger") {
          invariant(capabilities.includes("fluxvla.dagger") && station.hardwareSnapshot.devices.some((item) =>
            item.kind === "robot" && item.role === "leader" && item.ready), 409, "LEADER_NOT_READY", "DAgger 需要已就绪的主臂和纠偏能力");
        }
        const defaults = station.cameraRoleDefaults || {};
        const head = cameraMapping.head || cameraMapping.top || defaults.head || defaults.top;
        const wrist = cameraMapping.wrist || defaults.wrist;
        const serials = new Set(cameras.map((camera) => camera.serialNumber).filter(Boolean));
        invariant(cameras.length >= 2 && head !== wrist && serials.has(head) && serials.has(wrist),
          422, "CAMERA_MAPPING_REQUIRED", "请选择两台不同的就绪相机并绑定头部和手腕序列号");
        return { head, wrist };
      }
      invariant(cameras.length > 0, 409, "CAMERA_NOT_READY", "没有可用相机，不能部署模型");
      this.#assertStationAvailable(draft, stationId);
    };
    let policyEndpoint = null;
    let releaseInstance;
    if (fx && serveMode !== "local_ipc") {
      checkStation(this.store.snapshot());
      invariant(this.fluxvlaServing, 503, "SERVING_UNAVAILABLE", "FluxVLA 推理服务未配置");
      this.warmingStations.add(stationId);
      try {
        const retainUntil = new Promise((done) => { releaseInstance = done; });
        const serving = await this.fluxvlaServing.resolveServing(servingSpec.selected, { serveMode, device, retainUntil, readyOnly: true });
        policyEndpoint = serving.endpoint;
        fx.modelClass ||= serving.modelClass;
      } finally {
        this.warmingStations.delete(stationId);
      }
    }
    return this.store.transaction((draft) => {
      const resolvedCameras = checkStation(draft);
      if (serveMode === "local_ipc") {
        const resident = draft.stations.find((item) => item.id === stationId)?.modelService;
        invariant(resident?.key === servingSpec.key && resident.state === "ready" && resident.endpoint,
          409, "POLICY_NOT_READY", "请先启动所选模型的模型服务，等待就绪后再启动机械臂");
        policyEndpoint = resident.endpoint;
        fx.modelClass ||= resident.modelClass;
      }
      invariant(draft.modelAssets.some((item) => item.id === model.id && item.status === "ready"),
        409, "MODEL_NOT_READY", "模型已不可用");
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
          executor: isFlux ? "fluxvla" : "lerobot-rollout-v0.6.1",
          ...(fx && { serveMode, policyEndpoint, normStatsPath: fx.statistics, resolvedCameras, fluxvlaSpec: fx }),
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
      if (fx) job.spec.effectiveConfig = captureEffectiveConfig(job.spec, servingSpec.profile, createdAt);
      draft.jobs.push(job);
      appendEvent(draft, job, { type: "deployment.created", message: `已选择模型 ${model.name}，等待工位 Agent 启动` });
      return job;
    }).finally(() => releaseInstance?.());
  }

  async #runDatasetConversion(job) {
    try {
      await this.reportJobEvent(job.id, { status: "running", message: "正在转换为独立 LeRobot v2.1 数据集产物" });
      const dataset = await this.storage.convertDataset({
        sourceDatasetId: job.spec.sourceDatasetId,
        outputDatasetId: job.spec.outputDatasetId,
        conversionId: job.spec.conversionId,
        policyId: job.spec.strategy,
        fps: job.spec.fps,
        storageMode: job.spec.storageMode || "video",
        cameraProfile: job.spec.cameraProfile || "lerobot",
        trimIdle: job.spec.trimIdle === true,
        taskOverride: job.spec.taskOverride || null,
        jobId: job.id,
        requestedBy: job.requestedBy,
        requestedByName: job.requestedByName,
        onProgress: ({ completed, total }) => this.reportJobEvent(job.id, {
          type: "progress.updated",
          completed,
          target: total,
          message: `正在转换 LeRobot v2.1：已完成 ${completed}/${total} 条 Episode`,
        }).catch(() => undefined),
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

  async createDatasetQcJob(input, requestedBy = "operator", requestedByName = null) {
    invariant(this.qcService, 503, "QC_SERVICE_UNAVAILABLE", "质检服务尚未就绪");
    invariant(isPlainObject(input), 400, "INVALID_BODY", "质检请求必须是 JSON 对象");
    invariant(nonEmptyString(input.datasetId), 400, "DATASET_REQUIRED", "必须选择待质检数据集");
    const datasetId = input.datasetId.trim();
    const actionHorizon = input.actionHorizon === undefined || input.actionHorizon === null || input.actionHorizon === ""
      ? 50
      : Number(input.actionHorizon);
    invariant(Number.isInteger(actionHorizon) && actionHorizon >= 1 && actionHorizon <= 500, 400, "INVALID_HORIZON", "actionHorizon 必须是 1 到 500 之间的整数");
    const referenceDatasetId = nonEmptyString(input.referenceDatasetId) ? input.referenceDatasetId.trim() : null;
    const requestedStationId = nonEmptyString(input.stationId) ? input.stationId.trim().toUpperCase() : null;
    const createdAt = isoNow();
    const jobId = createId("QCJ");
    const job = await this.store.transaction((draft) => {
      const source = draft.datasets.find((item) => item.id === datasetId);
      invariant(source, 404, "DATASET_NOT_FOUND", `数据集 ${datasetId} 不存在`);
      invariant(source.status === "ready", 409, "DATASET_NOT_READY", "只有已就绪数据集可以执行入库质检");
      if (referenceDatasetId) {
        const ref = draft.datasets.find((item) => item.id === referenceDatasetId);
        invariant(ref, 404, "REFERENCE_DATASET_NOT_FOUND", `对照数据集 ${referenceDatasetId} 不存在`);
      }
      const stationId = requestedStationId || source.stationId || null;
      const nextJob = {
        id: jobId,
        kind: "dataset.qc",
        stationId,
        name: `${source.name || source.id} · 入库质检`,
        requestedBy,
        requestedByName: requesterName(draft, requestedBy, requestedByName),
        status: "queued",
        progress: { completed: 0, target: Math.max(1, Number(source.episodeCount) || 1), percent: 0 },
        spec: {
          datasetId,
          referenceDatasetId,
          actionHorizon,
          validGraspMin: input.validGraspMin ?? 0.75,
          validGraspMax: input.validGraspMax ?? 1.30,
          emptyCloseThreshold: input.emptyCloseThreshold ?? 0.50,
          unclosedThreshold: input.unclosedThreshold ?? 1.30,
          initiatedStationId: stationId,
        },
        datasetId,
        qcReportId: null,
        createdAt,
        updatedAt: createdAt,
        startedAt: null,
        endedAt: null,
        error: null,
      };
      draft.jobs.push(nextJob);
      appendEvent(draft, nextJob, { type: "job.created", message: `已创建入库质检任务（H=${actionHorizon}）` });
      return nextJob;
    });
    const controller = new AbortController();
    this.localJobControllers.set(job.id, controller);
    void this.#runDatasetQcJob(job, controller);
    return job;
  }

  async #runDatasetQcJob(job, controller) {
    try {
      if (controller.signal.aborted || this.store.snapshot().jobs.find((item) => item.id === job.id)?.status === "cancelled") return;
      await this.reportJobEvent(job.id, { status: "running", message: "正在运行 L1–L4 数据质检并生成 Contact Sheet" });
      if (controller.signal.aborted) return;
      const report = await this.qcService.runDatasetQc(job.spec.datasetId, {
        actionHorizon: job.spec.actionHorizon,
        referenceDatasetId: job.spec.referenceDatasetId,
        validGraspMin: job.spec.validGraspMin,
        validGraspMax: job.spec.validGraspMax,
        emptyCloseThreshold: job.spec.emptyCloseThreshold,
        unclosedThreshold: job.spec.unclosedThreshold,
        signal: controller.signal,
        onProgress: ({ completed, total }) => this.reportJobEvent(job.id, {
          type: "progress.updated",
          completed,
          target: total,
          message: `正在质检：已扫描 ${completed}/${total} 条 Episode`,
        }).catch(() => undefined),
      }, job.requestedBy || "operator");
      if (controller.signal.aborted || this.store.snapshot().jobs.find((item) => item.id === job.id)?.status === "cancelled") return;
      await this.store.transaction((draft) => {
        const current = draft.jobs.find((item) => item.id === job.id);
        if (current && current.status !== "cancelled") current.qcReportId = report.id;
        return current;
      });
      await this.reportJobEvent(job.id, { status: "completed", message: `质检完成，生成报告 ${report.id}（状态：${report.status}）` });
    } catch (error) {
      const current = this.store.snapshot().jobs.find((item) => item.id === job.id);
      if (current?.status === "cancelled" || error?.aborted || error?.code === "JOB_ABORTED" || controller.signal.aborted) {
        return;
      }
      await this.reportJobEvent(job.id, {
        status: "failed",
        code: error.code || "DATASET_QC_FAILED",
        message: error.message || String(error),
      }).catch(() => undefined);
    } finally {
      if (this.localJobControllers.get(job.id) === controller) {
        this.localJobControllers.delete(job.id);
      }
    }
  }

  async createModelAuditJob(input, requestedBy = "operator", requestedByName = null) {
    invariant(this.modelAuditService, 503, "MODEL_AUDIT_SERVICE_UNAVAILABLE", "模型审计服务尚未就绪");
    invariant(isPlainObject(input), 400, "INVALID_BODY", "模型审计请求必须是 JSON 对象");
    invariant(nonEmptyString(input.modelId), 400, "MODEL_REQUIRED", "必须选择待审计模型");
    const modelId = input.modelId.trim();
    const basePath = nonEmptyString(input.basePath) ? input.basePath.trim() : null;
    const datasetId = nonEmptyString(input.datasetId) ? input.datasetId.trim() : null;
    const checkVisionFrozen = input.checkVisionFrozen !== false;
    const freezeModules = Array.isArray(input.freezeModules)
      ? input.freezeModules.filter(nonEmptyString)
      : (checkVisionFrozen ? ["vision_encoder"] : []);
    const expectUpdatedModules = Array.isArray(input.expectUpdatedModules)
      ? input.expectUpdatedModules.filter(nonEmptyString)
      : ["action_expert"];
    const freezeTol = Number.isFinite(Number(input.freezeTol)) && Number(input.freezeTol) >= 0 ? Number(input.freezeTol) : 1e-6;
    const requestedStationId = nonEmptyString(input.stationId) ? input.stationId.trim().toUpperCase() : null;
    const createdAt = isoNow();
    const jobId = createId("AUDJ");
    const job = await this.store.transaction((draft) => {
      const model = (draft.modelAssets || []).find((item) => item.id === modelId);
      invariant(model, 404, "MODEL_NOT_FOUND", `模型 ${modelId} 不存在`);
      if (basePath && model.lineage) {
        model.lineage.baseModelPath = basePath;
        model.updatedAt = createdAt;
      }
      const nextJob = {
        id: jobId,
        kind: "model.audit",
        stationId: requestedStationId || null,
        name: `${model.name || model.id} · 权重审计`,
        requestedBy,
        requestedByName: requesterName(draft, requestedBy, requestedByName),
        status: "queued",
        progress: { completed: 0, target: 1, percent: 0 },
        spec: {
          modelId,
          basePath: basePath || model.lineage?.baseModelPath || null,
          datasetId: datasetId || model.datasetId || null,
          freezeModules,
          expectUpdatedModules,
          freezeTol,
          initiatedStationId: requestedStationId || null,
        },
        modelId,
        auditReportId: null,
        createdAt,
        updatedAt: createdAt,
        startedAt: null,
        endedAt: null,
        error: null,
      };
      draft.jobs.push(nextJob);
      appendEvent(draft, nextJob, { type: "job.created", message: `已创建权重审计任务${basePath ? "（含基座 Weight Diff）" : ""}` });
      return nextJob;
    });
    const controller = new AbortController();
    this.localJobControllers.set(job.id, controller);
    void this.#runModelAuditJob(job, controller);
    return job;
  }

  async #runModelAuditJob(job, controller) {
    try {
      if (controller.signal.aborted || this.store.snapshot().jobs.find((item) => item.id === job.id)?.status === "cancelled") return;
      await this.reportJobEvent(job.id, { status: "running", message: "正在扫描权重张量、冻结层与 norm_stats" });
      if (controller.signal.aborted) return;
      const report = await this.modelAuditService.runModelAudit(job.spec.modelId, {
        basePath: job.spec.basePath,
        datasetId: job.spec.datasetId,
        freezeModules: job.spec.freezeModules,
        expectUpdatedModules: job.spec.expectUpdatedModules,
        freezeTol: job.spec.freezeTol,
        signal: controller.signal,
        onProgress: ({ completed, total }) => this.reportJobEvent(job.id, {
          type: "progress.updated",
          completed,
          target: total,
          message: `正在审计权重：已检查 ${completed}/${total} 个张量`,
        }).catch(() => undefined),
      }, job.requestedBy || "operator");
      if (controller.signal.aborted || this.store.snapshot().jobs.find((item) => item.id === job.id)?.status === "cancelled") return;
      await this.store.transaction((draft) => {
        const current = draft.jobs.find((item) => item.id === job.id);
        if (current && current.status !== "cancelled") current.auditReportId = report.id;
        return current;
      });
      await this.reportJobEvent(job.id, { status: "completed", message: `权重审计完成，生成报告 ${report.id}（状态：${report.status}）` });
    } catch (error) {
      const current = this.store.snapshot().jobs.find((item) => item.id === job.id);
      if (current?.status === "cancelled" || error?.aborted || error?.code === "JOB_ABORTED" || controller.signal.aborted) {
        return;
      }
      await this.reportJobEvent(job.id, {
        status: "failed",
        code: error.code || "MODEL_AUDIT_FAILED",
        message: error.message || String(error),
      }).catch(() => undefined);
    } finally {
      if (this.localJobControllers.get(job.id) === controller) {
        this.localJobControllers.delete(job.id);
      }
    }
  }

  async createEvalAnalyzeJob(input, requestedBy = "operator", requestedByName = null) {
    invariant(this.evalService, 503, "EVAL_SERVICE_UNAVAILABLE", "评测分析服务尚未就绪");
    invariant(isPlainObject(input), 400, "INVALID_BODY", "评测分析请求必须是 JSON 对象");
    invariant(nonEmptyString(input.modelId), 400, "MODEL_REQUIRED", "必须选择待评测模型");
    invariant(nonEmptyString(input.sourceDir), 400, "SOURCE_DIR_REQUIRED", "必须提供本地 Rollout 目录");
    const modelId = input.modelId.trim();
    const sourceDir = input.sourceDir.trim();
    const mode = ["sim", "real", "dagger"].includes(input.mode) ? input.mode : "real";
    const stationId = nonEmptyString(input.stationId) ? input.stationId.trim().toUpperCase() : null;
    const deploymentJobId = nonEmptyString(input.deploymentJobId) ? input.deploymentJobId.trim() : null;
    const createdAt = isoNow();
    const jobId = createId("EVJ");
    const job = await this.store.transaction((draft) => {
      const model = (draft.modelAssets || []).find((item) => item.id === modelId);
      invariant(model, 404, "MODEL_NOT_FOUND", `模型 ${modelId} 不存在`);
      const nextJob = {
        id: jobId,
        kind: "eval.analysis",
        stationId,
        name: nonEmptyString(input.name) ? input.name.trim() : `${model.name || model.id} · ${mode} 评测分析`,
        requestedBy,
        requestedByName: requesterName(draft, requestedBy, requestedByName),
        status: "queued",
        progress: { completed: 0, target: 1, percent: 0 },
        spec: {
          modelId,
          sourceDir,
          mode,
          name: nonEmptyString(input.name) ? input.name.trim() : null,
          taskName: nonEmptyString(input.taskName) ? input.taskName.trim() : null,
          stationId,
          daggerDatasetId: nonEmptyString(input.daggerDatasetId) ? input.daggerDatasetId.trim() : null,
          deploymentJobId,
        },
        evalRunId: null,
        createdAt,
        updatedAt: createdAt,
        startedAt: null,
        endedAt: null,
        error: null,
      };
      draft.jobs.push(nextJob);
      appendEvent(draft, nextJob, { type: "job.created", message: `已创建评测漏斗与 6 帧墙分析任务（${mode}）` });
      return nextJob;
    });
    const controller = new AbortController();
    this.localJobControllers.set(job.id, controller);
    void this.#runEvalAnalyzeJob(job, controller);
    return job;
  }

  async #runEvalAnalyzeJob(job, controller) {
    try {
      if (controller.signal.aborted || this.store.snapshot().jobs.find((item) => item.id === job.id)?.status === "cancelled") return;
      await this.reportJobEvent(job.id, { status: "running", message: "正在解析 Rollout 漏斗、多维切片与 6 帧对比墙" });
      if (controller.signal.aborted) return;
      const evalRun = await this.evalService.analyzeRolloutDir({
        ...job.spec,
        signal: controller.signal,
        onProgress: ({ completed, total }) => this.reportJobEvent(job.id, {
          type: "progress.updated",
          completed,
          target: total,
          message: `正在分析 Rollout：已处理 ${completed}/${total} 条`,
        }).catch(() => undefined),
      }, job.requestedBy || "operator");
      if (controller.signal.aborted || this.store.snapshot().jobs.find((item) => item.id === job.id)?.status === "cancelled") return;
      await this.store.transaction((draft) => {
        const current = draft.jobs.find((item) => item.id === job.id);
        if (current && current.status !== "cancelled") current.evalRunId = evalRun.id;
        return current;
      });
      await this.reportJobEvent(job.id, { status: "completed", message: `评测分析完成，生成批次 ${evalRun.id}（共 ${evalRun.rolloutCount} 条 Rollout）` });
    } catch (error) {
      const current = this.store.snapshot().jobs.find((item) => item.id === job.id);
      if (current?.status === "cancelled" || error?.aborted || error?.code === "JOB_ABORTED" || controller.signal.aborted) {
        return;
      }
      await this.reportJobEvent(job.id, {
        status: "failed",
        code: error.code || "EVAL_ANALYSIS_FAILED",
        message: error.message || String(error),
      }).catch(() => undefined);
    } finally {
      if (this.localJobControllers.get(job.id) === controller) {
        this.localJobControllers.delete(job.id);
      }
    }
  }

  getNextAgentJob(stationId) {
    const job = this.store.snapshot().jobs.find((item) => item.stationId === stationId
      && item.status === "queued"
      && !["dataset.conversion", "dataset.qc", "model.audit", "eval.analysis"].includes(item.kind));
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
      if (cancelableAnalysisKinds.has(current.kind)) {
        invariant(["queued", "preparing", "running"].includes(current.status), 409, "JOB_NOT_ACTIVE", "任务当前不处于可停止状态");
        setJobStatus(current, "cancelled");
        appendEvent(draft, current, { type: "job.cancelled", message: "用户已取消后台分析任务" });
        return current;
      }
      if (current.spec?.executor === "fluxvla" && current.status === "queued") {
        setJobStatus(current, "cancelled");
        current.runtime.phase = "cancelled";
        appendEvent(draft, current, { type: "job.stop_requested", message: "已取消尚未领取的部署任务" });
        return current;
      }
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

    if (cancelableAnalysisKinds.has(job.kind)) {
      const controller = this.localJobControllers.get(jobId);
      this.localJobControllers.delete(jobId);
      controller?.abort();
      return this.getJob(jobId);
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

      if (job.runtime?.pendingControl && Number.isSafeInteger(event.controlAckSequence)
        && event.controlAckSequence >= job.controls?.at(-1)?.sequence) job.runtime.pendingControl = null;

      if (job.kind === "model.deployment" && isPlainObject(event.runtime)) {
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
      } else if (event.type === "deployment.episode.finished") {
        invariant(job.spec?.fluxvlaSpec?.cockpitSession && Number.isSafeInteger(event.episodeIndex) && event.episodeIndex > 0,
          400, "INVALID_EVENT", "无效的部署回合");
        const episodes = job.runtime.episodes || [];
        if (event.episodeIndex > (episodes.at(-1)?.episodeIndex || 0)) {
          const { episodeIndex, task, steps, durationS, parked, emergency, directory } = event;
          job.runtime.episodes = [...episodes, { episodeIndex, task, steps, durationS, parked, emergency, directory, ...(Number.isSafeInteger(event.humanSteps) && { humanSteps: event.humanSteps }), finishedAt: isoNow() }].slice(-100);
          job.progress.completed = job.runtime.episodes.length;
        }
      } else if (event.type === "deployment.phase.updated") {
        invariant(job.kind === "model.deployment", 409, "INVALID_EVENT", "只有模型部署任务可以上报部署阶段");
        invariant(["warming_up", "preflight", "connecting", "standby", "running", "homing", "stopping", "completed"].includes(event.phase), 400, "INVALID_DEPLOYMENT_PHASE", "模型部署阶段无效");
        if (job.spec?.executor === "fluxvla" && event.status === "running" && job.status === "preparing") setJobStatus(job, "running");
        job.runtime = { ...(job.runtime || {}), phase: event.phase, updatedAt: isoNow(), pendingControl: event.phase === "stopping" ? null : job.runtime?.pendingControl || null };
        if (event.phase === "running" && job.spec.fluxvlaSpec?.cockpitSession) {
          const start = job.controls?.findLast(c => c.command === "start_episode");
          if (start) {
            const { maxSteps, returnToZeroOnExit, openGripperOnStart } = start;
            job.runtime.episodeOptions = { maxSteps, returnToZeroOnExit, openGripperOnStart };
          }
        }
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
        const localProgressKinds = ["dataset.conversion", "dataset.qc", "model.audit", "eval.analysis"];
        invariant(["robotwin.collection", ...localProgressKinds].includes(job.kind), 409, "INVALID_EVENT", "只有采集、数据转换或分析任务可以上报进度");
        const completed = Number(event.completed);
        const target = Number(event.target ?? job.progress.target);
        if (localProgressKinds.includes(job.kind) && Number.isInteger(target) && target > 0) {
          job.progress.target = target;
        }
        invariant(Number.isInteger(completed) && completed >= 0 && completed <= job.progress.target, 400, "INVALID_PROGRESS", "任务进度无效");
        invariant(target === job.progress.target, 409, "INVALID_PROGRESS", "目标数量与任务不一致");
        invariant(["preparing", "running", "stopping"].includes(job.status), 409, "INVALID_EVENT", "任务当前不能上报进度");
        job.progress.completed = Math.max(job.progress.completed, completed);
        const rawPercent = Math.round((job.progress.completed / job.progress.target) * 100);
        // 数据转换与分析任务在全部扫描后还需落盘与汇总，未 completed 前最高显示 99%。
        job.progress.percent = localProgressKinds.includes(job.kind) ? Math.min(99, rawPercent) : rawPercent;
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
            if (!job.spec?.fluxvlaSpec?.cockpitSession) job.progress.completed = job.progress.target;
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
    if (result.kind === "model.deployment") this.fluxvlaServing?.liveLogs?.emit(`job:${jobId}`);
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
