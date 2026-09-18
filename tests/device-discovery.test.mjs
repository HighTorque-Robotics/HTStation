import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHTStation } from "../apps/api/src/server.mjs";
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
    return await callback({ app, registration });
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
