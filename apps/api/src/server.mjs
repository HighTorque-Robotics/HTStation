import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createAppServer } from "./app.mjs";
import { MockRoboTwinAdapter } from "./adapters/robotwin.mjs";
import { AuthService } from "./auth-service.mjs";
import { DataService } from "./data-service.mjs";
import { JobService } from "./job-service.mjs";
import { createInitialState, robotwinCatalog } from "./seed.mjs";
import { JsonStore } from "./store.mjs";
import { PostgresStore } from "./postgres-store.mjs";
import { SystemInfo } from "./system-info.mjs";

const moduleRoot = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(moduleRoot, "../../..");
const defaultDataRoot = join(repositoryRoot, "HTStationData");

export const createHTStation = async ({
  root = join(repositoryRoot, "apps", "web"),
  dataFile = null,
  dataRoot = process.env.HTSTATION_DATA_ROOT || defaultDataRoot,
  databaseUrl = process.env.DATABASE_URL || "",
  importStateFile = process.env.HTSTATION_IMPORT_STATE_FILE || null,
  executionMode = process.env.HTSTATION_EXECUTION_MODE || "server_mock",
  adapterOptions = {},
  recoverInterrupted = true,
} = {}) => {
  const resolvedDataFile = dataFile || process.env.HTSTATION_STATE_FILE || join(dataRoot, "state.json");
  await mkdir(dataRoot, { recursive: true });
  const store = databaseUrl
    ? await new PostgresStore(databaseUrl, createInitialState, { importStateFile }).init()
    : await new JsonStore(resolvedDataFile, createInitialState).init();
  const auth = new AuthService({ store });
  await auth.ensureDefaults();
  const adapter = new MockRoboTwinAdapter(adapterOptions);
  const systemInfo = new SystemInfo({ dataRoot });
  const storage = new DataService({ store, dataRoot });
  const service = new JobService({ store, adapter, catalog: robotwinCatalog, systemInfo, executionMode });
  if (recoverInterrupted) await service.recoverInterruptedJobs();
  const server = createAppServer({ root, service, auth, storage });

  return {
    adapter,
    auth,
    server,
    service,
    storage,
    store,
    async close() {
      await adapter.shutdown();
      if (server.listening) {
        await new Promise((resolveClose, rejectClose) => {
          server.close((error) => (error ? rejectClose(error) : resolveClose()));
        });
      }
      await store.close?.();
    },
  };
};

const isEntryPoint = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntryPoint) {
  const port = Number(process.env.PORT || 4173);
  const app = await createHTStation();
  app.server.listen(port, "0.0.0.0", () => {
    console.log(`HTStation is running at http://127.0.0.1:${port}`);
  });
}
