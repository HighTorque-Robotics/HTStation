class ApiError extends Error {
  constructor(status, payload) {
    super(payload?.error?.message || `请求失败（${status}）`);
    this.name = "ApiError";
    this.status = status;
    this.code = payload?.error?.code || "REQUEST_FAILED";
    this.details = payload?.error?.details;
  }
}

const request = async (path, options = {}) => {
  const response = await fetch(`/api/v1${path}`, {
    ...options,
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, payload);
  return payload.data;
};

const json = (method, body) => ({ method, body: JSON.stringify(body) });

const localAgentRequest = async (path, options = {}, { timeoutMs = 1200, proxy = false } = {}) => {
  const pageHost = globalThis.location?.hostname || "";
  const isLoopbackPage = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(pageHost);
  if (proxy && pageHost && !isLoopbackPage) {
    try {
      return await request(`/local-agent${path}`, options);
    } catch (proxyError) {
      // 若服务端未开启同机 Agent，再尝试回退浏览器本机回环端口。
      void proxyError;
    }
  }
  const hosts = pageHost === "localhost" ? ["localhost", "127.0.0.1"] : ["127.0.0.1"];
  let lastError;
  for (const host of hosts) {
    try {
      const response = await fetch(`http://${host}:4174${path}`, {
        ...options,
        mode: "cors",
        cache: "no-store",
        headers: { Accept: "application/json", ...(options.body !== undefined && { "Content-Type": "application/json" }), ...options.headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const payload = await response.json();
      if (!response.ok) throw new ApiError(response.status, payload);
      return payload.data;
    } catch (error) {
      lastError = error;
    }
  }
  if (proxy) return request(`/local-agent${path}`, options);
  throw lastError;
};

const getLocalAgentStatus = () => localAgentRequest("/status", {}, { proxy: true });
const bindLocalAgentSession = (challenge) => localAgentRequest("/bind-session", json("POST", { challenge }), { proxy: true });
const enrollLocalAgentSession = (challenge) => localAgentRequest("/enroll-session", json("POST", { challenge }), { timeoutMs: 15000, proxy: true });

const browseLocalDirectory = async (path = "") => {
  const query = path ? `?path=${encodeURIComponent(path)}` : "";
  try {
    return await localAgentRequest(`/fs/browse${query}`, { method: "GET" }, { timeoutMs: 4000 });
  } catch {
    return request(`/fs/browse${query}`);
  }
};

const pickLocalDirectory = async ({ initialPath = "", title = "选择模型权重目录" } = {}) => {
  try {
    return await localAgentRequest("/fs/pick-directory", {
      method: "POST",
      body: JSON.stringify({ initialPath, title }),
    }, { timeoutMs: 120000 });
  } catch {
    return request("/fs/pick-directory", json("POST", { initialPath, title }));
  }
};

export const api = {
  getHealth: () => request("/health"),
  getLocalAgentStatus,
  bindLocalAgentSession,
  enrollLocalAgentSession,
  browseLocalDirectory,
  pickLocalDirectory,
  login: (username, password) => request("/auth/login", json("POST", { username, password })),
  register: (body) => request("/auth/register", json("POST", body)),
  getRegistrationStatus: (requestId) => request(`/auth/registration-status?requestId=${encodeURIComponent(requestId)}`),
  logout: () => request("/auth/logout", { method: "POST" }),
  getCurrentUser: () => request("/auth/me"),
  getSessions: () => request("/auth/sessions"),
  createStationContextChallenge: () => request("/auth/station-context/challenge", json("POST", {})),
  getRegistrationRequests: (status = "") => request(`/auth/registration-requests${status ? `?status=${encodeURIComponent(status)}` : ""}`),
  reviewRegistration: (requestId, body) => request(`/auth/registration-requests/${encodeURIComponent(requestId)}/review`, json("POST", body)),
  getUsers: () => request("/auth/users"),
  setUserStatus: (userId, status) => request(`/auth/users/${encodeURIComponent(userId)}/status`, json("POST", { status })),
  updateUserRole: (userId, body) => request(`/auth/users/${encodeURIComponent(userId)}/role`, json("POST", body)),
  deleteUser: (userId) => request(`/auth/users/${encodeURIComponent(userId)}`, { method: "DELETE" }),
  registerStation: (body) => request("/stations/register", json("POST", body)),
  renameStation: (stationId, name) => request(`/stations/${encodeURIComponent(stationId)}/rename`, json("POST", { name })),
  deleteStation: (stationId) => request(`/stations/${encodeURIComponent(stationId)}`, { method: "DELETE" }),
  getStorage: () => request("/system/storage"),
  getStorageQuota: () => request("/system/storage/quota"),
  getResources: () => request("/system/resources"),
  runStorageCleanup: (body = {}) => request("/maintenance/cleanup", json("POST", body)),
  runConsistencyScan: () => request("/maintenance/consistency-scan", json("POST", {})),
  getRecycleBin: () => request("/maintenance/recycle-bin"),
  getConsistencyReports: () => request("/maintenance/consistency-reports"),
  restoreFromRecycleBin: (recycleId) => request("/maintenance/recycle-bin/restore", json("POST", { recycleId })),
  getStations: () => request("/stations"),
  scanHardware: (stationId, body = {}) => request(`/stations/${encodeURIComponent(stationId)}/hardware-discovery`, json("POST", body)),
  getCatalog: () => request("/catalog/robotwin"),
  getLerobotPolicies: () => request("/policies/lerobot"),
  getFluxvlaProfiles: (params = {}) => request("/fluxvla/profiles?" + new URLSearchParams(params)),
  getModels: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/models${query ? `?${query}` : ""}`);
  },
  registerModel: (body) => request("/models", json("POST", body)),
  getModel: (modelId) => request(`/models/${encodeURIComponent(modelId)}`),
  runModelAudit: (modelId, body = {}) => request(`/models/${encodeURIComponent(modelId)}/audit-runs`, json("POST", body)),
  deleteModel: (modelId) => request(`/models/${encodeURIComponent(modelId)}`, { method: "DELETE" }),
  getQcReports: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/qc-reports${query ? `?${query}` : ""}`);
  },
  getQcReport: (reportId) => request(`/qc-reports/${encodeURIComponent(reportId)}`),
  createQcReport: (body) => request("/qc-reports", json("POST", body)),
  getModelAudits: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/model-audits${query ? `?${query}` : ""}`);
  },
  getModelAudit: (auditId) => request(`/model-audits/${encodeURIComponent(auditId)}`),
  createModelAudit: (body) => request("/model-audits", json("POST", body)),
  getEvalRuns: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/eval-runs${query ? `?${query}` : ""}`);
  },
  getEvalRun: (evalRunId) => request(`/eval-runs/${encodeURIComponent(evalRunId)}`),
  createEvalRun: (body) => request("/eval-runs", json("POST", body)),
  analyzeEvalRun: (body) => request("/eval-runs/analyze", json("POST", body)),
  updateRolloutAttribution: (evalRunId, rolloutId, body) => request(`/eval-runs/${encodeURIComponent(evalRunId)}/rollouts/${encodeURIComponent(rolloutId)}`, json("PATCH", body)),
  registerDaggerDataset: (evalRunId, body) => request(`/eval-runs/${encodeURIComponent(evalRunId)}/dagger-dataset`, json("POST", body)),
  getEvalArtifactUrl: (evalRunId, relativePath) => `/api/v1/eval-runs/${encodeURIComponent(evalRunId)}/artifacts/${String(relativePath || "").split("/").map(encodeURIComponent).join("/")}`,
  getDeployments: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/deployments${query ? `?${query}` : ""}`);
  },
  modelService: (action, body) => request(`/model-services/${action}`, json("POST", body)),
  createDeployment: (body) => request("/deployments", json("POST", body)),
  updateCatalog: (body) => request("/catalog/robotwin", json("PUT", body)),
  getJobs: () => request("/jobs"),
  logStream: (resource, id) => new EventSource(`/api/v1/${resource}/${encodeURIComponent(id)}/logs`),
  getJobEvents: (id) => request(`/jobs/${encodeURIComponent(id)}/events`),
  getJob: (jobId, options) => request(`/jobs/${encodeURIComponent(jobId)}`, options),
  getDatasets: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/datasets${query ? `?${query}` : ""}`);
  },
  getEpisodes: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/episodes${query ? `?${query}` : ""}`);
  },
  getEpisodeInspection: (episodeId) => request(`/episodes/${encodeURIComponent(episodeId)}/inspection`),
  renameDataset: (datasetId, name) => request(`/datasets/${encodeURIComponent(datasetId)}/rename`, json("POST", { name })),
  deleteDataset: (datasetId) => request(`/datasets/${encodeURIComponent(datasetId)}`, { method: "DELETE" }),
  inspectDatasetForPolicy: (datasetId, strategy = "lerobot_v21", { fps = null, storageMode = "video", cameraProfile = "lerobot" } = {}) => {
    const params = new URLSearchParams({ strategy, storageMode, cameraProfile });
    if (fps !== null && fps !== undefined && fps !== "") params.set("fps", String(fps));
    return request(`/datasets/${encodeURIComponent(datasetId)}/conversion-preflight?${params}`);
  },
  createDatasetConversion: (datasetId, body) => request(`/datasets/${encodeURIComponent(datasetId)}/conversions`, json("POST", body)),
  runDatasetQc: (datasetId, body = {}) => request(`/datasets/${encodeURIComponent(datasetId)}/qc-runs`, json("POST", body)),
  updateDatasetQcReview: (datasetId, body) => request(`/datasets/${encodeURIComponent(datasetId)}/qc-review`, json("PUT", body)),
  getQcReportArtifactUrl: (reportId, relativePath) => `/api/v1/qc-reports/${encodeURIComponent(reportId)}/artifacts/${String(relativePath || "").split("/").map(encodeURIComponent).join("/")}`,
  deleteEpisode: (episodeId) => request(`/episodes/${encodeURIComponent(episodeId)}`, { method: "DELETE" }),
  getDatasetFiles: (datasetId, params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/datasets/${encodeURIComponent(datasetId)}/files${query ? `?${query}` : ""}`);
  },
  getDatasetArchiveUrl: (datasetId) => `/api/v1/datasets/${encodeURIComponent(datasetId)}/archive`,
  getUpload: (uploadId, { signal } = {}) => request(`/uploads/${encodeURIComponent(uploadId)}`, { signal }),
  createUpload: (body, { signal } = {}) => request("/uploads", { ...json("POST", body), signal }),
  deleteUpload: (uploadId, { signal } = {}) => request(`/uploads/${encodeURIComponent(uploadId)}`, { method: "DELETE", signal }),
  uploadFile: (uploadId, relativePath, body, { signal } = {}) => request(`/uploads/${encodeURIComponent(uploadId)}/files/${encodeURIComponent(relativePath)}`, {
    method: "PUT",
    body,
    signal,
    headers: { "Content-Type": "application/octet-stream" },
  }),
  uploadChunk: (uploadId, relativePath, body, { start, end, total, chunkSha256 = null, signal } = {}) => request(`/uploads/${encodeURIComponent(uploadId)}/files/${encodeURIComponent(relativePath)}`, {
    method: "PUT",
    body,
    signal,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Range": `bytes ${start}-${end}/${total}`,
      ...(chunkSha256 ? { "X-HTStation-Chunk-Sha256": chunkSha256 } : {}),
    },
  }),
  completeUpload: (uploadId, { signal } = {}) => request(`/uploads/${encodeURIComponent(uploadId)}/complete`, { method: "POST", signal }),
  createCollection: (body) => request("/jobs", json("POST", { kind: "robotwin.collection", ...body })),
  createLerobotCollection: (body) => request("/jobs", json("POST", { kind: "lerobot.collection", ...body })),
  controlLerobotJob: (jobId, command, extra = {}) => request(`/jobs/${encodeURIComponent(jobId)}/control`, json("POST", { command, ...extra })),
  stopJob: (jobId) => request(`/jobs/${encodeURIComponent(jobId)}/stop`, { method: "POST" }),
  createReplay: (body) => request("/replays", json("POST", body)),
  stopReplay: (jobId) => request(`/replays/${encodeURIComponent(jobId)}/stop`, { method: "POST" }),
};

export { ApiError };
