import assert from "node:assert/strict";
import test from "node:test";
import { createAgent, loadConfig } from "../agent/agent.mjs";
import { downloadDatasetFile } from "../agent/uploader.mjs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";

test("Station Agent 从环境读取工位配置", () => {
  const config = loadConfig({
    HTSTATION_AGENT_SERVER_URL: "http://server:4173/",
    HTSTATION_AGENT_STATION_ID: "st-02",
    HTSTATION_AGENT_TOKEN: "sta_test",
    HTSTATION_AGENT_INTERVAL_MS: "1200",
    HTSTATION_AGENT_CAPABILITIES: "robotwin.collection, robotwin.replay",
  });

  assert.deepEqual(config, {
    serverUrl: "http://server:4173",
    stationId: "ST-02",
    token: "sta_test",
    intervalMs: 1200,
    capabilities: ["robotwin.collection", "robotwin.replay"],
  });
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
