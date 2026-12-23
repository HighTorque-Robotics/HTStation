import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
const weightAuditScript = join(dirname(fileURLToPath(import.meta.url)), "../../station-agent/src/weight_audit.py");
const createAbortError = (message = "权重审计任务已取消") => {
  const err = new Error(message);
  err.aborted = true;
  err.code = "JOB_ABORTED";
  return err;
};

export class ModelAuditService {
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

  async #runAuditScript(args, { python = null, timeout = 15 * 60 * 1000, onProgress = null, signal = null } = {}) {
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
          const child = spawn(candidate, ["-u", weightAuditScript, ...args], { stdio: ["ignore", "pipe", "pipe"] });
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
            finish(rejectRun, new Error(`权重审计脚本执行超时（>${Math.round(timeout / 1000)}s）`));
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
                  // ignore non-JSON line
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
            const err = new Error(`权重审计脚本退出码 ${code}`);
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
    throw new Error("未找到可运行 weight_audit.py 的 Python 环境");
  }

  async #resolveDatasetStatsPath(datasetId, tempDir) {
    if (!datasetId) return null;
    const snapshot = this.store.snapshot();
    const dataset = (snapshot.datasets || []).find((item) => item.id === datasetId);
    if (!dataset) return null;
    if (dataset.storage?.backend === "local" && dataset.storage?.rootPath) {
      const directStats = join(resolve(dataset.storage.rootPath), "meta", "stats.json");
      if (await stat(directStats).then((s) => s.isFile()).catch(() => false)) {
        return directStats;
      }
    }
    const latestQc = (snapshot.qcReports || [])
      .filter((item) => item.datasetId === datasetId)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
    if (latestQc) {
      const detail = await this.reports.readJson(REPORT_STORAGE_DIRS.qc, latestQc.id, "report.json").catch(() => null);
      if (detail?.normStatsAudit?.current?.["observation.state"]) {
        const tempStats = join(tempDir, "_dataset_stats.json");
        await writeFile(tempStats, JSON.stringify(detail.normStatsAudit.current), "utf8");
        return tempStats;
      }
    }
    return null;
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

  async createAudit(input, actorId = "system", { presetId = null } = {}) {
    let normalized;
    try {
      normalized = normalizeModelAuditReport(input);
    } catch (error) {
      invariant(false, 400, "INVALID_CONTRACT", error.message);
    }
    const model = (this.store.snapshot().modelAssets || []).find((item) => item.id === normalized.modelId);
    invariant(model, 404, "MODEL_NOT_FOUND", `模型 ${normalized.modelId} 不存在`);
    const id = presetId || createId("AUDR");
    const createdAt = isoNow();
    await this.reports.writeJson(REPORT_STORAGE_DIRS.modelAudit, id, "report.json", { id, createdAt, createdBy: actorId, ...normalized });
    const ep = normalized.exportParity || {};
    const record = {
      id,
      schemaVersion: normalized.schemaVersion,
      modelId: normalized.modelId,
      status: normalized.status,
      baseModel: normalized.baseModel,
      checkpointFormat: ep.checkpointFormat || null,
      auditMode: ep.auditMode || "full",
      diffCompared: ep.diffCompared === true,
      tensorCount: Number.isInteger(Number(ep.tensorCount)) ? Number(ep.tensorCount) : null,
      nanTensorCount: Number.isInteger(Number(ep.nanTensorCount)) ? Number(ep.nanTensorCount) : 0,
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

  async runModelAudit(modelId, options = {}, actorId = "operator") {
    const snapshot = this.store.snapshot();
    const model = (snapshot.modelAssets || []).find((item) => item.id === modelId);
    invariant(model, 404, "MODEL_NOT_FOUND", `模型 ${modelId} 不存在`);
    const rawCkpt = String(model.checkpointPath || "").trim();
    invariant(rawCkpt && !/^[a-z]+:\/\//i.test(rawCkpt), 422, "REMOTE_CHECKPOINT_UNSUPPORTED", "该模型登记为远端 URI，请在训练机使用 weight_audit.py --push-url 上报审计报告");
    const ckptPath = resolve(rawCkpt);
    const ckptExists = await stat(ckptPath).then(() => true).catch(() => false);
    invariant(ckptExists, 404, "CHECKPOINT_PATH_MISSING", `本地权重路径不存在：${ckptPath}`);

    const rawBasePath = nonEmptyString(options.basePath) ? options.basePath.trim() : (model.lineage?.baseModelPath || "");
    let basePath = null;
    if (rawBasePath && !/^[a-z]+:\/\//i.test(rawBasePath)) {
      const candidateBase = resolve(rawBasePath);
      const exists = await stat(candidateBase).then(() => true).catch(() => false);
      invariant(exists, 404, "BASE_CHECKPOINT_MISSING", `基座权重路径不存在：${candidateBase}`);
      basePath = candidateBase;
    }

    const datasetId = nonEmptyString(options.datasetId) ? options.datasetId.trim() : (model.datasetId || model.lineage?.datasetVersionIds?.[0] || null);
    const freezeModules = Array.isArray(options.freezeModules)
      ? options.freezeModules.filter(nonEmptyString)
      : (options.checkVisionFrozen === false ? [] : ["vision_encoder"]);
    const expectUpdatedModules = Array.isArray(options.expectUpdatedModules)
      ? options.expectUpdatedModules.filter(nonEmptyString)
      : ["action_expert"];
    const freezeTol = Number.isFinite(Number(options.freezeTol)) && Number(options.freezeTol) >= 0 ? Number(options.freezeTol) : 1e-6;

    const id = createId("AUDR");
    const reportDir = this.reports.dirFor(REPORT_STORAGE_DIRS.modelAudit, id);
    const signal = options.signal || null;
    await mkdir(reportDir, { recursive: true });
    let tempStatsPath = null;
    try {
      if (signal?.aborted) throw createAbortError();
      const dsStatsPath = await this.#resolveDatasetStatsPath(datasetId, reportDir);
      if (dsStatsPath && dsStatsPath.startsWith(reportDir)) tempStatsPath = dsStatsPath;
      if (signal?.aborted) throw createAbortError();
      const cliArgs = [
        ckptPath,
        "--model-id", model.id,
        "--freeze-modules", freezeModules.length ? freezeModules.join(",") : "none",
        "--expect-updated-modules", expectUpdatedModules.length ? expectUpdatedModules.join(",") : "none",
        "--freeze-tol", String(freezeTol),
        ...(basePath ? ["--base", basePath] : []),
        ...(model.lineage?.baseModel ? ["--base-model-name", model.lineage.baseModel] : []),
        ...(dsStatsPath ? ["--dataset-stats", dsStatsPath] : []),
      ];
      const report = await this.#runAuditScript(cliArgs, {
        python: options.python || null,
        onProgress: options.onProgress || null,
        signal,
      });
      if (signal?.aborted) throw createAbortError();
      if (datasetId && report.normStatsConsistency) {
        report.normStatsConsistency.referenceDatasetId = datasetId;
      }
      if (tempStatsPath) await rm(tempStatsPath, { force: true }).catch(() => undefined);
      return await this.createAudit(report, actorId, { presetId: id });
    } catch (error) {
      await rm(reportDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }
}
