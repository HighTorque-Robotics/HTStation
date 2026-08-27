import { execFile } from "node:child_process";
import { hostname, networkInterfaces } from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const numberFromEnv = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
};

const localIPv4 = () => Object.values(networkInterfaces())
  .flatMap((entries) => entries || [])
  .find((entry) => entry.family === "IPv4" && !entry.internal)?.address || null;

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
  const stationId = String(env.HTSTATION_AGENT_STATION_ID || "").trim().toUpperCase();
  const token = String(env.HTSTATION_AGENT_TOKEN || "").trim();
  if (!stationId) throw new Error("HTSTATION_AGENT_STATION_ID 未配置");
  if (!token) throw new Error("HTSTATION_AGENT_TOKEN 未配置");
  return {
    serverUrl: String(env.HTSTATION_AGENT_SERVER_URL || "http://127.0.0.1:4173").replace(/\/$/, ""),
    stationId,
    token,
    intervalMs: numberFromEnv(env.HTSTATION_AGENT_INTERVAL_MS, 5000),
    jobPollIntervalMs: numberFromEnv(env.HTSTATION_AGENT_JOB_POLL_INTERVAL_MS, 1000),
    mockEpisodeMs: numberFromEnv(env.HTSTATION_AGENT_MOCK_EPISODE_MS, 100),
    enableJobPolling: env.HTSTATION_AGENT_ENABLE_JOB_POLLING !== "false",
    capabilities: String(env.HTSTATION_AGENT_CAPABILITIES || "robotwin.collection,robotwin.replay")
      .split(",").map((item) => item.trim()).filter(Boolean),
  };
};

export const collectHardwareInfo = async () => {
  const gpuInfo = await readGpuInfo();
  return {
    host: hostname(),
    ip: localIPv4(),
    ...gpuInfo,
    capabilities: undefined,
  };
};

const agentRequest = async (fetchImpl, config, path, method = "GET", body) => {
  const response = await fetchImpl(config.serverUrl + "/api/v1" + path, {
    method,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-HTStation-Agent-Token": config.token,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error?.message || "请求失败：HTTP " + response.status);
  return payload.data;
};

const wait = (durationMs) => new Promise((resolve) => setTimeout(resolve, durationMs));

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

export const createAgent = ({ config, fetchImpl = fetch, hardwareInfo = collectHardwareInfo, jobRunner = runMockJob } = {}) => {
  let stopped = false;
  let heartbeatTimer = null;
  let pollTimer = null;
  let activeJobId = null;

  const heartbeat = async () => {
    const info = await hardwareInfo();
    return agentRequest(fetchImpl, config, "/stations/" + encodeURIComponent(config.stationId) + "/heartbeat", "POST", {
      ...info,
      capabilities: config.capabilities,
    });
  };

  const reportJobEvent = (jobId, event) => agentRequest(fetchImpl, config, "/agent/jobs/" + encodeURIComponent(jobId) + "/events", "POST", event);

  const pollJobs = async () => {
    if (stopped || activeJobId || !config.enableJobPolling) return;
    try {
      const nextJob = await agentRequest(fetchImpl, config, "/agent/jobs/next");
      if (!nextJob) return;
      const job = await agentRequest(fetchImpl, config, "/agent/jobs/" + encodeURIComponent(nextJob.id) + "/accept", "POST", {});
      activeJobId = job.id;
      await jobRunner({ job, config, report: reportJobEvent });
    } catch (error) {
      console.error("[Station Agent] " + config.stationId + " 任务执行失败：" + error.message);
    } finally {
      activeJobId = null;
    }
  };

  const scheduleHeartbeat = () => {
    if (stopped) return;
    heartbeatTimer = setTimeout(() => void runHeartbeat(), config.intervalMs);
  };

  const schedulePoll = () => {
    if (stopped || !config.enableJobPolling) return;
    pollTimer = setTimeout(() => void runPoll(), config.jobPollIntervalMs);
  };

  const runHeartbeat = async () => {
    if (stopped) return;
    try {
      await heartbeat();
      console.log("[Station Agent] " + config.stationId + " 心跳正常");
    } catch (error) {
      console.error("[Station Agent] " + config.stationId + " 心跳失败：" + error.message);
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
    heartbeat,
    pollJobs,
    async start() {
      stopped = false;
      await runHeartbeat();
      if (config.enableJobPolling) await runPoll();
    },
    async stop() {
      stopped = true;
      if (heartbeatTimer) clearTimeout(heartbeatTimer);
      if (pollTimer) clearTimeout(pollTimer);
      heartbeatTimer = null;
      pollTimer = null;
    },
  };
};

const isEntryPoint = process.argv[1] && process.argv[1].endsWith("/agent.mjs");
if (isEntryPoint) {
  const config = loadConfig();
  const agent = createAgent({ config });
  const stop = async () => {
    await agent.stop();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await agent.start();
}
