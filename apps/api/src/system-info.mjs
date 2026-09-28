import { readFile, readdir, stat, statfs } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";

const execFileAsync = promisify(execFile);

const MB = 1024 * 1024;
const GB = 1024 * MB;

const readNumber = (value) => Number.parseInt(value, 10);

const readCpuSnapshot = async () => {
  const content = await readFile("/proc/stat", "utf8");
  const line = content.split("\n").find((item) => item.startsWith("cpu "));
  if (!line) return null;
  const values = line.trim().split(/\s+/).slice(1).map(Number);
  const idle = (values[3] || 0) + (values[4] || 0);
  const total = values.reduce((sum, value) => sum + value, 0);
  return { idle, total };
};

const calculateCpuUsage = async () => {
  const before = await readCpuSnapshot();
  if (!before) return null;
  await new Promise((resolve) => setTimeout(resolve, 100));
  const after = await readCpuSnapshot();
  if (!after) return null;
  const totalDelta = after.total - before.total;
  const idleDelta = after.idle - before.idle;
  if (totalDelta <= 0) return null;
  return Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100));
};

const readMemory = async () => {
  const content = await readFile("/proc/meminfo", "utf8");
  const values = Object.fromEntries(content.split("\n")
    .map((line) => line.match(/^([A-Za-z_]+):\s+(\d+)/))
    .filter(Boolean)
    .map(([, key, value]) => [key, readNumber(value) * 1024]));
  const totalBytes = values.MemTotal || 0;
  const availableBytes = values.MemAvailable ?? Math.max(0, totalBytes - (values.MemFree || 0));
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  return {
    totalBytes,
    availableBytes,
    usedBytes,
    usedPercent: totalBytes ? Number(((usedBytes / totalBytes) * 100).toFixed(1)) : null,
  };
};

const readGpu = async () => {
  try {
    const { stdout } = await execFileAsync("nvidia-smi", [
      "--query-gpu=index,name,memory.total,memory.used,utilization.gpu",
      "--format=csv,noheader,nounits",
    ], { timeout: 2000, windowsHide: true });
    return stdout.trim().split("\n").filter(Boolean).map((line) => {
      const [index, name, memoryTotal, memoryUsed, utilization] = line.split(",").map((value) => value.trim());
      const memoryTotalMiB = Number(memoryTotal);
      const memoryUsedMiB = Number(memoryUsed);
      return {
        index: Number(index),
        name,
        memoryTotalBytes: Number.isFinite(memoryTotalMiB) ? memoryTotalMiB * MB : null,
        memoryUsedBytes: Number.isFinite(memoryUsedMiB) ? memoryUsedMiB * MB : null,
        utilizationPercent: Number.isFinite(Number(utilization)) ? Number(utilization) : null,
      };
    });
  } catch {
    return [];
  }
};

const diskThresholds = (usedPercent) => ({
  warning: usedPercent >= 80,
  critical: usedPercent >= 90,
  blocked: usedPercent >= 95,
});

const readDirectoryUsage = async (rootPath) => {
  const directories = [rootPath];
  let usedBytes = 0;
  let fileCount = 0;

  while (directories.length > 0) {
    const currentPath = directories.pop();
    const entries = await readdir(currentPath, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      const entryPath = join(currentPath, entry.name);
      if (entry.isDirectory()) {
        directories.push(entryPath);
        continue;
      }
      if (!entry.isFile()) continue;
      // 状态文件采用临时文件写入后原子替换；扫描期间文件可能已经被 rename/unlink。
      const file = await stat(entryPath).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!file) continue;
      usedBytes += file.size;
      fileCount += 1;
    }
  }

  return { usedBytes, fileCount };
};

export class SystemInfo {
  constructor({ dataRoot, cacheMs = 1000, storageCacheMs = 5000 } = {}) {
    this.dataRoot = dataRoot;
    this.cacheMs = cacheMs;
    this.storageCacheMs = storageCacheMs;
    this.cache = null;
    this.inFlight = null;
    this.storageCache = null;
    this.storageInFlight = null;
  }

  async getStorage() {
    if (this.storageCache && Date.now() - this.storageCache.createdAt < this.storageCacheMs) {
      return structuredClone(this.storageCache.value);
    }
    if (this.storageInFlight) return this.storageInFlight;

    this.storageInFlight = Promise.all([
      statfs(this.dataRoot),
      readDirectoryUsage(this.dataRoot),
    ]).then(([stats, directoryUsage]) => {
      const totalBytes = Number(stats.blocks) * Number(stats.bsize);
      const freeBytes = Number(stats.bavail) * Number(stats.bsize);
      const filesystemUsedBytes = Math.max(0, totalBytes - freeBytes);
      const filesystemUsedPercent = totalBytes
        ? Number(((filesystemUsedBytes / totalBytes) * 100).toFixed(1))
        : 0;
      const usedPercent = totalBytes
        ? Number(((directoryUsage.usedBytes / totalBytes) * 100).toFixed(4))
        : 0;
      const value = {
        rootPath: this.dataRoot,
        totalBytes,
        usedBytes: directoryUsage.usedBytes,
        fileCount: directoryUsage.fileCount,
        usedPercent,
        freeBytes,
        filesystemUsedBytes,
        filesystemUsedPercent,
        ...diskThresholds(filesystemUsedPercent),
        checkedAt: new Date().toISOString(),
      };
      this.storageCache = { createdAt: Date.now(), value };
      return structuredClone(value);
    }).finally(() => {
      this.storageInFlight = null;
    });

    return this.storageInFlight;
  }

  async getResources() {
    if (this.cache && Date.now() - this.cache.createdAt < this.cacheMs) return structuredClone(this.cache.value);
    if (this.inFlight) return this.inFlight;

    this.inFlight = Promise.all([
      calculateCpuUsage().catch(() => null),
      readMemory().catch(() => null),
      readGpu(),
      this.getStorage().catch(() => null),
    ]).then(([cpuUsagePercent, memory, gpus, storage]) => {
      const value = {
        cpu: { usagePercent: cpuUsagePercent },
        memory,
        gpus,
        storage,
        checkedAt: new Date().toISOString(),
      };
      this.cache = { createdAt: Date.now(), value };
      return structuredClone(value);
    }).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }
}

export const formatGigabytes = (bytes) => (Number(bytes) / GB).toFixed(1);
