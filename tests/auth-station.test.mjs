import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createHTStation } from "../server.mjs";
import { requireJobStationAccess } from "../server/api.mjs";

const withStation = async (callback) => {
  const directory = await mkdtemp(join(tmpdir(), "htstation-auth-"));
  const app = await createHTStation({
    dataFile: join(directory, "state.json"),
    dataRoot: join(directory, "data"),
    recoverInterrupted: false,
  });
  try {
    return await callback(app);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
};

test("个人账户登录后由服务端会话识别用户", async () => withStation(async ({ auth }) => {
  const session = await auth.login("operator", "htstation");
  assert.equal(session.user.username, "operator");
  assert.equal(session.user.role, "operator");
  assert.equal(session.user.assignedStationId, "ST-01");
  assert.deepEqual(auth.requireUser(session.token), session.user);

  await assert.rejects(
    () => auth.login("operator", "wrong-password"),
    (error) => error.code === "INVALID_CREDENTIALS" && error.status === 401,
  );

  auth.logout(session.token);
  assert.throws(
    () => auth.requireUser(session.token),
    (error) => error.code === "AUTH_REQUIRED" && error.status === 401,
  );
}));

test("viewer 为只读角色，不能获得操作权限", async () => withStation(async ({ auth }) => {
  const session = await auth.login("viewer", "htstation-viewer");
  assert.throws(
    () => auth.requireRole(session.user, ["admin", "operator"]),
    (error) => error.code === "FORBIDDEN" && error.status === 403,
  );
}));

test("普通操作员只能停止和上报绑定工位上的任务", async () => withStation(async ({ auth }) => {
  const operator = (await auth.login("operator", "htstation")).user;
  assert.doesNotThrow(() => requireJobStationAccess(operator, { stationId: "ST-01" }));
  assert.throws(
    () => requireJobStationAccess(operator, { stationId: "ST-02" }),
    (error) => error.code === "STATION_BINDING_MISMATCH" && error.status === 403,
  );
  assert.doesNotThrow(() => requireJobStationAccess({ ...operator, role: "admin", assignedStationId: null }, { stationId: "ST-02" }));
}));

test("工位以固定 ID 和独立 Agent Token 注册并发送心跳", async () => withStation(async ({ service }) => {
  const registration = await service.registerStation({
    stationId: "ST-99",
    name: "接口测试工位",
    host: "robotwin-test",
    ip: "192.168.10.99",
    gpu: "RTX 4090",
    gpuCount: 1,
    capabilities: ["robotwin.collection", "robotwin.replay"],
  }, "admin");

  assert.equal(registration.station.id, "ST-99");
  assert.ok(registration.agentToken.startsWith("sta_"));
  assert.equal("agentTokenHash" in registration.station, false);

  await assert.rejects(
    () => service.heartbeat("ST-99", { load: 25 }, "invalid-token"),
    (error) => error.code === "INVALID_AGENT_TOKEN" && error.status === 401,
  );

  const station = await service.heartbeat("ST-99", {
    load: 25,
    ip: "192.168.10.100",
  }, registration.agentToken);
  assert.equal(station.load, 25);
  assert.equal(station.ip, "192.168.10.100");
  assert.equal("agentTokenHash" in service.listStations().find((item) => item.id === "ST-99"), false);
}));

test("旧状态启动时自动补齐工位 Agent 凭证", async () => {
  const directory = await mkdtemp(join(tmpdir(), "htstation-migration-"));
  const stateFile = join(directory, "state.json");
  await writeFile(stateFile, `${JSON.stringify({
    version: 1,
    stations: [{ id: "ST-01", name: "旧工位", availability: "online", capabilities: [] }],
    jobs: [],
    datasets: [],
    episodes: [],
    events: [],
  })}\n`);
  const app = await createHTStation({ dataFile: stateFile, dataRoot: join(directory, "data"), recoverInterrupted: false });
  try {
    await assert.rejects(
      () => app.service.heartbeat("ST-01", { load: 1 }, "wrong"),
      (error) => error.code === "INVALID_AGENT_TOKEN",
    );
    const station = await app.service.heartbeat("ST-01", { load: 1 }, "demo-st-01-agent-token");
    assert.equal(station.id, "ST-01");
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
