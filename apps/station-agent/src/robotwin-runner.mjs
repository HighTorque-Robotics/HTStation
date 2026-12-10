import { createWriteStream } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { scanDatasetDirectory } from "../../api/src/data-service.mjs";
import { removeUploadState, uploadDatasetDirectory } from "./uploader.mjs";

const wrapperPath = fileURLToPath(new URL("./robotwin_collect.py", import.meta.url));
const episodeScanPath = fileURLToPath(new URL("./robotwin_episode_scan.py", import.meta.url));
const execFileAsync = promisify(execFile);
const safePathSegment = (value, label) => {
  const segment = String(value || "");
  if (!/^[A-Za-z0-9_.-]+$/.test(segment)) throw new Error(`${label} 含有不安全字符`);
  return segment;
};

const errorMessage = (error) => error instanceof Error ? error.message : String(error);
const waitForChild = (child) => new Promise((resolveExit, rejectExit) => {
  child.once("error", rejectExit);
  child.once("close", (code, signal) => resolveExit({ code, signal }));
});

const parseSingleArmDerivedTasks = async (robotwinRoot) => {
  try {
    const content = await readFile(join(robotwinRoot, "script", "collect_data.py"), "utf8");
    const match = content.match(/PANTHERA_SINGLE_ARM_TASKS\s*=\s*frozenset\(\s*\{([\s\S]*?)\}\s*\)/);
    if (!match) return new Set();
    return new Set([...match[1].matchAll(/["']([A-Za-z0-9_]+)["']/g)].map((item) => item[1]));
  } catch {
    return new Set();
  }
};

export const discoverRobotwinCatalog = async (robotwinRoot) => {
  if (!robotwinRoot) return [];
  const root = resolve(robotwinRoot);
  const [envEntries, configEntries, singleArmTasks] = await Promise.all([
    readdir(join(root, "envs"), { withFileTypes: true }).catch(() => []),
    readdir(join(root, "task_config"), { withFileTypes: true }).catch(() => []),
    parseSingleArmDerivedTasks(root),
  ]);
  const taskNames = envEntries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".py") && !entry.name.startsWith("_") && !entry.name.startsWith("base_"))
    .map((entry) => entry.name.slice(0, -3))
    .sort((left, right) => right.length - left.length || left.localeCompare(right));
  const configNames = configEntries
    .filter((entry) => entry.isFile() && /\.(yml|yaml)$/i.test(entry.name) && !entry.name.startsWith("_"))
    .map((entry) => entry.name.replace(/\.(yml|yaml)$/i, ""));

  const grouped = new Map();
  for (const configName of configNames) {
    const matchedTask = taskNames.find((taskName) => configName === taskName || configName.startsWith(`${taskName}_`));
    if (!matchedTask) continue;
    if (!grouped.has(matchedTask)) grouped.set(matchedTask, new Set());
    grouped.get(matchedTask).add(configName);
  }
  for (const taskName of singleArmTasks) {
    const configs = grouped.get(taskName);
    if (configs?.has(`${taskName}_panthera`)) {
      configs.add(`${taskName}_panthera_single`);
    }
  }
  return [...grouped.entries()]
    .map(([taskName, configs]) => ({
      taskName,
      label: taskName,
      configs: [...configs].sort(),
    }))
    .sort((left, right) => left.taskName.localeCompare(right.taskName));
};

export const readRobotwinCollectionMetadata = async (datasetRoot) => {
  const result = {};
  try {
    const manifestPath = join(datasetRoot, "collection_manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (manifest && typeof manifest === "object") {
      result.collectionProvenance = manifest.provenance || null;
      result.collectionManifestSchema = manifest.schema || null;
      result.provenanceCapture = manifest.provenance_capture || null;
      result.collectionSummary = manifest.summary || null;
      const episodes = manifest.episodes && typeof manifest.episodes === "object" ? Object.values(manifest.episodes) : [];
      if (episodes.length) {
        const runtimeAssetsSample = episodes.find((item) => item?.object_assets)?.object_assets || null;
        if (runtimeAssetsSample) result.runtimeAssetProvenance = runtimeAssetsSample;
      }
    }
  } catch {
    // 旧版 RoboTwin 不会写出 collection_manifest.json，保持向后兼容。
  }

  try {
    const physicsRoot = join(datasetRoot, "physics_validation");
    const queue = [physicsRoot];
    let totalReports = 0;
    let passedCount = 0;
    let failedCount = 0;
    const failureReasons = {};
    while (queue.length) {
      const current = queue.pop();
      const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const fullPath = join(current, entry.name);
        if (entry.isDirectory()) {
          queue.push(fullPath);
        } else if (entry.isFile() && entry.name.endsWith(".json")) {
          const report = JSON.parse(await readFile(fullPath, "utf8")).valueOf();
          totalReports += 1;
          if (report?.collection_validation_passed === false || report?.passed === false) {
            failedCount += 1;
            const reason = String(report?.failure_reason || report?.reason || basename(entry.name, ".json"));
            failureReasons[reason] = (failureReasons[reason] || 0) + 1;
          } else {
            passedCount += 1;
          }
        }
      }
    }
    if (totalReports > 0) {
      result.physicsSummary = { totalReports, passedCount, failedCount, failureReasons };
    }
  } catch {
    // 无物理校验报告时忽略。
  }
  return result;
};

const expectedEpisodePaths = (episodeNumbers) => episodeNumbers.flatMap((episode) => [
  `data/episode${episode}.hdf5`,
  `_traj_data/episode${episode}.pkl`,
  `instructions/episode${episode}.json`,
]);

const validateOutput = async (root, target, scan) => {
  const manifest = await scan(root);
  const expectedEpisodes = Array.from({ length: target }, (_, index) => index);
  if (JSON.stringify(manifest.episodeNumbers) !== JSON.stringify(expectedEpisodes)) {
    throw new Error(`RoboTwin 输出 Episode 不完整：期望 ${target} 个，实际为 [${manifest.episodeNumbers.join(", ")}]`);
  }
  const files = new Set(manifest.files.map((file) => file.path));
  for (const path of ["seed.txt", ...expectedEpisodePaths(expectedEpisodes)]) {
    if (!files.has(path)) throw new Error(`RoboTwin 输出缺少文件：${path}`);
  }
  for (const file of manifest.files.filter((item) => item.path.endsWith(".hdf5") || item.path.endsWith(".pkl"))) {
    if (file.sizeBytes <= 0) throw new Error(`RoboTwin 输出文件为空：${file.path}`);
  }
  return manifest;
};

const scanEpisodeMetadata = async (root, target, python) => {
  const files = Array.from({ length: target }, (_, index) => join(root, "data", `episode${index}.hdf5`));
  try {
    const { stdout } = await execFileAsync(python, ["-u", episodeScanPath, ...files], { timeout: 30000, maxBuffer: 1024 * 1024 });
    const metadata = JSON.parse(stdout.trim());
    return metadata.every((item) => Number.isInteger(item.length) && item.length > 0)
      ? metadata.map((item) => ({ ...item, durationSeconds: null }))
      : [];
  } catch {
    return [];
  }
};

const reportFailure = async (report, job, error) => {
  try {
    await report(job.id, {
      status: "failed",
      code: error.code || "ROBOTWIN_FAILED",
      message: errorMessage(error),
    });
  } catch {
    // 原始失败信息已经会由 Agent 记录；上报失败不应掩盖采集错误。
  }
};

export const runRobotwinJob = async ({ job, config, report, scan = scanDatasetDirectory, upload = uploadDatasetDirectory, spawnImpl = spawn, signal = null } = {}) => {
  const robotwinRoot = config.robotwinRoot && resolve(config.robotwinRoot);
  const python = config.robotwinPython || "python3";
  const target = Number(job.progress?.target || job.spec?.episodeCount);
  const taskName = safePathSegment(job.spec?.taskName, "RoboTwin 任务名");
  const taskConfig = safePathSegment(job.spec?.taskConfig, "RoboTwin 配置名");
  const jobId = safePathSegment(job.id, "任务 ID");

  let jobRoot;
  try {
    if (!robotwinRoot) throw new Error("未配置 HTSTATION_ROBOTWIN_ROOT，无法启动真实 RoboTwin");
    if (!Number.isInteger(target) || target < 1) throw new Error("任务 Episode 数量无效");
    const dataRoot = resolve(config.agentDataRoot || join(process.cwd(), "HTStationData", "agent-staging"));
    jobRoot = join(dataRoot, "jobs", jobId);
    const outputRoot = join(jobRoot, "output");
    const datasetRoot = join(outputRoot, taskName, taskConfig);
    const logPath = join(jobRoot, "robotwin.log");
    const effectiveConfigPath = join(jobRoot, "effective-config.yml");
    await rm(jobRoot, { recursive: true, force: true });
    await mkdir(jobRoot, { recursive: true });

    await report(job.id, { status: "running", message: "正在启动真实 RoboTwin 采集" });
    const child = spawnImpl(python, [
      "-u",
      wrapperPath,
      taskName,
      taskConfig,
      "--robotwin-root",
      robotwinRoot,
      "--episode-num",
      String(target),
      "--save-path",
      outputRoot,
      "--overrides-json",
      JSON.stringify(job.spec?.overrides || {}),
      "--effective-config-out",
      effectiveConfigPath,
    ], {
      cwd: robotwinRoot,
      env: {
        ...process.env,
        CUDA_VISIBLE_DEVICES: String(job.spec?.gpuId ?? 0),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const abort = () => { stopRequested = true; child.kill?.("SIGTERM"); };
    signal?.addEventListener("abort", abort, { once: true });
    const log = createWriteStream(logPath, { flags: "a" });
    child.stdout?.on("data", (chunk) => log.write(chunk));
    child.stderr?.on("data", (chunk) => log.write(chunk));

    let lastProgress = -1;
    let progressInFlight = null;
    let stopRequested = false;
    const reportProgress = async (event) => {
      const updated = await report(job.id, event);
      if (["stopping", "cancelled"].includes(updated?.status)) {
        stopRequested = true;
        child.kill?.("SIGTERM");
      }
      return updated;
    };
    const publishProgress = async () => {
      if (progressInFlight) return progressInFlight;
      progressInFlight = (async () => {
        const manifest = await scan(datasetRoot).catch(() => null);
        const completed = manifest?.episodeNumbers?.length || 0;
        if (completed > lastProgress) {
          lastProgress = completed;
          await reportProgress({
            type: "progress.updated",
            completed: Math.min(completed, target),
            target,
            message: `RoboTwin 已生成 ${Math.min(completed, target)}/${target} 个 Episode`,
          });
        }
      })().finally(() => {
        progressInFlight = null;
      });
      return progressInFlight;
    };
    const progressTimer = setInterval(() => void publishProgress().catch(() => undefined), config.robotwinProgressIntervalMs || 5000);
    const outcome = await waitForChild(child).finally(() => {
      clearInterval(progressTimer);
      signal?.removeEventListener("abort", abort);
    });
    log.end();
    if (stopRequested) throw Object.assign(new Error("任务已停止，保留本地未上传的采集结果"), { code: "JOB_CANCELLED" });
    if (outcome.code !== 0) {
      const suffix = outcome.signal ? `（信号 ${outcome.signal}）` : `（退出码 ${outcome.code}）`;
      throw new Error(`RoboTwin 进程失败 ${suffix}，详见 ${logPath}`);
    }

    const effectiveConfigStat = await stat(effectiveConfigPath).catch(() => null);
    if (!effectiveConfigStat?.isFile()) throw new Error("RoboTwin 未生成有效的 effective-config.yml，已停止上传");
    await mkdir(datasetRoot, { recursive: true });
    await copyFile(effectiveConfigPath, join(datasetRoot, "effective-config.yml"));
    const manifest = await validateOutput(datasetRoot, target, scan);
    const episodeMetadata = await scanEpisodeMetadata(datasetRoot, target, python);
    const collectionMetadata = await readRobotwinCollectionMetadata(datasetRoot);
    await reportProgress({ status: "uploading", type: "upload.started", completed: target, target, message: "RoboTwin 采集完成，开始上传文件" });
    if (stopRequested) throw Object.assign(new Error("任务已停止，保留本地未上传的采集结果"), { code: "JOB_CANCELLED" });
    await upload({
      serverUrl: config.serverUrl,
      token: config.token,
      stationId: job.stationId,
      datasetId: job.datasetId,
      jobId: job.id,
      name: job.name,
      taskName,
      taskConfig,
      manifestMetadata: {
        configOverrides: job.spec?.overrides || {},
        effectiveConfigFile: "effective-config.yml",
        ...(episodeMetadata.length ? { episodeMetadata } : {}),
        ...collectionMetadata,
      },
      directory: datasetRoot,
      fetchImpl: config.fetchImpl || fetch,
      statePath: join(jobRoot, "upload-state.json"),
      chunkSizeBytes: config.uploadChunkSizeBytes,
      maxRetries: config.uploadMaxRetries,
      retryBaseMs: config.uploadRetryBaseMs,
      onProgress: (event) => reportProgress(event),
    });
    await report(job.id, {
      status: "completed",
      message: `真实 RoboTwin 采集和上传已完成（${manifest.files.length} 个文件）`,
    });
    await removeUploadState(join(jobRoot, "upload-state.json"));
  } catch (error) {
    await reportFailure(report, job, error);
    throw error;
  }
};
