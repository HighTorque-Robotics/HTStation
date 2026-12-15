import { randomUUID } from "node:crypto";
import {
  REPORT_STORAGE_DIRS,
  normalizeModelAuditReport,
  normalizeModelLineage,
  normalizeFluxvlaSpec,
} from "../../../packages/contracts/src/index.mjs";
import { invariant } from "./errors.mjs";
import { ReportStorage } from "./report-storage.mjs";

const isoNow = () => new Date().toISOString();
const createId = (prefix) => `${prefix}-${new Date().toISOString().slice(2, 10).replaceAll("-", "")}-${randomUUID().slice(0, 6).toUpperCase()}`;
const nonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export class ModelAuditService {
  constructor({ store, dataRoot }) {
    this.store = store;
    this.reports = new ReportStorage(dataRoot);
  }

  async registerModel(input, registeredBy = "operator") {
    invariant(isPlainObject(input), 400, "INVALID_BODY", "模型登记请求必须是 JSON 对象");
    invariant(nonEmptyString(input.name), 400, "MODEL_NAME_REQUIRED", "必须填写模型名称");
    invariant(nonEmptyString(input.checkpointPath), 400, "CHECKPOINT_PATH_REQUIRED", "必须提供模型权重路径");
    const createdAt = isoNow();
    const id = createId("MDL");
    const lineage = normalizeModelLineage(input.lineage || input);
    const executor = input.executor === "fluxvla" || lineage.framework === "fluxvla" ? "fluxvla" : "lerobot-rollout-v0.6.1";
    let fluxvlaSpec;
    if (executor === "fluxvla") {
      try {
        fluxvlaSpec = normalizeFluxvlaSpec(input.fluxvlaSpec, lineage);
      } catch (error) {
        invariant(false, 400, "INVALID_FLUXVLA_SPEC", error.message);
      }
    }
    if (fluxvlaSpec) {
      lineage.framework = "fluxvla";
      lineage.normStatsPath ||= fluxvlaSpec.statistics || null;
    }
    const asset = {
      executor,
      ...(fluxvlaSpec && { fluxvlaSpec }),
      id,
      name: input.name.trim(),
      version: nonEmptyString(input.version) ? input.version.trim() : "v1",
      status: input.status === "archived" || input.status === "failed" ? input.status : "ready",
      strategy: nonEmptyString(input.strategy) ? input.strategy.trim() : null,
      lerobotPolicy: nonEmptyString(input.lerobotPolicy) ? input.lerobotPolicy.trim() : (nonEmptyString(input.strategy) ? input.strategy.trim() : null),
      purpose: nonEmptyString(input.purpose) ? input.purpose.trim().slice(0, 256) : null,
      taskName: nonEmptyString(input.taskName) ? input.taskName.trim() : null,
      datasetId: nonEmptyString(input.datasetId) ? input.datasetId.trim() : (lineage.datasetVersionIds[0] || null),
      checkpointPath: input.checkpointPath.trim(),
      storageMode: input.storageMode === "local" ? "local" : "external",
      lineage,
      auditStatus: "pending",
      latestAuditReportId: null,
      registeredBy,
      createdAt,
      updatedAt: createdAt,
    };
    return this.store.transaction((draft) => {
      draft.modelAssets ||= [];
      draft.modelAssets.push(asset);
      draft.auditLogs ||= [];
      draft.auditLogs.push({ id: createId("AUD"), action: "model.asset.registered", actorId: registeredBy, targetId: id, createdAt });
      return asset;
    });
  }

  listAudits(filters = {}) {
    let items = (this.store.snapshot().modelAudits || []).map((item) => structuredClone(item));
    if (filters.modelId) items = items.filter((item) => item.modelId === filters.modelId);
    if (filters.status) items = items.filter((item) => item.status === filters.status);
    items.sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
    return items;
  }

  async getAudit(auditId) {
    const index = (this.store.snapshot().modelAudits || []).find((item) => item.id === auditId);
    invariant(index, 404, "MODEL_AUDIT_NOT_FOUND", `模型审计报告 ${auditId} 不存在`);
    const detail = await this.reports.readJson(REPORT_STORAGE_DIRS.modelAudit, index.id, "report.json").catch(() => null);
    return detail ? { ...structuredClone(index), detail } : structuredClone(index);
  }

  async createAudit(input, actorId = "system") {
    let normalized;
    try {
      normalized = normalizeModelAuditReport(input);
    } catch (error) {
      invariant(false, 400, "INVALID_CONTRACT", error.message);
    }
    const model = (this.store.snapshot().modelAssets || []).find((item) => item.id === normalized.modelId);
    invariant(model, 404, "MODEL_NOT_FOUND", `模型 ${normalized.modelId} 不存在`);
    const id = createId("AUDR");
    const createdAt = isoNow();
    await this.reports.writeJson(REPORT_STORAGE_DIRS.modelAudit, id, "report.json", { id, createdAt, createdBy: actorId, ...normalized });
    const record = {
      id,
      schemaVersion: normalized.schemaVersion,
      modelId: normalized.modelId,
      status: normalized.status,
      baseModel: normalized.baseModel,
      alertCount: normalized.alerts.length,
      frozenViolations: normalized.frozenLayerChecks.filter((item) => item?.passed === false).length,
      reportFile: "report.json",
      createdBy: actorId,
      createdAt,
    };
    return this.store.transaction((draft) => {
      draft.modelAudits ||= [];
      draft.modelAudits.push(record);
      const targetModel = draft.modelAssets?.find((item) => item.id === normalized.modelId);
      if (targetModel) {
        targetModel.latestAuditReportId = id;
        targetModel.auditStatus = normalized.status;
        targetModel.updatedAt = createdAt;
      }
      return record;
    });
  }
}
