import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createHTStation } from "../apps/api/src/server.mjs";

const start = async () => {
  const directory = await mkdtemp(join(tmpdir(), "htstation-auth-api-"));
  const options = {
    dataFile: join(directory, "state.json"),
    dataRoot: join(directory, "data"),
    recoverInterrupted: false,
  };
  const app = await createHTStation(options);
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  return { app, options, directory, baseUrl: `http://127.0.0.1:${port}/api/v1` };
};

const requestJson = async (baseUrl, path, { cookie = "", body, ...options } = {}) => {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(options.headers || {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    response,
    payload: await response.json().catch(() => ({})),
    cookie: response.headers.get("set-cookie")?.split(";")[0] || "",
  };
};

test("注册申请、管理员审核、登录和服务重启后的会话可以完整跑通", async () => {
  const first = await start();
  try {
    const health = await requestJson(first.baseUrl, "/health");
    assert.equal(health.response.status, 200);

    const adminLogin = await requestJson(first.baseUrl, "/auth/login", {
      method: "POST",
      body: { username: "admin", password: "htstation-admin" },
      headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Safari/605.1.15" },
    });
    assert.equal(adminLogin.response.status, 200);
    const adminCookie = adminLogin.cookie;
    assert.equal(adminLogin.payload.data.session.deviceType, "Mac");
    assert.ok(adminLogin.payload.data.session.sessionId.startsWith("SES-"));

    const adminMe = await requestJson(first.baseUrl, "/auth/me", { cookie: adminCookie });
    assert.equal(adminMe.response.status, 200);
    assert.equal(adminMe.payload.data.session.deviceType, "Mac");

    const activeSessions = await requestJson(first.baseUrl, "/auth/sessions", { cookie: adminCookie });
    assert.equal(activeSessions.response.status, 200);
    assert.equal(activeSessions.payload.data.length, 1);
    assert.equal(activeSessions.payload.data[0].username, "admin");
    assert.equal(activeSessions.payload.data[0].deviceType, "Mac");
    assert.equal(activeSessions.payload.data[0].stationId, null);

    const emptyStations = await requestJson(first.baseUrl, "/stations", { cookie: adminCookie });
    assert.equal(emptyStations.response.status, 200);
    assert.deepEqual(emptyStations.payload.data, []);

    const registration = await requestJson(first.baseUrl, "/auth/register", {
      method: "POST",
      body: {
        username: "alice01",
        displayName: "采集新人",
        password: "password1",
        confirmPassword: "password1",
      },
    });
    assert.equal(registration.response.status, 202);
    assert.equal(registration.payload.data.status, "pending");
    const requestId = registration.payload.data.requestId;

    const pendingLogin = await requestJson(first.baseUrl, "/auth/login", {
      method: "POST",
      body: { username: "alice01", password: "password1" },
    });
    assert.equal(pendingLogin.response.status, 401);

    const requests = await requestJson(first.baseUrl, "/auth/registration-requests?status=pending", { cookie: adminCookie });
    assert.equal(requests.response.status, 200);
    assert.equal(requests.payload.data[0].id, requestId);

    const review = await requestJson(first.baseUrl, `/auth/registration-requests/${requestId}/review`, {
      method: "POST",
      cookie: adminCookie,
      body: { decision: "approve", role: "viewer" },
    });
    assert.equal(review.response.status, 200);
    assert.equal(review.payload.data.user.status, "active");

    const userLogin = await requestJson(first.baseUrl, "/auth/login", {
      method: "POST",
      body: { username: "alice01", password: "password1" },
    });
    assert.equal(userLogin.response.status, 200);
    const userCookie = userLogin.cookie;

    await first.app.close();
    const second = await createHTStation(first.options);
    await new Promise((resolve) => second.server.listen(0, "127.0.0.1", resolve));
    const { port } = second.server.address();
    try {
      const afterRestart = await requestJson(`http://127.0.0.1:${port}/api/v1`, "/auth/me", { cookie: userCookie });
      assert.equal(afterRestart.response.status, 200);
      assert.equal(afterRestart.payload.data.user.username, "alice01");

      const logout = await requestJson(`http://127.0.0.1:${port}/api/v1`, "/auth/logout", { method: "POST", cookie: userCookie });
      assert.equal(logout.response.status, 200);
      const afterLogout = await requestJson(`http://127.0.0.1:${port}/api/v1`, "/auth/me", { cookie: userCookie });
      assert.equal(afterLogout.response.status, 401);
    } finally {
      await second.close();
    }
  } finally {
    if (first.app.server.listening) await first.app.close();
    await rm(first.directory, { recursive: true, force: true });
  }
});
