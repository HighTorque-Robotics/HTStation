import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHTStation } from "../apps/api/src/server.mjs";
import { createAgent } from "../apps/station-agent/src/agent.mjs";
import { hardwareReadiness } from "../apps/web/src/views/hardware-check.js";
import { runHardwareDiscoveryJob } from "../apps/station-agent/src/device-discovery-runner.mjs";
import { mockDeviceProbe } from "../apps/station-agent/src/mock-device-probe.mjs";
import { realDeviceProbe, resolveHardwareProbeConfig } from "../apps/station-agent/src/device-probe.mjs";

const withStation = async (callback) => {
  const root = await mkdtemp(join(tmpdir(), "htstation-device-discovery-"));
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: join(root, "data"), recoverInterrupted: false });
  const registration = await app.service.registerStation({
    stationId: "ST-HW",
    name: "硬件识别工位",
    capabilities: ["hardware.discovery"],
  }, "test");
  await app.service.heartbeat("ST-HW", {}, registration.agentToken);
  try {
    return await callback({ app, registration, root });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
};

test("mock 设备探测器返回机械臂和相机摘要", async () => {
  const result = await mockDeviceProbe({ stationId: "ST-HW" });
  assert.equal(result.stationId, "ST-HW");
  assert.equal(result.summary.connectedArmCount, 1);
  assert.equal(result.summary.armConnectionStatus, "connected");
  assert.equal(result.summary.hardwareReady, true);
  assert.equal(result.devices.filter((device) => device.kind === "robot").length, 1);
});

test("硬件识别任务完成后保存工位连接摘要", async () => withStation(async ({ app }) => {
  const job = await app.service.createHardwareDiscovery({ stationId: "ST-HW" }, "admin", "平台管理员");
  assert.equal(job.kind, "hardware.discovery");
  const accepted = await app.service.acceptAgentJob(job.id, "ST-HW");
  assert.equal(accepted.status, "preparing");
  await runHardwareDiscoveryJob({
    job: accepted,
    probe: mockDeviceProbe,
    report: (jobId, event) => app.service.reportAgentEvent(jobId, "ST-HW", event),
  });
  const finished = app.service.getJob(job.id);
  assert.equal(finished.status, "completed");
  assert.equal(finished.progress.completed, 1);
  const station = app.service.listStations({ includeHardware: true }).find((item) => item.id === "ST-HW");
  assert.equal(station.hardwareSummary.connectedArmCount, 1);
  assert.equal(station.hardwareSummary.armConnectionStatus, "connected");
  assert.equal(station.hardwareSummary.hardwareReady, true);
  assert.equal(app.service.listStations().find((item) => item.id === "ST-HW")?.hardwareSummary, undefined);
}));

test("没有硬件识别能力的工位不能创建识别任务", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-device-discovery-invalid-"));
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: join(root, "data"), recoverInterrupted: false });
  try {
    const registration = await app.service.registerStation({ stationId: "ST-NO-HW", name: "无识别能力工位", capabilities: [] }, "test");
    await app.service.heartbeat("ST-NO-HW", {}, registration.agentToken);
    await assert.rejects(
      () => app.service.createHardwareDiscovery({ stationId: "ST-NO-HW" }),
      (error) => error.code === "CAPABILITY_UNAVAILABLE",
    );
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("真实探测配置可以从工位根目录推导，迁移时不依赖固定绝对路径", () => {
  const config = resolveHardwareProbeConfig({
    cwd: "/opt/htstation",
    env: {
      HTSTATION_LEROBOT_ROOT: "./Panthera-HT_lerobot",
      HTSTATION_PANTHERA_ROOT: "./Panthera-HT",
      HTSTATION_LEROBOT_PYTHON: "python3",
    },
  });
  assert.equal(config.python, "python3");
  assert.equal(config.sdkScripts, "/opt/htstation/Panthera-HT/Panthera-HT_SDK/panthera_python/scripts");
  assert.equal(config.followerConfig, "/opt/htstation/Panthera-HT/Panthera-HT_SDK/panthera_python/robot_param/Follower.yaml");
  assert.equal(config.leaderConfig, "/opt/htstation/Panthera-HT/Panthera-HT_SDK/panthera_python/robot_param/Leader.yaml");
});

test("真实探测依赖不可用时返回结构化未就绪结果", async () => {
  const result = await realDeviceProbe({ python: "/path/that/does/not/exist" });
  assert.equal(result.summary.hardwareReady, false);
  assert.equal(result.errors[0].code, "HARDWARE_PROBE_UNAVAILABLE");
});

test("操作员只能扫描已绑定工位，显式任务重新采样并保留诊断", async () => withStation(async ({ app, registration, root }) => {
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const serverUrl = `http://127.0.0.1:${app.server.address().port}`;
  const login = await app.auth.login("operator", "htstation");
  const scan = (stationId) => fetch(serverUrl + "/api/v1/stations/" + stationId + "/hardware-discovery", {
    method: "POST", headers: { Cookie: "htstation_session=" + login.token, "Content-Type": "application/json" }, body: "{}",
  });
  const unbound = await scan("ST-HW");
  assert.equal(unbound.status, 403);
  assert.equal((await unbound.json()).error.code, "STATION_NOT_BOUND");
  const { challenge } = await app.auth.createStationBindingChallenge(login.token);
  await app.auth.bindStationContext(challenge, "ST-HW");
  const mismatch = await scan("ST-OTHER");
  assert.equal(mismatch.status, 403);
  assert.equal((await mismatch.json()).error.code, "STATION_BINDING_MISMATCH");
  const accepted = await scan("ST-HW");
  assert.equal(accepted.status, 202);
  const { data: job } = await accepted.json();

  let calls = 0;
  const error = { code: "CAMERA_FRAME_UNAVAILABLE", message: "首帧超时" };
  const agent = createAgent({
    config: { serverUrl, stationId: "ST-HW", token: registration.agentToken, agentDataRoot: root,
      capabilities: ["hardware.discovery"], hardwareProbe: true, enableJobPolling: true,
      intervalMs: 60000, hardwareProbeIntervalMs: 60000, jobPollIntervalMs: 60000 },
    hardwareInfo: async () => ({}),
    hardwareProbeImpl: async () => {
      calls++;
      const report = await mockDeviceProbe();
      if (calls > 1) {
        Object.assign(report.devices[1], { ready: false, frameVerified: false, error: { ...error, message: " 首帧超时 " } });
        report.errors = [error];
      }
      return report;
    },
  });
  try {
    await agent.start();
    assert.equal(app.service.getJob(job.id).status, "completed");
    assert.equal(calls, 2);
    const [station] = app.service.listStations({ includeHardware: true });
    assert.equal(station.hardwareDevices[0].motorCount, 6);
    assert.equal(station.hardwareDevices[0].error, undefined);
    assert.equal(station.hardwareDevices[1].motorCount, null);
    assert.deepEqual(station.hardwareDevices[1].error, error);
    assert.deepEqual(station.hardwareErrors, [error]);
    const [minimal] = app.service.listStations();
    for (const field of ["hardwareDevices", "hardwareErrors", "hardwareSummary", "hardwareSnapshot"]) {
      assert.equal(Object.hasOwn(minimal, field), false);
    }
  } finally {
    await agent.stop();
  }
}));

test("执行模式、双路首帧、相机映射与报告时效决定硬件就绪状态", () => {
  const camera = (model, serialNumber) => ({ kind: "camera", model, serialNumber, ready: true, frameVerified: true });
  const station = { id: "ST-HW", gpu: "GPU", hardwareSummary: { checkedAt: new Date(0).toISOString() },
    hardwareDevices: [{ kind: "robot", role: "follower", connected: true, ready: true, motorCount: 6 },
      camera("RealSense D405", "001"), camera("RealSense D435i", "002")] };
  const mapping = { head: "002", wrist: "001" };
  const read = (more) => hardwareReadiness({ station, online: true, bound: true, now: 1000, mode: "rollout", mapping, ...more });
  assert.equal(read().state, "ready");
  assert.equal(read().cards.leader.state, "idle");
  assert.equal(read({ mode: "dagger" }).state, "failed");
  assert.equal(read({ now: 60_001 }).state, "warning");
  const duplicate = read({ mapping: { head: "001", wrist: "001" } });
  assert.equal(duplicate.cards.cameras.state, "failed");
  assert.deepEqual(duplicate.autofill, mapping);
  station.hardwareDevices[1].frameVerified = false;
  assert.equal(read().cards.cameras.state, "failed");
  assert.equal(read().autofill, null);
  assert.equal(read({ mode: "dry-run" }).state, "ready");
});
