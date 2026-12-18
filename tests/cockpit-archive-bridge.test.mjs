import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createHTStation } from "../apps/api/src/server.mjs";
import {
  buildFluxvlaRunnerArgs,
  resolveFluxvlaLogRoot,
  runFluxvlaDeploymentJob,
} from "../apps/station-agent/src/fluxvla-deployment-runner.mjs";
import { state } from "../apps/web/src/state.js";
import {
  buildCockpitArchivePayload,
  deriveCockpitArchiveSourceDir,
  renderEvalDaggerPage,
} from "../apps/web/src/views/eval-dagger.js";

const temp = async (t) => {
  const root = await mkdtemp(join(tmpdir(), "htstation-cockpit-bridge-"));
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

const createFluxvlaRoot = async (root) => {
  await mkdir(join(root, "deploy/panthera"), { recursive: true });
  await mkdir(join(root, "deploy/configs"), { recursive: true });
  await writeFile(join(root, "deploy/configs/openpi_panthera_15000_async.yaml"), "");
};

const baseSpec = {
  task: "Pick up the apple and place it on the white plate.",
  duration: 10,
  fps: 30,
  checkpointPath: "/weights/fruit/model",
  resolvedCameras: { head: "001", wrist: "002" },
  motionAuthorized: true,
};

test("resolveFluxvlaLogRoot honors configOverrides, YAML profile recorder.log_root, and station deployment dirs", () => {
  const fluxvlaRoot = "/opt/Panthera-HT_FluxVLA";
  const dataDir = "/var/lib/htstation-agent";

  assert.equal(
    resolveFluxvlaLogRoot({
      job: {
        id: "DEP-01",
        spec: {
          fluxvlaSpec: {
            configOverrides: { "recorder.log_root": "${ROOT}/deploy/runs/custom-batch" },
          },
        },
      },
      config: { fluxvlaRoot, dataDir },
    }),
    resolve(fluxvlaRoot, "deploy/runs/custom-batch"),
  );

  assert.equal(
    resolveFluxvlaLogRoot({
      job: {
        id: "DEP-02",
        spec: {
          effectiveConfig: {
            sections: { recorder: { log_root: "/mnt/eval-logs/session-a" } },
          },
        },
      },
      config: { fluxvlaRoot, dataDir },
    }),
    "/mnt/eval-logs/session-a",
  );

  assert.equal(
    resolveFluxvlaLogRoot({
      job: {
        id: "DEP-03",
        spec: {
          effectiveConfig: {
            sections: { recorder: { log_root: "${ROOT}/deploy/runs" } },
          },
        },
      },
      config: { fluxvlaRoot, dataDir },
    }),
    resolve(dataDir, "deployments", "DEP-03"),
  );

  assert.equal(
    resolveFluxvlaLogRoot({
      job: {
        id: "DEP-04",
        spec: {
          effectiveConfig: {
            sections: { recorder: { log_root: "${ROOT}/deploy/runs" } },
          },
        },
      },
      config: { fluxvlaRoot },
    }),
    resolve(fluxvlaRoot, "deploy/runs", "DEP-04"),
  );

  const overrideArgs = buildFluxvlaRunnerArgs({
    job: {
      spec: {
        ...baseSpec,
        fluxvlaSpec: {
          configOverrides: { "recorder.log_root": "/mnt/eval-logs/direct" },
        },
      },
    },
    config: {},
    policyEndpoint: "tcp://127.0.0.1:5555",
  });
  assert.ok(overrideArgs.includes("recorder.log_root=/mnt/eval-logs/direct"));
});

test("runFluxvlaDeploymentJob reports logRoot and runDir metadata across reportEvent and onProgress", async (t) => {
  const root = await temp(t);
  await createFluxvlaRoot(root);
  const customProfile = "deploy/configs/custom_recorder.yaml";
  const customLogDir = join(root, "custom_runs", "session_alpha");
  await writeFile(
    join(root, customProfile),
    `recorder:\n  log_root: "${customLogDir}"\n`,
  );

  const job = {
    id: "DEP-BRIDGE-1",
    spec: {
      ...baseSpec,
      policyEndpoint: "tcp://mock:15550",
      fluxvlaSpec: {
        cockpitSession: true,
        profile: customProfile,
      },
    },
  };

  const reported = [];
  const progressed = [];
  const episodeSubfolder = join(customLogDir, "20261218_batch", "rollout_001");

  await runFluxvlaDeploymentJob({
    job,
    config: { fluxvlaRoot: root, dataDir: root, lerobotControlPollIntervalMs: 2 },
    reportEvent: async (_jobId, event) => {
      reported.push(event);
    },
    onProgress: async (event) => {
      progressed.push(event);
    },
    probePolicy: async () => ({ status: "ready", model: "PI05", checkpoint: baseSpec.checkpointPath }),
    spawnImpl: (_python, args) => {
      assert.ok(args.includes(`recorder.log_root=${customLogDir}`));
      const child = childProcess();
      const socketPath = args[args.indexOf("--control-socket") + 1];
      const peer = connect(socketPath);
      const send = (msg) => peer.write(JSON.stringify(msg) + "\n");
      peer.on("connect", () => {
        send({ type: "phase", phase: "standby", episodeIndex: 0, task: baseSpec.task });
      });
      createInterface({ input: peer }).on("line", (line) => {
        const msg = JSON.parse(line);
        send({ type: "control_ack", sequence: msg.sequence, ok: true });
        if (msg.command === "start_episode") {
          send({ type: "phase", phase: "running", episodeIndex: 1, task: msg.task });
        }
        if (msg.command === "end_episode") {
          send({
            type: "episode_finished",
            episodeIndex: 1,
            steps: 42,
            durationS: 1.4,
            parked: "home",
            emergency: false,
            directory: episodeSubfolder,
          });
          send({ type: "phase", phase: "standby", episodeIndex: 1 });
        }
        if (msg.command === "stop_session") peer.end();
      });
      peer.on("close", () => child.emit("close", 0));
      return child;
    },
    getControls: async (_jobId, after) => {
      if (!reported.some((e) => e.phase === "standby")) return [];
      return [
        { sequence: 1, command: "start_episode", task: "抓起苹果放入白盘" },
        { sequence: 2, command: "end_episode" },
        { sequence: 3, command: "stop_deployment" },
      ].slice(after, after + 1);
    },
  });

  assert.equal(reported.length, progressed.length);
  for (const event of reported.filter((e) => e.runtime)) {
    assert.equal(event.runtime.logRoot, customLogDir);
  }
  const epFinished = reported.find((e) => e.type === "deployment.episode.finished");
  assert.ok(epFinished);
  assert.equal(epFinished.runtime.logRoot, customLogDir);
  assert.equal(epFinished.runtime.runDir, join(customLogDir, "20261218_batch"));
  assert.equal(reported.at(-1).runtime.logRoot, customLogDir);
  assert.equal(reported.at(-1).runtime.runDir, join(customLogDir, "20261218_batch"));
});

test("JobService persists runtime.logRoot from FluxVLA deployment events for Cockpit -> Track C archiving", async (t) => {
  const root = await temp(t);
  const app = await createHTStation({ dataRoot: root, databaseUrl: "" });
  t.after(() => app.close());

  const stationId = "ST-BRIDGE";
  const { agentToken } = await app.service.registerStation({
    stationId,
    name: stationId,
    capabilities: ["fluxvla.deployment", "fluxvla.serving"],
  });
  await app.service.heartbeat(stationId, {}, agentToken);
  const model = await app.modelAuditService.registerModel({
    name: "pi05-fruit",
    executor: "fluxvla",
    checkpointPath: "/weights/pi05-fruit",
  });
  const body = {
    stationId,
    modelId: model.id,
    task: "移动苹果",
    confirmMotion: true,
    serveMode: "local_ipc",
    fluxvlaSpec: { dryRun: true, cockpitSession: true },
  };
  await app.service.modelService(body, { start: true });
  const req = (await app.service.heartbeat(stationId, {}, agentToken)).modelServiceRequest;
  await app.service.heartbeat(
    stationId,
    { modelService: { id: req.id, state: "ready", endpoint: "ipc:///tmp/bridge.sock" } },
    agentToken,
  );
  const job = await app.service.createModelDeployment(body);
  await app.service.acceptAgentJob(job.id, stationId);
  const logRoot = join(root, "deployments", job.id);
  await app.service.reportAgentEvent(job.id, stationId, {
    type: "deployment.phase.updated",
    status: "running",
    phase: "standby",
    runtime: { phase: "standby", logRoot, runDir: logRoot },
  });
  const updated = app.service.getJob(job.id);
  assert.equal(updated.runtime.logRoot, logRoot);
  assert.equal(updated.runtime.runDir, logRoot);
});

test("Cockpit -> Track C bridge helpers and mode tabs derive sourceDir, payload, and active aria-selected state", () => {
  assert.equal(
    deriveCockpitArchiveSourceDir({
      job: {
        runtime: { logRoot: "/data/deployments/DEP-99" },
        spec: { effectiveConfig: { sections: { recorder: { log_root: "/fallback/profile" } } } },
      },
      values: { "recorder.log_root": "/fallback/values" },
    }),
    "/data/deployments/DEP-99",
  );

  assert.equal(
    deriveCockpitArchiveSourceDir({
      job: {
        runtime: {},
        spec: { effectiveConfig: { sections: { recorder: { log_root: "/from/effective-config" } } } },
      },
      values: { "recorder.log_root": "/fallback/values" },
    }),
    "/from/effective-config",
  );

  assert.equal(
    deriveCockpitArchiveSourceDir({
      job: null,
      values: { "recorder.log_root": "/from/values" },
    }),
    "/from/values",
  );

  assert.deepEqual(
    buildCockpitArchivePayload({
      sourceDir: " /data/deployments/DEP-99 ",
      job: { id: "DEP-99", stationId: "ST-01", spec: { modelId: "MDL-1" } },
      model: { id: "MDL-1", name: "pi05-25k" },
      station: { id: "ST-02" },
    }),
    {
      sourceDir: "/data/deployments/DEP-99",
      modelId: "MDL-1",
      deploymentJobId: "DEP-99",
      stationId: "ST-01",
      mode: "auto",
      name: "pi05-25k · 执行舱实测复盘",
    },
  );

  const prevTab = state.evalCockpitTab;
  const prevDetail = state.evalDetailId;
  try {
    state.evalDetailId = "";
    state.evalCockpitTab = "live";
    const liveHtml = renderEvalDaggerPage();
    assert.match(liveHtml, /id="fx-live-tab"[^>]*class="active"[^>]*aria-selected="true"/);
    assert.match(liveHtml, /id="fx-history-tab"[^>]*class=""[^>]*aria-selected="false"/);
    assert.match(liveHtml, /id="fx-archive-eval"[^>]*>生成 6 帧复盘报告<\/button>/);

    state.evalCockpitTab = "history";
    const historyHtml = renderEvalDaggerPage();
    assert.match(historyHtml, /id="fx-live-tab"[^>]*class=""[^>]*aria-selected="false"/);
    assert.match(historyHtml, /id="fx-history-tab"[^>]*class="active"[^>]*aria-selected="true"/);
  } finally {
    state.evalCockpitTab = prevTab;
    state.evalDetailId = prevDetail;
  }
});

test("styles.css defines unified cockpit tab active highlight, fluxvla-reg-fold, and Phase 2 base rules while keeping fx-cockpit intact", async () => {
  const css = await readFile(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.fx-cockpit\s*\{\s*color:var\(--text-primary\);/);
  assert.match(css, /\.fx-cockpit \.page-heading nav button\[aria-selected="true"\]/);
  assert.match(css, /\.fx-cockpit \.page-heading nav button\.active/);
  assert.match(css, /\.fluxvla-reg-fold\s*\{/);
  assert.match(css, /\.rollout-player-modal\s*\{/);
  assert.match(css, /\.ood-envelope-track\s*\{/);
});

