import { api } from "../api.js";
import { state } from "../state.js";
import { datasetFileUrl, escapeHtml, icon } from "../ui-helpers.js";

let trajectoryViewer = null;
let trajectoryPlayTimer = null;
let trajectorySyncFrame = null;
let trajectorySyncVideo = null;
let trajectoryLastUiUpdate = 0;
let isUserScrubbing = false;
let pointerUpBound = false;

export const episodeVideoFiles = (episode) => {
  const dataset = state.datasets.find((item) => item.id === episode?.datasetId);
  const format = episode?.artifacts?.format || dataset?.format;
  if (format === "lerobot-v2.1") {
    const epIdx = Number(episode?.artifacts?.episodeIndex ?? episode?.sequence ?? 0);
    const chunk = `chunk-${String(episode?.artifacts?.dataChunkIndex ?? Math.floor(epIdx / 1000)).padStart(3, "0")}`;
    const file = `episode_${String(epIdx).padStart(6, "0")}.mp4`;
    return (dataset?.manifest?.files || []).filter((entry) => /\.mp4$/i.test(entry.path || "") && String(entry.path).includes(`/${chunk}/`) && String(entry.path).endsWith(`/${file}`));
  }
  if (format === "lerobot-v3") {
    const chunk = `chunk-${String(episode.artifacts?.dataChunkIndex ?? 0).padStart(3, "0")}`;
    const file = `file-${String(episode.artifacts?.dataFileIndex ?? 0).padStart(3, "0")}.mp4`;
    return (dataset?.manifest?.files || []).filter((entry) => /.mp4$/i.test(entry.path || "") && String(entry.path).includes(`/${chunk}/${file}`));
  }
  const token = `episode${episode?.sequence}`;
  return (dataset?.manifest?.files || []).filter((file) => /\.mp4$/i.test(file.path || "") && String(file.path).toLowerCase().includes(token));
};

const lerobotCameraLabel = (filePath, roleLabels) => {
  const match = /observation\.images\.([^/]+)/.exec(String(filePath || ""));
  if (!match) return null;
  const key = match[1];
  const labels = {
    top: "顶部相机",
    cam_high: "顶部相机",
    wrist: "腕部相机",
    cam_wrist: "腕部相机",
    left_wrist: "左腕相机",
    cam_left_wrist: "左腕相机",
    right_wrist: "右腕相机",
    cam_right_wrist: "右腕相机",
    ...roleLabels,
  };
  return { label: labels[key] || key, serial: key };
};

export const episodeVideoEntries = (episode, videoFiles, cameras, roleLabels) => (cameras.length
  ? cameras.map(({ role, serial }, index) => ({ label: roleLabels[role] || role, serial, file: videoFiles[index] || videoFiles[0] }))
  : videoFiles.map((file) => {
    const parsed = lerobotCameraLabel(file.path, roleLabels);
    return parsed ? { ...parsed, file } : { label: "仿真视角", serial: file.path, file };
  }));

const resolveDuration = (episode, video = null) => {
  if (video && Number.isFinite(video.duration) && video.duration > 0) return video.duration;
  const fallback = Number(episode?.durationSeconds);
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 0;
};

export const cancelTrajectoryVideoSync = () => {
  if (!trajectorySyncFrame) return;
  if (trajectorySyncVideo?.cancelVideoFrameCallback && typeof trajectorySyncVideo.requestVideoFrameCallback === "function") {
    trajectorySyncVideo.cancelVideoFrameCallback(trajectorySyncFrame);
  } else {
    window.cancelAnimationFrame(trajectorySyncFrame);
  }
  trajectorySyncFrame = null;
  trajectorySyncVideo = null;
  trajectoryLastUiUpdate = 0;
};

export const cleanupTrajectoryRuntime = () => {
  trajectoryViewer?.dispose?.();
  trajectoryViewer = null;
  if (trajectoryPlayTimer) window.clearInterval(trajectoryPlayTimer);
  trajectoryPlayTimer = null;
  isUserScrubbing = false;
  cancelTrajectoryVideoSync();
};

export const setInspectionPlayButton = (playing) => {
  const button = document.querySelector("[data-inspection-play]");
  if (!button) return;
  button.innerHTML = playing ? `${icon("pause")}暂停` : `${icon("play")}播放`;
};

export const updateInspectionFrame = (frame, { syncVideo = true, updateUi = true } = {}) => {
  const range = document.querySelector("[data-inspection-range]");
  const max = Number(range?.max || 0);
  const next = Math.max(0, Math.min(max, Number(frame) || 0));
  if (updateUi && range) range.value = String(Math.round(next));
  const episode = state.episodes.find((item) => item.id === state.trajectoryId);
  const video = document.querySelector("[data-inspection-video]");
  const duration = resolveDuration(episode, video);
  const frames = Number(episode?.frames) || (max > 0 ? max + 1 : 0);
  const seconds = frames > 1 ? (next / (frames - 1)) * duration : 0;
  const frameLabel = document.querySelector("[data-inspection-frame]");
  const timeLabel = document.querySelector("[data-inspection-time]");
  if (updateUi && frameLabel) frameLabel.textContent = `第 ${Math.round(next)} 帧`;
  if (updateUi && timeLabel) timeLabel.textContent = `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toFixed(1).padStart(4, "0")}`;
  if (syncVideo) {
    document.querySelectorAll("[data-inspection-video]").forEach((videoEl) => {
      videoEl.dataset.pendingTime = String(seconds);
      if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
        const target = Math.max(0, Math.min(videoEl.duration, seconds));
        if (Math.abs(videoEl.currentTime - target) > 0.02 || videoEl.paused) {
          videoEl.currentTime = target;
        }
      }
    });
  }
  const inspection = state.trajectoryInspection;
  const expectedSource = inspection?.expected || [];
  const actualSource = inspection?.actual || [];
  const expectedWidth = expectedSource[0]?.length || 0;
  const actualWidth = actualSource[0]?.length || 0;
  const source = actualSource.length && actualWidth >= expectedWidth ? actualSource : expectedSource;
  if (source?.length) {
    const sample = frames > 1 ? (next / (frames - 1)) * (source.length - 1) : 0;
    const lowerIndex = Math.max(0, Math.min(source.length - 1, Math.floor(sample)));
    const upperIndex = Math.max(0, Math.min(source.length - 1, lowerIndex + 1));
    const blend = sample - lowerIndex;
    const lower = source[lowerIndex] || [];
    const upper = source[upperIndex] || lower;
    const values = lower.length > 7 ? lower.slice(0, 14) : lower.slice(0, 7);
    const upperValues = upper.length > 7 ? upper.slice(0, 14) : upper.slice(0, 7);
    const joints = Object.fromEntries(values.map((value, index) => {
      const a = Number(value);
      const b = Number(upperValues[index]);
      const interpolated = Number.isFinite(a) && Number.isFinite(b) ? a + (b - a) * blend : a;
      const dualArm = values.length > 7;
      const arm = dualArm ? (index < 7 ? "left" : "right") : "";
      const localIndex = dualArm ? index % 7 : index;
      const joint = localIndex < 6 ? `joint${localIndex + 1}` : "gripper";
      return [`${arm ? `${arm}.` : ""}${joint}.pos`, interpolated];
    }).filter(([, value]) => Number.isFinite(value)));
    trajectoryViewer?.setJoints?.(joints, { smooth: !isUserScrubbing && next !== 0 });
  }
  trajectoryViewer?.setFrame?.(next);
};

const syncTrajectoryToVideo = (video) => {
  if (!video || video.paused || video.ended || isUserScrubbing || !Number.isFinite(video.duration) || video.duration <= 0) {
    trajectorySyncFrame = null;
    trajectorySyncVideo = null;
    return;
  }
  const episode = state.episodes.find((item) => item.id === state.trajectoryId);
  const frames = Number(episode?.frames) || 0;
  const duration = resolveDuration(episode, video);
  if (frames > 1 && duration > 0) {
    const now = performance.now();
    const updateUi = now - trajectoryLastUiUpdate >= 60;
    updateInspectionFrame((video.currentTime / duration) * (frames - 1), { syncVideo: false, updateUi });
    if (updateUi) trajectoryLastUiUpdate = now;
  }
  trajectorySyncVideo = video;
  if (typeof video.requestVideoFrameCallback === "function") {
    trajectorySyncFrame = video.requestVideoFrameCallback(() => syncTrajectoryToVideo(video));
  } else {
    trajectorySyncFrame = window.requestAnimationFrame(() => syncTrajectoryToVideo(video));
  }
};

const startTrajectoryVideoSync = (video) => {
  cancelTrajectoryVideoSync();
  trajectorySyncVideo = video;
  trajectorySyncFrame = typeof video.requestVideoFrameCallback === "function"
    ? video.requestVideoFrameCallback(() => syncTrajectoryToVideo(video))
    : window.requestAnimationFrame(() => syncTrajectoryToVideo(video));
};

export const renderInspectionQuality = (quality = {}, expectedFrames = 0, actualFrames = 0) => {
  if (!quality || (!expectedFrames && !actualFrames)) return `<div class="inspection-quality-empty">暂无足够的 Expected / Actual 数据，无法计算质检摘要</div>`;
  const actualReady = expectedFrames > 0 && actualFrames > 0;
  const invalid = Number(quality.invalidValueCount || 0);
  const status = quality.status || (actualReady ? (invalid === 0 ? "ok" : "invalid") : "missing_actual");
  const healthy = status === "ok" || status === "not_applicable" || Boolean(quality.dataComplete && !actualReady);
  const item = (label, value, detail, ok = true) => `<div class="inspection-quality-item ${ok ? "ok" : "warn"}"><small>${label}</small><strong>${value}</strong><span>${detail}</span></div>`;
  const [value, detail] = status === "not_applicable"
    ? ["轨迹完整", `${expectedFrames} 帧目标动作；仿真未提供独立 Actual`]
    : status === "ok"
      ? ["检查通过", `${quality.alignedFrames || Math.min(expectedFrames, actualFrames)} 帧 Expected / Actual 完整对齐`]
      : status === "invalid"
        ? ["需要检查", invalid ? `${invalid} 个无效值或帧数不一致` : "Expected / Actual 数据未完整对齐"]
        : ["需要检查", "缺少可用于完整性核对的 Actual 状态数据"];
  return item("数据完整性", value, detail, healthy) + `<span class="inspection-quality-summary ${healthy ? "ok" : "warn"}">${healthy ? "数据完整性正常" : "数据完整性需要检查"}</span>`;
};

const applyInspectionData = (inspection) => {
  state.trajectoryInspection = inspection;
  const quality = document.querySelector("[data-inspection-quality]");
  if (quality) quality.innerHTML = renderInspectionQuality(inspection?.quality, inspection?.expectedFrames || 0, inspection?.actualFrames || 0);
};

export const startTrajectoryRuntime = async () => {
  cleanupTrajectoryRuntime();
  const container = document.querySelector("[data-inspection-viewer]");
  if (container) {
    import("../robot-viewer.js").then(async ({ createPantheraViewer }) => {
      trajectoryViewer = await createPantheraViewer(container);
      const currentFrame = Number(document.querySelector("[data-inspection-range]")?.value || 0);
      updateInspectionFrame(currentFrame, { syncVideo: false });
    }).catch((error) => {
      container.innerHTML = `<div class="capture-camera-empty">${icon("activity")}<strong>3D 模型加载失败</strong><small>${escapeHtml(error.message)}</small></div>`;
    });
  }
  updateInspectionFrame(0);
  const episodeId = state.trajectoryId;
  const video = document.querySelector("[data-inspection-video]");
  video?.addEventListener("loadedmetadata", (event) => {
    const pending = Number(event.currentTarget.dataset.pendingTime || 0);
    if (Number.isFinite(pending) && pending > 0) {
      event.currentTarget.currentTime = Math.min(event.currentTarget.duration || pending, pending);
    }
  });
  video?.addEventListener("play", (event) => {
    setInspectionPlayButton(true);
    startTrajectoryVideoSync(event.currentTarget);
  });
  video?.addEventListener("pause", () => {
    cancelTrajectoryVideoSync();
    setInspectionPlayButton(false);
  });
  video?.addEventListener("timeupdate", (event) => {
    const videoEl = event.currentTarget;
    // 暂停或手动拖动进度条时由底部时间轴作为唯一控制源，禁止视频异步 timeupdate 反向拉回进度条和 3D 机械臂。
    if (videoEl.paused || videoEl.ended || isUserScrubbing) return;
    const episode = state.episodes.find((item) => item.id === state.trajectoryId);
    const frames = Number(episode?.frames) || 0;
    const duration = resolveDuration(episode, videoEl);
    if (frames > 1 && duration > 0) {
      const now = performance.now();
      const updateUi = now - trajectoryLastUiUpdate >= 80;
      updateInspectionFrame((videoEl.currentTime / duration) * (frames - 1), { syncVideo: false, updateUi });
      if (updateUi) trajectoryLastUiUpdate = now;
    }
  });
  video?.addEventListener("ended", () => {
    if (trajectoryPlayTimer) window.clearInterval(trajectoryPlayTimer);
    trajectoryPlayTimer = null;
    cancelTrajectoryVideoSync();
    const range = document.querySelector("[data-inspection-range]");
    if (range) updateInspectionFrame(Number(range.max || 0), { syncVideo: false });
    setInspectionPlayButton(false);
  });
  if (episodeId) {
    try {
      applyInspectionData(await api.getEpisodeInspection(episodeId));
    } catch (error) {
      applyInspectionData({ available: false, reason: error.message });
    }
    const currentFrame = Number(document.querySelector("[data-inspection-range]")?.value || 0);
    updateInspectionFrame(currentFrame, { syncVideo: false });
  }
};

export const bindTrajectoryPlayerControls = () => {
  const range = document.querySelector("[data-inspection-range]");
  range?.addEventListener("pointerdown", () => {
    isUserScrubbing = true;
    const video = document.querySelector("[data-inspection-video]");
    if (video && !video.paused) video.pause();
    if (trajectoryPlayTimer) {
      window.clearInterval(trajectoryPlayTimer);
      trajectoryPlayTimer = null;
      setInspectionPlayButton(false);
    }
  });
  range?.addEventListener("input", (event) => {
    isUserScrubbing = true;
    updateInspectionFrame(event.currentTarget.value, { syncVideo: true, updateUi: true });
  });
  range?.addEventListener("change", (event) => {
    updateInspectionFrame(event.currentTarget.value, { syncVideo: true, updateUi: true });
    isUserScrubbing = false;
  });
  if (!pointerUpBound) {
    pointerUpBound = true;
    window.addEventListener("pointerup", () => {
      isUserScrubbing = false;
    });
  }

  document.querySelector("[data-video-switch]")?.addEventListener("click", () => {
    const episode = state.episodes.find((item) => item.id === state.trajectoryId);
    if (!episode) return;
    const roleLabels = { wrist: "腕部相机", left_wrist: "左腕相机", right_wrist: "右腕相机", top: "顶部相机" };
    const entries = episodeVideoEntries(
      episode,
      episodeVideoFiles(episode),
      Object.entries(state.jobs.find((item) => item.id === episode.jobId)?.spec?.cameraMapping || {}).map(([role, serial]) => ({ role, serial })),
      roleLabels,
    );
    if (entries.length < 2) return;
    state.trajectoryVideoIndex = (state.trajectoryVideoIndex + 1) % entries.length;
    const selected = entries[state.trajectoryVideoIndex];
    const video = document.querySelector("[data-inspection-video]");
    const label = document.querySelector("[data-inspection-video-label]");
    if (video && selected.file) {
      video.pause();
      setInspectionPlayButton(false);
      video.src = datasetFileUrl(episode.datasetId, selected.file.path);
      video.load();
      updateInspectionFrame(document.querySelector("[data-inspection-range]")?.value || 0);
    }
    if (label) label.textContent = `${selected.label} · ${selected.serial}`;
  });

  document.querySelector("[data-inspection-play]")?.addEventListener("click", () => {
    const video = document.querySelector("[data-inspection-video]");
    const slider = document.querySelector("[data-inspection-range]");
    if (video) {
      if (!video.paused) {
        video.pause();
        setInspectionPlayButton(false);
        return;
      }
      isUserScrubbing = false;
      video.muted = true;
      const currentFrame = Number(slider?.value || 0);
      const maxFrame = Number(slider?.max || 0);
      const startFrame = maxFrame > 0 && currentFrame >= maxFrame ? 0 : currentFrame;
      updateInspectionFrame(startFrame, { syncVideo: true, updateUi: true });
      video.play().then(() => {
        setInspectionPlayButton(true);
      }).catch(() => {
        setInspectionPlayButton(false);
      });
      return;
    }
    if (trajectoryPlayTimer) {
      window.clearInterval(trajectoryPlayTimer);
      trajectoryPlayTimer = null;
      setInspectionPlayButton(false);
      return;
    }
    isUserScrubbing = false;
    if (slider && Number(slider.value || 0) >= Number(slider.max || 0)) {
      updateInspectionFrame(0, { syncVideo: false });
    }
    setInspectionPlayButton(true);
    trajectoryPlayTimer = window.setInterval(() => {
      const currentSlider = document.querySelector("[data-inspection-range]");
      const next = Number(currentSlider?.value || 0) + 1;
      if (!currentSlider || next > Number(currentSlider.max || 0)) {
        window.clearInterval(trajectoryPlayTimer);
        trajectoryPlayTimer = null;
        if (currentSlider) updateInspectionFrame(Number(currentSlider.max || 0), { syncVideo: false });
        setInspectionPlayButton(false);
        return;
      }
      updateInspectionFrame(next);
    }, 1000 / 15);
  });
};
