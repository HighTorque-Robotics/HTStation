import { cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

const backup = resolve(process.argv[2] || "");
const targetRoot = resolve(process.argv[3] || process.env.HTSTATION_DATA_ROOT || "HTStationData");
if (!backup || backup === resolve(".")) throw new Error("用法：node scripts/restore-data.mjs <backup-dir> [target-data-root]");
const manifestPath = join(backup, "backup-manifest.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const source = join(backup, basename(resolve(manifest.sourceRoot)));
const sourceStat = await stat(source).catch(() => null);
if (!sourceStat?.isDirectory()) throw new Error("备份目录缺少数据根目录副本");
const targetStat = await stat(targetRoot).catch(() => null);
if (targetStat) throw new Error(`恢复目标已存在，为避免覆盖数据而停止：${targetRoot}`);
await mkdir(resolve(targetRoot, ".."), { recursive: true });
await cp(source, targetRoot, { recursive: true, errorOnExist: true });
const restoredStatePath = join(targetRoot, "state.json");
const restoredState = JSON.parse(await readFile(restoredStatePath, "utf8"));
for (const dataset of restoredState.datasets || []) {
  if (dataset.storage?.backend === "local") {
    dataset.storage.rootPath = join(targetRoot, "datasets", dataset.id);
  }
}
for (const item of restoredState.recycleBin || []) {
  if (item.storage?.backend === "local" && item.dataset?.id) {
    item.path = join(targetRoot, "recycle-bin", item.id);
  }
}
await writeFile(restoredStatePath, `${JSON.stringify(restoredState, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ restored: true, targetRoot, backup, backupCreatedAt: manifest.createdAt }));
