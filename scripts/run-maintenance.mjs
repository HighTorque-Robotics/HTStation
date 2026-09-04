import { createHTStation } from "../apps/api/src/server.mjs";

const command = process.argv[2];
if (!["cleanup", "consistency"].includes(command)) {
  throw new Error("用法：node scripts/run-maintenance.mjs <cleanup|consistency>");
}

const app = await createHTStation({
  dataRoot: process.env.HTSTATION_DATA_ROOT || "/srv/htstation-data",
  dataFile: process.env.HTSTATION_STATE_FILE || null,
  databaseUrl: process.env.DATABASE_URL || "",
  storageBackend: process.env.HTSTATION_STORAGE_BACKEND || "local",
  recoverInterrupted: false,
  lifecycleIntervalMs: 0,
});

try {
  const result = command === "cleanup"
    ? await app.storage.cleanupExpired({ actorId: "systemd" })
    : await app.storage.scanConsistency({ actorId: "systemd" });
  console.log(JSON.stringify(result));
} finally {
  await app.close();
}
