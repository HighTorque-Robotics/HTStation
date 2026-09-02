import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { spawn } from "node:child_process";
import { appendFile, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, join, normalize, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { invariant } from "./errors.mjs";
import { hashAgentToken } from "./auth-service.mjs";

const excludedDirectories = new Set([".cache"]);
const maxUploadChunkBytes = 32 * 1024 * 1024;
const isoNow = () => new Date().toISOString();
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
  constructor({ store, dataRoot }) {
    this.store = store;
    this.dataRoot = resolve(dataRoot);
    this.legacyDataRoot = join(dirname(this.dataRoot), ".data");
    this.uploadRoot = join(this.dataRoot, "uploads");
    this.datasetRoot = join(this.dataRoot, "datasets");
    this.cancelledUploads = new Set();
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
          requestedBy,
          requestedByName,
          status: "uploading",
          manifest: { ...input.manifest, files },
          manifestFingerprint: manifestFingerprint(files),
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        draft.uploads.push(record);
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
    const finalExists = await stat(finalPath).catch(() => null);
    if (!finalExists) await rename(staging, finalPath);
    const episodeNumbersForDataset = episodeNumbers(upload.manifest.files);
    const completedAt = isoNow();
    const requester = resolveDatasetRequester(this.store.snapshot(), upload);
    const dataset = {
      id: upload.datasetId,
      jobId: upload.jobId || null,
      stationId: upload.stationId || null,
      name: upload.name,
      provider: "local",
      requestedBy: requester.requestedBy,
      requestedByName: requester.requestedByName,
      status: "ready",
      taskName: upload.taskName,
      taskConfig: upload.taskConfig,
      episodeCount: episodeNumbersForDataset.length,
      storage: { backend: "local", rootPath: finalPath },
      manifest: upload.manifest,
      createdAt: upload.createdAt,
      updatedAt: completedAt,
    };
    await this.store.transaction((draft) => {
      draft.datasets ||= [];
      draft.episodes ||= [];
      draft.datasets = draft.datasets.filter((item) => item.id !== dataset.id);
      draft.datasets.push(dataset);
      draft.episodes = draft.episodes.filter((item) => item.datasetId !== dataset.id);
      episodeNumbersForDataset.forEach((sequence) => draft.episodes.push({
        id: `${dataset.id}-EP-${String(sequence).padStart(6, "0")}`,
        datasetId: dataset.id,
        jobId: dataset.jobId,
        stationId: dataset.stationId,
        sequence,
        artifacts: {
          root: `episode${sequence}`,
          hdf5Path: `data/episode${sequence}.hdf5`,
          trajectoryPath: `_traj_data/episode${sequence}.pkl`,
        },
        quality: "pending",
        createdAt: completedAt,
      }));
      draft.uploads = (draft.uploads || []).map((item) => item.id === id ? { ...item, status: "completed", updatedAt: completedAt, error: null } : item);
      return dataset;
    });
    return dataset;
  }

  listUploadFiles(id) {
    return this.getUpload(id).manifest.files;
  }

  listDatasetFiles(id) {
    const dataset = this.store.snapshot().datasets?.find((item) => item.id === id);
    invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${id} 不存在`);
    return dataset.manifest?.files || [];
  }

  async deleteDataset(id, deletedBy) {
    const dataset = this.store.snapshot().datasets?.find((item) => item.id === id);
    invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${id} 不存在`);
    const activeJob = this.store.snapshot().jobs?.find((job) => job.datasetId === id && ["queued", "preparing", "running", "uploading", "stopping"].includes(job.status));
    invariant(!activeJob, 409, "DATASET_IN_USE", "数据集仍关联活动任务，不能删除");
    const rootPath = this.#resolveDatasetRoot(dataset);
    await rm(rootPath, { recursive: true, force: true });
    await this.store.transaction((draft) => {
      draft.datasets = (draft.datasets || []).filter((item) => item.id !== id);
      draft.episodes = (draft.episodes || []).filter((item) => item.datasetId !== id);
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
    const root = this.#resolveDatasetRoot(dataset);
    const files = dataset.manifest?.files || [];
    invariant(files.length > 0, 409, "DATASET_FILES_EMPTY", "该数据集没有可下载文件");
    await mkdir(join(this.dataRoot, "archives"), { recursive: true });
    const archivePath = join(this.dataRoot, "archives", `${safeDatasetId(id)}.zip`);
    await rm(archivePath, { force: true });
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
    return { path: archivePath, filename: `${dataset.name || id}.zip` };
  }

  datasetFilePath(id, relativePath) {
    const dataset = this.store.snapshot().datasets?.find((item) => item.id === id);
    invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${id} 不存在`);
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
