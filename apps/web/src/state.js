export const activeJobStatuses = new Set(["queued", "preparing", "running", "uploading", "stopping"]);

const initialView = globalThis.window?.location?.hash?.replace(/^#/, "") || "";
const storageGet = (key) => globalThis.sessionStorage?.getItem(key) || "";
const initialCaptureJobId = initialView.startsWith("capture/") ? initialView.slice("capture/".length) : "";
const initialDatasetWorkbenchId = initialView.startsWith("datasets/")
  ? decodeURIComponent(initialView.slice("datasets/".length))
  : "";
const initialModelWorkbenchId = initialView.startsWith("models/")
  ? decodeURIComponent(initialView.slice("models/".length))
  : "";
const initialEvalWorkbenchId = initialView.startsWith("eval/")
  ? decodeURIComponent(initialView.slice("eval/".length))
  : "";
const initialTrajectoryDatasetId = initialView.startsWith("trajectory/dataset/")
  ? decodeURIComponent(initialView.slice("trajectory/dataset/".length))
  : "";
const initialTrajectoryId = initialView.startsWith("trajectory/episode/")
  ? decodeURIComponent(initialView.slice("trajectory/episode/".length))
  : initialView.startsWith("trajectory/") && !initialTrajectoryDatasetId
    ? decodeURIComponent(initialView.slice("trajectory/".length))
    : "";

const allowedViews = ["overview", "stations", "datasets", "collection", "models", "eval", "catalog", "accounts"];

export const state = {
  stations: [],
  jobs: [],
  modelAssets: [],
  qcReports: [],
  modelAudits: [],
  evalRuns: [],
  episodes: [],
  catalog: { collection: { tasks: [] } },
  lerobotPolicies: { version: "lerobot-0.6.1", policies: [] },
  system: { storage: null, resources: null },
  selectedStationId: storageGet("htstation.station"),
  currentView: initialCaptureJobId
    ? "capture"
    : initialDatasetWorkbenchId
      ? "datasets"
      : initialModelWorkbenchId
        ? "models"
        : initialEvalWorkbenchId
          ? "eval"
          : (initialTrajectoryId || initialTrajectoryDatasetId || initialView === "trajectory")
          ? "trajectory"
          : allowedViews.includes(initialView)
            ? initialView
            : "overview",
  captureJobId: initialCaptureJobId,
  trajectoryId: initialTrajectoryId,
  trajectoryDatasetId: initialTrajectoryDatasetId,
  trajectoryInspection: null,
  trajectoryVideoIndex: 0,
  captureCamera: storageGet("htstation.captureCamera") || "wrist",
  lerobotMode: "manual_teaching",
  stationDetailId: storageGet("htstation.station"),
  datasets: [],
  assetFilter: "all",
  assetSearch: "",
  assetPage: 1,
  assetPageSize: 20,
  assetPageData: { items: [], total: 0, page: 1, pageSize: 20 },
  assetDetailId: initialDatasetWorkbenchId || "",
  assetDetailTab: "qc",
  qcReportCache: {},
  qcContactCamera: "",
  qcContactSlot: "t0",
  qcContactOnlyAnomaly: false,
  qcEpisodeFilter: "all",
  qcReferenceDatasetId: "",
  qcActionHorizon: 50,
  modelDetailId: initialModelWorkbenchId || "",
  modelDetailTab: "audit",
  modelAuditCache: {},
  modelAuditBasePath: "",
  modelAuditDatasetId: "",
  modelAuditCheckVisionFrozen: true,
  evalDetailId: initialEvalWorkbenchId || "",
  evalDetailTab: "funnel",
  evalRunCache: {},
  evalSliceDim: "",
  evalWallFilter: "all",
  evalCockpitTab: initialEvalWorkbenchId ? "history" : "live",
  cockpitModelId: "",
  assetFiles: [],
  assetEpisodes: null,
  assetUploading: false,
  assetUploadProgress: null,
  conversionDatasetId: "",
  pendingUploads: [],
  currentUser: null,
  currentSession: null,
  boundStationId: "",
  apiOnline: false,
  previewEpisodeId: "",
  authMode: "login",
  registrationResult: null,
  registrationRequests: [],
  users: [],
  sessions: [],
  agentStatus: { status: "checking", stationId: null, checkedAt: null, lastSuccessfulHeartbeatAt: null },
};
