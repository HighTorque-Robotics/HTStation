import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { createHTStation } from "../apps/api/src/server.mjs";
import { createAgent, createAgentStatusServer } from "../apps/station-agent/src/agent.mjs";

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function consoleFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "htstation-proxy-"));
  const app = await createHTStation({ dataRoot: root, lifecycleIntervalMs: 0, recoverInterrupted: false });
  t.after(async () => { await app.close(); await rm(root, { force: true, recursive: true }); });
  const base = await listen(app.server);
  const operator = await app.auth.login("operator", "htstation");
  const viewer = await app.auth.login("viewer", "htstation-viewer");
  return { app, base, operator, viewer };
}

test("同源 HTTP 中转注册和绑定工位，Agent 离线时返回 503", async (t) => {
  const { app, base, operator, viewer } = await consoleFixture(t);
  const agent = createAgent({
    config: { intervalMs: 60000 },
    hardwareInfo: async () => ({ hardwareFingerprint: "a".repeat(64), host: "proxy-test" }),
  });
  const statusServer = createAgentStatusServer(agent, { port: 0 });
  await agent.start();
  await statusServer.listen();
  t.after(async () => { await agent.stop(); await statusServer.close(); });
  process.env.HTSTATION_COLOCATED_AGENT_URL = `http://127.0.0.1:${statusServer.server.address().port}`;
  delete process.env.HTSTATION_AGENT_SERVER_URL;
  const call = (action, token, body) => fetch(base + "/api/v1/local-agent/" + action, {
    method: body ? "POST" : "GET",
    headers: token ? { Cookie: "htstation_session=" + token } : {},
    body: JSON.stringify(body),
  });
  for (const [action, post] of [["status", false], ["enroll-session", true], ["bind-session", true]]) {
    assert.equal((await call(action, null, post ? {} : undefined)).status, 401);
    assert.equal((await call(action, viewer.token, post ? {} : undefined)).status, 403);
  }
  assert.equal((await (await call("status", operator.token)).json()).data.status, "unregistered");
  const { challenge } = await app.auth.createStationBindingChallenge(operator.token);
  const enrolled = await call("enroll-session", operator.token, { challenge, serverUrl: "http://unused.invalid" });
  assert.equal(enrolled.status, 200);
  assert.equal((await enrolled.json()).data.station.id, "ST-01");
  assert.equal(agent.getServerOrigin(), base);
  const admin = await app.auth.login("admin", "htstation-admin");
  const bound = await call("bind-session", admin.token, await app.auth.createStationBindingChallenge(admin.token));
  assert.equal(bound.status, 200);
  assert.equal(app.auth.requireUser(admin.token).currentStationId, "ST-01");

  agent.previewHub.setActiveJob("job");
  const frame = { type: "preview", cameras: { head: "head", wrist: "wrist" }, joints: { grip: 0.5 } };
  agent.previewHub.publish("job", frame);
  const preview = new WebSocket(base.replace("http:", "ws:") + "/api/v1/local-agent/preview?jobId=job", {
    origin: base, headers: { Cookie: "htstation_session=" + operator.token },
  });
  try {
    const [data, binary] = await once(preview, "message");
    assert.equal(binary, false);
    assert.deepEqual(JSON.parse(data), { jobId: "job", ...frame });
  } finally {
    preview.close();
  }
  await statusServer.close();
  const offline = await call("status", admin.token);
  assert.equal(offline.status, 503);
  assert.equal((await offline.json()).error.code, "LOCAL_AGENT_UNAVAILABLE");
  process.env.HTSTATION_COLOCATED_AGENT = "false";
  try {
    assert.equal((await call("status", admin.token)).status, 404);
    const disabled = new WebSocket(base.replace("http:", "ws:") + "/api/v1/local-agent/preview?jobId=job", {
      headers: { Cookie: "htstation_session=" + operator.token },
    });
    await assert.rejects(once(disabled, "open"), /404/);
  } finally {
    delete process.env.HTSTATION_COLOCATED_AGENT;
  }
});

test("预览中转拒绝无权限的升级，并双向传递消息和关闭状态", async (t) => {
  const { base, operator, viewer } = await consoleFixture(t);
  const server = createServer();
  const upstream = new WebSocketServer({ server });
  process.env.HTSTATION_COLOCATED_AGENT_URL = await listen(server);
  t.after(async () => {
    for (const peer of upstream.clients) peer.terminate();
    upstream.close();
    await new Promise((resolve) => server.close(resolve));
  });
  const jobId = "job +/任务";
  const path = "/api/v1/local-agent/preview?jobId=" + encodeURIComponent(jobId);
  const connect = (token, origin = base) => new WebSocket(base.replace("http:", "ws:") + path, {
    origin, headers: token ? { Cookie: `other=1; htstation_session=${token}` } : {},
  });
  await assert.rejects(once(connect(), "open"), /401/);
  await assert.rejects(once(connect(viewer.token), "open"), /403/);
  await assert.rejects(once(connect(operator.token, "http://elsewhere.example"), "open"), /403/);
  for (const upstreamCloses of [true, false]) {
    const connected = once(upstream, "connection");
    const client = connect(operator.token);
    const opened = once(client, "open");
    const [peer, request] = await connected;
    await opened;
    assert.equal(request.headers.origin, "http://127.0.0.1:4173");
    assert.equal(request.headers.cookie, undefined);
    assert.equal(new URL(request.url, base).searchParams.get("jobId"), jobId);
    const incoming = once(peer, "message");
    client.send(Buffer.from([0, 255]));
    assert.deepEqual(await incoming, [Buffer.from([0, 255]), true]);
    const frame = once(client, "message");
    peer.send("frame");
    assert.deepEqual(await frame, [Buffer.from("frame"), false]);
    const closed = once(upstreamCloses ? client : peer, "close");
    (upstreamCloses ? peer : client).close(1000, "finished");
    assert.deepEqual(await closed, [1000, Buffer.from("finished")]);
  }
});
