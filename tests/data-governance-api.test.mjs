import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createHTStation } from "../apps/api/src/server.mjs";

const requestJson = async (baseUrl, path, { cookie = "", body, ...options } = {}) => {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { response, payload: await response.json().catch(() => ({})), cookie: response.headers.get("set-cookie")?.split(";")[0] || "" };
};

test("管理员维护 API 可以查询配额并执行一致性扫描，普通操作员无权执行", async () => {
  const directory = await mkdtemp(join(tmpdir(), "htstation-governance-api-"));
  const app = await createHTStation({ dataFile: join(directory, "state.json"), dataRoot: join(directory, "data"), quotaBytes: 100, lifecycleIntervalMs: 0, recoverInterrupted: false });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}/api/v1`;
  try {
    const adminLogin = await requestJson(baseUrl, "/auth/login", { method: "POST", body: { username: "admin", password: "htstation-admin" } });
    const operatorLogin = await requestJson(baseUrl, "/auth/login", { method: "POST", body: { username: "operator", password: "htstation" } });
    const quota = await requestJson(baseUrl, "/system/storage/quota", { cookie: adminLogin.cookie });
    assert.equal(quota.response.status, 200);
    assert.equal(quota.payload.data.quotaBytes, 100);
    const denied = await requestJson(baseUrl, "/maintenance/consistency-scan", { cookie: operatorLogin.cookie, method: "POST", body: {} });
    assert.equal(denied.response.status, 403);
    const scan = await requestJson(baseUrl, "/maintenance/consistency-scan", { cookie: adminLogin.cookie, method: "POST", body: {} });
    assert.equal(scan.response.status, 200);
    assert.equal(scan.payload.data.issueCount, 0);
    const reports = await requestJson(baseUrl, "/maintenance/consistency-reports", { cookie: adminLogin.cookie });
    assert.equal(reports.response.status, 200);
    assert.equal(reports.payload.data.length, 1);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
