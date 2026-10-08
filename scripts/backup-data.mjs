import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

const sourceRoot = resolve(process.env.HTSTATION_DATA_ROOT || "HTStationData");
const destinationRoot = resolve(process.argv[2] || process.env.HTSTATION_BACKUP_ROOT || "backups");
const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
const destination = join(destinationRoot, `htstation-${stamp}`);

if (destination === sourceRoot || destination.startsWith(`${sourceRoot}/`)) {
  throw new Error("备份目标不能位于数据根目录内，否则会把备份再次复制进源目录");
}

await mkdir(destination, { recursive: true });
await cp(sourceRoot, join(destination, basename(sourceRoot)), { recursive: true, errorOnExist: false, force: true });
const stateFile = join(sourceRoot, "state.json");
const state = await readFile(stateFile, "utf8").catch(() => null);
const metadata = {
  sourceRoot,
  createdAt: new Date().toISOString(),
  stateVersion: state ? JSON.parse(state).version || null : null,
  includes: ["state.json", "uploads", "datasets", "recycle-bin", "agent-staging", "logs"],
};
await writeFile(join(destination, "backup-manifest.json"), `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
await stat(destination);
const retentionDays = Math.max(1, Number(process.env.HTSTATION_BACKUP_RETENTION_DAYS || 30));
const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
for (const entry of await readdir(destinationRoot, { withFileTypes: true })) {
  if (!entry.isDirectory() || !entry.name.startsWith("htstation-")) continue;
  const entryPath = join(destinationRoot, entry.name);
  const entryStat = await stat(entryPath).catch(() => null);
  if (entryStat && entryStat.mtimeMs < cutoff && entryPath !== destination) {
    await rm(entryPath, { recursive: true, force: true });
  }
}
console.log(JSON.stringify({ path: destination, ...metadata }));
