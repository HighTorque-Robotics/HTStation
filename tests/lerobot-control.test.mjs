import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import test from "node:test";
import { WebSocket } from "ws";
import { createHTStation } from "../apps/api/src/server.mjs";
import { buildLerobotArgs, runLerobotJob } from "../apps/station-agent/src/lerobot-runner.mjs";
import { createPreviewHub } from "../apps/station-agent/src/preview-hub.mjs";

const lerobotInput = () => ({
  name: "单臂示教测试",
  stationId: "ST-LR",
  spec: { mode: "manual_teaching", singleTask: "抓取方块", episodeCount: 2, episodeTimeS: 30, resetTimeS: 10, fps: 30, video: true },
});

const withReadyStation = async (callback) => {
  const root = await mkdtemp(join(tmpdir(), "htstation-lerobot-service-"));
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: join(root, "data"), recoverInterrupted: false, executionMode: "agent" });
  const registration = await app.service.registerStation({ stationId: "ST-LR", name: "LeRobot 工位", capabilities: ["lerobot.collection"] }, "test");
  await app.service.heartbeat("ST-LR", {}, registration.agentToken);
  await app.service.updateStationHardware("ST-LR", {
    schemaVersion: 1,
    scannedAt: new Date().toISOString(),
    devices: [
      { id: "follower", kind: "robot", family: "panthera", role: "follower", model: "panthera-6dof", connected: true, ready: true, motorCount: 6 },
      { id: "leader", kind: "robot", family: "panthera", role: "leader", model: "panthera-6dof", connected: true, ready: true, motorCount: 6 },
      { id: "wrist", kind: "camera", family: "realsense", role: "wrist", model: "D405", connected: true, ready: true, frameVerified: true },
    ],
  }, registration.agentToken);
  try {
    return await callback({ app, registration });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
};

test("LeRobot 单臂任务进入 ready 后接受顺序控制命令", async () => withReadyStation(async ({ app }) => {
  const job = await app.service.createLerobotCollection(lerobotInput(), "operator", "采集员");
  assert.equal(job.kind, "lerobot.collection");
  assert.equal(app.service.listDatasets({ jobId: job.id })[0].format, "lerobot-v3");
  await app.service.acceptAgentJob(job.id, "ST-LR");
  await app.service.reportAgentEvent(job.id, "ST-LR", { type: "lerobot.phase.updated", phase: "ready", cameras: ["wrist"] });
  await app.service.reportAgentEvent(job.id, "ST-LR", {
    type: "lerobot.hardware.updated",
    health: {
      follower: {
        status: "degraded",
        arm: { status: "degraded", readAttempts: 4, successfulReads: 3, successRate: 0.75, consecutiveFailures: 1, lastReadDurationMs: 8.2, motorCount: 6 },
        cameras: { wrist: { connected: true, recoveryAttempts: 1, status: "degraded", serialNumber: "D405" } },
      },
    },
  });
  assert.equal(app.service.getJob(job.id).runtime.hardwareHealth.follower.arm.successRate, 0.75);
  assert.equal(app.service.getJob(job.id).runtime.hardwareHealth.follower.cameras.wrist.recoveryAttempts, 1);
  await app.service.reportAgentEvent(job.id, "ST-LR", {
    type: "lerobot.hardware.error",
    code: "PANTHERA_CONNECTION_LOST",
    message: "Leader CAN 连续读取失败",
    health: { leader: { status: "failed", arm: { status: "failed", consecutiveFailures: 3 } } },
  });
  assert.equal(app.service.getJob(job.id).runtime.hardwareError.code, "PANTHERA_CONNECTION_LOST");
  const start = await app.service.queueLerobotControl(job.id, { command: "start_episode" }, "operator");
  assert.equal(start.sequence, 1);
  await assert.rejects(() => app.service.queueLerobotControl(job.id, { command: "start_episode" }, "operator"), (error) => error.code === "LEROBOT_CONTROL_PENDING");
  assert.deepEqual(app.service.getAgentLerobotControls(job.id, "ST-LR", 0).map((item) => item.command), ["start_episode"]);
  await app.service.reportAgentEvent(job.id, "ST-LR", { type: "lerobot.phase.updated", phase: "recording" });
  const rerecord = await app.service.queueLerobotControl(job.id, { command: "rerecord_episode" }, "operator");
  assert.equal(rerecord.sequence, 2);
  await app.service.reportAgentEvent(job.id, "ST-LR", { type: "lerobot.episode.saved" });
  assert.equal(app.service.getJob(job.id).progress.completed, 1);
  assert.equal(app.service.getJob(job.id).runtime.phase, "ready");
  await app.service.reportAgentEvent(job.id, "ST-LR", { status: "uploading", type: "upload.started" });
  await app.service.reportAgentEvent(job.id, "ST-LR", { status: "completed" });
  assert.equal(app.service.getJob(job.id).progress.completed, 1);
  assert.equal(app.service.listDatasets({ jobId: job.id })[0].episodeCount, 1);
}));

test("LeRobot 主从摇操任务要求 Leader 并构造 teleop 参数", async () => withReadyStation(async ({ app }) => {
  const job = await app.service.createLerobotCollection({
    ...lerobotInput(),
    name: "主从摇操测试",
    spec: { ...lerobotInput().spec, mode: "teleoperation" },
  }, "operator", "采集员");
  assert.equal(job.spec.mode, "teleoperation");
  assert.equal(app.service.listDatasets({ jobId: job.id })[0].taskConfig, "teleoperation");
  const args = buildLerobotArgs({
    job,
    datasetRoot: "/data/job/dataset",
    controlSocket: "/tmp/control.sock",
    followerConfig: "/config/Follower.yaml",
    leaderConfig: "/config/Leader.yaml",
  });
  assert.equal(args.includes("--teleop.type=panthera_leader"), true);
  assert.equal(args.includes("--teleop.param_path=/config/Leader.yaml"), true);
}));

test("LeRobot 任务拒绝未就绪硬件", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-lerobot-not-ready-"));
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: join(root, "data"), recoverInterrupted: false });
  try {
    const registration = await app.service.registerStation({ stationId: "ST-LR", name: "未就绪工位", capabilities: ["lerobot.collection"] });
    await app.service.heartbeat("ST-LR", {}, registration.agentToken);
    await app.service.updateStationHardware("ST-LR", {
      schemaVersion: 1,
      scannedAt: new Date().toISOString(),
      devices: [
        { id: "follower", kind: "robot", family: "panthera", role: "follower", connected: false, ready: false, motorCount: 6 },
        { id: "wrist", kind: "camera", family: "realsense", connected: true, ready: true, frameVerified: true },
      ],
    }, registration.agentToken);
    await assert.rejects(() => app.service.createLerobotCollection(lerobotInput()), (error) => error.code === "FOLLOWER_NOT_READY");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("主从摇操任务拒绝缺少 Leader 的工位", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-lerobot-no-leader-"));
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: join(root, "data"), recoverInterrupted: false });
  try {
    const registration = await app.service.registerStation({ stationId: "ST-NO-LEADER", name: "缺少主臂工位", capabilities: ["lerobot.collection"] });
    await app.service.heartbeat("ST-NO-LEADER", {}, registration.agentToken);
    await app.service.updateStationHardware("ST-NO-LEADER", {
      schemaVersion: 1,
      scannedAt: new Date().toISOString(),
      devices: [
        { id: "follower", kind: "robot", family: "panthera", role: "follower", connected: true, ready: true, motorCount: 6 },
        { id: "wrist", kind: "camera", family: "realsense", connected: true, ready: true, frameVerified: true },
      ],
    }, registration.agentToken);
    await assert.rejects(() => app.service.createLerobotCollection({
      ...lerobotInput(),
      stationId: "ST-NO-LEADER",
      spec: { ...lerobotInput().spec, mode: "teleoperation" },
    }), (error) => error.code === "LEADER_NOT_READY");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("管理员也不能从其他工位远程控制真实机械臂任务", async () => withReadyStation(async ({ app }) => {
  const job = await app.service.createLerobotCollection(lerobotInput(), "admin", "平台管理员");
  await app.service.acceptAgentJob(job.id, "ST-LR");
  await app.service.reportAgentEvent(job.id, "ST-LR", { type: "lerobot.phase.updated", phase: "ready" });
  await app.service.registerStation({ stationId: "ST-REMOTE", name: "管理终端工位", capabilities: [] });
  const login = await app.auth.login("admin", "htstation-admin");
  const challenge = await app.auth.createStationBindingChallenge(login.token);
  await app.auth.bindStationContext(challenge.challenge, "ST-REMOTE");
  await new Promise((resolveListen) => app.server.listen(0, "127.0.0.1", resolveListen));
  const { port } = app.server.address();
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/jobs/${job.id}/control`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: `htstation_session=${encodeURIComponent(login.token)}` },
    body: JSON.stringify({ command: "start_episode" }),
  });
  const payload = await response.json();
  assert.equal(response.status, 403);
  assert.equal(payload.error.code, "STATION_BINDING_MISMATCH");
}));

test("LeRobot Runner 使用结构化参数、隔离目录并转发预览", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-lerobot-runner-"));
  const lerobotRoot = join(root, "Panthera-HT_lerobot");
  await mkdir(join(lerobotRoot, "lerobot"), { recursive: true });
  const job = { id: "LRC-TEST", stationId: "ST-LR", datasetId: "DS-LR", name: "Runner 测试", progress: { target: 1 }, spec: { singleTask: "抓取方块", episodeCount: 1, episodeTimeS: 30, resetTimeS: 10, fps: 30, video: true } };
  const reports = [];
  const previews = [];
  const uploads = [];
  const spawned = [];
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.write = () => true;
  socket.destroy = () => { socket.destroyed = true; };
  try {
    await runLerobotJob({
      job,
      config: { lerobotRoot, lerobotPython: "/opt/lerobot/bin/python", agentDataRoot: root, serverUrl: "http://server", token: "token" },
      report: async (jobId, event) => { reports.push({ jobId, event }); return event; },
      publishPreview: (jobId, message) => previews.push({ jobId, message }),
      clearPreview: () => undefined,
      spawnImpl: (command, args, options) => { spawned.push({ command, args, options }); return child; },
      connectImpl: () => {
        queueMicrotask(() => socket.emit("connect"));
        setTimeout(() => socket.emit("data", Buffer.from(`${JSON.stringify({ status: "ready" })}\n${JSON.stringify({ type: "preview", timestamp: 1, joints: { "joint1.pos": 0.2 }, cameras: { wrist: "jpeg" } })}\n${JSON.stringify({ status: "recording" })}\n${JSON.stringify({ status: "hardware_health", health: { follower: { status: "good" } } })}\n${JSON.stringify({ status: "episode_saved" })}\n`)), 5);
        setTimeout(() => child.emit("close", 0, null), 15);
        return socket;
      },
      scan: async () => ({ format: "lerobot-v3", metadata: { episodes: [{ episodeIndex: 0 }] }, episodeNumbers: [0], files: [] }),
      upload: async (input) => { uploads.push(input); return { id: "DS-LR" }; },
    });
    assert.equal(spawned[0].command, "/opt/lerobot/bin/python");
    assert.equal(spawned[0].options.env.HF_LEROBOT_HOME.includes("LRC-TEST"), true);
    assert.equal(spawned[0].args.includes("--robot.type=panthera_follower"), true);
    assert.equal(spawned[0].args.some((arg) => arg.startsWith("--control_socket=")), true);
    assert.equal(previews[0].message.cameras.wrist, "jpeg");
    assert.equal(reports.some(({ event }) => event.type === "lerobot.hardware.updated"), true);
    assert.equal(uploads[0].format, "lerobot-v3");
    assert.equal(reports.at(-1).event.status, "completed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("LeRobot 参数构造不经过 Shell", () => {
  const args = buildLerobotArgs({ job: { id: "LRC-SAFE", spec: lerobotInput().spec }, datasetRoot: "/data/job/dataset", controlSocket: "/tmp/control.sock", followerConfig: "/config/Follower.yaml" });
  assert.equal(args.includes("--dataset.single_task=抓取方块"), true);
  assert.equal(args.includes("--dataset.root=/data/job/dataset"), true);
});

test("本机预览 WebSocket 校验来源并在重新进入页面时发送最新快照", async () => {
  const server = createServer((request, response) => response.end("ok"));
  const hub = createPreviewHub();
  hub.setActiveJob("LRC-PREVIEW");
  let allowedOrigin = "http://localhost:4173";
  const webSocketServer = hub.attach(server, { allowedOrigin: () => allowedOrigin });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  hub.publish("LRC-PREVIEW", { type: "preview", joints: { "joint1.pos": 0.5 }, cameras: { wrist: "jpeg" } });
  const snapshot = (origin, jobId = "LRC-PREVIEW") => new Promise((resolveMessage, rejectMessage) => {
    const client = new WebSocket(`ws://127.0.0.1:${port}/preview?jobId=${jobId}`, { origin });
    client.once("message", (data) => { resolveMessage(JSON.parse(data.toString())); client.close(); });
    client.once("error", rejectMessage);
  });
  try {
    const message = await snapshot("http://127.0.0.1:4173");
    assert.equal(message.cameras.wrist, "jpeg");
    assert.equal(message.joints["joint1.pos"], 0.5);
    allowedOrigin = "http://127.0.0.1:4173";
    assert.deepEqual(await snapshot("http://localhost:4173"), message);
    await assert.rejects(snapshot("http://localhost:4173", "OLD-JOB"), /403/);
    await assert.rejects(snapshot("http://localhost:4175"), /403/);
    await assert.rejects(snapshot(undefined), /403/);
    allowedOrigin = "https://console.example";
    await assert.rejects(snapshot("http://localhost:4173"), /403/);
    assert.deepEqual(await snapshot(allowedOrigin), message);
  } finally {
    webSocketServer.clients.forEach((client) => client.close());
    webSocketServer.close();
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});
