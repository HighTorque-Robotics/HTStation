import { readFile, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { REPORT_STORAGE_DIRS } from "../../../packages/contracts/src/index.mjs";
import { invariant } from "./errors.mjs";
import { ReportStorage } from "./report-storage.mjs";

const SEVEN_DOF_LABELS = Object.freeze(["J1", "J2", "J3", "J4", "J5", "J6", "Gripper"]);
const STATE_KEY_CANDIDATES = Object.freeze(["observation.state", "state", "proprio", "action", "actions"]);
const UNAVAILABLE_REASON = "未找到可用的参照训练集统计量（请选择含 stats.json / 已完成质检的数据集，或在模型上绑定 dataset_statistics.json）";

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const nonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;
const isRemoteUri = (value) => /^[a-z][a-z0-9+.-]*:\/\//i.test(String(value || "").trim());

const roundNum = (value, digits = 5) => (
  typeof value === "number" && Number.isFinite(value) ? Number(value.toFixed(digits)) : null
);

const roundRate = (num, den) => (
  den > 0 ? Number((num / den).toFixed(4)) : 0
);

const toFiniteNumberArray = (arr) => {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const nums = arr.map((item) => Number(item));
  return nums.every((v) => Number.isFinite(v)) ? nums : null;
};

const parseStatsBlock = (block) => {
  if (!isPlainObject(block)) return null;
  const q01 = toFiniteNumberArray(block.q01);
  const q99 = toFiniteNumberArray(block.q99);
  const min = toFiniteNumberArray(block.min);
  const max = toFiniteNumberArray(block.max);
  const mean = toFiniteNumberArray(block.mean);
  const std = toFiniteNumberArray(block.std);

  if (q01 && q99) {
    const dim = Math.min(q01.length, q99.length);
    if (dim > 0) {
      return {
        envelopeType: "q01_q99",
        dim,
        q01: q01.slice(0, dim),
        q99: q99.slice(0, dim),
        min: min && min.length >= dim ? min.slice(0, dim) : null,
        max: max && max.length >= dim ? max.slice(0, dim) : null,
        mean: mean && mean.length >= dim ? mean.slice(0, dim) : null,
        std: std && std.length >= dim ? std.slice(0, dim) : null,
      };
    }
  }

  if (min && max) {
    const dim = Math.min(min.length, max.length);
    if (dim > 0) {
      return {
        envelopeType: "min_max",
        dim,
        q01: null,
        q99: null,
        min: min.slice(0, dim),
        max: max.slice(0, dim),
        mean: mean && mean.length >= dim ? mean.slice(0, dim) : null,
        std: std && std.length >= dim ? std.slice(0, dim) : null,
      };
    }
  }

  return null;
};

const extractStateStatsBlock = (raw) => {
  if (!isPlainObject(raw)) return null;

  const direct = parseStatsBlock(raw);
  if (direct) return direct;

  const roots = [];
  if (isPlainObject(raw.norm_stats)) roots.push(raw.norm_stats);
  roots.push(raw);

  for (const root of roots) {
    for (const key of STATE_KEY_CANDIDATES) {
      const parsed = parseStatsBlock(root[key]);
      if (parsed) return parsed;
    }
  }

  // Support RLDS / FluxVLA dataset-keyed statistics files: { "<dataset_name>": { state: { ... } } }
  for (const value of Object.values(raw)) {
    if (!isPlainObject(value)) continue;
    for (const key of STATE_KEY_CANDIDATES) {
      const parsed = parseStatsBlock(value[key]);
      if (parsed) return parsed;
    }
  }

  return null;
};

const quantileSorted = (sorted, q) => {
  const n = sorted.length;
  if (n === 0) return null;
  if (n === 1) return sorted[0];
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sorted[lo] + (sorted[hi] - sorted[lo]) * frac;
};

const readJsonIfFile = async (filePath) => {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return null;
    const content = await readFile(filePath, "utf8");
    return JSON.parse(content);
  } catch {
    return null;
  }
};

const isContainedPath = (parentDir, targetPath) => (
  targetPath === parentDir || targetPath.startsWith(`${parentDir}${sep}`)
);

export class DistributionOverlayService {
  constructor({ store, evalService, qcService = null, dataRoot }) {
    this.store = store;
    this.evalService = evalService;
    this.qcService = qcService;
    this.dataRoot = dataRoot ? resolve(dataRoot) : null;
    this.reports = this.dataRoot ? new ReportStorage(this.dataRoot) : null;
  }

  async #resolveModelStats(model) {
    if (!model) return null;
    const rawPaths = [
      model.lineage?.normStatsPath,
      model.fluxvlaSpec?.statistics,
    ].filter((item, idx, arr) => nonEmptyString(item) && !isRemoteUri(item) && arr.indexOf(item) === idx);

    const fileCandidates = [];
    for (const rawPath of rawPaths) {
      const resolved = resolve(rawPath.trim());
      const info = await stat(resolved).catch(() => null);
      if (!info) continue;
      if (info.isFile()) {
        fileCandidates.push(resolved);
      } else if (info.isDirectory()) {
        fileCandidates.push(
          join(resolved, "dataset_statistics.json"),
          join(resolved, "norm_stats.json"),
          join(resolved, "meta", "stats.json"),
        );
      }
    }

    // Fallback: inspect local checkpoint directory if it carries norm_stats.json / dataset_statistics.json
    if (fileCandidates.length === 0 && nonEmptyString(model.checkpointPath) && !isRemoteUri(model.checkpointPath)) {
      const resolvedCkpt = resolve(model.checkpointPath.trim());
      const ckptInfo = await stat(resolvedCkpt).catch(() => null);
      const ckptDir = ckptInfo?.isDirectory()
        ? resolvedCkpt
        : (ckptInfo?.isFile() ? resolve(resolvedCkpt, "..") : null);
      if (ckptDir) {
        fileCandidates.push(
          join(ckptDir, "dataset_statistics.json"),
          join(ckptDir, "norm_stats.json"),
        );
      }
    }

    for (const candidatePath of fileCandidates) {
      const parsedJson = await readJsonIfFile(candidatePath);
      const stats = extractStateStatsBlock(parsedJson);
      if (stats) {
        return {
          stats,
          referenceSource: {
            kind: "model_stats",
            datasetId: null,
            label: `${model.name || model.id} (${basename(candidatePath)})`,
            path: candidatePath,
          },
        };
      }
    }
    return null;
  }

  async #resolveDatasetStats(dataset, snapshot) {
    if (!dataset) return null;
    const rootPath = nonEmptyString(dataset.storage?.rootPath)
      ? resolve(dataset.storage.rootPath.trim())
      : (this.dataRoot && dataset.storage?.backend === "local" ? join(this.dataRoot, "datasets", dataset.id) : null);

    if (rootPath) {
      const statsCandidates = [
        join(rootPath, "meta", "stats.json"),
        join(rootPath, "dataset_statistics.json"),
        join(rootPath, "norm_stats.json"),
      ];
      for (const statsPath of statsCandidates) {
        const parsedJson = await readJsonIfFile(statsPath);
        const stats = extractStateStatsBlock(parsedJson);
        if (stats) {
          return {
            stats,
            referenceSource: {
              kind: "dataset",
              datasetId: dataset.id,
              label: `${dataset.name || dataset.id} (${basename(statsPath)})`,
              path: statsPath,
            },
          };
        }
      }
    }

    // Fallback to latest QC report for this dataset
    const qcReports = (snapshot.qcReports || [])
      .filter((item) => item && item.datasetId === dataset.id)
      .sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));

    if (nonEmptyString(dataset.latestQcReportId) && !qcReports.some((r) => r.id === dataset.latestQcReportId)) {
      const byLatestId = (snapshot.qcReports || []).find((r) => r.id === dataset.latestQcReportId);
      if (byLatestId) qcReports.unshift(byLatestId);
    }

    for (const qcEntry of qcReports) {
      let detail = null;
      if (this.qcService && typeof this.qcService.getReport === "function") {
        const full = await this.qcService.getReport(qcEntry.id).catch(() => null);
        detail = full?.detail || null;
      } else if (this.reports) {
        detail = await this.reports.readJson(REPORT_STORAGE_DIRS.qc, qcEntry.id, "report.json").catch(() => null);
      }
      const stats = extractStateStatsBlock(detail?.normStatsAudit?.current);
      if (stats) {
        return {
          stats,
          referenceSource: {
            kind: "dataset",
            datasetId: dataset.id,
            label: `${dataset.name || dataset.id} (QC ${qcEntry.id})`,
            path: `qc-reports/${qcEntry.id}/report.json`,
          },
        };
      }
    }

    return null;
  }

  async #readRolloutMeasuredStates(sourceDir, ro, totalRolloutCount) {
    const states = [];
    if (nonEmptyString(sourceDir)) {
      const baseDir = resolve(sourceDir.trim());
      const epCandidates = [ro.sourceEpisodeId, ro.rolloutId]
        .filter((id, idx, arr) => nonEmptyString(id) && arr.indexOf(id) === idx);

      const jsonlCandidates = [];
      for (const epName of epCandidates) {
        const resolvedEpDir = resolve(baseDir, epName.trim());
        if (isContainedPath(baseDir, resolvedEpDir)) {
          jsonlCandidates.push(join(resolvedEpDir, "rollout.jsonl"));
        }
      }
      if (totalRolloutCount <= 1) {
        jsonlCandidates.push(join(baseDir, "rollout.jsonl"));
      }

      for (const jsonlPath of jsonlCandidates) {
        const info = await stat(jsonlPath).catch(() => null);
        if (!info?.isFile()) continue;
        const text = await readFile(jsonlPath, "utf8").catch(() => "");
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          let ev;
          try {
            ev = JSON.parse(line);
          } catch {
            continue;
          }
          if (!isPlainObject(ev) || ev.event !== "command") continue;
          const vec = ev.follower_measured_sdk ?? ev.measured_sdk;
          const nums = toFiniteNumberArray(vec);
          if (nums) states.push(nums);
        }
        if (states.length > 0) return states;
      }
    }

    if (Array.isArray(ro.states)) {
      for (const vec of ro.states) {
        const nums = toFiniteNumberArray(vec);
        if (nums) states.push(nums);
      }
    }
    return states;
  }

  async computeOverlay(evalRunId, { datasetId = null } = {}) {
    const evalRun = await this.evalService.getEvalRun(evalRunId);
    const snapshot = this.store.snapshot();
    const datasets = snapshot.datasets || [];
    const model = (snapshot.modelAssets || []).find((m) => m.id === evalRun.modelId) || null;

    const candidateDatasets = datasets
      .filter((ds) => ds && ds.status === "ready")
      .map((ds) => ({
        id: ds.id,
        name: ds.name || ds.taskName || ds.id,
        format: ds.format || null,
      }));

    const modelStatsResolved = await this.#resolveModelStats(model);
    const hasModelStatsFile = Boolean(modelStatsResolved);

    const requestedDatasetId = nonEmptyString(datasetId) && datasetId.trim() !== "auto"
      ? datasetId.trim()
      : null;

    let resolvedRef = null;
    if (requestedDatasetId && requestedDatasetId !== "__model_stats__") {
      const targetDs = datasets.find((ds) => ds.id === requestedDatasetId);
      invariant(targetDs, 404, "DATASET_NOT_FOUND", `参照数据集 ${requestedDatasetId} 不存在`);
      resolvedRef = await this.#resolveDatasetStats(targetDs, snapshot);
    } else if (requestedDatasetId === "__model_stats__") {
      resolvedRef = modelStatsResolved;
    } else {
      const linkedIds = [
        model?.datasetId,
        ...(Array.isArray(model?.lineage?.datasetVersionIds) ? model.lineage.datasetVersionIds : []),
      ].filter((id, idx, arr) => nonEmptyString(id) && arr.indexOf(id) === idx);

      for (const linkedId of linkedIds) {
        const linkedDs = datasets.find((ds) => ds.id === linkedId);
        if (!linkedDs) continue;
        resolvedRef = await this.#resolveDatasetStats(linkedDs, snapshot);
        if (resolvedRef) break;
      }
      if (!resolvedRef && modelStatsResolved) {
        resolvedRef = modelStatsResolved;
      }
    }

    if (!resolvedRef) {
      return {
        evalRunId: evalRun.id,
        available: false,
        reason: UNAVAILABLE_REASON,
        hasModelStatsFile,
        candidateDatasets,
        referenceSource: null,
        joints: [],
        rollouts: [],
      };
    }

    const rawRollouts = Array.isArray(evalRun.detail?.rollouts) ? evalRun.detail.rollouts : [];
    const sourceDir = evalRun.detail?.sourceDir || evalRun.sourceDir || null;

    const loadedRollouts = [];
    let rolloutDim = Infinity;
    for (let idx = 0; idx < rawRollouts.length; idx += 1) {
      const ro = rawRollouts[idx];
      const states = await this.#readRolloutMeasuredStates(sourceDir, ro, rawRollouts.length);
      for (const vec of states) {
        if (vec.length < rolloutDim) rolloutDim = vec.length;
      }
      loadedRollouts.push({ ro, idx, states });
    }

    if (!Number.isFinite(rolloutDim) || rolloutDim <= 0) {
      return {
        evalRunId: evalRun.id,
        available: false,
        reason: "当前评测批次未包含可读取的逐帧关节实测轨迹（需本地可访问 rollout.jsonl 或内联 states 数组）",
        hasModelStatsFile,
        candidateDatasets,
        referenceSource: resolvedRef.referenceSource,
        joints: [],
        rollouts: [],
      };
    }

    const refStats = resolvedRef.stats;
    const envelopeType = refStats.envelopeType;
    const dim = Math.min(refStats.dim, rolloutDim);
    const jointNames = dim === 7
      ? [...SEVEN_DOF_LABELS]
      : Array.from({ length: dim }, (_, idx) => `J${idx + 1}`);

    const refPerJoint = jointNames.map((name, j) => {
      const low = envelopeType === "q01_q99" ? refStats.q01[j] : refStats.min[j];
      const high = envelopeType === "q01_q99" ? refStats.q99[j] : refStats.max[j];
      const minVal = refStats.min ? refStats.min[j] : low;
      const maxVal = refStats.max ? refStats.max[j] : high;
      return {
        name,
        reference: {
          min: roundNum(minVal),
          low: roundNum(low),
          mean: refStats.mean ? roundNum(refStats.mean[j]) : null,
          std: refStats.std ? roundNum(refStats.std[j]) : null,
          high: roundNum(high),
          max: roundNum(maxVal),
          envelopeType,
        },
        rawLow: low,
        rawHigh: high,
      };
    });

    const globalValuesByJoint = Array.from({ length: dim }, () => []);
    const globalBelowByJoint = new Array(dim).fill(0);
    const globalAboveByJoint = new Array(dim).fill(0);

    let totalEvalSteps = 0;
    let totalOutOfEnvelopeSteps = 0;

    const rollouts = loadedRollouts.map(({ ro, idx, states }) => {
      const roValuesByJoint = Array.from({ length: dim }, () => []);
      const roBelowByJoint = new Array(dim).fill(0);
      const roAboveByJoint = new Array(dim).fill(0);
      let roOutSteps = 0;

      for (const vec of states) {
        let stepOut = false;
        for (let j = 0; j < dim; j += 1) {
          const val = vec[j];
          roValuesByJoint[j].push(val);
          globalValuesByJoint[j].push(val);
          if (val < refPerJoint[j].rawLow) {
            roBelowByJoint[j] += 1;
            globalBelowByJoint[j] += 1;
            stepOut = true;
          } else if (val > refPerJoint[j].rawHigh) {
            roAboveByJoint[j] += 1;
            globalAboveByJoint[j] += 1;
            stepOut = true;
          }
        }
        if (stepOut) roOutSteps += 1;
      }

      const stepCount = states.length;
      totalEvalSteps += stepCount;
      totalOutOfEnvelopeSteps += roOutSteps;

      let maxExcursionJoint = null;
      let maxJointOutSteps = 0;
      let maxJointNormExceed = -1;

      const roJoints = jointNames.map((name, j) => {
        const sorted = roValuesByJoint[j].sort((a, b) => a - b);
        const outSteps = roBelowByJoint[j] + roAboveByJoint[j];
        const outRate = roundRate(outSteps, stepCount);
        const minVal = sorted.length ? sorted[0] : null;
        const maxVal = sorted.length ? sorted[sorted.length - 1] : null;
        if (outSteps > 0) {
          const refSpan = Math.max(Math.abs(refPerJoint[j].rawHigh - refPerJoint[j].rawLow), 1e-4);
          const normExceed = Math.max(
            minVal !== null ? (refPerJoint[j].rawLow - minVal) / refSpan : 0,
            maxVal !== null ? (maxVal - refPerJoint[j].rawHigh) / refSpan : 0,
          );
          if (outSteps > maxJointOutSteps || (outSteps === maxJointOutSteps && normExceed > maxJointNormExceed)) {
            maxJointOutSteps = outSteps;
            maxJointNormExceed = normExceed;
            maxExcursionJoint = name;
          }
        }
        return {
          name,
          min: roundNum(minVal),
          q05: roundNum(quantileSorted(sorted, 0.05)),
          median: roundNum(quantileSorted(sorted, 0.5)),
          q95: roundNum(quantileSorted(sorted, 0.95)),
          max: roundNum(maxVal),
          belowLowSteps: roBelowByJoint[j],
          aboveHighSteps: roAboveByJoint[j],
          outOfEnvelopeSteps: outSteps,
          outOfEnvelopeRate: outRate,
        };
      });

      return {
        rolloutId: ro.rolloutId,
        episodeIndex: Number.isInteger(ro.episodeIndex) ? ro.episodeIndex : idx,
        task: ro.task || null,
        success: typeof ro.success === "boolean" ? ro.success : null,
        zeroInterventionSuccess: Boolean(ro.zeroInterventionSuccess),
        humanSteps: Number.isInteger(ro.humanSteps) ? ro.humanSteps : 0,
        totalSteps: stepCount,
        outOfEnvelopeSteps: roOutSteps,
        outOfEnvelopeRate: roundRate(roOutSteps, stepCount),
        maxExcursionJoint,
        joints: roJoints,
      };
    });

    rollouts.sort((left, right) => (
      right.outOfEnvelopeRate - left.outOfEnvelopeRate
      || right.outOfEnvelopeSteps - left.outOfEnvelopeSteps
      || left.episodeIndex - right.episodeIndex
    ));

    const joints = refPerJoint.map((entry, j) => {
      const sorted = globalValuesByJoint[j].sort((a, b) => a - b);
      const belowLowSteps = globalBelowByJoint[j];
      const aboveHighSteps = globalAboveByJoint[j];
      const outOfEnvelopeSteps = belowLowSteps + aboveHighSteps;
      return {
        index: j,
        name: entry.name,
        reference: entry.reference,
        eval: {
          min: roundNum(sorted.length ? sorted[0] : null),
          q05: roundNum(quantileSorted(sorted, 0.05)),
          median: roundNum(quantileSorted(sorted, 0.5)),
          q95: roundNum(quantileSorted(sorted, 0.95)),
          max: roundNum(sorted.length ? sorted[sorted.length - 1] : null),
          totalSteps: totalEvalSteps,
          belowLowSteps,
          aboveHighSteps,
          outOfEnvelopeSteps,
          outOfEnvelopeRate: roundRate(outOfEnvelopeSteps, totalEvalSteps),
        },
      };
    });

    return {
      evalRunId: evalRun.id,
      available: true,
      envelopeType,
      referenceSource: resolvedRef.referenceSource,
      hasModelStatsFile,
      candidateDatasets,
      totalEvalSteps,
      overallOutOfEnvelopeRate: roundRate(totalOutOfEnvelopeSteps, totalEvalSteps),
      joints,
      rollouts,
    };
  }
}
