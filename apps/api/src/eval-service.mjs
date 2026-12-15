import { randomUUID } from "node:crypto";
import {
  REPORT_STORAGE_DIRS,
  normalizeEvalRun,
} from "../../../packages/contracts/src/index.mjs";
import { invariant } from "./errors.mjs";
import { ReportStorage } from "./report-storage.mjs";

const isoNow = () => new Date().toISOString();
const createId = () => `EVAL-${new Date().toISOString().slice(2, 10).replaceAll("-", "")}-${randomUUID().slice(0, 6).toUpperCase()}`;

export class EvalService {
  constructor({ store, dataRoot }) {
    this.store = store;
    this.reports = new ReportStorage(dataRoot);
  }

  listEvalRuns(filters = {}) {
    let items = (this.store.snapshot().evalRuns || []).map((item) => structuredClone(item));
    if (filters.modelId) items = items.filter((item) => item.modelId === filters.modelId);
    if (filters.mode) items = items.filter((item) => item.mode === filters.mode);
    if (filters.stationId) items = items.filter((item) => item.stationId === filters.stationId);
    items.sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
    return items;
  }

  async getEvalRun(evalRunId) {
    const index = (this.store.snapshot().evalRuns || []).find((item) => item.id === evalRunId);
    invariant(index, 404, "EVAL_RUN_NOT_FOUND", `评测批次 ${evalRunId} 不存在`);
    const detail = await this.reports.readJson(REPORT_STORAGE_DIRS.eval, index.id, "report.json").catch(() => null);
    return detail ? { ...structuredClone(index), detail } : structuredClone(index);
  }

  async createEvalRun(input, actorId = "system") {
    let normalized;
    try {
      normalized = normalizeEvalRun(input);
    } catch (error) {
      invariant(false, 400, "INVALID_CONTRACT", error.message);
    }
    const snapshot = this.store.snapshot();
    const model = (snapshot.modelAssets || []).find((item) => item.id === normalized.modelId);
    invariant(model, 404, "MODEL_NOT_FOUND", `模型 ${normalized.modelId} 不存在`);
    const deploymentJobId = normalized.parameters.deploymentJobId;
    const effectiveConfig = deploymentJobId && snapshot.jobs?.find((job) => job.id === deploymentJobId)?.spec?.effectiveConfig;
    if (effectiveConfig) {
      normalized.parameters.profilePath ??= effectiveConfig.profilePath;
      normalized.parameters.profileSha256 ??= effectiveConfig.profileSha256;
    }
    const id = createId();
    const createdAt = isoNow();
    const totalRollouts = normalized.rollouts.length;
    const successCount = normalized.rollouts.filter((item) => item.success).length;
    const zeroInterventionCount = normalized.rollouts.filter((item) => item.zeroInterventionSuccess).length;
    await this.reports.writeJson(REPORT_STORAGE_DIRS.eval, id, "report.json", {
      id, createdAt, createdBy: actorId, ...normalized, ...(effectiveConfig && { effectiveConfig }),
    });
    const record = {
      id,
      schemaVersion: normalized.schemaVersion,
      name: normalized.name,
      modelId: normalized.modelId,
      stationId: normalized.stationId,
      mode: normalized.mode,
      taskName: normalized.taskName,
      parameters: normalized.parameters,
      funnelStages: normalized.funnelStages,
      funnelSummary: normalized.funnelSummary,
      actionQualitySummary: normalized.actionQualitySummary,
      daggerSummary: normalized.daggerSummary,
      daggerDatasetId: normalized.daggerDatasetId,
      rolloutCount: totalRollouts,
      successRate: totalRollouts ? successCount / totalRollouts : null,
      zeroInterventionSuccessRate: totalRollouts ? zeroInterventionCount / totalRollouts : null,
      reportFile: "report.json",
      createdBy: actorId,
      createdAt,
    };
    return this.store.transaction((draft) => {
      draft.evalRuns ||= [];
      draft.evalRuns.push(record);
      return record;
    });
  }

  resolveArtifactPath(evalRunId, relativePath) {
    const index = (this.store.snapshot().evalRuns || []).find((item) => item.id === evalRunId);
    invariant(index, 404, "EVAL_RUN_NOT_FOUND", `评测批次 ${evalRunId} 不存在`);
    return this.reports.resolveArtifactPath(REPORT_STORAGE_DIRS.eval, index.id, relativePath);
  }
}
