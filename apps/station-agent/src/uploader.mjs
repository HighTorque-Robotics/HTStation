import { createWriteStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { scanDatasetDirectory } from "../../api/src/data-service.mjs";

const defaultChunkSizeBytes = 8 * 1024 * 1024;
const defaultMaxRetries = 5;
const defaultRetryBaseMs = 1000;
const retryableHttpStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);

const wait = (durationMs) => new Promise((resolve) => setTimeout(resolve, durationMs));

class UploadRequestError extends Error {
  constructor(message, { status = null, code = "REQUEST_FAILED", details = undefined } = {}) {
    super(message);
    this.name = "UploadRequestError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const jsonRequest = async (fetchImpl, url, token, method, body) => {
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-HTStation-Agent-Token": token,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    throw new UploadRequestError(error instanceof Error ? error.message : String(error));
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new UploadRequestError(payload?.error?.message || `请求失败：HTTP ${response.status}`, {
      status: response.status,
      code: payload?.error?.code || "REQUEST_FAILED",
      details: payload?.error?.details,
    });
  }
  return payload.data;
};

const requestIsRetryable = (error) => {
  if (!(error instanceof UploadRequestError)) return true;
  return retryableHttpStatuses.has(error.status) || ["REQUEST_FAILED", "FETCH_FAILED", "UPLOAD_RETRYABLE"].includes(error.code);
};

const withRetry = async (operation, {
  maxRetries = defaultMaxRetries,
  retryBaseMs = defaultRetryBaseMs,
  sleepImpl = wait,
  onRetry = null,
} = {}) => {
  let attempt = 0;
  while (true) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (!requestIsRetryable(error) || attempt >= maxRetries) {
        if (requestIsRetryable(error) && !String(error.code || "").startsWith("UPLOAD_")) error.code = "UPLOAD_RETRYABLE";
        throw error;
      }
      attempt += 1;
      const delayMs = retryBaseMs * (2 ** (attempt - 1));
      await onRetry?.({ attempt, delayMs, error });
      await sleepImpl(delayMs);
    }
  }
};

const hashBuffer = (buffer) => createHash("sha256").update(buffer).digest("hex");

const readFileChunk = async (filePath, start, length) => {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const result = await handle.read(buffer, offset, length - offset, start + offset);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    return offset === length ? buffer : buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
};

const writeJsonAtomic = async (filePath, value) => {
  if (!filePath) return;
  await mkdir(dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporaryPath, filePath);
};

const readUploadState = async (statePath) => {
  if (!statePath) return null;
  try {
    return JSON.parse(await readFile(statePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};

export const removeUploadState = async (statePath) => {
  if (statePath) await rm(statePath, { force: true });
};

const manifestsEqual = (left, right) => {
  const normalize = (manifest) => JSON.stringify({
    totalBytes: Number(manifest?.totalBytes || 0),
    episodeNumbers: manifest?.episodeNumbers || [],
    files: (manifest?.files || []).map(({ path, sizeBytes, sha256 }) => ({ path, sizeBytes, sha256: sha256 || "" })),
  });
  return normalize(left) === normalize(right);
};

const uploadStatusFiles = (upload) => upload?.progress?.files || [];

const uploadRequest = async (fetchImpl, url, token, body, headers) => {
  let response;
  try {
    response = await fetchImpl(url, {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(body.length),
        "X-HTStation-Agent-Token": token,
        ...headers,
      },
      body,
    });
  } catch (error) {
    throw new UploadRequestError(error instanceof Error ? error.message : String(error));
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new UploadRequestError(payload?.error?.message || `文件分片上传失败：HTTP ${response.status}`, {
      status: response.status,
      code: payload?.error?.code || "REQUEST_FAILED",
      details: payload?.error?.details,
    });
  }
  return payload.data;
};

const uploadEmptyFile = async (fetchImpl, url, token) => {
  let response;
  try {
    response = await fetchImpl(url, {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": "0",
        "X-HTStation-Agent-Token": token,
      },
      body: Buffer.alloc(0),
    });
  } catch (error) {
    throw new UploadRequestError(error instanceof Error ? error.message : String(error));
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new UploadRequestError(payload?.error?.message || `空文件上传失败：HTTP ${response.status}`, {
      status: response.status,
      code: payload?.error?.code || "REQUEST_FAILED",
      details: payload?.error?.details,
    });
  }
  return payload.data;
};

const reportUploadProgress = async (onProgress, manifest, files, currentPath = null) => {
  if (!onProgress) return;
  const uploadedBytes = files.reduce((sum, file) => sum + Number(file.uploadedBytes || 0), 0);
  const totalBytes = manifest.files.reduce((sum, file) => sum + Number(file.sizeBytes || 0), 0);
  await onProgress({
    type: "upload.progress",
    uploadedBytes,
    totalBytes,
    completedFiles: files.filter((file) => file.complete).length,
    totalFiles: manifest.files.length,
    path: currentPath,
    percent: totalBytes ? Math.floor((uploadedBytes / totalBytes) * 100) : 100,
  });
};

const uploadFile = async ({
  root,
  upload,
  file,
  manifest,
  directory,
  token,
  fetchImpl,
  chunkSizeBytes,
  maxRetries,
  retryBaseMs,
  sleepImpl,
  onProgress,
  state,
  statePath,
}) => {
  const filePath = join(directory, file.path);
  const statusFile = uploadStatusFiles(upload).find((item) => item.path === file.path);
  let offset = Math.min(Number(statusFile?.uploadedBytes || 0), file.sizeBytes);
  if (file.sizeBytes === 0 && !statusFile?.complete) {
    const result = await withRetry(
      () => uploadEmptyFile(fetchImpl, `${root}/api/v1/uploads/${encodeURIComponent(upload.id)}/files/${encodeURIComponent(file.path)}`, token),
      {
        maxRetries,
        retryBaseMs,
        sleepImpl,
        onRetry: async ({ attempt, delayMs, error }) => onProgress?.({ type: "upload.retrying", path: file.path, attempt, delayMs, message: error.message }),
      },
    );
    const progressFiles = uploadStatusFiles(upload).map((item) => item.path === file.path
      ? { ...item, uploadedBytes: 0, complete: true }
      : item);
    upload.progress = { ...(upload.progress || {}), files: progressFiles };
    if (state) {
      state.files[file.path] = { uploadedBytes: 0, complete: true, updatedAt: new Date().toISOString() };
      state.updatedAt = new Date().toISOString();
      await writeJsonAtomic(statePath, state);
    }
    await reportUploadProgress(onProgress, manifest, progressFiles, file.path);
    return result;
  }
  while (offset < file.sizeBytes) {
    const length = Math.min(chunkSizeBytes, file.sizeBytes - offset);
    const chunk = await readFileChunk(filePath, offset, length);
    if (chunk.length !== length) throw Object.assign(new Error(`源文件 ${file.path} 在上传过程中发生变化`), { code: "UPLOAD_SOURCE_CHANGED" });
    const start = offset;
    const end = start + chunk.length - 1;
    let result;
    try {
      result = await withRetry(
        () => uploadRequest(fetchImpl, `${root}/api/v1/uploads/${encodeURIComponent(upload.id)}/files/${encodeURIComponent(file.path)}`, token, chunk, {
          "Content-Range": `bytes ${start}-${end}/${file.sizeBytes}`,
          "X-HTStation-Chunk-Sha256": hashBuffer(chunk),
        }),
        {
          maxRetries,
          retryBaseMs,
          sleepImpl,
          onRetry: async ({ attempt, delayMs, error }) => onProgress?.({
            type: "upload.retrying",
            path: file.path,
            attempt,
            delayMs,
            message: error.message,
          }),
        },
      );
    } catch (error) {
      if (error.code === "UPLOAD_OFFSET_MISMATCH" && error.details?.nextOffset !== undefined) {
        offset = Number(error.details.nextOffset);
        continue;
      }
      throw Object.assign(error, { code: error.code || "UPLOAD_RETRYABLE" });
    }
    const nextOffset = Number(result?.uploadedBytes);
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset || nextOffset > file.sizeBytes) {
      throw Object.assign(new Error(`服务端返回了无效的上传偏移：${nextOffset}`), { code: "UPLOAD_PROTOCOL_ERROR" });
    }
    offset = nextOffset;
    const progressFiles = uploadStatusFiles(upload).map((item) => item.path === file.path
      ? { ...item, uploadedBytes: offset, complete: Boolean(result.complete) }
      : item);
    upload.progress = { ...(upload.progress || {}), files: progressFiles };
    if (state) {
      state.files[file.path] = { uploadedBytes: offset, complete: Boolean(result.complete), updatedAt: new Date().toISOString() };
      state.updatedAt = new Date().toISOString();
      await writeJsonAtomic(statePath, state);
    }
    await reportUploadProgress(onProgress, manifest, progressFiles, file.path);
  }
};

export const uploadDatasetDirectory = async ({
  serverUrl,
  token,
  stationId,
  datasetId,
  jobId,
  taskName,
  taskConfig,
  format = null,
  provider = null,
  manifestMetadata = null,
  directory,
  name = basename(directory),
  fetchImpl = fetch,
  statePath = null,
  chunkSizeBytes = defaultChunkSizeBytes,
  maxRetries = defaultMaxRetries,
  retryBaseMs = defaultRetryBaseMs,
  sleepImpl = wait,
  onProgress = null,
}) => {
  const root = serverUrl.replace(/\/$/, "");
  const scannedManifest = await scanDatasetDirectory(directory);
  const sourceManifest = manifestMetadata ? { ...scannedManifest, ...manifestMetadata, files: scannedManifest.files, totalBytes: scannedManifest.totalBytes } : scannedManifest;
  const existingState = await readUploadState(statePath);
  if (existingState?.manifest && !manifestsEqual(existingState.manifest, sourceManifest)) {
    throw Object.assign(new Error("本地源目录在上传过程中发生变化，不能安全续传"), { code: "UPLOAD_SOURCE_CHANGED" });
  }
  const manifest = existingState?.manifest || sourceManifest;
  const state = existingState || {
    version: 1,
    serverUrl: root,
    stationId,
    datasetId,
    jobId: jobId || null,
    taskName: taskName || null,
    taskConfig: taskConfig || null,
    format: format || null,
    provider: provider || null,
    name,
    directory,
    clientKey: `agent-${randomUUID()}`,
    uploadId: null,
    manifest,
    files: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await writeJsonAtomic(statePath, state);

  try {
    let upload = state.uploadId
      ? await withRetry(() => jsonRequest(fetchImpl, `${root}/api/v1/uploads/${encodeURIComponent(state.uploadId)}`, token, "GET", undefined), { maxRetries, retryBaseMs, sleepImpl })
      : null;
    if (!upload) {
      upload = await withRetry(() => jsonRequest(fetchImpl, `${root}/api/v1/uploads`, token, "POST", {
        stationId,
        datasetId,
        jobId,
        taskName,
        taskConfig,
        format: state.format || format,
        provider: state.provider || provider,
        name,
        clientKey: state.clientKey,
        manifest,
      }), { maxRetries, retryBaseMs, sleepImpl });
      state.uploadId = upload.id;
      state.updatedAt = new Date().toISOString();
      await writeJsonAtomic(statePath, state);
    }

    const status = await withRetry(() => jsonRequest(fetchImpl, `${root}/api/v1/uploads/${encodeURIComponent(upload.id)}`, token, "GET", undefined), { maxRetries, retryBaseMs, sleepImpl });
    upload.progress = status.progress;
    await reportUploadProgress(onProgress, manifest, uploadStatusFiles(upload));
    for (const file of manifest.files) {
      await uploadFile({
        root,
        upload,
        file,
        manifest,
        directory,
        token,
        fetchImpl,
        chunkSizeBytes: Math.max(1, Number(chunkSizeBytes) || defaultChunkSizeBytes),
        maxRetries,
        retryBaseMs,
        sleepImpl,
        onProgress,
        state,
        statePath,
      });
    }
    const dataset = await withRetry(
      () => jsonRequest(fetchImpl, `${root}/api/v1/uploads/${encodeURIComponent(upload.id)}/complete`, token, "POST", {}),
      {
        maxRetries,
        retryBaseMs,
        sleepImpl,
        onRetry: async ({ attempt, delayMs, error }) => onProgress?.({ type: "upload.retrying", attempt, delayMs, message: error.message }),
      },
    );
    state.completed = true;
    state.lastError = null;
    state.completedAt = new Date().toISOString();
    state.updatedAt = state.completedAt;
    await writeJsonAtomic(statePath, state);
    return dataset;
  } catch (error) {
    state.lastError = {
      code: error.code || "UPLOAD_FAILED",
      message: error.message || String(error),
      retryable: requestIsRetryable(error),
      updatedAt: new Date().toISOString(),
    };
    state.updatedAt = state.lastError.updatedAt;
    await writeJsonAtomic(statePath, state).catch(() => undefined);
    throw error;
  }
};

const loadPendingUploadStates = async (agentDataRoot) => {
  if (!agentDataRoot) return [];
  const jobsRoot = join(agentDataRoot, "jobs");
  const entries = await readdir(jobsRoot, { withFileTypes: true }).catch(() => []);
  const states = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const statePath = join(jobsRoot, entry.name, "upload-state.json");
    const state = await readUploadState(statePath).catch(() => null);
    if ((state?.uploadId || state?.clientKey) && state.directory && state.serverUrl && state.jobId) states.push({ state, statePath });
  }
  return states;
};

export const resumePendingUploads = async ({
  agentDataRoot,
  stationId,
  serverUrl,
  token,
  fetchImpl = fetch,
  report = null,
  chunkSizeBytes = defaultChunkSizeBytes,
  maxRetries = defaultMaxRetries,
  retryBaseMs = defaultRetryBaseMs,
  sleepImpl = wait,
  onProgress = null,
} = {}) => {
  const pending = await loadPendingUploadStates(agentDataRoot);
  const results = [];
  for (const { state, statePath } of pending) {
    if (state.stationId !== stationId || state.serverUrl !== serverUrl.replace(/\/$/, "")) continue;
    if (state.lastError?.retryable === false || (state.lastError?.code && !state.lastError?.retryable && !String(state.lastError.code).startsWith("UPLOAD_RETRYABLE"))) continue;
    try {
      await jsonRequest(fetchImpl, `${serverUrl.replace(/\/$/, "")}/api/v1/agent/jobs/${encodeURIComponent(state.jobId)}/uploads/resume`, token, "POST", {
        uploadId: state.uploadId || undefined,
        clientKey: state.clientKey,
        datasetId: state.datasetId,
      });
      const dataset = await uploadDatasetDirectory({
        serverUrl,
        token,
        stationId,
        datasetId: state.datasetId,
        jobId: state.jobId,
        taskName: state.taskName,
        taskConfig: state.taskConfig,
        format: state.format,
        provider: state.provider,
        directory: state.directory,
        name: state.name,
        fetchImpl,
        statePath,
        chunkSizeBytes,
        maxRetries,
        retryBaseMs,
        sleepImpl,
        onProgress: onProgress ? (event) => onProgress({ ...event, jobId: state.jobId }) : null,
      });
      await report?.(state.jobId, { status: "completed", message: `数据集断点续传完成（${dataset.id}）` });
      await removeUploadState(statePath);
      results.push({ jobId: state.jobId, datasetId: dataset.id, resumed: true });
    } catch (error) {
      await report?.(state.jobId, {
        status: "failed",
        code: error.code || "UPLOAD_FAILED",
        message: error.message || String(error),
      }).catch(() => undefined);
      results.push({ jobId: state.jobId, datasetId: state.datasetId, resumed: false, error });
    }
  }
  return results;
};

export const downloadDatasetFile = async ({ serverUrl, token, datasetId, relativePath, destination, fetchImpl = fetch }) => {
  const root = serverUrl.replace(/\/$/, "");
  const response = await fetchImpl(`${root}/api/v1/datasets/${encodeURIComponent(datasetId)}/files/${encodeURIComponent(relativePath)}`, {
    headers: { "X-HTStation-Agent-Token": token },
  });
  if (!response.ok || !response.body) throw new Error(`文件下载失败：HTTP ${response.status}`);
  await mkdir(dirname(destination), { recursive: true });
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination, { flags: "w" }));
  return { destination, sizeBytes: (await stat(destination)).size };
};
