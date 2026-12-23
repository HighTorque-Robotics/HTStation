import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REPORT_STORAGE_DIRS,
  normalizeDatasetLineage,
  normalizeEvalRun,
} from "../../../packages/contracts/src/index.mjs";
import { scanDatasetDirectory } from "./data-service.mjs";
import { invariant } from "./errors.mjs";
import { ReportStorage } from "./report-storage.mjs";

const isoNow = () => new Date().toISOString();
const createId = (prefix = "EVAL") => `${prefix}-${new Date().toISOString().slice(2, 10).replaceAll("-", "")}-${randomUUID().slice(0, 6).toUpperCase()}`;
const nonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;
const rolloutAnalyzeScript = join(dirname(fileURLToPath(import.meta.url)), "../../station-agent/src/rollout_analyze.py");
const createAbortError = (message = "评测分析任务已取消") => {
  const err = new Error(message);
  err.aborted = true;
  err.code = "JOB_ABORTED";
  return err;
};

export class EvalService {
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

  async #runAnalyzeScript(args, { python = null, timeout = 15 * 60 * 1000, onProgress = null, signal = null } = {}) {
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
          const child = spawn(candidate, ["-u", rolloutAnalyzeScript, ...args], { stdio: ["ignore", "pipe", "pipe"] });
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
            finish(rejectRun, new Error(`评测分析脚本执行超时（>${Math.round(timeout / 1000)}s）`));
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
            const err = new Error(`评测分析脚本退出码 ${code}`);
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
    throw new Error("未找到可运行 rollout_analyze.py 的 Python 环境");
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

  async #persistInlineKeyframes(evalRunId, rawRollouts, normalizedRollouts) {
    if (!Array.isArray(rawRollouts)) return;
    const kfDir = join(this.reports.dirFor(REPORT_STORAGE_DIRS.eval, evalRunId), "keyframes");
    let dirCreated = false;
    for (let i = 0; i < normalizedRollouts.length; i += 1) {
      const inline = rawRollouts[i]?.keyframesInline;
      if (!inline || typeof inline !== "object") continue;
      if (!dirCreated) {
        await mkdir(kfDir, { recursive: true });
        dirCreated = true;
      }
      const kfMap = { ...(normalizedRollouts[i].keyframes || {}) };
      const epIdx = Number.isInteger(normalizedRollouts[i].episodeIndex) ? normalizedRollouts[i].episodeIndex : i;
      for (const [slot, b64] of Object.entries(inline)) {
        if (typeof b64 !== "string" || !/^[a-zA-Z0-9_-]{1,24}$/.test(slot)) continue;
        const clean = b64.includes(",") ? b64.split(",").pop() : b64;
        if (!clean || clean.length > 512 * 1024) continue;
        const relName = `ro${String(epIdx).padStart(4, "0")}_${slot}.jpg`;
        await writeFile(join(kfDir, relName), Buffer.from(clean, "base64"));
        kfMap[slot] = `keyframes/${relName}`;
      }
      if (Object.keys(kfMap).length) {
        normalizedRollouts[i].keyframes = kfMap;
      }
    }
  }

  #recomputeEvalAggregates(detail) {
    const rollouts = Array.isArray(detail.rollouts) ? detail.rollouts : [];
    const total = rollouts.length;
    const labeled = rollouts.filter((item) => typeof item.success === "boolean");
    const labeledCount = labeled.length;
    const successCount = labeled.filter((item) => item.success === true).length;
    const zeroCount = labeled.filter((item) => item.zeroInterventionSuccess === true).length;
    const successRate = labeledCount ? Number((successCount / labeledCount).toFixed(4)) : null;
    const zeroInterventionSuccessRate = labeledCount ? Number((zeroCount / labeledCount).toFixed(4)) : null;

    // Recompute top attribution tags
    const tagCounts = new Map();
    for (const ro of rollouts) {
      for (const tag of ro.attributionTags || []) {
        tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
      }
    }
    const topAttributionTags = [...tagCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 12)
      .map(([tag, count]) => ({ tag, count }));

    detail.daggerSummary = {
      ...(detail.daggerSummary || {}),
      totalRollouts: total,
      labeledCount,
      unlabeledCount: total - labeledCount,
      successRate,
      zeroInterventionSuccessRate,
      topAttributionTags,
    };

    // Recompute objective outcome breakdown & optional ground-truth funnel stages
    const assistedSuccessCount = labeled.filter((item) => item.success === true && !item.zeroInterventionSuccess).length;
    const failedCount = labeled.filter((item) => item.success === false).length;
    const outcomeBreakdown = {
      autonomousSuccessCount: zeroCount,
      assistedSuccessCount,
      failedCount,
      unlabeledCount: total - labeledCount,
    };

    const hasGroundTruthFunnel = Boolean(detail.funnelSummary?.hasGroundTruthFunnel);
    if (hasGroundTruthFunnel) {
      const stageKeys = Array.isArray(detail.funnelStages) && detail.funnelStages.length
        ? detail.funnelStages
        : ["lift", "transport", "in_pad", "released", "home_at_end", "success"];
      const stages = [];
      let prevCount = total;
      let dominantDropStage = null;
      let dominantDropCount = -1;
      let noLiftCount = 0;
      for (const ro of rollouts) {
        if (!ro.funnelFlags?.lift) noLiftCount += 1;
      }
      for (const st of stageKeys) {
        const cnt = rollouts.filter((ro) => (st === "success" ? ro.success === true : Boolean(ro.funnelFlags?.[st]))).length;
        const drop = Math.max(0, prevCount - cnt);
        if (drop > dominantDropCount) {
          dominantDropCount = drop;
          dominantDropStage = st;
        }
        stages.push({
          stage: st,
          count: cnt,
          rate: total ? Number((cnt / total).toFixed(4)) : 0,
          stepConversion: prevCount ? Number((cnt / prevCount).toFixed(4)) : 0,
          dropCount: drop,
        });
        prevCount = cnt;
      }
      detail.funnelSummary = {
        ...(detail.funnelSummary || {}),
        hasGroundTruthFunnel: true,
        totalRollouts: total,
        labeledCount,
        unlabeledCount: total - labeledCount,
        outcomeBreakdown,
        noLiftCount,
        stages,
        dominantDropStage: dominantDropCount > 0 ? dominantDropStage : null,
        dominantDropCount: Math.max(0, dominantDropCount),
      };
    } else {
      detail.funnelSummary = {
        ...(detail.funnelSummary || {}),
        hasGroundTruthFunnel: false,
        totalRollouts: total,
        labeledCount,
        unlabeledCount: total - labeledCount,
        outcomeBreakdown,
        noLiftCount: null,
        stages: [],
        dominantDropStage: null,
        dominantDropCount: 0,
      };
    }

    // Recompute slices if present
    if (detail.slices && typeof detail.slices === "object" && Object.keys(detail.slices).length) {
      const newSlices = {};
      for (const dimKey of Object.keys(detail.slices)) {
        const buckets = new Map();
        for (const ro of rollouts) {
          const val = ro.parameters?.[dimKey];
          if (val == null || typeof val === "object") continue;
          const k = String(val);
          if (!buckets.has(k)) buckets.set(k, []);
          buckets.get(k).push(ro);
        }
        const rows = [];
        for (const [valKey, items] of buckets.entries()) {
          const lItems = items.filter((r) => typeof r.success === "boolean");
          const lcnt = lItems.length;
          const succ = lItems.filter((r) => r.success === true).length;
          const zero = lItems.filter((r) => r.zeroInterventionSuccess === true).length;
          const avgH = items.reduce((s, r) => s + (r.humanSteps || 0), 0) / items.length;
          rows.push({
            value: valKey,
            count: items.length,
            labeledCount: lcnt,
            successCount: succ,
            successRate: lcnt ? Number((succ / lcnt).toFixed(4)) : null,
            zeroInterventionRate: lcnt ? Number((zero / lcnt).toFixed(4)) : null,
            avgHumanSteps: Number(avgH.toFixed(1)),
          });
        }
        rows.sort((a, b) => (a.successRate ?? 2) - (b.successRate ?? 2) || b.count - a.count);
        newSlices[dimKey] = rows;
      }
      detail.slices = newSlices;
    }

    return { totalRollouts: total, labeledCount, successRate, zeroInterventionSuccessRate };
  }

  async createEvalRun(input, actorId = "system", { presetId = null } = {}) {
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
    const id = presetId || createId("EVAL");
    const createdAt = isoNow();
    await this.#persistInlineKeyframes(id, input?.rollouts, normalized.rollouts);
    const totalRollouts = normalized.rollouts.length;
    const labeledRollouts = normalized.rollouts.filter((item) => typeof item.success === "boolean");
    const successCount = labeledRollouts.filter((item) => item.success === true).length;
    const zeroInterventionCount = labeledRollouts.filter((item) => item.zeroInterventionSuccess === true).length;
    const successRate = labeledRollouts.length ? successCount / labeledRollouts.length : null;
    const zeroInterventionSuccessRate = labeledRollouts.length ? zeroInterventionCount / labeledRollouts.length : null;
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
      labeledCount: labeledRollouts.length,
      successRate,
      zeroInterventionSuccessRate,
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

  async analyzeRolloutDir(input = {}, actorId = "operator", options = {}) {
    invariant(nonEmptyString(input.modelId), 400, "MODEL_REQUIRED", "必须选择评测对应的模型资产");
    invariant(nonEmptyString(input.sourceDir), 400, "SOURCE_DIR_REQUIRED", "必须提供本地 Rollout 目录路径");
    const model = (this.store.snapshot().modelAssets || []).find((item) => item.id === input.modelId.trim());
    invariant(model, 404, "MODEL_NOT_FOUND", `模型 ${input.modelId} 不存在`);
    const sourceDir = resolve(input.sourceDir.trim());
    const exists = await stat(sourceDir).then((s) => s.isDirectory()).catch(() => false);
    invariant(exists, 404, "ROLLOUT_DIR_MISSING", `本地 Rollout 目录不存在：${sourceDir}`);

    const signal = options?.signal || input?.signal || null;
    const id = createId("EVAL");
    const reportDir = this.reports.dirFor(REPORT_STORAGE_DIRS.eval, id);
    await mkdir(reportDir, { recursive: true });
    try {
      if (signal?.aborted) throw createAbortError();
      const cliArgs = [
        sourceDir,
        "--model-id", model.id,
        ...(["sim", "real", "dagger"].includes(input.mode) ? ["--mode", input.mode] : []),
        "--artifacts-dir", reportDir,
        ...(nonEmptyString(input.name) ? ["--name", input.name.trim()] : []),
        ...(nonEmptyString(input.stationId) ? ["--station-id", input.stationId.trim()] : []),
        ...(nonEmptyString(input.taskName) ? ["--task-name", input.taskName.trim()] : []),
        ...(nonEmptyString(input.daggerDatasetId) ? ["--dagger-dataset-id", input.daggerDatasetId.trim()] : []),
      ];
      const analyzed = await this.#runAnalyzeScript(cliArgs, {
        python: input.python || null,
        onProgress: input.onProgress || null,
        signal,
      });
      if (signal?.aborted) throw createAbortError();
      if (nonEmptyString(input.deploymentJobId)) {
        analyzed.parameters = {
          ...(analyzed.parameters || {}),
          deploymentJobId: input.deploymentJobId.trim(),
        };
      }
      return await this.createEvalRun(analyzed, actorId, { presetId: id });
    } catch (error) {
      await rm(reportDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  async updateRolloutAttribution(evalRunId, rolloutId, input = {}, actorId = "operator") {
    const index = (this.store.snapshot().evalRuns || []).find((item) => item.id === evalRunId);
    invariant(index, 404, "EVAL_RUN_NOT_FOUND", `评测批次 ${evalRunId} 不存在`);
    const detail = await this.reports.readJson(REPORT_STORAGE_DIRS.eval, index.id, "report.json").catch(() => null);
    invariant(detail && Array.isArray(detail.rollouts), 404, "EVAL_REPORT_MISSING", `评测批次 ${evalRunId} 详情文件缺失`);
    const target = detail.rollouts.find((item) => item.rolloutId === rolloutId || String(item.episodeIndex) === String(rolloutId));
    invariant(target, 404, "ROLLOUT_NOT_FOUND", `Rollout ${rolloutId} 不存在`);

    if (input.success === true || input.success === false || input.success === null) {
      target.success = input.success;
      target.zeroInterventionSuccess = input.success === true && (target.humanSteps || 0) === 0;
      if (detail.funnelSummary?.hasGroundTruthFunnel) {
        target.funnelFlags = { ...(target.funnelFlags || {}) };
        if (input.success === true) {
          target.funnelFlags.lift = true;
          target.funnelFlags.transport = true;
          target.funnelFlags.in_pad = true;
          target.funnelFlags.released = true;
          target.funnelFlags.home_at_end = true;
          target.funnelFlags.success = true;
          target.funnelStage = "success";
        } else {
          target.funnelFlags.success = false;
          if (target.funnelStage === "success") {
            target.funnelStage = target.funnelFlags.home_at_end
              ? "home_at_end"
              : target.funnelFlags.released
                ? "released"
                : target.funnelFlags.in_pad
                  ? "in_pad"
                  : target.funnelFlags.transport
                    ? "transport"
                    : target.funnelFlags.lift
                      ? "lift"
                      : "no_lift";
          }
        }
      }
      if (Array.isArray(target.attributionTags) && input.success !== null) {
        target.attributionTags = target.attributionTags.filter((t) => t !== "待人工判定");
      }
    }
    if (Array.isArray(input.attributionTags)) {
      target.attributionTags = [...new Set(input.attributionTags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 32);
    }
    if (typeof input.notes === "string") {
      target.notes = input.notes.trim().slice(0, 512) || null;
    }

    const agg = this.#recomputeEvalAggregates(detail);
    await this.reports.writeJson(REPORT_STORAGE_DIRS.eval, index.id, "report.json", detail);

    await this.store.transaction((draft) => {
      const current = (draft.evalRuns || []).find((item) => item.id === evalRunId);
      if (current) {
        current.daggerSummary = detail.daggerSummary;
        current.funnelSummary = detail.funnelSummary;
        current.labeledCount = agg.labeledCount;
        current.successRate = agg.successRate;
        current.zeroInterventionSuccessRate = agg.zeroInterventionSuccessRate;
      }
      draft.auditLogs ||= [];
      draft.auditLogs.push({
        id: createId("AUD"),
        action: "eval.rollout.attribution_updated",
        actorId,
        targetId: `${evalRunId}/${target.rolloutId}`,
        details: { success: target.success, attributionTags: target.attributionTags },
        createdAt: isoNow(),
      });
      return null;
    });
    return target;
  }

  async registerDaggerDataset(evalRunId, input = {}, actorId = "operator") {
    const evalRun = (this.store.snapshot().evalRuns || []).find((item) => item.id === evalRunId);
    invariant(evalRun, 404, "EVAL_RUN_NOT_FOUND", `评测批次 ${evalRunId} 不存在`);
    invariant(nonEmptyString(input.datasetDir), 400, "DATASET_DIR_REQUIRED", "必须提供 DAgger 纠偏数据目录路径");
    const rootPath = resolve(input.datasetDir.trim());
    const exists = await stat(rootPath).then((s) => s.isDirectory()).catch(() => false);
    invariant(exists, 404, "DATASET_DIR_MISSING", `DAgger 数据目录不存在：${rootPath}`);

    const scanned = await scanDatasetDirectory(rootPath);
    const hasHdf5 = scanned.files.some((f) => /^data\/episode\d+\.hdf5$/i.test(f.path));
    const hasV21 = scanned.files.some((f) => f.path === "meta/episodes.jsonl");
    const hasV3 = scanned.files.some((f) => f.path === "meta/tasks.parquet");
    const format = hasHdf5 ? "robotwin-hdf5" : (hasV21 ? "lerobot-v2.1" : (hasV3 ? "lerobot-v3" : "lerobot-v3"));
    const episodeCount = hasHdf5
      ? scanned.files.filter((f) => /^data\/episode\d+\.hdf5$/i.test(f.path)).length
      : Math.max(1, scanned.files.filter((f) => /^data\/.+\.parquet$/i.test(f.path)).length);

    const datasetId = createId("DS");
    const createdAt = isoNow();
    const dataset = {
      id: datasetId,
      jobId: null,
      stationId: evalRun.stationId || null,
      name: nonEmptyString(input.name) ? input.name.trim() : `${evalRun.name} · DAgger 纠偏回流`,
      provider: format === "robotwin-hdf5" ? "robotwin" : "lerobot",
      format,
      sourceType: "dagger",
      lineage: normalizeDatasetLineage({
        sourceType: "dagger",
        parentModelId: evalRun.modelId,
        evalRunId: evalRun.id,
      }),
      requestedBy: actorId,
      requestedByName: actorId,
      status: "ready",
      taskName: nonEmptyString(input.taskName) ? input.taskName.trim() : (evalRun.taskName || "dagger_correction"),
      taskConfig: "dagger_feedback",
      episodeCount,
      storage: { backend: "local", rootPath },
      manifest: { ...scanned, format, sourceType: "dagger" },
      createdAt,
      updatedAt: createdAt,
    };

    await this.store.transaction((draft) => {
      draft.datasets ||= [];
      draft.datasets.push(dataset);
      const currentEval = (draft.evalRuns || []).find((item) => item.id === evalRunId);
      if (currentEval) currentEval.daggerDatasetId = datasetId;
      draft.auditLogs ||= [];
      draft.auditLogs.push({
        id: createId("AUD"),
        action: "eval.dagger_dataset.registered",
        actorId,
        targetId: datasetId,
        details: { evalRunId, parentModelId: evalRun.modelId, rootPath },
        createdAt,
      });
      return dataset;
    });

    const detail = await this.reports.readJson(REPORT_STORAGE_DIRS.eval, evalRun.id, "report.json").catch(() => null);
    if (detail) {
      detail.daggerDatasetId = datasetId;
      await this.reports.writeJson(REPORT_STORAGE_DIRS.eval, evalRun.id, "report.json", detail);
    }
    return dataset;
  }

  resolveArtifactPath(evalRunId, relativePath) {
    const index = (this.store.snapshot().evalRuns || []).find((item) => item.id === evalRunId);
    invariant(index, 404, "EVAL_RUN_NOT_FOUND", `评测批次 ${evalRunId} 不存在`);
    return this.reports.resolveArtifactPath(REPORT_STORAGE_DIRS.eval, index.id, relativePath);
  }
}
