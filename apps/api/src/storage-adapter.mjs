import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

const hashStream = async (stream) => {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  for await (const chunk of stream) {
    sizeBytes += chunk.length;
    hash.update(chunk);
  }
  return { sizeBytes, sha256: hash.digest("hex") };
};

/**
 * 统一的二进制存储接口。DataService 的业务状态不依赖具体存储产品，
 * 本地实现用于开发/单机部署，S3 实现用于 MinIO 和云对象存储。
 */
export class LocalStorageAdapter {
  constructor(root) {
    this.root = resolve(root);
  }

  keyPath(key) {
    const normalized = String(key || "").replaceAll("\\", "/");
    if (!normalized || normalized.startsWith("/") || normalized.split("/").includes("..")) throw new Error("INVALID_STORAGE_KEY");
    return join(this.root, normalized);
  }

  async put(key, body, { expectedSize = null, expectedSha256 = null } = {}) {
    const destination = this.keyPath(key);
    await mkdir(dirname(destination), { recursive: true });
    const temporary = `${destination}.partial`;
    await pipeline(body, createWriteStream(temporary, { flags: "w" }));
    const digest = await hashStream(createReadStream(temporary));
    if (expectedSize !== null && digest.sizeBytes !== expectedSize) throw new Error("STORAGE_SIZE_MISMATCH");
    if (expectedSha256 && digest.sha256 !== expectedSha256.toLowerCase()) throw new Error("STORAGE_CHECKSUM_MISMATCH");
    await rm(destination, { force: true });
    await import("node:fs/promises").then(({ rename }) => rename(temporary, destination));
    return { key, ...digest };
  }

  get(key) {
    return createReadStream(this.keyPath(key));
  }

  async head(key) {
    const file = await stat(this.keyPath(key));
    return { key, sizeBytes: file.size, updatedAt: file.mtime.toISOString() };
  }

  async delete(key) {
    await rm(this.keyPath(key), { force: true });
  }

  async list(prefix = "") {
    const root = prefix ? this.keyPath(prefix) : this.root;
    const result = [];
    const walk = async (current) => {
      for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
        const absolute = join(current, entry.name);
        if (entry.isDirectory()) await walk(absolute);
        else if (entry.isFile()) {
          const file = await stat(absolute);
          result.push({ key: absolute.slice(this.root.length + 1).replaceAll("\\", "/"), sizeBytes: file.size, updatedAt: file.mtime.toISOString() });
        }
      }
    };
    await walk(root);
    return result.filter((item) => item.key.startsWith(prefix));
  }
}

export class S3StorageAdapter {
  constructor({ bucket, region = "us-east-1", endpoint = null, forcePathStyle = true, credentials = undefined, client = null } = {}) {
    if (!bucket) throw new Error("S3_BUCKET_REQUIRED");
    this.bucket = bucket;
    this.clientOptions = { region, forcePathStyle, ...(endpoint ? { endpoint } : {}), ...(credentials ? { credentials } : {}) };
    this.client = client;
  }

  async #client() {
    if (!this.client) {
      const { S3Client } = await import("@aws-sdk/client-s3");
      this.client = new S3Client(this.clientOptions);
    }
    return this.client;
  }

  async put(key, body, { expectedSize = null, expectedSha256 = null, metadata = {} } = {}) {
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    const client = await this.#client();
    const result = await client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentLength: expectedSize || undefined, Metadata: metadata }));
    return { key, etag: result.ETag?.replaceAll('"', "") || null, sizeBytes: expectedSize, sha256: expectedSha256 };
  }

  async get(key) {
    const { GetObjectCommand } = await import("@aws-sdk/client-s3");
    return (await (await this.#client()).send(new GetObjectCommand({ Bucket: this.bucket, Key: key }))).Body;
  }

  async head(key) {
    const { HeadObjectCommand } = await import("@aws-sdk/client-s3");
    const result = await (await this.#client()).send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
    return { key, sizeBytes: Number(result.ContentLength || 0), etag: result.ETag?.replaceAll('"', "") || null, updatedAt: result.LastModified?.toISOString() || null, metadata: result.Metadata || {} };
  }

  async delete(key) {
    const { DeleteObjectCommand } = await import("@aws-sdk/client-s3");
    await (await this.#client()).send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async list(prefix = "") {
    const { ListObjectsV2Command } = await import("@aws-sdk/client-s3");
    const objects = [];
    let continuationToken;
    do {
      const result = await (await this.#client()).send(new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
      }));
      objects.push(...(result.Contents || []));
      continuationToken = result.IsTruncated ? result.NextContinuationToken : null;
    } while (continuationToken);
    return objects.map((item) => ({ key: item.Key, sizeBytes: Number(item.Size || 0), updatedAt: item.LastModified?.toISOString() || null, etag: item.ETag?.replaceAll('"', "") || null }));
  }

  async createMultipartUpload(key, metadata = {}) {
    const { CreateMultipartUploadCommand } = await import("@aws-sdk/client-s3");
    const result = await (await this.#client()).send(new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, Metadata: metadata }));
    return { uploadId: result.UploadId, key };
  }

  async uploadPart(key, uploadId, partNumber, body, contentLength = undefined) {
    const { UploadPartCommand } = await import("@aws-sdk/client-s3");
    const result = await (await this.#client()).send(new UploadPartCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumber: partNumber, Body: body, ContentLength: contentLength }));
    return { partNumber, etag: result.ETag?.replaceAll('"', "") || null };
  }

  async completeMultipartUpload(key, uploadId, parts) {
    const { CompleteMultipartUploadCommand } = await import("@aws-sdk/client-s3");
    return (await (await this.#client()).send(new CompleteMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, MultipartUpload: { Parts: parts.map((part) => ({ PartNumber: part.partNumber, ETag: part.etag })) } }))).ETag?.replaceAll('"', "") || null;
  }

  async abortMultipartUpload(key, uploadId) {
    const { AbortMultipartUploadCommand } = await import("@aws-sdk/client-s3");
    await (await this.#client()).send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }));
  }
}
