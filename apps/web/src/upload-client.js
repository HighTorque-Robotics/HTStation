import { ApiError } from "./api.js";

const storageKey = "htstation.browser-upload-sessions.v1";
const defaultChunkSizeBytes = 8 * 1024 * 1024;
const defaultMaxRetries = 5;
const defaultRetryBaseMs = 1000;
const retryableHttpStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);

const wait = (durationMs) => new Promise((resolve) => setTimeout(resolve, durationMs));
const now = () => new Date().toISOString();
const isAbortError = (error) => error?.name === "AbortError" || error?.code === "UPLOAD_PAUSED";
const throwIfAborted = (signal) => {
  if (signal?.aborted) throw Object.assign(new Error("上传已暂停"), { name: "AbortError", code: "UPLOAD_PAUSED", retryable: false });
};

const storage = () => {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
};

const clone = (value) => JSON.parse(JSON.stringify(value));

const readSessions = () => {
  const target = storage();
  if (!target) return [];
  try {
    const parsed = JSON.parse(target.getItem(storageKey) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const writeSessions = (sessions) => {
  const target = storage();
  if (!target) return false;
  try {
    target.setItem(storageKey, JSON.stringify(sessions));
    return true;
  } catch {
    return false;
  }
};

export const listBrowserUploadSessions = (ownerUsername = null) => readSessions()
  .filter((session) => session?.status !== "completed")
  .filter((session) => !ownerUsername || !session.ownerUsername || session.ownerUsername === ownerUsername)
  .sort((left, right) => String(right.updatedAt || "").localeCompare(String(left.updatedAt || "")));

export const saveBrowserUploadSession = (session) => {
  const sessions = readSessions().filter((item) => item.clientKey !== session.clientKey);
  sessions.push(clone(session));
  writeSessions(sessions);
  return session;
};

export const removeBrowserUploadSession = (clientKey) => {
  writeSessions(readSessions().filter((session) => session.clientKey !== clientKey));
};

const randomClientKey = () => {
  const uuid = globalThis.crypto?.randomUUID?.();
  return `browser-${uuid || `${Date.now()}-${Math.random().toString(16).slice(2)}`}`;
};

const relativePathForFile = (file) => file.webkitRelativePath || file.name;

export const browserFileSelection = (fileList) => {
  const entries = [...(fileList || [])]
    .map((file) => ({ file, fullPath: relativePathForFile(file) }))
    .filter(({ fullPath }) => !fullPath.split("/").includes(".cache"));
  if (!entries.length) throw Object.assign(new Error("没有可上传的正式数据文件"), { code: "MANIFEST_REQUIRED" });

  const firstRoot = entries[0].fullPath.includes("/") ? entries[0].fullPath.split("/")[0] : "";
  const files = entries.map(({ file, fullPath }) => ({
    file,
    path: firstRoot ? fullPath.slice(firstRoot.length + 1) : fullPath,
    sizeBytes: Number(file.size) || 0,
    lastModified: Number(file.lastModified) || 0,
  }));
  const paths = new Set();
  for (const file of files) {
    if (!file.path || paths.has(file.path)) throw Object.assign(new Error(`文件路径重复：${file.path}`), { code: "INVALID_MANIFEST" });
    paths.add(file.path);
  }
  return {
    rootName: firstRoot || "浏览器上传数据集",
    files: files.sort((left, right) => left.path.localeCompare(right.path)),
  };
};

const manifestForSelection = (selection) => ({
  sourceName: selection.rootName,
  files: selection.files.map(({ path, sizeBytes }) => ({ path, sizeBytes, sha256: "" })),
});

const sourceFilesForSelection = (selection) => selection.files.map(({ path, sizeBytes, lastModified }) => ({
  path,
  sizeBytes,
  lastModified,
}));

export const selectionMatchesSession = (selection, session) => {
  const expected = (session?.sourceFiles || session?.manifest?.files || [])
    .map((file) => ({
      path: file.path,
      sizeBytes: Number(file.sizeBytes) || 0,
      ...(file.lastModified === undefined ? {} : { lastModified: Number(file.lastModified) || 0 }),
    }))
    .sort((left, right) => left.path.localeCompare(right.path));
  const actual = sourceFilesForSelection(selection).sort((left, right) => left.path.localeCompare(right.path));
  if (expected.length !== actual.length) return false;
  return expected.every((file, index) => file.path === actual[index].path
    && file.sizeBytes === actual[index].sizeBytes
    && (file.lastModified === undefined || file.lastModified === actual[index].lastModified));
};

const isRetryable = (error) => !(error instanceof ApiError) || retryableHttpStatuses.has(error.status);

const withRetry = async (operation, {
  maxRetries = defaultMaxRetries,
  retryBaseMs = defaultRetryBaseMs,
  sleepImpl = wait,
  onRetry = null,
  signal = null,
} = {}) => {
  let attempt = 0;
  while (true) {
    try {
      throwIfAborted(signal);
      return await operation(attempt);
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw Object.assign(error instanceof Error ? error : new Error("上传已暂停"), { name: "AbortError", code: "UPLOAD_PAUSED", retryable: false });
      const retryable = isRetryable(error);
      if (!retryable || attempt >= maxRetries) {
        const finalError = error instanceof Error ? error : new Error(String(error));
        finalError.retryable = retryable;
        if (retryable && !finalError.code) finalError.code = "UPLOAD_RETRYABLE";
        throw finalError;
      }
      attempt += 1;
      const delayMs = retryBaseMs * (2 ** (attempt - 1));
      await onRetry?.({ attempt, delayMs, error });
      throwIfAborted(signal);
      await sleepImpl(delayMs);
      throwIfAborted(signal);
    }
  }
};

const sha256 = async (blob) => {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
};

const progressFor = (session, currentPath = null, status = session.status || "uploading", retry = null) => {
  const files = session.manifest.files || [];
  const uploadedBytes = files.reduce((sum, file) => Math.min(file.sizeBytes, Number(session.files?.[file.path]?.uploadedBytes || 0)) + sum, 0);
  const totalBytes = files.reduce((sum, file) => sum + Number(file.sizeBytes || 0), 0);
  return {
    uploadId: session.uploadId,
    clientKey: session.clientKey,
    datasetId: session.datasetId,
    name: session.name,
    status,
    currentPath,
    uploadedBytes,
    totalBytes,
    percent: totalBytes ? Math.floor((uploadedBytes / totalBytes) * 100) : 100,
    completedFiles: files.filter((file) => session.files?.[file.path]?.complete).length,
    totalFiles: files.length,
    retry,
    lastError: session.lastError || null,
  };
};

const emitProgress = async (session, onProgress, currentPath = null, status = session.status || "uploading", retry = null) => {
  await onProgress?.(progressFor(session, currentPath, status, retry));
};

const syncRemoteProgress = (session, upload) => {
  const remoteFiles = new Map((upload.progress?.files || []).map((file) => [file.path, file]));
  session.files ||= {};
  for (const file of session.manifest.files) {
    const remote = remoteFiles.get(file.path);
    session.files[file.path] = {
      uploadedBytes: Math.min(file.sizeBytes, Number(remote?.uploadedBytes || 0)),
      complete: Boolean(remote?.complete),
    };
  }
  return session;
};

const assertRemoteManifest = (session, upload) => {
  const expected = session.manifest.files.map(({ path, sizeBytes }) => `${path}:${sizeBytes}`).sort().join("\n");
  const actual = (upload.manifest?.files || []).map(({ path, sizeBytes }) => `${path}:${sizeBytes}`).sort().join("\n");
  if (expected !== actual) throw Object.assign(new Error("服务端上传清单与本地目录不一致，不能安全续传"), { code: "UPLOAD_MANIFEST_MISMATCH", retryable: false });
};

const saveProgress = (session) => {
  session.updatedAt = now();
  saveBrowserUploadSession(session);
};

const uploadOneFile = async ({ session, selectedFile, api, onProgress, chunkSizeBytes, maxRetries, retryBaseMs, sleepImpl, signal }) => {
  const expected = session.manifest.files.find((file) => file.path === selectedFile.path);
  const state = session.files[selectedFile.path] || { uploadedBytes: 0, complete: false };
  let offset = Math.min(Number(state.uploadedBytes || 0), expected.sizeBytes);
  if (state.complete || offset >= expected.sizeBytes) {
    session.files[selectedFile.path] = { uploadedBytes: expected.sizeBytes, complete: true };
    return;
  }

  if (expected.sizeBytes === 0) {
    await withRetry(
      () => api.uploadFile(session.uploadId, selectedFile.path, selectedFile.file, { signal }),
      {
        maxRetries,
        retryBaseMs,
        sleepImpl,
        onRetry: async ({ attempt, delayMs, error }) => {
          session.lastError = { code: "UPLOAD_RETRYABLE", message: error.message, retryable: true, updatedAt: now() };
          saveProgress(session);
          await emitProgress(session, onProgress, selectedFile.path, "retrying", { attempt, delayMs });
        },
        signal,
      },
    );
    session.files[selectedFile.path] = { uploadedBytes: 0, complete: true };
    session.lastError = null;
    saveProgress(session);
    await emitProgress(session, onProgress, selectedFile.path);
    return;
  }

  while (offset < expected.sizeBytes) {
    const endExclusive = Math.min(offset + chunkSizeBytes, expected.sizeBytes);
    const chunk = selectedFile.file.slice(offset, endExclusive);
    const start = offset;
    const end = endExclusive - 1;
    let result;
    try {
      result = await withRetry(
        async () => api.uploadChunk(session.uploadId, selectedFile.path, chunk, {
          start,
          end,
          total: expected.sizeBytes,
          chunkSha256: await sha256(chunk),
          signal,
        }),
        {
          maxRetries,
          retryBaseMs,
          sleepImpl,
          onRetry: async ({ attempt, delayMs, error }) => {
            session.status = "retrying";
            session.lastError = { code: error.code || "UPLOAD_RETRYABLE", message: error.message, retryable: true, updatedAt: now() };
            saveProgress(session);
            await emitProgress(session, onProgress, selectedFile.path, "retrying", { attempt, delayMs });
          },
          signal,
        },
      );
    } catch (error) {
      if (error.code === "UPLOAD_OFFSET_MISMATCH" && error.details?.nextOffset !== undefined) {
        offset = Number(error.details.nextOffset);
        session.files[selectedFile.path] = { uploadedBytes: offset, complete: offset >= expected.sizeBytes };
        saveProgress(session);
        continue;
      }
      throw error;
    }

    const nextOffset = Number(result?.uploadedBytes);
    if (!Number.isSafeInteger(nextOffset) || nextOffset < offset || nextOffset > expected.sizeBytes) {
      throw Object.assign(new Error(`服务端返回了无效的上传偏移：${nextOffset}`), { code: "UPLOAD_PROTOCOL_ERROR", retryable: false });
    }
    offset = nextOffset;
    session.status = "uploading";
    session.lastError = null;
    session.files[selectedFile.path] = { uploadedBytes: offset, complete: Boolean(result.complete) || offset === expected.sizeBytes };
    saveProgress(session);
    await emitProgress(session, onProgress, selectedFile.path);
  }
};

const createSession = ({ selection, stationId, name, ownerUsername }) => {
  const timestamp = now();
  return {
    version: 1,
    clientKey: randomClientKey(),
    uploadId: null,
    datasetId: null,
    stationId: stationId || "",
    ownerUsername: ownerUsername || null,
    name: name || selection.rootName,
    rootName: selection.rootName,
    manifest: manifestForSelection(selection),
    sourceFiles: sourceFilesForSelection(selection),
    files: {},
    status: "uploading",
    lastError: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
};

export const uploadBrowserDataset = async ({
  api,
  fileList = null,
  selection = null,
  session: previousSession = null,
  stationId = "",
  ownerUsername = null,
  name = "",
  onProgress = null,
  chunkSizeBytes = defaultChunkSizeBytes,
  maxRetries = defaultMaxRetries,
  retryBaseMs = defaultRetryBaseMs,
  sleepImpl = wait,
  signal = null,
} = {}) => {
  const selected = selection || browserFileSelection(fileList);
  let session = previousSession ? clone(previousSession) : createSession({ selection: selected, stationId, name, ownerUsername });
  if (previousSession && !selectionMatchesSession(selected, session)) {
    throw Object.assign(new Error("选择的目录与未完成上传不一致，请重新选择原数据集目录"), { code: "UPLOAD_SOURCE_CHANGED", retryable: false });
  }
  session.status = "uploading";
  session.lastError = null;
  saveProgress(session);
  await emitProgress(session, onProgress, null, "uploading");

  try {
    let upload;
    if (session.uploadId) {
      upload = await withRetry(
        () => api.getUpload(session.uploadId, { signal }),
        { maxRetries, retryBaseMs, sleepImpl, signal },
      );
      assertRemoteManifest(session, upload);
    } else {
      upload = await withRetry(
        () => api.createUpload({
          stationId: session.stationId,
          datasetId: session.datasetId || undefined,
          name: session.name,
          clientKey: session.clientKey,
          manifest: session.manifest,
        }, { signal }),
        {
          maxRetries,
          retryBaseMs,
          sleepImpl,
          signal,
          onRetry: async ({ attempt, delayMs, error }) => {
            session.status = "retrying";
            session.lastError = { code: error.code || "UPLOAD_RETRYABLE", message: error.message, retryable: true, updatedAt: now() };
            saveProgress(session);
            await emitProgress(session, onProgress, null, "retrying", { attempt, delayMs });
          },
        },
      );
      session.uploadId = upload.id;
      session.datasetId = upload.datasetId;
      saveProgress(session);
    }

    syncRemoteProgress(session, upload);
    saveProgress(session);
    await emitProgress(session, onProgress, null, "uploading");
    const selectedByPath = new Map(selected.files.map((file) => [file.path, file]));
    for (const expected of session.manifest.files) {
      const selectedFile = selectedByPath.get(expected.path);
      if (!selectedFile) throw Object.assign(new Error(`本地目录缺少文件：${expected.path}`), { code: "UPLOAD_SOURCE_CHANGED", retryable: false });
      await uploadOneFile({
        session,
        selectedFile,
        api,
        onProgress,
        chunkSizeBytes: Math.max(1, Number(chunkSizeBytes) || defaultChunkSizeBytes),
        maxRetries,
        retryBaseMs,
        sleepImpl,
        signal,
      });
    }

    const dataset = await withRetry(
      () => api.completeUpload(session.uploadId, { signal }),
      {
        maxRetries,
        retryBaseMs,
        sleepImpl,
        signal,
        onRetry: async ({ attempt, delayMs, error }) => {
          session.status = "retrying";
          session.lastError = { code: error.code || "UPLOAD_RETRYABLE", message: error.message, retryable: true, updatedAt: now() };
          saveProgress(session);
          await emitProgress(session, onProgress, null, "retrying", { attempt, delayMs });
        },
      },
    );
    session.status = "completed";
    session.lastError = null;
    session.completedAt = now();
    saveProgress(session);
    removeBrowserUploadSession(session.clientKey);
    await emitProgress(session, onProgress, null, "completed");
    return { dataset, session };
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) {
      session.status = "paused";
      session.lastError = { code: "UPLOAD_PAUSED", message: "上传已暂停", retryable: false, updatedAt: now() };
      saveProgress(session);
      await emitProgress(session, onProgress, null, "paused");
      const wrapped = error instanceof Error ? error : new Error("上传已暂停");
      wrapped.code = "UPLOAD_PAUSED";
      wrapped.retryable = false;
      wrapped.uploadSession = session;
      throw wrapped;
    }
    const retryable = error.retryable !== undefined ? error.retryable : isRetryable(error);
    session.status = retryable ? "paused" : "failed";
    session.lastError = {
      code: error.code || (retryable ? "UPLOAD_RETRYABLE" : "UPLOAD_FAILED"),
      message: error.message || String(error),
      retryable,
      updatedAt: now(),
    };
    saveProgress(session);
    await emitProgress(session, onProgress, null, session.status);
    const wrapped = error instanceof Error ? error : new Error(String(error));
    wrapped.uploadSession = session;
    throw wrapped;
  }
};
