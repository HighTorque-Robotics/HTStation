import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createHTStation } from "../apps/api/src/server.mjs";
import { requireJobStationAccess } from "../apps/api/src/api.mjs";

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
  assert.equal(session.user.assignedStationId, null);
  assert.deepEqual(auth.requireUser(session.token), session.user);

  await assert.rejects(
    () => auth.login("operator", "wrong-password"),
    (error) => error.code === "INVALID_CREDENTIALS" && error.status === 401,
  );

  await auth.logout(session.token);
  assert.throws(
    () => auth.requireUser(session.token),
    (error) => error.code === "AUTH_REQUIRED" && error.status === 401,
  );
}));

test("Station Agent 可以把登录会话绑定到当前工位", async () => withStation(async ({ auth, service }) => {
  const registration = await service.registerStation({
    stationId: "ST-CONTEXT",
    name: "会话绑定测试工位",
    capabilities: ["robotwin.collection"],
  });
  await service.heartbeat("ST-CONTEXT", { host: "context-host" }, registration.agentToken);
  const session = await auth.login("operator", "htstation");
  const challenge = await auth.createStationBindingChallenge(session.token);

  const bound = await auth.bindStationContext(challenge.challenge, "ST-CONTEXT");
  assert.deepEqual(bound, { stationId: "ST-CONTEXT" });
  assert.equal(auth.requireUser(session.token).currentStationId, "ST-CONTEXT");
  assert.doesNotThrow(() => requireJobStationAccess(auth.requireUser(session.token), { stationId: "ST-CONTEXT" }));
  await assert.rejects(
    () => auth.bindStationContext(challenge.challenge, "ST-CONTEXT"),
    (error) => error.code === "STATION_BINDING_CHALLENGE_INVALID",
  );
}));

test("viewer 为只读角色，不能获得操作权限", async () => withStation(async ({ auth }) => {
  const session = await auth.login("viewer", "htstation-viewer");
  assert.throws(
    () => auth.requireRole(session.user, ["admin", "operator"]),
    (error) => error.code === "FORBIDDEN" && error.status === 403,
  );
}));

test("管理员审核注册申请时可以创建新的管理员账户", async () => withStation(async ({ auth }) => {
  const registration = await auth.register({
    username: "secondadmin",
    displayName: "第二管理员",
    password: "password1",
    confirmPassword: "password1",
  });
  const reviewed = await auth.reviewRegistration(registration.requestId, {
    decision: "approve",
    role: "admin",
    assignedStationId: "ST-IGNORED",
  }, "admin");
  assert.equal(reviewed.user.role, "admin");
  assert.equal(reviewed.user.assignedStationId, null);
  const session = await auth.login("secondadmin", "password1");
  assert.doesNotThrow(() => auth.requireRole(session.user, ["admin"]));
  assert.equal(auth.listUsers().filter((user) => user.role === "admin").length, 2);
}));

test("操作员账号不保存固定工位，工位只属于登录会话", async () => withStation(async ({ auth }) => {
  const admin = (await auth.login("admin", "htstation-admin")).user;
  const registration = await auth.register({
    username: "sessionoperator",
    displayName: "会话操作员",
    password: "password1",
    confirmPassword: "password1",
  });
  const approved = await auth.reviewRegistration(registration.requestId, {
    decision: "approve",
    role: "operator",
    assignedStationId: "ST-01",
  }, admin.username);
  assert.equal(approved.user.assignedStationId, null);

  const updated = await auth.updateUserRole(approved.user.id, {
    role: "operator",
    assignedStationId: "ST-02",
  }, admin.id, admin.username);
  assert.equal(updated.assignedStationId, null);
  assert.equal(auth.listUsers().find((user) => user.username === "sessionoperator").assignedStationId, null);

  const session = await auth.login("sessionoperator", "password1");
  const user = auth.requireUser(session.token);
  assert.equal(user.currentStationId, null);
  assert.throws(
    () => requireJobStationAccess({ ...user, assignedStationId: "ST-01" }, { stationId: "ST-01" }),
    (error) => error.code === "STATION_NOT_BOUND" && error.status === 403,
  );
}));

test("管理员可以修改和删除其他用户，但不能删除自己或最后一个管理员", async () => withStation(async ({ auth }) => {
  const admin = (await auth.login("admin", "htstation-admin")).user;
  const registration = await auth.register({
    username: "manageduser",
    displayName: "待管理用户",
    password: "password1",
    confirmPassword: "password1",
  });
  const approved = await auth.reviewRegistration(registration.requestId, { decision: "approve", role: "viewer" }, admin.username);
  const promoted = await auth.updateUserRole(approved.user.id, { role: "admin" }, admin.id, admin.username);
  assert.equal(promoted.role, "admin");
  await assert.rejects(
    () => auth.deleteUser(admin.id, admin.id, admin.username),
    (error) => error.code === "SELF_DELETE_FORBIDDEN",
  );
  const deleted = await auth.deleteUser(promoted.id, admin.id, admin.username);
  assert.equal(deleted.deleted, true);
  assert.equal(auth.listUsers().some((user) => user.id === promoted.id), false);
  await assert.rejects(
    () => auth.updateUserRole(admin.id, { role: "viewer" }, "ANOTHER-ADMIN-ID", "another-admin"),
    (error) => error.code === "LAST_ADMIN_REQUIRED",
  );
}));

test("普通操作员只能停止和上报当前会话工位上的任务", async () => withStation(async ({ auth }) => {
  const operator = { ...(await auth.login("operator", "htstation")).user, currentStationId: "ST-01" };
  assert.doesNotThrow(() => requireJobStationAccess(operator, { stationId: "ST-01" }));
  assert.throws(
    () => requireJobStationAccess(operator, { stationId: "ST-02" }),
    (error) => error.code === "STATION_BINDING_MISMATCH" && error.status === 403,
  );
  assert.doesNotThrow(() => requireJobStationAccess({ ...operator, role: "admin" }, { stationId: "ST-02" }));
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

test("旧状态中没有 Agent 凭证的工位必须重新注册", async () => {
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
    await assert.rejects(
      () => app.service.heartbeat("ST-01", { load: 1 }, "demo-st-01-agent-token"),
      (error) => error.code === "INVALID_AGENT_TOKEN",
    );
    assert.equal(app.service.listStations()[0].status, "offline");
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
