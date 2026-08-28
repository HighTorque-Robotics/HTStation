import { createReadStream } from "node:fs";
import { createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { scanDatasetDirectory } from "../../api/src/data-service.mjs";

const jsonRequest = async (fetchImpl, url, token, method, body) => {
  const response = await fetchImpl(url, {
    method,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-HTStation-Agent-Token": token,
    },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error?.message || `请求失败：HTTP ${response.status}`);
  return payload.data;
};

export const uploadDatasetDirectory = async ({
  serverUrl,
  token,
  stationId,
  datasetId,
  jobId,
  taskName,
  taskConfig,
  directory,
  name = basename(directory),
  fetchImpl = fetch,
}) => {
  const root = serverUrl.replace(/\/$/, "");
  const manifest = await scanDatasetDirectory(directory);
  const upload = await jsonRequest(fetchImpl, `${root}/api/v1/uploads`, token, "POST", {
    stationId,
    datasetId,
    jobId,
    taskName,
    taskConfig,
    name,
    manifest,
  });
  for (const file of manifest.files) {
    const filePath = join(directory, file.path);
    const fileStat = await stat(filePath);
    const response = await fetchImpl(`${root}/api/v1/uploads/${encodeURIComponent(upload.id)}/files/${encodeURIComponent(file.path)}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(fileStat.size),
        "X-HTStation-Agent-Token": token,
      },
      body: createReadStream(filePath),
      duplex: "half",
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload?.error?.message || `文件上传失败：HTTP ${response.status}`);
  }
  return jsonRequest(fetchImpl, `${root}/api/v1/uploads/${encodeURIComponent(upload.id)}/complete`, token, "POST", {});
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
