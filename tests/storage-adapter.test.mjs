import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { LocalStorageAdapter, S3StorageAdapter } from "../apps/api/src/storage-adapter.mjs";

test("本地存储适配器支持写入、读取、列举和删除", async () => {
  const root = await mkdtemp(join(tmpdir(), "htstation-storage-adapter-"));
  try {
    const storage = new LocalStorageAdapter(root);
    const written = await storage.put("datasets/DS-01/payload.bin", Readable.from("payload"), { expectedSize: 7 });
    assert.equal(written.sizeBytes, 7);
    assert.equal((await storage.list("datasets/DS-01")).length, 1);
    let content = "";
    for await (const chunk of storage.get("datasets/DS-01/payload.bin")) content += chunk;
    assert.equal(content, "payload");
    await storage.delete("datasets/DS-01/payload.bin");
    assert.deepEqual(await storage.list("datasets/DS-01"), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("S3 存储适配器通过标准命令执行对象和 multipart 操作", async () => {
  const commands = [];
  const client = {
    async send(command) {
      commands.push(command.constructor.name);
      if (command.constructor.name === "CreateMultipartUploadCommand") return { UploadId: "upload-1" };
      if (command.constructor.name === "UploadPartCommand") return { ETag: '"etag-1"' };
      if (command.constructor.name === "CompleteMultipartUploadCommand") return { ETag: '"etag-final"' };
      return {};
    },
  };
  const storage = new S3StorageAdapter({ bucket: "datasets", client });
  const upload = await storage.createMultipartUpload("datasets/DS-01/payload.bin");
  const part = await storage.uploadPart(upload.key, upload.uploadId, 1, Readable.from("payload"), 7);
  const etag = await storage.completeMultipartUpload(upload.key, upload.uploadId, [part]);
  await storage.abortMultipartUpload(upload.key, upload.uploadId);
  assert.equal(etag, "etag-final");
  assert.deepEqual(commands, ["CreateMultipartUploadCommand", "UploadPartCommand", "CompleteMultipartUploadCommand", "AbortMultipartUploadCommand"]);
});
