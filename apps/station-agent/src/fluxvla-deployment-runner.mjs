import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parse as parseYaml } from "yaml";
import { fluxvlaProfile, normalizeFluxvlaConfigOverrides, RUNNER_OVERRIDE_KEYS } from "../../../packages/contracts/src/index.mjs";
import { locateFluxvlaProfile } from "../../../packages/fluxvla/profile-path.mjs";
import { sameCheckpoint, sameLocalCheckpoint, probeFluxvlaStatus, trackChild } from "../../../packages/fluxvla/process.mjs";

export { waitForFluxvlaPolicyReady } from "../../../packages/fluxvla/process.mjs";

const DEFAULT_PROFILE_LOG_ROOT = "${ROOT}/deploy/runs";

const expandFluxvlaPath = (rawPath, fluxvlaRoot) => {
  if (typeof rawPath !== "string") return "";
  let text = rawPath.trim();
  if (!text) return "";
  if (fluxvlaRoot && text.includes("${ROOT}")) {
    text = text.replaceAll("${ROOT}", fluxvlaRoot);
  }
  return text.includes("${") ? "" : text;
};

export const resolveFluxvlaLogRoot = ({ job, config = {}, profileLogRoot = null } = {}) => {
  const jobId = String(job?.id || "deployment");
  const spec = job?.spec || {};
  const fx = spec.fluxvlaSpec || {};
  const baseRoot = config.fluxvlaRoot || config.dataDir || config.agentDataRoot || process.cwd();

  const overrideRaw =
    fx.configOverrides?.["recorder.log_root"] ??
    spec.effectiveConfig?.configOverrides?.["recorder.log_root"];
  const overrideExpanded = expandFluxvlaPath(overrideRaw, config.fluxvlaRoot);
  if (overrideExpanded) return resolve(baseRoot, overrideExpanded);

  const configuredRaw = profileLogRoot ?? spec.effectiveConfig?.sections?.recorder?.log_root;
  if (typeof configuredRaw === "string" && configuredRaw.trim() && configuredRaw.trim() !== DEFAULT_PROFILE_LOG_ROOT) {
    const configuredExpanded = expandFluxvlaPath(configuredRaw, config.fluxvlaRoot);
    if (configuredExpanded) return resolve(baseRoot, configuredExpanded);
  }

  if (config.dataDir || config.agentDataRoot) {
    return resolve(config.dataDir || config.agentDataRoot, "deployments", jobId);
  }

  if (typeof configuredRaw === "string" && configuredRaw.trim() === DEFAULT_PROFILE_LOG_ROOT && config.fluxvlaRoot) {
    return resolve(config.fluxvlaRoot, "deploy/runs", jobId);
  }

  return resolve(tmpdir(), "deployments", jobId);
};

export const buildFluxvlaRunnerArgs = ({ job, config = {}, policyEndpoint, logRoot, fluxvlaSpec, controlSocket = null }) => {
  const spec = job.spec;
  const fx = fluxvlaSpec || spec.fluxvlaSpec || {};
  const mode = fx.dryRun ? "dry-run" : fx.mode === "dagger" ? "dagger" : "rollout";
  const rawOverrides = fx.configOverrides && typeof fx.configOverrides === "object" && !Array.isArray(fx.configOverrides)
    ? fx.configOverrides
    : null;
  let customLogRoot;
  let sanitizedOverrides = fx.configOverrides;
  if (rawOverrides && Object.hasOwn(rawOverrides, "recorder.log_root")) {
    const { "recorder.log_root": recorderLogRoot, ...rest } = rawOverrides;
    if (typeof recorderLogRoot !== "string" || !recorderLogRoot.trim() || /[\x00-\x1f\x7f-\x9f]/.test(recorderLogRoot)) {
      throw Object.assign(new Error("无效的 FluxVLA 配置覆盖"), { status: 400, code: "INVALID_FLUXVLA_SPEC" });
    }
    customLogRoot = recorderLogRoot.trim();
    sanitizedOverrides = rest;
  }
  const configOverrides = normalizeFluxvlaConfigOverrides(sanitizedOverrides);
  const fps = Number(configOverrides["robot.control_hz"] ?? spec.fps ?? 30);
  if (!Number.isInteger(fps) || fps <= 0 || fps > 60 || 180 % fps || (mode === "dagger" && fps !== 30)) {
    throw Object.assign(new Error("控制频率必须整除 180 Hz，DAgger 使用 30 Hz"), { code: "INVALID_FPS" });
  }
  const args = ["-u", "-m", "deploy.panthera.runner", mode, "--config", fluxvlaProfile(fx)];
  if (controlSocket) args.push("--control-socket", controlSocket);
  const overrides = {
    "policy.endpoint": policyEndpoint,
    "policy.checkpoint": spec.checkpointPath,
    "policy.model": fx.modelClass,
    "session.instruction": spec.task,
    "robot.control_hz": fps,
    "session.max_steps": Math.max(1, Math.round((spec.duration ?? 60) * fps)),
    "recorder.log_root": logRoot ?? customLogRoot,
    "robot.sdk_root": config.pantheraSdkRoot,
    "robot.robot_config": config.pantheraFollowerConfig,
    "cameras.head_serial": spec.resolvedCameras?.head || config.pantheraHeadCameraSerial,
    "cameras.wrist_serial": spec.resolvedCameras?.wrist || config.pantheraWristCameraSerial,
    "trajectory.inference_mode": fx.inferenceMode,
    "trajectory.rtc_method": fx.rtcMethod,
    "trajectory.rtc_use_vjp": fx.rtcUseVjp,
    "robot.return_to_zero_on_exit": fx.returnToZeroOnExit,
  };
  for (const [key, value] of Object.entries(configOverrides)) {
    if (RUNNER_OVERRIDE_KEYS.includes(key)) overrides[key] = value === null ? "null" : value;
  }
  if (controlSocket && mode === "rollout") overrides["dagger.enabled"] = false;
  if (mode === "dry-run") Object.assign(overrides, { "robot.simulated": true, "cameras.simulated": true, "dagger.enabled": false });
  if (mode === "dagger") Object.assign(overrides, { "dagger.enabled": true, "dagger.leader_config": config.pantheraLeaderConfig });
  for (const [key, value] of Object.entries(overrides)) {
    if (value != null) args.push("--set", `${key}=${value}`);
  }
  return args;
};

export const runFluxvlaDeploymentJob = async ({
  job, config, report, reportEvent, onProgress, getControls = async () => [], spawnImpl = spawn, signal,
  publishPreview = () => {}, clearPreview = () => {},
  probePolicy = probeFluxvlaStatus, scheduleEscalation = setTimeout,
}) => {
  const spec = job.spec;
  const fx = spec.fluxvlaSpec || {};
  const python = config.pantheraPython || config.lerobotPython || "python3";
  let logRoot = resolveFluxvlaLogRoot({ job, config });
  let runDir = logRoot;
  const preflight = new AbortController();
  let runner, pollTimer, escalation, lastSequence = 0, pendingAck;
  let stopped = false, finished = false;
  const primaryReport = report || reportEvent;
  const send = (event) => Promise.resolve(primaryReport ? primaryReport(job.id, event) : undefined)
    .then((res) => (onProgress ? Promise.resolve(onProgress(event)).then(() => res) : res));
  const phase = (name, message, extra = {}) => send({ type: "deployment.phase.updated", phase: name,
    runtime: { phase: name, logRoot, runDir }, message, ...extra });
  let lastStderr = "", logTimer, sendingLogs;
  const pendingLogs = [];
  const flushLogs = async () => {
    clearTimeout(logTimer);
    logTimer = null;
    if (sendingLogs) return sendingLogs;
    if (!pendingLogs.length) return;
    const message = pendingLogs.splice(0).join("\n");
    sendingLogs = send({ type: "deployment.log", message }).catch(() => {}).finally(() => {
      sendingLogs = null;
      if (pendingLogs.length && !finished) logTimer = setTimeout(flushLogs, 50);
    });
    return sendingLogs;
  };
  const log = (stream, isStderr = false) => {
    if (stream) createInterface({ input: stream }).on("line", (line) => {
      if (!line.trim()) return;
      if (isStderr) lastStderr = line.trim().slice(0, 500);
      pendingLogs.push(line.slice(0, 2000));
      if (pendingLogs.length > 100) pendingLogs.shift();
      if (!logTimer && !sendingLogs) logTimer = setTimeout(flushLogs, 50);
    });
  };
  const stopRunner = () => {
    if (!runner || runner.finished || escalation) return;
    runner.child.kill("SIGINT");
    // EOF also releases the interactive reset prompt after Python handles SIGINT.
    runner.child.stdin?.end();
    escalation = scheduleEscalation(() => { if (!runner.finished) runner.child.kill("SIGTERM"); },
      fx.returnToZeroOnExit === false ? 10000 : 55000);
  };
  const stop = () => { stopped = true; preflight.abort(); stopRunner(); };
  const poll = async () => {
    try {
      if (pendingAck) {
        await send(pendingAck);
        pendingAck = null;
      }
      const controls = await getControls(job.id, lastSequence);
      const stopControl = controls.find((control) => control.command === "stop_deployment" && control.sequence > lastSequence);
      for (const control of stopControl ? [stopControl] : controls) {
        if (finished || stopped || control.sequence <= lastSequence) break;
        if (fx.cockpitSession === true && socket?.writable) {
          const command = control.command === "stop_deployment" ? "stop_session" : control.command;
          socket.write(JSON.stringify({ ...control, command }) + "\n");
          lastSequence = control.sequence;
          if (command === "stop_session") stopped = true;
          continue;
        }
        if (fx.cockpitSession === true && control.command !== "stop_deployment") break;
        if (control.command === "stop_deployment") {
          stop();
          await phase("stopping", "已请求停止并等待机械臂退出", { controlAckSequence: control.sequence });
          break;
        }
        if (control.command === "update_task") {
          if (!runner || !fx.multiTurn || !runner.child.stdin?.writable) break;
          await new Promise((done, fail) => runner.child.stdin.write(control.task.trim() + "\n", (err) => err ? fail(err) : done()));
          lastSequence = control.sequence;
          pendingAck = { type: "deployment.control.applied", controlAckSequence: lastSequence, message: "下一回合指令已写入", runtime: { logRoot, runDir } };
          await send(pendingAck);
          pendingAck = null;
        }
        lastSequence = control.sequence;
      }
    } catch {
      // Retry transient control reads and acknowledgments without resending stdin.
    } finally {
      if (!finished && !stopped) pollTimer = setTimeout(poll, config.lerobotControlPollIntervalMs || 200);
    }
  };
  signal?.addEventListener("abort", stop, { once: true });
  let terminal, ctrlDir, controlSocket, server, socket, readerClosed;
  let events = Promise.resolve();
  let reportError;
  let currentTask = spec.task;
  const receive = (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.type === "preview") return publishPreview(job.id, msg);
    if (typeof msg.runDir === "string" && msg.runDir.trim()) {
      runDir = resolve(logRoot, msg.runDir.trim());
    } else if (msg.type === "episode_finished" && typeof msg.directory === "string" && msg.directory.trim()) {
      runDir = dirname(resolve(logRoot, msg.directory.trim()));
    }
    const runtime = { phase: msg.phase, episodeIndex: msg.episodeIndex ?? 0, currentTask: msg.task || currentTask, logRoot, runDir };
    let event;
    if (msg.type === "phase") {
      currentTask = runtime.currentTask;
      event = { type: "deployment.phase.updated", phase: msg.phase, status: "running", runtime, message: msg.message };
    } else if (msg.type === "episode_finished") {
      event = { ...msg, type: "deployment.episode.finished", runtime: { logRoot, runDir }, message: `第 ${msg.episodeIndex} 轮已结束` };
    } else if (msg.type === "control_ack") {
      if (msg.task && msg.ok) currentTask = msg.task;
      event = { type: "deployment.control.applied", controlAckSequence: msg.sequence, ok: msg.ok,
        message: msg.message || "控制指令已生效", runtime: { logRoot, runDir, ...(msg.task && msg.ok && { currentTask }) } };
    }
    if (event) events = events.then(() => send(event)).catch((error) => { reportError = error; stop(); });
  };
  try {
    if (spec.motionAuthorized !== true) throw Object.assign(new Error("部署任务缺少运动授权"), { code: "MOTION_NOT_AUTHORIZED" });
    if (!config.fluxvlaRoot || !(await stat(join(config.fluxvlaRoot, "deploy/panthera"))).isDirectory()) throw new Error("无效的 HTSTATION_FLUXVLA_ROOT");
    await mkdir(logRoot, { recursive: true });
    signal?.throwIfAborted();
    await poll();
    preflight.signal.throwIfAborted();
    const endpoint = spec.policyEndpoint;
    const { path: profile } = await locateFluxvlaProfile(config.fluxvlaRoot, fx);
    let profileLogRoot = null;
    try {
      const parsedProfile = parseYaml(await readFile(profile, "utf8"));
      if (typeof parsedProfile?.recorder?.log_root === "string") {
        profileLogRoot = parsedProfile.recorder.log_root;
      }
    } catch {
      // Keep pre-resolved logRoot when profile YAML cannot be read or parsed.
    }
    const resolvedFromProfile = resolveFluxvlaLogRoot({ job, config, profileLogRoot });
    if (resolvedFromProfile !== logRoot) {
      logRoot = resolvedFromProfile;
      runDir = logRoot;
      await mkdir(logRoot, { recursive: true });
    }
    const runnerSpec = { ...fx, profile };
    const options = { cwd: config.fluxvlaRoot, env: { ...process.env, PYTHONUNBUFFERED: "1" } };
    if (!endpoint) throw new Error("请先启动所选模型的推理服务");
    const status = await probePolicy({ python: config.fluxvlaPython || python, endpoint, timeoutMs: 3000, signal: preflight.signal });
    const checkpoint = status?.checkpoint_dir || status?.checkpoint;
    const matches = endpoint.startsWith("ipc://") ? await sameLocalCheckpoint(config.fluxvlaRoot, spec.checkpointPath, checkpoint) : sameCheckpoint(spec.checkpointPath, checkpoint);
    if (status?.status !== "ready" || !matches
        || (fx.modelClass && status.model !== fx.modelClass)) throw new Error("推理服务未就绪或模型与所选权重不匹配");
    runnerSpec.modelClass ||= status.model;
    await phase("preflight", "准备启动 FluxVLA Runner");
    preflight.signal.throwIfAborted();
    if (fx.cockpitSession === true) {
      ctrlDir = await mkdtemp(join(tmpdir(), "htstation-fx-ctrl-"));
      controlSocket = join(ctrlDir, "ctrl.sock");
      server = createServer((peer) => {
        if (socket) return peer.destroy();
        socket = peer;
        peer.on("error", () => {});
        const lines = createInterface({ input: peer });
        readerClosed = new Promise((done) => lines.once("close", done));
        lines.on("line", receive);
      });
      await new Promise((done, fail) => server.once("error", fail).listen(controlSocket, done));
      await phase("connecting", "正在连接机械臂与双路相机");
      preflight.signal.throwIfAborted();
    }
    const args = buildFluxvlaRunnerArgs({ job, controlSocket, config, policyEndpoint: endpoint, logRoot, fluxvlaSpec: runnerSpec });
    const env = { ...options.env, PYTHONPATH: [config.fluxvlaRoot, config.pantheraSdkScripts, process.env.PYTHONPATH].filter(Boolean).join(":"),
      FLUXVLA_INTERACTIVE: fx.multiTurn ? "1" : "0" };
    delete env.FLUXVLA_CONTROL_SOCKET; // The job selects the transport explicitly.
    runner = trackChild(spawnImpl(python, args, { ...options, env, stdio: ["pipe", "pipe", "pipe"] }));
    runner.child.stdin?.on("error", () => {}); // A closing prompt can race a control write.
    if (!fx.multiTurn) runner.child.stdin?.end();
    log(runner.child.stdout);
    log(runner.child.stderr, true);
    if (!controlSocket) await phase("running", "FluxVLA Runner 已启动", { status: "running" });
    const exit = await runner.closed;
    if (readerClosed) await readerClosed;
    await events;
    if (reportError) throw reportError;
    if (exit.error) throw exit.error;
    if (!stopped && exit.code !== 0) {
      throw new Error(`FluxVLA 部署进程异常退出 (${exit.code ?? exit.signal})${lastStderr ? ` · ${lastStderr}` : ""}`);
    }
    terminal = { status: "completed", message: "FluxVLA 部署已完成" };
  } catch (error) {
    terminal = { status: "failed", code: error.code || "FLUXVLA_DEPLOYMENT_FAILED", message: error.message };
  } finally {
    finished = true;
    clearTimeout(pollTimer);
    stopRunner();
    if (runner) await runner.closed;
    clearTimeout(escalation);
    // Persist the tail before the terminal status closes the API event queue.
    if (sendingLogs) await sendingLogs;
    await flushLogs();
    socket?.destroy();
    if (server?.listening) await new Promise((done) => server.close(done));
    if (ctrlDir) await rm(ctrlDir, { recursive: true, force: true });
    if (fx.cockpitSession === true) clearPreview(job.id);
    signal?.removeEventListener("abort", stop);
  }
  if (!reportError && (stopped || signal?.aborted)) terminal = { status: "cancelled", message: "FluxVLA 部署已停止" };
  await send({ ...terminal, runtime: { phase: terminal.status, executorStatus: terminal.status, logRoot, runDir } });
};
