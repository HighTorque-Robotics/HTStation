import assert from "node:assert/strict";
import test from "node:test";
import { createAgent, createAgentStatusServer, loadConfig } from "../apps/station-agent/src/agent.mjs";
import { createHTStation } from "../apps/api/src/server.mjs";
import { downloadDatasetFile } from "../apps/station-agent/src/uploader.mjs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";

const waitFor = async (predicate, timeoutMs = 1000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("等待 Agent 任务状态超时");
};

test("Station Agent 从环境读取工位配置", () => {
  const config = loadConfig({
    HTSTATION_AGENT_SERVER_URL: "http://server:4173/",
    HTSTATION_AGENT_STATION_ID: "st-02",
    HTSTATION_AGENT_TOKEN: "sta_test",
    HTSTATION_AGENT_INTERVAL_MS: "1200",
    HTSTATION_AGENT_HARDWARE_CACHE_MS: "7000",
    HTSTATION_AGENT_CAPABILITIES: "robotwin.collection, robotwin.replay",
    HTSTATION_AGENT_ROLES: "sim, eval",
  });

  assert.deepEqual(config, {
    serverUrl: "http://server:4173",
    statusHost: "127.0.0.1",
    statusPort: 4174,
    stationId: null,
    token: null,
    intervalMs: 1200,
    jobPollIntervalMs: 1000,
    mockEpisodeMs: 100,
    enableJobPolling: true,
    capabilities: ["robotwin.collection", "robotwin.replay"],
    roles: ["sim", "eval"],
    runner: "mock",
    robotwinRoot: null,
    robotwinPython: "python3",
    agentDataRoot: null,
    robotwinProgressIntervalMs: 5000,
    uploadChunkSizeBytes: 8388608,
    uploadMaxRetries: 5,
    uploadRetryBaseMs: 1000,
    hardwareProbe: false,
    hardwareProbeIntervalMs: 5000,
    hardwareProbeCacheMs: 7000,
    lerobotPython: "python3",
    pantheraSdkScripts: null,
    pantheraFollowerConfig: null,
    pantheraLeaderConfig: null,
    lerobotRoot: null,
    lerobotControlPollIntervalMs: 200,
  });
});

test("Station Agent 配置了采集能力时自动声明模型部署能力", () => {
  const config = loadConfig({ HTSTATION_AGENT_CAPABILITIES: "hardware.discovery,lerobot.collection,robotwin.collection" });
  assert.deepEqual(config.capabilities, ["hardware.discovery", "lerobot.collection", "robotwin.collection", "lerobot.deployment"]);
});

test("Station Agent 无需预置工位 ID 和 Token 也能启动并等待登录绑定", async () => {
  const config = loadConfig({ HTSTATION_AGENT_SERVER_URL: "http://server:4173" });
  assert.equal(config.stationId, null);
  assert.equal(config.token, null);
  const agent = createAgent({ config, hardwareInfo: async () => ({}) });
  await agent.start();
  try {
    assert.equal(agent.getStatus().status, "unregistered");
    assert.equal(agent.getStatus().stationId, null);
  } finally {
    await agent.stop();
  }
});

test("Station Agent 在缓存窗口内复用硬件探测结果", async () => {
  let probeCalls = 0;
  const agent = createAgent({
    config: {
      serverUrl: "http://server:4173",
      stationId: "ST-CACHE",
      token: "sta_cache",
      intervalMs: 1000,
      hardwareProbe: true,
      hardwareProbeCacheMs: 5000,
      enableJobPolling: false,
      capabilities: ["hardware.discovery"],
    },
    hardwareInfo: async () => ({ host: "cache-host", ip: "127.0.0.1", gpu: null, gpuCount: 0 }),
    hardwareProbeImpl: async () => {
      probeCalls += 1;
      return { schemaVersion: 1, scannedAt: new Date().toISOString(), devices: [], summary: { hardwareReady: false } };
    },
    fetchImpl: async () => ({ ok: true, async json() { return { data: {} }; } }),
  });
  await agent.start();
  await agent.stop();
  await agent.start();
  try {
    assert.equal(probeCalls, 1);
  } finally {
    await agent.stop();
  }
});

test("Station Agent 提供不含凭证的本机只读状态接口", async () => {
  const agent = createAgent({
    config: {
      serverUrl: "http://server:4173",
      stationId: "ST-STATUS",
      token: "sta_secret",
      intervalMs: 1000,
      capabilities: ["robotwin.collection"],
    },
    hardwareInfo: async () => ({ host: "status-host", ip: "127.0.0.1", gpu: null, gpuCount: 0 }),
    fetchImpl: async () => ({ ok: true, async json() { return { data: { id: "ST-STATUS" } }; } }),
  });
  const statusServer = createAgentStatusServer(agent, { port: 0 });
  await statusServer.listen();
  try {
    const address = statusServer.server.address();
    const beforeStart = await fetch(`http://127.0.0.1:${address.port}/status`);
    const beforePayload = await beforeStart.json();
    assert.equal(beforeStart.status, 200);
    assert.equal(beforePayload.data.status, "offline");
    assert.equal("token" in beforePayload.data, false);

    await agent.start();
    const online = await fetch(`http://127.0.0.1:${address.port}/status`, { headers: { Origin: "http://127.0.0.1:4173" } });
    const onlinePayload = await online.json();
    assert.equal(onlinePayload.data.status, "online");
    assert.equal(online.headers.get("access-control-allow-origin"), "http://127.0.0.1:4173");

    await agent.stop();
    const afterStop = await fetch(`http://127.0.0.1:${address.port}/status`);
    assert.equal((await afterStop.json()).data.status, "offline");
  } finally {
    await agent.stop();
    await statusServer.close();
  }
});

test("Station Agent 可以通过本机接口绑定登录会话", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-agent-session-"));
  const app = await createHTStation({
    dataFile: join(root, "state.json"),
    dataRoot: join(root, "data"),
    recoverInterrupted: false,
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const apiAddress = app.server.address();
  const registration = await app.service.registerStation({
    stationId: "ST-SESSION",
    name: "登录会话工位",
    capabilities: ["robotwin.collection"],
  });
  const session = await app.auth.login("operator", "htstation");
  const challenge = await app.auth.createStationBindingChallenge(session.token);
  const agent = createAgent({
    config: {
      serverUrl: `http://127.0.0.1:${apiAddress.port}`,
      stationId: "ST-SESSION",
      token: registration.agentToken,
      intervalMs: 1000,
      enableJobPolling: false,
      capabilities: ["robotwin.collection"],
    },
    hardwareInfo: async () => ({ host: "session-host", ip: "127.0.0.1", gpu: null, gpuCount: 0 }),
  });
  const statusServer = createAgentStatusServer(agent, { port: 0 });
  await statusServer.listen();
  try {
    const statusAddress = statusServer.server.address();
    const response = await fetch(`http://127.0.0.1:${statusAddress.port}/bind-session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ challenge: challenge.challenge }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data, { stationId: "ST-SESSION" });
    assert.equal(app.auth.requireUser(session.token).currentStationId, "ST-SESSION");
  } finally {
    await agent.stop();
    await statusServer.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Station Agent 首次登录可以自动创建工位，重复登录匹配同一硬件工位", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-agent-enroll-"));
  const app = await createHTStation({
    dataFile: join(root, "state.json"),
    dataRoot: join(root, "data"),
    recoverInterrupted: false,
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const apiAddress = app.server.address();
  const hardware = {
    host: "auto-host",
    ip: "127.0.0.1",
    gpu: "test-gpu",
    gpuCount: 1,
    hardwareFingerprint: "a".repeat(64),
    hardwareFingerprintVersion: "v1",
    hardwareSources: ["machineId", "productUuid"],
  };
  const agent = createAgent({
    config: {
      serverUrl: "http://127.0.0.1:1",
      intervalMs: 1000,
      enableJobPolling: false,
      capabilities: ["robotwin.collection"],
    },
    hardwareInfo: async () => hardware,
  });
  const statusServer = createAgentStatusServer(agent, { port: 0 });
  await statusServer.listen();
  try {
    await agent.start();
    const firstSession = await app.auth.login("operator", "htstation");
    const firstChallenge = await app.auth.createStationBindingChallenge(firstSession.token);
    const first = await agent.enrollSession(firstChallenge.challenge, `http://127.0.0.1:${apiAddress.port}`);
    assert.equal(first.matched, false);
    assert.equal(first.station.name, "工位 ST-01");
    assert.equal(app.auth.requireUser(firstSession.token).currentStationId, "ST-01");
    assert.equal(agent.getStatus().status, "online");

    const secondSession = await app.auth.login("admin", "htstation-admin");
    const secondChallenge = await app.auth.createStationBindingChallenge(secondSession.token);
    const second = await agent.enrollSession(secondChallenge.challenge, `http://127.0.0.1:${apiAddress.port}`);
    assert.equal(second.matched, true);
    assert.equal(second.station.id, "ST-01");
    assert.equal(app.auth.requireUser(secondSession.token).currentStationId, "ST-01");
    assert.equal(app.service.listStations().length, 1);
  } finally {
    await agent.stop();
    await statusServer.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Station Agent 入网不会等待耗时的真实硬件探测", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-agent-fast-enroll-"));
  const app = await createHTStation({
    dataFile: join(root, "state.json"),
    dataRoot: join(root, "data"),
    recoverInterrupted: false,
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const apiAddress = app.server.address();
  let releaseProbe;
  let probeStarted = false;
  const probeGate = new Promise((resolve) => { releaseProbe = resolve; });
  const agent = createAgent({
    config: {
      serverUrl: "http://127.0.0.1:1",
      intervalMs: 1000,
      hardwareProbeIntervalMs: 15000,
      hardwareProbe: true,
      enableJobPolling: false,
      capabilities: ["hardware.discovery", "lerobot.collection"],
    },
    hardwareInfo: async () => ({
      host: "slow-probe-host",
      ip: "127.0.0.1",
      gpu: null,
      gpuCount: 0,
      hardwareFingerprint: "b".repeat(64),
      hardwareFingerprintVersion: "v1",
      hardwareSources: ["machineId"],
    }),
    hardwareProbeImpl: async () => {
      probeStarted = true;
      await probeGate;
      return { schemaVersion: 1, scannedAt: new Date().toISOString(), devices: [] };
    },
  });
  try {
    await agent.start();
    const session = await app.auth.login("operator", "htstation");
    const challenge = await app.auth.createStationBindingChallenge(session.token);
    const startedAt = Date.now();
    const enrolled = await agent.enrollSession(challenge.challenge, `http://127.0.0.1:${apiAddress.port}`);
    assert.equal(enrolled.station.id, "ST-01");
    assert.equal(app.auth.requireUser(session.token).currentStationId, "ST-01");
    assert.ok(Date.now() - startedAt < 1000, "入网不应等待硬件探测完成");
    await waitFor(() => probeStarted);
    releaseProbe();
    await waitFor(() => app.service.listStations({ includeHardware: true })[0]?.hardwareSummary);
  } finally {
    releaseProbe();
    await agent.stop();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Station Agent 使用 Agent Token 发送心跳", async () => {
  const requests = [];
  const agent = createAgent({
    config: {
      serverUrl: "http://server:4173",
      stationId: "ST-01",
      token: "sta_test",
      intervalMs: 1000,
      capabilities: ["robotwin.collection"],
    },
    hardwareInfo: async () => ({ host: "test-host", ip: "192.168.10.21", gpu: "RTX 4090", gpuCount: 1 }),
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, async json() { return { data: { id: "ST-01" } }; } };
    },
  });

  await agent.start();
  await agent.stop();

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "http://server:4173/api/v1/stations/ST-01/heartbeat");
  assert.equal(requests[0].options.headers["X-HTStation-Agent-Token"], "sta_test");
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    host: "test-host",
    ip: "192.168.10.21",
    gpu: "RTX 4090",
    gpuCount: 1,
    capabilities: ["robotwin.collection"],
  });
});

test("Station Agent 可以下载数据集文件到本地目录", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-agent-download-"));
  try {
    const result = await downloadDatasetFile({
      serverUrl: "http://server:4173",
      token: "sta_test",
      datasetId: "DS-TEST",
      relativePath: "data/episode0.hdf5",
      destination: join(root, "data", "episode0.hdf5"),
      fetchImpl: async () => ({ ok: true, status: 200, body: Readable.toWeb(Readable.from([Buffer.from("downloaded")])) }),
    });
    assert.equal(result.sizeBytes, 10);
    assert.equal(await readFile(result.destination, "utf8"), "downloaded");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Station Agent 可以领取任务、上报进度并完成模拟采集", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-agent-flow-"));
  const app = await createHTStation({
    dataFile: join(root, "state.json"),
    dataRoot: join(root, "data"),
    executionMode: "agent",
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const registration = await app.service.registerStation({
    stationId: "ST-AGENT",
    name: "Agent 流程测试工位",
    capabilities: ["robotwin.collection", "robotwin.replay"],
  }, "test");
  try {
    await app.service.heartbeat("ST-AGENT", { host: "agent-test", load: 0 }, registration.agentToken);
    const job = await app.service.createCollection({
      name: "Agent 流程任务",
      stationId: "ST-AGENT",
      spec: {
        taskName: "move_pillbottle_pad",
        taskConfig: "move_pillbottle_pad_panthera_single",
        gpuId: 0,
        episodeCount: 2,
      },
    });
    const agent = createAgent({
      config: {
        serverUrl: `http://127.0.0.1:${port}`,
        stationId: "ST-AGENT",
        token: registration.agentToken,
        intervalMs: 1000,
        jobPollIntervalMs: 10,
        mockEpisodeMs: 5,
        enableJobPolling: true,
        capabilities: ["robotwin.collection", "robotwin.replay"],
      },
      hardwareInfo: async () => ({ host: "agent-test", ip: "127.0.0.1", gpu: "test", gpuCount: 1 }),
    });
    await agent.start();
    const completed = await waitFor(() => app.service.getJob(job.id).status === "completed" ? app.service.getJob(job.id) : false);
    assert.equal(completed.progress.completed, 2);
    assert.equal(app.service.listEpisodes({ jobId: job.id }).length, 2);
    await agent.stop();
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Station Agent 停止时会中止当前 Runner", async () => {
  let running = false;
  let aborted = false;
  const job = { id: "JOB-STOP", kind: "robotwin.collection", progress: { target: 1 } };
  const fetchImpl = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/heartbeat")) return { ok: true, json: async () => ({ data: {} }) };
    if (path.endsWith("/agent/jobs/next")) return { ok: true, json: async () => ({ data: job }) };
    if (path.endsWith("/accept")) return { ok: true, json: async () => ({ data: job }) };
    return { ok: true, json: async () => ({ data: job }) };
  };
  const agent = createAgent({
    config: { serverUrl: "http://server:4173", stationId: "ST-STOP", token: "sta-stop", enableJobPolling: true, jobPollIntervalMs: 10, intervalMs: 1000, capabilities: [] },
    fetchImpl,
    jobRunner: async ({ signal }) => {
      running = true;
      await new Promise((resolve) => signal.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true }));
    },
  });
  const started = agent.start();
  await waitFor(() => running);
  await agent.stop();
  await started;
  assert.equal(aborted, true);
});
