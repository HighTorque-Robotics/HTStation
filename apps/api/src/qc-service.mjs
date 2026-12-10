import { randomUUID } from "node:crypto";
import {
  REPORT_STORAGE_DIRS,
  normalizeDatasetQcReport,
} from "../../../packages/contracts/src/index.mjs";
import { invariant } from "./errors.mjs";
import { ReportStorage } from "./report-storage.mjs";

const isoNow = () => new Date().toISOString();
const createId = () => `QC-${new Date().toISOString().slice(2, 10).replaceAll("-", "")}-${randomUUID().slice(0, 6).toUpperCase()}`;

export class QcService {
  constructor({ store, dataRoot }) {
    this.store = store;
    this.reports = new ReportStorage(dataRoot);
  }

  listReports(filters = {}) {
    let items = (this.store.snapshot().qcReports || []).map((item) => structuredClone(item));
    if (filters.datasetId) items = items.filter((item) => item.datasetId === filters.datasetId);
    if (filters.status) items = items.filter((item) => item.status === filters.status);
    items.sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
    return items;
  }

  async getReport(reportId) {
    const index = (this.store.snapshot().qcReports || []).find((item) => item.id === reportId);
    invariant(index, 404, "QC_REPORT_NOT_FOUND", `质检报告 ${reportId} 不存在`);
    const detail = await this.reports.readJson(REPORT_STORAGE_DIRS.qc, index.id, "report.json").catch(() => null);
    return detail ? { ...structuredClone(index), detail } : structuredClone(index);
  }

  async createReport(input, actorId = "system") {
    let normalized;
    try {
      normalized = normalizeDatasetQcReport(input);
    } catch (error) {
      invariant(false, 400, "INVALID_CONTRACT", error.message);
    }
    const dataset = (this.store.snapshot().datasets || []).find((item) => item.id === normalized.datasetId);
    invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${normalized.datasetId} 不存在`);
    const id = createId();
    const createdAt = isoNow();
    await this.reports.writeJson(REPORT_STORAGE_DIRS.qc, id, "report.json", { id, createdAt, createdBy: actorId, ...normalized });
    const record = {
      id,
      schemaVersion: normalized.schemaVersion,
      datasetId: normalized.datasetId,
      status: normalized.status,
      actionHorizon: normalized.actionHorizon,
      summary: normalized.summary,
      issueCount: normalized.issues.length,
      warningCount: normalized.warnings.length,
      reportFile: "report.json",
      createdBy: actorId,
      createdAt,
    };
    return this.store.transaction((draft) => {
      draft.qcReports ||= [];
      draft.qcReports.push(record);
      const targetDataset = draft.datasets?.find((item) => item.id === normalized.datasetId);
      if (targetDataset) {
        targetDataset.latestQcReportId = id;
        targetDataset.qcStatus = normalized.status;
        targetDataset.updatedAt = createdAt;
      }
      return record;
    });
  }

  resolveArtifactPath(reportId, relativePath) {
    const index = (this.store.snapshot().qcReports || []).find((item) => item.id === reportId);
    invariant(index, 404, "QC_REPORT_NOT_FOUND", `质检报告 ${reportId} 不存在`);
    return this.reports.resolveArtifactPath(REPORT_STORAGE_DIRS.qc, index.id, relativePath);
  }
}
