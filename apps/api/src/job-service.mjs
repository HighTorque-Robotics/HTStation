import { randomUUID } from "node:crypto";
import { invariant } from "./errors.mjs";
import { createAgentToken, hashAgentToken } from "./auth-service.mjs";

export const activeJobStatuses = new Set(["queued", "preparing", "running", "uploading", "stopping"]);
const stoppableJobStatuses = new Set(["queued", "preparing", "running", "stopping"]);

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
const requesterName = (draft, requestedBy, requestedByName) => (
  nonEmptyString(requestedByName)
    ? requestedByName.trim()
    : draft.users?.find((user) => user.username === requestedBy)?.displayName || null
);

const publicStation = (station) => {
  const { agentTokenHash, hardwareFingerprintHash, ...safeStation } = station;
  return safeStation;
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
  constructor({ store, adapter, catalog, systemInfo, storage = null, estimatedEpisodeBytes = 0, executionMode = "server_mock", heartbeatTimeoutMs = 15000 }) {
    this.store = store;
    this.adapter = adapter;
    this.catalog = catalog;
    this.systemInfo = systemInfo;
    this.storage = storage;
    this.estimatedEpisodeBytes = Number.isSafeInteger(Number(estimatedEpisodeBytes)) ? Number(estimatedEpisodeBytes) : 0;
    this.executionMode = executionMode;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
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

  listStations() {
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
      });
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

  listJobs(filters = {}) {
    let jobs = this.store.snapshot().jobs;
    if (filters.stationId) jobs = jobs.filter((job) => job.stationId === filters.stationId);
    if (filters.status) jobs = jobs.filter((job) => job.status === filters.status);
    if (filters.kind) jobs = jobs.filter((job) => job.kind === filters.kind);
    return jobs.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  getJob(jobId) {
    const job = this.store.snapshot().jobs.find((item) => item.id === jobId);
    invariant(job, 404, "JOB_NOT_FOUND", `任务 ${jobId} 不存在`);
    return job;
  }

  listDatasets(filters = {}) {
    let datasets = this.store.snapshot().datasets;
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
    let episodes = this.store.snapshot().episodes;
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
            overrides: structuredClone(input.spec.overrides || {}),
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
      setJobStatus(current, "stopping");
      appendEvent(draft, current, { type: "job.stop_requested", message: "用户请求停止任务" });
      return current;
    });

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

      if (event.type === "episode.completed") {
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
          job.progress.completed = job.progress.target;
          job.progress.percent = 100;
        }
        if (event.status === "failed") {
          job.error = { code: event.code || "ADAPTER_FAILED", message: event.message || "任务执行失败" };
        }
      }

      const dataset = draft.datasets.find((item) => item.jobId === job.id);
      if (dataset) {
        dataset.episodeCount = job.progress.completed;
        dataset.updatedAt = isoNow();
        if (job.status === "completed") dataset.status = "ready";
        if (job.status === "uploading") dataset.status = "uploading";
        if (job.status === "cancelled") dataset.status = job.progress.completed > 0 ? "partial" : "cancelled";
        if (job.status === "failed") dataset.status = job.progress.completed > 0 ? "partial" : "failed";
      }

      appendEvent(draft, job, event);
      return job;
    });
    if (["completed", "cancelled", "failed"].includes(result.status) && result.kind === "robotwin.collection") {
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
    invariant(input.spec.overrides === undefined || isPlainObject(input.spec.overrides), 400, "INVALID_ROBOTWIN_OVERRIDES", "RoboTwin 高级参数必须是 JSON 对象");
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
