import { api } from "../api.js";
import { state } from "../state.js";
import {
  assetStatusClass,
  assetStatusLabel,
  datasetFileUrl,
  datasetKindLabel,
  escapeHtml,
  formatBytes,
  formatCapacity,
  formatDuration,
  icon,
  isConvertedDataset,
  qcStatusLabel,
  trajectorySourceLabel,
  trajectoryStatus,
} from "../ui-helpers.js";
import { episodeVideoEntries, episodeVideoFiles } from "../components/timeline-player.js";

export const pendingUploadProgress = (session) => {
  const files = session.manifest?.files || [];
  const uploadedBytes = files.reduce((sum, file) => sum + Math.min(
    Number(file.sizeBytes) || 0,
    Number(session.files?.[file.path]?.uploadedBytes || 0),
  ), 0);
  const totalBytes = files.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0);
  return {
    uploadId: session.uploadId,
    clientKey: session.clientKey,
    datasetId: session.datasetId,
    name: session.name,
    status: session.status || "paused",
    uploadedBytes,
    totalBytes,
    percent: totalBytes ? Math.floor((uploadedBytes / totalBytes) * 100) : 100,
    completedFiles: files.filter((file) => session.files?.[file.path]?.complete).length,
    totalFiles: files.length,
    currentPath: null,
    retry: null,
    lastError: session.lastError || null,
  };
};

export const uploadStatusText = (progress) => {
  if (progress.status === "retrying") {
    const attempt = progress.retry?.attempt ? `（第 ${progress.retry.attempt} 次）` : "";
    return `网络中断，正在自动重试${attempt}`;
  }
  if (progress.status === "paused") return "上传已暂停，可点击继续上传";
  if (progress.status === "failed") return "上传失败，请重新选择原目录";
  if (progress.status === "completed") return "上传完成，数据集已登记";
  return progress.currentPath ? `正在上传 ${progress.currentPath}` : "正在准备上传";
};

export const renderBrowserUploadNotice = () => {
  const activeProgress = state.assetUploadProgress;
  const pending = state.pendingUploads || [];
  const progress = activeProgress || (pending.length ? pendingUploadProgress(pending[0]) : null);
  if (!progress || progress.status === "completed") return "";
  const isActive = state.assetUploading && activeProgress?.clientKey === progress.clientKey;
  const errorMessage = progress.lastError?.message && progress.status !== "retrying"
    ? `<small class="asset-upload-error">${escapeHtml(progress.lastError.message)}</small>`
    : "";
  const action = isActive
    ? `<div class="asset-upload-actions"><button class="secondary-button" data-pause-upload="${escapeHtml(progress.clientKey)}">暂停上传</button><button class="ghost-button" data-cancel-upload="${escapeHtml(progress.clientKey)}">取消上传</button></div>`
    : `<div class="asset-upload-actions"><button class="secondary-button" data-resume-upload="${escapeHtml(progress.clientKey)}">继续上传</button><button class="ghost-button" data-cancel-upload="${escapeHtml(progress.clientKey)}">取消上传</button></div>`;
  const detail = progress.totalBytes
    ? `${formatCapacity(progress.uploadedBytes)} / ${formatCapacity(progress.totalBytes)} · ${progress.completedFiles}/${progress.totalFiles} 个文件`
    : `${progress.completedFiles}/${progress.totalFiles} 个文件`;
  const title = isActive
    ? progress.name
    : progress.status === "retrying" ? "数据集上传遇到网络问题" : `未完成上传：${progress.name}`;
  return `<section class="asset-upload-notice ${escapeHtml(progress.status)}" aria-live="polite">
    <div class="asset-upload-notice-head"><span class="asset-upload-notice-icon">${icon(progress.status === "retrying" ? "wifi" : "activity")}</span><div><strong>${escapeHtml(title)}</strong><small data-upload-status>${escapeHtml(uploadStatusText(progress))}</small>${errorMessage}</div></div>
    <div class="asset-upload-progress"><div class="asset-upload-progress-meta"><span data-upload-progress-detail>${escapeHtml(detail)}</span><strong data-upload-percent>${progress.percent}%</strong></div><div class="asset-upload-progress-track"><i data-upload-progress-bar style="--progress-ratio:${Math.max(0, Math.min(100, progress.percent)) / 100}"></i></div></div>
    ${action}
  </section>`;
};

export const updateBrowserUploadNotice = () => {
  const progress = state.assetUploadProgress;
  if (!progress) return;
  const container = document.querySelector(".asset-upload-notice");
  if (!container) return;
  container.className = `asset-upload-notice ${progress.status}`;
  const status = container.querySelector("[data-upload-status]");
  if (status) status.textContent = uploadStatusText(progress);
  const detail = container.querySelector("[data-upload-progress-detail]");
  if (detail) detail.textContent = progress.totalBytes
    ? `${formatCapacity(progress.uploadedBytes)} / ${formatCapacity(progress.totalBytes)} · ${progress.completedFiles}/${progress.totalFiles} 个文件`
    : `${progress.completedFiles}/${progress.totalFiles} 个文件`;
  const percent = container.querySelector("[data-upload-percent]");
  if (percent) percent.textContent = `${progress.percent}%`;
  const bar = container.querySelector("[data-upload-progress-bar]");
  if (bar) bar.style.setProperty("--progress-ratio", String(Math.max(0, Math.min(100, progress.percent)) / 100));
};

export const renderAssetManagementPage = () => {
  const datasets = state.datasets || [];
  const listedDatasets = state.assetPageData ? (state.assetPageData.items || []) : datasets;
  const episodes = state.episodes || [];
  const qcReports = state.qcReports || [];
  const readyCount = datasets.filter((dataset) => dataset.status === "ready").length;
  const collectingCount = datasets.filter((dataset) => dataset.status === "collecting").length;
  const partialCount = datasets.filter((dataset) => ["partial", "failed", "cancelled"].includes(dataset.status)).length;
  const totalBytes = datasets.reduce((sum, dataset) => sum + (
    Number(dataset.manifest?.totalBytes)
    || (dataset.manifest?.files || []).reduce((fileSum, file) => fileSum + (Number(file.sizeBytes) || 0), 0)
  ), 0);
  const keyword = state.assetSearch.trim().toLowerCase();
  const filteredDatasets = listedDatasets.filter((dataset) => {
    const matchesStatus = state.assetFilter === "all" || dataset.status === state.assetFilter;
    const haystack = `${dataset.id} ${dataset.name} ${dataset.stationId} ${dataset.taskName} ${dataset.taskConfig} ${datasetKindLabel(dataset)} ${dataset.sourceDatasetName || ""}`.toLowerCase();
    return matchesStatus && (!keyword || haystack.includes(keyword));
  });
  const selected = datasets.find((dataset) => dataset.id === state.assetDetailId) || filteredDatasets[0] || datasets[0];
  const selectedEpisodes = selected
    ? (state.assetEpisodes?.datasetId === selected.id ? state.assetEpisodes.items : episodes.filter((episode) => episode.datasetId === selected.id))
    : [];
  const selectedFiles = selected ? (state.assetFiles.length && state.assetDetailId === selected.id ? state.assetFiles : selected.manifest?.files || []) : [];
  const selectedSize = selectedFiles.length
    ? selectedFiles.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0)
    : selectedEpisodes.reduce((sum, episode) => sum + (Number(episode.sizeBytes) || 0), 0);
  const selectedOwner = selected?.requestedByName || selected?.requestedBy || "--";
  const latestQc = selected ? qcReports.find((item) => item.id === selected.latestQcReportId || item.datasetId === selected.id) : null;
  const activeConversionJob = selected
    ? (state.jobs || []).find((job) => job.kind === "dataset.conversion" && job.spec?.sourceDatasetId === selected.id && ["queued", "preparing", "running"].includes(job.status))
    : null;
  const canConvert = Boolean(selected && selected.status === "ready" && !isConvertedDataset(selected) && ["admin", "operator"].includes(state.currentUser?.role));
  const filters = [
    ["all", "全部", datasets.length],
    ["ready", "已就绪", readyCount],
    ["collecting", "采集中", collectingCount],
    ["partial", "需检查", partialCount],
  ];

  return `
    <div class="page-heading asset-page-heading">
      <div><span class="eyebrow">DATA ASSETS & QC</span><h1>数据资产与质检</h1><p>统一管理多源数据集、双层入库质检（物理 / 标签 / Action-Chunk / Contact Sheet）与 HDF5 → LeRobot v2.1 转换。</p></div>
      <div class="asset-actions"><button class="secondary-button" data-overview-route="trajectory">${icon("activity")}轨迹回放</button>${["admin", "operator"].includes(state.currentUser?.role) ? `<button class="primary-button" id="upload-dataset" ${state.assetUploading ? "disabled" : ""}>${icon("plus")}上传数据集</button><input id="dataset-upload-input" type="file" webkitdirectory multiple hidden />` : ""}<button class="ghost-button" id="refresh-assets">${icon("activity")}刷新数据</button></div>
    </div>
    ${renderBrowserUploadNotice()}

    <section class="metrics asset-overview" aria-label="数据资产概览">
      <article><span class="metric-icon green">${icon("database")}</span><div><small>数据集</small><strong>${datasets.length}</strong></div><span class="trend">服务端记录</span></article>
      <article><span class="metric-icon cyan">${icon("layers")}</span><div><small>已登记轨迹</small><strong>${episodes.length}</strong></div><span class="trend cyan">Episode</span></article>
      <article><span class="metric-icon violet">${icon("archive")}</span><div><small>已出质检报告</small><strong>${qcReports.length}</strong></div><span class="trend">Dataset QC</span></article>
      <article class="storage-metric"><div class="storage-heading"><span class="metric-icon orange">${icon("database")}</span><small>轨迹记录大小</small></div><div class="storage-compact"><strong>${formatBytes(totalBytes)}</strong><span>当前已登记</span></div></article>
    </section>

    <div class="asset-management-grid">
      <section class="panel asset-list-panel">
        <div class="panel-heading asset-list-heading"><div><span>数据集列表</span><small>支持仿真 / 真机 / DAgger 纠偏数据统一治理</small></div><label class="search-box asset-search">${icon("search")}<input id="asset-search" value="${escapeHtml(state.assetSearch)}" placeholder="搜索数据集、任务或工位" /></label></div>
        <div class="asset-filters">${filters.map(([value, label, count]) => `<button class="asset-filter ${state.assetFilter === value ? "active" : ""}" data-asset-filter="${value}">${label}<b>${count}</b></button>`).join("")}</div>
        <div class="asset-list">
          ${filteredDatasets.length ? filteredDatasets.map((dataset) => {
            const datasetEpisodes = episodes.filter((episode) => episode.datasetId === dataset.id);
            const size = datasetEpisodes.reduce((sum, episode) => sum + (Number(episode.sizeBytes) || 0), 0);
            return `<div class="asset-row-entry ${selected?.id === dataset.id ? "selected" : ""}"><button class="asset-row" data-asset-detail="${escapeHtml(dataset.id)}">
              <span class="asset-row-icon ${assetStatusClass(dataset.status)}">${icon("database")}</span>
              <span class="asset-row-main"><strong>${escapeHtml(dataset.name)}</strong><small>${escapeHtml(dataset.id)} · ${escapeHtml(dataset.taskName || "RoboTwin")}</small><span class="data-kind-badge ${isConvertedDataset(dataset) ? "converted" : "source"}">${escapeHtml(datasetKindLabel(dataset))}</span></span>
              <span class="asset-row-owner"><small>质检</small><strong>${escapeHtml(qcStatusLabel(dataset.qcStatus))}</strong></span>
              <span class="asset-row-station"><small>工位</small><strong>${escapeHtml(dataset.stationId || "--")}</strong></span>
              <span class="asset-row-count"><strong>${dataset.episodeCount || datasetEpisodes.length}</strong><small>轨迹</small></span>
              <span class="asset-row-size"><strong>${formatBytes(size)}</strong><small>${escapeHtml(dataset.format || "hdf5")}</small></span>
              <span class="asset-row-arrow">${icon("chevron")}</span>
            </button><span class="asset-row-controls"><span class="asset-status ${assetStatusClass(dataset.status)}">${assetStatusLabel(dataset.status)}</span>${["admin", "operator"].includes(state.currentUser?.role) ? `<button type="button" class="asset-row-delete" data-delete-dataset="${escapeHtml(dataset.id)}" aria-label="删除数据集 ${escapeHtml(dataset.name)}">${icon("x")}<span>删除</span></button>` : ""}</span></div>`;
          }).join("") : `<div class="asset-empty"><span>${icon("database")}</span><h2>${datasets.length ? "没有匹配的数据集" : "暂无数据集"}</h2><p>${datasets.length ? "调整搜索关键词或筛选条件后重试。" : "完成采集或上传真实数据后，数据集会显示在这里。"}</p></div>`}
        </div>
        ${state.assetPageData.total > state.assetPageData.pageSize ? `<div class="asset-pagination"><button class="ghost-button" data-asset-page="prev" ${state.assetPageData.page <= 1 ? "disabled" : ""}>上一页</button><span>第 ${state.assetPageData.page} / ${Math.ceil(state.assetPageData.total / state.assetPageData.pageSize)} 页，共 ${state.assetPageData.total} 条</span><button class="ghost-button" data-asset-page="next" ${state.assetPageData.page >= Math.ceil(state.assetPageData.total / state.assetPageData.pageSize) ? "disabled" : ""}>下一页</button></div>` : ""}
      </section>

      <section class="panel asset-detail-panel">
        <div class="panel-heading"><div><span>数据集详情与质检摘要</span><small>${selected ? escapeHtml(selected.id) : "未选择"}</small></div>${selected ? `<div class="panel-heading-actions"><span class="asset-status ${assetStatusClass(selected.status)}">${assetStatusLabel(selected.status)}</span>${["admin", "operator"].includes(state.currentUser?.role) ? `<button class="ghost-button" data-rename-dataset="${escapeHtml(selected.id)}">${icon("settings")}重命名</button>` : ""}</div>` : ""}</div>
        ${selected ? `<div class="asset-detail-body">
          <div class="asset-detail-title"><span class="asset-detail-icon ${assetStatusClass(selected.status)}">${icon("database")}</span><div><h2>${escapeHtml(selected.name)}</h2><p>${escapeHtml(datasetKindLabel(selected))} · ${escapeHtml(selected.taskName || "--")}</p></div></div>
          <div class="asset-detail-grid"><div><small>数据类型</small><strong>${escapeHtml(datasetKindLabel(selected))}</strong></div><div><small>质检状态</small><strong>${escapeHtml(qcStatusLabel(selected.qcStatus))}</strong></div><div><small>采集人</small><strong>${escapeHtml(selectedOwner)}</strong></div><div><small>采集工位</small><strong>${escapeHtml(selected.stationId || "--")}</strong></div><div><small>采集场景</small><strong>${escapeHtml(selected.taskName || "--")}</strong></div><div><small>任务配置</small><strong>${escapeHtml(selected.taskConfig || "--")}</strong></div><div><small>轨迹数量</small><strong>${selected.episodeCount || selectedEpisodes.length}</strong></div><div><small>数据格式</small><strong>${escapeHtml(selected.format || "robotwin-hdf5")}</strong></div><div><small>数据大小</small><strong>${formatBytes(selectedSize)}</strong></div>${isConvertedDataset(selected) ? `<div><small>转换策略</small><strong>${escapeHtml(selected.conversionPolicy || selected.strategy || "--")}</strong></div><div><small>来源数据</small><strong>${escapeHtml(selected.sourceDatasetName || selected.sourceDatasetId || "--")}</strong></div>` : ""}</div>
          ${latestQc ? `<div class="asset-detail-note">${icon("activity")}最新质检 ${escapeHtml(latestQc.id)}：状态 ${escapeHtml(qcStatusLabel(latestQc.status))} · 问题 ${latestQc.issueCount || 0} 项 · 告警 ${latestQc.warningCount || 0} 项。</div>` : ""}
          ${canConvert ? `<div class="asset-conversion-actions"><button class="primary-button" type="button" data-convert-dataset="${escapeHtml(selected.id)}" ${activeConversionJob ? "disabled" : ""}>${icon("layers")}${activeConversionJob ? `正在转换 ${activeConversionJob.progress?.percent ?? 0}%` : "转换为 LeRobot v2.1"}</button><small>${activeConversionJob ? `转换任务 ${escapeHtml(activeConversionJob.id)} · 已完成 ${activeConversionJob.progress?.completed ?? 0}/${activeConversionJob.progress?.target ?? 1} 条 Episode` : "写入独立 derived-datasets 目录，不修改源 HDF5 数据"}</small></div>` : ""}
          <div class="asset-files-heading"><span>数据文件</span><small>${selectedFiles.length ? `${selectedFiles.length} 个文件` : "暂无文件"}</small></div>
          ${selectedFiles.length ? `<div class="asset-download-card"><span class="asset-download-icon">${icon("archive")}</span><div class="asset-download-copy"><strong>完整数据集</strong><span>${selectedFiles.length} 个文件 · ${formatBytes(selectedSize)}</span><small>包含完整目录结构，已自动排除 .cache 缓存文件</small></div><a class="asset-download-button" href="${api.getDatasetArchiveUrl(selected.id)}" download aria-label="下载完整数据集 ZIP">${icon("download")}<span>下载 ZIP</span></a></div>` : `<div class="asset-file-empty">该数据集暂无可下载文件。</div>`}
          <div class="asset-detail-note">${icon("activity")}${isConvertedDataset(selected) ? `该数据集为转换衍生资产，已保留源数据血缘。` : "采集数据保持只读；支持入库质检、HDF5 → LeRobot v2.1 格式转换与外部训练血缘追踪。"}</div>
        </div>` : `<div class="asset-empty"><span>${icon("database")}</span><h2>暂无数据集</h2><p>完成一次采集后，数据集会显示在这里。</p></div>`}
      </section>
    </div>
  `;
};

export const renderTrajectoryPage = () => {
  const episode = state.episodes.find((item) => item.id === state.trajectoryId);
  if (!episode) {
    const groups = new Map();
    state.episodes.forEach((item) => {
      const dataset = state.datasets.find((candidate) => candidate.id === item.datasetId);
      const key = item.datasetId || "unknown";
      if (!groups.has(key)) groups.set(key, { dataset, episodes: [] });
      groups.get(key).episodes.push(item);
    });
    const selectedGroup = state.trajectoryDatasetId ? groups.get(state.trajectoryDatasetId) : null;
    const datasetContent = [...groups.entries()].map(([datasetId, { dataset, episodes }]) => `<button class="trajectory-dataset-row" data-trajectory-dataset="${escapeHtml(datasetId)}"><span>${icon("database")}</span><span><strong>${escapeHtml(dataset?.name || datasetId || "未命名数据集")}</strong><small>${escapeHtml(dataset?.taskName || "未指定任务")} · ${escapeHtml(dataset?.stationId || "未知工位")} · ${episodes.length} 条轨迹</small></span><span class="trajectory-group-source">${escapeHtml(dataset?.dataKindLabel || trajectorySourceLabel(episodes[0]))}</span>${icon("chevron")}</button>`).join("");
    const episodeContent = selectedGroup ? `<section class="trajectory-dataset-group"><div class="trajectory-dataset-heading"><div><span class="eyebrow">DATASET</span><h2>${escapeHtml(selectedGroup.dataset?.name || state.trajectoryDatasetId)}</h2><p>${escapeHtml(selectedGroup.dataset?.taskName || "未指定任务")} · ${escapeHtml(selectedGroup.dataset?.stationId || "未知工位")} · ${selectedGroup.episodes.length} 条轨迹</p></div><span class="trajectory-group-source">${escapeHtml(selectedGroup.dataset?.dataKindLabel || trajectorySourceLabel(selectedGroup.episodes[0]))}</span></div><div class="trajectory-picker-list">${selectedGroup.episodes.map((item) => `<button class="trajectory-picker-row" data-trajectory="${escapeHtml(item.id)}"><span>${icon("layers")}</span><span><strong>${escapeHtml(item.id)}</strong><small>${escapeHtml(item.task || item.taskName || selectedGroup.dataset?.taskName || "未命名任务")} · ${item.frames || 0} 帧 · ${formatDuration(item.durationSeconds)} · ${trajectorySourceLabel(item)}${item.conversionPolicy ? ` · ${escapeHtml(item.conversionPolicy)}` : ""}</small></span>${icon("chevron")}</button>`).join("")}</div></section>` : datasetContent;
    const title = selectedGroup ? "选择轨迹" : "轨迹回放与检查";
    const back = selectedGroup ? `<button class="ghost-button" data-trajectory-picker-back>${icon("chevron")}返回数据集</button>` : `<button class="ghost-button" data-overview-route="datasets">${icon("database")}返回数据资产</button>`;
    return `<div class="trajectory-inspection-page trajectory-picker-page"><div class="page-heading"><div><span class="eyebrow">TRAJECTORY INSPECTION</span><h1>${title}</h1><p>${selectedGroup ? "选择一个 Episode 进入多视角轨迹回放。" : "先选择数据集，再查看其中的 Episode。"}</p></div>${back}</div>${selectedGroup ? "" : `<section class="trajectory-picker-summary"><div><small>数据集</small><strong>${groups.size}</strong></div><div><small>可检查轨迹</small><strong>${state.episodes.length}</strong></div><div><small>当前来源</small><strong>仿真 / 真机 / DAgger</strong></div></section>`}<div class="trajectory-picker-scroll">${episodeContent || `<section class="panel trajectory-picker-panel"><div class="table-empty"><span>${icon("layers")}</span><strong>暂无采集轨迹</strong><small>完成采集或上传数据集后，Episode 会显示在这里。</small></div></section>`}</div></div>`;
  }
  const job = state.jobs.find((item) => item.id === episode.jobId);
  const dataset = state.datasets.find((item) => item.id === episode.datasetId);
  const videoFiles = episodeVideoFiles(episode);
  const mapping = job?.spec?.cameraMapping || {};
  const cameras = Object.entries(mapping).map(([role, serial]) => ({ role, serial }));
  const roleLabels = { wrist: "腕部相机", left_wrist: "左腕相机", right_wrist: "右腕相机", top: "顶部相机" };
  const videoEntries = episodeVideoEntries(episode, videoFiles, cameras, roleLabels);
  const selectedVideo = videoEntries[state.trajectoryVideoIndex % Math.max(videoEntries.length, 1)] || null;
  const frameCount = Number(episode.frames) || 0;
  const duration = Number(episode.durationSeconds) || 0;
  const hasTrajectory = Boolean(episode.artifacts?.trajectoryPath || episode.artifacts?.hdf5Path || ["lerobot-v2.1", "lerobot-v3"].includes(episode.artifacts?.format || dataset?.format));
  const hasVideo = videoFiles.length > 0 || Boolean((episode.artifacts?.videos || []).length || episode.artifacts?.videoPath);
  return `<div class="trajectory-inspection-page" data-trajectory-page="${escapeHtml(episode.id)}">
    <div class="page-heading"><div><span class="eyebrow">TRAJECTORY INSPECTION</span><h1>${escapeHtml(episode.id)}</h1><p>${escapeHtml(dataset?.name || episode.datasetId || "未命名数据集")} · ${escapeHtml(episode.taskName || episode.task || "未命名任务")} · ${escapeHtml(episode.stationId || "未知工位")} · ${trajectorySourceLabel(episode)}</p></div><button class="ghost-button" data-trajectory-back>${icon("chevron")}返回轨迹检查</button></div>
    <section class="trajectory-summary-bar"><div><small>Episode</small><strong>${escapeHtml(String(episode.sequence ?? "--"))}</strong></div><div><small>数据来源</small><strong>${trajectorySourceLabel(episode)}</strong></div><div><small>帧数</small><strong data-inspection-frame-count>${frameCount || "--"}</strong></div><div><small>时长</small><strong>${formatDuration(duration)}</strong></div><div><small>采集帧率</small><strong>${frameCount && duration ? `${(frameCount / duration).toFixed(1)} FPS` : "--"}</strong></div><div><small>相机</small><strong>${videoFiles.length} 路</strong></div></section>
    <div class="trajectory-inspection-grid">
      <section class="panel inspection-plot-panel"><div class="panel-heading"><div><span>三维轨迹</span><small>与底部时间轴联动</small></div>${trajectoryStatus(hasTrajectory, hasTrajectory ? "轨迹数据已登记" : "三维轨迹未扫描")}</div><div class="inspection-3d-stage" data-inspection-viewer><div class="capture-camera-empty">${icon("activity")}<strong>${hasTrajectory ? "正在加载三维轨迹" : "三维轨迹数据不可用"}</strong><small>${hasTrajectory ? "当前帧位置将随时间轴更新" : "不影响其他数据区域继续展示"}</small></div></div></section>
      <div class="trajectory-side-column">
        <section class="panel inspection-video-panel"><div class="panel-heading"><div><span>相机图像 / 视频</span><small data-inspection-video-label>${selectedVideo ? `${escapeHtml(selectedVideo.label)} · ${escapeHtml(selectedVideo.serial)}` : "没有可用视频"}</small></div><div class="inspection-video-actions">${videoEntries.length > 1 ? `<button class="ghost-button" data-video-switch>切换视频</button>` : ""}${trajectoryStatus(hasVideo, hasVideo ? `${videoEntries.length} 路视频` : "视频未找到")}</div></div><div class="inspection-camera-grid">${selectedVideo?.file ? `<video class="inspection-video" data-inspection-video playsinline muted preload="auto" src="${datasetFileUrl(episode.datasetId, selectedVideo.file.path)}"></video>` : `<div class="inspection-video-empty large">${icon("monitor")}<strong>视频未找到</strong><span>数据集清单中没有对应 Episode 视频</span></div>`}</div></section>
        <section class="panel inspection-quality-panel"><div class="panel-heading"><div><span>数据完整性</span><small>采集数据检查简报</small></div><span class="status-chip ok">检查</span></div><div class="inspection-quality-grid" data-inspection-quality><div class="inspection-quality-empty">正在计算数据完整性</div></div></section>
      </div>
    </div>
    <section class="panel inspection-timeline-panel"><div class="inspection-timeline-meta"><span><strong data-inspection-frame>第 0 帧</strong> / ${frameCount || "--"}</span><span><strong data-inspection-time>00:00.0</strong> / ${formatDuration(duration)}</span><span>轨迹：${trajectoryStatus(hasTrajectory, hasTrajectory ? "可用" : "缺失")} · 视频：${trajectoryStatus(hasVideo, hasVideo ? "可用" : "缺失")}</span></div><input class="inspection-range" data-inspection-range type="range" min="0" max="${Math.max(frameCount - 1, 0)}" value="0" ${frameCount ? "" : "disabled"} /><div class="inspection-controls"><button class="primary-button" data-inspection-play>${icon("play")}播放</button><span>当前帧变化时，三维视图和视频窗口同步更新。</span></div></section>
  </div>`;
};
