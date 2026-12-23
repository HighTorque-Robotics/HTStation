import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REPORT_STORAGE_DIRS,
  normalizeDatasetQcReport,
} from "../../../packages/contracts/src/index.mjs";
import { invariant } from "./errors.mjs";
import { ReportStorage } from "./report-storage.mjs";

const isoNow = () => new Date().toISOString();
const createId = () => `QC-${new Date().toISOString().slice(2, 10).replaceAll("-", "")}-${randomUUID().slice(0, 6).toUpperCase()}`;
const datasetQcScript = join(dirname(fileURLToPath(import.meta.url)), "../../station-agent/src/dataset_qc.py");
const createAbortError = (message = "质检任务已取消") => {
  const err = new Error(message);
  err.aborted = true;
  err.code = "JOB_ABORTED";
  return err;
};

export class QcService {
  constructor({
    store,
    dataRoot,
    python = process.env.HTSTATION_ANALYSIS_PYTHON || process.env.HTSTATION_LEROBOT_PYTHON || process.env.HTSTATION_ROBOTWIN_PYTHON || process.env.PYTHON || "python3",
  }) {
    this.store = store;
    this.dataRoot = resolve(dataRoot);
    this.python = python;
    this.reports = new ReportStorage(dataRoot);
  }

  #pythonCandidates(preferred = null) {
    return [
      preferred,
      this.python,
      process.env.HTSTATION_ANALYSIS_PYTHON,
      process.env.HTSTATION_LEROBOT_PYTHON,
      process.env.HTSTATION_ROBOTWIN_PYTHON,
      process.env.PYTHON,
      "python3",
    ].filter((item, index, all) => item && all.indexOf(item) === index);
  }

  async #runQcScript(args, { python = null, timeout = 15 * 60 * 1000, onProgress = null, signal = null } = {}) {
    if (signal?.aborted) throw createAbortError();
    let lastError = null;
    for (const candidate of this.#pythonCandidates(python)) {
      if (signal?.aborted) throw createAbortError();
      try {
        const stdout = await new Promise((resolveRun, rejectRun) => {
          if (signal?.aborted) {
            rejectRun(createAbortError());
            return;
          }
          const child = spawn(candidate, ["-u", datasetQcScript, ...args], { stdio: ["ignore", "pipe", "pipe"] });
          let outBuf = "";
          let errBuf = "";
          let errLineBuf = "";
          let settled = false;
          let aborted = false;
          let killTimer = null;
          let forceRejectTimer = null;
          let onAbort = null;
          const cleanup = () => {
            clearTimeout(timer);
            if (killTimer) {
              clearTimeout(killTimer);
              killTimer = null;
            }
            if (forceRejectTimer) {
              clearTimeout(forceRejectTimer);
              forceRejectTimer = null;
            }
            if (signal && onAbort) {
              signal.removeEventListener("abort", onAbort);
            }
          };
          const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            cleanup();
            fn(value);
          };
          const timer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch { /* ignore */ }
            finish(rejectRun, new Error(`质检脚本执行超时（>${Math.round(timeout / 1000)}s）`));
          }, timeout);
          timer.unref?.();
          if (signal) {
            onAbort = () => {
              aborted = true;
              clearTimeout(timer);
              try { child.kill("SIGTERM"); } catch { /* ignore */ }
              killTimer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                  try { child.kill("SIGKILL"); } catch { /* ignore */ }
                }
              }, 500);
              killTimer.unref?.();
              forceRejectTimer = setTimeout(() => {
                finish(rejectRun, createAbortError());
              }, 1000);
              forceRejectTimer.unref?.();
            };
            signal.addEventListener("abort", onAbort, { once: true });
            if (signal.aborted) {
              onAbort();
            }
          }
          child.stdout.on("data", (chunk) => { outBuf += chunk.toString(); });
          child.stderr.on("data", (chunk) => {
            if (aborted || signal?.aborted) return;
            const text = chunk.toString();
            errBuf += text;
            errLineBuf += text;
            const lines = errLineBuf.split(/\r?\n/);
            errLineBuf = lines.pop() || "";
            if (typeof onProgress === "function") {
              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("{")) continue;
                try {
                  const parsed = JSON.parse(trimmed);
                  if (parsed?.type === "progress" && Number.isInteger(parsed.completed) && Number.isInteger(parsed.total)) {
                    void Promise.resolve(onProgress(parsed)).catch(() => undefined);
                  }
                } catch {
                  // ignore non-JSON stderr line
                }
              }
            }
          });
          child.on("error", (err) => {
            if (aborted || signal?.aborted) {
              finish(rejectRun, createAbortError());
              return;
            }
            finish(rejectRun, err);
          });
          child.on("close", (code) => {
            if (aborted || signal?.aborted) {
              finish(rejectRun, createAbortError());
              return;
            }
            if (code === 0) {
              finish(resolveRun, outBuf);
              return;
            }
            const err = new Error(`质检脚本退出码 ${code}`);
            err.stdout = outBuf;
            err.stderr = errBuf;
            finish(rejectRun, err);
          });
        });
        const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
        return JSON.parse(lines.at(-1));
      } catch (error) {
        if (error?.aborted || error?.code === "JOB_ABORTED" || signal?.aborted) {
          throw error?.aborted ? error : createAbortError();
        }
        lastError = error;
      }
    }
    if (lastError) {
      const detail = String(lastError.stderr || lastError.stdout || "").trim().split(/\r?\n/).filter(Boolean).slice(-6).join(" ");
      if (detail) lastError.message = `${lastError.message}：${detail}`;
      throw lastError;
    }
    throw new Error("未找到可运行 dataset_qc.py 的 Python 环境");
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

  async createReport(input, actorId = "system", { presetId = null } = {}) {
    let normalized;
    try {
      normalized = normalizeDatasetQcReport(input);
    } catch (error) {
      invariant(false, 400, "INVALID_CONTRACT", error.message);
    }
    const dataset = (this.store.snapshot().datasets || []).find((item) => item.id === normalized.datasetId);
    invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${normalized.datasetId} 不存在`);
    const id = presetId || createId();
    const createdAt = isoNow();
    await this.reports.writeJson(REPORT_STORAGE_DIRS.qc, id, "report.json", { id, createdAt, createdBy: actorId, ...normalized });
    const record = {
      id,
      schemaVersion: normalized.schemaVersion,
      datasetId: normalized.datasetId,
      domain: normalized.domain,
      status: normalized.status,
      actionHorizon: normalized.actionHorizon,
      summary: normalized.summary,
      issueCount: normalized.summary?.issueCount ?? normalized.issues.length,
      warningCount: normalized.summary?.warningCount ?? normalized.warnings.length,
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

  async #resolveReferenceStatsPath(referenceDatasetId, tempDir) {
    if (!referenceDatasetId) return null;
    const snapshot = this.store.snapshot();
    const refDataset = (snapshot.datasets || []).find((item) => item.id === referenceDatasetId);
    invariant(refDataset, 404, "REFERENCE_DATASET_NOT_FOUND", `对照数据集 ${referenceDatasetId} 不存在`);
    if (refDataset.storage?.backend === "local" && refDataset.storage?.rootPath) {
      const directStats = join(resolve(refDataset.storage.rootPath), "meta", "stats.json");
      if (await stat(directStats).then((s) => s.isFile()).catch(() => false)) {
        return directStats;
      }
    }
    // 回退读取对照数据集最近一次质检报告中的 normStatsAudit.current
    const refReportIndex = (snapshot.qcReports || [])
      .filter((item) => item.datasetId === referenceDatasetId)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
    if (refReportIndex) {
      const detail = await this.reports.readJson(REPORT_STORAGE_DIRS.qc, refReportIndex.id, "report.json").catch(() => null);
      if (detail?.normStatsAudit?.current?.["observation.state"]) {
        const tempStats = join(tempDir, "_ref_stats.json");
        await writeFile(tempStats, JSON.stringify(detail.normStatsAudit.current), "utf8");
        return tempStats;
      }
    }
    return null;
  }

  async runDatasetQc(datasetId, options = {}, actorId = "system") {
    const snapshot = this.store.snapshot();
    const dataset = (snapshot.datasets || []).find((item) => item.id === datasetId);
    invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${datasetId} 不存在`);
    invariant(dataset.storage?.backend === "local", 422, "SOURCE_STORAGE_UNSUPPORTED", "当前质检引擎仅支持本地存储数据集");
    const rootPath = resolve(dataset.storage.rootPath || join(this.dataRoot, "datasets", dataset.id));
    const actionHorizon = Number.isInteger(Number(options.actionHorizon)) && Number(options.actionHorizon) > 0
      ? Number(options.actionHorizon)
      : 50;
    const validGraspMin = Number.isFinite(Number(options.validGraspMin)) ? Number(options.validGraspMin) : 0.75;
    const validGraspMax = Number.isFinite(Number(options.validGraspMax)) ? Number(options.validGraspMax) : 1.30;
    const emptyCloseThreshold = Number.isFinite(Number(options.emptyCloseThreshold)) ? Number(options.emptyCloseThreshold) : 0.50;
    const unclosedThreshold = Number.isFinite(Number(options.unclosedThreshold)) ? Number(options.unclosedThreshold) : 1.30;

    const inferredDomain = (() => {
      if (["sim", "real"].includes(options.domain)) return options.domain;
      if (["real", "dagger"].includes(dataset.sourceType)) return "real";
      if (dataset.sourceType === "sim" || dataset.format === "robotwin-hdf5") return "sim";
      if (dataset.manifest?.conversion?.sourceType === "robotwin-hdf5") return "sim";
      if (dataset.provider === "lerobot" || dataset.format === "lerobot-v3") return "real";
      return "auto";
    })();

    const id = createId();
    const reportDir = this.reports.dirFor(REPORT_STORAGE_DIRS.qc, id);
    const signal = options.signal || null;
    await mkdir(reportDir, { recursive: true });
    let tempRefStatsPath = null;
    try {
      if (signal?.aborted) throw createAbortError();
      const refPath = await this.#resolveReferenceStatsPath(options.referenceDatasetId || null, reportDir);
      if (refPath && refPath.startsWith(reportDir)) tempRefStatsPath = refPath;
      if (signal?.aborted) throw createAbortError();
      const cliArgs = [
        rootPath,
        "--dataset-id", dataset.id,
        "--artifacts-dir", reportDir,
        "--domain", inferredDomain,
        "--action-horizon", String(actionHorizon),
        "--valid-grasp-min", String(validGraspMin),
        "--valid-grasp-max", String(validGraspMax),
        "--empty-close-threshold", String(emptyCloseThreshold),
        "--unclosed-threshold", String(unclosedThreshold),
        ...(refPath ? ["--reference-stats", refPath] : []),
      ];
      const report = await this.#runQcScript(cliArgs, {
        python: options.python || null,
        onProgress: options.onProgress || null,
        signal,
      });
      if (signal?.aborted) throw createAbortError();
      if (options.referenceDatasetId && report.normStatsAudit) {
        report.normStatsAudit.referenceDatasetId = options.referenceDatasetId;
      }
      if (tempRefStatsPath) await rm(tempRefStatsPath, { force: true }).catch(() => undefined);
      return await this.createReport(report, actorId, { presetId: id });
    } catch (error) {
      await rm(reportDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  async updateDatasetReview(datasetId, input = {}, actorId = "operator") {
    invariant(input && typeof input === "object" && !Array.isArray(input), 400, "INVALID_BODY", "人工复核参数必须是 JSON 对象");
    const rawExcluded = Array.isArray(input.excludedEpisodes) ? input.excludedEpisodes : [];
    const excludedEpisodes = [...new Set(rawExcluded.map((item) => Number(item)).filter((n) => Number.isInteger(n) && n >= 0))].sort((a, b) => a - b);
    const notes = input.notes && typeof input.notes === "object" && !Array.isArray(input.notes)
      ? Object.fromEntries(
        Object.entries(input.notes)
          .filter(([key, value]) => /^\d+$/.test(String(key)) && typeof value === "string" && value.trim())
          .map(([key, value]) => [String(key), value.trim().slice(0, 256)]),
      )
      : {};
    const updatedAt = isoNow();
    return this.store.transaction((draft) => {
      const dataset = draft.datasets?.find((item) => item.id === datasetId);
      invariant(dataset, 404, "DATASET_NOT_FOUND", `数据集 ${datasetId} 不存在`);
      dataset.excludedEpisodes = excludedEpisodes;
      dataset.qcReview = {
        excludedEpisodes,
        notes,
        updatedBy: actorId,
        updatedAt,
      };
      dataset.updatedAt = updatedAt;
      draft.auditLogs ||= [];
      draft.auditLogs.push({
        id: randomUUID(),
        action: "dataset.qc_review.updated",
        actorId,
        targetId: datasetId,
        createdAt: updatedAt,
        data: { excludedCount: excludedEpisodes.length },
      });
      return {
        datasetId,
        excludedEpisodes,
        qcReview: dataset.qcReview,
      };
    });
  }

  resolveArtifactPath(reportId, relativePath) {
    const index = (this.store.snapshot().qcReports || []).find((item) => item.id === reportId);
    invariant(index, 404, "QC_REPORT_NOT_FOUND", `质检报告 ${reportId} 不存在`);
    return this.reports.resolveArtifactPath(REPORT_STORAGE_DIRS.qc, index.id, relativePath);
  }
}
