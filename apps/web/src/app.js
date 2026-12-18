import { api, ApiError } from "./api.js";
import { activeJobStatuses, state } from "./state.js";
import {
  accountInitials,
  brandLogo,
  closeModal,
  escapeHtml,
  formatBytes,
  formatDuration,
  icon,
  mergePlainObjects,
  openModal,
  robotwinCameraOptions,
  robotwinTaskLabel,
  roleLabel,
  showToast,
  stationLabel,
  stationStatus,
} from "./ui-helpers.js";
import {
  browserFileSelection,
  listBrowserUploadSessions,
  removeBrowserUploadSession,
  uploadBrowserDataset,
} from "./upload-client.js";
import {
  bindTrajectoryPlayerControls,
  cleanupTrajectoryRuntime,
  startTrajectoryRuntime,
} from "./components/timeline-player.js";
import {
  renderOverviewPage,
  renderStationCards,
  renderStationManagementPage,
} from "./views/fleet.js";
import {
  cleanupCaptureRuntime,
  getCaptureViewer,
  renderCapturePage,
  renderCollectionPage,
  startCaptureRuntime,
  updateCameraTabs,
} from "./views/collection.js";
import {
  pendingUploadProgress,
  renderAssetManagementPage,
  renderTrajectoryPage,
  updateBrowserUploadNotice,
} from "./views/dataset-qc.js";
import {
  bindModelsAuditEvents,
  renderModelsAuditPage,
} from "./views/models-audit.js";
import {
  bindEvalDaggerEvents, cleanupEvalCockpitRuntime, syncEvalCockpitLiveState, canPatchEvalCockpitInPlace,
  renderEvalDaggerPage,
} from "./views/eval-dagger.js";
import {
  renderAccountManagementPage,
  renderCatalogSettingsPage,
} from "./views/governance.js";

const app = document.querySelector("#app");

let refreshTimer;
let agentStatusTimer = null;
let agentStatusRequestId = 0;
let lastRenderedView = null;
let activeBrowserUpload = null;
let browserUploadResumeTarget = null;
let userContextTarget = null;
let userContextMenuBound = false;

const agentStatusCopy = {
  checking: { label: "检测中", detail: "正在检查本机 Agent" },
  online: { label: "Agent 在线", detail: "本机 Agent 可用，正在同步心跳" },
  unregistered: { label: "Agent 在线，待登录绑定", detail: "登录后将自动创建或匹配当前工位" },
  offline: { label: "Agent 离线", detail: "请检查 Agent 进程和网络连接" },
  unavailable: { label: "无法检测", detail: "未安装、未启动或本地接口不可访问" },
};

const agentStatusTime = (value) => {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
};

const renderAgentStatus = () => {
  const status = state.agentStatus.status in agentStatusCopy ? state.agentStatus.status : "unavailable";
  const copy = agentStatusCopy[status];
  const checkedAt = agentStatusTime(state.agentStatus.checkedAt);
  return `<div class="agent-status ${status}" data-agent-status role="status" aria-live="polite"><span class="agent-status-dot"></span><div class="agent-status-copy"><strong data-agent-label>${copy.label}</strong><small data-agent-detail>${copy.detail}${state.agentStatus.stationId ? ` · ${escapeHtml(state.agentStatus.stationId)}` : ""}${checkedAt ? ` · ${checkedAt}` : ""}</small></div></div>`;
};

const updateAgentStatusDom = () => {
  const container = document.querySelector("[data-agent-status]");
  if (!container) return;
  container.outerHTML = renderAgentStatus();
};

const syncPendingBrowserUploads = () => {
  state.pendingUploads = listBrowserUploadSessions(state.currentUser?.username || null);
};

const applySession = (session) => {
  state.currentUser = session.user;
  state.currentSession = session.session || null;
  state.boundStationId = session.user.currentStationId || "";
  if (session.user.role === "operator") {
    state.selectedStationId = state.boundStationId;
    if (state.selectedStationId) sessionStorage.setItem("htstation.station", state.selectedStationId);
    else sessionStorage.removeItem("htstation.station");
  } else if (state.boundStationId) {
    state.selectedStationId = state.boundStationId;
    sessionStorage.setItem("htstation.station", state.selectedStationId);
  }
  syncPendingBrowserUploads();
};

let pendingBinding = null;
let lastBindingAttempt = 0;

const bindLocalAgentToSession = () => {
  const sessionId = state.currentSession?.sessionId;
  if (!sessionId || !["admin", "operator"].includes(state.currentUser?.role)) return Promise.resolve(null);
  if (pendingBinding?.sessionId === sessionId) return pendingBinding.promise;
  lastBindingAttempt = Date.now();
  const promise = bindStation(sessionId).finally(() => {
    if (pendingBinding?.promise === promise) pendingBinding = null;
  });
  pendingBinding = { sessionId, promise };
  return promise;
};

const bindStation = async (sessionId) => {
  const agentStatus = await api.getLocalAgentStatus().catch(() => null);
  if (!agentStatus || state.currentSession?.sessionId !== sessionId) return null;
  const { challenge } = await api.createStationContextChallenge();
  if (state.currentSession?.sessionId !== sessionId) return null;
  if (agentStatus.status === "unregistered" || !agentStatus.stationId) await api.enrollLocalAgentSession(challenge);
  else await api.bindLocalAgentSession(challenge);
  const updatedSession = await api.getCurrentUser();
  if (state.currentSession?.sessionId !== sessionId || updatedSession.session?.sessionId !== sessionId) return null;
  applySession(updatedSession);
  syncShellChrome();
  if (state.currentView === "eval") syncEvalCockpitLiveState();
  return updatedSession;
};

const checkLocalAgentStatus = async () => {
  const requestId = ++agentStatusRequestId;
  try {
    const data = await api.getLocalAgentStatus();
    if (requestId !== agentStatusRequestId) return;
    state.agentStatus = {
      status: data?.status === "online" ? "online" : data?.status === "unregistered" ? "unregistered" : "offline",
      stationId: data?.stationId || null,
      checkedAt: data?.checkedAt || new Date().toISOString(),
      lastSuccessfulHeartbeatAt: data?.lastSuccessfulHeartbeatAt || null,
    };
  } catch {
    if (requestId !== agentStatusRequestId) return;
    state.agentStatus = {
      status: "unavailable",
      stationId: null,
      checkedAt: new Date().toISOString(),
      lastSuccessfulHeartbeatAt: null,
    };
  }
  updateAgentStatusDom();
};

const stopAgentStatusPolling = () => {
  if (!agentStatusTimer) return;
  window.clearInterval(agentStatusTimer);
  agentStatusTimer = null;
};

const startAgentStatusPolling = () => {
  if (state.currentUser) return;
  if (!agentStatusTimer) {
    void checkLocalAgentStatus();
    agentStatusTimer = window.setInterval(() => void checkLocalAgentStatus(), 5000);
  }
};

const setBrowserUploadProgress = (progress) => {
  state.assetUploadProgress = progress;
  if (progress?.clientKey && activeBrowserUpload) activeBrowserUpload.clientKey = progress.clientKey;
  syncPendingBrowserUploads();
  updateBrowserUploadNotice();
};

const runBrowserUpload = async (selection, session = null) => {
  state.assetUploading = true;
  state.assetUploadProgress = pendingUploadProgress(session || {
    clientKey: null,
    name: selection.rootName,
    manifest: { files: selection.files.map(({ path, sizeBytes }) => ({ path, sizeBytes })) },
    files: {},
    status: "uploading",
  });
  const controller = new AbortController();
  activeBrowserUpload = { selection, session, clientKey: session?.clientKey || null, controller };
  let keepSelectionForResume = false;
  renderAndBind();
  try {
    const result = await uploadBrowserDataset({
      api,
      selection,
      session,
      stationId: state.selectedStationId || state.boundStationId || "",
      ownerUsername: state.currentUser?.username || null,
      name: session?.name || selection.rootName,
      onProgress: setBrowserUploadProgress,
      signal: controller.signal,
    });
    state.assetDetailId = result.dataset.id;
    state.assetFiles = result.dataset.manifest?.files || [];
    state.assetUploadProgress = { ...state.assetUploadProgress, status: "completed", percent: 100 };
    await refreshData({ silent: true });
    showToast("数据集上传、校验并登记成功");
    activeBrowserUpload = null;
  } catch (error) {
    keepSelectionForResume = error.code === "UPLOAD_PAUSED";
    const failedSession = error.uploadSession;
    if (failedSession) {
      activeBrowserUpload.clientKey = failedSession.clientKey;
      state.assetUploadProgress = pendingUploadProgress(failedSession);
    } else if (session) {
      state.assetUploadProgress = {
        ...pendingUploadProgress(session),
        status: "failed",
        lastError: { code: error.code || "UPLOAD_FAILED", message: error.message, retryable: false },
      };
    } else {
      state.assetUploadProgress = null;
    }
    if (error.code !== "UPLOAD_PAUSED") showToast(error.retryable === true || failedSession?.lastError?.retryable
      ? "网络中断，上传已暂停；可以直接点击重试"
      : `数据集上传失败：${error.message}`);
  } finally {
    state.assetUploading = false;
    if (activeBrowserUpload?.controller === controller && !keepSelectionForResume) activeBrowserUpload = null;
    syncPendingBrowserUploads();
    renderAndBind();
  }
};

const syncShellChrome = () => {
  const selectedStation = state.stations.find((station) => station.id === state.selectedStationId);
  const onlineStations = state.stations.filter((station) => stationStatus(station) !== "offline").length;
  const setText = (selector, value) => {
    const node = document.querySelector(selector);
    if (node && node.textContent !== value) node.textContent = value;
  };
  setText(".network-state span", state.apiOnline ? "服务端在线" : "服务端未连接");
  setText(".sidebar-foot strong", state.apiOnline ? "服务端同步正常" : "服务端未连接");
  setText(".sidebar-foot small", `${state.stations.length} 个工位 · ${onlineStations} 个在线`);
  setText("#station-switch span", selectedStation ? `${selectedStation.name} · ${selectedStation.id}` : "未绑定工位");
};

const renderApp = () => {
  const selectedStation = state.stations.find((station) => station.id === state.selectedStationId);
  const onlineStations = state.stations.filter((station) => stationStatus(station) !== "offline").length;
  const canSelectStation = state.currentUser?.role === "admin";
  const robotwinTasks = state.catalog.collection?.tasks || [];
  const firstRobotwinTask = robotwinTasks[0] || { taskName: "", configs: [] };
  const readyCameras = (selectedStation?.hardwareDevices || []).filter((device) => device.kind === "camera" && device.ready);
  const currentViewLabel = {
    overview: "工位与总览",
    stations: "工位管理",
    collection: "数据采集",
    capture: "实机采集中",
    datasets: "数据资产与质检",
    trajectory: "多视角轨迹回放",
    models: "模型资产与权重审计",
    eval: "评测与 DAgger",
    catalog: "采集配置",
    accounts: "系统治理",
  }[state.currentView] || "工作区";
  const currentViewGroup = ["stations", "catalog", "accounts"].includes(state.currentView)
    ? "运维与治理"
    : state.currentView === "trajectory"
      ? "轨迹回放"
      : state.currentView === "datasets"
        ? "数据资产与质检"
        : state.currentView === "models"
          ? "模型与审计"
          : state.currentView === "eval"
            ? "评测与 DAgger"
            : ["collection", "capture"].includes(state.currentView)
              ? "数据采集"
              : "工位与总览";
  const cameraRoleLabels = { left_wrist: "左腕", right_wrist: "右腕", wrist: "腕部", top: "顶部" };
  const defaultCameraRoles = readyCameras.length >= 3
    ? ["left_wrist", "right_wrist", "top"]
    : readyCameras.length === 2 && readyCameras.filter((camera) => /D405/i.test(camera.model || "")).length === 1 && readyCameras.some((camera) => /D435|D455/i.test(camera.model || ""))
      ? ["wrist", "top"]
      : readyCameras.length === 2
        ? ["left_wrist", "right_wrist"]
        : readyCameras.length === 1 && /D435|D455/i.test(readyCameras[0].model || "")
          ? ["top"]
          : ["wrist"];
  const cameraViewOptions = ["left_wrist", "right_wrist", "wrist", "top"];
  const cameraRoleRows = readyCameras.map((camera, index) => {
    const defaultRole = defaultCameraRoles[index] || "wrist";
    return `<div class="form-row camera-mapping-row"><label><span>视角</span><select name="cameraView_${index}"><option value="">不启用</option>${cameraViewOptions.map((role) => `<option value="${role}" ${defaultRole === role ? "selected" : ""}>${cameraRoleLabels[role]}</option>`).join("")}</select></label><label><span>对应相机</span><select name="cameraDevice_${index}"><option value="">不启用</option>${readyCameras.map((item) => `<option value="${escapeHtml(item.serialNumber || item.id)}" ${camera.id === item.id ? "selected" : ""}>${escapeHtml(item.model || "相机")} · ${escapeHtml(item.serialNumber || item.id)}</option>`).join("")}</select></label></div>`;
  }).join("");

  app.innerHTML = `
    <div class="app-shell">
      <aside class="sidebar" aria-label="主导航">
        <a class="brand" href="#overview" aria-label="HTStation 总览">${brandLogo()}<span><strong>HT</strong>Station</span></a>
        <div class="scope-label">运营工作台</div>
        <nav>
          <a class="${state.currentView === "overview" ? "active" : ""}" href="#overview">${icon("grid")}<span>工位与总览</span></a>
          <a class="${["collection", "capture"].includes(state.currentView) ? "active" : ""}" href="#collection">${icon("radio")}<span>数据采集</span></a>
          <a class="${state.currentView === "datasets" ? "active" : ""}" href="#datasets">${icon("database")}<span>数据资产与质检</span></a>
          <a class="${state.currentView === "trajectory" ? "active" : ""}" href="#trajectory">${icon("play")}<span>轨迹回放</span></a>
          <a class="${state.currentView === "models" ? "active" : ""}" href="#models">${icon("flask")}<span>模型与审计</span></a>
          <a class="${state.currentView === "eval" ? "active" : ""}" href="#eval">${icon("activity")}<span>评测与 DAgger</span></a>
        </nav>
        <div class="scope-label secondary">运维与治理</div>
        <nav>
          <a class="${state.currentView === "stations" ? "active" : ""}" href="#stations">${icon("monitor")}<span>工位管理</span></a>
          ${state.currentUser?.role === "admin" ? `<a class="${state.currentView === "catalog" ? "active" : ""}" href="#catalog">${icon("layers")}<span>采集配置</span></a>` : ""}
          ${state.currentUser?.role === "admin" ? `<a class="${state.currentView === "accounts" ? "active" : ""}" href="#accounts">${icon("user")}<span>系统治理</span></a>` : ""}
        </nav>
        <div class="sidebar-foot"><span class="agent-dot"></span><span><strong></strong><small></small></span></div>
      </aside>
      <main class="workspace">
        <header class="toolbar">
          <div class="toolbar-context"><span>${currentViewGroup}</span>${icon("chevron")}<strong>${currentViewLabel}</strong></div>
          <div class="top-actions">
            <span class="network-state">${icon("wifi")}<span></span></span>
            <button class="station-switch ${canSelectStation ? "" : "locked"}" id="station-switch" ${canSelectStation ? "" : "disabled title=\"普通操作员使用绑定工位\""}>${icon("monitor")}<span></span>${canSelectStation ? icon("chevron") : icon("archive")}</button>
            <button class="avatar" id="account-button" title="${state.currentUser ? `${escapeHtml(state.currentUser.displayName)} · 退出登录` : "账户"}">${escapeHtml(accountInitials(state.currentUser))}</button>
          </div>
        </header>

        <section class="page page-${state.currentView}" id="page-content"></section>
      </main>
    </div>

    <div class="auth-screen ${state.currentUser ? "hidden" : ""}" id="auth-screen">
      <div class="auth-visual">
        <figure class="auth-product">
          <img src="/assets/panthera-arm-cutout.png" alt="Panthera 六轴机械臂" />
        </figure>
        <div class="auth-copy"><span class="eyebrow">EMBODIED DATA OPERATIONS</span><h1>让每一次采集<br />都有迹可循</h1><p>连接仿真与真实工位，统一数据质检、模型审计与 DAgger 评测闭环。</p><div class="auth-features"><span>${icon("radio")}多源采集运营</span><span>${icon("layers")}双层数据质检</span><span>${icon("monitor")}评测与 DAgger</span></div></div>
      </div>
      <div class="auth-panel">
        <div class="login-card">
          <div class="brand login-brand">${brandLogo()}<span><strong>HT</strong>Station</span></div>
          <div class="auth-tabs" role="tablist" aria-label="账户操作"><button type="button" class="${state.authMode === "login" ? "active" : ""}" data-auth-mode="login">登录</button><button type="button" class="${state.authMode === "register" ? "active" : ""}" data-auth-mode="register">注册账户</button></div>
          <form id="login-form" class="${state.authMode === "login" ? "" : "hidden"}">
            <span class="eyebrow">INTERNAL ACCESS</span><h2>登录采集平台</h2><p>使用个人账户登录，任务将记录实际操作人。</p>
            <label><span>账户</span><div class="login-input">${icon("user")}<input name="username" autocomplete="username" required /></div></label>
            <label><span>密码</span><div class="login-input">${icon("archive")}<input name="password" type="password" autocomplete="current-password" required /></div></label>
            <button class="primary-button login-button" type="submit">登录并选择工位${icon("chevron")}</button>
            ${renderAgentStatus()}
            <div class="login-note"><i></i>${state.apiOnline ? "身份服务已连接" : "等待身份服务连接"}</div>
          </form>
          <form id="register-form" class="${state.authMode === "register" ? "" : "hidden"}">
            <span class="eyebrow">REQUEST ACCESS</span><h2>注册账户</h2><p>提交后由管理员审核，审核通过后即可登录。</p>
            <label><span>用户名</span><div class="login-input">${icon("user")}<input name="username" autocomplete="username" minlength="3" maxlength="32" required /></div></label>
            <label><span>显示名称</span><div class="login-input">${icon("user")}<input name="displayName" maxlength="64" required /></div></label>
            <label><span>密码</span><div class="login-input">${icon("archive")}<input name="password" type="password" autocomplete="new-password" minlength="8" required /></div></label>
            <label><span>确认密码</span><div class="login-input">${icon("archive")}<input name="confirmPassword" type="password" autocomplete="new-password" minlength="8" required /></div></label>
            <label><span>工号（可选）</span><div class="login-input">${icon("layers")}<input name="employeeId" maxlength="64" /></div></label>
            <button class="primary-button login-button" type="submit">提交注册申请${icon("chevron")}</button>
            <div class="registration-feedback hidden" id="registration-feedback" role="alert"></div>
            ${state.registrationResult ? `<div class="login-note registration-success"><i></i>申请已提交：${escapeHtml(state.registrationResult.requestId)}，审核通过后可登录。</div>` : ""}
          </form>
        </div>
      </div>
    </div>

    <div class="modal-backdrop hidden" id="station-modal" role="dialog" aria-modal="true" aria-label="选择工位">
      <section class="modal station-modal">
        <header><div><span class="eyebrow">WORKSTATION ACCESS</span><h2>选择当前工位</h2><p>绑定本次操作工位，任务状态将同步给局域网内其他用户。</p></div><button class="modal-close" data-close="station-modal">${icon("x")}</button></header>
        <div class="station-grid">${renderStationCards()}</div>
        <footer><span>${icon("wifi")}已发现 ${state.stations.length} 个工位，其中 ${onlineStations} 个在线</span><button class="secondary-button" data-close="station-modal">暂不选择</button></footer>
      </section>
    </div>

    <div class="modal-backdrop hidden" id="task-modal" role="dialog" aria-modal="true" aria-label="新建采集任务">
      <section class="modal task-modal">
        <header><div><span class="eyebrow">NEW COLLECTION</span><h2>新建仿真采集任务</h2><p>配置 RoboTwin 预设与采集数量，Agent 可在目标工位启动真实采集。</p></div><button class="modal-close" data-close="task-modal">${icon("x")}</button></header>
        <form id="task-form">
          <label><span>任务名称</span><input name="name" placeholder="填写本次采集任务名称" required /></label>
          <label><span>执行工位</span><select name="station" ${canSelectStation ? "" : "disabled"}>${state.stations.filter((station) => canSelectStation || station.id === state.boundStationId).map((station) => `<option value="${station.id}" ${state.selectedStationId === station.id ? "selected" : ""}>${station.name} · ${station.id} · ${stationLabel(stationStatus(station))}</option>`).join("")}</select>${canSelectStation ? "" : `<input type="hidden" name="station" value="${escapeHtml(state.boundStationId)}" />`}<small class="field-note">${canSelectStation ? "选择在线的仿真工位执行 RoboTwin 采集" : `当前账户绑定：${escapeHtml(state.boundStationId || "未绑定")}`}</small></label>
          <label><span>仿真场景</span><input data-robotwin-task-search placeholder="搜索场景名称或任务关键词" autocomplete="off" /><select name="scene" data-robotwin-scene>${robotwinTasks.map((task) => `<option value="${escapeHtml(task.taskName)}">${escapeHtml(robotwinTaskLabel(task))}</option>`).join("")}</select><small class="field-note">共 ${robotwinTasks.length} 个场景；输入关键词可快速筛选。</small></label>
          <label><span>任务配置</span><select name="taskConfig" data-robotwin-task-config>${(firstRobotwinTask.configs || []).map((config) => `<option value="${escapeHtml(config)}">${escapeHtml(config)}</option>`).join("")}</select></label>
          <div class="form-row"><label><span>目标轨迹数</span><input name="target" type="number" min="1" max="1000" value="50" /></label><label><span>GPU 编号</span><input name="gpuId" type="number" min="0" max="15" value="0" /></label></div>
          <div class="form-row"><label><span>渲染频率</span><input name="renderFreq" type="number" min="0" max="1000" value="0" /><small class="field-note">0 表示按 RoboTwin 默认策略。</small></label><label><span>保存频率</span><input name="saveFreq" type="number" min="1" max="10000" value="15" /></label></div>
          <div class="form-row"><label><span>清理缓存频率</span><input name="clearCacheFreq" type="number" min="0" max="10000" value="1" /></label><label><span>语言数量</span><input name="languageNum" type="number" min="1" max="1000" value="1" /></label></div>
          <label class="safety-confirm"><input name="useSeed" type="checkbox" /><span>启用固定种子流程（use_seed）</span></label>
          <details class="task-section" open><summary><span>领域随机化</span><small>背景、桌面、灯光和相机扰动</small></summary><div class="task-section-body">
            <div class="form-row"><label class="safety-confirm"><input name="randomBackground" type="checkbox" checked /><span>随机背景</span></label><label class="safety-confirm"><input name="clutteredTable" type="checkbox" checked /><span>桌面杂物</span></label></div>
            <div class="form-row"><label><span>干净背景比例</span><input name="cleanBackgroundRate" type="number" min="0" max="1" step="0.05" value="0.6" /></label><label><span>随机头部相机距离</span><input name="randomHeadCameraDis" type="number" min="0" max="10" step="0.01" value="0" /></label></div>
            <div class="form-row"><label><span>随机桌面高度</span><input name="randomTableHeight" type="number" min="0" max="1" step="0.01" value="0" /></label><label><span>疯狂灯光比例</span><input name="crazyRandomLightRate" type="number" min="0" max="1" step="0.05" value="0" /></label></div>
            <label class="safety-confirm"><input name="randomLight" type="checkbox" checked /><span>随机灯光</span></label>
          </div></details>
          <details class="task-section"><summary><span>相机与数据字段</span><small>视频、RGB、深度、点云和状态记录</small></summary><div class="task-section-body">
            <div class="form-row"><label><span>头部相机</span><select name="headCameraType">${robotwinCameraOptions.map((camera) => `<option value="${camera}" ${camera === "D435" ? "selected" : ""}>${camera}</option>`).join("")}</select></label><label><span>腕部相机</span><select name="wristCameraType">${robotwinCameraOptions.map((camera) => `<option value="${camera}" ${camera === "D405" ? "selected" : ""}>${camera}</option>`).join("")}</select></label></div>
            <div class="form-row"><label class="safety-confirm"><input name="collectHeadCamera" type="checkbox" checked /><span>采集头部视频</span></label><label class="safety-confirm"><input name="collectWristCamera" type="checkbox" checked /><span>采集腕部视频</span></label></div>
            <div class="form-row"><label class="safety-confirm"><input name="rgb" type="checkbox" checked /><span>RGB</span></label><label class="safety-confirm"><input name="depth" type="checkbox" /><span>深度</span></label></div>
            <div class="form-row"><label class="safety-confirm"><input name="thirdView" type="checkbox" /><span>第三视角</span></label><label class="safety-confirm"><input name="pointcloud" type="checkbox" /><span>点云</span></label></div>
            <div class="form-row"><label class="safety-confirm"><input name="observer" type="checkbox" /><span>观察者数据</span></label><label class="safety-confirm"><input name="endpose" type="checkbox" checked /><span>末端位姿</span></label></div>
            <div class="form-row"><label class="safety-confirm"><input name="qpos" type="checkbox" checked /><span>关节位置</span></label><label><span>点云下采样数</span><input name="pcdDownSampleNum" type="number" min="1" max="1000000" value="1024" /></label></div>
            <div class="form-row"><label class="safety-confirm"><input name="meshSegmentation" type="checkbox" /><span>网格分割</span></label><label class="safety-confirm"><input name="actorSegmentation" type="checkbox" /><span>Actor 分割</span></label></div>
            <div class="form-row"><label class="safety-confirm"><input name="pcdCrop" type="checkbox" checked /><span>裁剪点云</span></label><label class="safety-confirm"><input name="evalVideoLog" type="checkbox" checked /><span>保留评估视频日志</span></label></div>
            <label class="safety-confirm"><input name="physicsValidation" type="checkbox" /><span>启用物理校验（physics_validation）</span></label>
          </div></details>
          <details class="task-section"><summary><span>高级 JSON 覆盖</span><small>覆盖尚未结构化的 RoboTwin 参数</small></summary><div class="task-section-body"><label><textarea name="advancedOverrides" rows="5" placeholder='{"domain_randomization":{"random_light":false}}'></textarea><small class="field-note">填写 JSON 对象；同名字段会覆盖上面的常用参数。</small></label></div></details>
          <label><span>备注</span><textarea name="note" rows="3" placeholder="记录本次采集参数或目的"></textarea></label>
          <div class="form-note">${icon("activity")}提交后将由所选工位的 Agent 领取并启动 RoboTwin 任务。</div>
          <footer><button type="button" class="secondary-button" data-close="task-modal">取消</button><button type="submit" class="primary-button">${icon("play")}启动仿真采集</button></footer>
        </form>
      </section>
    </div>

    <div class="modal-backdrop hidden" id="lerobot-task-modal" role="dialog" aria-modal="true" aria-label="新建单臂手动示教任务">
      <section class="modal task-modal">
        <header><div><span class="eyebrow">LEROBOT COLLECTION</span><h2>新建单臂手动示教</h2><p>连接 Panthera Follower 和采集相机，进入等待开始状态。</p></div><button class="modal-close" data-close="lerobot-task-modal">${icon("x")}</button></header>
        <form id="lerobot-task-form">
          <label><span>任务名称</span><input name="name" placeholder="例如：抓取香蕉手动示教" required /></label>
          <label><span>任务描述</span><input name="singleTask" placeholder="例如：抓取香蕉并放到盘中" required /></label>
          <label><span>执行工位</span><select name="station" disabled>${state.stations.filter((station) => station.id === state.boundStationId).map((station) => `<option value="${escapeHtml(station.id)}">${escapeHtml(station.name)} · ${escapeHtml(station.id)}</option>`).join("")}</select><input type="hidden" name="station" value="${escapeHtml(state.boundStationId)}" /><small class="field-note">真实机械臂任务只能在当前浏览器绑定的本机工位执行。</small></label>
          <div class="form-row"><label><span>目标 Episode</span><input name="episodeCount" type="number" min="1" max="1000" value="20" required /></label><label><span>采集 FPS</span><input name="fps" type="number" min="1" max="60" value="30" required /></label></div>
          <div class="form-row"><label><span>单条最长时长</span><input name="episodeTimeS" type="number" min="1" max="600" value="30" required /><small class="field-note">手动结束为主，超时自动保存。</small></label><label><span>复位等待</span><input name="resetTimeS" type="number" min="0" max="600" value="10" required /></label></div>
          <details class="task-section" open><summary><span>采集相机</span><small>自动推荐，启动前可调整视角</small></summary><div class="task-section-body">${cameraRoleRows || `<div class="form-note">当前没有完成首帧验证的相机，请先在工位管理中刷新硬件。</div>`}<small class="field-note">LeRobot 使用这里的序列号和稳定视角名称记录视频；未选择的相机不会主动加入本次任务。</small></div></details>
          <div class="form-note">${icon("activity")}任务启动会按照 LeRobot Panthera 接口连接 ${state.lerobotMode === "teleoperation" ? "Leader 和 Follower，并进入主从摇操" : "Follower 并进入手动示教"}。请先清空机械臂工作空间并确认急停可用。</div>
          <label class="safety-confirm"><input name="safetyConfirmed" type="checkbox" required /><span>我已确认机械臂工作空间安全，可以执行自动初始位和退出归零动作。</span></label>
          <footer><button type="button" class="secondary-button" data-close="lerobot-task-modal">取消</button><button type="submit" class="primary-button">${icon("play")}连接设备并进入采集</button></footer>
        </form>
      </section>
    </div>

    <div class="modal-backdrop hidden" id="conversion-modal" role="dialog" aria-modal="true" aria-label="HDF5 转 LeRobot v2.1">
      <section class="modal task-modal">
        <header><div><span class="eyebrow">DATASET CONVERSION</span><h2>转换为 LeRobot v2.1</h2><p id="conversion-subtitle">将 RoboTwin HDF5 转换为标准 LeRobot v2.1 数据集，源数据保持只读不变。</p></div><button class="modal-close" data-close="conversion-modal">${icon("x")}</button></header>
        <form id="conversion-form">
          <label><span>目标训练格式 / 策略校验</span><select name="strategy">${(state.lerobotPolicies?.length ? state.lerobotPolicies : [{ id: "lerobot_v21", label: "LeRobot v2.1" }]).map((policy) => `<option value="${escapeHtml(policy.id)}">${escapeHtml(policy.label)}${policy.description ? ` · ${escapeHtml(policy.description)}` : ""}</option>`).join("")}</select></label>
          <div class="form-row">
            <label><span>图像存储方式</span><select name="storageMode"><option value="video" selected>MP4 视频（标准 LeRobot v2.1，体积小且支持回放）</option><option value="image">Parquet 内嵌图像（免解码，适合 OpenPi / FluxVLA）</option></select></label>
            <label><span>相机键命名方案</span><select name="cameraProfile"><option value="lerobot" selected>LeRobot 标准（top / wrist / left_wrist / right_wrist）</option><option value="openpi">OpenPi / ALOHA（cam_high / cam_wrist / cam_left_wrist）</option></select></label>
          </div>
          <label><span>帧率 FPS</span><input name="fps" type="number" min="1" max="240" placeholder="自动从仿真视频探测（如 30）" /><small class="field-note">留空则自动探测源视频帧率；若探测失败可手动填写整数 FPS。</small></label>
          <div id="conversion-real-options" class="conversion-real-options hidden">
            <label class="qc-exclude-toggle"><input name="trimIdle" type="checkbox" value="1" /><span>裁剪首尾静止等待死区（同步裁剪视频与状态，首尾自动保留 5 帧缓冲）</span></label>
            <label><span>覆盖任务指令文本（可选）</span><input name="taskOverride" type="text" maxlength="512" placeholder="留空保留原任务指令；可在此修正 '1' / 'test' 等占位词" /></label>
          </div>
          <div class="conversion-preflight" id="conversion-preflight">正在检查数据集字段与帧率...</div>
          <footer><button type="button" class="secondary-button" data-close="conversion-modal">取消</button><button type="submit" class="primary-button" id="conversion-submit" disabled>${icon("layers")}开始转换</button></footer>
        </form>
      </section>
    </div>

    <div class="modal-backdrop hidden" id="preview-modal" role="dialog" aria-modal="true" aria-label="轨迹预览">
      <section class="modal preview-modal"><header><div><span class="eyebrow">TRAJECTORY PREVIEW</span><h2>轨迹预览</h2><p id="preview-subtitle">尚未选择轨迹</p></div><button class="modal-close" data-close="preview-modal">${icon("x")}</button></header><div class="preview-stage"><div class="sim-grid"></div><div class="sim-object object-a"></div><div class="sim-object object-b"></div><div class="robot-arm arm-left"><i></i><b></b></div><div class="robot-arm arm-right"><i></i><b></b></div><span class="camera-label">SAPIEN VIEWER</span><button class="preview-play">${icon("play")}</button><div class="timeline"><i></i></div></div><div class="preview-meta"><span><small>数据帧</small><strong class="preview-frames">--</strong></span><span><small>轨迹时长</small><strong class="preview-duration">--</strong></span><span><small>数据大小</small><strong class="preview-size">--</strong></span><span><small>质量状态</small><strong class="preview-quality">--</strong></span></div></section>
    </div>

    <div class="modal-backdrop hidden" id="account-modal" role="dialog" aria-modal="true" aria-label="个人信息">
      <section class="modal account-modal">
        <header><div><span class="eyebrow">PERSONAL PROFILE</span><h2>个人信息</h2><p>当前登录账户和权限信息。</p></div><button class="modal-close" data-close="account-modal">${icon("x")}</button></header>
        <div class="account-profile">
          <div class="account-profile-head"><span class="account-profile-avatar">${escapeHtml(accountInitials(state.currentUser))}</span><div><h3>${escapeHtml(state.currentUser?.displayName || "未登录")}</h3><p>${escapeHtml(state.currentUser?.username || "--")}</p></div><span class="status-pill ${state.currentUser?.status || "active"}"><i></i>${state.currentUser?.status === "disabled" ? "已停用" : "正常"}</span></div>
          <div class="account-profile-grid"><div><small>用户 ID</small><strong>${escapeHtml(state.currentUser?.id || "--")}</strong></div><div><small>身份</small><strong>${escapeHtml(roleLabel(state.currentUser?.role))}</strong></div><div><small>用户名</small><strong>${escapeHtml(state.currentUser?.username || "--")}</strong></div><div><small>当前会话工位</small><strong>${escapeHtml(state.currentUser?.currentStationId || "未匹配工位")}</strong></div></div>
        </div>
        <footer><span>${icon("user")}账户权限由管理员统一维护</span><button class="danger-button" id="logout-button">${icon("logout")}退出登录</button></footer>
      </section>
    </div>

    <div class="context-menu user-context-menu hidden" id="user-context-menu" role="menu"><button type="button" data-set-user-role="admin">${icon("user")}设为管理员</button><button type="button" data-set-user-role="operator">${icon("monitor")}设为操作员</button><button type="button" data-set-user-role="viewer">${icon("archive")}设为查看者</button><hr /><button type="button" class="context-danger" data-delete-user>${icon("x")}删除用户</button></div>
    <div class="toast-region" aria-live="polite"></div>
  `;
};

const logoutCurrentUser = async () => {
  try {
    await api.logout();
  } catch {
    // 服务端不可用时也清理本地界面，避免继续显示已登录状态。
  }
  state.currentUser = null;
  state.boundStationId = "";
  state.selectedStationId = "";
  state.registrationRequests = [];
  state.users = [];
  state.sessions = [];
  state.currentSession = null;
  state.pendingUploads = [];
  state.assetUploadProgress = null;
  sessionStorage.removeItem("htstation.auth");
  sessionStorage.removeItem("htstation.user");
  sessionStorage.removeItem("htstation.station");
  renderAndBind();
};

const hideUserContextMenu = () => {
  document.querySelector("#user-context-menu")?.classList.add("hidden");
  userContextTarget = null;
};

const bindUserContextMenu = () => {
  if (userContextMenuBound) return;
  userContextMenuBound = true;
  document.addEventListener("contextmenu", (event) => {
    const row = event.target.closest?.("[data-user-manage-id]");
    if (!row || state.currentUser?.role !== "admin") return;
    event.preventDefault();
    const menu = document.querySelector("#user-context-menu");
    if (!menu) return;
    userContextTarget = { id: row.dataset.userManageId, role: row.dataset.userRole };
    menu.querySelectorAll("[data-set-user-role]").forEach((button) => {
      button.disabled = button.dataset.setUserRole === userContextTarget.role || userContextTarget.id === state.currentUser.id;
    });
    const deleteButton = menu.querySelector("[data-delete-user]");
    if (deleteButton) deleteButton.disabled = userContextTarget.id === state.currentUser.id;
    menu.classList.remove("hidden");
    menu.style.left = `${Math.min(event.clientX, window.innerWidth - 210)}px`;
    menu.style.top = `${Math.min(event.clientY, window.innerHeight - 190)}px`;
  });
  document.addEventListener("click", (event) => {
    if (event.target.closest?.("#user-context-menu")) return;
    hideUserContextMenu();
  });
  document.addEventListener("scroll", hideUserContextMenu, true);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") hideUserContextMenu();
  });
  document.addEventListener("click", async (event) => {
    const roleButton = event.target.closest?.("[data-set-user-role]");
    const deleteButton = event.target.closest?.("[data-delete-user]");
    if ((!roleButton && !deleteButton) || !userContextTarget) return;
    const target = userContextTarget;
    hideUserContextMenu();
    try {
      if (roleButton) {
        const role = roleButton.dataset.setUserRole;
        await api.updateUserRole(target.id, { role });
        showToast(`用户身份已修改为${roleLabel(role)}`);
      } else {
        if (!window.confirm("确认删除该用户？其会话和未完成注册申请也会被删除。")) return;
        await api.deleteUser(target.id);
        showToast("用户已删除");
      }
      await refreshData({ silent: true });
    } catch (error) {
      showToast(`用户操作失败：${error.message}`);
    }
  });
};

const applyCurrentView = () => {
  const page = document.querySelector("#page-content");
  if (!page) return;
  if (state.currentView === "overview") page.innerHTML = renderOverviewPage();
  if (state.currentView === "stations") page.innerHTML = renderStationManagementPage();
  if (state.currentView === "collection") page.innerHTML = renderCollectionPage();
  if (state.currentView === "capture") page.innerHTML = renderCapturePage();
  if (state.currentView === "datasets") page.innerHTML = renderAssetManagementPage();
  if (state.currentView === "trajectory") page.innerHTML = renderTrajectoryPage();
  if (state.currentView === "models") page.innerHTML = renderModelsAuditPage();
  if (state.currentView === "eval") page.innerHTML = renderEvalDaggerPage();
  if (state.currentView === "catalog") page.innerHTML = renderCatalogSettingsPage();
  if (state.currentView === "accounts") page.innerHTML = renderAccountManagementPage();
};

const scrollableSelectors = [
  ".workspace",
  ".page",
  ".asset-list-panel",
  ".asset-list",
  ".asset-detail-panel",
  ".asset-detail-body",
  ".station-directory-panel",
  ".station-directory",
  ".station-detail-panel",
  ".station-detail-body",
  ".trajectory-picker-scroll",
];

const captureScrollPositions = () => ({
  windowX: window.scrollX || 0,
  windowY: window.scrollY || 0,
  elements: scrollableSelectors.map((selector) => {
    const el = document.querySelector(selector);
    return el ? [selector, el.scrollTop, el.scrollLeft] : null;
  }).filter(Boolean),
});

const restoreScrollPositions = (snapshot) => {
  if (!snapshot) return;
  for (const [selector, top, left] of snapshot.elements || []) {
    const el = document.querySelector(selector);
    if (el) {
      el.scrollTop = top;
      el.scrollLeft = left;
    }
  }
  if (snapshot.windowX || snapshot.windowY) {
    window.scrollTo(snapshot.windowX, snapshot.windowY);
  }
};

const renderAndBind = () => {
  const viewChanged = lastRenderedView !== null && lastRenderedView !== state.currentView;
  const savedScroll = !viewChanged ? captureScrollPositions() : null;
  cleanupCaptureRuntime();
  cleanupTrajectoryRuntime();
  cleanupEvalCockpitRuntime();
  if (state.currentView !== "eval") {
    document.querySelectorAll("body > #rollout-sync-player-modal").forEach((el) => el.remove());
  }
  const renderView = () => {
    renderApp();
    syncShellChrome();
    applyCurrentView();
    if (viewChanged && typeof document.startViewTransition !== "function") {
      document.querySelector("#page-content")?.classList.add("page-view-enter");
    }
    bindInteractions();
    if (savedScroll) restoreScrollPositions(savedScroll);
    if (state.currentView === "capture") void startCaptureRuntime();
    if (state.currentView === "trajectory") void startTrajectoryRuntime();
  };
  if (viewChanged && typeof document.startViewTransition === "function") {
    try {
      document.startViewTransition(renderView);
    } catch {
      renderView();
    }
  } else {
    renderView();
  }
  lastRenderedView = state.currentView;
  if (state.currentUser) stopAgentStatusPolling();
  else startAgentStatusPolling();
};

const isModalOpen = () => Boolean(document.querySelector(".modal-backdrop:not(.hidden), #rollout-sync-player-modal"));
const isUserContextMenuOpen = () => Boolean(document.querySelector("#user-context-menu:not(.hidden)"));
const hasFocusedForm = () => Boolean(document.querySelector("form:focus-within"));
const hasActiveTextSelection = () => {
  const selection = window.getSelection?.();
  return Boolean(selection && !selection.isCollapsed && String(selection).trim());
};

const sameJson = (left, right) => JSON.stringify(left) === JSON.stringify(right);

const refreshData = async ({ silent = false, forceRender = false, autoBind = true } = {}) => {
  if (!state.currentUser) return { ok: false, skipped: "unauthenticated" };
  if (isModalOpen()) return { ok: false, skipped: "modal" };
  try {
    const previousCaptureJob = state.jobs.find((job) => job.id === state.captureJobId) || null;
    const [stations, jobs, datasets, episodes, catalog, lerobotPolicies, storage, resources, modelAssets, qcReports, modelAudits, evalRuns] = await Promise.all([
      api.getStations(),
      api.getJobs(),
      api.getDatasets(),
      api.getEpisodes({ source: "original" }),
      api.getCatalog(),
      api.getLerobotPolicies(),
      api.getStorage(),
      api.getResources(),
      api.getModels(state.currentView === "eval" ? { deploymentDefaults: "1" } : {}),
      api.getQcReports().catch(() => []),
      api.getModelAudits().catch(() => []),
      api.getEvalRuns().catch(() => []),
    ]);
    const systemRelevant = state.currentView === "overview";
    const stationHeartbeatRelevant = ["overview", "stations"].includes(state.currentView);
    const stripVolatileTs = (obj) => (obj ? { ...obj, checkedAt: undefined } : obj);
    const normalizeStationsForView = (list) => (stationHeartbeatRelevant
      ? list
      : (list || []).map((item) => ({ ...item, lastSeenAt: undefined, hardwareSummary: stripVolatileTs(item.hardwareSummary) })));
    let dataChanged = !sameJson(normalizeStationsForView(state.stations), normalizeStationsForView(stations))
      || !sameJson(state.jobs, jobs)
      || !sameJson(state.datasets, datasets)
      || !sameJson(state.episodes, episodes)
      || !sameJson(state.catalog, catalog)
      || !sameJson(state.lerobotPolicies, lerobotPolicies)
      || !sameJson(state.modelAssets, modelAssets)
      || !sameJson(state.qcReports, qcReports)
      || !sameJson(state.modelAudits, modelAudits)
      || !sameJson(state.evalRuns, evalRuns)
      || (systemRelevant && !sameJson(
        { storage: stripVolatileTs(state.system.storage), resources: stripVolatileTs(state.system.resources) },
        { storage: stripVolatileTs(storage), resources: stripVolatileTs(resources) },
      ));
    state.stations = stations;
    state.jobs = jobs;
    state.datasets = datasets;
    state.episodes = episodes;
    state.qcReports = qcReports;
    state.modelAudits = modelAudits;
    state.evalRuns = evalRuns;
    if (state.currentView === "datasets") {
      const previousAssetPageData = state.assetPageData;
      const pageData = await api.getDatasets({
        q: state.assetSearch.trim(),
        status: state.assetFilter === "all" ? "" : state.assetFilter,
        page: state.assetPage,
        pageSize: state.assetPageSize,
      });
      state.assetPageData = Array.isArray(pageData)
        ? { items: pageData, total: pageData.length, page: 1, pageSize: pageData.length || state.assetPageSize }
        : pageData;
      dataChanged = dataChanged || !sameJson(previousAssetPageData, state.assetPageData);
    }
    state.catalog = catalog;
    state.lerobotPolicies = lerobotPolicies;
    state.modelAssets = modelAssets;
    state.system = { storage, resources };
    if (state.currentUser.role === "admin") {
      const previousRequests = state.registrationRequests;
      const previousUsers = state.users;
      const previousSessions = state.sessions;
      [state.registrationRequests, state.users, state.sessions] = await Promise.all([
        api.getRegistrationRequests(),
        api.getUsers(),
        api.getSessions(),
      ]);
      dataChanged = dataChanged
        || !sameJson(previousRequests, state.registrationRequests)
        || !sameJson(previousUsers, state.users)
        || !sameJson(previousSessions, state.sessions);
    } else {
      state.registrationRequests = [];
      state.users = [];
      state.sessions = [];
    }
    state.apiOnline = true;
    const nextCaptureJob = jobs.find((job) => job.id === state.captureJobId) || null;
    const captureJobChanged = !sameJson(previousCaptureJob, nextCaptureJob);
    if (state.selectedStationId && !state.stations.some((station) => station.id === state.selectedStationId)) {
      state.selectedStationId = "";
      sessionStorage.removeItem("htstation.station");
    }
    syncShellChrome();
    if (autoBind && !state.boundStationId && ["admin", "operator"].includes(state.currentUser?.role)
        && !pendingBinding && Date.now() - lastBindingAttempt >= 10000) {
      void bindLocalAgentToSession().catch(() => {});
    }
    if (state.currentView === "eval" && !forceRender && canPatchEvalCockpitInPlace()) syncEvalCockpitLiveState();
    else if ((dataChanged || forceRender) && (state.currentView !== "capture" || captureJobChanged) && state.currentView !== "trajectory" && !isModalOpen() && !isUserContextMenuOpen() && !hasFocusedForm() && !hasActiveTextSelection()) renderAndBind();
    return { ok: true, changed: dataChanged };
  } catch (error) {
    state.apiOnline = false;
    syncShellChrome();
    if (error instanceof ApiError && error.code === "AUTH_REQUIRED") {
      state.currentUser = null;
      state.currentSession = null;
      state.boundStationId = "";
      state.selectedStationId = "";
      sessionStorage.removeItem("htstation.auth");
      sessionStorage.removeItem("htstation.user");
      sessionStorage.removeItem("htstation.station");
      renderAndBind();
      if (!silent) showToast("登录会话已失效，请重新登录");
      return { ok: false, skipped: "auth" };
    }
    if (!silent && !(error instanceof ApiError && error.code === "STATION_NOT_FOUND")) {
      showToast(`服务端暂不可用，列表保持为空：${error.message}`);
    }
    return { ok: false, error };
  }
};

const openTaskForm = () => {
  if (!state.selectedStationId) {
    if (state.currentUser?.role === "admin") openModal("station-modal");
    showToast(state.currentUser?.role === "operator" ? "当前操作员尚未绑定工位" : "请先选择执行工位");
    return;
  }
  openModal("task-modal");
};

const navigateToView = (view) => {
  if (!["overview", "collection", "stations", "datasets", "trajectory", "models", "eval", "catalog", "accounts"].includes(view)) return false;
  state.currentView = view;
  if (view === "datasets") {
    state.assetDetailId = "";
  }
  if (view === "models") {
    state.modelDetailId = "";
  }
  if (view === "eval") {
    state.evalDetailId = "";
  }
  if (view === "trajectory") {
    state.trajectoryId = "";
    state.trajectoryDatasetId = "";
  }
  if (state.captureJobId && state.jobs.find((job) => job.id === state.captureJobId)?.runtime?.phase === "recording") {
    showToast("当前 Episode 仍在录制，离开页面不会中断采集");
  }
  if (view === "stations" && !state.stationDetailId) {
    state.stationDetailId = state.selectedStationId || state.stations[0]?.id || "";
  }
  window.history.replaceState(null, "", `#${view}`);
  renderAndBind();
  if (view === "datasets" || view === "eval") void refreshData({ silent: true });
  return true;
};

const bindInteractions = () => {
  bindUserContextMenu();
  bindModelsAuditEvents({ refreshData, renderAndBind, navigateToView });
  bindEvalDaggerEvents({ refreshData, renderAndBind, bindLocalAgentToSession });
  bindTrajectoryPlayerControls();

  document.querySelectorAll("[data-auth-mode]").forEach((button) => {
    button.addEventListener("click", () => {
      state.authMode = button.dataset.authMode || "login";
      renderAndBind();
    });
  });

  const loginForm = document.querySelector("#login-form");
  loginForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const formData = new FormData(loginForm);
    const submitButton = loginForm.querySelector("button[type=submit]");
    submitButton.disabled = true;
    try {
      const session = await api.login(String(formData.get("username") || ""), String(formData.get("password") || ""));
      applySession(session);
      sessionStorage.setItem("htstation.auth", "true");
      sessionStorage.setItem("htstation.user", session.user.username);
      renderAndBind();
      await refreshData({ silent: true, autoBind: false });
      let matchedSession = null;
      try {
        matchedSession = await bindLocalAgentToSession();
        if (matchedSession) {
          renderAndBind();
          await refreshData({ silent: true });
        }
      } catch (error) {
        try {
          const recoveredSession = await api.getCurrentUser();
          applySession(recoveredSession);
          if (recoveredSession.user.currentStationId) matchedSession = recoveredSession;
          renderAndBind();
        } catch { /* 身份失败仍由服务端权限校验保护。 */ }
        if (!matchedSession) showToast(`工位绑定失败：${error.message || "本机 Agent 未返回绑定结果"}。请检查本机 Agent 后刷新页面。`);
      }
      showToast(matchedSession?.user?.currentStationId
        ? `${matchedSession.user.displayName} 登录成功，已自动进入工位 ${matchedSession.user.currentStationId}`
        : `${session.user.displayName} 登录成功`);
    } catch (error) {
      showToast(`登录失败：${error.message}`);
      submitButton.disabled = false;
    }
  });

  const registerForm = document.querySelector("#register-form");
  const showRegistrationFeedback = (message, tone = "error") => {
    const feedback = document.querySelector("#registration-feedback");
    if (!feedback) return;
    feedback.textContent = message;
    feedback.className = `registration-feedback ${tone}`;
  };
  registerForm?.addEventListener("invalid", (event) => {
    const label = event.target.closest("label")?.querySelector(":scope > span")?.textContent || "注册信息";
    showRegistrationFeedback(`请检查“${label}”：${event.target.validationMessage}`);
  }, true);
  registerForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const formData = new FormData(registerForm);
    const submitButton = registerForm.querySelector("button[type=submit]");
    submitButton.disabled = true;
    submitButton.textContent = "正在提交注册申请…";
    showRegistrationFeedback("正在连接身份服务，请稍候…", "pending");
    try {
      state.registrationResult = await api.register({
        username: String(formData.get("username") || ""),
        displayName: String(formData.get("displayName") || ""),
        password: String(formData.get("password") || ""),
        confirmPassword: String(formData.get("confirmPassword") || ""),
        employeeId: String(formData.get("employeeId") || "") || null,
      });
      registerForm.reset();
      renderAndBind();
      showToast(`注册申请已提交：${state.registrationResult.requestId}`);
    } catch (error) {
      showRegistrationFeedback(`注册失败：${error.message}`);
      showToast(`注册失败：${error.message}`);
      submitButton.disabled = false;
      submitButton.innerHTML = `提交注册申请${icon("chevron")}`;
    }
  });

  document.querySelector("#account-button")?.addEventListener("click", () => openModal("account-modal"));
  document.querySelector("#logout-button")?.addEventListener("click", () => void logoutCurrentUser());

  document.querySelectorAll("#station-switch, #open-stations").forEach((button) => {
    button.addEventListener("click", () => {
      if (state.currentUser?.role !== "admin") {
        showToast(`普通操作员使用绑定工位 ${state.boundStationId || "未绑定"}`);
        return;
      }
      openModal("station-modal");
    });
  });

  document.querySelectorAll("[data-select-station]").forEach((button) => {
    button.addEventListener("click", () => {
      if (state.currentUser?.role !== "admin") {
        showToast(`普通操作员不能切换工位，当前绑定 ${state.boundStationId || "未绑定"}`);
        return;
      }
      state.selectedStationId = button.dataset.selectStation;
      sessionStorage.setItem("htstation.station", state.selectedStationId);
      const selectedStation = state.stations.find((station) => station.id === state.selectedStationId);
      const isBusy = stationStatus(selectedStation) === "busy";
      renderAndBind();
      showToast(isBusy
        ? `已进入 ${selectedStation.name}，该工位当前为监控模式`
        : stationStatus(selectedStation) === "offline"
          ? `已选择 ${selectedStation.name}，但该工位当前离线`
          : `已切换至 ${selectedStation.name}`);
    });
  });

  document.querySelectorAll("[data-station-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      state.stationDetailId = button.dataset.stationDetail;
      if (state.currentUser?.role === "admin") {
        sessionStorage.setItem("htstation.station", state.stationDetailId);
        state.selectedStationId = state.stationDetailId;
      }
      renderAndBind();
    });
  });

  document.querySelector("#refresh-stations")?.addEventListener("click", async (event) => {
    event.currentTarget.disabled = true;
    await refreshData({ silent: true });
    showToast("工位状态已刷新");
  });

  document.querySelector("#scan-hardware")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await api.scanHardware(button.dataset.stationId);
      await refreshData({ silent: true });
      showToast("硬件识别任务已提交");
    } catch (error) {
      showToast(`提交硬件识别失败：${error.message}`);
    } finally {
      button.disabled = false;
    }
  });

  document.querySelector("#refresh-overview")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await refreshData({ forceRender: true });
      if (result?.ok) showToast("总览数据已刷新");
    } finally {
      button.disabled = false;
    }
  });

  document.querySelectorAll("[data-overview-route]").forEach((element) => {
    element.addEventListener("click", () => {
      navigateToView(element.dataset.overviewRoute);
    });
    if (element.matches(".overview-metric-card")) {
      element.setAttribute("role", "button");
      element.setAttribute("tabindex", "0");
      element.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          element.click();
        }
      });
    }
  });

  document.querySelector("#refresh-accounts")?.addEventListener("click", async (event) => {
    event.currentTarget.disabled = true;
    await refreshData({ silent: true });
    showToast("账户数据已刷新");
  });

  document.querySelector("#save-catalog")?.addEventListener("click", async () => {
    const form = document.querySelector("#catalog-form");
    if (!form?.reportValidity()) return;
    const methodInputs = [...form.querySelectorAll("[data-method-id]")];
    const methods = methodInputs.length
      ? methodInputs.map((input) => ({
        id: input.dataset.methodId,
        label: input.value.trim(),
        requiresAgent: input.dataset.methodId === "agent",
      }))
      : (state.catalog.collection?.methods || [{ id: "agent", label: "Agent 采集", requiresAgent: true }]);
    const tasks = [...form.querySelectorAll("[data-task-index]")].map((row) => ({
      taskName: row.querySelector("[data-task-name]").value.trim(),
      label: row.querySelector("[data-task-label]").value.trim(),
      configs: row.querySelector("[data-task-configs]").value.split(",").map((item) => item.trim()).filter(Boolean),
    }));
    try {
      state.catalog = await api.updateCatalog({ ...state.catalog, collection: { ...state.catalog.collection, methods, tasks } });
      renderAndBind();
      showToast("采集配置已保存");
    } catch (error) {
      showToast(`保存采集配置失败：${error.message}`);
    }
  });

  document.querySelector("#add-catalog-task")?.addEventListener("click", () => {
    const container = document.querySelector("#catalog-tasks");
    if (!container) return;
    const index = container.querySelectorAll("[data-task-index]").length;
    const row = document.createElement("div");
    row.className = "catalog-task-row";
    row.dataset.taskIndex = index;
    row.innerHTML = `<label><span>场景标识</span><input data-task-name required /></label><label><span>场景名称</span><input data-task-label required /></label><label><span>任务配置（逗号分隔）</span><input data-task-configs required /></label><button type="button" class="danger-button" data-remove-catalog-task>删除</button>`;
    container.append(row);
    row.querySelector("[data-task-name]")?.focus();
  });

  document.querySelectorAll("[data-remove-catalog-task]").forEach((button) => {
    button.addEventListener("click", (event) => {
      const rows = document.querySelectorAll("[data-task-index]");
      if (rows.length <= 1) {
        showToast("至少保留一个仿真场景");
        return;
      }
      event.currentTarget.closest("[data-task-index]")?.remove();
    });
  });

  document.querySelectorAll("[data-delete-station]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      const stationId = event.currentTarget.dataset.deleteStation;
      if (!window.confirm(`确认删除工位 ${stationId}？有历史任务或数据的工位会被安全停用。`)) return;
      event.currentTarget.disabled = true;
      try {
        const result = await api.deleteStation(stationId);
        if (state.selectedStationId === stationId) {
          state.selectedStationId = "";
          sessionStorage.removeItem("htstation.station");
        }
        if (state.stationDetailId === stationId) state.stationDetailId = "";
        await refreshData({ silent: true });
        renderAndBind();
        showToast(result.mode === "disabled" ? `${stationId} 已停用并保留历史数据` : `${stationId} 已删除`);
      } catch (error) {
        showToast(`删除工位失败：${error.message}`);
        event.currentTarget.disabled = false;
      }
    });
  });

  document.querySelectorAll("[data-rename-station]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      const stationId = event.currentTarget.dataset.renameStation;
      const station = state.stations.find((item) => item.id === stationId);
      if (!station) return;
      const name = window.prompt(`请输入工位 ${stationId} 的新名称`, station.name)?.trim();
      if (!name || name === station.name) return;
      event.currentTarget.disabled = true;
      try {
        await api.renameStation(stationId, name);
        await refreshData({ silent: true });
        renderAndBind();
        showToast(`工位 ${stationId} 已重命名`);
      } catch (error) {
        showToast(`重命名工位失败：${error.message}`);
        event.currentTarget.disabled = false;
      }
    });
  });

  document.querySelectorAll("[data-delete-dataset]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      const datasetId = event.currentTarget.dataset.deleteDataset;
      if (!window.confirm(`确认删除数据集 ${datasetId}？数据集文件和轨迹元数据会一起删除。`)) return;
      event.currentTarget.disabled = true;
      try {
        await api.deleteDataset(datasetId);
        if (state.assetDetailId === datasetId) {
          state.assetDetailId = "";
          state.assetFiles = [];
        }
        await refreshData({ silent: true });
        renderAndBind();
        showToast(`数据集 ${datasetId} 已删除`);
      } catch (error) {
        showToast(`删除数据集失败：${error.message}`);
        event.currentTarget.disabled = false;
      }
    });
  });

  document.querySelectorAll("[data-rename-dataset]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      const datasetId = event.currentTarget.dataset.renameDataset;
      const dataset = state.datasets.find((item) => item.id === datasetId);
      if (!dataset) return;
      const name = window.prompt(`请输入数据集 ${datasetId} 的新名称`, dataset.name || dataset.taskName || datasetId)?.trim();
      if (!name || name === dataset.name) return;
      event.currentTarget.disabled = true;
      try {
        await api.renameDataset(datasetId, name);
        await refreshData({ silent: true, forceRender: true });
        showToast(`数据集 ${datasetId} 已重命名`);
      } catch (error) {
        showToast(`重命名数据集失败：${error.message}`);
        event.currentTarget.disabled = false;
      }
    });
  });

  document.querySelectorAll("[data-review]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      const row = event.currentTarget.closest("[data-request-id]");
      if (!row) return;
      const decision = event.currentTarget.dataset.review;
      const role = row.querySelector("[data-review-role]")?.value || "viewer";
      event.currentTarget.disabled = true;
      try {
        await api.reviewRegistration(row.dataset.requestId, {
          decision,
          role,
          rejectionReason: decision === "reject" ? "管理员审核未通过" : null,
        });
        await refreshData({ silent: true });
        showToast(decision === "approve" ? "注册申请已通过" : "注册申请已拒绝");
      } catch (error) {
        showToast(`处理注册申请失败：${error.message}`);
        event.currentTarget.disabled = false;
      }
    });
  });

  document.querySelectorAll("[data-user-status]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      const target = event.currentTarget;
      target.disabled = true;
      try {
        await api.setUserStatus(target.dataset.userStatus, target.dataset.status);
        await refreshData({ silent: true });
        showToast("用户状态已更新");
      } catch (error) {
        showToast(`更新用户状态失败：${error.message}`);
        target.disabled = false;
      }
    });
  });

  const ensureSelectedQcDetailLoaded = (datasetId) => {
    const targetDataset = state.datasets.find((item) => item.id === datasetId);
    if (!targetDataset) return;
    const latestQc = (state.qcReports || []).find((item) => item.id === targetDataset.latestQcReportId || item.datasetId === targetDataset.id);
    if (!latestQc || state.qcReportCache[latestQc.id]) return;
    void api.getQcReport(latestQc.id).then((fullReport) => {
      state.qcReportCache[latestQc.id] = fullReport;
      if (state.currentView === "datasets" && state.assetDetailId === datasetId) renderAndBind();
    }).catch(() => {});
  };

  const loadDatasetWorkbenchAssets = (datasetId) => {
    if (!datasetId) return;
    ensureSelectedQcDetailLoaded(datasetId);
    void Promise.all([
      api.getDatasetFiles(datasetId, { page: 1, pageSize: 50 }),
      api.getEpisodes({ datasetId, page: 1, pageSize: 100 }),
    ]).then(([files, episodePage]) => {
      if (state.assetDetailId !== datasetId) return;
      state.assetFiles = Array.isArray(files) ? files : (files?.items || []);
      state.assetEpisodes = {
        datasetId,
        items: Array.isArray(episodePage) ? episodePage : (episodePage?.items || []),
        total: episodePage?.total ?? 0,
      };
      renderAndBind();
    }).catch(() => {});
  };

  const openDatasetWorkbench = (datasetId) => {
    if (!datasetId) return;
    state.assetDetailId = datasetId;
    state.assetDetailTab = ["qc", "contact", "episodes", "overview"].includes(state.assetDetailTab) ? state.assetDetailTab : "qc";
    state.assetFiles = [];
    state.assetEpisodes = null;
    sessionStorage.setItem("htstation.asset", datasetId);
    window.history.replaceState(null, "", `#datasets/${encodeURIComponent(datasetId)}`);
    renderAndBind();
    window.scrollTo({ top: 0, behavior: "instant" });
    loadDatasetWorkbenchAssets(datasetId);
  };

  if (state.currentView === "datasets" && state.assetDetailId) {
    ensureSelectedQcDetailLoaded(state.assetDetailId);
    if (state.assetEpisodes?.datasetId !== state.assetDetailId) {
      loadDatasetWorkbenchAssets(state.assetDetailId);
    }
  }

  document.querySelectorAll("[data-stop-row-click]").forEach((el) => {
    el.addEventListener("click", (event) => event.stopPropagation());
  });

  document.querySelectorAll("[data-open-dataset-workbench]").forEach((el) => {
    el.addEventListener("click", (event) => {
      if (el.tagName === "TR" && event.target.closest("button, a, input, select, label")) return;
      event.stopPropagation();
      openDatasetWorkbench(el.dataset.openDatasetWorkbench || "");
    });
  });

  document.querySelector("[data-dataset-workbench-back]")?.addEventListener("click", () => {
    state.assetDetailId = "";
    window.history.replaceState(null, "", "#datasets");
    renderAndBind();
    window.scrollTo({ top: 0, behavior: "instant" });
  });

  document.querySelectorAll("[data-asset-tab]").forEach((button) => {
    button.addEventListener("click", () => {
      state.assetDetailTab = button.dataset.assetTab || "qc";
      renderAndBind();
      if (state.assetDetailId && ["qc", "contact", "episodes"].includes(state.assetDetailTab)) {
        ensureSelectedQcDetailLoaded(state.assetDetailId);
      }
    });
  });

  document.querySelector("[data-qc-only-anomaly]")?.addEventListener("change", (event) => {
    state.qcContactOnlyAnomaly = Boolean(event.currentTarget.checked);
    renderAndBind();
  });

  document.querySelectorAll("[data-qc-ep-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      state.qcEpisodeFilter = button.dataset.qcEpFilter || "all";
      renderAndBind();
    });
  });

  document.querySelector("[data-qc-horizon]")?.addEventListener("change", (event) => {
    const val = Number(event.currentTarget.value);
    if (Number.isInteger(val) && val >= 1 && val <= 500) state.qcActionHorizon = val;
  });

  document.querySelector("[data-qc-ref-dataset]")?.addEventListener("change", (event) => {
    state.qcReferenceDatasetId = event.currentTarget.value || "";
  });

  document.querySelectorAll("[data-run-qc]").forEach((button) => {
    button.addEventListener("click", async () => {
      const datasetId = button.dataset.runQc;
      if (!datasetId) return;
      button.disabled = true;
      try {
        const job = await api.runDatasetQc(datasetId, {
          actionHorizon: Number(state.qcActionHorizon) || 50,
          referenceDatasetId: state.qcReferenceDatasetId || null,
          stationId: state.selectedStationId || state.boundStationId || state.currentUser?.currentStationId || null,
        });
        state.assetDetailTab = "qc";
        showToast(`已启动入库质检任务 ${job.id}，完成后自动展示 L1–L4 报告与 Contact Sheet`);
        await refreshData({ forceRender: true });
      } catch (error) {
        showToast(`启动入库质检失败：${error.message}`);
        button.disabled = false;
      }
    });
  });

  document.querySelector("[data-qc-contact-camera]")?.addEventListener("change", (event) => {
    state.qcContactCamera = event.currentTarget.value || "";
    renderAndBind();
  });

  document.querySelectorAll("[data-qc-contact-slot]").forEach((button) => {
    button.addEventListener("click", () => {
      state.qcContactSlot = button.dataset.qcContactSlot || "t0";
      renderAndBind();
    });
  });

  document.querySelectorAll("[data-qc-exclude-seq]").forEach((checkbox) => {
    checkbox.addEventListener("change", () => {
      const selectedId = state.assetDetailId || state.datasets[0]?.id;
      const dataset = state.datasets.find((item) => item.id === selectedId);
      if (!dataset) return;
      const seq = Number(checkbox.dataset.qcExcludeSeq);
      const next = new Set((dataset.excludedEpisodes || []).map((n) => Number(n)));
      if (checkbox.checked) next.add(seq);
      else next.delete(seq);
      dataset.excludedEpisodes = [...next].sort((a, b) => a - b);
      const saveBtn = document.querySelector(`[data-save-qc-review="${selectedId}"]`);
      if (saveBtn && saveBtn.textContent.includes("(")) {
        saveBtn.textContent = `保存排除清单 (${dataset.excludedEpisodes.length})`;
      }
    });
  });

  document.querySelectorAll("[data-qc-select-flagged]").forEach((button) => {
    button.addEventListener("click", () => {
      const datasetId = button.dataset.qcSelectFlagged;
      const dataset = state.datasets.find((item) => item.id === datasetId);
      if (!dataset) return;
      const latestQc = (state.qcReports || []).find((item) => item.id === dataset.latestQcReportId || item.datasetId === dataset.id);
      const qcDetail = latestQc ? state.qcReportCache?.[latestQc.id]?.detail : null;
      const flagged = (qcDetail?.episodes || [])
        .filter((ep) => ep.status !== "passed" || (ep.visualAnomalyScore || 0) > 0)
        .map((ep) => Number(ep.sequence));
      if (!flagged.length) {
        showToast("当前没有待排除的异常轨迹");
        return;
      }
      const next = new Set((dataset.excludedEpisodes || []).map((n) => Number(n)));
      flagged.forEach((seq) => next.add(seq));
      dataset.excludedEpisodes = [...next].sort((a, b) => a - b);
      renderAndBind();
      showToast(`已勾选 ${flagged.length} 条异常轨迹，点击「保存排除清单」后生效`);
    });
  });

  document.querySelectorAll("[data-save-qc-review]").forEach((button) => {
    button.addEventListener("click", async () => {
      const datasetId = button.dataset.saveQcReview;
      const dataset = state.datasets.find((item) => item.id === datasetId);
      if (!dataset) return;
      button.disabled = true;
      try {
        const saved = await api.updateDatasetQcReview(datasetId, {
          excludedEpisodes: dataset.excludedEpisodes || [],
        });
        showToast(`已保存排除清单（共 ${saved.excludedEpisodes.length} 条），转换为 LeRobot v2.1 时将自动跳过`);
        await refreshData({ forceRender: true });
      } catch (error) {
        showToast(`保存排除清单失败：${error.message}`);
        button.disabled = false;
      }
    });
  });

  document.querySelectorAll("[data-qc-open-ep]").forEach((button) => {
    button.addEventListener("click", async () => {
      const datasetId = button.dataset.qcDataset;
      const seq = Number(button.dataset.qcOpenEp);
      let episode = (state.episodes || []).find((item) => item.datasetId === datasetId && Number(item.sequence) === seq);
      if (!episode) {
        const fetched = await api.getEpisodes({ datasetId }).catch(() => []);
        const list = Array.isArray(fetched) ? fetched : (fetched?.items || []);
        episode = list.find((item) => Number(item.sequence) === seq);
        if (episode && !state.episodes.some((item) => item.id === episode.id)) state.episodes.push(episode);
      }
      if (!episode) {
        showToast(`未找到数据集 ${datasetId} 的 Episode #${seq}`);
        return;
      }
      state.trajectoryDatasetId = datasetId;
      state.trajectoryId = episode.id;
      state.trajectoryVideoIndex = 0;
      state.currentView = "trajectory";
      window.history.replaceState(null, "", `#trajectory/episode/${encodeURIComponent(episode.id)}`);
      renderAndBind();
    });
  });

  document.querySelectorAll("[data-asset-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      state.assetFilter = button.dataset.assetFilter || "all";
      state.assetPage = 1;
      renderAndBind();
      void refreshData({ silent: true });
    });
  });

  document.querySelector("#asset-search")?.addEventListener("input", (event) => {
    state.assetSearch = event.currentTarget.value;
    state.assetPage = 1;
    renderAndBind();
    const input = document.querySelector("#asset-search");
    input?.focus();
    input?.setSelectionRange(state.assetSearch.length, state.assetSearch.length);
    void refreshData({ silent: true });
  });

  document.querySelectorAll("[data-asset-page]").forEach((button) => {
    button.addEventListener("click", () => {
      const totalPages = Math.ceil(state.assetPageData.total / state.assetPageData.pageSize);
      state.assetPage = button.dataset.assetPage === "next"
        ? Math.min(totalPages, state.assetPage + 1)
        : Math.max(1, state.assetPage - 1);
      renderAndBind();
      void refreshData({ silent: true });
    });
  });

  document.querySelector("#refresh-assets")?.addEventListener("click", async (event) => {
    event.currentTarget.disabled = true;
    await refreshData({ silent: true });
    showToast("数据资产已刷新");
  });

  document.querySelector("#upload-dataset")?.addEventListener("click", () => document.querySelector("#dataset-upload-input")?.click());
  document.querySelectorAll("[data-pause-upload]").forEach((button) => {
    button.addEventListener("click", () => {
      const clientKey = button.dataset.pauseUpload;
      if (activeBrowserUpload?.clientKey === clientKey) {
        activeBrowserUpload.controller.abort();
        showToast("上传已暂停");
      }
    });
  });
  document.querySelectorAll("[data-cancel-upload]").forEach((button) => {
    button.addEventListener("click", async () => {
      const clientKey = button.dataset.cancelUpload;
      const session = state.pendingUploads.find((item) => item.clientKey === clientKey)
        || (activeBrowserUpload?.clientKey === clientKey ? activeBrowserUpload.session : null)
        || (state.assetUploadProgress?.clientKey === clientKey ? state.assetUploadProgress : null);
      if (!session) return;
      if (!window.confirm("取消后将删除已上传的临时数据，且无法继续恢复，确定取消吗？")) return;
      if (activeBrowserUpload?.clientKey === clientKey) activeBrowserUpload.controller.abort();
      try {
        if (session.uploadId) await api.deleteUpload(session.uploadId);
        removeBrowserUploadSession(clientKey);
        if (activeBrowserUpload?.clientKey === clientKey) activeBrowserUpload = null;
        state.assetUploadProgress = null;
        syncPendingBrowserUploads();
        renderAndBind();
        showToast("上传已取消，临时数据已清理");
      } catch (error) {
        showToast(`取消上传失败：${error.message}`);
      }
    });
  });
  document.querySelectorAll("[data-resume-upload]").forEach((button) => {
    button.addEventListener("click", () => {
      const clientKey = button.dataset.resumeUpload;
      const session = state.pendingUploads.find((item) => item.clientKey === clientKey);
      if (!session) {
        syncPendingBrowserUploads();
        renderAndBind();
        return;
      }
      if (activeBrowserUpload?.clientKey === clientKey && activeBrowserUpload.selection) {
        void runBrowserUpload(activeBrowserUpload.selection, session);
        return;
      }
      browserUploadResumeTarget = clientKey;
      document.querySelector("#dataset-upload-input")?.click();
    });
  });
  document.querySelector("#dataset-upload-input")?.addEventListener("change", async (event) => {
    const input = event.currentTarget;
    if (!input.files?.length) return;
    const resumeTarget = browserUploadResumeTarget;
    browserUploadResumeTarget = null;
    try {
      const selection = browserFileSelection(input.files);
      const session = resumeTarget ? state.pendingUploads.find((item) => item.clientKey === resumeTarget) || null : null;
      if (resumeTarget && !session) throw new Error("未找到对应的未完成上传记录，请重新选择目录开始上传");
      await runBrowserUpload(selection, session);
    } catch (error) {
      showToast(`数据集上传失败：${error.message}`);
    }
    input.value = "";
  });

  document.querySelectorAll("[data-close]").forEach((button) => {
    button.addEventListener("click", () => closeModal(button.dataset.close));
  });

  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (event) => {
      if (["task-modal", "lerobot-task-modal", "conversion-modal"].includes(backdrop.id)) return;
      if (event.target === backdrop) closeModal(backdrop.id);
    });
  });

  const conversionForm = document.querySelector("#conversion-form");
  const conversionPreflightBox = document.querySelector("#conversion-preflight");
  const conversionSubmitBtn = document.querySelector("#conversion-submit");
  const runConversionPreflight = async () => {
    const datasetId = state.conversionDatasetId;
    if (!datasetId || !conversionForm || !conversionPreflightBox || !conversionSubmitBtn) return;
    const strategy = String(conversionForm.elements.strategy?.value || "lerobot_v21");
    const storageMode = String(conversionForm.elements.storageMode?.value || "video");
    const cameraProfile = String(conversionForm.elements.cameraProfile?.value || "lerobot");
    const fpsRaw = String(conversionForm.elements.fps?.value || "").trim();
    const fps = fpsRaw ? Number(fpsRaw) : null;
    conversionSubmitBtn.disabled = true;
    conversionPreflightBox.innerHTML = "<span>正在执行转换预检查...</span>";
    try {
      const preflight = await api.inspectDatasetForPolicy(datasetId, strategy, { fps, storageMode, cameraProfile });
      if (preflight.fps && !fpsRaw && conversionForm.elements.fps) {
        conversionForm.elements.fps.value = String(preflight.fps);
      }
      const info = preflight.detectedInfo || {};
      const cameras = (info.cameras || []).join(", ") || "--";
      const summaryLines = [
        `<strong>${escapeHtml(preflight.message || "")}</strong>`,
        `<span>格式：${escapeHtml(preflight.sourceType || "--")} → ${escapeHtml(preflight.targetFormat || "lerobot-v2.1")} · 轨迹：${info.totalEpisodes ?? preflight.episodeCount ?? "--"} 条 · 帧数：${info.totalFrames ?? "--"} · 动作维度：${info.actionDimension ?? "--"} · 相机：${escapeHtml(cameras)}${preflight.fps ? ` · FPS：${preflight.fps}` : ""}</span>`,
      ];
      if (preflight.missing?.length) {
        summaryLines.push(`<small>缺少项：${escapeHtml(preflight.missing.join("；"))}</small>`);
      }
      if (preflight.warnings?.length) {
        summaryLines.push(`<small>提示：${escapeHtml(preflight.warnings.join("；"))}</small>`);
      }
      conversionPreflightBox.innerHTML = summaryLines.join("");
      conversionSubmitBtn.disabled = preflight.status !== "compatible";
    } catch (error) {
      conversionPreflightBox.innerHTML = `<small>预检查失败：${escapeHtml(error.message)}</small>`;
      conversionSubmitBtn.disabled = true;
    }
  };
  document.querySelectorAll("[data-convert-dataset]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const datasetId = button.dataset.convertDataset;
      const dataset = state.datasets.find((item) => item.id === datasetId);
      state.conversionDatasetId = datasetId;
      const subtitle = document.querySelector("#conversion-subtitle");
      if (subtitle && dataset) {
        subtitle.textContent = `源数据集：${dataset.name}（${dataset.id}）→ 写入独立 derived-datasets 目录，保留完整血缘。`;
      }
      if (conversionForm?.elements.fps) conversionForm.elements.fps.value = "";
      if (conversionForm?.elements.trimIdle) conversionForm.elements.trimIdle.checked = false;
      if (conversionForm?.elements.taskOverride) conversionForm.elements.taskOverride.value = "";
      const realOptionsBox = document.querySelector("#conversion-real-options");
      if (realOptionsBox) {
        realOptionsBox.classList.toggle("hidden", dataset?.format !== "lerobot-v3");
      }
      openModal("conversion-modal");
      void runConversionPreflight();
    });
  });
  ["strategy", "storageMode", "cameraProfile", "fps"].forEach((field) => {
    conversionForm?.elements[field]?.addEventListener("change", () => void runConversionPreflight());
  });
  conversionForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const datasetId = state.conversionDatasetId;
    if (!datasetId || !conversionSubmitBtn) return;
    const formData = new FormData(conversionForm);
    const fpsRaw = String(formData.get("fps") || "").trim();
    const trimIdle = conversionForm.elements.trimIdle?.checked === true;
    const taskOverride = String(formData.get("taskOverride") || "").trim();
    conversionSubmitBtn.disabled = true;
    try {
      const result = await api.createDatasetConversion(datasetId, {
        strategy: String(formData.get("strategy") || "lerobot_v21"),
        storageMode: String(formData.get("storageMode") || "video"),
        cameraProfile: String(formData.get("cameraProfile") || "lerobot"),
        stationId: state.selectedStationId || state.boundStationId || state.currentUser?.currentStationId || null,
        ...(fpsRaw ? { fps: Number(fpsRaw) } : {}),
        ...(trimIdle ? { trimIdle: true } : {}),
        ...(taskOverride ? { taskOverride } : {}),
      });
      closeModal("conversion-modal");
      showToast(`已启动 LeRobot v2.1 转换任务 ${result.id}，完成后将出现在数据集列表`);
      await refreshData({ forceRender: true });
    } catch (error) {
      showToast(`创建转换任务失败：${error.message}`);
      conversionSubmitBtn.disabled = false;
    }
  });

  document.querySelector("#create-task")?.addEventListener("click", openTaskForm);
  const openLerobotModal = (mode) => {
    state.lerobotMode = mode;
    const modal = document.querySelector("#lerobot-task-modal");
    const title = modal?.querySelector("h2");
    const description = modal?.querySelector("header p");
    if (title) title.textContent = mode === "teleoperation" ? "新建主从摇操采集" : "新建单臂手动示教";
    if (description) description.textContent = mode === "teleoperation"
      ? "连接 Panthera Leader、Follower 和采集相机，进入主从摇操状态。"
      : "连接 Panthera Follower 和采集相机，进入等待开始状态。";
    openModal("lerobot-task-modal");
  };
  document.querySelector("#create-lerobot-task")?.addEventListener("click", () => openLerobotModal("manual_teaching"));
  document.querySelector("#create-lerobot-teleop-task")?.addEventListener("click", () => openLerobotModal("teleoperation"));
  document.querySelectorAll("[data-open-task]").forEach((button) => button.addEventListener("click", openTaskForm));

  const robotwinSceneSelect = document.querySelector("[data-robotwin-scene]");
  const robotwinConfigSelect = document.querySelector("[data-robotwin-task-config]");
  const robotwinTaskSearch = document.querySelector("[data-robotwin-task-search]");
  const refreshRobotwinConfigs = () => {
    if (!robotwinSceneSelect || !robotwinConfigSelect) return;
    const task = (state.catalog.collection?.tasks || []).find((item) => item.taskName === robotwinSceneSelect.value);
    robotwinConfigSelect.innerHTML = (task?.configs || []).map((config) => `<option value="${escapeHtml(config)}">${escapeHtml(config)}</option>`).join("");
  };
  const renderRobotwinSceneOptions = (query = "") => {
    if (!robotwinSceneSelect) return;
    const normalizedQuery = query.trim().toLowerCase();
    const tasks = (state.catalog.collection?.tasks || []).filter((task) => `${task.taskName} ${robotwinTaskLabel(task)}`.toLowerCase().includes(normalizedQuery));
    const previous = robotwinSceneSelect.value;
    robotwinSceneSelect.innerHTML = tasks.map((task) => `<option value="${escapeHtml(task.taskName)}">${escapeHtml(robotwinTaskLabel(task))}</option>`).join("");
    if (tasks.some((task) => task.taskName === previous)) robotwinSceneSelect.value = previous;
    refreshRobotwinConfigs();
  };
  robotwinSceneSelect?.addEventListener("change", refreshRobotwinConfigs);
  robotwinTaskSearch?.addEventListener("input", (event) => renderRobotwinSceneOptions(event.currentTarget.value));

  document.querySelector("#task-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const stationId = String(formData.get("station"));
    const occupiedTask = state.jobs.find((task) => task.stationId === stationId && activeJobStatuses.has(task.status));

    if (occupiedTask) {
      showToast(`${stationId} 正在执行 ${occupiedTask.id}，请更换工位`);
      form.elements.station.focus();
      return;
    }

    const submitButton = form.querySelector("button[type=submit]");
    submitButton.disabled = true;
    try {
      const numberField = (name) => {
        const value = Number(formData.get(name));
        if (!Number.isFinite(value)) throw new Error(`${name} 必须是有限数字`);
        return value;
      };
      const booleanField = (name) => form.elements[name]?.checked === true;
      const structuredOverrides = {
        render_freq: numberField("renderFreq"),
        save_freq: numberField("saveFreq"),
        use_seed: booleanField("useSeed"),
        clear_cache_freq: numberField("clearCacheFreq"),
        language_num: numberField("languageNum"),
        domain_randomization: {
          random_background: booleanField("randomBackground"),
          cluttered_table: booleanField("clutteredTable"),
          clean_background_rate: numberField("cleanBackgroundRate"),
          random_head_camera_dis: numberField("randomHeadCameraDis"),
          random_table_height: numberField("randomTableHeight"),
          random_light: booleanField("randomLight"),
          crazy_random_light_rate: numberField("crazyRandomLightRate"),
        },
        camera: {
          head_camera_type: String(formData.get("headCameraType") || "D435"),
          wrist_camera_type: String(formData.get("wristCameraType") || "D405"),
          collect_head_camera: booleanField("collectHeadCamera"),
          collect_wrist_camera: booleanField("collectWristCamera"),
        },
        data_type: {
          rgb: booleanField("rgb"),
          third_view: booleanField("thirdView"),
          depth: booleanField("depth"),
          pointcloud: booleanField("pointcloud"),
          observer: booleanField("observer"),
          endpose: booleanField("endpose"),
          qpos: booleanField("qpos"),
          mesh_segmentation: booleanField("meshSegmentation"),
          actor_segmentation: booleanField("actorSegmentation"),
        },
        pcd_down_sample_num: numberField("pcdDownSampleNum"),
        pcd_crop: booleanField("pcdCrop"),
        eval_video_log: booleanField("evalVideoLog"),
        physics_validation: booleanField("physicsValidation"),
      };
      const advancedText = String(formData.get("advancedOverrides") || "").trim();
      let advancedOverrides = {};
      if (advancedText) {
        try {
          advancedOverrides = JSON.parse(advancedText);
        } catch (error) {
          throw new Error(`高级 JSON 覆盖格式错误：${error.message}`);
        }
        if (!advancedOverrides || typeof advancedOverrides !== "object" || Array.isArray(advancedOverrides)) {
          throw new Error("高级 JSON 覆盖必须是对象");
        }
      }
      const task = await api.createCollection({
        name: String(formData.get("name")),
        stationId,
        spec: {
          taskName: String(formData.get("scene")),
          taskConfig: String(formData.get("taskConfig")),
          gpuId: Number(formData.get("gpuId")),
          episodeCount: Number(formData.get("target")),
          overrides: mergePlainObjects(structuredOverrides, advancedOverrides),
        },
      });
      state.selectedStationId = stationId;
      sessionStorage.setItem("htstation.station", stationId);
      closeModal("task-modal");
      await refreshData({ silent: true });
      showToast(`${task.id} 已提交到 ${stationId}，服务端正在准备 RoboTwin`);
    } catch (error) {
      showToast(error instanceof ApiError && error.code === "STATION_OCCUPIED"
        ? `${stationId} 已被其他任务占用，请更换工位`
        : `启动任务失败：${error.message}`);
    } finally {
      submitButton.disabled = false;
    }
  });

  document.querySelector("#lerobot-task-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const stationId = String(formData.get("station") || "");
    const cameraMapping = {};
    for (let index = 0; index < 8; index += 1) {
      const role = String(formData.get(`cameraView_${index}`) || "");
      const serial = String(formData.get(`cameraDevice_${index}`) || "");
      if (role && serial) {
        if (cameraMapping[role]) {
          showToast("相机视角不能重复，请调整视角配置");
          return;
        }
        cameraMapping[role] = serial;
      }
    }
    const submitButton = form.querySelector("button[type=submit]");
    submitButton.disabled = true;
    try {
      const task = await api.createLerobotCollection({
        name: String(formData.get("name") || ""),
        stationId,
        spec: {
          mode: state.lerobotMode,
          singleTask: String(formData.get("singleTask") || ""),
          episodeCount: Number(formData.get("episodeCount")),
          episodeTimeS: Number(formData.get("episodeTimeS")),
          resetTimeS: Number(formData.get("resetTimeS")),
          fps: Number(formData.get("fps")),
          video: true,
          cameraMapping,
        },
      });
      state.selectedStationId = stationId;
      state.captureJobId = task.id;
      state.currentView = "capture";
      sessionStorage.setItem("htstation.station", stationId);
      closeModal("lerobot-task-modal");
      window.history.replaceState(null, "", `#capture/${encodeURIComponent(task.id)}`);
      await refreshData({ silent: true });
      renderAndBind();
    } catch (error) {
      showToast(`启动 LeRobot 任务失败：${error.message}`);
    } finally {
      submitButton.disabled = false;
    }
  });

  document.querySelectorAll("[data-enter-capture]").forEach((button) => button.addEventListener("click", () => {
    state.captureJobId = button.dataset.enterCapture;
    state.currentView = "capture";
    window.history.replaceState(null, "", `#capture/${encodeURIComponent(state.captureJobId)}`);
    renderAndBind();
  }));

  document.querySelector("[data-capture-back]")?.addEventListener("click", () => {
    state.currentView = "collection";
    window.history.replaceState(null, "", "#collection");
    renderAndBind();
  });

  document.querySelector("[data-camera-tabs]")?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-camera-name]");
    if (!button) return;
    state.captureCamera = button.dataset.cameraName;
    sessionStorage.setItem("htstation.captureCamera", state.captureCamera);
    updateCameraTabs([...document.querySelectorAll("[data-camera-name]")].map((item) => item.dataset.cameraName));
  });
  document.querySelector("[data-reset-robot-view]")?.addEventListener("click", () => getCaptureViewer()?.resetView?.());
  document.querySelectorAll("[data-lerobot-control]").forEach((button) => button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await api.controlLerobotJob(state.captureJobId, button.dataset.lerobotControl);
      await refreshData({ silent: true });
    } catch (error) {
      showToast(`控制失败：${error.message}`);
      button.disabled = false;
    }
  }));

  document.querySelectorAll(".danger-button[data-task-id]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      const taskId = event.currentTarget.dataset.taskId;
      event.currentTarget.disabled = true;
      try {
        await api.stopJob(taskId);
        await refreshData({ silent: true });
        showToast(`${taskId} 已请求停止`);
      } catch (error) {
        showToast(`停止任务失败：${error.message}`);
      }
    });
  });

  document.querySelectorAll("[data-preview]").forEach((button) => {
    button.addEventListener("click", () => {
      const trajectory = state.episodes.find((item) => item.id === button.dataset.preview);
      if (!trajectory) return;
      state.previewEpisodeId = trajectory.id;
      document.querySelector("#preview-subtitle").textContent = `${trajectory.id} · ${trajectory.stationId} · RoboTwin`;
      document.querySelector(".preview-frames").textContent = `${trajectory.frames || 0} 帧`;
      document.querySelector(".preview-duration").textContent = formatDuration(trajectory.durationSeconds);
      document.querySelector(".preview-size").textContent = formatBytes(trajectory.sizeBytes);
      document.querySelector(".preview-quality").textContent = trajectory.quality === "passed" ? "通过" : "待检查";
      document.querySelector(".preview-stage")?.classList.remove("playing");
      openModal("preview-modal");
    });
  });

  document.querySelectorAll("[data-trajectory-dataset]").forEach((button) => button.addEventListener("click", () => {
    state.trajectoryDatasetId = button.dataset.trajectoryDataset;
    state.trajectoryId = "";
    state.currentView = "trajectory";
    window.history.replaceState(null, "", `#trajectory/dataset/${encodeURIComponent(state.trajectoryDatasetId)}`);
    renderAndBind();
  }));
  document.querySelectorAll("[data-trajectory]").forEach((button) => button.addEventListener("click", () => {
    state.trajectoryId = button.dataset.trajectory;
    state.trajectoryDatasetId = state.episodes.find((item) => item.id === state.trajectoryId)?.datasetId || state.trajectoryDatasetId;
    state.currentView = "trajectory";
    window.history.replaceState(null, "", `#trajectory/episode/${encodeURIComponent(state.trajectoryId)}`);
    renderAndBind();
  }));
  document.querySelector("[data-trajectory-picker-back]")?.addEventListener("click", () => {
    state.trajectoryDatasetId = "";
    state.trajectoryId = "";
    window.history.replaceState(null, "", "#trajectory");
    renderAndBind();
  });
  document.querySelector("[data-trajectory-back]")?.addEventListener("click", () => {
    const datasetId = state.trajectoryDatasetId || state.episodes.find((item) => item.id === state.trajectoryId)?.datasetId || "";
    state.trajectoryId = "";
    state.trajectoryDatasetId = datasetId;
    state.currentView = "trajectory";
    window.history.replaceState(null, "", datasetId ? `#trajectory/dataset/${encodeURIComponent(datasetId)}` : "#trajectory");
    renderAndBind();
  });

  document.querySelector(".preview-play")?.addEventListener("click", async () => {
    const stage = document.querySelector(".preview-stage");
    stage.classList.remove("playing");
    void stage.offsetWidth;
    stage.classList.add("playing");
    if (!state.selectedStationId || !state.previewEpisodeId) return;
    try {
      const replay = await api.createReplay({ episodeId: state.previewEpisodeId, stationId: state.selectedStationId, renderFrequency: 5 });
      showToast(`${replay.id} 已启动 SAPIEN 回放`);
    } catch (error) {
      showToast(`启动回放失败：${error.message}`);
    }
  });

  document.querySelector(".search-box input")?.addEventListener("input", (event) => {
    const keyword = event.currentTarget.value.trim().toLowerCase();
    document.querySelectorAll(".trajectory-panel tbody tr").forEach((row) => {
      row.hidden = !row.textContent.toLowerCase().includes(keyword);
    });
  });

  document.querySelectorAll(".sidebar a").forEach((link) => {
    link.addEventListener("click", (event) => {
      const view = link.getAttribute("href")?.replace(/^#/, "");
      event.preventDefault();
      if (!navigateToView(view)) showToast(`${link.textContent.trim()}将在后续阶段接入`);
    });
  });
};

window.addEventListener("keydown", (event) => {
  const targetTag = event.target?.tagName?.toLowerCase();
  if (state.currentView === "capture" && !["input", "textarea", "select"].includes(targetTag)) {
    const phase = state.jobs.find((job) => job.id === state.captureJobId)?.runtime?.phase;
    const pendingControl = state.jobs.find((job) => job.id === state.captureJobId)?.runtime?.pendingControl;
    const key = event.key.toLowerCase();
    const command = phase === "ready" && [" ", "enter"].includes(key)
      ? "start_episode"
      : phase === "recording" && ["arrowright", "n"].includes(key)
        ? "end_episode"
        : phase === "recording" && ["arrowleft", "r"].includes(key)
          ? "rerecord_episode"
          : ["escape", "q"].includes(key) ? "stop_recording" : null;
    if (command && !pendingControl && !event.repeat) {
      event.preventDefault();
      void api.controlLerobotJob(state.captureJobId, command).then(() => refreshData({ silent: true })).catch((error) => showToast(`快捷键控制失败：${error.message}`));
      return;
    }
  }
  if (event.key !== "Escape") return;
  document.querySelectorAll(".modal-backdrop:not(.hidden)").forEach((modal) => closeModal(modal.id));
});

window.addEventListener("beforeunload", (event) => {
  if (!state.assetUploading) return;
  event.preventDefault();
  event.returnValue = "数据集上传尚未完成，确定要离开吗？";
});

renderAndBind();

const restoreSession = async () => {
  try {
    const session = await api.getCurrentUser();
    applySession(session);
    sessionStorage.setItem("htstation.auth", "true");
    sessionStorage.setItem("htstation.user", session.user.username);
    renderAndBind();
    await refreshData({ silent: true, autoBind: false });
    try {
      const matchedSession = await bindLocalAgentToSession();
      if (matchedSession) {
        await refreshData({ silent: true });
      }
    } catch (error) {
      if (!state.boundStationId) showToast(`工位绑定失败：${error.message || "本机 Agent 未返回绑定结果"}。`);
    }
  } catch {
    sessionStorage.removeItem("htstation.auth");
    sessionStorage.removeItem("htstation.user");
    sessionStorage.removeItem("htstation.station");
    state.currentSession = null;
    state.boundStationId = "";
    state.selectedStationId = "";
    renderAndBind();
  }
};

void restoreSession();
refreshTimer = window.setInterval(() => void refreshData({ silent: true }), 2000);
