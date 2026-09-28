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

const localAgentRequest = async (path, options = {}, { timeoutMs = 1200 } = {}) => {
  const controller = new AbortController();
  const timeout = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://127.0.0.1:4174${path}`, {
      ...options,
      mode: "cors",
      cache: "no-store",
      headers: { Accept: "application/json", "Content-Type": "application/json", ...(options.headers || {}) },
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload?.error?.message || `本机 Agent 返回 HTTP ${response.status}`);
    return payload.data;
  } finally {
    globalThis.clearTimeout(timeout);
  }
};

const getLocalAgentStatus = () => localAgentRequest("/status", { method: "GET" });
const bindLocalAgentSession = (challenge) => localAgentRequest("/bind-session", {
  method: "POST",
  body: JSON.stringify({ challenge }),
});

const enrollLocalAgentSession = (challenge) => localAgentRequest("/enroll-session", {
  method: "POST",
  body: JSON.stringify({ challenge }),
}, { timeoutMs: 15000 });

export const api = {
  getHealth: () => request("/health"),
  getLocalAgentStatus,
  bindLocalAgentSession,
  enrollLocalAgentSession,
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
  getTrainingJobs: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/training${query ? `?${query}` : ""}`);
  },
  getTrainingJob: (jobId) => request(`/training/${encodeURIComponent(jobId)}`),
  getTrainingEvents: (jobId) => request(`/training/${encodeURIComponent(jobId)}/events`),
  createTraining: (body) => request("/training", json("POST", body)),
  deleteTraining: (jobId) => request(`/training/${encodeURIComponent(jobId)}`, { method: "DELETE" }),
  getModels: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/models${query ? `?${query}` : ""}`);
  },
  getModel: (modelId) => request(`/models/${encodeURIComponent(modelId)}`),
  deleteModel: (modelId) => request(`/models/${encodeURIComponent(modelId)}`, { method: "DELETE" }),
  getDeployments: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/deployments${query ? `?${query}` : ""}`);
  },
  createDeployment: (body) => request("/deployments", json("POST", body)),
  updateCatalog: (body) => request("/catalog/robotwin", json("PUT", body)),
  getJobs: () => request("/jobs"),
  getJob: (jobId) => request(`/jobs/${encodeURIComponent(jobId)}`),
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
  inspectDatasetForPolicy: (datasetId, strategy, { fps = null } = {}) => {
    const params = new URLSearchParams({ strategy });
    if (fps !== null && fps !== undefined && fps !== "") params.set("fps", String(fps));
    return request(`/datasets/${encodeURIComponent(datasetId)}/conversion-preflight?${params}`);
  },
  createDatasetConversion: (datasetId, body) => request(`/datasets/${encodeURIComponent(datasetId)}/conversions`, json("POST", body)),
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
  controlLerobotJob: (jobId, command) => request(`/jobs/${encodeURIComponent(jobId)}/control`, json("POST", { command })),
  stopJob: (jobId) => request(`/jobs/${encodeURIComponent(jobId)}/stop`, { method: "POST" }),
  createReplay: (body) => request("/replays", json("POST", body)),
  stopReplay: (jobId) => request(`/replays/${encodeURIComponent(jobId)}/stop`, { method: "POST" }),
};

export { ApiError };
