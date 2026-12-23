import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { loadDotEnv } from "../../../scripts/load-env.mjs";
import { createAppServer } from "./app.mjs";
import { MockRoboTwinAdapter } from "./adapters/robotwin.mjs";
import { AuthService } from "./auth-service.mjs";
import { DataService } from "./data-service.mjs";
import { DistributionOverlayService } from "./distribution-overlay-service.mjs";
import { EvalService } from "./eval-service.mjs";
import { FluxvlaServingManager } from "./fluxvla-serving-manager.mjs";
import { JobService } from "./job-service.mjs";
import { ModelAuditService } from "./model-audit-service.mjs";
import { QcService } from "./qc-service.mjs";
import { RolloutPlayerService } from "./rollout-player-service.mjs";
import { createInitialState, robotwinCatalog } from "./seed.mjs";
import { JsonStore } from "./store.mjs";
import { PostgresStore } from "./postgres-store.mjs";
import { SystemInfo } from "./system-info.mjs";

const moduleRoot = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(moduleRoot, "../../..");
const defaultDataRoot = join(repositoryRoot, "HTStationData");

loadDotEnv();

export const createHTStation = async ({
  root = join(repositoryRoot, "apps", "web"),
  dataFile = null,
  dataRoot = process.env.HTSTATION_DATA_ROOT || defaultDataRoot,
  databaseUrl = process.env.DATABASE_URL || "",
  importStateFile = process.env.HTSTATION_IMPORT_STATE_FILE || null,
  executionMode = process.env.HTSTATION_EXECUTION_MODE || "server_mock",
  adapterOptions = {},
  fluxvlaOptions = {},
  recoverInterrupted = true,
  quotaBytes = process.env.HTSTATION_STORAGE_QUOTA_BYTES || null,
  minFreeBytes = process.env.HTSTATION_STORAGE_MIN_FREE_BYTES || 0,
  lifecycleIntervalMs = Number(process.env.HTSTATION_LIFECYCLE_INTERVAL_MS || 6 * 60 * 60 * 1000),
  storageBackend = process.env.HTSTATION_STORAGE_BACKEND || "local",
  robotwinPython = process.env.HTSTATION_ROBOTWIN_PYTHON || process.env.PYTHON || "python3",
  lerobotPython = process.env.HTSTATION_LEROBOT_PYTHON || process.env.HTSTATION_ROBOTWIN_PYTHON || process.env.PYTHON || "python3",
  s3 = {},
} = {}) => {
  const resolvedDataFile = dataFile || process.env.HTSTATION_STATE_FILE || join(dataRoot, "state.json");
  await mkdir(dataRoot, { recursive: true });
  const store = databaseUrl
    ? await new PostgresStore(databaseUrl, createInitialState, { importStateFile }).init()
    : await new JsonStore(resolvedDataFile, createInitialState).init();
  const storedCatalog = store.snapshot().catalog;
  const builtinTasks = robotwinCatalog.collection.tasks;
  const existingTasks = storedCatalog?.collection?.tasks || [];
  const existingByName = new Map(existingTasks.map((task) => [task.taskName, task]));
  const builtinNames = new Set(builtinTasks.map((task) => task.taskName));
  const mergedTasks = [
    ...builtinTasks.map((task) => {
      const existing = existingByName.get(task.taskName);
      if (!existing) return task;
      return {
        ...task,
        label: existing.label || task.label,
        configs: [...new Set([...(task.configs || []), ...(existing.configs || [])])],
      };
    }),
    ...existingTasks.filter((task) => !builtinNames.has(task.taskName)),
  ];
  if (storedCatalog && JSON.stringify(existingTasks) !== JSON.stringify(mergedTasks)) {
    await store.transaction((draft) => {
      draft.catalog = {
        ...draft.catalog,
        provider: "robotwin",
        collection: { ...draft.catalog.collection, tasks: mergedTasks },
      };
    });
  }
  const unnamedDerivedDatasets = store.snapshot().datasets.filter((dataset) => (
    !dataset.name
    && (dataset.sourceDatasetId || dataset.storage?.class === "derived" || dataset.conversionId || dataset.manifest?.conversion?.sourceDatasetId)
  ));
  if (unnamedDerivedDatasets.length) {
    await store.transaction((draft) => {
      unnamedDerivedDatasets.forEach((dataset) => {
        const source = draft.datasets.find((item) => item.id === dataset.sourceDatasetId);
        dataset.name = `${source?.name || source?.taskName || dataset.taskName || dataset.id} · ${dataset.strategy || "转换数据"}`;
        const current = draft.datasets.find((item) => item.id === dataset.id);
        if (current) {
          current.name = dataset.name;
          current.updatedAt = new Date().toISOString();
        }
      });
      return null;
    });
  }
  const production = String(process.env.NODE_ENV || "").toLowerCase() === "production";
  const allowDefaultUsers = !production || process.env.HTSTATION_ALLOW_DEFAULT_USERS === "true";
  if (production && !allowDefaultUsers) {
    const defaultUsernames = new Set(["admin", "operator", "viewer"]);
    const hasExampleAccount = (store.snapshot().users || []).some((user) => defaultUsernames.has(user.username));
    if (hasExampleAccount) throw new Error("正式环境检测到示例账号，请先完成管理员初始化或显式迁移后再启动");
  }
  const auth = new AuthService({ store, allowDefaultUsers });
  await auth.ensureDefaults();
  const adapter = new MockRoboTwinAdapter(adapterOptions);
  const systemInfo = new SystemInfo({ dataRoot });
  const storage = new DataService({
    store,
    dataRoot,
    quotaBytes,
    minFreeBytes,
    uploadTtlMs: Number(process.env.HTSTATION_UPLOAD_TTL_MS || 72 * 60 * 60 * 1000),
    recycleTtlMs: Number(process.env.HTSTATION_RECYCLE_TTL_MS || 30 * 24 * 60 * 60 * 1000),
    storageBackend,
    robotwinPython,
    lerobotPython,
    s3: {
      ...s3,
      bucket: s3.bucket || process.env.HTSTATION_S3_BUCKET,
      region: s3.region || process.env.HTSTATION_S3_REGION,
      endpoint: s3.endpoint || process.env.HTSTATION_S3_ENDPOINT,
      forcePathStyle: s3.forcePathStyle ?? process.env.HTSTATION_S3_FORCE_PATH_STYLE !== "false",
      accessKeyId: s3.accessKeyId || process.env.HTSTATION_S3_ACCESS_KEY_ID,
      secretAccessKey: s3.secretAccessKey || process.env.HTSTATION_S3_SECRET_ACCESS_KEY,
    },
  });
  const qcService = new QcService({ store, dataRoot });
  const modelAuditService = new ModelAuditService({ store, dataRoot });
  const evalService = new EvalService({ store, dataRoot });
  const rolloutPlayerService = new RolloutPlayerService({ evalService });
  const distributionOverlayService = new DistributionOverlayService({ store, evalService, qcService, dataRoot });
  const fluxvlaServing = new FluxvlaServingManager({ ...fluxvlaOptions, store, dataRoot });
  const service = new JobService({
    fluxvlaServing,
    store,
    adapter,
    catalog: robotwinCatalog,
    systemInfo,
    storage,
    qcService,
    modelAuditService,
    evalService,
    estimatedEpisodeBytes: Number(process.env.HTSTATION_ESTIMATED_EPISODE_BYTES || 0),
    executionMode,
    dataRoot,
  });
  const lifecycleTimer = lifecycleIntervalMs > 0
    ? setInterval(() => storage.cleanupExpired().catch(() => undefined), lifecycleIntervalMs)
    : null;
  lifecycleTimer?.unref();
  if (recoverInterrupted) await service.recoverInterruptedJobs();
  const server = createAppServer({
    root,
    service,
    auth,
    storage,
    qcService,
    modelAuditService,
    evalService,
    rolloutPlayerService,
    distributionOverlayService,
  });

  return {
    adapter,
    auth,
    distributionOverlayService,
    evalService,
    fluxvlaServing,
    modelAuditService,
    qcService,
    rolloutPlayerService,
    server,
    service,
    storage,
    store,
    async close() {
      if (lifecycleTimer) clearInterval(lifecycleTimer);
      await fluxvlaServing.shutdown();
      await adapter.shutdown();
      server.closePreviews();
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
  const port = Number(process.env.PORT || process.env.HTSTATION_PORT || 4173);
  const app = await createHTStation();
  const stop = () => void app.close().catch((error) => { console.error(error); process.exitCode = 1; });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  app.server.listen(port, "0.0.0.0", () => {
    console.log(`HTStation is running at http://127.0.0.1:${port}`);
  });
}
