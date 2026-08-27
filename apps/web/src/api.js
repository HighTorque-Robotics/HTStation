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

export const api = {
  getHealth: () => request("/health"),
  login: (username, password) => request("/auth/login", json("POST", { username, password })),
  register: (body) => request("/auth/register", json("POST", body)),
  getRegistrationStatus: (requestId) => request(`/auth/registration-status?requestId=${encodeURIComponent(requestId)}`),
  logout: () => request("/auth/logout", { method: "POST" }),
  getCurrentUser: () => request("/auth/me"),
  getRegistrationRequests: (status = "") => request(`/auth/registration-requests${status ? `?status=${encodeURIComponent(status)}` : ""}`),
  reviewRegistration: (requestId, body) => request(`/auth/registration-requests/${encodeURIComponent(requestId)}/review`, json("POST", body)),
  getUsers: () => request("/auth/users"),
  setUserStatus: (userId, status) => request(`/auth/users/${encodeURIComponent(userId)}/status`, json("POST", { status })),
  updateUserRole: (userId, body) => request(`/auth/users/${encodeURIComponent(userId)}/role`, json("POST", body)),
  deleteUser: (userId) => request(`/auth/users/${encodeURIComponent(userId)}`, { method: "DELETE" }),
  registerStation: (body) => request("/stations/register", json("POST", body)),
  deleteStation: (stationId) => request(`/stations/${encodeURIComponent(stationId)}`, { method: "DELETE" }),
  getStorage: () => request("/system/storage"),
  getResources: () => request("/system/resources"),
  getStations: () => request("/stations"),
  getCatalog: () => request("/catalog/robotwin"),
  updateCatalog: (body) => request("/catalog/robotwin", json("PUT", body)),
  getJobs: () => request("/jobs"),
  getDatasets: () => request("/datasets"),
  getEpisodes: () => request("/episodes"),
  deleteDataset: (datasetId) => request(`/datasets/${encodeURIComponent(datasetId)}`, { method: "DELETE" }),
  deleteEpisode: (episodeId) => request(`/episodes/${encodeURIComponent(episodeId)}`, { method: "DELETE" }),
  getDatasetFiles: (datasetId) => request(`/datasets/${encodeURIComponent(datasetId)}/files`),
  getDatasetArchiveUrl: (datasetId) => `/api/v1/datasets/${encodeURIComponent(datasetId)}/archive`,
  getUpload: (uploadId) => request(`/uploads/${encodeURIComponent(uploadId)}`),
  createUpload: (body) => request("/uploads", json("POST", body)),
  uploadFile: (uploadId, relativePath, body) => request(`/uploads/${encodeURIComponent(uploadId)}/files/${encodeURIComponent(relativePath)}`, {
    method: "PUT",
    body,
    headers: { "Content-Type": "application/octet-stream" },
  }),
  completeUpload: (uploadId) => request(`/uploads/${encodeURIComponent(uploadId)}/complete`, { method: "POST" }),
  createCollection: (body) => request("/jobs", json("POST", { kind: "robotwin.collection", ...body })),
  stopJob: (jobId) => request(`/jobs/${encodeURIComponent(jobId)}/stop`, { method: "POST" }),
  createReplay: (body) => request("/replays", json("POST", body)),
  stopReplay: (jobId) => request(`/replays/${encodeURIComponent(jobId)}/stop`, { method: "POST" }),
};

export { ApiError };
