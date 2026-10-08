import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHTStation } from "../apps/api/src/server.mjs";
import { AuthService } from "../apps/api/src/auth-service.mjs";
import { JsonStore } from "../apps/api/src/store.mjs";

const withServer = async (callback) => {
  const root = await mkdtemp(join(tmpdir(), "htstation-security-"));
  const app = await createHTStation({
    dataRoot: join(root, "data"),
    dataFile: join(root, "state.json"),
    lifecycleIntervalMs: 0,
    recoverInterrupted: false,
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  try {
    await callback(`http://127.0.0.1:${app.server.address().port}`);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
};

const jsonRequest = async (base, path, { cookie = "", token = "", body, ...options } = {}) => {
  const response = await fetch(base + path, {
    ...options,
    headers: {
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(token ? { "X-HTStation-Agent-Token": token } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { response, payload: await response.json().catch(() => ({})), cookie: response.headers.get("set-cookie")?.split(";")[0] || "" };
};

test("Station Agent 凭证不能读取平台级数据接口", async () => withServer(async (base) => {
  const login = await jsonRequest(base, "/api/v1/auth/login", { method: "POST", body: { username: "admin", password: "htstation-admin" } });
  const station = await jsonRequest(base, "/api/v1/stations/register", {
    method: "POST",
    cookie: login.cookie,
    body: { name: "安全边界测试工位" },
  });
  const token = station.payload.data.agentToken;
  for (const path of ["/api/v1/system/storage", "/api/v1/jobs", "/api/v1/datasets", "/api/v1/models"]) {
    const result = await jsonRequest(base, path, { token });
    assert.equal(result.response.status, 403, path);
    assert.equal(result.payload.error.code, "AGENT_SCOPE_FORBIDDEN");
  }
}));

test("生产配置下空状态不能自动创建示例账号", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-production-bootstrap-"));
  const store = await new JsonStore(join(root, "state.json"), () => ({ users: [] })).init();
  const auth = new AuthService({ store, allowDefaultUsers: false });
  await assert.rejects(() => auth.ensureDefaults(), (error) => error.code === "PRODUCTION_BOOTSTRAP_REQUIRED");
  await rm(root, { recursive: true, force: true });
});
