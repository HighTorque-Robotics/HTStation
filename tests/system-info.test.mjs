import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { SystemInfo } from "../apps/api/src/system-info.mjs";

test("系统信息模块读取数据根目录磁盘空间", async () => {
  const directory = await mkdtemp(join(tmpdir(), "htstation-system-"));
  try {
    await mkdir(join(directory, "episodes"));
    await writeFile(join(directory, "state.json"), Buffer.alloc(1024));
    await writeFile(join(directory, "episodes", "episode0.hdf5"), Buffer.alloc(2048));
    const systemInfo = new SystemInfo({ dataRoot: directory, cacheMs: 0, storageCacheMs: 0 });
    const storage = await systemInfo.getStorage();
    assert.equal(storage.rootPath, directory);
    assert.ok(storage.totalBytes > 0);
    assert.ok(storage.freeBytes >= 0);
    assert.equal(storage.usedBytes, 3072);
    assert.equal(storage.fileCount, 2);
    assert.ok(storage.filesystemUsedBytes >= storage.usedBytes);
    assert.ok(storage.usedPercent >= 0 && storage.usedPercent <= 100);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("系统资源读取在无 NVIDIA 工具时也返回可用结构", async () => {
  const directory = await mkdtemp(join(tmpdir(), "htstation-resource-"));
  try {
    const systemInfo = new SystemInfo({ dataRoot: directory, cacheMs: 0 });
    const resources = await systemInfo.getResources();
    assert.ok("cpu" in resources);
    assert.ok("memory" in resources);
    assert.ok(Array.isArray(resources.gpus));
    assert.ok(resources.storage);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
