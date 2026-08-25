import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createAppServer } from "./server/app.mjs";
import { MockRoboTwinAdapter } from "./server/adapters/robotwin.mjs";
import { AuthService } from "./server/auth-service.mjs";
import { DataService } from "./server/data-service.mjs";
import { JobService } from "./server/job-service.mjs";
import { createInitialState, robotwinCatalog } from "./server/seed.mjs";
import { JsonStore } from "./server/store.mjs";
import { SystemInfo } from "./server/system-info.mjs";

const moduleRoot = dirname(fileURLToPath(import.meta.url));

export const createHTStation = async ({
  root = moduleRoot,
  dataFile = join(root, ".data", "state.json"),
  dataRoot = process.env.HTSTATION_DATA_ROOT || join(root, ".data"),
  adapterOptions = {},
  recoverInterrupted = true,
} = {}) => {
  await mkdir(dataRoot, { recursive: true });
  const store = await new JsonStore(dataFile, createInitialState).init();
  const auth = new AuthService({ store });
  await auth.ensureDefaults();
  const adapter = new MockRoboTwinAdapter(adapterOptions);
  const systemInfo = new SystemInfo({ dataRoot });
  const storage = new DataService({ store, dataRoot });
  const service = new JobService({ store, adapter, catalog: robotwinCatalog, systemInfo });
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
      if (!server.listening) return;
      await new Promise((resolveClose, rejectClose) => {
        server.close((error) => (error ? rejectClose(error) : resolveClose()));
      });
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
