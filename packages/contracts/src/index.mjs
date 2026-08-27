export const ROLES = Object.freeze(["admin", "operator", "viewer"]);
export const REGISTRATION_STATUSES = Object.freeze(["pending", "approved", "rejected"]);
export const JOB_STATUSES = Object.freeze(["queued", "preparing", "running", "stopping", "completed", "cancelled", "failed"]);
export const ACTIVE_JOB_STATUSES = Object.freeze(["queued", "preparing", "running", "stopping"]);
export const DATASET_STATUSES = Object.freeze(["collecting", "ready", "partial", "failed", "cancelled"]);

export const API_ERROR_CODES = Object.freeze({
  AUTH_REQUIRED: "AUTH_REQUIRED",
  FORBIDDEN: "FORBIDDEN",
  STATION_OCCUPIED: "STATION_OCCUPIED",
  STATION_OFFLINE: "STATION_OFFLINE",
  INVALID_AGENT_TOKEN: "INVALID_AGENT_TOKEN",
  UPLOAD_INCOMPLETE: "UPLOAD_INCOMPLETE",
});
