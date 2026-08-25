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

export const createAgent = ({ config, fetchImpl = fetch, hardwareInfo = collectHardwareInfo } = {}) => {
  let stopped = false;
  let timer = null;

  const heartbeat = async () => {
    const info = await hardwareInfo();
    const response = await fetchImpl(`${config.serverUrl}/api/v1/stations/${encodeURIComponent(config.stationId)}/heartbeat`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-HTStation-Agent-Token": config.token,
      },
      body: JSON.stringify({ ...info, capabilities: config.capabilities }),
    });
    if (!response.ok) throw new Error(`心跳失败：HTTP ${response.status}`);
    return response.json();
  };

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => void runHeartbeat(), config.intervalMs);
    timer.unref?.();
  };

  const runHeartbeat = async () => {
    if (stopped) return;
    try {
      await heartbeat();
      console.log(`[Station Agent] ${config.stationId} 心跳正常`);
    } catch (error) {
      console.error(`[Station Agent] ${config.stationId} 心跳失败：${error.message}`);
    } finally {
      schedule();
    }
  };

  return {
    heartbeat,
    async start() {
      stopped = false;
      await runHeartbeat();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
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
