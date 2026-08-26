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
  logout: () => request("/auth/logout", { method: "POST" }),
  getCurrentUser: () => request("/auth/me"),
  getStorage: () => request("/system/storage"),
  getResources: () => request("/system/resources"),
  getStations: () => request("/stations"),
  getCatalog: () => request("/catalog/robotwin"),
  getJobs: () => request("/jobs"),
  getDatasets: () => request("/datasets"),
  getEpisodes: () => request("/episodes"),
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
