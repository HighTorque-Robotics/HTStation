import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

const execFileAsync = promisify(execFile);

const requestJson = async (baseUrl, path, { cookie = "", body, ...options } = {}) => {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { response, payload: await response.json().catch(() => ({})), cookie: response.headers.get("set-cookie")?.split(";")[0] || "" };
};

const waitForHealth = async (baseUrl, child) => {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`HTStation 服务提前退出，状态码 ${child.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      // 服务尚未监听，继续轮询。
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("等待 HTStation 服务启动超时");
};

const sha256 = (content) => createHash("sha256").update(content).digest("hex");

test("systemd 部署依赖的服务、维护、备份和恢复可以完成本地闭环", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-systemd-e2e-"));
  const dataRoot = join(root, "data");
  const backupRoot = join(root, "backups");
  const restoredRoot = join(root, "restored");
  const port = 43000 + Math.floor(Math.random() * 1000);
  const baseUrl = `http://127.0.0.1:${port}/api/v1`;
  const server = spawn(process.execPath, ["apps/api/src/server.mjs"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      HTSTATION_DATA_ROOT: dataRoot,
      HTSTATION_STATE_FILE: join(dataRoot, "state.json"),
      HTSTATION_EXECUTION_MODE: "server_mock",
      HTSTATION_LIFECYCLE_INTERVAL_MS: "0",
      HTSTATION_STORAGE_BACKEND: "local",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await waitForHealth(baseUrl, server);

    const login = await requestJson(baseUrl, "/auth/login", {
      method: "POST",
      body: { username: "admin", password: "htstation-admin" },
    });
    assert.equal(login.response.status, 200);

    const payload = "systemd-e2e-payload";
    const manifest = {
      sourceName: "systemd-e2e",
      files: [{ path: "scene_info.json", sizeBytes: 2, sha256: sha256("{}") }, { path: "data/payload.bin", sizeBytes: payload.length, sha256: sha256(payload) }],
    };
    const created = await requestJson(baseUrl, "/uploads", {
      method: "POST",
      cookie: login.cookie,
      body: { datasetId: "DS-SYSTEMD-E2E", stationId: "ST-01", name: "systemd 闭环", manifest },
    });
    assert.equal(created.response.status, 201);
    const uploadId = created.payload.data.id;
    const uploadFile = async (path, content) => {
      const response = await fetch(`${baseUrl}/uploads/${encodeURIComponent(uploadId)}/files/${encodeURIComponent(path)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream", Cookie: login.cookie },
        body: content,
      });
      assert.equal(response.status, 200);
    };
    await uploadFile("scene_info.json", "{}");
    await uploadFile("data/payload.bin", payload);
    const completed = await requestJson(baseUrl, `/uploads/${encodeURIComponent(uploadId)}/complete`, { method: "POST", cookie: login.cookie });
    assert.equal(completed.response.status, 200);
    assert.equal(completed.payload.data.status, "ready");

    const downloaded = await fetch(`${baseUrl}/datasets/DS-SYSTEMD-E2E/files/data%2Fpayload.bin`, { headers: { Cookie: login.cookie } });
    assert.equal(downloaded.status, 200);
    assert.equal(await downloaded.text(), payload);

    const maintenanceEnv = { ...process.env, HTSTATION_DATA_ROOT: dataRoot, HTSTATION_STATE_FILE: join(dataRoot, "state.json"), HTSTATION_LIFECYCLE_INTERVAL_MS: "0", HTSTATION_STORAGE_BACKEND: "local" };
    const consistency = await execFileAsync(process.execPath, ["scripts/run-maintenance.mjs", "consistency"], { cwd: process.cwd(), env: maintenanceEnv });
    assert.equal(JSON.parse(consistency.stdout).issueCount, 0);
    await execFileAsync(process.execPath, ["scripts/backup-data.mjs", backupRoot], { cwd: process.cwd(), env: maintenanceEnv });
    const backupDir = (await import("node:fs/promises")).readdir(backupRoot, { withFileTypes: true }).then((entries) => join(backupRoot, entries.find((entry) => entry.isDirectory()).name));
    await execFileAsync(process.execPath, ["scripts/restore-data.mjs", await backupDir, restoredRoot], { cwd: process.cwd(), env: maintenanceEnv });
    const restoredState = JSON.parse(await readFile(join(restoredRoot, "state.json"), "utf8"));
    assert.equal(restoredState.datasets.find((dataset) => dataset.id === "DS-SYSTEMD-E2E")?.status, "ready");
    assert.equal(await readFile(join(restoredRoot, "datasets", "DS-SYSTEMD-E2E", "data", "payload.bin"), "utf8"), payload);
    const restoredConsistency = await execFileAsync(process.execPath, ["scripts/run-maintenance.mjs", "consistency"], { cwd: process.cwd(), env: { ...maintenanceEnv, HTSTATION_DATA_ROOT: restoredRoot, HTSTATION_STATE_FILE: join(restoredRoot, "state.json") } });
    assert.equal(JSON.parse(restoredConsistency.stdout).issueCount, 0);
    assert.ok((await stat(join(backupRoot, (await backupDir).split("/").pop(), "backup-manifest.json"))).isFile());
  } finally {
    if (server.exitCode === null) {
      server.kill("SIGTERM");
      await new Promise((resolve) => server.once("exit", resolve));
    }
    await rm(root, { recursive: true, force: true });
  }
});
