import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { listFluxvlaProfiles, readDeploymentProfile, readFullDeploymentProfile } from "../apps/api/src/deployment-profile.mjs";

test("完整 Profile 按原始 YAML 计算哈希，修改后立即更新显式字段和端点", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "htstation-profile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = new Map();
  const spec = { profile: "checkpoints/model/deploy_async_mit.yaml" };
  await mkdir(join(root, "checkpoints/model"), { recursive: true });
  const file = join(root, spec.profile);
  const text = 'policy: {endpoint: " tcp://gpu:5555 ", kernel_backend: fp8}\n';
  await writeFile(file, text);
  const first = await readFullDeploymentProfile(root, spec, cache);
  assert.equal(first.sha256, createHash("sha256").update(text).digest("hex"));
  assert.equal(first.tcpEndpoint, "tcp://gpu:5555");
  assert.equal(first.yamlEndpoint, first.tcpEndpoint);
  assert.deepEqual(first.explicitPolicyKeys, ["endpoint", "kernel_backend"]);
  await writeFile(file, 'policy: {endpoint: "ipc:///tmp/new.sock", model: PI05}\n');
  const next = await readFullDeploymentProfile(root, spec, cache);
  assert.notEqual(next.sha256, first.sha256);
  assert.equal(next.tcpEndpoint, null);
  assert.equal(next.yamlEndpoint, "ipc:///tmp/new.sock");
  assert.equal(next.sections.policy.model, "PI05");
  const [listed] = await listFluxvlaProfiles(root, cache);
  assert.equal(listed.sha256, next.sha256);
  assert.equal(listed.yamlEndpoint, next.yamlEndpoint);
  assert.deepEqual(listed.explicitPolicyKeys, ["endpoint", "model"]);
});

test("部署表单读取 Profile，运行时长按控制步数换算，并随文件更新", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "htstation-profile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const spec = { profile: "deploy/configs/test.yaml" };
  const cache = new Map();
  await mkdir(join(root, "deploy/configs"), { recursive: true });
  const file = join(root, spec.profile);
  await writeFile(file, "session: {instruction: 'Pick the apple', max_steps: 1000}\nrobot: {control_hz: 30}\ncameras: {head_serial: '0012', wrist_serial: 34}\ntrajectory: {inference_mode: async, rtc_method: prefix, rtc_use_vjp: false}\n");
  const defaults = await readDeploymentProfile(root, spec, cache);
  assert.deepEqual(defaults, { task: "Pick the apple", fps: 30, duration: 33.333, head: "0012", wrist: "34", inferenceMode: "async", rtcMethod: "prefix", rtcUseVjp: false });
  assert.equal(Math.round(defaults.fps * defaults.duration), 1000);
  await writeFile(file, "session: {instruction: 'Next task'}\n");
  const updated = await readDeploymentProfile(root, spec, cache);
  assert.equal(updated.task, "Next task");
  assert.equal(updated.duration, null);
  await rm(file);
  assert.equal(await readDeploymentProfile(root, spec, cache), null);
});

test("部署 Profile 支持外部目录、相对路径、主目录和符号链接", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "htstation-profiles-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, "fluxvla");
  const directory = join(root, "实验 配置");
  await mkdir(checkout);
  await mkdir(directory);
  const file = join(directory, "动作.YML");
  await writeFile(file, "session: {instruction: Pick the apple}\n");
  const alias = join(checkout, "profile.yaml");
  await symlink(file, alias);
  for (const profile of [file, relative(checkout, file), "~/" + relative(homedir(), file), alias]) {
    const defaults = await readDeploymentProfile(checkout, { profile }, new Map());
    assert.equal(defaults.task, "Pick the apple");
  }
  const other = join(directory, "notes.txt");
  await writeFile(other, "session: {instruction: unrelated}\n");
  await rm(alias);
  await symlink(other, alias);
  for (const profile of [alias, other, directory]) {
    assert.equal(await readDeploymentProfile(checkout, { profile }, new Map()), null);
  }
});
