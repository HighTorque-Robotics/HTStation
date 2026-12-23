import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { spawn } from "node:child_process";
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, normalize, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { invariant } from "./errors.mjs";
import { hashAgentToken } from "./auth-service.mjs";
import { LocalStorageAdapter, S3StorageAdapter } from "./storage-adapter.mjs";
import { checkPolicyRequirements, getPolicy } from "./policy-catalog.mjs";
import { normalizeDatasetLineage } from "../../../packages/contracts/src/index.mjs";

const excludedDirectories = new Set([".cache"]);
const maxUploadChunkBytes = 32 * 1024 * 1024;
const defaultUploadTtlMs = 72 * 60 * 60 * 1000;
const defaultRecycleTtlMs = 30 * 24 * 60 * 60 * 1000;
const isoNow = () => new Date().toISOString();
const execFileAsync = promisify(execFile);
const episodeInspectScript = join(dirname(fileURLToPath(import.meta.url)), "../../station-agent/src/robotwin_episode_inspect.py");
const lerobotEpisodeInspectScript = join(dirname(fileURLToPath(import.meta.url)), "../../station-agent/src/lerobot_episode_inspect.py");
const robotwinLerobotV21Script = join(dirname(fileURLToPath(import.meta.url)), "../../station-agent/src/robotwin_lerobot_v21.py");
const lerobotV3ToV21Script = join(dirname(fileURLToPath(import.meta.url)), "../../station-agent/src/lerobot_v3_to_v21.py");
const uploadId = () => `UP-${new Date().toISOString().slice(2, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8).toUpperCase()}`;
const datasetId = () => `DS-${new Date().toISOString().slice(2, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8).toUpperCase()}`;
const safeDatasetId = (value) => {
  const id = String(value || datasetId());
  invariant(/^[A-Za-z0-9_-]+$/.test(id), 400, "INVALID_DATASET_ID", "数据集 ID 格式无效");
  return id;
};
const safeClientKey = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const key = String(value).trim();
  invariant(/^[A-Za-z0-9_.:-]{1,128}$/.test(key), 400, "INVALID_UPLOAD_KEY", "上传幂等键格式无效");
  return key;
};
const normalizedManifestFiles = (files = []) => files
  .map(({ path, sizeBytes, sha256 }) => ({ path, sizeBytes, sha256: sha256 || "" }))
  .sort((left, right) => left.path.localeCompare(right.path));
const manifestFingerprint = (files) => createHash("sha256")
  .update(JSON.stringify(normalizedManifestFiles(files)))
  .digest("hex");
const safeRelativePath = (value) => {
  invariant(typeof value === "string" && value.trim(), 400, "INVALID_FILE_PATH", "文件路径不能为空");
  const normalized = normalize(value).replaceAll("\\", "/");
  invariant(!normalized.startsWith("/") && normalized !== "." && !normalized.split("/").includes(".."), 400, "INVALID_FILE_PATH", "文件路径不安全");
  invariant(!normalized.split("/").some((part) => excludedDirectories.has(part)), 400, "CACHE_FILE_EXCLUDED", ".cache 目录不属于正式数据");
  return normalized;
};

const isPathWithin = (path, root) => path === root || path.startsWith(`${root}${sep}`);

const resolveDatasetRequester = (snapshot, upload) => {
  const job = snapshot.jobs?.find((item) => item.id === upload.jobId);
  const requestedBy = job?.requestedBy || upload.requestedBy || null;
  const requestedByName = job?.requestedByName
    || snapshot.users?.find((user) => user.username === requestedBy)?.displayName
    || upload.requestedByName
    || null;
  return { requestedBy, requestedByName };
};

const hashFile = async (filePath) => {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    sizeBytes += chunk.length;
    hash.update(chunk);
  }
  return { sizeBytes, sha256: hash.digest("hex") };
};

const hashStream = async (stream) => {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  for await (const chunk of stream) {
    sizeBytes += chunk.length;
    hash.update(chunk);
  }
  return { sizeBytes, sha256: hash.digest("hex") };
};

const hashFileRange = async (filePath, start, length) => {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  const stream = createReadStream(filePath, { start, end: start + length - 1 });
  for await (const chunk of stream) {
    sizeBytes += chunk.length;
    hash.update(chunk);
  }
  return { sizeBytes, sha256: hash.digest("hex") };
};

const walk = async (root, current = root, result = []) => {
  for (const entry of await readdir(current, { withFileTypes: true })) {
    if (entry.isDirectory() && excludedDirectories.has(entry.name)) continue;
    const absolute = join(current, entry.name);
    if (entry.isDirectory()) await walk(root, absolute, result);
    if (entry.isFile()) {
      const relativePath = safeRelativePath(relative(root, absolute));
      const fileStat = await stat(absolute);
      const digest = await hashFile(absolute);
      result.push({ path: relativePath, sizeBytes: fileStat.size, sha256: digest.sha256 });
    }
  }
  return result;
};

const episodeNumbers = (files) => [...new Set(files.flatMap(({ path }) => {
  const matches = path.match(/(?:^|\/)(?:data|instructions|_traj_data|video)\/episode(\d+)(?:_|\.|\/)/);
  return matches ? [Number(matches[1])] : [];
}))].sort((left, right) => left - right);

const probeLocalVideo = async (rootPath, sequence) => {
  if (!rootPath) return null;
  const videoPath = join(rootPath, "video", `episode${sequence}.mp4`);
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-select_streams", "v:0", "-count_frames",
      "-show_entries", "stream=nb_read_frames,duration", "-of", "json", videoPath,
    ], { timeout: 10000, maxBuffer: 1024 * 1024 });
    const stream = JSON.parse(stdout).streams?.[0];
    const frames = Number(stream?.nb_read_frames);
    const durationSeconds = Number(stream?.duration);
    return Number.isInteger(frames) && frames > 0
      ? { frames, durationSeconds: Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : null }
      : null;
  } catch {
    return null;
  }
};

const probeLocalVideoFps = async (rootPath, videoPath) => {
  if (!rootPath || !videoPath) return null;
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,r_frame_rate", "-of", "json", join(rootPath, videoPath),
    ], { timeout: 10000, maxBuffer: 1024 * 1024 });
    const stream = JSON.parse(stdout).streams?.[0] || {};
    for (const value of [stream.avg_frame_rate, stream.r_frame_rate]) {
      const [numerator, denominator] = String(value || "").split("/").map(Number);
      const detectedFps = denominator ? numerator / denominator : Number(value);
      if (Number.isInteger(detectedFps) && detectedFps > 0 && detectedFps <= 240) return detectedFps;
    }
  } catch {
    // 预检查会把无法读取帧率的情况作为明确缺失项返回。
  }
  return null;
};

export const scanDatasetDirectory = async (root) => {
  const files = await walk(resolve(root));
  return {
    sourceName: basename(resolve(root)),
    files: files.sort((left, right) => left.path.localeCompare(right.path)),
    totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
    episodeNumbers: episodeNumbers(files),
  };
};

export class DataService {
  constructor({ store, dataRoot, quotaBytes = null, minFreeBytes = 0, uploadTtlMs = defaultUploadTtlMs, recycleTtlMs = defaultRecycleTtlMs, storageBackend = process.env.HTSTATION_STORAGE_BACKEND || "local", s3 = {}, robotwinPython = process.env.HTSTATION_ROBOTWIN_PYTHON || process.env.PYTHON || "python3", lerobotPython = process.env.HTSTATION_LEROBOT_PYTHON || process.env.HTSTATION_ROBOTWIN_PYTHON || process.env.PYTHON || "python3" }) {
    this.store = store;
    this.dataRoot = resolve(dataRoot);
    this.legacyDataRoot = join(dirname(this.dataRoot), ".data");
    this.uploadRoot = join(this.dataRoot, "uploads");
    this.datasetRoot = join(this.dataRoot, "datasets");
    this.derivedRoot = join(this.dataRoot, "derived-datasets");
    this.recycleRoot = join(this.dataRoot, "recycle-bin");
    this.quotaBytes = Number.isSafeInteger(Number(quotaBytes)) && Number(quotaBytes) > 0 ? Number(quotaBytes) : null;
    this.minFreeBytes = Number.isSafeInteger(Number(minFreeBytes)) && Number(minFreeBytes) >= 0 ? Number(minFreeBytes) : 0;
    this.uploadTtlMs = uploadTtlMs;
    this.recycleTtlMs = recycleTtlMs;
    this.storageBackend = storageBackend;
    this.robotwinPython = robotwinPython;
    this.lerobotPython = lerobotPython;
    this.objectStorage = storageBackend === "s3"
      ? new S3StorageAdapter({
        bucket: s3.bucket || process.env.HTSTATION_S3_BUCKET,
        region: s3.region || process.env.HTSTATION_S3_REGION || "us-east-1",
        endpoint: s3.endpoint || process.env.HTSTATION_S3_ENDPOINT || null,
        forcePathStyle: s3.forcePathStyle ?? process.env.HTSTATION_S3_FORCE_PATH_STYLE !== "false",
        credentials: s3.accessKeyId || process.env.HTSTATION_S3_ACCESS_KEY_ID
          ? { accessKeyId: s3.accessKeyId || process.env.HTSTATION_S3_ACCESS_KEY_ID, secretAccessKey: s3.secretAccessKey || process.env.HTSTATION_S3_SECRET_ACCESS_KEY }
          : undefined,
      })
      : new LocalStorageAdapter(this.dataRoot);
    this.cancelledUploads = new Set();
  }

  #pythonCandidates(preferred) {
    return [preferred, process.env.HTSTATION_ANALYSIS_PYTHON, this.lerobotPython, this.robotwinPython, process.env.HTSTATION_LEROBOT_PYTHON, process.env.HTSTATION_ROBOTWIN_PYTHON, process.env.PYTHON, "python3"]
      .filter((item, index, all) => item && all.indexOf(item) === index);
  }

  async #runRobotwinHelper(command, args, { script = robotwinLerobotV21Script, python = this.robotwinPython, timeout = 15 * 60 * 1000, onProgress = null } = {}) {
    let lastError = null;
    for (const candidate of this.#pythonCandidates(python)) {
      try {
        let stdout = "";
        if (typeof onProgress === "function") {
          stdout = await new Promise((resolveRun, rejectRun) => {
            const child = spawn(candidate, ["-u", script, command, ...args], { stdio: ["ignore", "pipe", "pipe"] });
            let outBuf = "";
            let errBuf = "";
            let errLineBuf = "";
            const timer = setTimeout(() => {
              child.kill("SIGKILL");
              rejectRun(new Error(`转换脚本执行超时（>${Math.round(timeout / 1000)}s）`));
            }, timeout);
            timer.unref?.();
            child.stdout.on("data", (chunk) => { outBuf += chunk.toString(); });
            child.stderr.on("data", (chunk) => {
              const text = chunk.toString();
              errBuf += text;
              errLineBuf += text;
              const lines = errLineBuf.split(/\r?\n/);
              errLineBuf = lines.pop() || "";
              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("{")) continue;
                try {
                  const parsed = JSON.parse(trimmed);
                  if (parsed?.type === "progress" && Number.isInteger(parsed.completed) && Number.isInteger(parsed.total)) {
                    void Promise.resolve(onProgress(parsed)).catch(() => undefined);
                  }
                } catch {
                  // non-JSON stderr line
                }
              }
            });
            child.on("error", (err) => {
              clearTimeout(timer);
              rejectRun(err);
            });
            child.on("close", (code) => {
              clearTimeout(timer);
              if (code === 0) {
                resolveRun(outBuf);
                return;
              }
              const err = new Error(`转换脚本退出码 ${code}`);
              err.stdout = outBuf;
              err.stderr = errBuf;
              rejectRun(err);
            });
          });
        } else {
          const result = await execFileAsync(candidate, ["-u", script, command, ...args], {
            timeout,
            maxBuffer: 32 * 1024 * 1024,
          });
          stdout = result.stdout;
        }
        const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
        return JSON.parse(lines.at(-1));
      } catch (error) {
        const lines = String(error?.stdout || "").trim().split(/\r?\n/).filter(Boolean);
        if (lines.length) {
          try {
            const parsed = JSON.parse(lines.at(-1));
            if (parsed && typeof parsed.status === "string") return parsed;
          } catch {
            // 继续尝试其他候选 Python 环境。
          }
        }
        lastError = error;
      }
    }
    if (lastError) {
      const stderr = String(lastError.stderr || "").trim();
      const stdout = String(lastError.stdout || "").trim();
      const detail = (stderr || stdout).split(/\r?\n/).filter(Boolean).slice(-8).join(" ");
      if (detail) lastError.message = `${lastError.message || "转换器执行失败"}：${detail}`;
      throw lastError;
    }
    throw new Error("没有可用的 RoboTwin LeRobot 转换 Python 环境");
  }

  async #directoryUsage(root = this.dataRoot) {
    const directories = [root];
    let usedBytes = 0;
    let fileCount = 0;
    while (directories.length) {
      const current = directories.pop();
      const entries = await readdir(current, { withFileTypes: true }).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error));
      for (const entry of entries) {
        const entryPath = join(current, entry.name);
        if (entry.isDirectory()) directories.push(entryPath);
        else if (entry.isFile()) {
          const file = await stat(entryPath);
          usedBytes += file.size;
          fileCount += 1;
        }
      }
    }
    return { usedBytes, fileCount };
  }

  async getQuotaStatus() {
    const [usage, filesystem] = await Promise.all([
      this.#directoryUsage(),
      statfs(this.dataRoot).catch(() => null),
    ]);
    const totalBytes = filesystem ? Number(filesystem.blocks) * Number(filesystem.bsize) : null;
    const freeBytes = filesystem ? Number(filesystem.bavail) * Number(filesystem.bsize) : null;
    const snapshot = this.store.snapshot();
    const reservedBytes = (snapshot.quotaReservations || [])
      .filter((item) => item.status === "reserved")
      .reduce((sum, item) => sum + Number(item.bytes || 0), 0);
    const limitBytes = this.quotaBytes || totalBytes;
    const availableBytes = limitBytes === null ? null : Math.max(0, limitBytes - usage.usedBytes - reservedBytes);
    return {
      quotaBytes: this.quotaBytes,
      usedBytes: usage.usedBytes,
      reservedBytes,
      availableBytes,
      minFreeBytes: this.minFreeBytes,
      filesystem: totalBytes === null ? null : { totalBytes, freeBytes },
      blocked: availableBytes !== null && availableBytes <= this.minFreeBytes,
      checkedAt: isoNow(),
    };
  }

  async #assertFilesystemFree(bytes) {
    const filesystem = await statfs(this.dataRoot).catch(() => null);
    if (!filesystem || this.minFreeBytes <= 0) return;
    const freeBytes = Number(filesystem.bavail) * Number(filesystem.bsize);
    invariant(freeBytes - bytes >= this.minFreeBytes, 507, "STORAGE_SPACE_LOW", "文件系统可用空间低于安全余量", { freeBytes, requestedBytes: bytes, minFreeBytes: this.minFreeBytes });
  }

  #assertQuota(draft, bytes) {
    if (!this.quotaBytes) return;
    const reservedBytes = (draft.quotaReservations || [])
      .filter((item) => item.status === "reserved")
      .reduce((sum, item) => sum + Number(item.bytes || 0), 0);
    const usedBytes = (draft.datasets || []).reduce((sum, item) => sum + Number(item.manifest?.totalBytes || 0), 0);
    invariant(this.quotaBytes - usedBytes - reservedBytes - bytes >= this.minFreeBytes, 507, "STORAGE_QUOTA_EXCEEDED", "存储配额不足，无法创建上传会话", {
      quotaBytes: this.quotaBytes,
      usedBytes,
      reservedBytes,
      requestedBytes: bytes,
      minFreeBytes: this.minFreeBytes,
    });
  }

  async reserveJobCapacity({ jobId, datasetId, stationId, bytes }) {
    if (!this.quotaBytes || !Number.isSafeInteger(bytes) || bytes <= 0) return null;
    const timestamp = isoNow();
    return this.store.transaction((draft) => {
      draft.quotaReservations ||= [];
      const existing = draft.quotaReservations.find((item) => item.jobId === jobId && item.status === "reserved");
      if (existing) return existing;
      this.#assertQuota(draft, bytes);
      const reservation = { id: `JOB-${jobId}`, jobId, datasetId, stationId, bytes, status: "reserved", createdAt: timestamp, updatedAt: timestamp };
      draft.quotaReservations.push(reservation);
      return reservation;
    });
  }

  async releaseJobCapacity(jobId) {
    if (!jobId) return;
    await this.store.transaction(async (draft) => {
      draft.quotaReservations = (draft.quotaReservations || []).filter((item) => item.jobId !== jobId);
      return null;
    });
  }

  #resolveDatasetRoot(dataset) {
    const rootPath = resolve(dataset.storage?.rootPath || join(this.datasetRoot, safeDatasetId(dataset.id)));
    const allowed = [this.dataRoot, this.legacyDataRoot].some((root) => isPathWithin(rootPath, root));
    invariant(allowed, 400, "INVALID_DATASET_PATH", "数据集目录不在允许的数据根目录内");
    return rootPath;
  }

  authenticateAgentStation(token) {
    if (typeof token !== "string" || !token.trim()) return null;
    const station = this.store.snapshot().stations?.find((item) => item.agentTokenHash === hashAgentToken(token.trim()));
    return station ? { id: station.id } : null;
  }

  async createUpload(input, requestedBy, requestedByName = null) {
    invariant(input && typeof input === "object" && !Array.isArray(input), 400, "INVALID_BODY", "上传请求必须是 JSON 对象");
    invariant(Array.isArray(input.manifest?.files) && input.manifest.files.length > 0, 400, "MANIFEST_REQUIRED", "必须提供待上传文件清单");
    const files = input.manifest.files.map((file) => ({
      path: safeRelativePath(file.path),
      sizeBytes: Number(file.sizeBytes),
      sha256: String(file.sha256 || "").toLowerCase(),
    }));
    files.forEach((file) => invariant(Number.isSafeInteger(file.sizeBytes) && file.sizeBytes >= 0 && (!file.sha256 || /^[a-f0-9]{64}$/.test(file.sha256)), 400, "INVALID_MANIFEST", `文件 ${file.path} 的 manifest 无效`));
    const format = input.format || input.manifest?.format || null;
    if (format === "lerobot-v3") {
      const episodes = input.manifest?.metadata?.episodes;
      invariant(Array.isArray(episodes) && episodes.length > 0 && episodes.length <= 1000, 400, "INVALID_LEROBOT_MANIFEST", "LeRobot manifest 必须包含 Episode 元数据");
      const indices = episodes.map((episode) => Number(episode.episodeIndex));
      invariant(indices.every(Number.isInteger) && new Set(indices).size === indices.length, 400, "INVALID_LEROBOT_MANIFEST", "LeRobot Episode 编号无效");
      invariant(episodes.every((episode) => Number.isInteger(Number(episode.length)) && Number(episode.length) > 0), 400, "INVALID_LEROBOT_MANIFEST", "LeRobot Episode 帧数无效");
    }
    const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
    await this.#assertFilesystemFree(totalBytes);
    const clientKey = safeClientKey(input.clientKey);
    const stationId = String(input.stationId || "");
    const requestedDatasetId = input.datasetId === undefined || input.datasetId === null || input.datasetId === ""
      ? null
      : safeDatasetId(input.datasetId);
    const id = uploadId();
    const stagingPath = join(this.uploadRoot, id);
    await mkdir(stagingPath, { recursive: true });
    try {
      const result = await this.store.transaction((draft) => {
        draft.uploads ||= [];
        draft.quotaReservations ||= [];
        const existing = clientKey
          ? draft.uploads.find((item) => item.clientKey === clientKey && item.stationId === stationId)
          : null;
        if (existing) {
          invariant(!requestedDatasetId || existing.datasetId === requestedDatasetId, 409, "UPLOAD_IDEMPOTENCY_CONFLICT", "上传幂等键已用于其他数据集");
          invariant((existing.manifestFingerprint || manifestFingerprint(existing.manifest?.files)) === manifestFingerprint(files), 409, "UPLOAD_IDEMPOTENCY_CONFLICT", "上传幂等键已用于其他文件清单");
          return { record: existing, created: false };
        }
        const timestamp = isoNow();
        const record = {
          id,
          datasetId: requestedDatasetId || datasetId(),
          jobId: input.jobId ? String(input.jobId) : null,
          stationId,
          clientKey,
          name: String(input.name || input.manifest.sourceName || id),
          taskName: input.taskName || null,
          taskConfig: input.taskConfig || null,
          format,
          provider: input.provider || null,
          sourceType: input.sourceType || input.manifest?.sourceType || null,
          lineage: normalizeDatasetLineage(input.lineage || input.manifest?.lineage || {
            sourceType: input.sourceType || input.manifest?.sourceType || null,
            parentModelId: input.parentModelId || input.manifest?.parentModelId || null,
            evalRunId: input.evalRunId || input.manifest?.evalRunId || null,
          }),
          requestedBy,
          requestedByName,
          status: "uploading",
          manifest: { ...input.manifest, files },
          totalBytes,
          manifestFingerprint: manifestFingerprint(files),
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        const jobReservation = input.jobId ? draft.quotaReservations.find((item) => item.jobId === String(input.jobId) && item.status === "reserved") : null;
        this.#assertQuota(draft, Math.max(0, totalBytes - Number(jobReservation?.bytes || 0)));
        draft.uploads.push(record);
        if (jobReservation) draft.quotaReservations = draft.quotaReservations.filter((item) => item !== jobReservation);
        draft.quotaReservations.push({ id, uploadId: id, datasetId: record.datasetId, bytes: totalBytes, status: "reserved", createdAt: timestamp, updatedAt: timestamp });
        return { record, created: true };
      });
      if (!result.created) await rm(stagingPath, { recursive: true, force: true });
      return result.record;
    } catch (error) {
      await rm(stagingPath, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  getUpload(id) {
    const upload = this.store.snapshot().uploads?.find((item) => item.id === id);
    invariant(upload, 404, "UPLOAD_NOT_FOUND", `上传会话 ${id} 不存在`);
    return upload;
  }

  async deleteUpload(id, deletedBy = null) {
    const upload = this.getUpload(id);
    invariant(upload.status !== "completed", 409, "UPLOAD_ALREADY_COMPLETE", "已完成的上传不能取消");
    this.cancelledUploads.add(id);
    await this.store.transaction((draft) => {
      const current = draft.uploads?.find((item) => item.id === id);
      if (current) {
        current.status = "cancelled";
        current.updatedAt = isoNow();
        current.cancelledBy = deletedBy;
      }
      draft.quotaReservations = (draft.quotaReservations || []).filter((item) => item.uploadId !== id);
      return null;
    });
    await rm(join(this.uploadRoot, id), { recursive: true, force: true });
    await this.store.transaction((draft) => {
      draft.uploads = (draft.uploads || []).filter((item) => item.id !== id);
      return null;
    });
    return { uploadId: id, cancelled: true };
  }

  findUploadByClientKey(clientKey, stationId, datasetId) {
    const key = safeClientKey(clientKey);
    if (!key) return null;
    const requestedDatasetId = datasetId === undefined || datasetId === null || datasetId === ""
      ? null
      : safeDatasetId(datasetId);
    return this.store.snapshot().uploads?.find((item) => (
      item.clientKey === key
      && item.stationId === String(stationId || "")
      && (!requestedDatasetId || item.datasetId === requestedDatasetId)
    )) || null;
  }

  async getUploadProgress(id) {
    const upload = this.getUpload(id);
    const staging = join(this.uploadRoot, id);
    const isComplete = upload.status === "completed"
      || this.store.snapshot().datasets?.some((item) => item.id === upload.datasetId && item.status === "ready");
    const files = [];
    for (const expected of upload.manifest.files) {
      const destination = join(staging, expected.path);
      const partial = `${destination}.partial`;
      const completeStat = await stat(destination).catch(() => null);
      const partialStat = completeStat ? null : await stat(partial).catch(() => null);
      const uploadedBytes = isComplete ? expected.sizeBytes : completeStat
        ? Math.min(Number(completeStat.size), expected.sizeBytes)
        : Math.min(Number(partialStat?.size || 0), expected.sizeBytes);
      files.push({
        ...expected,
        uploadedBytes,
        complete: Boolean(isComplete || (completeStat && uploadedBytes === expected.sizeBytes)),
      });
    }
    const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
    const uploadedBytes = files.reduce((sum, file) => sum + file.uploadedBytes, 0);
    return {
      ...upload,
      progress: {
        totalBytes,
        uploadedBytes,
        percent: totalBytes ? Math.floor((uploadedBytes / totalBytes) * 100) : 100,
        completedFiles: files.filter((file) => file.complete).length,
        totalFiles: files.length,
        files,
      },
    };
  }

  async writeUploadFile(id, relativePath, request) {
    const upload = this.getUpload(id);
    invariant(upload.status === "uploading" && !this.cancelledUploads.has(id), 409, "UPLOAD_NOT_ACTIVE", "上传会话已取消或完成");
    const path = safeRelativePath(relativePath);
    const expected = upload.manifest.files.find((file) => file.path === path);
    invariant(expected, 400, "FILE_NOT_IN_MANIFEST", `文件 ${path} 不在 manifest 中`);
    const destination = join(this.uploadRoot, id, path);
    await mkdir(dirname(destination), { recursive: true });
    const partial = `${destination}.partial`;
    await pipeline(request, createWriteStream(partial, { flags: "w" }));
    invariant(!this.cancelledUploads.has(id), 409, "UPLOAD_NOT_ACTIVE", "上传会话已取消或完成");
    const digest = await hashFile(partial);
    invariant(digest.sizeBytes === expected.sizeBytes && (!expected.sha256 || digest.sha256 === expected.sha256), 422, "FILE_CHECKSUM_MISMATCH", `文件 ${path} 校验失败`);
    await rename(partial, destination);
    if (!expected.sha256) {
      await this.store.transaction((draft) => {
        const current = draft.uploads?.find((item) => item.id === id);
        const manifestFile = current?.manifest.files.find((file) => file.path === path);
        if (manifestFile) manifestFile.sha256 = digest.sha256;
        if (current) current.updatedAt = isoNow();
        return null;
      });
    }
    return { path, ...digest };
  }

  async writeUploadChunk(id, relativePath, request, { start, end, total, chunkSha256 = null } = {}) {
    const upload = this.getUpload(id);
    invariant(upload.status === "uploading" && !this.cancelledUploads.has(id), 409, "UPLOAD_NOT_ACTIVE", "上传会话已取消或完成");
    const path = safeRelativePath(relativePath);
    const expected = upload.manifest.files.find((file) => file.path === path);
    invariant(expected, 400, "FILE_NOT_IN_MANIFEST", `文件 ${path} 不在 manifest 中`);
    invariant(Number.isSafeInteger(start) && start >= 0, 400, "INVALID_CONTENT_RANGE", "分片起始位置无效");
    invariant(Number.isSafeInteger(end) && end >= start, 400, "INVALID_CONTENT_RANGE", "分片结束位置无效");
    invariant(Number.isSafeInteger(total) && total === expected.sizeBytes, 400, "INVALID_CONTENT_RANGE", "分片总大小与 manifest 不一致");
    const length = end - start + 1;
    invariant(length <= maxUploadChunkBytes, 413, "UPLOAD_CHUNK_TOO_LARGE", `单个上传分片不能超过 ${maxUploadChunkBytes} 字节`);
    invariant(end < total, 400, "INVALID_CONTENT_RANGE", "分片范围超出文件大小");
    if (chunkSha256 !== null) {
      invariant(/^[a-f0-9]{64}$/i.test(chunkSha256), 400, "INVALID_CHUNK_CHECKSUM", "分片校验值无效");
    }

    const destination = join(this.uploadRoot, id, path);
    const partial = `${destination}.partial`;
    const chunkPath = `${destination}.chunk`;
    await mkdir(dirname(destination), { recursive: true });
    try {
      await pipeline(request, createWriteStream(chunkPath, { flags: "w" }));
      invariant(!this.cancelledUploads.has(id), 409, "UPLOAD_NOT_ACTIVE", "上传会话已取消或完成");
      const chunkDigest = await hashFile(chunkPath);
      invariant(chunkDigest.sizeBytes === length, 400, "INVALID_CONTENT_RANGE", "请求体大小与 Content-Range 不一致");
      invariant(!chunkSha256 || chunkDigest.sha256 === chunkSha256.toLowerCase(), 422, "CHUNK_CHECKSUM_MISMATCH", `文件 ${path} 分片校验失败`);

      const completeStat = await stat(destination).catch(() => null);
      const partialStat = completeStat ? null : await stat(partial).catch(() => null);
      const currentSize = completeStat?.size ?? partialStat?.size ?? 0;
      if (completeStat) {
        invariant(currentSize === expected.sizeBytes, 409, "UPLOAD_ALREADY_COMPLETE", `文件 ${path} 已上传完成`);
        invariant(end < currentSize, 409, "UPLOAD_OFFSET_MISMATCH", `文件 ${path} 已上传完成`, { nextOffset: currentSize });
        const existingDigest = await hashFileRange(destination, start, length);
        invariant(existingDigest.sha256 === chunkDigest.sha256, 409, "UPLOAD_CHUNK_CONFLICT", `文件 ${path} 的重复分片内容不一致`, { nextOffset: currentSize });
        return { path, uploadedBytes: expected.sizeBytes, sizeBytes: expected.sizeBytes, sha256: expected.sha256, complete: true };
      }
      invariant(start <= currentSize, 409, "UPLOAD_OFFSET_MISMATCH", `文件 ${path} 需要从 ${currentSize} 字节继续上传`, { nextOffset: currentSize });
      if (start < currentSize) {
        invariant(end < currentSize, 409, "UPLOAD_OFFSET_MISMATCH", `文件 ${path} 的分片与已有内容重叠`, { nextOffset: currentSize });
        const existingDigest = await hashFileRange(partial, start, length);
        invariant(existingDigest.sha256 === chunkDigest.sha256, 409, "UPLOAD_CHUNK_CONFLICT", `文件 ${path} 的重复分片内容不一致`, { nextOffset: currentSize });
        return { path, uploadedBytes: currentSize, sizeBytes: expected.sizeBytes, sha256: expected.sha256 || null, complete: currentSize === expected.sizeBytes };
      }

      const chunk = await readFile(chunkPath);
      invariant(!this.cancelledUploads.has(id), 409, "UPLOAD_NOT_ACTIVE", "上传会话已取消或完成");
      await appendFile(partial, chunk);
      const uploadedBytes = (await stat(partial)).size;
      invariant(uploadedBytes <= expected.sizeBytes, 422, "UPLOAD_SIZE_EXCEEDED", `文件 ${path} 上传大小超过 manifest`);
      if (uploadedBytes === expected.sizeBytes) {
        const digest = await hashFile(partial);
        invariant(!expected.sha256 || digest.sha256 === expected.sha256, 422, "FILE_CHECKSUM_MISMATCH", `文件 ${path} 校验失败`);
        await rename(partial, destination);
        if (!expected.sha256) {
          await this.store.transaction((draft) => {
            const current = draft.uploads?.find((item) => item.id === id);
            const manifestFile = current?.manifest.files.find((file) => file.path === path);
            if (manifestFile) manifestFile.sha256 = digest.sha256;
            if (current) current.updatedAt = isoNow();
            return null;
          });
        }
        return { path, ...digest, uploadedBytes, complete: true };
      }
      return { path, uploadedBytes, sizeBytes: expected.sizeBytes, sha256: expected.sha256 || null, complete: false };
    } finally {
      await rm(chunkPath, { force: true });
    }
  }

  async completeUpload(id) {
    const upload = this.getUpload(id);
    if (upload.status === "completed") {
      const existing = this.store.snapshot().datasets?.find((item) => item.id === upload.datasetId);
      if (existing) return existing;
    }
    invariant(upload.status === "uploading" && !this.cancelledUploads.has(id), 409, "UPLOAD_NOT_ACTIVE", "上传会话已取消或完成");
    const staging = join(this.uploadRoot, id);
    for (const file of upload.manifest.files) {
      const filePath = join(staging, file.path);
      const digest = await hashFile(filePath).catch(() => null);
      invariant(digest && digest.sizeBytes === file.sizeBytes && (!file.sha256 || digest.sha256 === file.sha256), 422, "UPLOAD_INCOMPLETE", `文件 ${file.path} 尚未完整上传`);
    }
    const finalPath = join(this.datasetRoot, safeDatasetId(upload.datasetId));
    await mkdir(this.datasetRoot, { recursive: true });
    let storage;
    if (this.storageBackend === "s3") {
      const prefix = `datasets/${safeDatasetId(upload.datasetId)}/`;
      for (const file of upload.manifest.files) {
        const filePath = join(staging, file.path);
        const key = `${prefix}${file.path}`;
        if (file.sizeBytes <= 8 * 1024 * 1024 || !this.objectStorage.createMultipartUpload) {
          await this.objectStorage.put(key, createReadStream(filePath), {
            expectedSize: file.sizeBytes,
            expectedSha256: file.sha256 || null,
            metadata: { datasetId: upload.datasetId, sha256: file.sha256 || "" },
          });
        } else {
          const multipart = await this.objectStorage.createMultipartUpload(key, { datasetId: upload.datasetId, sha256: file.sha256 || "" });
          const parts = [];
          try {
            const partSize = 8 * 1024 * 1024;
            for (let offset = 0, partNumber = 1; offset < file.sizeBytes; offset += partSize, partNumber += 1) {
              const length = Math.min(partSize, file.sizeBytes - offset);
              parts.push(await this.objectStorage.uploadPart(key, multipart.uploadId, partNumber, createReadStream(filePath, { start: offset, end: offset + length - 1 }), length));
            }
            await this.objectStorage.completeMultipartUpload(key, multipart.uploadId, parts);
          } catch (error) {
            await this.objectStorage.abortMultipartUpload(key, multipart.uploadId).catch(() => undefined);
            throw error;
          }
        }
      }
      await rm(staging, { recursive: true, force: true });
      storage = { backend: "s3", bucket: this.objectStorage.bucket, prefix };
    } else {
      const finalExists = await stat(finalPath).catch(() => null);
      if (!finalExists) await rename(staging, finalPath);
      storage = { backend: "local", rootPath: finalPath };
    }
    const lerobotEpisodes = upload.manifest?.format === "lerobot-v3" && Array.isArray(upload.manifest?.metadata?.episodes)
      ? upload.manifest.metadata.episodes
      : null;
    const episodeMetadata = new Map((Array.isArray(upload.manifest?.episodeMetadata)
      ? upload.manifest.episodeMetadata
      : []).map((episode) => [Number(episode.episodeIndex), episode]));
    const episodeNumbersForDataset = lerobotEpisodes
      ? lerobotEpisodes.map((episode) => Number(episode.episodeIndex)).sort((left, right) => left - right)
      : episodeNumbers(upload.manifest.files);
    const completedAt = isoNow();
    const requester = resolveDatasetRequester(this.store.snapshot(), upload);
    const dataset = {
      id: upload.datasetId,
      jobId: upload.jobId || null,
      stationId: upload.stationId || null,
      name: upload.name,
      provider: upload.provider || (upload.manifest?.format === "lerobot-v3" ? "lerobot" : this.storageBackend),
      format: upload.format || upload.manifest?.format || null,
      sourceType: upload.sourceType || upload.lineage?.sourceType || null,
      lineage: upload.lineage || normalizeDatasetLineage({ sourceType: upload.sourceType || null }),
      requestedBy: requester.requestedBy,
      requestedByName: requester.requestedByName,
      status: "ready",
      taskName: upload.taskName,
      taskConfig: upload.taskConfig,
      configOverrides: upload.manifest?.configOverrides || {},
      ...(upload.manifest?.collectionProvenance ? { collectionProvenance: upload.manifest.collectionProvenance } : {}),
      ...(upload.manifest?.runtimeAssetProvenance ? { runtimeAssetProvenance: upload.manifest.runtimeAssetProvenance } : {}),
      ...(upload.manifest?.collectionSummary ? { collectionSummary: upload.manifest.collectionSummary } : {}),
      ...(upload.manifest?.physicsSummary ? { physicsSummary: upload.manifest.physicsSummary } : {}),
      episodeCount: episodeNumbersForDataset.length,
      storage,
      manifest: upload.manifest,
      createdAt: upload.createdAt,
      updatedAt: completedAt,
    };
    await this.store.transaction(async (draft) => {
      draft.datasets ||= [];
      draft.episodes ||= [];
      draft.datasets = draft.datasets.filter((item) => item.id !== dataset.id);
      draft.datasets.push(dataset);
      draft.episodes = draft.episodes.filter((item) => item.datasetId !== dataset.id);
      for (const sequence of episodeNumbersForDataset) {
        const lerobotEpisode = lerobotEpisodes?.find((episode) => Number(episode.episodeIndex) === sequence);
        const metadata = lerobotEpisode || episodeMetadata.get(sequence) || null;
        const videoMetadata = metadata ? null : await probeLocalVideo(storage?.rootPath, sequence);
        const resolvedMetadata = metadata || videoMetadata;
        draft.episodes.push({
          id: `${dataset.id}-EP-${String(sequence).padStart(6, "0")}`,
          datasetId: dataset.id,
          jobId: dataset.jobId,
          stationId: dataset.stationId,
          sequence,
          task: lerobotEpisode?.tasks?.[0] || dataset.taskName,
          frames: Number.isInteger(Number(resolvedMetadata?.length ?? resolvedMetadata?.frames)) && Number(resolvedMetadata.length ?? resolvedMetadata.frames) > 0 ? Number(resolvedMetadata.length ?? resolvedMetadata.frames) : null,
          durationSeconds: Number.isFinite(Number(resolvedMetadata?.durationSeconds)) && Number(resolvedMetadata.durationSeconds) > 0 ? Number(resolvedMetadata.durationSeconds) : null,
          artifacts: lerobotEpisode ? {
            format: "lerobot-v3",
            dataChunkIndex: lerobotEpisode.dataChunkIndex ?? null,
            dataFileIndex: lerobotEpisode.dataFileIndex ?? null,
            datasetFromIndex: lerobotEpisode.datasetFromIndex ?? null,
            datasetToIndex: lerobotEpisode.datasetToIndex ?? null,
          } : {
            root: `episode${sequence}`,
            hdf5Path: `data/episode${sequence}.hdf5`,
            trajectoryPath: `_traj_data/episode${sequence}.pkl`,
          },
          quality: "pending",
          createdAt: completedAt,
        });
      }
      draft.uploads = (draft.uploads || []).map((item) => item.id === id ? { ...item, status: "completed", updatedAt: completedAt, error: null } : item);
      draft.quotaReservations = (draft.quotaReservations || []).filter((item) => item.uploadId !== id);
      return dataset;
    });
    return dataset;
  }

  listUploadFiles(id) {
    return this.getUpload(id).manifest.files;
  }

  async inspectDatasetForPolicy(datasetId, policyId = "lerobot_v21", { fps = null, storageMode = "video", cameraProfile = "lerobot", excludeEpisodes = null } = {}) {
    const snapshot = this.store.snapshot();
    const dataset = snapshot.datasets?.find((item) => item.id === datasetId);
    invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${datasetId} 不存在`);
    const resolvedPolicyId = String(policyId || "lerobot_v21").trim() || "lerobot_v21";
    const resolvedStorageMode = storageMode === "image" ? "image" : "video";
    const resolvedCameraProfile = cameraProfile === "openpi" ? "openpi" : "lerobot";
    const excludedList = [...new Set(
      (Array.isArray(excludeEpisodes) ? excludeEpisodes : (dataset.excludedEpisodes || []))
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 0),
    )].sort((a, b) => a - b);
    const policy = getPolicy(resolvedPolicyId);
    if (!policy) return checkPolicyRequirements(resolvedPolicyId, { format: dataset.format, files: dataset.manifest?.files || [] });
    if (dataset.storage?.backend !== "local") {
      return {
        status: "unsupported",
        code: "SOURCE_STORAGE_UNSUPPORTED",
        message: "当前转换器只能读取本地数据集，暂不支持从对象存储直接转换",
        missing: [],
        warnings: [],
        policy,
        sourceDatasetId: datasetId,
      };
    }
    const root = this.#resolveDatasetRoot(dataset);
    const scanned = await scanDatasetDirectory(root).catch(() => ({ files: [] }));
    const files = scanned.files.length ? scanned.files : (dataset.manifest?.files || []);
    const rawRobotwin = files.some(({ path }) => /^(?:data\/)?episode\d+\.hdf5$/.test(path) || /^data\/episode\d+\.hdf5$/.test(path));
    if (rawRobotwin) {
      const requestedFps = Number.isInteger(Number(fps)) && Number(fps) > 0 ? Number(fps) : null;
      const languagePolicy = ["smolvla", "pi0", "pi05", "pi0_fast"].includes(resolvedPolicyId);
      let detected;
      try {
        detected = await this.#runRobotwinHelper("inspect", [
          root,
          "--fallback-task",
          dataset.taskName || "",
          "--camera-profile",
          resolvedCameraProfile,
          ...(excludedList.length ? ["--exclude-episodes", excludedList.join(",")] : []),
          ...(languagePolicy ? ["--require-instruction"] : []),
        ].map(String));
      } catch (error) {
        return {
          status: "unsupported",
          code: "ROBOTWIN_CONVERTER_UNAVAILABLE",
          message: "未找到可读取 RoboTwin HDF5 并写入 LeRobot v2.1 的 Python 环境",
          missing: ["h5py、numpy、opencv、Pillow、pyarrow 转换依赖"],
          warnings: [],
          policy,
          sourceDatasetId: datasetId,
          sourceType: "robotwin-hdf5",
          targetFormat: "lerobot-v2.1",
          storageMode: resolvedStorageMode,
          cameraProfile: resolvedCameraProfile,
          adapter: "robotwin-hdf5->lerobot-v2.1",
          converterError: error?.message || String(error),
        };
      }
      const missing = detected.issues || [];
      let effectiveFps = requestedFps;
      if (detected.status === "compatible" && !effectiveFps) {
        const firstVideo = files.find(({ path }) => /^video\/episode\d+\.mp4$/i.test(path));
        effectiveFps = await probeLocalVideoFps(root, firstVideo?.path);
        if (!effectiveFps) missing.push("转换参数 fps（无法从仿真视频读取有效帧率）");
      }
      return {
        status: missing.length ? "unsupported" : "compatible",
        code: missing.length
          ? (detected.status !== "compatible" ? "ROBOTWIN_DATA_INVALID" : "FPS_REQUIRED")
          : null,
        message: missing.length
          ? `当前 RoboTwin 仿真数据不能转换为 ${policy.label}`
          : `当前 RoboTwin 仿真数据可以转换为 ${policy.label}（LeRobot v2.1 / ${resolvedStorageMode === "video" ? "MP4 视频" : "Parquet 内嵌图像"}）`,
        missing,
        warnings: detected.warnings || [],
        policy,
        sourceDatasetId: datasetId,
        sourceType: "robotwin-hdf5",
        targetFormat: "lerobot-v2.1",
        storageMode: resolvedStorageMode,
        cameraProfile: resolvedCameraProfile,
        adapter: "robotwin-hdf5->lerobot-v2.1",
        sourceRoot: root,
        requiredFps: true,
        fps: effectiveFps,
        fpsSource: requestedFps ? "request" : effectiveFps ? "video" : null,
        episodeCount: detected.episodeCount || 0,
        detectedInfo: {
          totalEpisodes: detected.episodeCount || 0,
          totalFrames: detected.totalFrames || 0,
          actionDimension: detected.actionDimension || null,
          cameras: detected.cameras || [],
          imageShapes: detected.imageShapes || {},
          stateSemantics: detected.stateSemantics,
          actionSemantics: detected.actionSemantics,
        },
        detectedFeatures: ["action", "observation.state", ...(detected.cameras || []).map((camera) => `observation.images.${camera}`)],
      };
    }
    let info = {};
    try {
      info = JSON.parse(await readFile(join(root, "meta", "info.json"), "utf8"));
    } catch {
      // 让统一契约检查返回缺失的 meta/info.json，而不是隐式合成特征。
    }
    const detectedFormat = dataset.format || dataset.manifest?.format || (info.codebase_version === "v2.1" ? "lerobot-v2.1" : info.codebase_version === "v3.0" ? "lerobot-v3" : null);
    const isRealLerobotV3 = detectedFormat === "lerobot-v3"
      && String(info.codebase_version || "").startsWith("v3")
      && files.some(({ path }) => /^meta\/episodes\/.+\.parquet$/i.test(path));
    if (isRealLerobotV3) {
      let detected;
      try {
        detected = await this.#runRobotwinHelper("inspect", [
          root,
          "--camera-profile",
          resolvedCameraProfile,
          ...(excludedList.length ? ["--exclude-episodes", excludedList.join(",")] : []),
        ].map(String), { script: lerobotV3ToV21Script, python: this.lerobotPython });
      } catch (error) {
        return {
          status: "unsupported",
          code: "LEROBOT_V3_CONVERTER_UNAVAILABLE",
          message: "未找到可读取真机 LeRobot v3 并导出 LeRobot v2.1 的 Python 环境",
          missing: ["pyav、numpy、Pillow、pyarrow、ffmpeg 转换依赖"],
          warnings: [],
          policy,
          sourceDatasetId: datasetId,
          sourceType: "lerobot-v3",
          targetFormat: "lerobot-v2.1",
          storageMode: resolvedStorageMode,
          cameraProfile: resolvedCameraProfile,
          adapter: "lerobot-v3->lerobot-v2.1",
          converterError: error?.message || String(error),
        };
      }
      const missing = detected.issues || [];
      const effectiveFps = (Number.isInteger(Number(fps)) && Number(fps) > 0 ? Number(fps) : null) || detected.fps || Number(info.fps) || 30;
      return {
        status: missing.length ? "unsupported" : "compatible",
        code: missing.length ? "LEROBOT_V3_DATA_INVALID" : null,
        message: missing.length
          ? `当前真机 LeRobot v3 数据不能导出为 ${policy.label}`
          : `当前真机 LeRobot v3 数据可清洗并导出为 ${policy.label}（LeRobot v2.1 / ${resolvedStorageMode === "video" ? "H.264 MP4" : "Parquet 内嵌图像"}）`,
        missing,
        warnings: detected.warnings || [],
        policy,
        sourceDatasetId: datasetId,
        sourceType: "lerobot-v3",
        targetFormat: "lerobot-v2.1",
        storageMode: resolvedStorageMode,
        cameraProfile: resolvedCameraProfile,
        adapter: "lerobot-v3->lerobot-v2.1",
        sourceFormat: "lerobot-v3",
        sourceRoot: root,
        requiredFps: false,
        fps: effectiveFps,
        fpsSource: fps ? "request" : "info.json",
        episodeCount: detected.episodeCount || 0,
        detectedInfo: {
          totalEpisodes: detected.episodeCount || 0,
          totalFrames: detected.totalFrames || 0,
          actionDimension: detected.actionDimension || null,
          cameras: detected.cameras || [],
          imageShapes: detected.imageShapes || {},
        },
        detectedFeatures: ["action", "observation.state", ...(detected.cameras || []).map((camera) => `observation.images.${camera}`)],
      };
    }
    const result = checkPolicyRequirements(resolvedPolicyId, {
      format: detectedFormat,
      info,
      files,
    });
    return {
      ...result,
      sourceDatasetId: datasetId,
      sourceType: detectedFormat || "lerobot-v3",
      targetFormat: detectedFormat || "lerobot-v2.1",
      storageMode: resolvedStorageMode,
      cameraProfile: resolvedCameraProfile,
      adapter: `${detectedFormat || "lerobot-v3"}-copy`,
      sourceFormat: detectedFormat,
      sourceRoot: root,
      episodeCount: dataset.episodeCount || 0,
      detectedInfo: {
        totalEpisodes: Number.isInteger(Number(info.total_episodes)) ? Number(info.total_episodes) : null,
        totalFrames: Number.isInteger(Number(info.total_frames)) ? Number(info.total_frames) : null,
      },
    };
  }

  async convertDataset({ sourceDatasetId, outputDatasetId, conversionId, policyId = "lerobot_v21", jobId, fps = null, storageMode = "video", cameraProfile = "lerobot", excludeEpisodes = null, trimIdle = false, taskOverride = null, requestedBy = null, requestedByName = null, onProgress = null }) {
    const resolvedPolicyId = String(policyId || "lerobot_v21").trim() || "lerobot_v21";
    const resolvedStorageMode = storageMode === "image" ? "image" : "video";
    const resolvedCameraProfile = cameraProfile === "openpi" ? "openpi" : "lerobot";
    const preflight = await this.inspectDatasetForPolicy(sourceDatasetId, resolvedPolicyId, {
      fps,
      storageMode: resolvedStorageMode,
      cameraProfile: resolvedCameraProfile,
      excludeEpisodes,
    });
    invariant(preflight.status === "compatible", 422, preflight.code || "DATASET_NOT_CONVERTIBLE", preflight.message, {
      sourceDatasetId,
      policyId: resolvedPolicyId,
      missing: preflight.missing,
      warnings: preflight.warnings,
    });
    const policy = getPolicy(resolvedPolicyId);
    const source = this.store.snapshot().datasets.find((item) => item.id === sourceDatasetId);
    const excludedList = [...new Set(
      (Array.isArray(excludeEpisodes) ? excludeEpisodes : (source.excludedEpisodes || []))
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 0),
    )].sort((a, b) => a - b);
    const effectiveFps = preflight.fps || (Number.isInteger(Number(fps)) && Number(fps) > 0 ? Number(fps) : null);
    invariant(!preflight.requiredFps || effectiveFps, 422, "FPS_REQUIRED", "无法从 RoboTwin 仿真视频读取有效帧率，请提供转换 FPS");
    const sourceRoot = this.#resolveDatasetRoot(source);
    const sourceManifest = await scanDatasetDirectory(sourceRoot);
    const rawRobotwin = preflight.sourceType === "robotwin-hdf5";
    const convertRealV3 = preflight.adapter === "lerobot-v3->lerobot-v2.1";
    const targetFormat = (rawRobotwin || convertRealV3) ? "lerobot-v2.1" : (preflight.targetFormat || source.format || "lerobot-v3");
    const copyBytes = Number(source.manifest?.totalBytes || sourceManifest.totalBytes || 0);
    await this.#assertFilesystemFree(copyBytes);
    await this.store.transaction((draft) => {
      this.#assertQuota(draft, copyBytes);
      return null;
    });
    const targetId = safeDatasetId(outputDatasetId);
    const targetRoot = join(this.derivedRoot, targetId);
    await mkdir(this.derivedRoot, { recursive: true });
    invariant(!(await stat(targetRoot).catch(() => null)), 409, "DERIVED_DATASET_EXISTS", `转换产物目录 ${targetId} 已存在`);
    let converterResult = null;
    if (rawRobotwin) {
      const languagePolicy = ["smolvla", "pi0", "pi05", "pi0_fast"].includes(resolvedPolicyId);
      try {
        converterResult = await this.#runRobotwinHelper("convert", [
          sourceRoot,
          targetRoot,
          "--repo-id",
          `local/${targetId}`,
          "--fps",
          String(effectiveFps),
          "--fallback-task",
          source.taskName || "",
          "--storage-mode",
          resolvedStorageMode,
          "--camera-profile",
          resolvedCameraProfile,
          ...(excludedList.length ? ["--exclude-episodes", excludedList.join(",")] : []),
          ...(languagePolicy ? ["--require-instruction"] : []),
        ].map(String), { python: this.lerobotPython, onProgress });
      } catch (error) {
        await rm(targetRoot, { recursive: true, force: true });
        const cause = error?.message || String(error);
        invariant(false, 500, "ROBOTWIN_CONVERSION_FAILED", `RoboTwin 仿真数据转换失败：${cause}`, { cause });
      }
    } else if (convertRealV3) {
      try {
        converterResult = await this.#runRobotwinHelper("convert", [
          sourceRoot,
          targetRoot,
          "--repo-id",
          `local/${targetId}`,
          ...(effectiveFps ? ["--fps", String(effectiveFps)] : []),
          "--storage-mode",
          resolvedStorageMode,
          "--camera-profile",
          resolvedCameraProfile,
          ...(excludedList.length ? ["--exclude-episodes", excludedList.join(",")] : []),
          ...(trimIdle ? ["--trim-idle"] : []),
          ...(taskOverride && String(taskOverride).trim() ? ["--task-override", String(taskOverride).trim()] : []),
        ].map(String), { script: lerobotV3ToV21Script, python: this.lerobotPython, onProgress });
      } catch (error) {
        await rm(targetRoot, { recursive: true, force: true });
        const cause = error?.message || String(error);
        invariant(false, 500, "LEROBOT_V3_CONVERSION_FAILED", `真机 LeRobot v3 清洗导出失败：${cause}`, { cause });
      }
    } else {
      await cp(sourceRoot, targetRoot, { recursive: true, errorOnExist: true });
    }
    const copiedManifest = await scanDatasetDirectory(targetRoot);
    let copiedInfo = {};
    try {
      copiedInfo = JSON.parse(await readFile(join(targetRoot, "meta", "info.json"), "utf8"));
    } catch {
      // 二次检查会把复制后缺少 info.json 的异常转换成明确失败。
    }
    const postflight = checkPolicyRequirements(resolvedPolicyId, {
      format: targetFormat,
      info: copiedInfo,
      files: copiedManifest.files,
    });
    if ((rawRobotwin || convertRealV3) && converterResult?.status !== "compatible") {
      await rm(targetRoot, { recursive: true, force: true });
      invariant(false, 500, "CONVERSION_OUTPUT_INVALID", "转换器返回的闭环校验未通过", { converter: converterResult });
    }
    if (postflight.status !== "compatible") {
      await rm(targetRoot, { recursive: true, force: true });
    }
    invariant(postflight.status === "compatible", 500, "CONVERSION_OUTPUT_INVALID", "转换产物的最终检查未通过", {
      missing: postflight.missing,
      warnings: postflight.warnings,
    });
    const conversionManifest = {
      schemaVersion: 2,
      conversionId,
      sourceDatasetId,
      outputDatasetId: targetId,
      strategy: resolvedPolicyId,
      lerobotPolicy: policy.lerobotPolicy,
      targetFormat,
      storageMode: resolvedStorageMode,
      cameraProfile: resolvedCameraProfile,
      policyCatalogVersion: targetFormat,
      sourceFormat: source.format || source.manifest?.format || null,
      sourceType: preflight.sourceType,
      adapter: preflight.adapter,
      fps: effectiveFps,
      convertedAt: isoNow(),
      validation: {
        status: postflight.status,
        preflight: { status: preflight.status, missing: preflight.missing, warnings: preflight.warnings },
        postflight: { status: postflight.status, missing: postflight.missing, warnings: postflight.warnings },
        missing: preflight.missing,
        warnings: preflight.warnings,
        detectedFeatures: preflight.detectedFeatures,
        converter: converterResult,
      },
      storage: { rootPath: targetRoot, isolatedFromSource: true },
    };
    await mkdir(join(targetRoot, "meta"), { recursive: true });
    await writeFile(join(targetRoot, "meta", "htstation_conversion.json"), `${JSON.stringify(conversionManifest, null, 2)}\n`, "utf8");
    const manifest = await scanDatasetDirectory(targetRoot);
    const createdAt = isoNow();
    const convertedEpisodesInfo = converterResult?.sourceInspection?.episodes || [];
    const dataset = {
      id: targetId,
      jobId,
      sourceDatasetId,
      conversionId,
      name: `${source.name || source.taskName || sourceDatasetId} · ${policy.label}`,
      strategy: resolvedPolicyId,
      provider: "lerobot",
      format: targetFormat,
      requestedBy,
      requestedByName,
      status: "ready",
      taskName: source.taskName || null,
      taskConfig: `converted:${resolvedPolicyId}`,
      episodeCount: converterResult?.totalEpisodes ?? source.episodeCount ?? 0,
      storage: { backend: "local", rootPath: targetRoot, class: "derived" },
      manifest: { ...manifest, format: targetFormat, conversion: conversionManifest },
      createdAt,
      updatedAt: createdAt,
    };
    await this.store.transaction((draft) => {
      draft.datasets ||= [];
      draft.episodes ||= [];
      draft.datasets.push(dataset);
      const sourceEpisodes = draft.episodes.filter((item) => item.datasetId === sourceDatasetId);
      const bySequence = new Map(sourceEpisodes.map((item) => [Number(item.sequence), item]));
      const convertedV3Episodes = convertRealV3 && Array.isArray(converterResult?.episodes) ? converterResult.episodes : [];
      if (rawRobotwin && convertedEpisodesInfo.length) {
        convertedEpisodesInfo.forEach((epInfo, episodeIndex) => {
          const sourceEp = bySequence.get(Number(epInfo.sequence)) || {};
          const convertedFrames = Number(epInfo.convertedFrames) || sourceEp.frames || 0;
          const durationSeconds = effectiveFps > 0 && convertedFrames > 0 ? Number((convertedFrames / effectiveFps).toFixed(2)) : sourceEp.durationSeconds || null;
          draft.episodes.push({
            ...structuredClone(sourceEp),
            id: `${targetId}-EP-${String(episodeIndex).padStart(6, "0")}`,
            datasetId: targetId,
            jobId,
            stationId: null,
            sequence: episodeIndex,
            task: sourceEp.task || source.taskName || null,
            frames: convertedFrames,
            durationSeconds,
            status: "ready",
            createdAt,
            artifacts: {
              format: targetFormat,
              episodeIndex,
              sourceSequence: Number(epInfo.sequence),
              dataChunkIndex: Math.floor(episodeIndex / 1000),
              storageMode: resolvedStorageMode,
              cameraProfile: resolvedCameraProfile,
              derivedFromDatasetId: sourceDatasetId,
              conversionId,
              strategy: resolvedPolicyId,
            },
          });
        });
      } else if (convertedV3Episodes.length) {
        convertedV3Episodes.forEach((epInfo, episodeIndex) => {
          const srcSeq = Number(epInfo.source_episode_index ?? episodeIndex);
          const sourceEp = bySequence.get(srcSeq) || {};
          const convertedFrames = Number(epInfo.length) || sourceEp.frames || 0;
          const durationSeconds = effectiveFps > 0 && convertedFrames > 0 ? Number((convertedFrames / effectiveFps).toFixed(2)) : sourceEp.durationSeconds || null;
          draft.episodes.push({
            ...structuredClone(sourceEp),
            id: `${targetId}-EP-${String(episodeIndex).padStart(6, "0")}`,
            datasetId: targetId,
            jobId,
            stationId: null,
            sequence: episodeIndex,
            task: epInfo.tasks?.[0] || sourceEp.task || source.taskName || null,
            frames: convertedFrames,
            durationSeconds,
            status: "ready",
            createdAt,
            artifacts: {
              format: targetFormat,
              episodeIndex,
              sourceSequence: srcSeq,
              dataChunkIndex: Math.floor(episodeIndex / 1000),
              storageMode: resolvedStorageMode,
              cameraProfile: resolvedCameraProfile,
              derivedFromDatasetId: sourceDatasetId,
              conversionId,
              strategy: resolvedPolicyId,
            },
          });
        });
      } else {
        for (const episode of sourceEpisodes) {
          draft.episodes.push({
            ...structuredClone(episode),
            id: `${targetId}-EP-${String(episode.sequence).padStart(6, "0")}`,
            datasetId: targetId,
            jobId,
            stationId: null,
            createdAt,
            artifacts: { ...(episode.artifacts || {}), format: targetFormat, derivedFromDatasetId: sourceDatasetId, conversionId, strategy: resolvedPolicyId },
          });
        }
      }
      return dataset;
    });
    return dataset;
  }

  async inspectEpisode(episodeId, { python = process.env.HTSTATION_ROBOTWIN_PYTHON || process.env.PYTHON || "python3" } = {}) {
    const snapshot = this.store.snapshot();
    const episode = snapshot.episodes?.find((item) => item.id === episodeId);
    invariant(episode, 404, "EPISODE_NOT_FOUND", `轨迹 ${episodeId} 不存在`);
    const dataset = snapshot.datasets?.find((item) => item.id === episode.datasetId);
    const unavailable = { episodeId, expected: [], actual: [], expectedFrames: 0, actualFrames: 0, available: false, reason: "电机数据不可用" };
    if (!dataset || dataset.storage?.backend !== "local") return unavailable;
    const root = resolve(dataset.storage.rootPath || join(this.datasetRoot, dataset.id));
    const candidates = this.#pythonCandidates(python);
    const episodeFormat = episode.artifacts?.format || dataset.format;
    if (episodeFormat === "lerobot-v3" || episodeFormat === "lerobot-v2.1") {
      const targetEpisodeIndex = episode.artifacts?.episodeIndex ?? episode.sequence;
      let lastError = null;
      for (const candidate of candidates) {
        try {
          const { stdout } = await execFileAsync(candidate, ["-u", lerobotEpisodeInspectScript, root, String(targetEpisodeIndex)], { timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
          const result = JSON.parse(stdout);
          return { episodeId, ...result, available: Boolean(result.expected?.length || result.actual?.length) };
        } catch (error) {
          lastError = error;
        }
      }
      return { ...unavailable, reason: lastError?.message || unavailable.reason };
    }
    const relativePath = episode.artifacts?.hdf5Path || `data/episode${episode.sequence}.hdf5`;
    const hdf5Path = join(root, safeRelativePath(relativePath));
    let lastError = null;
    for (const candidate of candidates) {
      try {
        const { stdout } = await execFileAsync(candidate, ["-u", episodeInspectScript, hdf5Path], { timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
        const result = JSON.parse(stdout);
        return { episodeId, ...result, available: Boolean(result.expected?.length || result.actual?.length) };
      } catch (error) {
        lastError = error;
      }
    }
    return { ...unavailable, reason: lastError?.message || unavailable.reason };
  }

  async cleanupExpired({ now = Date.now(), uploadTtlMs = this.uploadTtlMs, recycleTtlMs = this.recycleTtlMs, dryRun = false, actorId = "system" } = {}) {
    const snapshot = this.store.snapshot();
    const expiredUploads = (snapshot.uploads || []).filter((upload) => upload.status !== "completed"
      && now - new Date(upload.updatedAt || upload.createdAt || 0).getTime() >= uploadTtlMs);
    const expiredRecycle = (snapshot.recycleBin || []).filter((item) => now - new Date(item.deletedAt || 0).getTime() >= recycleTtlMs);
    const orphanUploadDirs = [];
    for (const entry of await readdir(this.uploadRoot, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue;
      if (!snapshot.uploads?.some((upload) => upload.id === entry.name)) orphanUploadDirs.push(entry.name);
    }
    if (!dryRun) {
      for (const upload of expiredUploads) await rm(join(this.uploadRoot, upload.id), { recursive: true, force: true });
      for (const id of orphanUploadDirs) await rm(join(this.uploadRoot, id), { recursive: true, force: true });
      for (const item of expiredRecycle) {
        if (item.storage?.backend === "s3") {
          for (const object of await this.objectStorage.list(item.storage.prefix)) await this.objectStorage.delete(object.key);
        } else if (item.path) await rm(item.path, { recursive: true, force: true });
      }
      await this.store.transaction((draft) => {
        draft.uploads = (draft.uploads || []).filter((upload) => !expiredUploads.some((item) => item.id === upload.id));
        draft.quotaReservations = (draft.quotaReservations || []).filter((item) => !expiredUploads.some((upload) => upload.id === item.uploadId));
        draft.recycleBin = (draft.recycleBin || []).filter((item) => !expiredRecycle.some((expired) => expired.id === item.id));
        draft.auditLogs ||= [];
        draft.auditLogs.push({ id: randomUUID(), action: "storage.lifecycle.cleaned", actorId, targetId: null, createdAt: isoNow(), data: {
          expiredUploadIds: expiredUploads.map((item) => item.id),
          expiredRecycleIds: expiredRecycle.map((item) => item.id),
          orphanUploadDirs,
        } });
        return null;
      });
    }
    return {
      dryRun,
      expiredUploads: expiredUploads.map((item) => item.id),
      expiredRecycle: expiredRecycle.map((item) => item.id),
      orphanUploadDirs,
    };
  }

  async scanConsistency({ persist = true, actorId = "system" } = {}) {
    const snapshot = this.store.snapshot();
    const issues = [];
    for (const dataset of snapshot.datasets || []) {
      const root = dataset.storage?.backend === "s3" ? null : this.#resolveDatasetRoot(dataset);
      if (dataset.storage?.backend !== "s3") {
        const rootExists = await stat(root).catch(() => null);
        if (!rootExists?.isDirectory()) {
          issues.push({ type: "dataset_missing", datasetId: dataset.id, path: root });
          continue;
        }
      }
      for (const file of dataset.manifest?.files || []) {
        const digest = dataset.storage?.backend === "s3"
          ? await hashStream(await this.objectStorage.get(`${dataset.storage.prefix}${file.path}`)).catch(() => null)
          : await hashFile(join(root, file.path)).catch(() => null);
        if (!digest) issues.push({ type: "file_missing", datasetId: dataset.id, path: file.path });
        else if (digest.sizeBytes !== file.sizeBytes || (file.sha256 && digest.sha256 !== file.sha256)) {
          issues.push({ type: "file_mismatch", datasetId: dataset.id, path: file.path, expected: file, actual: digest });
        }
      }
    }
    const knownRoots = new Set((snapshot.datasets || []).map((dataset) => safeDatasetId(dataset.id)));
    for (const entry of await readdir(this.datasetRoot, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && !knownRoots.has(entry.name)) issues.push({ type: "orphan_dataset_directory", path: join(this.datasetRoot, entry.name) });
    }
    const report = { id: randomUUID(), createdAt: isoNow(), issueCount: issues.length, issues };
    if (persist) await this.store.transaction((draft) => {
      draft.consistencyReports ||= [];
      draft.consistencyReports.push(report);
      if (draft.consistencyReports.length > 50) draft.consistencyReports.splice(0, draft.consistencyReports.length - 50);
      draft.auditLogs ||= [];
      draft.auditLogs.push({ id: randomUUID(), action: "storage.consistency.scanned", actorId, targetId: null, createdAt: report.createdAt, data: { issueCount: report.issueCount } });
      return null;
    });
    return report;
  }

  async restoreDatasetFromRecycleBin(recycleId, restoredBy = "system") {
    const item = this.store.snapshot().recycleBin?.find((entry) => entry.id === recycleId);
    invariant(item, 404, "RECYCLE_ITEM_NOT_FOUND", `回收站项目 ${recycleId} 不存在`);
    const target = join(this.datasetRoot, safeDatasetId(item.dataset.id));
    invariant(!(await stat(target).catch(() => null)), 409, "DATASET_EXISTS", "目标数据集已存在，不能恢复");
    await mkdir(this.datasetRoot, { recursive: true });
    if (item.storage?.backend !== "s3") await rename(item.path, target);
    const restored = { ...item.dataset, status: "ready", storage: { ...(item.dataset.storage || {}), backend: "local", rootPath: target }, updatedAt: isoNow() };
    await this.store.transaction((draft) => {
      draft.datasets ||= [];
      draft.datasets.push(restored);
      draft.recycleBin = (draft.recycleBin || []).filter((entry) => entry.id !== recycleId);
      draft.auditLogs ||= [];
      draft.auditLogs.push({ id: randomUUID(), action: "dataset.restored", actorId: restoredBy, targetId: restored.id, createdAt: isoNow(), data: { recycleId } });
      return null;
    });
    return restored;
  }

  listRecycleBin() {
    return (this.store.snapshot().recycleBin || []).map((item) => ({
      id: item.id,
      datasetId: item.dataset?.id || null,
      name: item.dataset?.name || item.dataset?.id || item.id,
      deletedAt: item.deletedAt,
      deletedBy: item.deletedBy,
      storage: item.storage || item.dataset?.storage || null,
    }));
  }

  listConsistencyReports() {
    return structuredClone(this.store.snapshot().consistencyReports || []).reverse();
  }

  listDatasetFiles(id) {
    const dataset = this.store.snapshot().datasets?.find((item) => item.id === id);
    invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${id} 不存在`);
    return dataset.manifest?.files || [];
  }

  async renameDataset(id, name, renamedBy) {
    const nextName = typeof name === "string" ? name.trim() : "";
    invariant(nextName, 400, "NAME_REQUIRED", "数据集名称不能为空");
    invariant(nextName.length <= 128, 400, "NAME_TOO_LONG", "数据集名称不能超过 128 个字符");
    return this.store.transaction((draft) => {
      const dataset = draft.datasets?.find((item) => item.id === id);
      invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${id} 不存在`);
      const previousName = dataset.name || dataset.id;
      dataset.name = nextName;
      dataset.updatedAt = isoNow();
      draft.auditLogs ||= [];
      draft.auditLogs.push({
        id: randomUUID(),
        action: "dataset.renamed",
        actorId: renamedBy,
        targetId: id,
        createdAt: isoNow(),
        data: { previousName, name: nextName },
      });
      return dataset;
    });
  }

  async deleteDataset(id, deletedBy) {
    const snapshot = this.store.snapshot();
    const dataset = snapshot.datasets?.find((item) => item.id === id);
    invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${id} 不存在`);
    const derived = snapshot.datasets?.filter((item) => item.sourceDatasetId === id) || [];
    invariant(!derived.length, 409, "DATASET_HAS_DERIVED", "源数据集仍有策略转换产物，不能删除；请先删除转换产物");
    const activeJob = snapshot.jobs?.find((job) => job.datasetId === id && ["queued", "preparing", "running", "uploading", "stopping"].includes(job.status));
    invariant(!activeJob, 409, "DATASET_IN_USE", "数据集仍关联活动任务，不能删除");
    const rootPath = this.#resolveDatasetRoot(dataset);
    const recycleId = `RB-${new Date().toISOString().slice(2, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8).toUpperCase()}`;
    const recyclePath = dataset.storage?.backend === "s3" ? null : join(this.recycleRoot, recycleId);
    if (recyclePath) {
      await mkdir(this.recycleRoot, { recursive: true });
      await rename(rootPath, recyclePath).catch(async (error) => {
        if (error.code === "ENOENT") return;
        throw error;
      });
    }
    await this.store.transaction((draft) => {
      draft.datasets = (draft.datasets || []).filter((item) => item.id !== id);
      draft.episodes = (draft.episodes || []).filter((item) => item.datasetId !== id);
      draft.recycleBin ||= [];
      draft.recycleBin.push({ id: recycleId, dataset: { ...dataset, status: "deleted" }, storage: dataset.storage, path: recyclePath, deletedAt: isoNow(), deletedBy });
      draft.auditLogs ||= [];
      draft.auditLogs.push({ id: randomUUID(), action: "dataset.deleted", actorId: deletedBy, targetId: id, createdAt: isoNow() });
      return null;
    });
    return { datasetId: id, deleted: true };
  }

  async deleteEpisode(id, deletedBy) {
    const episode = this.store.snapshot().episodes?.find((item) => item.id === id);
    invariant(episode, 404, "EPISODE_NOT_FOUND", `轨迹 ${id} 不存在`);
    await this.store.transaction((draft) => {
      draft.episodes = (draft.episodes || []).filter((item) => item.id !== id);
      const dataset = draft.datasets?.find((item) => item.id === episode.datasetId);
      if (dataset) {
        dataset.episodeCount = draft.episodes.filter((item) => item.datasetId === episode.datasetId).length;
        dataset.updatedAt = isoNow();
      }
      draft.auditLogs ||= [];
      draft.auditLogs.push({ id: randomUUID(), action: "episode.deleted", actorId: deletedBy, targetId: id, createdAt: isoNow() });
      return null;
    });
    return { episodeId: id, datasetId: episode.datasetId, deleted: true };
  }

  async createDatasetArchive(id) {
    const dataset = this.store.snapshot().datasets?.find((item) => item.id === id);
    invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${id} 不存在`);
    let root = this.#resolveDatasetRoot(dataset);
    let temporaryRoot = null;
    if (dataset.storage?.backend === "s3") {
      temporaryRoot = await mkdtemp(join(this.dataRoot, "archive-staging-"));
      root = temporaryRoot;
      for (const file of dataset.manifest?.files || []) {
        const target = join(temporaryRoot, file.path);
        await mkdir(dirname(target), { recursive: true });
        await pipeline(await this.objectStorage.get(`${dataset.storage.prefix}${file.path}`), createWriteStream(target));
      }
    }
    const files = dataset.manifest?.files || [];
    invariant(files.length > 0, 409, "DATASET_FILES_EMPTY", "该数据集没有可下载文件");
    await mkdir(join(this.dataRoot, "archives"), { recursive: true });
    const archivePath = join(this.dataRoot, "archives", `${safeDatasetId(id)}.zip`);
    await rm(archivePath, { force: true });
    try {
      await new Promise((resolveArchive, rejectArchive) => {
        const child = spawn("zip", ["-q", "-9", archivePath, "-@"], { cwd: root });
        let stderr = "";
        child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
        child.on("error", rejectArchive);
        child.on("close", (code) => code === 0 ? resolveArchive() : rejectArchive(new Error(stderr || `zip 退出码 ${code}`)));
        child.stdin.on("error", rejectArchive);
        for (const file of files) child.stdin.write(`${file.path}\n`);
        child.stdin.end();
      });
    } finally {
      if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
    }
    return { path: archivePath, filename: `${dataset.name || id}.zip` };
  }

  async getDatasetFile(id, relativePath) {
    const dataset = this.store.snapshot().datasets?.find((item) => item.id === id);
    invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${id} 不存在`);
    const path = safeRelativePath(relativePath);
    const file = dataset.manifest?.files.find((item) => item.path === path);
    invariant(file, 404, "FILE_NOT_FOUND", `文件 ${path} 不存在`);
    if (dataset.storage?.backend === "s3") {
      const key = `${dataset.storage.prefix}${path}`;
      return { stream: await this.objectStorage.get(key), sizeBytes: file.sizeBytes, path };
    }
    const filePath = this.datasetFilePath(id, path);
    return { stream: createReadStream(filePath), sizeBytes: file.sizeBytes, path, filePath };
  }

  datasetFilePath(id, relativePath) {
    const dataset = this.store.snapshot().datasets?.find((item) => item.id === id);
    invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${id} 不存在`);
    invariant(dataset.storage?.backend !== "s3", 409, "REMOTE_STORAGE_FILE", "该数据集存储在对象存储中，请通过流式接口读取");
    const path = safeRelativePath(relativePath);
    invariant(dataset.manifest?.files.some((file) => file.path === path), 404, "FILE_NOT_FOUND", `文件 ${path} 不存在`);
    const root = this.#resolveDatasetRoot(dataset);
    const filePath = resolve(join(root, path));
    invariant(isPathWithin(filePath, root), 400, "INVALID_FILE_PATH", "文件路径无效");
    return filePath;
  }

  async scan(root) {
    return scanDatasetDirectory(root);
  }
}
