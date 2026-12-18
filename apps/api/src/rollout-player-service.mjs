import { lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { ServiceError, invariant } from "./errors.mjs";

const CAMERA_ID_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/;

const KNOWN_CAMERA_LABELS = Object.freeze({
  cam_high: "全局相机 cam_high",
  cam_left_wrist: "手腕相机 cam_left_wrist",
  cam_right_wrist: "右腕相机 cam_right_wrist",
  cam_wrist: "手腕相机 cam_wrist",
  cam_low: "底部相机 cam_low",
  main: "主视角 main",
});

const KNOWN_CAMERA_ORDER = ["cam_high", "cam_left_wrist", "cam_right_wrist", "cam_wrist", "cam_low"];

const JOINT_LABELS_7DOF = Object.freeze(["J1", "J2", "J3", "J4", "J5", "J6", "Gripper"]);

const isPathWithin = (target, root) => target === root || target.startsWith(`${root}${sep}`);

const roundTo = (value, digits = 4) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

const toJointVec7 = (arr) => {
  if (!Array.isArray(arr) || arr.length < 6) return null;
  const out = new Array(7);
  for (let i = 0; i < 7; i += 1) {
    const raw = i < arr.length ? Number(arr[i]) : 0;
    out[i] = Number.isFinite(raw) ? roundTo(raw, 6) : 0;
  }
  return out;
};

const computeTrackingErrorRad = (target, measured) => {
  if (!Array.isArray(target) || !Array.isArray(measured)) return 0;
  const armJoints = Math.min(6, target.length, measured.length);
  let maxErr = 0;
  for (let i = 0; i < armJoints; i += 1) {
    const err = Math.abs((Number(target[i]) || 0) - (Number(measured[i]) || 0));
    if (Number.isFinite(err) && err > maxErr) maxErr = err;
  }
  return roundTo(maxErr, 6);
};

const buildSegments = (rawSteps) => {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return [];
  const segments = [];
  let cur = {
    source: rawSteps[0].source,
    startStep: rawSteps[0].step,
    endStep: rawSteps[0].step,
    startSec: rawSteps[0].tSec,
    endSec: rawSteps[0].tSec,
  };
  for (let i = 1; i < rawSteps.length; i += 1) {
    const item = rawSteps[i];
    if (item.source === cur.source) {
      cur.endStep = item.step;
      cur.endSec = item.tSec;
    } else {
      segments.push(cur);
      cur = {
        source: item.source,
        startStep: item.step,
        endStep: item.step,
        startSec: item.tSec,
        endSec: item.tSec,
      };
    }
  }
  segments.push(cur);
  return segments;
};

const downsampleSteps = (rawSteps, maxSteps = 1200, targetPoints = 1000) => {
  const n = rawSteps.length;
  if (n <= maxSteps) return rawSteps;

  const keep = new Set([0, n - 1]);
  for (let i = 1; i < n; i += 1) {
    if (
      rawSteps[i].source !== rawSteps[i - 1].source
      || rawSteps[i].intervention !== rawSteps[i - 1].intervention
    ) {
      keep.add(i - 1);
      keep.add(i);
    }
  }

  const slots = Math.max(2, targetPoints);
  for (let k = 1; k < slots - 1; k += 1) {
    const idx = Math.round((k / (slots - 1)) * (n - 1));
    keep.add(idx);
  }

  return [...keep].sort((a, b) => a - b).map((idx) => rawSteps[idx]);
};

const genericVideoRelativeCandidates = (ro) => {
  const idx = Number.isInteger(Number(ro?.episodeIndex)) ? Number(ro.episodeIndex) : 0;
  const pad3 = String(idx).padStart(3, "0");
  const pad6 = String(idx).padStart(6, "0");
  const explicit = [ro?.videoPath, ro?.parameters?.videoPath, ro?.parameters?.video]
    .filter((v) => typeof v === "string" && v.trim() && /\.mp4$/i.test(v.trim()))
    .map((v) => v.trim());

  return [
    ...explicit,
    `video/episode${idx}.mp4`,
    `video/episode_${pad3}.mp4`,
    `video/episode_${pad6}.mp4`,
    `videos/episode_${pad6}.mp4`,
    `videos/episode${idx}.mp4`,
    `episode_${pad3}.mp4`,
    `episode_${pad6}.mp4`,
    `episode_${idx}.mp4`,
    `episode${idx}.mp4`,
    `rollout_${pad3}.mp4`,
    `rollout_${idx}.mp4`,
  ];
};

export class RolloutPlayerService {
  constructor({ evalService }) {
    invariant(evalService, 500, "EVAL_SERVICE_REQUIRED", "RolloutPlayerService 需要 evalService 实例");
    this.evalService = evalService;
  }

  async #readSafeJson(filePath, sourceDir, realSourceDir) {
    const checked = await this.#verifySafeFile(filePath, sourceDir, realSourceDir, { throwOnEscape: false });
    if (!checked) return null;
    try {
      const content = await readFile(checked, "utf8");
      const parsed = JSON.parse(content);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  async #verifySafeFile(candidatePath, sourceDir, realSourceDir, { throwOnEscape = true } = {}) {
    if (!sourceDir || !realSourceDir) return null;
    const resolved = resolve(candidatePath);
    if (!isPathWithin(resolved, sourceDir)) {
      if (throwOnEscape) {
        throw new ServiceError(403, "PATH_ESCAPE_FORBIDDEN", "禁止访问评测源目录之外的文件");
      }
      return null;
    }
    const linkStat = await lstat(resolved).catch(() => null);
    if (!linkStat) return null;

    if (linkStat.isSymbolicLink()) {
      const linkTarget = await readlink(resolved).catch(() => null);
      if (linkTarget) {
        const lexicalLinkDest = resolve(dirname(resolved), linkTarget);
        if (!isPathWithin(lexicalLinkDest, sourceDir) && !isPathWithin(lexicalLinkDest, realSourceDir)) {
          if (throwOnEscape) {
            throw new ServiceError(403, "SYMLINK_ESCAPE_FORBIDDEN", "禁止通过符号链接访问评测源目录之外的文件");
          }
          return null;
        }
      }
    }

    let realTarget;
    try {
      realTarget = await realpath(resolved);
    } catch {
      return null;
    }
    if (!isPathWithin(realTarget, realSourceDir)) {
      if (throwOnEscape) {
        throw new ServiceError(403, "SYMLINK_ESCAPE_FORBIDDEN", "禁止通过符号链接访问评测源目录之外的文件");
      }
      return null;
    }
    const targetStat = await stat(realTarget).catch(() => null);
    if (!targetStat || !targetStat.isFile()) return null;
    return realTarget;
  }

  async #verifySafeDir(candidateDir, sourceDir, realSourceDir, { throwOnEscape = true } = {}) {
    if (!sourceDir || !realSourceDir) return null;
    const resolved = resolve(candidateDir);
    if (!isPathWithin(resolved, sourceDir)) {
      if (throwOnEscape) {
        throw new ServiceError(403, "PATH_ESCAPE_FORBIDDEN", "禁止访问评测源目录之外的子目录");
      }
      return null;
    }
    const linkStat = await lstat(resolved).catch(() => null);
    if (!linkStat) return null;

    if (linkStat.isSymbolicLink()) {
      const linkTarget = await readlink(resolved).catch(() => null);
      if (linkTarget) {
        const lexicalLinkDest = resolve(dirname(resolved), linkTarget);
        if (!isPathWithin(lexicalLinkDest, sourceDir) && !isPathWithin(lexicalLinkDest, realSourceDir)) {
          if (throwOnEscape) {
            throw new ServiceError(403, "SYMLINK_ESCAPE_FORBIDDEN", "禁止通过符号链接访问评测源目录之外的文件");
          }
          return null;
        }
      }
    }

    let realTarget;
    try {
      realTarget = await realpath(resolved);
    } catch {
      return null;
    }
    if (!isPathWithin(realTarget, realSourceDir)) {
      if (throwOnEscape) {
        throw new ServiceError(403, "SYMLINK_ESCAPE_FORBIDDEN", "禁止通过符号链接访问评测源目录之外的子目录");
      }
      return null;
    }
    const targetStat = await stat(realTarget).catch(() => null);
    if (!targetStat || !targetStat.isDirectory()) return null;
    return resolved;
  }

  async #resolveRolloutContext(evalRunId, rolloutId) {
    if (typeof rolloutId === "string" && (rolloutId.includes("..") || rolloutId.includes("/") || rolloutId.includes("\\"))) {
      throw new ServiceError(403, "FORBIDDEN_ROLLOUT_ID", "非法的 Rollout 标识");
    }
    const evalRun = await this.evalService.getEvalRun(evalRunId);
    const rollouts = evalRun?.detail?.rollouts || [];
    const ro = rollouts.find(
      (item) => item.rolloutId === rolloutId || String(item.episodeIndex) === String(rolloutId),
    );
    invariant(ro, 404, "ROLLOUT_NOT_FOUND", `Rollout ${rolloutId} 不存在`);

    const rawSourceDir = evalRun?.detail?.sourceDir;
    const sourceDir = typeof rawSourceDir === "string" && rawSourceDir.trim()
      ? resolve(rawSourceDir.trim())
      : null;

    let realSourceDir = null;
    if (sourceDir) {
      const srcStat = await stat(sourceDir).catch(() => null);
      if (srcStat?.isDirectory()) {
        realSourceDir = await realpath(sourceDir).catch(() => null);
      }
    }

    let epDir = null;
    if (sourceDir && realSourceDir) {
      const subCandidates = [ro.sourceEpisodeId, ro.rolloutId]
        .filter((v, idx, arr) => typeof v === "string" && v.trim() && arr.indexOf(v) === idx)
        .map((v) => v.trim());

      let matchedSubDir = null;
      let fallbackSubDir = null;
      for (const sub of subCandidates) {
        const candDir = resolve(sourceDir, sub);
        invariant(isPathWithin(candDir, sourceDir), 403, "PATH_ESCAPE_FORBIDDEN", "Rollout 子目录越出评测源目录");
        const safeSubDir = await this.#verifySafeDir(candDir, sourceDir, realSourceDir, { throwOnEscape: true });
        if (!safeSubDir) continue;
        fallbackSubDir ??= safeSubDir;
        const subJsonl = await this.#verifySafeFile(join(safeSubDir, "rollout.jsonl"), sourceDir, realSourceDir, { throwOnEscape: true });
        if (subJsonl) {
          matchedSubDir = safeSubDir;
          break;
        }
      }

      if (matchedSubDir) {
        epDir = matchedSubDir;
      } else {
        const rootJsonl = await this.#verifySafeFile(join(sourceDir, "rollout.jsonl"), sourceDir, realSourceDir, { throwOnEscape: false });
        epDir = rootJsonl ? sourceDir : (fallbackSubDir || sourceDir);
      }
    }

    return { evalRun, ro, sourceDir, realSourceDir, epDir };
  }

  async #discoverCameras({ evalRun, ro, sourceDir, realSourceDir, epDir }) {
    if (!sourceDir || !realSourceDir || !epDir) return [];
    const cameras = [];
    const seenIds = new Set();

    const makeCameraEntry = (camId) => ({
      id: camId,
      label: KNOWN_CAMERA_LABELS[camId] || `相机 ${camId}`,
      url: `/api/v1/eval-runs/${encodeURIComponent(evalRun.id)}/rollouts/${encodeURIComponent(ro.rolloutId)}/video/${encodeURIComponent(camId)}`,
    });

    const searchDirs = epDir === sourceDir ? [epDir] : [epDir, sourceDir];

    for (const camId of KNOWN_CAMERA_ORDER) {
      for (const baseDir of searchDirs) {
        const mp4 = await this.#verifySafeFile(join(baseDir, camId, "video.mp4"), sourceDir, realSourceDir, { throwOnEscape: false });
        if (mp4) {
          seenIds.add(camId);
          cameras.push(makeCameraEntry(camId));
          break;
        }
      }
    }

    // Discover any additional cam_* directory with video.mp4 inside epDir
    const entries = await readdir(epDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (seenIds.has(entry.name) || !/^cam_[a-zA-Z0-9_-]{1,28}$/.test(entry.name)) continue;
      const mp4 = await this.#verifySafeFile(join(epDir, entry.name, "video.mp4"), sourceDir, realSourceDir, { throwOnEscape: false });
      if (mp4) {
        seenIds.add(entry.name);
        cameras.push(makeCameraEntry(entry.name));
      }
    }

    if (cameras.length > 0) return cameras;

    // Fallback: check generic MP4 patterns (video/episode0.mp4, episode_000.mp4, etc.)
    for (const relPattern of genericVideoRelativeCandidates(ro)) {
      for (const baseDir of searchDirs) {
        const mp4 = await this.#verifySafeFile(join(baseDir, relPattern), sourceDir, realSourceDir, { throwOnEscape: false });
        if (mp4) {
          cameras.push(makeCameraEntry("main"));
          return cameras;
        }
      }
    }

    return cameras;
  }

  async getRolloutTelemetry(evalRunId, rolloutId) {
    const ctx = await this.#resolveRolloutContext(evalRunId, rolloutId);
    const { evalRun, ro, sourceDir, realSourceDir, epDir } = ctx;

    const epParams = (epDir && await this.#readSafeJson(join(epDir, "parameters.json"), sourceDir, realSourceDir))
      || (sourceDir && epDir !== sourceDir && await this.#readSafeJson(join(sourceDir, "parameters.json"), sourceDir, realSourceDir))
      || null;
    const epMeta = (epDir && await this.#readSafeJson(join(epDir, "episode_meta.json"), sourceDir, realSourceDir)) || null;

    const rawHz = Number(
      epParams?.robot?.control_hz
      ?? epParams?.control_hz
      ?? ro.parameters?.fps
      ?? evalRun.parameters?.controlHz
      ?? evalRun.parameters?.fps
      ?? 30,
    );
    const controlHz = Number.isFinite(rawHz) && rawHz > 0 ? rawHz : 30;

    const rawSteps = [];
    const pendingPredictions = [];
    let t0Ns = null;

    const rolloutJsonlPath = epDir
      ? await this.#verifySafeFile(join(epDir, "rollout.jsonl"), sourceDir, realSourceDir, { throwOnEscape: true })
      : null;

    if (rolloutJsonlPath) {
      const content = await readFile(rolloutJsonlPath, "utf8");
      const lines = content.split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (!ev || typeof ev !== "object") continue;

        if (ev.event === "command") {
          const measured = toJointVec7(ev.follower_measured_sdk ?? ev.measured_sdk);
          if (!measured) continue;
          const target = toJointVec7(
            ev.applied_sdk ?? ev.sent_sdk ?? ev.action_sdk ?? ev.requested_sdk,
          ) || [...measured];

          const step = Number.isInteger(ev.step) ? ev.step : rawSteps.length;
          const monoNs = Number(ev.host_monotonic_ns);
          const hasValidNs = Number.isFinite(monoNs) && monoNs > 0;
          if (t0Ns === null && hasValidNs) {
            t0Ns = monoNs;
          }

          const tSec = t0Ns !== null && hasValidNs && monoNs >= t0Ns
            ? roundTo((monoNs - t0Ns) / 1e9, 4)
            : roundTo(step / controlHz, 4);

          const source = typeof ev.action_source === "string" && ev.action_source.trim()
            ? ev.action_source.trim()
            : "policy";
          const intervention = Boolean(ev.is_intervention || source === "human");
          const trackingErrRad = computeTrackingErrorRad(target, measured);

          rawSteps.push({
            step,
            tSec,
            measured,
            target,
            source,
            intervention,
            trackingErrRad,
          });
        } else if (ev.event === "prediction") {
          const monoNs = Number(ev.host_monotonic_ns);
          const hasValidNs = Number.isFinite(monoNs) && monoNs > 0;
          const rawE2eS = Number(ev.end_to_end_s);
          const rawLatMs = Number(ev.latency_ms ?? ev.latencyMs);
          const rawInfS = Number(ev.inference_s);
          let latencyMs = null;
          if (Number.isFinite(rawE2eS) && rawE2eS >= 0) {
            latencyMs = roundTo(rawE2eS * 1000, 2);
          } else if (Number.isFinite(rawLatMs) && rawLatMs >= 0) {
            latencyMs = roundTo(rawLatMs, 2);
          } else if (Number.isFinite(rawInfS) && rawInfS >= 0) {
            latencyMs = roundTo(rawInfS * 1000, 2);
          }

          pendingPredictions.push({
            monoNs: hasValidNs ? monoNs : null,
            explicitSec: Number.isFinite(Number(ev.t_sec ?? ev.tSec)) ? Number(ev.t_sec ?? ev.tSec) : null,
            step: Number.isInteger(ev.step) ? ev.step : null,
            anchorCommandIdx: rawSteps.length - 1,
            latencyMs,
            accepted: ev.accepted !== false,
          });
        }
      }
    } else if (Array.isArray(ro.states) && ro.states.length > 0) {
      const actions = Array.isArray(ro.actions) ? ro.actions : [];
      const takeoverRanges = Array.isArray(ro.takeoverSegments)
        ? ro.takeoverSegments
          .filter((seg) => seg && typeof seg === "object")
          .map((seg) => ({
            start: Number(seg.startStep ?? seg.start ?? -1),
            end: Number(seg.endStep ?? seg.end ?? -1),
          }))
          .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.start >= 0 && r.end >= r.start)
        : [];
      for (let i = 0; i < ro.states.length; i += 1) {
        const measured = toJointVec7(ro.states[i]);
        if (!measured) continue;
        const target = toJointVec7(actions[i]) || [...measured];
        const tSec = roundTo(i / controlHz, 4);
        const isHuman = takeoverRanges.some((r) => i >= r.start && i <= r.end);
        rawSteps.push({
          step: i,
          tSec,
          measured,
          target,
          source: isHuman ? "human" : "policy",
          intervention: isHuman,
          trackingErrRad: computeTrackingErrorRad(target, measured),
        });
      }
    }

    const predictions = pendingPredictions.map((pred) => {
      let tSec = 0;
      if (pred.monoNs !== null && t0Ns !== null) {
        tSec = roundTo(Math.max(0, (pred.monoNs - t0Ns) / 1e9), 4);
      } else if (pred.explicitSec !== null) {
        tSec = roundTo(Math.max(0, pred.explicitSec), 4);
      } else if (pred.step !== null) {
        tSec = roundTo(Math.max(0, pred.step / controlHz), 4);
      } else if (pred.anchorCommandIdx >= 0 && rawSteps[pred.anchorCommandIdx]) {
        tSec = rawSteps[pred.anchorCommandIdx].tSec;
      } else if (rawSteps[0]) {
        tSec = rawSteps[0].tSec;
      }
      return {
        tSec,
        latencyMs: pred.latencyMs,
        accepted: pred.accepted,
      };
    });

    let segments = buildSegments(rawSteps);
    if (segments.length === 0 && Array.isArray(epMeta?.segments)) {
      segments = epMeta.segments
        .filter((seg) => seg && typeof seg === "object")
        .map((seg) => {
          const startStep = Number.isInteger(seg.start_step) ? seg.start_step : 0;
          const endStep = Number.isInteger(seg.end_step) ? seg.end_step : startStep;
          return {
            source: typeof seg.source === "string" && seg.source.trim() ? seg.source.trim() : "policy",
            startStep,
            endStep,
            startSec: roundTo(startStep / controlHz, 4),
            endSec: roundTo(endStep / controlHz, 4),
          };
        });
    }

    const steps = downsampleSteps(rawSteps, 1200, 1000);
    const cameras = await this.#discoverCameras(ctx);

    const totalSteps = Number.isInteger(ro.totalSteps)
      ? ro.totalSteps
      : (Number.isInteger(epMeta?.total_steps) ? epMeta.total_steps : rawSteps.length);

    const humanSteps = Number.isInteger(ro.humanSteps)
      ? ro.humanSteps
      : (Number.isInteger(epMeta?.human_steps)
        ? epMeta.human_steps
        : rawSteps.filter((s) => s.intervention).length);

    let durationSec = 0;
    if (rawSteps.length >= 2 && rawSteps.at(-1).tSec > 0) {
      durationSec = roundTo(rawSteps.at(-1).tSec, 3);
    } else if (typeof ro.actionQuality?.durationSec === "number" && ro.actionQuality.durationSec > 0) {
      durationSec = ro.actionQuality.durationSec;
    } else if (totalSteps > 0) {
      durationSec = roundTo(totalSteps / controlHz, 3);
    }

    const task = ro.task
      || (typeof epMeta?.instruction === "string" && epMeta.instruction.trim() ? epMeta.instruction.trim() : null)
      || (typeof epParams?.session?.instruction === "string" && epParams.session.instruction.trim() ? epParams.session.instruction.trim() : null)
      || null;

    return {
      evalRunId: evalRun.id,
      rolloutId: ro.rolloutId,
      episodeIndex: ro.episodeIndex,
      task,
      success: ro.success,
      zeroInterventionSuccess: Boolean(ro.zeroInterventionSuccess ?? (ro.success === true && humanSteps === 0)),
      humanSteps,
      totalSteps,
      durationSec,
      controlHz,
      attributionTags: Array.isArray(ro.attributionTags) ? [...ro.attributionTags] : [],
      notes: ro.notes || null,
      jointLabels: [...JOINT_LABELS_7DOF],
      steps,
      segments,
      predictions,
      cameras,
    };
  }

  async resolveRolloutVideoPath(evalRunId, rolloutId, cameraId) {
    invariant(typeof cameraId === "string" && cameraId.trim(), 400, "INVALID_CAMERA_ID", "相机 ID 不能为空");
    if (cameraId.includes("..") || cameraId.includes("/") || cameraId.includes("\\")) {
      throw new ServiceError(403, "FORBIDDEN_CAMERA_PATH", "非法的相机路径参数");
    }
    invariant(CAMERA_ID_PATTERN.test(cameraId), 400, "INVALID_CAMERA_ID", `相机 ID 格式无效：${cameraId}`);

    const { ro, sourceDir, realSourceDir, epDir } = await this.#resolveRolloutContext(evalRunId, rolloutId);
    invariant(sourceDir && realSourceDir && epDir, 404, "ROLLOUT_SOURCE_MISSING", "未找到本地 Rollout 源目录");

    const searchDirs = epDir === sourceDir ? [epDir] : [epDir, sourceDir];

    if (cameraId === "main") {
      for (const relPattern of genericVideoRelativeCandidates(ro)) {
        for (const baseDir of searchDirs) {
          const verified = await this.#verifySafeFile(
            join(baseDir, relPattern),
            sourceDir,
            realSourceDir,
            { throwOnEscape: true },
          );
          if (verified) return verified;
        }
      }
    }

    for (const baseDir of searchDirs) {
      await this.#verifySafeDir(join(baseDir, cameraId), sourceDir, realSourceDir, { throwOnEscape: true });
      const verified = await this.#verifySafeFile(
        join(baseDir, cameraId, "video.mp4"),
        sourceDir,
        realSourceDir,
        { throwOnEscape: true },
      );
      if (verified) return verified;
    }

    throw new ServiceError(404, "VIDEO_NOT_FOUND", `未找到 Rollout ${rolloutId} 的相机视频 (${cameraId})`);
  }
}
