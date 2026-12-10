import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { runHardwareDiscoveryJob } from "./device-discovery-runner.mjs";
import { realDeviceProbe, resolveHardwareProbeConfig } from "./device-probe.mjs";
import { runLerobotJob } from "./lerobot-runner.mjs";
import { runLerobotDeploymentJob } from "./lerobot-deployment-runner.mjs";
import { createPreviewHub } from "./preview-hub.mjs";
import { discoverRobotwinCatalog, runRobotwinJob } from "./robotwin-runner.mjs";
import { resumePendingUploads } from "./uploader.mjs";
import { browseDirectory, pickLocalDirectory } from "../../api/src/fs-browser.mjs";

const execFileAsync = promisify(execFile);

const numberFromEnv = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
};

const normalizeServerUrl = (value) => {
  const url = new URL(String(value || "http://127.0.0.1:4173"));
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Station Agent 服务端地址无效");
  }
  return url.toString().replace(/\/$/, "");
};

const isoOrNull = (timestamp) => (timestamp ? new Date(timestamp).toISOString() : null);
const assertLoopbackHost = (host) => {
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
    throw new Error("Station Agent 状态接口只能监听本机回环地址");
  }
  return host;
};

const localIPv4 = () => Object.values(networkInterfaces())
  .flatMap((entries) => entries || [])
  .find((entry) => entry.family === "IPv4" && !entry.internal)?.address || null;

const readFirstHardwareValue = async (paths) => {
  for (const path of paths) {
    try {
      const value = (await readFile(path, "utf8")).trim();
      if (value) return value;
    } catch {
      // 某些系统没有 DMI 或 machine-id 文件，继续尝试其他稳定标识。
    }
  }
  return null;
};

const readCpuModel = async () => {
  try {
    const content = await readFile("/proc/cpuinfo", "utf8");
    return content.match(/^model name\s*:\s*(.+)$/m)?.[1]?.trim() || null;
  } catch {
    return null;
  }
};

const collectHardwareFingerprint = async () => {
  const values = {
    machineId: await readFirstHardwareValue(["/etc/machine-id", "/var/lib/dbus/machine-id"]),
    productUuid: await readFirstHardwareValue(["/sys/class/dmi/id/product_uuid"]),
    boardSerial: await readFirstHardwareValue(["/sys/class/dmi/id/board_serial"]),
    cpuModel: await readCpuModel(),
    architecture: process.arch,
  };
  const stableValues = Object.fromEntries(Object.entries(values).filter(([, value]) => value));
  if (!Object.keys(stableValues).length) return { fingerprint: null, sources: [] };
  return {
    fingerprint: createHash("sha256")
      .update(`htstation-hardware-v1:${JSON.stringify(stableValues)}`)
      .digest("hex"),
    sources: Object.keys(stableValues),
  };
};

const readGpuInfo = async () => {
  try {
    const { stdout } = await execFileAsync("nvidia-smi", [
      "--query-gpu=name,utilization.gpu,memory.used,memory.total",
      "--format=csv,noheader,nounits",
    ], { timeout: 2500 });
    const gpus = stdout.trim().split("\n").filter(Boolean).map((line) => {
      const [name, utilization, memoryUsed, memoryTotal] = line.split(",").map((item) => item.trim());
      return {
        name,
        utilizationPercent: Number(utilization) || 0,
        memoryUsedMiB: Number(memoryUsed) || 0,
        memoryTotalMiB: Number(memoryTotal) || 0,
      };
    });
    return { gpu: gpus[0]?.name || null, gpuCount: gpus.length, gpus };
  } catch {
    return { gpu: null, gpuCount: 0, gpus: [] };
  }
};

export const loadConfig = (env = process.env) => {
  const hardwareProbeConfig = resolveHardwareProbeConfig({ env });
  const configuredCapabilities = String(env.HTSTATION_AGENT_CAPABILITIES || "hardware.discovery,lerobot.collection,lerobot.deployment,robotwin.collection,robotwin.replay")
    .split(",").map((item) => item.trim()).filter(Boolean);
  if (configuredCapabilities.includes("lerobot.collection") && !configuredCapabilities.includes("lerobot.deployment")) configuredCapabilities.push("lerobot.deployment");
  const configuredRoles = String(env.HTSTATION_AGENT_ROLES || "")
    .split(",").map((item) => item.trim()).filter(Boolean);
  return {
    serverUrl: normalizeServerUrl(env.HTSTATION_AGENT_SERVER_URL || "http://127.0.0.1:4173"),
    statusHost: String(env.HTSTATION_AGENT_STATUS_HOST || "127.0.0.1"),
    statusPort: numberFromEnv(env.HTSTATION_AGENT_STATUS_PORT, 4174),
    stationId: null,
    token: null,
    intervalMs: numberFromEnv(env.HTSTATION_AGENT_INTERVAL_MS, 5000),
    jobPollIntervalMs: numberFromEnv(env.HTSTATION_AGENT_JOB_POLL_INTERVAL_MS, 1000),
    mockEpisodeMs: numberFromEnv(env.HTSTATION_AGENT_MOCK_EPISODE_MS, 100),
    enableJobPolling: env.HTSTATION_AGENT_ENABLE_JOB_POLLING !== "false",
    capabilities: configuredCapabilities,
    roles: configuredRoles,
    runner: String(env.HTSTATION_AGENT_RUNNER || "mock").trim().toLowerCase(),
    robotwinRoot: env.HTSTATION_ROBOTWIN_ROOT || null,
    robotwinPython: env.HTSTATION_ROBOTWIN_PYTHON || "python3",
    agentDataRoot: env.HTSTATION_AGENT_DATA_ROOT || null,
    robotwinProgressIntervalMs: numberFromEnv(env.HTSTATION_ROBOTWIN_PROGRESS_INTERVAL_MS, 5000),
    uploadChunkSizeBytes: numberFromEnv(env.HTSTATION_AGENT_UPLOAD_CHUNK_BYTES, 8 * 1024 * 1024),
    uploadMaxRetries: numberFromEnv(env.HTSTATION_AGENT_UPLOAD_MAX_RETRIES, 5),
    uploadRetryBaseMs: numberFromEnv(env.HTSTATION_AGENT_UPLOAD_RETRY_BASE_MS, 1000),
    hardwareProbe: env.HTSTATION_AGENT_HARDWARE_PROBE === "true",
    hardwareProbeIntervalMs: numberFromEnv(env.HTSTATION_AGENT_HARDWARE_INTERVAL_MS, 5000),
    hardwareProbeCacheMs: numberFromEnv(env.HTSTATION_AGENT_HARDWARE_CACHE_MS, 5000),
    lerobotPython: hardwareProbeConfig.python,
    pantheraSdkScripts: hardwareProbeConfig.sdkScripts,
    pantheraFollowerConfig: hardwareProbeConfig.followerConfig,
    pantheraLeaderConfig: hardwareProbeConfig.leaderConfig,
    lerobotRoot: hardwareProbeConfig.lerobotRoot,
    lerobotControlPollIntervalMs: numberFromEnv(env.HTSTATION_LEROBOT_CONTROL_POLL_INTERVAL_MS, 200),
  };
};

export const collectHardwareInfo = async () => {
  const gpuInfo = await readGpuInfo();
  const hardware = await collectHardwareFingerprint();
  return {
    host: hostname(),
    ip: localIPv4(),
    ...gpuInfo,
    hardwareFingerprint: hardware.fingerprint,
    hardwareFingerprintVersion: "v1",
    hardwareSources: hardware.sources,
    capabilities: undefined,
  };
};

const agentRequest = async (fetchImpl, config, path, method = "GET", body, token = config.token) => {
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (token) headers["X-HTStation-Agent-Token"] = token;
  const response = await fetchImpl(config.serverUrl + "/api/v1" + path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload?.error?.message || "请求失败：HTTP " + response.status);
    error.code = payload?.error?.code || "REQUEST_FAILED";
    throw error;
  }
  return payload.data;
};

const wait = (durationMs) => new Promise((resolve) => setTimeout(resolve, durationMs));

const readJsonBody = async (request) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("请求体不是有效的 JSON");
  }
};

const runMockJob = async ({ job, config, report }) => {
  await report(job.id, { status: "running", message: "Station Agent 已启动模拟执行" });
  if (job.kind === "robotwin.replay") {
    await wait(config.mockEpisodeMs);
    await report(job.id, { status: "completed", message: "Station Agent 模拟回放已完成" });
    return;
  }
  for (let completed = 0; completed < job.progress.target; completed += 1) {
    await wait(config.mockEpisodeMs);
    const updated = await report(job.id, { type: "episode.completed" });
    if (["completed", "cancelled", "failed"].includes(updated.status)) return;
  }
};

export const createAgent = ({ config, fetchImpl = fetch, hardwareInfo = collectHardwareInfo, jobRunner = null, previewHub = createPreviewHub(), hardwareProbeImpl = realDeviceProbe } = {}) => {
  const selectedJobRunner = jobRunner || ((input) => (
    input.job.kind === "hardware.discovery"
      ? runHardwareDiscoveryJob(input)
      : input.job.kind === "lerobot.collection" ? runLerobotJob(input)
        : input.job.kind === "model.deployment" ? runLerobotDeploymentJob(input)
      : config.runner === "robotwin" ? runRobotwinJob(input) : runMockJob(input)
  ));
  let stopped = true;
  let heartbeatTimer = null;
  let pollTimer = null;
  let hardwareTimer = null;
  let hardwareProbeInFlight = null;
  let lastHardwareProbe = null;
  let activeJobId = null;
  let activeJobAbortController = null;
  let activeJobPromise = null;
  let resumeInFlight = null;
  let startedAt = null;
  let lastHeartbeatAt = null;
  let lastSuccessfulHeartbeatAt = null;
  let lastHeartbeatError = null;
  let cachedRobotwinCatalog = null;
  const runtime = {
    stationId: config.stationId || null,
    token: config.token || null,
    serverUrl: normalizeServerUrl(config.serverUrl),
    identityStatus: config.stationId && config.token ? "registered" : "awaiting_login",
  };

  const runtimeConfig = () => ({ ...config, fetchImpl, serverUrl: runtime.serverUrl, token: runtime.token });

  const getDiscoveredRobotwinTasks = async () => {
    if (!config.robotwinRoot) return null;
    const now = Date.now();
    if (cachedRobotwinCatalog && now - cachedRobotwinCatalog.scannedAt < 60_000) {
      return cachedRobotwinCatalog.tasks;
    }
    const tasks = await discoverRobotwinCatalog(config.robotwinRoot).catch(() => []);
    cachedRobotwinCatalog = { tasks, scannedAt: now };
    return tasks.length ? tasks : null;
  };

  const heartbeat = async (knownHardwareInfo = null) => {
    if (!runtime.stationId || !runtime.token) throw new Error("Agent 尚未绑定工位，请先登录采集平台");
    lastHeartbeatAt = Date.now();
    try {
      const info = knownHardwareInfo || await hardwareInfo();
      const robotwinTasks = await getDiscoveredRobotwinTasks();
      const result = await agentRequest(fetchImpl, runtimeConfig(), "/stations/" + encodeURIComponent(runtime.stationId) + "/heartbeat", "POST", {
        ...info,
        capabilities: config.capabilities,
        ...(config.roles?.length ? { roles: config.roles } : {}),
        ...(robotwinTasks ? { robotwinTasks } : {}),
      }, runtime.token);
      lastSuccessfulHeartbeatAt = Date.now();
      lastHeartbeatError = null;
      return result;
    } catch (error) {
      lastHeartbeatError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  };

  const reportJobEvent = (jobId, event) => agentRequest(fetchImpl, runtimeConfig(), "/agent/jobs/" + encodeURIComponent(jobId) + "/events", "POST", event, runtime.token);
  const getJobControls = (jobId, after) => agentRequest(fetchImpl, runtimeConfig(), `/agent/jobs/${encodeURIComponent(jobId)}/controls?after=${encodeURIComponent(after)}`, "GET", undefined, runtime.token);

  const acquireHardwareProbe = async ({ force = false } = {}) => {
    const now = Date.now();
    const cacheMs = Number.isFinite(Number(config.hardwareProbeCacheMs)) ? Math.max(0, Number(config.hardwareProbeCacheMs)) : 5000;
    if (!force && lastHardwareProbe && now - lastHardwareProbe.completedAt <= cacheMs) {
      return { hardware: lastHardwareProbe.hardware, cached: true };
    }
    if (hardwareProbeInFlight) return hardwareProbeInFlight;
    hardwareProbeInFlight = (async () => {
      const hardware = await hardwareProbeImpl({
        python: config.lerobotPython,
        sdkScripts: config.pantheraSdkScripts,
        followerConfig: config.pantheraFollowerConfig,
        leaderConfig: config.pantheraLeaderConfig,
      });
      lastHardwareProbe = { hardware, completedAt: Date.now() };
      return { hardware, cached: false };
    })().finally(() => {
      hardwareProbeInFlight = null;
    });
    return hardwareProbeInFlight;
  };

  const probeHardware = async () => {
    if (!config.hardwareProbe || activeJobId || !runtime.stationId || !runtime.token) return null;
    try {
      const result = await acquireHardwareProbe();
      if (result.cached) return result.hardware;
      const hardware = result.hardware;
      await agentRequest(fetchImpl, runtimeConfig(), "/stations/" + encodeURIComponent(runtime.stationId) + "/hardware", "POST", hardware, runtime.token);
      return hardware;
    } catch (error) {
      console.error("[Station Agent] 硬件探测失败：" + error.message);
      return null;
    }
  };

  const scheduleHardwareProbe = (delayMs = config.hardwareProbeIntervalMs) => {
    if (stopped || !config.hardwareProbe || !runtime.stationId || !runtime.token) return;
    if (hardwareTimer) clearTimeout(hardwareTimer);
    hardwareTimer = setTimeout(() => void runHardwareProbe(), delayMs);
  };

  const runHardwareProbe = async () => {
    if (stopped) return;
    try { await probeHardware(); } finally { scheduleHardwareProbe(); }
  };

  const resumeUploads = async () => {
    if (resumeInFlight || !runtime.stationId || !runtime.token) return resumeInFlight;
    const agentDataRoot = config.agentDataRoot || join(process.cwd(), "HTStationData", "agent-staging");
    resumeInFlight = resumePendingUploads({
      agentDataRoot,
      stationId: runtime.stationId,
      serverUrl: runtime.serverUrl,
      token: runtime.token,
      fetchImpl,
      report: reportJobEvent,
      chunkSizeBytes: config.uploadChunkSizeBytes,
      maxRetries: config.uploadMaxRetries,
      retryBaseMs: config.uploadRetryBaseMs,
      onProgress: (event) => reportJobEvent(event.jobId, event),
    }).finally(() => {
      resumeInFlight = null;
    });
    return resumeInFlight;
  };

  const pollJobs = async () => {
    if (stopped || activeJobId || !config.enableJobPolling || !runtime.stationId || !runtime.token) return;
    try {
      await resumeUploads();
      const nextJob = await agentRequest(fetchImpl, runtimeConfig(), "/agent/jobs/next", "GET", undefined, runtime.token);
      if (!nextJob) return;
      const job = await agentRequest(fetchImpl, runtimeConfig(), "/agent/jobs/" + encodeURIComponent(nextJob.id) + "/accept", "POST", {}, runtime.token);
      activeJobId = job.id;
      if (job.kind === "lerobot.collection") previewHub.setActiveJob(job.id);
      activeJobAbortController = new AbortController();
      activeJobPromise = selectedJobRunner({
        job,
        config: runtimeConfig(),
        report: reportJobEvent,
        getControls: getJobControls,
        signal: activeJobAbortController.signal,
        publishPreview: (jobId, message) => previewHub.publish(jobId, message),
        clearPreview: (jobId) => previewHub.clear(jobId),
        ...(job.kind === "hardware.discovery" ? {
          probe: async () => (await acquireHardwareProbe()).hardware,
        } : {}),
      });
      await activeJobPromise;
    } catch (error) {
      console.error("[Station Agent] " + (runtime.stationId || "未绑定工位") + " 任务执行失败：" + error.message);
    } finally {
      activeJobId = null;
      activeJobAbortController = null;
      activeJobPromise = null;
    }
  };

  const scheduleHeartbeat = () => {
    if (stopped || !runtime.stationId || !runtime.token) return;
    heartbeatTimer = setTimeout(() => void runHeartbeat(), config.intervalMs);
  };

  const schedulePoll = () => {
    if (stopped || !config.enableJobPolling || !runtime.stationId || !runtime.token) return;
    pollTimer = setTimeout(() => void runPoll(), config.jobPollIntervalMs);
  };

  const runHeartbeat = async () => {
    if (stopped) return;
    try {
      await heartbeat();
      console.log("[Station Agent] " + runtime.stationId + " 心跳正常");
    } catch (error) {
      if (["INVALID_AGENT_TOKEN", "STATION_NOT_FOUND"].includes(error.code)) {
        runtime.stationId = null;
        runtime.token = null;
        runtime.identityStatus = "awaiting_login";
        console.error("[Station Agent] 当前工位凭证已失效，请登录采集平台重新绑定");
      } else if (runtime.stationId) {
        console.error("[Station Agent] " + runtime.stationId + " 心跳失败：" + error.message);
      }
    } finally {
      scheduleHeartbeat();
    }
  };

  const runPoll = async () => {
    if (stopped) return;
    try {
      await pollJobs();
    } finally {
      schedulePoll();
    }
  };

  return {
    previewHub,
    getServerOrigin: () => new URL(runtime.serverUrl).origin,
    heartbeat,
    pollJobs,
    bindSession: (challenge) => agentRequest(fetchImpl, runtimeConfig(), "/auth/station-context/bind", "POST", { challenge }, runtime.token),
    async enrollSession(challenge, serverUrl = null) {
      const info = await hardwareInfo();
      const enrollmentConfig = { ...runtimeConfig(), serverUrl: normalizeServerUrl(serverUrl || runtime.serverUrl) };
      const result = await agentRequest(fetchImpl, enrollmentConfig, "/agent/enroll", "POST", {
        challenge,
        ...info,
        capabilities: config.capabilities,
        ...(config.roles?.length ? { roles: config.roles } : {}),
      }, null);
      runtime.stationId = result.station.id;
      runtime.token = result.agentToken;
      runtime.serverUrl = enrollmentConfig.serverUrl;
      runtime.identityStatus = "registered";
      // 入网结果不能等待电机探测或上传恢复，否则浏览器会话绑定请求会超时。
      // 复用本次已读取的主机信息，避免重复执行 GPU 等耗时查询。
      await heartbeat(info);
      void resumeUploads().catch((error) => console.error("[Station Agent] 上传恢复失败：" + error.message));
      if (heartbeatTimer) clearTimeout(heartbeatTimer);
      scheduleHeartbeat();
      scheduleHardwareProbe(0);
      if (pollTimer) clearTimeout(pollTimer);
      if (config.enableJobPolling) schedulePoll();
      return { station: result.station, matched: result.matched };
    },
    getStatus() {
      const heartbeatFresh = lastSuccessfulHeartbeatAt
        && Date.now() - lastSuccessfulHeartbeatAt <= Math.max(config.intervalMs * 3, 15000);
      return {
        status: !stopped && !runtime.token ? "unregistered" : !stopped && heartbeatFresh ? "online" : "offline",
        process: stopped || startedAt === null ? "stopped" : "running",
        stationId: runtime.stationId,
        identityStatus: runtime.identityStatus,
        lastHeartbeatAt: isoOrNull(lastHeartbeatAt),
        lastSuccessfulHeartbeatAt: isoOrNull(lastSuccessfulHeartbeatAt),
        lastHeartbeatError: lastHeartbeatError || null,
        checkedAt: new Date().toISOString(),
      };
    },
    async start() {
      stopped = false;
      startedAt = startedAt || Date.now();
      if (runtime.stationId && runtime.token) {
        await runHeartbeat();
        await resumeUploads();
        if (config.hardwareProbe) { await probeHardware(); scheduleHardwareProbe(); }
        if (config.enableJobPolling) await runPoll();
      }
    },
    async stop() {
      stopped = true;
      if (heartbeatTimer) clearTimeout(heartbeatTimer);
      if (pollTimer) clearTimeout(pollTimer);
      if (hardwareTimer) clearTimeout(hardwareTimer);
      heartbeatTimer = null;
      pollTimer = null;
      hardwareTimer = null;
      activeJobAbortController?.abort();
      if (activeJobPromise) {
        await Promise.race([
          activeJobPromise.catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, 5000)),
        ]);
      }
    },
  };
};

export const createAgentStatusServer = (agent, { host = "127.0.0.1", port = 4174 } = {}) => {
  assertLoopbackHost(host);
  const server = createServer((request, response) => {
    const origin = request.headers.origin;
    const expectedOrigin = agent.getServerOrigin();
    const allowedOrigins = new Set([expectedOrigin, "http://127.0.0.1:4173", "http://localhost:4173"]);
    if (origin && !allowedOrigins.has(origin)) {
      response.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: { code: "ORIGIN_FORBIDDEN", message: "请求来源不在 HTStation 允许范围内" } }));
      return;
    }
    response.setHeader("Access-Control-Allow-Origin", origin || expectedOrigin);
    response.setHeader("Vary", "Origin");
    response.setHeader("Cache-Control", "no-store");

    if (request.method === "OPTIONS") {
      response.writeHead(204, {
        Allow: "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Accept, Content-Type",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      });
      response.end();
      return;
    }

    const parsedUrl = new URL(request.url || "/", `http://${request.headers.host || host}`);
    const pathname = parsedUrl.pathname;
    if (request.method === "GET" && pathname === "/fs/browse") {
      const targetPath = parsedUrl.searchParams.get("path") || "";
      void browseDirectory(targetPath).then((data) => {
        const body = JSON.stringify({ data });
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
        });
        response.end(body);
      }).catch((error) => {
        const body = JSON.stringify({ error: { code: error.code || "FS_BROWSE_FAILED", message: error.message } });
        response.writeHead(error.status || 400, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
        });
        response.end(body);
      });
      return;
    }

    if (request.method === "POST" && pathname === "/fs/pick-directory") {
      void readJsonBody(request).then(async ({ initialPath = "", title = "选择模型权重目录" }) => {
        const result = await pickLocalDirectory({ initialPath, title });
        const body = JSON.stringify({ data: result });
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
        });
        response.end(body);
      }).catch((error) => {
        const body = JSON.stringify({ error: { code: error.code || "NATIVE_PICKER_UNAVAILABLE", message: error.message } });
        response.writeHead(error.status || 503, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
        });
        response.end(body);
      });
      return;
    }

    if (request.method === "POST" && ["/bind-session", "/enroll-session"].includes(pathname)) {
      void readJsonBody(request).then(async ({ challenge, serverUrl }) => {
        const requestOrigin = typeof request.headers.origin === "string" ? request.headers.origin : null;
        const targetServerUrl = serverUrl || requestOrigin || null;
        const result = pathname === "/enroll-session"
          ? await agent.enrollSession(challenge, targetServerUrl)
          : await agent.bindSession(challenge);
        const body = JSON.stringify({ data: result });
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
        });
        response.end(body);
      }).catch((error) => {
        const body = JSON.stringify({ error: { code: "SESSION_BIND_FAILED", message: error.message } });
        response.writeHead(502, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
        });
        response.end(body);
      });
      return;
    }

    if (request.method !== "GET" || pathname !== "/status") {
      response.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "状态接口不存在" } }));
      return;
    }

    const body = JSON.stringify({ data: agent.getStatus() });
    response.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
    });
    response.end(body);
  });
  const previewServer = agent.previewHub?.attach(server, { allowedOrigin: () => agent.getServerOrigin() });

  return {
    server,
    host,
    port,
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve(server);
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
    },
    close() {
      previewServer?.clients?.forEach((client) => client.close());
      previewServer?.close();
      if (!server.listening) return Promise.resolve();
      return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
};

const isEntryPoint = process.argv[1] && process.argv[1].endsWith("/agent.mjs");
if (isEntryPoint) {
  const config = loadConfig();
  const agent = createAgent({ config });
  const statusServer = createAgentStatusServer(agent, { host: config.statusHost, port: config.statusPort });
  const stop = async () => {
    await agent.stop();
    await statusServer.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await statusServer.listen();
      await agent.start();
}
