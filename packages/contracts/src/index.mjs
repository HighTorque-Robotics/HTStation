import { normalizeFluxvlaConfigOverrides, SERVE_OVERRIDE_KEYS } from "./fluxvla-overrides.mjs";
export * from "./fluxvla-overrides.mjs";
export const CONTRACTS_SCHEMA_VERSION = 2;

export const ROLES = Object.freeze(["admin", "operator", "viewer"]);
export const REGISTRATION_STATUSES = Object.freeze(["pending", "approved", "rejected"]);
export const STATION_ROLES = Object.freeze(["sim", "real-collect", "eval", "dagger"]);
export const JOB_STATUSES = Object.freeze(["queued", "preparing", "running", "uploading", "stopping", "completed", "cancelled", "failed"]);
export const ACTIVE_JOB_STATUSES = Object.freeze(["queued", "preparing", "running", "uploading", "stopping"]);
export const DATASET_STATUSES = Object.freeze(["collecting", "ready", "partial", "failed", "cancelled"]);
export const DATASET_SOURCE_TYPES = Object.freeze(["sim", "real", "dagger", "converted", "uploaded"]);
export const DATASET_FORMATS = Object.freeze(["robotwin-hdf5", "lerobot-v2.1", "lerobot-v3"]);

export const QC_STATUSES = Object.freeze(["pending", "running", "passed", "warn", "failed"]);
export const GRASP_OUTCOMES = Object.freeze(["valid_grasp", "empty_close", "unclosed", "unknown"]);
export const MODEL_FRAMEWORKS = Object.freeze(["fluxvla", "lerobot", "openpi", "other"]);
export const AUDIT_STATUSES = Object.freeze(["pending", "passed", "warn", "failed"]);
export const EVAL_MODES = Object.freeze(["sim", "real", "dagger"]);
export const DEFAULT_EVAL_FUNNEL_STAGES = Object.freeze([
  "no_lift",
  "lift",
  "transport",
  "in_target_zone",
  "released",
  "home_at_end",
  "strict_success",
]);

export const REPORT_STORAGE_DIRS = Object.freeze({
  qc: "qc-reports",
  modelAudit: "model-audits",
  eval: "eval-runs",
});

export const API_ERROR_CODES = Object.freeze({
  AUTH_REQUIRED: "AUTH_REQUIRED",
  FORBIDDEN: "FORBIDDEN",
  STATION_OCCUPIED: "STATION_OCCUPIED",
  STATION_OFFLINE: "STATION_OFFLINE",
  INVALID_AGENT_TOKEN: "INVALID_AGENT_TOKEN",
  INVALID_REPORTER_TOKEN: "INVALID_REPORTER_TOKEN",
  UPLOAD_INCOMPLETE: "UPLOAD_INCOMPLETE",
  INVALID_CONTRACT: "INVALID_CONTRACT",
});

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const nonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;
const finiteNumberOrNull = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const stringList = (value, max = 64) => (Array.isArray(value)
  ? [...new Set(value.filter(nonEmptyString).map((item) => item.trim()))].slice(0, max)
  : []);

export const normalizeCameraRoleDefaults = (value) => Object.fromEntries(
  ["head", "top", "wrist"].filter((key) => nonEmptyString(value?.[key])).map((key) => [key, value[key].trim().slice(0, 128)]),
);

export const normalizeStationRoles = (roles, capabilities = []) => {
  const valid = new Set(STATION_ROLES);
  const explicit = Array.isArray(roles)
    ? [...new Set(roles.filter((item) => typeof item === "string").map((item) => item.trim()).filter((item) => valid.has(item)))]
    : [];
  if (explicit.length) return explicit;
  const caps = new Set(Array.isArray(capabilities) ? capabilities : []);
  const inferred = [];
  if (caps.has("robotwin.collection") || caps.has("robotwin.replay")) inferred.push("sim");
  if (caps.has("lerobot.collection")) inferred.push("real-collect");
  if (caps.has("lerobot.deployment") || caps.has("lerobot.rollout") || caps.has("fluxvla.deployment")) inferred.push("eval");
  if (caps.has("fluxvla.dagger") || caps.has("dagger.collection")) inferred.push("dagger");
  return inferred;
};

export const normalizeDatasetLineage = (input = {}) => {
  if (!isPlainObject(input)) return {};
  return {
    sourceType: DATASET_SOURCE_TYPES.includes(input.sourceType) ? input.sourceType : null,
    targetFormat: DATASET_FORMATS.includes(input.targetFormat) ? input.targetFormat : null,
    sourceDatasetIds: stringList(input.sourceDatasetIds || (input.sourceDatasetId ? [input.sourceDatasetId] : []), 32),
    mixRatios: isPlainObject(input.mixRatios) ? structuredClone(input.mixRatios) : null,
    parentModelId: nonEmptyString(input.parentModelId) ? input.parentModelId.trim() : null,
    evalRunId: nonEmptyString(input.evalRunId) ? input.evalRunId.trim() : null,
    scriptHash: nonEmptyString(input.scriptHash) ? input.scriptHash.trim() : null,
  };
};

export const normalizeDatasetQcReport = (input) => {
  if (!isPlainObject(input)) throw new Error("DatasetQcReport 必须是 JSON 对象");
  if (!nonEmptyString(input.datasetId)) throw new Error("DatasetQcReport 缺少 datasetId");
  const status = QC_STATUSES.includes(input.status) ? input.status : "passed";
  const domain = ["sim", "real"].includes(input.domain) ? input.domain : "sim";
  return {
    schemaVersion: Number(input.schemaVersion) || CONTRACTS_SCHEMA_VERSION,
    datasetId: input.datasetId.trim(),
    domain,
    status,
    actionHorizon: Number.isInteger(Number(input.actionHorizon)) ? Number(input.actionHorizon) : null,
    summary: isPlainObject(input.summary) ? {
      episodeCount: finiteNumberOrNull(input.summary.episodeCount),
      cleanEpisodeCount: finiteNumberOrNull(input.summary.cleanEpisodeCount),
      warnEpisodeCount: finiteNumberOrNull(input.summary.warnEpisodeCount),
      failedEpisodeCount: finiteNumberOrNull(input.summary.failedEpisodeCount),
      flaggedEpisodeCount: finiteNumberOrNull(input.summary.flaggedEpisodeCount),
      usableRate: finiteNumberOrNull(input.summary.usableRate),
      cleanPassRate: finiteNumberOrNull(input.summary.cleanPassRate),
      passRate: finiteNumberOrNull(input.summary.passRate),
      validAnchorRate: finiteNumberOrNull(input.summary.validAnchorRate),
      boundaryClampRate: finiteNumberOrNull(input.summary.boundaryClampRate),
      issueCount: finiteNumberOrNull(input.summary.issueCount),
      warningCount: finiteNumberOrNull(input.summary.warningCount),
    } : {},
    structural: isPlainObject(input.structural) ? structuredClone(input.structural) : {},
    labels: isPlainObject(input.labels) ? structuredClone(input.labels) : {},
    distribution: isPlainObject(input.distribution) ? structuredClone(input.distribution) : {},
    kinematics: isPlainObject(input.kinematics) ? structuredClone(input.kinematics) : {},
    telemetry: isPlainObject(input.telemetry) ? structuredClone(input.telemetry) : {},
    actionChunk: isPlainObject(input.actionChunk) ? structuredClone(input.actionChunk) : {},
    normStatsAudit: isPlainObject(input.normStatsAudit) ? structuredClone(input.normStatsAudit) : {},
    visualContactSheet: isPlainObject(input.visualContactSheet) ? structuredClone(input.visualContactSheet) : {},
    episodes: Array.isArray(input.episodes) ? structuredClone(input.episodes) : [],
    issues: Array.isArray(input.issues) ? structuredClone(input.issues) : [],
    warnings: Array.isArray(input.warnings) ? structuredClone(input.warnings) : [],
  };
};

export const normalizeModelLineage = (input = {}) => {
  if (!isPlainObject(input)) return {};
  return {
    framework: MODEL_FRAMEWORKS.includes(input.framework) ? input.framework : "other",
    baseModel: nonEmptyString(input.baseModel) ? input.baseModel.trim() : null,
    baseModelPath: nonEmptyString(input.baseModelPath) ? input.baseModelPath.trim() : null,
    checkpointStep: Number.isInteger(Number(input.checkpointStep)) ? Number(input.checkpointStep) : null,
    datasetVersionIds: stringList(input.datasetVersionIds, 32),
    datasetMix: isPlainObject(input.datasetMix) ? structuredClone(input.datasetMix) : null,
    normStatsPath: nonEmptyString(input.normStatsPath) ? input.normStatsPath.trim() : null,
    imageKeys: stringList(input.imageKeys, 16),
    maxTokenLen: Number.isInteger(Number(input.maxTokenLen)) ? Number(input.maxTokenLen) : null,
    parentModelId: nonEmptyString(input.parentModelId) ? input.parentModelId.trim() : null,
  };
};

export const normalizeModelAuditReport = (input) => {
  if (!isPlainObject(input)) throw new Error("ModelAuditReport 必须是 JSON 对象");
  if (!nonEmptyString(input.modelId)) throw new Error("ModelAuditReport 缺少 modelId");
  const status = AUDIT_STATUSES.includes(input.status) ? input.status : "passed";
  return {
    schemaVersion: Number(input.schemaVersion) || CONTRACTS_SCHEMA_VERSION,
    modelId: input.modelId.trim(),
    status,
    baseModel: nonEmptyString(input.baseModel) ? input.baseModel.trim() : null,
    weightDiffVsBase: Array.isArray(input.weightDiffVsBase) ? structuredClone(input.weightDiffVsBase) : [],
    frozenLayerChecks: Array.isArray(input.frozenLayerChecks) ? structuredClone(input.frozenLayerChecks) : [],
    exportParity: isPlainObject(input.exportParity) ? structuredClone(input.exportParity) : {},
    normStatsConsistency: isPlainObject(input.normStatsConsistency) ? structuredClone(input.normStatsConsistency) : {},
    trainingTelemetry: isPlainObject(input.trainingTelemetry) ? structuredClone(input.trainingTelemetry) : null,
    alerts: Array.isArray(input.alerts) ? structuredClone(input.alerts) : [],
  };
};

export const normalizeRolloutEpisode = (input, index = 0) => {
  if (!isPlainObject(input)) throw new Error(`RolloutEpisode[${index}] 必须是 JSON 对象`);
  return {
    episodeIndex: Number.isInteger(Number(input.episodeIndex)) ? Number(input.episodeIndex) : index,
    rolloutId: nonEmptyString(input.rolloutId) ? input.rolloutId.trim() : `RO-${String(index).padStart(4, "0")}`,
    task: nonEmptyString(input.task) ? input.task.trim() : null,
    success: input.success === true ? true : (input.success === false ? false : null),
    zeroInterventionSuccess: input.zeroInterventionSuccess === true,
    humanSteps: Number.isInteger(Number(input.humanSteps)) ? Number(input.humanSteps) : 0,
    totalSteps: Number.isInteger(Number(input.totalSteps)) ? Number(input.totalSteps) : null,
    funnelStage: nonEmptyString(input.funnelStage) ? input.funnelStage.trim() : null,
    funnelFlags: isPlainObject(input.funnelFlags) ? structuredClone(input.funnelFlags) : {},
    endpointErrorMm: finiteNumberOrNull(input.endpointErrorMm),
    actionQuality: isPlainObject(input.actionQuality) ? structuredClone(input.actionQuality) : {},
    takeoverSegments: Array.isArray(input.takeoverSegments) ? structuredClone(input.takeoverSegments) : [],
    attributionTags: stringList(input.attributionTags, 32),
    notes: nonEmptyString(input.notes) ? input.notes.trim().slice(0, 512) : null,
    parameters: isPlainObject(input.parameters) ? structuredClone(input.parameters) : {},
    keyframes: isPlainObject(input.keyframes) ? structuredClone(input.keyframes) : null,
    sourceEpisodeId: nonEmptyString(input.sourceEpisodeId) ? input.sourceEpisodeId.trim() : null,
  };
};

export const normalizeEvalRun = (input) => {
  if (!isPlainObject(input)) throw new Error("EvalRun 必须是 JSON 对象");
  if (!nonEmptyString(input.modelId)) throw new Error("EvalRun 缺少 modelId");
  const mode = EVAL_MODES.includes(input.mode) ? input.mode : "real";
  const rollouts = Array.isArray(input.rollouts)
    ? input.rollouts.map((item, index) => normalizeRolloutEpisode(item, index))
    : [];
  return {
    schemaVersion: Number(input.schemaVersion) || CONTRACTS_SCHEMA_VERSION,
    name: nonEmptyString(input.name) ? input.name.trim() : `${input.modelId.trim()} · ${mode}`,
    modelId: input.modelId.trim(),
    stationId: nonEmptyString(input.stationId) ? input.stationId.trim() : null,
    mode,
    taskName: nonEmptyString(input.taskName) ? input.taskName.trim() : null,
    parameters: isPlainObject(input.parameters) ? structuredClone(input.parameters) : {},
    funnelStages: Array.isArray(input.funnelStages) && input.funnelStages.length
      ? stringList(input.funnelStages, 24)
      : [...DEFAULT_EVAL_FUNNEL_STAGES],
    funnelSummary: isPlainObject(input.funnelSummary) ? structuredClone(input.funnelSummary) : {},
    actionQualitySummary: isPlainObject(input.actionQualitySummary) ? structuredClone(input.actionQualitySummary) : {},
    daggerSummary: isPlainObject(input.daggerSummary) ? structuredClone(input.daggerSummary) : null,
    daggerDatasetId: nonEmptyString(input.daggerDatasetId) ? input.daggerDatasetId.trim() : null,
    slices: isPlainObject(input.slices) ? structuredClone(input.slices) : {},
    sourceDir: nonEmptyString(input.sourceDir) ? input.sourceDir.trim() : null,
    rollouts,
  };
};

export const FLUXVLA_SERVE_MODES = Object.freeze(["remote_tcp", "local_ipc"]);
// Keep old registrations and clients readable without exposing a third topology.
export const normalizeFluxvlaServeMode = (value) => value === "external_tcp" ? "remote_tcp" : value;
export const FLUXVLA_INFERENCE_MODES = Object.freeze(["sync", "async"]);
export const FLUXVLA_RTC_METHODS = Object.freeze(["none", "prefix", "guidance"]);

export const normalizeFluxvlaSpec = (input = {}, lineage = {}) => {
  const spec = isPlainObject(input) ? input : {};
  const text = (key) => nonEmptyString(spec[key]) ? spec[key].trim() : null;
  const configOverrides = normalizeFluxvlaConfigOverrides(spec.configOverrides);
  const serveMode = normalizeFluxvlaServeMode(spec.serveMode);
  return {
    ...(spec.cockpitSession === true && { cockpitSession: true }),
    ...(Object.keys(configOverrides).length > 0 && { configOverrides }),
    profile: text("profile"),
    modelClass: text("modelClass"),
    modelConfig: text("modelConfig"),
    statistics: text("statistics") || lineage?.normStatsPath || null,
    tokenizerRoot: text("tokenizerRoot"),
    kernelBackend: text("kernelBackend"),
    moeBackend: text("moeBackend"),
    serveMode: FLUXVLA_SERVE_MODES.includes(serveMode) ? serveMode : null,
    endpoint: text("endpoint") || text("externalEndpoint"),
    defaultInferenceMode: FLUXVLA_INFERENCE_MODES.includes(spec.defaultInferenceMode) ? spec.defaultInferenceMode : null,
    defaultRtcMethod: FLUXVLA_RTC_METHODS.includes(spec.defaultRtcMethod) ? spec.defaultRtcMethod : null,
    defaultRtcUseVjp: typeof spec.defaultRtcUseVjp === "boolean" ? spec.defaultRtcUseVjp : null,
    returnToZeroOnExit: spec.returnToZeroOnExit !== false,
    multiTurn: spec.multiTurn === true,
    dryRun: spec.dryRun === true,
    mode: spec.mode === "dagger" ? "dagger" : "rollout",
  };
};

export const fluxvlaProfile = (spec) => spec.profile || (spec.mode === "dagger" && !spec.dryRun
  ? "deploy/configs/openpi_panthera_15000_dagger.yaml" : "deploy/configs/openpi_panthera_15000_async.yaml");

export const buildFluxvlaServeArgs = ({ checkpointPath, policyEndpoint, device = "cuda:0", fluxvlaSpec = {}, normStatsPath = null }) => {
  const args = ["-u", "-m", "deploy.panthera.serve", "--config", fluxvlaProfile(fluxvlaSpec), "--device", device || "cuda:0"];
  const policy = {
    checkpoint: checkpointPath, endpoint: policyEndpoint, model: fluxvlaSpec.modelClass,
    model_config: fluxvlaSpec.modelConfig, statistics: fluxvlaSpec.statistics || normStatsPath,
    tokenizer_root: fluxvlaSpec.tokenizerRoot, kernel_backend: fluxvlaSpec.kernelBackend, moe_backend: fluxvlaSpec.moeBackend,
  };
  for (const [key, value] of Object.entries(policy)) {
    if (value) args.push("--set", `policy.${key}=${value}`);
  }
  for (const [key, value] of Object.entries(normalizeFluxvlaConfigOverrides(fluxvlaSpec.configOverrides))) {
    if (SERVE_OVERRIDE_KEYS.includes(key)) args.push("--set", `${key}=${value}`);
  }
  return args;
};
