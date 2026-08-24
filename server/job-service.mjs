import { randomUUID } from "node:crypto";
import { invariant } from "./errors.mjs";
import { createAgentToken, hashAgentToken } from "./auth-service.mjs";

export const activeJobStatuses = new Set(["queued", "preparing", "running", "stopping"]);

const allowedTransitions = {
  queued: new Set(["preparing", "running", "stopping", "cancelled", "failed"]),
  preparing: new Set(["running", "stopping", "cancelled", "failed"]),
  running: new Set(["stopping", "completed", "cancelled", "failed"]),
  stopping: new Set(["completed", "cancelled", "failed"]),
  completed: new Set(),
  cancelled: new Set(),
  failed: new Set(),
};

const isoNow = () => new Date().toISOString();
const createId = (prefix) => `${prefix}-${new Date().toISOString().slice(2, 10).replaceAll("-", "")}-${randomUUID().slice(0, 6).toUpperCase()}`;
const isPlainObject = (value) => value && typeof value === "object" && !Array.isArray(value);
const nonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;

const publicStation = (station) => {
  const { agentTokenHash, ...safeStation } = station;
  return safeStation;
};

const appendEvent = (draft, job, event) => {
  draft.events.push({
    id: createId("EVT"),
    jobId: job.id,
    stationId: job.stationId,
    status: job.status,
    type: event.type || "status.changed",
    message: event.message || null,
    createdAt: isoNow(),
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
  constructor({ store, adapter, catalog, systemInfo }) {
    this.store = store;
    this.adapter = adapter;
    this.catalog = catalog;
    this.systemInfo = systemInfo;
  }

  async recoverInterruptedJobs() {
    return this.store.transaction((draft) => {
      const recovered = [];
      draft.jobs.forEach((job) => {
        if (!activeJobStatuses.has(job.status)) return;
        job.status = "failed";
        job.updatedAt = isoNow();
        job.endedAt = job.updatedAt;
        job.error = { code: "SERVER_RESTARTED", message: "平台服务重启，模拟任务已中断" };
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
      stateVersion: state.version,
      timestamp: isoNow(),
    };
  }

  getCatalog() {
    return structuredClone(this.catalog);
  }

  getSystemStorage() {
    return this.systemInfo.getStorage();
  }

  getSystemResources() {
    return this.systemInfo.getResources();
  }

  listStations() {
    const state = this.store.snapshot();
    return state.stations.map((station) => {
      const activeJob = state.jobs.find((job) => job.stationId === station.id && activeJobStatuses.has(job.status));
      return publicStation({
        ...station,
        status: station.availability === "offline" ? "offline" : activeJob ? "busy" : "online",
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
        availability: "online",
        gpu: nonEmptyString(input.gpu) ? input.gpu.trim() : "未上报",
        gpuCount: Number.isInteger(input.gpuCount) ? input.gpuCount : 0,
        load: 0,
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

  async heartbeat(stationId, payload, agentToken = null) {
    invariant(isPlainObject(payload), 400, "INVALID_BODY", "心跳请求必须是 JSON 对象");
    return this.store.transaction((draft) => {
      const station = draft.stations.find((item) => item.id === stationId);
      invariant(station, 404, "STATION_NOT_FOUND", `工位 ${stationId} 不存在`);
      if (station.agentTokenHash) {
        invariant(nonEmptyString(agentToken), 401, "INVALID_AGENT_TOKEN", "工位 Agent 凭证缺失");
        invariant(hashAgentToken(agentToken) === station.agentTokenHash, 401, "INVALID_AGENT_TOKEN", "工位 Agent 凭证无效");
      }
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
    return datasets.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  listEpisodes(filters = {}) {
    let episodes = this.store.snapshot().episodes;
    if (filters.datasetId) episodes = episodes.filter((episode) => episode.datasetId === filters.datasetId);
    if (filters.jobId) episodes = episodes.filter((episode) => episode.jobId === filters.jobId);
    if (filters.stationId) episodes = episodes.filter((episode) => episode.stationId === filters.stationId);
    return episodes.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async createCollection(input, requestedBy = "operator") {
    this.#validateCollection(input);
    const createdAt = isoNow();
    const jobId = createId("COL");
    const datasetId = createId("DS");
    const job = await this.store.transaction((draft) => {
      const station = draft.stations.find((item) => item.id === input.stationId);
      invariant(station, 404, "STATION_NOT_FOUND", `工位 ${input.stationId} 不存在`);
      invariant(station.availability !== "offline", 409, "STATION_OFFLINE", `工位 ${input.stationId} 当前离线`);
      invariant(station.capabilities.includes("robotwin.collection"), 409, "CAPABILITY_UNAVAILABLE", "该工位不支持 RoboTwin 仿真采集");
      this.#assertStationAvailable(draft, input.stationId);

      const nextJob = {
        id: jobId,
        kind: "robotwin.collection",
        stationId: input.stationId,
        name: input.name.trim(),
        requestedBy,
        status: "queued",
        progress: { completed: 0, target: input.spec.episodeCount, percent: 0 },
        spec: {
          taskName: input.spec.taskName,
          taskConfig: input.spec.taskConfig,
          gpuId: input.spec.gpuId,
          episodeCount: input.spec.episodeCount,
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

    void this.adapter.startCollection(job, (event) => this.reportJobEvent(job.id, event))
      .catch((error) => this.reportJobEvent(job.id, {
        status: "failed",
        message: error instanceof Error ? error.message : String(error),
      }));
    return job;
  }

  async createReplay(input, requestedBy = "operator") {
    invariant(isPlainObject(input), 400, "INVALID_BODY", "回放请求必须是 JSON 对象");
    invariant(nonEmptyString(input.episodeId), 400, "EPISODE_REQUIRED", "必须选择一条轨迹");
    invariant(nonEmptyString(input.stationId), 400, "STATION_REQUIRED", "必须选择执行回放的工位");
    const renderFrequency = Number(input.renderFrequency ?? this.catalog.replay.renderFrequency.default);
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

    void this.adapter.startReplay(job, (event) => this.reportJobEvent(job.id, event))
      .catch((error) => this.reportJobEvent(job.id, {
        status: "failed",
        message: error instanceof Error ? error.message : String(error),
      }));
    return job;
  }

  async stopJob(jobId) {
    const job = await this.store.transaction((draft) => {
      const current = draft.jobs.find((item) => item.id === jobId);
      invariant(current, 404, "JOB_NOT_FOUND", `任务 ${jobId} 不存在`);
      invariant(activeJobStatuses.has(current.status), 409, "JOB_NOT_ACTIVE", "任务当前不处于可停止状态");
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

  async reportJobEvent(jobId, event) {
    invariant(isPlainObject(event), 400, "INVALID_EVENT", "任务事件必须是 JSON 对象");
    return this.store.transaction((draft) => {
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
        if (job.status === "cancelled") dataset.status = job.progress.completed > 0 ? "partial" : "cancelled";
        if (job.status === "failed") dataset.status = job.progress.completed > 0 ? "partial" : "failed";
      }

      appendEvent(draft, job, event);
      return job;
    });
  }

  #validateCollection(input) {
    invariant(isPlainObject(input), 400, "INVALID_BODY", "采集任务请求必须是 JSON 对象");
    invariant(nonEmptyString(input.name), 400, "NAME_REQUIRED", "必须填写任务名称");
    invariant(nonEmptyString(input.stationId), 400, "STATION_REQUIRED", "必须选择执行工位");
    invariant(isPlainObject(input.spec), 400, "SPEC_REQUIRED", "必须提供 RoboTwin 任务参数");
    invariant(nonEmptyString(input.spec.taskName), 400, "TASK_NAME_REQUIRED", "必须选择 RoboTwin 任务");
    invariant(nonEmptyString(input.spec.taskConfig), 400, "TASK_CONFIG_REQUIRED", "必须选择 RoboTwin 任务配置");
    const catalogTask = this.catalog.collection.tasks.find((task) => task.taskName === input.spec.taskName);
    invariant(catalogTask, 400, "UNKNOWN_TASK", `未登记的 RoboTwin 任务：${input.spec.taskName}`);
    invariant(catalogTask.configs.includes(input.spec.taskConfig), 400, "UNKNOWN_TASK_CONFIG", `任务配置 ${input.spec.taskConfig} 不属于 ${input.spec.taskName}`);
    invariant(Number.isInteger(input.spec.episodeCount) && input.spec.episodeCount >= 1 && input.spec.episodeCount <= 1000, 400, "INVALID_EPISODE_COUNT", "目标轨迹数必须为 1 到 1000 的整数");
    invariant(Number.isInteger(input.spec.gpuId) && input.spec.gpuId >= 0 && input.spec.gpuId <= 15, 400, "INVALID_GPU_ID", "GPU 编号必须为 0 到 15 的整数");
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
