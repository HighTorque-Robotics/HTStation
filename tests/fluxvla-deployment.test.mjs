import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { createInterface } from "node:readline";
import { listFluxvlaProfiles, readFullDeploymentProfile } from "../apps/api/src/deployment-profile.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createHTStation } from "../apps/api/src/server.mjs";
import { JobService } from "../apps/api/src/job-service.mjs";
import { EvalService } from "../apps/api/src/eval-service.mjs";
import { JsonStore } from "../apps/api/src/store.mjs";
import { inspectCheckpointDirectory } from "../apps/api/src/fs-browser.mjs";
import { FluxvlaServingManager } from "../apps/api/src/fluxvla-serving-manager.mjs";
import { buildFluxvlaServeArgs, FLUXVLA_SERVE_MODES, normalizeFluxvlaConfigOverrides, normalizeFluxvlaSpec, normalizeStationRoles } from "../packages/contracts/src/index.mjs";
import { buildFluxvlaRunnerArgs, runFluxvlaDeploymentJob } from "../apps/station-agent/src/fluxvla-deployment-runner.mjs";
import { StationModelService } from "../apps/station-agent/src/fluxvla-model-service.mjs";
import { loadConfig } from "../apps/station-agent/src/agent.mjs";
import { resolveHardwareProbeConfig } from "../apps/station-agent/src/device-probe.mjs";
import { cliPreview, resolveServingTarget } from "../apps/web/src/views/cockpit-config.js";

const temp = async (t) => {
  const root = await mkdtemp(join(tmpdir(), "htstation-fx-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};
const childProcess = () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.signals = [];
  child.kill = (signal) => {
    child.signals.push(signal);
    setImmediate(() => child.emit("close", null, signal));
  };
  return child;
};
const spec = { task: "移动水果", duration: 10, fps: 15, checkpointPath: "/weights/fruit/model",
  resolvedCameras: { head: "001", wrist: "002" }, motionAuthorized: true };
const camera = (serialNumber) => ({ id: serialNumber, kind: "camera", ready: true, connected: true, serialNumber });

test("FluxVLA builds matching server/runner overrides including dry-run and DAgger", () => {
  const fx = { modelClass: "PI05", modelConfig: "/weights/config.py", statistics: "/weights/stats",
    tokenizerRoot: "/weights/tokenizer", kernelBackend: "fp8", moeBackend: "triton",
    inferenceMode: "async", rtcMethod: "prefix", rtcUseVjp: false, returnToZeroOnExit: false };
  const endpoint = "tcp://test:15550";
  const args = buildFluxvlaServeArgs({ ...spec, policyEndpoint: endpoint, fluxvlaSpec: fx, normStatsPath: "/fallback" });
  assert.deepEqual(args.slice(0, 7), ["-u", "-m", "deploy.panthera.serve", "--config", "deploy/configs/openpi_panthera_15000_async.yaml", "--device", "cuda:0"]);
  assert.deepEqual(args.slice(7), ["--set", "policy.checkpoint=/weights/fruit/model", "--set", "policy.endpoint=" + endpoint,
    "--set", "policy.model=PI05", "--set", "policy.model_config=/weights/config.py", "--set", "policy.statistics=/weights/stats",
    "--set", "policy.tokenizer_root=/weights/tokenizer", "--set", "policy.kernel_backend=fp8", "--set", "policy.moe_backend=triton"]);
  const runnerArgs = (overrides, fps = 15) => buildFluxvlaRunnerArgs({ job: { spec: { ...spec, fps, fluxvlaSpec: { ...fx, ...overrides } } },
    policyEndpoint: endpoint, logRoot: "/logs/deployment", config: { pantheraLeaderConfig: "/robot/Leader.yaml" } });
  const rollout = runnerArgs({});
  assert.equal(rollout[3], "rollout");
  for (const arg of ["session.max_steps=150", "robot.control_hz=15", "cameras.head_serial=001", "cameras.wrist_serial=002",
    "session.instruction=移动水果", "recorder.log_root=/logs/deployment", "policy.model=PI05", "trajectory.inference_mode=async",
    "trajectory.rtc_method=prefix", "trajectory.rtc_use_vjp=false", "robot.return_to_zero_on_exit=false"]) assert.ok(rollout.includes(arg), arg);
  const dry = runnerArgs({ dryRun: true });
  assert.equal(dry[3], "dry-run");
  assert.ok(dry.includes("robot.simulated=true") && dry.includes("cameras.simulated=true"));
  assert.throws(() => runnerArgs({}, 25), { code: "INVALID_FPS" });
  const dagger = runnerArgs({ mode: "dagger" }, 30);
  assert.equal(dagger[3], "dagger");
  assert.ok(dagger.includes("dagger.enabled=true") && dagger.includes("dagger.leader_config=/robot/Leader.yaml"));
  assert.deepEqual(normalizeStationRoles([], ["fluxvla.deployment"]), ["eval"]);
});

test("register a model over HTTP, validate station and paths before serving, acknowledge consecutive instructions", async (t) => {
  const root = await temp(t);
  const dataRoot = join(root, "data");
  const app = await createHTStation({ dataRoot, databaseUrl: "", fluxvlaOptions: {
    env: {},
    probeImpl: async () => { throw Object.assign(new Error("no test policy listening"), { code: "ECONNREFUSED" }); },
    spawnImpl: () => assert.fail("unexpected spawn"),
  } });
  t.after(() => app.close());
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const url = `http://127.0.0.1:${app.server.address().port}/api/v1`;
  const login = await fetch(url + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "htstation-admin" }) });
  const checkpointPath = join(root, "external", "model.safetensors");
  const stats = join(dataRoot, "norm_stats.json");
  const response = await fetch(url + "/models", { method: "POST", headers: { "Content-Type": "application/json", Cookie: login.headers.get("set-cookie").split(";")[0] },
    body: JSON.stringify({ name: "fruit", checkpointPath, lineage: { framework: "fluxvla" },
      fluxvlaSpec: { statistics: " " + stats, defaultRtcMethod: "prefix", defaultInferenceMode: "async", multiTurn: true } }) });
  assert.equal(response.status, 201);
  const model = (await response.json()).data;
  assert.equal(model.executor, "fluxvla");
  assert.equal(model.lineage.normStatsPath, stats);
  assert.equal(model.fluxvlaSpec.statistics, stats);
  const stationId = "ST-FX";
  const { agentToken } = await app.service.registerStation({ name: "FluxVLA", stationId, capabilities: ["fluxvla.deployment", "fluxvla.serving"],
    cameraRoleDefaults: { top: "001" } });
  await app.service.heartbeat(stationId, { cameraRoleDefaults: { head: "001", wrist: "002" } }, agentToken);
  const deploy = (extra = {}) => app.service.createModelDeployment({ stationId, modelId: model.id, task: spec.task, confirmMotion: true, ...extra });
  const updateHardware = (...devices) => app.service.updateStationHardware(stationId, { scannedAt: new Date().toISOString(), devices: [
    { id: "arm", kind: "robot", role: "follower", ready: true, connected: true }, ...devices] }, agentToken);
  await assert.rejects(deploy({ confirmMotion: false }), { status: 400, code: "MOTION_CONFIRMATION_REQUIRED" });
  await assert.rejects(deploy({ fps: 25 }), { status: 400, code: "INVALID_FPS" });
  const prepare = async (fluxvlaSpec) => {
    const body = { modelId: model.id, stationId, fluxvlaSpec };
    const request = !fluxvlaSpec.profile && await fetch(url + "/model-services/start", { method: "POST", headers: {
      "Content-Type": "application/json", Cookie: login.headers.get("set-cookie").split(";")[0] }, body: JSON.stringify(body) });
    if (request) assert.equal(request.status, 202);
    else assert.equal((await app.service.modelService(body, { start: true })).state, "loading");
    const instruction = (await app.service.heartbeat(stationId, {}, agentToken)).modelServiceRequest;
    assert.ok(instruction.id);
    await app.service.modelService(body, { start: true });
    assert.equal((await app.service.heartbeat(stationId, {}, agentToken)).modelServiceRequest.id, instruction.id);
    await assert.rejects(deploy({ fluxvlaSpec: { dryRun: true, ...fluxvlaSpec } }), { code: "POLICY_NOT_READY" });
    await app.service.heartbeat(stationId, { modelService: { id: instruction.id, state: "ready", endpoint: "ipc:///tmp/mock/policy.sock", modelClass: "PI05" } }, agentToken);
    assert.equal((await app.service.modelService(body)).state, "ready");
  };
  await assert.rejects(deploy({ fluxvlaSpec: { dryRun: true } }), { code: "POLICY_NOT_READY" });
  await prepare({ dryRun: true });
  for (const rtcUseVjp of [null, true, false]) {
    const dry = await deploy({ fluxvlaSpec: { dryRun: true, rtcUseVjp } });
    assert.equal(dry.spec.fluxvlaSpec.dryRun, true);
    assert.equal(dry.spec.fluxvlaSpec.rtcUseVjp, rtcUseVjp);
    const args = buildFluxvlaRunnerArgs({ job: dry, config: {}, logRoot: root, policyEndpoint: "ipc://test" });
    assert.deepEqual(args.filter((arg) => arg.startsWith("trajectory.rtc_use_vjp=")),
      rtcUseVjp === null ? [] : [`trajectory.rtc_use_vjp=${rtcUseVjp}`]);
    assert.equal((await app.service.stopJob(dry.id)).status, "cancelled");
  }
  await assert.rejects(deploy({ fluxvlaSpec: { rtcUseVjp: "false" } }), { status: 400, code: "INVALID_FLUXVLA_SPEC" });
  await updateHardware(camera("001"));
  await assert.rejects(deploy(), { status: 422, code: "CAMERA_MAPPING_REQUIRED" });
  await updateHardware(camera("001"), camera("002"));
  for (const wrist of ["001", "absent"]) await assert.rejects(deploy({ cameraMapping: { wrist } }), { code: "CAMERA_MAPPING_REQUIRED" });
  await assert.rejects(deploy({ serveMode: "remote_tcp" }), { status: 409, code: "POLICY_NOT_READY" });
  await assert.rejects(app.service.modelService({ modelId: model.id, serveMode: "remote_tcp" }, { start: true }),
    { status: 422, code: "MODEL_PATH_UNSAFE" });
  await assert.rejects(deploy({ fluxvlaSpec: { profile: "/opt/policies/notes.txt" } }), { status: 422, code: "MODEL_PATH_UNSAFE" });
  const profile = "/opt/工位配置/fruit and plate.yml";
  await prepare({ profile });
  const job = await deploy({ fluxvlaSpec: { profile, rtcMethod: "none", returnToZeroOnExit: false } });
  assert.equal(job.spec.fluxvlaSpec.profile, profile);
  assert.deepEqual(job.spec.resolvedCameras, spec.resolvedCameras);
  assert.equal(job.spec.fluxvlaSpec.inferenceMode, "async");
  assert.equal(job.spec.fluxvlaSpec.rtcMethod, "none");
  assert.equal(job.spec.fluxvlaSpec.returnToZeroOnExit, false);
  assert.equal(job.spec.serveMode, "local_ipc");
  await assert.rejects(deploy({ serveMode: "remote_tcp" }), { code: "STATION_OCCUPIED" });
  await app.service.acceptAgentJob(job.id, stationId);
  await app.service.reportAgentEvent(job.id, stationId, { type: "deployment.phase.updated", phase: "running", status: "running" });
  assert.equal(app.service.getJob(job.id).status, "running");
  const update = (task) => app.service.queueLerobotControl(job.id, { command: "update_task", task });
  await assert.rejects(update(" "), { code: "INVALID_TASK" });
  for (const [i, task] of ["first", "second"].entries()) {
    const control = await update(" " + task + " ");
    assert.equal(control.task, task);
    assert.equal(control.sequence, i + 1);
    await app.service.reportAgentEvent(job.id, stationId, { controlAckSequence: i });
    await assert.rejects(update(task), { code: "LEROBOT_CONTROL_PENDING" });
    await app.service.reportAgentEvent(job.id, stationId, { controlAckSequence: control.sequence });
    assert.equal(app.service.getJob(job.id).runtime.pendingControl, null);
  }
});

test("detect MMEngine paths beside and above the checkpoint, and resolve station interpreters", async (t) => {
  const root = await temp(t);
  const path = join(root, "step_15000");
  await mkdir(path);
  await writeFile(join(root, "config.py"), "");
  await writeFile(join(path, "model.safetensors"), "");
  await writeFile(join(path, "dataset_statistics.json"), "{}");
  const meta = await inspectCheckpointDirectory(path);
  assert.equal(meta.suggestedFramework, "fluxvla");
  assert.equal(meta.suggestedCheckpointPath, join(path, "model.safetensors"));
  await writeFile(join(path, "model.safetensors.index.json"), "{}");
  assert.equal((await inspectCheckpointDirectory(path)).suggestedCheckpointPath, path);
  assert.deepEqual(meta.suggestedFluxvlaSpec, { modelConfig: join(root, "config.py"), normStatsPath: join(path, "dataset_statistics.json") });
  const sibling = join(root, "Panthera-HT_FluxVLA");
  await mkdir(join(sibling, "deploy/panthera"), { recursive: true });
  const cfg = resolveHardwareProbeConfig({ cwd: join(root, "HTStation"), env: { HTSTATION_LEROBOT_PYTHON: "/venv/python", HTSTATION_PANTHERA_HEAD_CAMERA_SERIAL: "001" } });
  assert.equal(cfg.fluxvlaRoot, sibling);
  assert.equal(cfg.pantheraPython, "/venv/python");
  assert.equal(cfg.headCameraSerial, "001");
  const agent = loadConfig({ HTSTATION_FLUXVLA_ROOT: sibling, HTSTATION_PANTHERA_PYTHON: "/robot/python",
    HTSTATION_FLUXVLA_PYTHON: "/gpu/python", HTSTATION_PANTHERA_HEAD_CAMERA_SERIAL: "001", HTSTATION_PANTHERA_WRIST_CAMERA_SERIAL: "002" });
  assert.ok(agent.capabilities.includes("fluxvla.deployment"));
  assert.deepEqual(agent.cameraRoleDefaults, spec.resolvedCameras);
  assert.equal(agent.pantheraPython, "/robot/python");
  assert.equal(agent.fluxvlaPython, "/gpu/python");
  const env = { HTSTATION_FLUXVLA_ROOT: sibling, HTSTATION_PANTHERA_LEADER_CONFIG: join(root, "leader.yaml") };
  assert.ok(!loadConfig(env).capabilities.includes("fluxvla.dagger"));
  await writeFile(env.HTSTATION_PANTHERA_LEADER_CONFIG, "");
  assert.ok(loadConfig(env).capabilities.includes("fluxvla.dagger"));
  assert.ok(!loadConfig({ ...env, HTSTATION_FLUXVLA_ROOT: root }).capabilities.includes("fluxvla.dagger"));
});

const createServingFiles = async (root) => {
  await mkdir(join(root, "deploy/panthera"), { recursive: true });
  await mkdir(join(root, "deploy/configs"), { recursive: true });
  await writeFile(join(root, "deploy/configs/openpi_panthera_15000_async.yaml"), "");
};

test("remote warmups share a port, active jobs survive TTL, external probes match checkpoint suffixes", async (t) => {
  const root = await temp(t);
  const dataRoot = join(root, "data");
  const allowed = join(root, "models");
  await mkdir(dataRoot);
  await mkdir(allowed);
  await createServingFiles(root);
  await mkdir(join(allowed, "fruit/model"), { recursive: true });
  await symlink(root, join(allowed, "escape"));
  const listener = createServer().listen(0);
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise((done) => listener.close(done));
  const children = [], jobs = [], launchedProfiles = [];
  const status = { status: "ready", checkpoint_dir: "/gpu/fruit/model", model: "PI05FlowMatchingInference" };
  const manager = new FluxvlaServingManager({ dataRoot, store: { snapshot: () => ({ jobs }) }, env: {
    HTSTATION_FLUXVLA_ROOT: root, HTSTATION_FLUXVLA_MAX_INSTANCES: "2",
    HTSTATION_FLUXVLA_MODEL_ALLOWLIST: allowed, HTSTATION_FLUXVLA_PORT_RANGE: port + "-" + port, HTSTATION_FLUXVLA_ADVERTISE_HOST: "station-lan",
    HTSTATION_FLUXVLA_IDLE_TTL_MS: "60000",
  }, probeImpl: async () => status, spawnImpl: (python, args, options) => {
    launchedProfiles.push(args[args.indexOf("--config") + 1]);
    assert.equal(options.env.POLICY_BIND_HOST, "0.0.0.0");
    assert.ok(args.includes(`policy.endpoint=tcp://station-lan:${port}`));
    const child = childProcess();
    children.push(child);
    return child;
  } });
  t.after(() => manager.shutdown());
  const model = { id: "MDL", checkpointPath: join(allowed, "fruit/model"), fluxvlaSpec: {} };
  for (const key of ["modelConfig", "statistics", "tokenizerRoot"]) {
    await assert.rejects(manager.validateModelPaths({ ...model, fluxvlaSpec: { [key]: join(allowed, "escape", "missing") } }), { code: "MODEL_PATH_UNSAFE" });
    await assert.rejects(manager.validateModelPaths({ ...model, fluxvlaSpec: { [key]: join(allowed, "missing") } }), { status: 409, code: "MODEL_ARTIFACT_MISSING" });
  }
  await assert.rejects(manager.ensureServing({ ...model, checkpointPath: join(allowed, "missing") }, { serveMode: "remote_tcp" }),
    { status: 409, code: "MODEL_ARTIFACT_MISSING" });
  await assert.rejects(manager.validateModelPaths({ ...model, fluxvlaSpec: { profile: "deploy/configs/missing.yaml" } }),
    { status: 409, code: "MODEL_ARTIFACT_MISSING" });
  const customDir = join(root, "custom profiles");
  await mkdir(customDir);
  const profile = join(customDir, "test.yml");
  const config = join(allowed, "config.py");
  await writeFile(config, "");
  await writeFile(profile, `policy: {model_config: "${config}"}\n`);
  const servingSpec = await manager.validateModelPaths({ ...model, fluxvlaSpec: { profile } });
  assert.equal(servingSpec.profile, profile);
  assert.equal(servingSpec.modelConfig, config);
  model.fluxvlaSpec = { profile };
  const ensure = (serveMode, device) => manager.ensureServing(model, { serveMode, device });
  assert.equal(await ensure("local_ipc"), null);
  const external = { serveMode: "remote_tcp", endpoint: "tcp://external:15550" };
  assert.equal(await manager.ensureServing(model, external), external.endpoint);
  status.checkpoint_dir = "/gpu/wrong/model";
  await assert.rejects(manager.ensureServing(model, external), { status: 409, code: "EXTERNAL_MODEL_MISMATCH" });
  status.checkpoint_dir = model.checkpointPath;
  for (const options of [external, { serveMode: "remote_tcp" }]) {
    const mismatched = { ...model, fluxvlaSpec: { modelClass: "LingBotVLAInference" } };
    await assert.rejects(manager.resolveServing(mismatched, options), { status: 409, code: "EXTERNAL_MODEL_MISMATCH" });
  }
  assert.deepEqual(children.shift().signals, ["SIGTERM"]);
  const reused = await manager.resolveServing({ ...model, fluxvlaSpec: { externalEndpoint: "tcp://registered:15550" } });
  assert.equal(reused.endpoint, "tcp://registered:15550");
  assert.equal(reused.modelClass, status.model);
  assert.equal(reused.managed, false);
  assert.deepEqual(await Promise.all([ensure("remote_tcp"), ensure("remote_tcp")]), Array(2).fill(`tcp://station-lan:${port}`));
  assert.equal(children.length, 1);
  assert.equal(launchedProfiles.at(-1), profile);
  await assert.rejects(ensure("remote_tcp", "cuda:1"), { code: "PORT_POOL_EXHAUSTED" });
  manager.ttl = 0;
  jobs.push({ kind: "model.deployment", status: "running", spec: { modelId: model.id } });
  const inspected = await manager.inspectServing(model, { serveMode: "remote_tcp" });
  assert.equal(inspected.state, "ready");
  assert.equal(inspected.endpoint, `tcp://station-lan:${port}`);
  assert.ok(Date.parse(inspected.startedAt));
  await assert.rejects(manager.stopServing(model, { serveMode: "remote_tcp" }), { code: "MODEL_SERVICE_IN_USE" });
  await manager.reapIdle();
  assert.deepEqual(children[0].signals, []);
  jobs.pop();
  await manager.reapIdle();
  assert.deepEqual(children[0].signals, ["SIGTERM"]);
  await ensure("remote_tcp");
  assert.equal((await manager.stopServing(model, { serveMode: "remote_tcp" })).state, "stopped");
  assert.equal((await manager.inspectServing(model, { serveMode: "remote_tcp" })).state, "stopped");
  await ensure("remote_tcp");
  await manager.shutdown();
  assert.deepEqual(children[2].signals, ["SIGTERM"]);
  assert.deepEqual(children[1].signals, ["SIGTERM"]);
});

test("deployments infer an external endpoint, lock the warming station, and publish the probed class", { timeout: 5000 }, async (t) => {
  const root = await temp(t);
  await createServingFiles(root);
  const checkpointPath = join(root, "model");
  await writeFile(checkpointPath, "");
  const probing = new EventEmitter();
  let resumeProbe;
  const gate = new Promise((done) => { resumeProbe = done; });
  const app = await createHTStation({ dataRoot: root, databaseUrl: "", fluxvlaOptions: {
    env: { HTSTATION_FLUXVLA_ROOT: root }, spawnImpl: childProcess,
    probeImpl: async () => {
      probing.emit("started");
      await gate;
      return { status: "ready", model: "PI05FlowMatchingInference", checkpoint_dir: checkpointPath };
    },
  } });
  t.after(() => app.close());
  const stationId = "ST-WARM";
  const { agentToken } = await app.service.registerStation({ stationId, name: stationId, capabilities: ["fluxvla.deployment"] });
  await app.service.heartbeat(stationId, {}, agentToken);
  const model = await app.modelAuditService.registerModel({ name: "policy", executor: "fluxvla", checkpointPath,
    fluxvlaSpec: { externalEndpoint: "tcp://gpu:15550", defaultRtcUseVjp: true } });
  const deploy = (options = {}) => app.service.createModelDeployment({ stationId, modelId: model.id, task: "test",
    confirmMotion: true, fluxvlaSpec: { dryRun: true, rtcUseVjp: null }, ...options });
  const started = once(probing, "started");
  const first = deploy();
  await started;
  try {
    await assert.rejects(deploy(), { status: 409, code: "STATION_OCCUPIED" });
  } finally {
    resumeProbe();
  }
  const external = await first;
  assert.equal(external.spec.serveMode, "remote_tcp");
  assert.equal(external.spec.policyEndpoint, model.fluxvlaSpec.endpoint);
  assert.equal(external.spec.fluxvlaSpec.modelClass, "PI05FlowMatchingInference");
  assert.equal(external.spec.fluxvlaSpec.rtcUseVjp, true);
  await app.service.stopJob(external.id);
  const central = { serveMode: "remote_tcp", endpoint: "", device: "cuda:1" };
  await assert.rejects(deploy(central), { code: "POLICY_NOT_READY" });
  await app.service.modelService({ modelId: model.id, stationId, ...central }, { start: true });
  const remote = await deploy(central);
  assert.equal(remote.spec.serveMode, "remote_tcp");
  assert.equal(remote.spec.fluxvlaSpec.modelClass, "PI05FlowMatchingInference");
  assert.equal(remote.spec.device, "cuda:1");
  assert.equal(app.service.getModelAsset(model.id).fluxvlaSpec.modelClass, null);
});

test("a single GPU slot protects warmups and active jobs, then evicts the idle resident", async (t) => {
  const root = await temp(t);
  await createServingFiles(root);
  const model = { id: "A", checkpointPath: join(root, "a") };
  const next = { id: "B", checkpointPath: join(root, "b") };
  await writeFile(model.checkpointPath, "");
  await writeFile(next.checkpointPath, "");
  const jobs = [], children = [];
  const probing = new EventEmitter();
  let resume;
  const gate = new Promise((done) => { resume = done; });
  const manager = new FluxvlaServingManager({ dataRoot: root, store: { snapshot: () => ({ jobs }) },
    env: { HTSTATION_FLUXVLA_ROOT: root, HTSTATION_FLUXVLA_SERVE_MODE: "remote_tcp", HTSTATION_FLUXVLA_MAX_INSTANCES: "1" },
    probeImpl: async () => { probing.emit("started"); await gate; return { status: "ready" }; },
    spawnImpl: () => { const child = childProcess(); children.push(child); return child; },
  });
  t.after(() => manager.shutdown());
  const busy = { status: 409, code: "GPU_CAPACITY_EXHAUSTED" };
  const started = once(probing, "started");
  let release;
  const retainUntil = new Promise((done) => { release = done; });
  const warming = manager.ensureServing(model, { retainUntil });
  await started;
  try {
    await assert.rejects(manager.ensureServing(next), busy);
  } finally {
    resume();
  }
  await warming;
  await assert.rejects(manager.ensureServing(next), busy);
  jobs.push({ kind: "model.deployment", status: "running", spec: { modelId: model.id } });
  release();
  await assert.rejects(manager.ensureServing(next), busy);
  assert.deepEqual(children[0].signals, []);
  jobs[0].status = "completed";
  await manager.ensureServing(next);
  assert.equal(children.length, 2);
  assert.deepEqual(children[0].signals, ["SIGTERM"]);
  assert.deepEqual(children[1].signals, []);
});

test("policy readiness timeout includes the last 20 non-empty server output lines", async (t) => {
  const root = await temp(t);
  await createServingFiles(root);
  const manager = new FluxvlaServingManager({ dataRoot: root, env: { HTSTATION_FLUXVLA_ROOT: root }, timeoutMs: 20,
    probeImpl: async () => ({ status: "loading" }),
    spawnImpl: (_, __, { stdio, env }) => {
      assert.deepEqual(stdio, ["ignore", "pipe", "pipe"]);
      assert.equal(env.PYTHONUNBUFFERED, "1");
      const child = childProcess();
      child.stderr = new PassThrough();
      child.stdout = new PassThrough();
      setImmediate(() => {
        for (let i = 1; i <= 21; i++) child.stdout.write(`loading ${i}\n`);
        child.stderr.end("\nmodel configuration missing");
        child.stdout.end();
      });
      return child;
    },
  });
  t.after(() => manager.shutdown());
  await assert.rejects(manager.ensureServing({ id: "A", checkpointPath: root }, { serveMode: "remote_tcp" }), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.code, "POLICY_NOT_READY");
    assert.deepEqual(error.message.split("\n").slice(1), [...Array.from({ length: 19 }, (_, i) => `loading ${i + 3}`), "model configuration missing"]);
    return true;
  });
});

for (const serveMode of ["local_ipc", "remote_tcp", "external_tcp"]) {
  test(`${serveMode}: readiness, piped instruction ACK, SIGINT grace and cleanup`, { timeout: 5000 }, async (t) => {
    const root = await temp(t);
    await mkdir(join(root, "deploy/panthera"), { recursive: true });
    const profileDir = join(root, "工位 Profiles");
    await mkdir(profileDir);
    const profile = join(profileDir, "custom.yml");
    await writeFile(profile, "session: {instruction: test}");
    const local = serveMode === "local_ipc";
    const checkpointPath = join(root, "model");
    if (local) await writeFile(checkpointPath, "");
    const job = { id: "DEP-MOCK", spec: { ...spec, checkpointPath, serveMode, policyEndpoint: local ? "ipc:///tmp/ready/policy.sock" : "tcp://gpu:15550",
      fluxvlaSpec: { profile: "工位 Profiles/custom.yml", multiTurn: true, dryRun: true, returnToZeroOnExit: serveMode !== "external_tcp" } } };
    const events = [], children = [], writes = [], grace = [];
    let ready = false;
    await runFluxvlaDeploymentJob({ job, config: { fluxvlaRoot: root, dataDir: root, lerobotControlPollIntervalMs: 2 },
      report: async (_, event) => { events.push(event); },
      probePolicy: async ({ endpoint }) => {
        assert.equal(endpoint, job.spec.policyEndpoint);
        assert.equal(children.length, 0);
        ready = true;
        return { status: "ready", model: "LingBotVLAInference", checkpoint: checkpointPath };
      },
      spawnImpl: (_, args, { env }) => {
        assert.equal(args[args.indexOf("--config") + 1], profile);
        const child = childProcess();
        children.push(child);
        if (args.includes("deploy.panthera.runner")) {
          assert.equal(ready, true);
          if (local) assert.ok(args.includes("policy.model=LingBotVLAInference"));
          assert.equal(env.FLUXVLA_INTERACTIVE, "1");
          assert.ok(args.includes("recorder.log_root=" + join(root, "deployments", job.id)));
          child.stdin.on("data", (chunk) => writes.push(String(chunk)));
        }
        return child;
      },
      getControls: async (_, after) => {
        if (!events.some((event) => event.status === "running")) return [];
        if (after < 2) return [{ sequence: after + 1, command: "update_task", task: "turn" + (after + 1) }];
        return [{ sequence: 3, command: "stop_deployment" }];
      },
      scheduleEscalation: (callback, ms) => { grace.push(ms); return setTimeout(callback, ms); },
    });
    assert.deepEqual(writes, ["turn1\n", "turn2\n"]);
    assert.deepEqual(grace, [serveMode === "external_tcp" ? 10000 : 55000]);
    assert.deepEqual(events.filter((e) => e.controlAckSequence).map((e) => e.controlAckSequence), [1, 2, 3]);
    assert.deepEqual(children.at(-1).signals, ["SIGINT"]);
    assert.equal(events.at(-1).status, "cancelled");
    assert.equal(children.length, 1);
  });
}

test("an explicit station service request starts one serve, survives rollouts and cleans up on shutdown", async (t) => {
  const root = await temp(t);
  await createServingFiles(root);
  const checkpointPath = join(root, "model");
  await writeFile(checkpointPath, "");
  const children = [];
  let endpoint;
  const request = { id: "REQ", fluxvlaSpec: {}, checkpointPath };
  const service = new StationModelService({ fluxvlaRoot: root }, {
    spawnImpl: (_, args) => {
      assert.ok(args.includes("deploy.panthera.serve"));
      const child = childProcess();
      children.push(child);
      return child;
    },
    waitReady: async (options) => {
      endpoint = options.endpoint;
      await writeFile(endpoint.slice(6), "");
      return { status: "ready", model: "PI05" };
    },
  });
  t.after(() => service.shutdown());
  service.apply(request);
  service.apply(request);
  for (let i = 0; i < 100 && service.status.state === "loading"; i++) await new Promise((done) => setTimeout(done, 5));
  assert.equal(service.status.state, "ready");
  for (let i = 0; i < 2; i++) {
    const events = [];
    await runFluxvlaDeploymentJob({ job: { id: "DEP-" + i, spec: { ...spec, checkpointPath, fluxvlaSpec: {}, policyEndpoint: endpoint } },
      config: { fluxvlaRoot: root, dataDir: root },
      report: async (_, event) => events.push(event),
      probePolicy: async () => ({ status: "ready", model: "PI05", checkpoint: checkpointPath }),
      spawnImpl: (_, args) => {
        assert.ok(args.includes("deploy.panthera.runner"));
        const child = childProcess();
        setImmediate(() => child.emit("close", 0));
        return child;
      },
    });
    assert.equal(events.at(-1).status, "completed");
    assert.deepEqual(children[0].signals, []);
    service.apply(request);
  }
  assert.equal(children.length, 1);
  await service.shutdown();
  await assert.rejects(access(endpoint.slice(6)), { code: "ENOENT" });
  assert.deepEqual(children[0].signals, ["SIGTERM"]);
});

test("old IPC jobs without an endpoint and stale or mismatched services never launch a runner", async (t) => {
  const root = await temp(t);
  await createServingFiles(root);
  for (const policyEndpoint of [null, "ipc:///tmp/old/policy.sock"]) {
    const events = [];
    await runFluxvlaDeploymentJob({ job: { id: "DEP", spec: { ...spec, serveMode: "local_ipc", policyEndpoint } },
      config: { fluxvlaRoot: root, dataDir: root }, probePolicy: async () => ({ status: "ready", checkpoint: "/other" }),
      spawnImpl: () => assert.fail("unexpected spawn"), report: async (_, event) => events.push(event) });
    assert.equal(events.at(-1).status, "failed");
    assert.match(events.at(-1).message, /请先启动|不匹配/);
  }
});

test("profile discovery handles linked checkpoint directories and scopes typed overrides", async (t) => {
  const root = await temp(t);
  await createServingFiles(root);
  const models = join(root, "weights");
  await mkdir(models);
  await symlink(models, join(root, "checkpoints"));
  await symlink(root, join(models, "cycle"));
  await writeFile(join(models, "profile.yml"), "robot: {control_mode: mit_all}\nsession: {max_steps: 40}\ncameras: {head_hue: 11}");
  await writeFile(join(models, "weights.yaml"), "metadata: {}");
  const cache = new Map();
  const rows = await listFluxvlaProfiles(root, cache);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].controlMode, "mit_all");
  const { sections } = await readFullDeploymentProfile(root, rows[0], cache);
  assert.equal(sections.cameras.power_line_frequency, null);
  assert.equal(sections.cameras.head_hue, 11);
  assert.equal(sections.cameras.wrist_hue, null);
  assert.equal(sections.session.max_steps, 40);
  for (const invalid of [{ "robot.control_mode": "mit" }, { "cameras.power_line_frequency": 50 }, { "robot.control_hz": 24 },
    { "cameras.head_hue": 181 }, { "cameras.wrist_hue": -181 }, { "cameras.head_hue": 0.1 },
    { "policy.norm_type": "foo\n" }, { "robot.simulated": true }, { "session.max_steps": "2" }]) {
    assert.throws(() => normalizeFluxvlaConfigOverrides(invalid), { code: "INVALID_FLUXVLA_SPEC" });
  }
  const fx = { configOverrides: { "policy.param_dtype": "fp32", "cameras.head_gain": null, "robot.control_mode": "mit_all",
    "cameras.head_hue": 11, "cameras.wrist_hue": 0 } };
  const serve = buildFluxvlaServeArgs({ ...spec, fluxvlaSpec: fx });
  const args = buildFluxvlaRunnerArgs({ job: { spec }, config: {}, fluxvlaSpec: fx, controlSocket: "/tmp/test-fx.sock" });
  assert.ok(serve.includes("policy.param_dtype=fp32") && !serve.includes("robot.control_mode=mit_all"));
  assert.ok(!serve.some((arg) => arg.startsWith("cameras.")));
  assert.ok(args.includes("cameras.head_hue=11") && args.includes("cameras.wrist_hue=0"));
  assert.ok(args.includes("cameras.head_gain=null") && args.includes("robot.control_mode=mit_all") && !args.includes("policy.param_dtype=fp32"));
  assert.equal(args[args.indexOf("--control-socket") + 1], "/tmp/test-fx.sock");
});

test("部署连接失败时终态保留 Python 异常的最后一行", async (t) => {
  const root = await temp(t);
  await createServingFiles(root);
  const events = [];
  await runFluxvlaDeploymentJob({
    job: { id: "DEP-FAILED", spec: { ...spec, policyEndpoint: "tcp://mock:15550", fluxvlaSpec: { cockpitSession: true } } },
    config: { fluxvlaRoot: root, dataDir: root },
    report: async (_, event) => events.push(event),
    probePolicy: async () => ({ status: "ready", checkpoint: spec.checkpointPath }),
    spawnImpl: () => {
      const child = childProcess();
      child.stderr = new PassThrough();
      setImmediate(() => {
        child.stderr.end("Traceback (most recent call last):\nRuntimeError: Device busy\n\n");
        child.emit("close", 1);
      });
      return child;
    },
  });
  assert.equal(events.at(-1).status, "failed");
  assert.match(events.at(-1).message, /RuntimeError: Device busy/);
});

test("cockpit runner streams outside the API event queue, forwards sequenced controls and removes its socket", async (t) => {
  const root = await temp(t);
  await createServingFiles(root);
  const job = { id: "DEP-COCKPIT", spec: { ...spec, policyEndpoint: "tcp://mock:15550", fluxvlaSpec: { cockpitSession: true } } };
  const events = [], commands = [], previews = [], clears = [];
  let socketPath;
  await runFluxvlaDeploymentJob({ job, config: { fluxvlaRoot: root, dataDir: root, lerobotControlPollIntervalMs: 2 },
    report: async (_, e) => events.push(e), publishPreview: (id, m) => previews.push([id, m]), clearPreview: id => clears.push(id),
    probePolicy: async () => ({ status: "ready", model: "PI05", checkpoint: spec.checkpointPath }),
    spawnImpl: (_, args) => {
      const child = childProcess();
      socketPath = args[args.indexOf("--control-socket") + 1];
      const peer = connect(socketPath);
      const send = m => peer.write(JSON.stringify(m) + "\n");
      peer.on("connect", () => {
        send({ type: "phase", phase: "standby", episodeIndex: 0, task: "任務" });
        send({ type: "preview", joints: { "joint1.pos": .1 } });
      });
      createInterface({ input: peer }).on("line", line => {
        const m = JSON.parse(line);
        commands.push(m.command);
        send({ type: "control_ack", sequence: m.sequence, ok: true });
        if (m.command === "start_episode") send({ type: "phase", phase: "running", episodeIndex: 1, task: m.task });
        if (m.command === "end_episode") {
          send({ type: "episode_finished", episodeIndex: 1, steps: 5, parked: "home", emergency: false });
          send({ type: "phase", phase: "standby", episodeIndex: 1 });
        }
        if (m.command === "stop_session") peer.end();
      });
      peer.on("close", () => child.emit("close", 0));
      return child;
    },
    getControls: async (_, after) => {
      if (!events.some(e => e.phase === "standby")) return [];
      return [{ sequence: 1, command: "start_episode", task: "测试" }, { sequence: 2, command: "end_episode" },
        { sequence: 3, command: "stop_deployment" }].slice(after, after + 1);
    },
  });
  assert.deepEqual(commands, ["start_episode", "end_episode", "stop_session"]);
  assert.deepEqual(events.filter(e => e.controlAckSequence).map(e => e.controlAckSequence), [1, 2, 3]);
  assert.equal(events.find(e => e.type === "deployment.episode.finished").steps, 5);
  assert.equal(events.at(-1).status, "cancelled");
  assert.deepEqual(previews, [[job.id, { type: "preview", joints: { "joint1.pos": .1 } }]]);
  assert.deepEqual(clears, [job.id]);
  await assert.rejects(access(socketPath), { code: "ENOENT" });
});

test("standby job controls, episode summaries and station service stop survive heartbeats", async (t) => {
  const root = await temp(t);
  const app = await createHTStation({ dataRoot: root, databaseUrl: "" });
  t.after(() => app.close());
  const stationId = "ST-COCKPIT";
  const { agentToken } = await app.service.registerStation({ stationId, name: stationId, capabilities: ["fluxvla.deployment", "fluxvla.serving"] });
  const heartbeat = payload => app.service.heartbeat(stationId, payload, agentToken);
  await heartbeat({});
  const model = await app.modelAuditService.registerModel({ name: "Cockpit", executor: "fluxvla", checkpointPath: "/weights/test" });
  const body = { stationId, modelId: model.id, task: "移动", confirmMotion: true, serveMode: "local_ipc",
    fluxvlaSpec: { dryRun: true, cockpitSession: true, configOverrides: { "policy.param_dtype": "fp32" } } };
  const service = options => app.service.modelService(body, options);
  await service({ start: true });
  const req = (await heartbeat({})).modelServiceRequest;
  const startedAt = new Date().toISOString();
  await heartbeat({ modelService: { id: req.id, state: "ready", startedAt, logs: ["ready"], endpoint: "ipc:///tmp/test.sock" } });
  assert.deepEqual((await service()).logs, ["ready"]);
  assert.equal((await service()).startedAt, startedAt);
  const job = await app.service.createModelDeployment(body);
  assert.equal(job.spec.fluxvlaSpec.cockpitSession, true);
  assert.deepEqual(job.spec.fluxvlaSpec.configOverrides, body.fluxvlaSpec.configOverrides);
  await assert.rejects(service({ stop: true }), { code: "MODEL_SERVICE_IN_USE" });
  await app.service.acceptAgentJob(job.id, stationId);
  const send = event => app.service.reportAgentEvent(job.id, stationId, event);
  const command = (command, extra = {}) => app.service.queueLerobotControl(job.id, { command, ...extra });
  await assert.rejects(command("start_episode"), { code: "INVALID_DEPLOYMENT_PHASE" });
  await send({ type: "deployment.phase.updated", status: "running", phase: "standby" });
  await assert.rejects(command("start_episode", { task: "bad\n" }), { code: "INVALID_TASK" });
  const start = await command("start_episode", { task: "放下", maxSteps: 50, returnToZeroOnExit: false });
  await send({ type: "deployment.phase.updated", phase: "running", controlAckSequence: start.sequence });
  await command("end_episode");
  await send({ type: "deployment.phase.updated", phase: "homing" });
  const urgent = await command("emergency_hold");
  const summary = { type: "deployment.episode.finished", episodeIndex: 1, task: "放下", steps: 15, durationS: .5,
    parked: "hold", emergency: true, directory: "/test/episode1" };
  await send(summary);
  await send(summary);
  const standby = await send({ type: "deployment.phase.updated", phase: "standby", controlAckSequence: urgent.sequence });
  assert.equal(standby.progress.completed, 1);
  assert.equal(standby.runtime.episodes[0].parked, "hold");
  assert.equal(standby.runtime.pendingControl, null);
  await send({ status: "completed" });
  assert.equal((await service({ stop: true })).state, "stopping");
  const stop = (await heartbeat({})).modelServiceRequest;
  assert.equal(stop.action, "stop");
  await heartbeat({ modelService: { id: stop.id, state: "stopped" } });
  assert.equal((await service()).state, "stopped");
  assert.equal((await service({ start: true })).state, "loading");
});

test("remote_tcp reuses a matching terminal-started serving process for direct rollout", async (t) => {
  const root = await temp(t);
  await createServingFiles(root);
  const checkpointPath = join(root, "weights/fruit/model.safetensors");
  await mkdir(join(root, "weights/fruit"), { recursive: true });
  await writeFile(checkpointPath, "");
  let spawned = 0;
  const manager = new FluxvlaServingManager({
    dataRoot: root,
    env: {
      HTSTATION_FLUXVLA_ROOT: root,
      HTSTATION_FLUXVLA_SERVE_MODE: "remote_tcp",
      HTSTATION_FLUXVLA_DISCOVER_TERMINAL: "true",
    },
    probeImpl: async ({ endpoint }) => (
      endpoint === "tcp://127.0.0.1:5555"
        ? { status: "ready", checkpoint_dir: checkpointPath, model: "PI05FlowMatchingRTCInference" }
        : { status: "unavailable" }
    ),
    spawnImpl: () => { spawned++; return childProcess(); },
  });
  t.after(() => manager.shutdown());
  const model = { id: "MOD-TERM", checkpointPath, fluxvlaSpec: {} };
  const inspected = await manager.inspectServing(model, { serveMode: "remote_tcp" });
  assert.equal(inspected.state, "ready");
  assert.equal(inspected.endpoint, "tcp://127.0.0.1:5555");
  assert.equal(inspected.managed, false);
  const resolved = await manager.resolveServing(model, { serveMode: "remote_tcp", readyOnly: true });
  assert.equal(resolved.endpoint, "tcp://127.0.0.1:5555");
  assert.equal(resolved.modelClass, "PI05FlowMatchingRTCInference");
  assert.equal(spawned, 0);
  const stopped = await manager.stopServing(model, { serveMode: "remote_tcp" });
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.managed, false);
});

test("TCP 兼容旧模型和环境配置，优先复用明确指定的服务，不要求中心存在权重", async (t) => {
  const root = await temp(t);
  assert.deepEqual(FLUXVLA_SERVE_MODES, ["remote_tcp", "local_ipc"]);
  const fx = normalizeFluxvlaSpec({ serveMode: "external_tcp", externalEndpoint: "tcp://gpu:15550" });
  assert.equal(fx.serveMode, "remote_tcp");
  assert.equal(fx.endpoint, "tcp://gpu:15550");
  const model = { id: "outside", checkpointPath: "/mnt/bottle/epoch-20", fluxvlaSpec: fx };
  const calls = [];
  let status = { status: "loading" };
  const manager = new FluxvlaServingManager({ dataRoot: root,
    env: { HTSTATION_FLUXVLA_ROOT: root, HTSTATION_FLUXVLA_SERVE_MODE: "external_tcp", HTSTATION_FLUXVLA_EXTERNAL_ENDPOINT: "tcp://legacy:5555" },
    probeImpl: async ({ endpoint }) => {
      calls.push(endpoint);
      if (status instanceof Error) throw status;
      return status;
    }, spawnImpl: () => assert.fail("不应创建进程") });
  t.after(() => manager.shutdown());
  assert.equal((await manager.inspectServing(model)).state, "loading");
  await assert.rejects(manager.resolveServing(model, { readyOnly: true }), { code: "POLICY_LOADING" });
  status = { status: "ready", model: "PI05", checkpoint: "/other/bottle/epoch-20" };
  const result = await manager.inspectServing(model);
  assert.equal(result.managed, false);
  assert.equal(result.serveMode, "remote_tcp");
  assert.equal(await manager.ensureServing(model, { endpoint: "tcp://custom:9000" }), "tcp://custom:9000");
  assert.equal(await manager.ensureServing({ ...model, fluxvlaSpec: {} }), "tcp://legacy:5555");
  assert.deepEqual([...new Set(calls)], [fx.endpoint, "tcp://custom:9000", "tcp://legacy:5555"]);
  status = { ...status, checkpoint: "/other/wrong/epoch-20" };
  await assert.rejects(manager.ensureServing(model), { code: "EXTERNAL_MODEL_MISMATCH" });
  status = Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
  await assert.rejects(manager.ensureServing(model, { endpoint: "tcp://127.0.0.1:5555" }), /无法确认/);
  status = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  await assert.rejects(manager.ensureServing(model), /独立推理主机/);
  await assert.rejects(manager.ensureServing(model, { endpoint: "tcp://machine:65536" }), { code: "INVALID_TCP_ENDPOINT" });
  assert.equal((await manager.stopServing(model)).managed, false);
});

const loginForLogs = async (app) => {
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`;
  const login = await fetch(base + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "htstation-admin" }) });
  const headers = { Cookie: login.headers.get("set-cookie").split(";")[0], "Content-Type": "application/json" };
  return (path, body) => fetch(base + path, { headers, ...(body && { method: "POST", body: JSON.stringify(body) }) });
};

const readLogStream = async (request, path) => {
  const response = await request(path);
  assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return {
    async next() {
      while (!buffer.includes("\n\n")) {
        const { value, done } = await reader.read();
        assert.equal(done, false);
        buffer += value;
      }
      const end = buffer.indexOf("\n\n");
      const lines = JSON.parse(buffer.slice(6, end));
      buffer = buffer.slice(end + 2);
      return lines;
    },
    close: () => reader.cancel(),
  };
};

test("YAML 指定的中心 TCP 端口空闲时只启动一个进程，预热和就绪期间持续推送 Serve 日志", { timeout: 5000 }, async (t) => {
  const root = await temp(t);
  await createServingFiles(root);
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const endpoint = `tcp://127.0.0.1:${listener.address().port}`;
  await new Promise((resolve) => listener.close(resolve));
  await writeFile(join(root, "deploy/configs/openpi_panthera_15000_async.yaml"), `policy:\n  endpoint: ${endpoint}\n`);
  const child = childProcess();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let spawned = 0, finishWarmup;
  const gate = new Promise((done) => { finishWarmup = done; });
  const app = await createHTStation({ dataRoot: root, databaseUrl: "", fluxvlaOptions: {
    env: { HTSTATION_FLUXVLA_ROOT: root },
    probeImpl: async () => {
      if (!spawned) throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      await gate;
      return { status: "ready", model: "PI05", checkpoint: root };
    },
    spawnImpl: (_, args) => {
      assert.ok(args.includes(`policy.endpoint=${endpoint}`));
      spawned++;
      return child;
    },
  } });
  t.after(async () => { finishWarmup(); await app.close(); });
  const model = await app.modelAuditService.registerModel({ executor: "fluxvla", name: "bottle", checkpointPath: root });
  const body = { modelId: model.id, serveMode: "remote_tcp" };
  const request = await loginForLogs(app);
  const status = async () => (await (await request("/model-services/status", body)).json()).data;
  assert.equal((await status()).state, "stopped");
  assert.equal(spawned, 0);
  const start = async () => {
    const response = await request("/model-services/start", body);
    assert.equal(response.status, 202);
    return (await response.json()).data;
  };
  const [first, duplicate] = await Promise.all([start(), start()]);
  assert.ok(first.logId);
  assert.equal(first.logId, duplicate.logId);
  assert.equal(first.managed, true);
  const stream = await readLogStream(request, `/model-services/${first.logId}/logs`);
  try {
    assert.deepEqual(await stream.next(), []);
    assert.equal(spawned, 1);
    child.stdout.write("loading 1\nloading 2\n");
    assert.deepEqual(await stream.next(), ["loading 1", "loading 2"]);
    assert.equal((await status()).state, "loading");
    finishWarmup();
    await app.fluxvlaServing.ensureServing(model, body);
    const ready = await status();
    assert.equal(ready.state, "ready");
    assert.equal(ready.endpoint, endpoint);
    child.stderr.write("policy ready\n");
    assert.equal((await stream.next()).at(-1), "policy ready");
    const disconnected = await app.service.modelService({ ...body, endpoint: "tcp://other:5555" }, { stop: true });
    assert.equal(disconnected.managed, false);
    assert.deepEqual(child.signals, []);
    await app.service.modelService(body, { stop: true });
    assert.deepEqual(child.signals, ["SIGTERM"]);
  } finally {
    await stream.close();
  }
});

test("本机 Serve 心跳和 Runner 事件能在页面刷新前推送到各自的日志流", { timeout: 5000 }, async (t) => {
  const root = await temp(t);
  const app = await createHTStation({ dataRoot: root, databaseUrl: "" });
  t.after(() => app.close());
  const request = await loginForLogs(app);
  const stationId = "ST-LOG";
  const { agentToken } = await app.service.registerStation({ stationId, name: stationId, capabilities: ["fluxvla.serving", "fluxvla.deployment"] });
  const heartbeat = (payload) => app.service.heartbeat(stationId, payload, agentToken);
  await heartbeat({});
  const model = await app.modelAuditService.registerModel({ executor: "fluxvla", name: "test", checkpointPath: root });
  const body = { stationId, modelId: model.id, serveMode: "local_ipc", fluxvlaSpec: { dryRun: true } };
  const { logId } = await app.service.modelService(body, { start: true });
  const serve = await readLogStream(request, `/model-services/${logId}/logs`);
  try {
    assert.deepEqual(await serve.next(), []);
    await heartbeat({ modelService: { id: logId, state: "ready", endpoint: "ipc:///tmp/test.sock", logs: ["模型就绪"] } });
    assert.deepEqual(await serve.next(), ["模型就绪"]);
  } finally {
    await serve.close();
  }
  const job = await app.service.createModelDeployment({ ...body, task: "test", confirmMotion: true });
  const runner = await readLogStream(request, `/jobs/${job.id}/logs`);
  try {
    assert.match((await runner.next())[0], /等待工位/);
    await app.service.reportAgentEvent(job.id, stationId, { type: "deployment.log", message: "启动 Runner" });
    assert.equal((await runner.next()).at(-1), "启动 Runner");
  } finally {
    await runner.close();
  }
});

test("预热进程意外退出后仍能按原日志 ID 读取最后的异常", { timeout: 3000 }, async (t) => {
  const root = await temp(t);
  await createServingFiles(root);
  const model = { id: "warmup-failed", checkpointPath: root };
  const manager = new FluxvlaServingManager({ dataRoot: root, env: { HTSTATION_FLUXVLA_ROOT: root },
    probeImpl: async () => ({ status: "loading" }),
    spawnImpl: () => {
      const child = childProcess();
      child.stderr = new PassThrough();
      setImmediate(() => {
        child.stderr.end("RuntimeError: out of memory\n");
        child.emit("close", 1);
      });
      return child;
    },
  });
  t.after(() => manager.shutdown());
  const options = { serveMode: "remote_tcp", background: true };
  const { logId } = await manager.resolveServing(model, options);
  const [entry] = manager.instances.values();
  await assert.rejects(entry.ready, { code: "POLICY_NOT_READY" });
  const failed = await manager.inspectServing(model, options);
  assert.equal(failed.state, "failed");
  assert.match(failed.message, /退出.*1/);
  assert.equal(failed.logId, logId);
  assert.deepEqual(manager.logsFor(logId), ["RuntimeError: out of memory"]);
});

test("STEP 1 推理拓扑优先识别所选 YAML 的显式 TCP/IPC 端点", () => {
  const pillProfile = {
    relativePath: "checkpoints/pillbottle_sim70_real30_dagger/deploy_async_mit.yaml",
    tcpEndpoint: "tcp://127.0.0.1:5556",
    sections: { policy: { endpoint: "tcp://127.0.0.1:5556" } },
  };
  const legacyModel = {
    fluxvlaSpec: {
      profile: pillProfile.relativePath,
      serveMode: "local_ipc",
      endpoint: null,
    },
    deploymentProfile: pillProfile,
    servingDefaults: { serveMode: "remote_tcp", endpoint: null },
  };
  assert.deepEqual(
    resolveServingTarget({ model: legacyModel, profile: pillProfile, profilePath: pillProfile.relativePath }),
    { serveMode: "remote_tcp", endpoint: "tcp://127.0.0.1:5556" },
  );
  const ipcProfile = {
    relativePath: "deploy/configs/openpi_panthera_15000_async.yaml",
    tcpEndpoint: null,
    sections: { policy: { endpoint: "ipc:///tmp/panthera_pi05.sock" } },
  };
  assert.deepEqual(
    resolveServingTarget({ model: legacyModel, profile: ipcProfile, profilePath: ipcProfile.relativePath }),
    { serveMode: "local_ipc", endpoint: "" },
  );
  const fruitModel = {
    fluxvlaSpec: {
      profile: "deploy/configs/openpi_panthera_fruit_lora_async.yaml",
      serveMode: "remote_tcp",
      endpoint: "tcp://127.0.0.1:5555",
    },
  };
  assert.deepEqual(
    resolveServingTarget({
      model: fruitModel,
      profile: { tcpEndpoint: "tcp://127.0.0.1:5557", sections: { policy: { endpoint: "tcp://127.0.0.1:5557" } } },
      profilePath: "deploy/configs/openpi_panthera_fruit_v2_25000_async.yaml",
    }),
    { serveMode: "remote_tcp", endpoint: "tcp://127.0.0.1:5557" },
  );
  const unpinnedYaml = { tcpEndpoint: null, sections: { policy: { endpoint: "tcp://127.0.0.1:5555" } } };
  assert.deepEqual(
    resolveServingTarget({
      model: { fluxvlaSpec: { serveMode: "local_ipc" }, servingDefaults: { serveMode: "remote_tcp" } },
      profile: unpinnedYaml,
    }),
    { serveMode: "local_ipc", endpoint: "" },
  );
});

const yamlFixture = async (t) => {
  const root = await temp(t);
  const profile = "active.yaml";
  const file = join(root, profile);
  await writeFile(file, 'policy: {model: PI05, kernel_backend: fp8, endpoint: "tcp://new:5556"}\nsession: {seed: 99}\n');
  const cache = new Map();
  const model = { id: "mdl", name: "policy", checkpointPath: "/weights/fruit", storageMode: "external", status: "ready",
    executor: "fluxvla", fluxvlaSpec: { profile, modelClass: "old", endpoint: "tcp://old:5555", serveMode: "local_ipc",
      kernelBackend: "cublas", moeBackend: "torch", defaultInferenceMode: "sync", defaultRtcMethod: "none", defaultRtcUseVjp: true } };
  const station = { id: "ST-YAML", lastSeenAt: new Date().toISOString(), capabilities: ["fluxvla.deployment"],
    hardwareSummary: { checkedAt: new Date().toISOString() }, cameraRoleDefaults: spec.resolvedCameras,
    hardwareSnapshot: { devices: [camera("001"), camera("002"), { kind: "robot", role: "follower", ready: true }] } };
  const store = await new JsonStore(join(root, "fixture.json"), () => ({ modelAssets: [model], stations: [station], jobs: [], events: [] })).init();
  const service = new JobService({ store, dataRoot: root, fluxvlaServing: {
    defaultServeMode: "remote_tcp",
    getDeploymentProfile: ({ fluxvlaSpec }) => readFullDeploymentProfile(root, fluxvlaSpec, cache),
    resolveServing: async ({ fluxvlaSpec }) => ({ endpoint: fluxvlaSpec.endpoint || "tcp://default:5555", modelClass: "PI05" }),
  } });
  const deploy = (fluxvlaSpec) => service.createModelDeployment({ stationId: station.id, modelId: model.id,
    task: spec.task, duration: 10, fps: 15, confirmMotion: true, device: "cuda:1", fluxvlaSpec });
  return { service, evals: new EvalService({ store, dataRoot: root }), deploy, file, root, profile, cache };
};

test("切换 YAML 不继承旧注册的服务地址、拓扑、内核和轨迹配置", async (t) => {
  const { root, deploy } = await yamlFixture(t);
  await writeFile(join(root, "next.yml"), "policy: {kernel_backend: nvfp4}\n");
  const { spec } = await deploy({ profile: "next.yml" });
  assert.equal(spec.serveMode, "remote_tcp");
  assert.equal(spec.policyEndpoint, "tcp://default:5555");
  for (const key of ["endpoint", "kernelBackend", "moeBackend", "defaultInferenceMode", "defaultRtcMethod", "defaultRtcUseVjp"]) {
    assert.equal(spec.fluxvlaSpec[key], null, key);
  }
  assert.equal(spec.effectiveConfig.sections.policy.kernel_backend, "nvfp4");
  assert.equal(spec.effectiveConfig.checkpointPath, "/weights/fruit");
});

test("部署冻结实际生效配置，磁盘修改和后续读取不会改写历史快照", async (t) => {
  const { root, file, profile, service, deploy, cache } = await yamlFixture(t);
  const source = await readFullDeploymentProfile(root, { profile }, cache);
  const configOverrides = { "policy.kernel_backend": "mxfp8", "session.max_steps": 82, "cameras.head_hue": null };
  const job = await deploy({ profile, inferenceMode: "async", rtcMethod: "prefix", rtcUseVjp: false, returnToZeroOnExit: false, configOverrides });
  const frozen = job.spec.effectiveConfig;
  assert.equal(frozen.capturedAt, job.createdAt);
  assert.equal(frozen.profilePath, profile);
  assert.equal(frozen.profileSha256, source.sha256);
  assert.equal(frozen.device, "cuda:1");
  assert.deepEqual(frozen.configOverrides, configOverrides);
  assert.equal(job.spec.fluxvlaSpec.kernelBackend, null);
  assert.equal(source.sections.policy.kernel_backend, "fp8");
  const { policy, robot, session, cameras, trajectory, dagger } = frozen.sections;
  assert.equal(policy.kernel_backend, "mxfp8");
  assert.equal(policy.model, "PI05");
  assert.equal(policy.checkpoint, "/weights/fruit");
  assert.equal(policy.endpoint, "tcp://new:5556");
  assert.deepEqual([robot.control_hz, robot.return_to_zero_on_exit, dagger.enabled], [15, false, false]);
  assert.deepEqual([session.instruction, session.max_steps, session.seed], [spec.task, 82, 99]);
  assert.deepEqual([cameras.head_serial, cameras.wrist_serial], ["001", "002"]);
  assert.deepEqual([trajectory.inference_mode, trajectory.rtc_method, trajectory.rtc_use_vjp], ["async", "prefix", false]);
  await writeFile(file, "session: {seed: 100}\n");
  assert.notEqual((await readFullDeploymentProfile(root, { profile }, cache)).sha256, frozen.profileSha256);
  assert.deepEqual(service.getJob(job.id).spec.effectiveConfig, frozen);
});

test("关联评测在 report.json 保存部署快照，在索引记录 YAML 路径和哈希", async (t) => {
  const { deploy, evals, file } = await yamlFixture(t);
  const job = await deploy({});
  await writeFile(file, "session: {seed: 101}\n");
  const parameters = { deploymentJobId: job.id };
  const record = await evals.createEvalRun({ modelId: job.spec.modelId, parameters });
  const { effectiveConfig } = job.spec;
  assert.deepEqual(record.parameters, { ...parameters, profilePath: effectiveConfig.profilePath, profileSha256: effectiveConfig.profileSha256 });
  assert.deepEqual((await evals.getEvalRun(record.id)).detail.effectiveConfig, effectiveConfig);
  const standalone = await evals.createEvalRun({ modelId: job.spec.modelId });
  assert.deepEqual(standalone.parameters, {});
  assert.equal(Object.hasOwn((await evals.getEvalRun(standalone.id)).detail, "effectiveConfig"), false);
});

test("STEP 0 CLI 和 STEP 1 优先使用 YAML 显式值，只预览有效覆盖", () => {
  const profile = { relativePath: "active.yaml", yamlEndpoint: "tcp://new:5556", explicitPolicyKeys: ["model", "kernel_backend", "moe_backend", "endpoint"] };
  const model = { deploymentProfile: profile, checkpointPath: "/weights/pinned", fluxvlaSpec: { profile: profile.relativePath,
    endpoint: "tcp://old:5555", kernelBackend: "fp8", modelClass: "stale", moeBackend: "torch" } };
  const preview = (path, configOverrides = {}) => cliPreview({ cameraMapping: {}, fluxvlaSpec: { profile: path, configOverrides } }, model, profile.yamlEndpoint);
  assert.deepEqual(resolveServingTarget({ model, profile, profilePath: profile.relativePath }), { serveMode: "remote_tcp", endpoint: profile.yamlEndpoint });
  assert.deepEqual(resolveServingTarget({ model, profile: { yamlEndpoint: "ipc:///tmp/policy" } }), { serveMode: "local_ipc", endpoint: "" });
  const cli = preview(profile.relativePath);
  assert.doesNotMatch(cli, /policy\.(model|kernel_backend|moe_backend)=/);
  assert.match(cli, /policy.checkpoint=\/weights\/pinned/);
  assert.match(cli, /policy.endpoint=tcp:\/\/new:5556/);
  assert.match(preview(profile.relativePath, { "policy.kernel_backend": "cublas" }), /policy.kernel_backend=cublas/);
  profile.explicitPolicyKeys = [];
  assert.match(preview(profile.relativePath), /policy.kernel_backend=fp8/);
  assert.doesNotMatch(preview("another.yaml"), /policy\.(model|kernel_backend|moe_backend)=/);
});
