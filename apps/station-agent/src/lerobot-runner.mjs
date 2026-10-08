import { createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { readLerobotProgress, scanLerobotDataset } from "./lerobot-dataset.mjs";
import { removeUploadState, uploadDatasetDirectory } from "./uploader.mjs";

const wait = (durationMs) => new Promise((resolveWait) => setTimeout(resolveWait, durationMs));
const errorMessage = (error) => error instanceof Error ? error.message : String(error);
const safeSegment = (value, label) => {
  const segment = String(value || "");
  if (!/^[A-Za-z0-9_.-]+$/.test(segment)) throw new Error(`${label} 含有不安全字符`);
  return segment;
};
const waitForChild = (child) => new Promise((resolveExit, rejectExit) => {
  child.once("error", rejectExit);
  child.once("close", (code, signal) => resolveExit({ code, signal }));
});

const connectControlSocket = async (path, { timeoutMs = 30000, connectImpl = createConnection } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await new Promise((resolveSocket, rejectSocket) => {
        const socket = connectImpl(path);
        socket.once("connect", () => resolveSocket(socket));
        socket.once("error", rejectSocket);
      });
    } catch {
      await wait(100);
    }
  }
  throw new Error("等待 LeRobot 控制通道超时");
};

const reportFailure = async (report, job, error) => {
  await report(job.id, {
    status: "failed",
    code: error.code || "LEROBOT_FAILED",
    message: errorMessage(error),
  }).catch(() => undefined);
};

export const buildLerobotArgs = ({ job, datasetRoot, controlSocket, followerConfig, leaderConfig }) => [
  "-u",
  "-m",
  "lerobot.scripts.lerobot_record",
  "--robot.type=panthera_follower",
  ...(followerConfig ? [`--robot.param_path=${followerConfig}`] : []),
  ...(job.spec?.mode === "teleoperation"
    ? ["--teleop.type=panthera_leader", ...(leaderConfig ? [`--teleop.param_path=${leaderConfig}`] : [])]
    : []),
  `--dataset.repo_id=local/panthera_${safeSegment(job.id, "任务 ID").toLowerCase()}`,
  `--dataset.root=${datasetRoot}`,
  `--dataset.single_task=${job.spec.singleTask}`,
  `--dataset.num_episodes=${job.spec.episodeCount}`,
  `--dataset.episode_time_s=${job.spec.episodeTimeS}`,
  `--dataset.reset_time_s=${job.spec.resetTimeS}`,
  `--dataset.fps=${job.spec.fps}`,
  `--dataset.video=${job.spec.video !== false}`,
  "--dataset.push_to_hub=false",
  "--dataset.no_stamp=true",
  "--display_data=false",
  "--play_sounds=false",
  `--control_socket=${controlSocket}`,
];

export const runLerobotJob = async ({
  job,
  config,
  report,
  getControls = async () => [],
  publishPreview = () => undefined,
  clearPreview = () => undefined,
  spawnImpl = spawn,
  connectImpl = createConnection,
  scan = scanLerobotDataset,
  upload = uploadDatasetDirectory,
  signal = null,
} = {}) => {
  const jobId = safeSegment(job.id, "任务 ID");
  const python = config.lerobotPython || "python3";
  const lerobotRoot = config.lerobotRoot && resolve(config.lerobotRoot);
  const dataRoot = resolve(config.agentDataRoot || join(process.cwd(), "HTStationData", "agent-staging"));
  const jobRoot = join(dataRoot, "jobs", jobId);
  const datasetRoot = join(jobRoot, "dataset");
  const controlSocket = join(tmpdir(), `htstation-${jobId}.sock`);
  const logPath = join(jobRoot, "lerobot.log");
  let child;
  let socket;
  let controlTimer;
  let progressTimer;
  let lastControlSequence = 0;
  let savedEpisodes = 0;
  let currentPhase = "connecting";
  let cameraNames = [];
  let commandInFlight = false;
  let stopRequested = false;

  try {
    if (!lerobotRoot) throw new Error("未配置 HTSTATION_LEROBOT_ROOT，无法启动 LeRobot");
    if (!(await stat(join(lerobotRoot, "lerobot")).catch(() => null))) throw new Error("HTSTATION_LEROBOT_ROOT 不包含 lerobot 源码目录");
    // LeRobotDataset.create() 要求 datasetRoot 尚不存在；这里只创建任务根目录，
    // 让 LeRobot 自己初始化数据集目录。
    await mkdir(jobRoot, { recursive: true });
    await report(job.id, {
      status: "running",
      type: "lerobot.phase.updated",
      phase: "connecting",
      message: job.spec?.mode === "teleoperation" ? "正在连接 Panthera Leader、Follower 和相机" : "正在连接 Panthera Follower 和相机",
    });
    const args = buildLerobotArgs({
      job,
      datasetRoot,
      controlSocket,
      followerConfig: config.pantheraFollowerConfig,
      leaderConfig: config.pantheraLeaderConfig,
    });
    const pythonPath = [
      join(lerobotRoot, "lerobot", "src"),
      join(lerobotRoot, "Panthera-HT_robot_lerobot", "src"),
      config.pantheraSdkScripts,
      process.env.PYTHONPATH,
    ].filter(Boolean).join(":");
    child = spawnImpl(python, args, {
      cwd: join(lerobotRoot, "lerobot"),
      env: {
        ...process.env,
        HF_LEROBOT_HOME: join(jobRoot, "hf-home"),
        PYTHONPATH: pythonPath,
        ...(config.pantheraSdkScripts ? { PANTHERA_SDK_SCRIPTS: config.pantheraSdkScripts } : {}),
        ...(job.spec?.cameraMapping && Object.keys(job.spec.cameraMapping).length
          ? { HTSTATION_CAMERA_MAPPING: JSON.stringify(job.spec.cameraMapping) }
          : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const abort = () => { stopRequested = true; child.kill?.("SIGTERM"); };
    signal?.addEventListener("abort", abort, { once: true });
    const log = createWriteStream(logPath, { flags: "a" });
    child.stdout?.on("data", (chunk) => log.write(chunk));
    child.stderr?.on("data", (chunk) => log.write(chunk));
    socket = await connectControlSocket(controlSocket, { connectImpl });

    let buffer = "";
    let reportQueue = Promise.resolve();
    const enqueueReport = (event) => {
      reportQueue = reportQueue.then(() => report(job.id, event)).catch(() => undefined);
      return reportQueue;
    };
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 16 * 1024 * 1024) buffer = "";
      while (buffer.includes("\n")) {
        const index = buffer.indexOf("\n");
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.type === "preview" || message.status === "preview") {
          const nextCameras = Object.keys(message.cameras || {});
          publishPreview(job.id, { type: "preview", timestamp: message.timestamp, joints: message.joints || {}, cameras: message.cameras || {} });
          if (JSON.stringify(nextCameras) !== JSON.stringify(cameraNames)) {
            cameraNames = nextCameras;
            void enqueueReport({ type: "lerobot.cameras.updated", cameras: cameraNames });
          }
          continue;
        }
        if (["ready", "recording", "saving", "resetting", "finalizing"].includes(message.status)) {
          currentPhase = message.status;
          void enqueueReport({ type: "lerobot.phase.updated", phase: currentPhase, cameras: cameraNames });
        } else if (message.status === "episode_saved") {
          savedEpisodes += 1;
          currentPhase = savedEpisodes >= job.progress.target ? "finalizing" : "ready";
          void enqueueReport({ type: "lerobot.episode.saved", message: `已保存第 ${savedEpisodes} 条 Episode` });
        } else if (message.status === "hardware_health") {
          void enqueueReport({
            type: "lerobot.hardware.updated",
            health: message.health || {},
            timestamp: message.timestamp,
          });
        } else if (message.status === "hardware_error") {
          void enqueueReport({
            type: "lerobot.hardware.error",
            code: message.code || "HARDWARE_CONNECTION_FAILED",
            message: message.message || "采集硬件链路异常",
            recovered: message.recovered === true,
            health: message.health || {},
            timestamp: message.timestamp,
          });
        }
      }
    });

    const pumpControls = async () => {
      if (commandInFlight || !socket || socket.destroyed) return;
      commandInFlight = true;
      try {
        const controls = await getControls(job.id, lastControlSequence);
        for (const control of controls) {
          socket.write(`${JSON.stringify({ command: control.command })}\n`);
          if (control.command === "stop_recording") stopRequested = true;
          lastControlSequence = control.sequence;
        }
      } finally {
        commandInFlight = false;
      }
    };
    controlTimer = setInterval(() => void pumpControls().catch(() => undefined), config.lerobotControlPollIntervalMs || 200);
    progressTimer = setInterval(async () => {
      const completed = await readLerobotProgress(datasetRoot);
      if (completed > savedEpisodes) savedEpisodes = completed;
    }, 1000);
    const outcome = await waitForChild(child);
    signal?.removeEventListener("abort", abort);
    clearInterval(controlTimer);
    clearInterval(progressTimer);
    await reportQueue;
    log.end();
    if (outcome.code !== 0) {
      if (stopRequested) {
        await report(job.id, { status: "cancelled", message: "LeRobot 任务已在连接阶段结束" });
        return null;
      }
      const suffix = outcome.signal ? `信号 ${outcome.signal}` : `退出码 ${outcome.code}`;
      throw new Error(`LeRobot 采集进程失败（${suffix}），详见 ${logPath}`);
    }
    savedEpisodes = Math.max(savedEpisodes, await readLerobotProgress(datasetRoot));
    if (savedEpisodes < 1 && stopRequested) {
      await report(job.id, { status: "cancelled", message: "LeRobot 任务已结束，未生成 Episode" });
      return null;
    }
    if (savedEpisodes < 1) throw new Error("LeRobot 任务未生成任何有效 Episode");
    const manifest = await scan({ root: datasetRoot, expectedEpisodes: savedEpisodes, python });
    await report(job.id, { status: "uploading", type: "upload.started", message: "LeRobot 数据集校验完成，开始上传" });
    await upload({
      serverUrl: config.serverUrl,
      token: config.token,
      stationId: job.stationId,
      datasetId: job.datasetId,
      jobId: job.id,
      name: job.name,
      taskName: job.spec.singleTask,
      taskConfig: job.spec?.mode || "manual_teaching",
      format: "lerobot-v3",
      provider: "lerobot",
      manifestMetadata: { format: manifest.format, metadata: manifest.metadata, episodeNumbers: manifest.episodeNumbers },
      directory: datasetRoot,
      fetchImpl: config.fetchImpl || fetch,
      statePath: join(jobRoot, "upload-state.json"),
      chunkSizeBytes: config.uploadChunkSizeBytes,
      maxRetries: config.uploadMaxRetries,
      retryBaseMs: config.uploadRetryBaseMs,
      onProgress: (event) => report(job.id, event),
    });
    await report(job.id, { status: "completed", message: `LeRobot 采集和上传完成（${savedEpisodes} 条 Episode）` });
    await removeUploadState(join(jobRoot, "upload-state.json"));
    return manifest;
  } catch (error) {
    child?.kill?.("SIGTERM");
    await reportFailure(report, job, error);
    throw error;
  } finally {
    if (controlTimer) clearInterval(controlTimer);
    if (progressTimer) clearInterval(progressTimer);
    socket?.destroy();
    clearPreview(job.id);
  }
};
