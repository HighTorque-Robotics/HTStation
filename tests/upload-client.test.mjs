import assert from "node:assert/strict";
import test from "node:test";
import {
  browserFileSelection,
  listBrowserUploadSessions,
  removeBrowserUploadSession,
  uploadBrowserDataset,
} from "../apps/web/src/upload-client.js";

class MemoryStorage {
  #values = new Map();

  getItem(key) {
    return this.#values.has(key) ? this.#values.get(key) : null;
  }

  setItem(key, value) {
    this.#values.set(key, String(value));
  }

  removeItem(key) {
    this.#values.delete(key);
  }
}

const file = (name, content, lastModified = 1) => {
  const blob = new Blob([content]);
  return {
    name,
    size: blob.size,
    lastModified,
    webkitRelativePath: `dataset/${name}`,
    slice: (start, end) => blob.slice(start, end),
  };
};

test("浏览器上传中断后会保存会话，并在重新选择同一目录后续传", async () => {
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = new MemoryStorage();
  const sourceFiles = [file("payload.bin", "abcdefghij", 123)];
  const selection = browserFileSelection(sourceFiles);
  const server = {
    uploadId: "UP-BROWSER-TEST",
    datasetId: "DS-BROWSER-TEST",
    offsets: new Map(),
    failOnce: true,
  };
  const api = {
    async createUpload(body) {
      assert.equal(body.clientKey.startsWith("browser-"), true);
      return {
        id: server.uploadId,
        datasetId: server.datasetId,
        manifest: body.manifest,
      };
    },
    async getUpload() {
      return {
        id: server.uploadId,
        datasetId: server.datasetId,
        status: "uploading",
        manifest: { files: [{ path: "payload.bin", sizeBytes: 10 }] },
        progress: {
          files: [{ path: "payload.bin", sizeBytes: 10, uploadedBytes: server.offsets.get("payload.bin") || 0, complete: false }],
        },
      };
    },
    async uploadChunk(uploadId, path, body, { start, end, total }) {
      assert.equal(uploadId, server.uploadId);
      assert.equal(path, "payload.bin");
      assert.equal(total, 10);
      if (server.failOnce && start === 3) {
        server.failOnce = false;
        throw new TypeError("模拟网络中断");
      }
      const bytes = new Uint8Array(await body.arrayBuffer());
      assert.equal(bytes.length, end - start + 1);
      server.offsets.set(path, end + 1);
      return { path, uploadedBytes: end + 1, sizeBytes: total, complete: end === total - 1 };
    },
    async uploadFile() {
      throw new Error("不应使用完整文件上传");
    },
    async completeUpload(uploadId) {
      assert.equal(uploadId, server.uploadId);
      assert.equal(server.offsets.get("payload.bin"), 10);
      return { id: server.datasetId, status: "ready", manifest: { files: [{ path: "payload.bin", sizeBytes: 10 }] } };
    },
  };

  try {
    await assert.rejects(() => uploadBrowserDataset({
      api,
      selection,
      stationId: "ST-BROWSER-TEST",
      ownerUsername: "operator",
      chunkSizeBytes: 3,
      maxRetries: 0,
      sleepImpl: async () => {},
    }), (error) => error.retryable === true && error.uploadSession?.uploadId === server.uploadId);

    const [pending] = listBrowserUploadSessions("operator");
    assert.equal(pending.status, "paused");
    assert.equal(pending.files["payload.bin"].uploadedBytes, 3);

    const resumed = await uploadBrowserDataset({
      api,
      selection: browserFileSelection([file("payload.bin", "abcdefghij", 123)]),
      session: pending,
      stationId: "ST-BROWSER-TEST",
      ownerUsername: "operator",
      chunkSizeBytes: 3,
      maxRetries: 0,
      sleepImpl: async () => {},
    });
    assert.equal(resumed.dataset.status, "ready");
    assert.equal(listBrowserUploadSessions("operator").length, 0);
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});

test("重新选择不同目录时拒绝恢复上传", async () => {
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = new MemoryStorage();
  try {
    const selection = browserFileSelection([file("payload.bin", "abcdefghij", 123)]);
    await assert.rejects(() => uploadBrowserDataset({
      api: {},
      selection: browserFileSelection([file("payload.bin", "abcdefghij", 456)]),
      session: {
        clientKey: "browser-source-change",
        name: "dataset",
        manifest: { files: [{ path: "payload.bin", sizeBytes: 10, sha256: "" }] },
        sourceFiles: [{ path: "payload.bin", sizeBytes: 10, lastModified: 123 }],
        files: {},
        status: "paused",
      },
    }), (error) => error.code === "UPLOAD_SOURCE_CHANGED");
    assert.equal(selection.files[0].sizeBytes, 10);
    removeBrowserUploadSession("browser-source-change");
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});

test("用户暂停上传后可复用同一文件选择继续", async () => {
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = new MemoryStorage();
  const selection = browserFileSelection([file("payload.bin", "abcdefghij", 123)]);
  const controller = new AbortController();
  const calls = [];
  const api = {
    async createUpload(body) { return { id: "UP-PAUSE", datasetId: "DS-PAUSE", manifest: body.manifest }; },
    async getUpload() { return { id: "UP-PAUSE", datasetId: "DS-PAUSE", manifest: { files: [{ path: "payload.bin", sizeBytes: 10 }] }, progress: { files: [] } }; },
    async uploadChunk(uploadId, path, body, { start, end, signal }) {
      calls.push(start);
      if (start === 0) {
        controller.abort();
        await new Promise((resolve, reject) => {
          if (signal.aborted) reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          else signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        });
      }
      return { uploadId, path, uploadedBytes: end + 1, complete: end === 9 };
    },
    async completeUpload() { return { id: "DS-PAUSE", status: "ready" }; },
  };
  try {
    await assert.rejects(() => uploadBrowserDataset({ api, selection, chunkSizeBytes: 3, maxRetries: 0, signal: controller.signal }), (error) => error.code === "UPLOAD_PAUSED");
    const [paused] = listBrowserUploadSessions();
    assert.equal(paused.status, "paused");
    assert.deepEqual(calls, [0]);
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});
