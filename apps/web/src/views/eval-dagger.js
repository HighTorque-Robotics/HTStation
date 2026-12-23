import { api } from "../api.js";
import { activeJobStatuses, state } from "../state.js";
import { escapeHtml as esc, showToast, stationStatus } from "../ui-helpers.js";
import { cliPreview, configFields, constraints, flatten, option, registrationPolicy, resolveServingTarget, tabs } from "./cockpit-config.js";
import { axisButtons, mountPreview } from "./cockpit-preview.js";
import { cameraSettings, syncCameraExposure } from "./camera-sync.js";
import { hardwareReadiness } from "./hardware-check.js";
import { bindEvalReviewEvents, renderEvalReviewSection, renderEvalWorkbench } from "./eval-review.js";

const ready = () => state.modelAssets.filter((m) => m.status === "ready");
const readyKey = () =>
  JSON.stringify(
    ready()
      .map((m) => m.id)
      .sort(),
  );
const isFlux = (m) => m?.executor === "fluxvla" || m?.lineage?.framework === "fluxvla";
const fallbackProfile = "deploy/configs/openpi_panthera_15000_async.yaml";
const phaseNames = {
  standby: "待命",
  running: "执行中",
  homing: "回零中",
  stopping: "断开中",
  preparing: "准备中",
  connecting: "连接中",
  queued: "排队中",
};
const stages = {
  no_lift: "接近目标",
  lift: "成功抓取",
  transport: "稳定搬运",
  in_target_zone: "精准放置",
  home_at_end: "完成回零",
};
const button = (id, label, style = "") => `<button type="button" id="fx-${id}" class="${style}">${label}</button>`;
const modeTabButton = (id, label, active) =>
  `<button type="button" id="fx-${id}" role="tab" class="${active ? "active" : ""}" aria-selected="${String(Boolean(active))}">${label}</button>`;
const select = (id, name, opts = "") => `<label><span>${name}</span><select id="fx-${id}">${opts}</select></label>`;
const title = (tag, text, badge) =>
  `<header><div><span class="fx-step">${tag}</span><h2>${text}</h2></div>${badge || ""}</header>`;
const kpis = (fields, name) =>
  `<div class="fx-kpis ${name}">${fields.map(([id, text]) => `<div><small>${text}</small><strong id="fx-${id}">—</strong></div>`).join("")}</div>`;
const camera = (role, label) =>
  `<article class="fx-visual"><header>${label}<small><span data-serial="${role}"></span> · <span data-fps="${role}">— FPS</span></small></header><div class="fx-stage"><canvas data-camera="${role}" width="320" height="240"></canvas><span data-camera-empty="${role}">等待相机画面</span></div></article>`;
const profileSubtitle = ({ profilePath, profileSha256 } = {}) => {
  const label = [String(profilePath || "").split("/").pop(), String(profileSha256 || "").slice(0, 8)].filter(Boolean).join(" · ");
  return label ? `<small>${esc(label)}</small>` : "";
};
const history = () =>
  `<h2>评测批次与阶段漏斗</h2><div class="table-wrap"><table class="training-table"><thead><tr><th>评测批次</th><th>模型</th><th>模式</th><th>回合数</th><th>成功率</th><th>零介入自主率</th><th>阶段</th></tr></thead><tbody>${state.evalRuns.map((r) => `<tr><td>${esc(r.name)}<small>${esc(r.taskName || "")}</small></td><td>${esc(r.modelId)}${profileSubtitle(r.parameters || {})}</td><td>${esc(r.mode)}</td><td>${esc(r.rolloutCount)}</td><td>${r.successRate == null ? "—" : (r.successRate * 100).toFixed(1) + "%"}</td><td>${r.zeroInterventionSuccessRate == null ? "—" : (r.zeroInterventionSuccessRate * 100).toFixed(1) + "%"}</td><td>${esc(stages[r.parameters?.stage] || Object.keys(r.funnelSummary || {}).join(" · ") || "—")}</td></tr>`).join("")}</tbody></table>${state.evalRuns.length ? "" : "<p>暂无评测批次</p>"}</div>`;

export function deriveCockpitArchiveSourceDir({ job, lastJob, values = {} } = {}) {
  const target = job || lastJob || null;
  const candidate =
    target?.runtime?.logRoot ||
    target?.runtime?.runDir ||
    target?.spec?.effectiveConfig?.sections?.recorder?.log_root ||
    values?.["recorder.log_root"] ||
    "";
  return typeof candidate === "string" ? candidate.trim() : "";
}

export function buildCockpitArchivePayload({ sourceDir, job, model, station } = {}) {
  const modelName = model?.name || job?.spec?.modelName || "FluxVLA";
  return {
    sourceDir: String(sourceDir || "").trim(),
    modelId: job?.spec?.modelId || model?.id || "",
    deploymentJobId: job?.id || null,
    stationId: job?.stationId || station?.id || null,
    mode: "auto",
    name: `${modelName} · 执行舱实测复盘`,
  };
}

export function renderEvalDaggerPage() {
  if (state.evalDetailId) {
    const selected = (state.evalRuns || []).find((item) => item.id === state.evalDetailId);
    if (selected) return renderEvalWorkbench(selected);
  }
  const onHistory = state.evalCockpitTab === "history";
  return `<div id="eval-cockpit-root" class="fx-cockpit">
    <div class="page-heading"><div><small class="eyebrow">EVALUATION & DAGGER</small><h1>模型推理执行舱与评测复盘</h1></div><nav role="tablist" aria-label="执行舱与评测复盘模式">${modeTabButton("live-tab", "推理与真机执行舱", !onHistory)}${modeTabButton("history-tab", `评测分析与历史复盘 (${(state.evalRuns || []).length})`, onHistory)}<button type="button" data-overview-route="models">模型与权重审计 ↗</button></nav></div>
    <section id="fx-history" ${onHistory ? "" : "hidden"}>${renderEvalReviewSection()}</section>
    <main id="fx-live" ${onHistory ? "hidden" : ""}><section class="panel">${title("STEP 0 · CONFIG", "推理与真机部署配置台", `<div><strong class="fx-badge" id="fx-hw-badge" data-state="warning" role="status">未检测</strong>${button("hw-check", "硬件检查")}${button("drawer-toggle", "▼ 展开详细配置")}</div>`)}
    <div class="fx-selectors">${select(
      "model",
      "选择已登记模型",
      ready()
        .map((m) => option(m.id, m.name + " · " + m.id))
        .join(""),
    )}
    ${select("profile", "部署配置 Profile (YAML)")}${select("mode", "执行模式", option("rollout", "Rollout 自主推理") + option("dagger", "DAgger 主从接管纠偏") + option("dry-run", "模拟设备 Dry-Run"))}</div>
    <div class="fx-toolbar"><div class="fx-chips" id="fx-summary"></div><small id="fx-count"></small>${button("restore", "恢复 Profile 默认")}${button("reload", "刷新 YAML")}</div>
    <small id="fx-yaml-stale" role="status" hidden>检测到磁盘 YAML 已修改，点击「刷新 YAML」加载最新配置</small>
    <div id="fx-hw-grid" class="fx-hw-grid">${[["station", "工位与 GPU"], ["follower", "从臂 Follower"], ["leader", "主臂 Leader"], ["cameras", "双路相机 (Head / Wrist)"]].map(([id, label]) =>
      `<article id="fx-hw-${id}"><h3>${label}</h3><p id="fx-hw-${id}-text"></p>${id === "cameras" ? '<button type="button" id="fx-hw-autofill-cams" hidden>自动填入已识别相机</button>' : ""}</article>`).join("")}</div>
    <small id="fx-hw-note" hidden></small><small id="fx-hw-errors" hidden></small>
    <div class="fx-warning" id="fx-warning" hidden>Policy 或 Profile 已更改，需重新加载模型。${button("restart", "重启模型服务并应用新配置")}</div>
    <div id="fx-drawer" hidden><nav>${tabs.map((t, i) => `<button data-tab="${i}">${t}</button>`).join("")}</nav><div id="fx-fields"></div><fieldset data-group="6"><legend>等效 CLI 预览</legend><pre id="fx-cli"></pre></fieldset></div></section>
    <section class="panel" id="fx-serve">${title("STEP 1 · SERVE", "模型推理服务台", '<strong class="fx-badge" id="fx-service-state">STOPPED</strong>')}
    <div class="fx-toolbar"><small id="fx-bound-model"></small><span class="fx-badge" id="fx-source"></span></div>
    <div class="fx-service-row">${select("topology", "推理位置", option("local_ipc", "本机推理（IPC）") + option("remote_tcp", "远程推理（TCP）"))}
    <label id="fx-address-field"><span>TCP 推理地址</span><input id="fx-address" placeholder="留空自动发现或分配端口" spellcheck="false"></label>
    <label><span>GPU 设备</span><input id="fx-device" placeholder="自动"></label><div class="fx-toolbar">${button("serve-start", "启动模型服务", "primary-button")}${button("serve-stop", "停止服务")}</div></div>
    ${kpis(
      [
        ["endpoint", "ZMQ 推理端点"],
        ["class", "加载模型类"],
        ["precision", "Kernel / 精度"],
        ["uptime", "驻留时长 / 状态"],
      ],
      "four",
    )}
    <details id="fx-serve-details"><summary>Serve 日志 <small id="fx-serve-feed"></small></summary><pre id="fx-serve-log"></pre></details></section>
    <div class="training-info-note" id="fx-serve-skipped" hidden>当前选中的是 LeRobot / 非 FluxVLA 模型：由工位单进程直接加载权重执行，无需独立 <strong>STEP 1 · SERVE</strong> 推理服务；如需使用 FluxVLA 三步执行舱，请在「模型与审计」登记训练框架为 <strong>FluxVLA</strong> 的模型并在此选中。</div>
    <section class="panel">${title("STEP 2 · ROBOT SESSION", "机械臂多轮实时执行舱", '<strong class="fx-badge" id="fx-phase">未连接</strong>')}
    <div class="fx-toolbar fx-connection">${select("station", "目标工位")}<label class="fx-consent"><input type="checkbox" id="fx-authorize"><span id="fx-consent-text">确认工作区安全，授权连接 180Hz 伺服进程（连接后保持待命，点下方「开始第 N 轮」才执行运动）</span></label>
    ${button("connect", "连接工位并进入待命", "primary-button")}${button("disconnect", "断开机械臂会话")}</div><div id="fx-notice" role="status"></div>
    <div id="fx-legacy" class="fx-fields" hidden><label>运行时长（秒）<input id="fx-legacy-duration" type="number" min="1" max="3600" value="60"></label><label>部署帧率<input id="fx-legacy-fps" type="number" min="1" max="60" value="30"></label></div>
    <div id="fx-instruments">${kpis(
      [
        ["health", "伺服健康度 · Health"],
        ["episode", "当前轮次"],
        ["steps", "本轮步数 / 耗时"],
        ["latency", "推理延迟 / Chunk"],
        ["error", "最大关节跟踪误差"],
        ["stream", "实时流状态 · WebSocket"],
      ],
      "six",
    )}
    <div class="fx-visuals">${camera("head", "全局相机 · Head (cam_high)")}${camera("wrist", "手腕相机 · Wrist (cam_left_wrist)")}<article class="fx-visual"><header>Panthera 6-DoF + 夹爪 实时数字孪生${button("reset-view", "重置视角")}</header><div class="fx-stage" data-cockpit-robot-viewer></div></article></div>
    <article class="fx-wave"><header><strong>7 轴关节轨迹</strong><small>实测 qpos 实线 · 策略目标 target 虚线</small><nav><button data-axis="-1" aria-pressed="true">全部 7 轴</button>${axisButtons}</nav></header><canvas id="fx-chart"></canvas><output id="fx-readout"></output></article></div>
    <article class="fx-dock"><h3>多轮任务指令与回合控制</h3><div class="fx-toolbar"><label class="fx-task"><span>本轮语言指令</span><input id="fx-task" maxlength="512"></label>${button("update", "更新指令")}</div><div class="fx-chips" id="fx-presets"></div>
    <div class="fx-toolbar" id="fx-actions">${button("start", "▶ 开始第 1 轮执行", "primary-button")}${button("end", "■ 结束本轮并归零")}${button("hold", "⚠ 原地急停保持", "fx-danger")}</div>
    <div id="fx-grade" class="fx-toolbar" hidden>${select("grade-episode", "标记回合")}${select(
      "stage",
      "漏斗阶段",
      Object.entries(stages)
        .map(([v, k]) => option(v, k))
        .join(""),
    )}${button("success", "✓ 标记成功")}${button("failure", "✕ 标记失败")}</div><div id="fx-archive-row" class="fx-toolbar fx-archive-row" hidden><div class="fx-chips" id="fx-episodes"></div><small id="fx-archive-hint" class="fx-log-root-hint"></small>${button("archive-eval", "生成 6 帧复盘报告", "fx-bridge-button")}</div></article>
    <details id="fx-runner-details"><summary>Runner 日志 <small id="fx-runner-feed"></small></summary><pre id="fx-runner-log"></pre></details></section></main></div>`;
}

let runtime;
export function cleanupEvalCockpitRuntime() {
  runtime?.preview.dispose();
  runtime?.disposeLogs();
  runtime = null;
}
export function canPatchEvalCockpitInPlace() {
  return (
    !state.evalDetailId
    && runtime?.root === document.querySelector("#eval-cockpit-root")
    && Boolean(runtime)
    && runtime.key === readyKey()
  );
}
export function syncEvalCockpitLiveState() {
  runtime?.sync();
}

export function bindEvalDaggerEvents({ refreshData, renderAndBind, bindLocalAgentToSession }) {
  bindEvalReviewEvents({ refreshData, renderAndBind });
  const root = document.querySelector("#eval-cockpit-root");
  if (!root || !state.currentUser) return;
  const $ = (id) => root.querySelector("#fx-" + id);
  const on = (id, fn) =>
    ($(id).onclick = () =>
      Promise.resolve()
        .then(fn)
        .catch((e) => {
          showToast(e.message);
        }));
  const text = (id, v) => {
    if ($(id).textContent !== String(v)) $(id).textContent = String(v);
  };
  let streamedPhase, streamedIndex, lastTask;
  const preview = mountPreview(root, (packet) => {
    if (job?.id !== packet.jobId || (packet.phase === streamedPhase && packet.episodeIndex === streamedIndex)) return;
    streamedPhase = packet.phase;
    streamedIndex = packet.episodeIndex;
    drawStatus();
  });
  const streams = {};
  const r = { root, key: readyKey(), preview, sync, disposeLogs() {
    for (const stream of Object.values(streams)) stream?.source.close();
  } };
  runtime = r;
  const alive = () => runtime === r && root.isConnected;
  const storageKey = "htstation.explicitDeploymentModel." + state.currentUser.id;
  const profiles = new Map();
  let model,
    base = {},
    edits = {},
    tab = 0,
    job,
    lastJob,
    stationSignature,
    serialSignature;
  let service = { state: "stopped" },
    resident,
    residentPolicy,
    busy = false,
    controlBusy = false,
    gradeBusy = false,
    archiveBusy = false,
    detached = false,
    selectionTouched = false;
  let version = 0,
    profileRequest = 0,
    polling = false,
    lastCheck = 0,
    hydrated,
    loadingProfile = false,
    loadedProfileSha,
    previousPollSha,
    lastHistory,
    logBusy = false;
  const values = () => ({ ...base, ...edits });
  const setEdit = (k, v) => {
    if (v === base[k]) delete edits[k];
    else edits[k] = v;
  };
  const station = () => state.stations.find((s) => s.id === $("station").value);
  const devices = () => station()?.hardwareDevices || station()?.hardwareSnapshot?.devices || [];
  let hwScanning = false;
  let scanFailure;
  const targetId = () => $("station").value || state.boundStationId || state.selectedStationId;
  const targetStation = () => state.stations.find((s) => s.id === targetId());
  const activeOnTarget = (kind) => state.jobs.some((j) => j.stationId === targetId() && j.kind === kind && activeJobStatuses.has(j.status));
  const ownerNote = "部署会话正在占用机械臂和相机，断开会话后可重新检查";
  function hardwareStatus() {
    const target = targetStation();
    return hardwareReadiness({
      station: target, online: !!target && stationStatus(target) !== "offline",
      bound: !!target && target.id === state.boundStationId, mode: $("mode").value, mapping: spec().cameraMapping,
    });
  }
  function drawHardware() {
    const hw = hardwareStatus();
    const scanning = hwScanning || activeOnTarget("hardware.discovery");
    const owned = activeOnTarget("model.deployment");
    const canScan = ["operator", "admin"].includes(state.currentUser.role);
    const failure = scanFailure && scanFailure.stationId === targetId() && scanFailure.checkedAt === targetStation()?.hardwareSummary?.checkedAt;
    const note = owned ? ownerNote : !canScan ? "硬件检查需要操作员或管理员权限" :
      !state.boundStationId ? "点击硬件检查将尝试绑定本机 Agent" : "";
    text("hw-check", scanning ? "检测中…" : "硬件检查");
    $("hw-check").disabled = scanning || owned || !canScan;
    $("hw-check").title = note;
    text("hw-note", note);
    $("hw-note").hidden = !note;
    text("hw-badge", scanning ? "检测中…" : failure ? "检查未完成" : hw.label);
    $("hw-badge").dataset.state = scanning ? "loading" : failure ? "warning" : hw.state;
    for (const [id, card] of Object.entries(hw.cards)) {
      $("hw-" + id).dataset.state = card.state;
      text("hw-" + id + "-text", card.text);
    }
    $("hw-autofill-cams").hidden = !hw.autofill;
    $("hw-autofill-cams").disabled = scanning || owned || !canScan || loadingProfile;
    const diagnostics = [failure && scanFailure.message, ...hw.errors].filter(Boolean).join(" · ");
    text("hw-errors", diagnostics);
    $("hw-errors").hidden = !diagnostics;
  }
  async function checkHardware() {
    if ($("hw-check").disabled) return;
    hwScanning = true;
    scanFailure = null;
    drawStatus();
    const noAgent = "未检测到在线本机工位 Agent，请确认 start-agent.sh 已运行";
    try {
      if (!state.boundStationId && bindLocalAgentToSession) {
        await bindLocalAgentToSession();
        await refreshData({ silent: true });
        if (!alive()) return;
        stationOptions();
      }
      const target = targetStation();
      if (!target || stationStatus(target) === "offline" || (state.currentUser.role === "operator" && !state.boundStationId)) throw new Error(noAgent);
      if (activeOnTarget("model.deployment")) throw new Error(ownerNote);
      let polled = await api.scanHardware(target.id);
      const deadline = Date.now() + 15000;
      while (!["completed", "failed", "cancelled"].includes(polled.status)) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        if (!alive()) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("等待硬件检查超时，结果将在工位上报后更新");
        polled = await api.getJob(polled.id, { signal: AbortSignal.timeout(remaining) });
      }
      const result = await refreshData({ silent: true });
      if (!alive()) return;
      if (polled.status !== "completed") throw new Error(polled.error?.message || (polled.status === "cancelled" ? "硬件检查已取消" : "硬件检查失败"));
      if (result?.ok === false) throw new Error("硬件检查已完成，暂时无法读取工位结果");
      const hw = hardwareStatus();
      showToast(hw.state !== "ready" ? "硬件检查需确认：" + hw.reason : $("mode").value === "dry-run" ? "模拟设备就绪" : "硬件检查通过：机械臂与双路相机均已就绪");
    } catch (e) {
      if (alive()) {
        const message = e.name === "TimeoutError" ? "等待硬件检查超时，结果将在工位上报后更新" : e.message;
        scanFailure = { stationId: targetId(), checkedAt: targetStation()?.hardwareSummary?.checkedAt, message };
        showToast(message);
      }
    } finally {
      hwScanning = false;
      if (alive()) drawStatus();
    }
  }
  const serials = () =>
    devices()
      .filter((d) => d.kind === "camera" && d.ready)
      .map((d) => d.serialNumber)
      .filter(Boolean);
  const spec = () => {
    const v = values(),
      custom = { ...edits };
    const fps = v["robot.control_hz"] || 30;
    const maxSteps = v["session.max_steps"] || 600;
    const duration = Math.max(1, Math.min(3600, maxSteps / fps));
    if (Math.round(duration * fps) !== maxSteps) custom["session.max_steps"] = maxSteps;
    delete custom["cameras.head_serial"];
    delete custom["cameras.wrist_serial"];
    return {
      modelId: model?.id,
      stationId: $("station").value,
      task: $("task").value.trim(),
      confirmMotion: $("authorize").checked,
      fps,
      maxSteps,
      duration,
      cameraMapping: { head: String(v["cameras.head_serial"] || ""), wrist: String(v["cameras.wrist_serial"] || "") },
      serveMode: $("topology").value,
      ...($("topology").value === "remote_tcp" && { endpoint: $("address").value.trim() }),
      device: $("device").value.trim(),
      fluxvlaSpec: {
        cockpitSession: true,
        mode: $("mode").value === "dagger" ? "dagger" : "rollout",
        dryRun: $("mode").value === "dry-run",
        profile: $("profile").value,
        configOverrides: custom,
        inferenceMode: v["trajectory.inference_mode"],
        rtcMethod: v["trajectory.rtc_method"],
        rtcUseVjp: v["trajectory.rtc_use_vjp"],
        returnToZeroOnExit: v["robot.return_to_zero_on_exit"],
      },
    };
  };
  const policyKey = (b) =>
    JSON.stringify([
      b.modelId,
      b.stationId,
      b.serveMode,
      b.endpoint,
      b.device,
      b.fluxvlaSpec.profile,
      Object.entries(b.fluxvlaSpec.configOverrides)
        .filter(([k]) => k.startsWith("policy."))
        .sort(),
    ]);
  const policyValues = () => Object.fromEntries(Object.entries(values()).filter(([key]) => key.startsWith("policy.")));
  const dirty = () => resident && (policyKey(resident) !== policyKey(spec()) ||
    JSON.stringify(residentPolicy) !== JSON.stringify(policyValues()));
  function drawer(open) {
    $("drawer").hidden = !open;
    $("drawer-toggle").setAttribute("aria-expanded", String(open));
    text("drawer-toggle", open ? "▲ 收起详细配置" : "▼ 展开详细配置");
  }
  function displayTab() {
    root.querySelectorAll("[data-tab]").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.tab === tab)));
    root.querySelectorAll("[data-group]").forEach((g) => (g.hidden = tab !== 0 && +g.dataset.group !== tab));
  }
  function drawFields() {
    if (hydrated) for (const [k, v] of Object.entries(constraints(values(), $("mode").value))) setEdit(k, v);
    $("fields").innerHTML = configFields(values(), $("mode").value, serials());
    displayTab();
    summary();
  }
  function summary() {
    const v = values(),
      b = spec(),
      fx = b.fluxvlaSpec;
    const chips = [
      v["policy.model"],
      [v["policy.kernel_backend"] || "默认 Kernel", v["policy.param_dtype"]].join(" / "),
      $("mode").value,
      `RTC · ${fx.inferenceMode} · ${fx.rtcMethod} · H${v["trajectory.horizon"]}/E${v["trajectory.execute_steps"]}`,
      `${String(v["robot.control_mode"] || "—").toUpperCase()} · ${b.fps}/180 Hz`,
      fx.returnToZeroOnExit ? "结束回零" : "原地保持",
      `Head …${b.cameraMapping.head.slice(-4)} / Wrist …${b.cameraMapping.wrist.slice(-4)}`,
      `单轮 ${+(b.maxSteps / b.fps).toFixed(1)} s`,
    ];
    $("summary").innerHTML =
      isFlux(model) && hydrated ? chips.map((c) => `<span>${esc(c || "—")}</span>`).join("") : "";
    text("count", `已自定义 ${Object.keys(edits).length} 项覆盖`);
    text("bound-model", model ? model.name + " · " + fx.profile : "请选择模型");
    if (model) text("cli", cliPreview(b, model, b.endpoint || (!dirty() && service.endpoint) || "<policy-endpoint>", activeProfile()));
    root
      .querySelectorAll("[data-serial]")
      .forEach((el) => (el.textContent = b.cameraMapping[el.dataset.serial] || "—"));
    drawStatus();
  }
  function drawStatus() {
    drawHardware();
    const flux = isFlux(model),
      hasJob = !!job,
      phase = job?.status === "stopping" ? "stopping" : streamedPhase || job?.runtime?.phase,
      pending = job?.runtime?.pendingControl;
    const cameras = cameraSettings(values(), devices());
    const cameraError = flux && hydrated && $("mode").value !== "dry-run" ? cameras.error : "";
    text("exposure-info", cameraError || `${cameras.head.info}　/　${cameras.wrist.info}`);
    $("exposure-info").classList.toggle("fx-camera-error", !!cameraError);
    for (const button of $("fields").querySelectorAll("[data-sync-from]")) {
      button.disabled = hasJob || busy || !hydrated || !cameras.canSync;
    }
    const isDirty = dirty(),
      label =
        { ready: "READY", loading: "WARMING UP", stopping: "STOPPING", failed: "FAILED", stopped: "STOPPED" }[
          service.state
        ] || "STOPPED";
    text("service-state", label);
    $("service-state").dataset.state = service.state;
    $("warning").hidden = !isDirty;
    const reused = service.managed === false && ["ready", "loading"].includes(service.state);
    $("address-field").hidden = $("topology").value !== "remote_tcp";
    text("source", reused ? "服务来源 · 自动复用" : service.managed && service.state !== "stopped" ? "服务来源 · 平台托管" : "服务来源 · 待确认");
    $("restart").disabled = hasJob || busy || reused || loadingProfile;
    $("serve-start").disabled =
      !flux || !hydrated || busy || loadingProfile || isDirty || ["loading", "stopping", "ready"].includes(service.state);
    text("serve-stop", reused ? "断开连接" : "停止服务");
    $("serve-stop").disabled = busy || hasJob || ["stopped", "stopping"].includes(service.state);
    const activeValues = resident ? residentPolicy : values();
    text(
      "precision",
      [
        activeValues["policy.kernel_backend"] || "默认 Kernel",
        activeValues["policy.param_dtype"],
      ]
        .filter(Boolean)
        .join(" / ") || "—",
    );
    text("endpoint", service.endpoint || "—");
    text("class", service.modelClass || base["policy.model"] || "—");
    text(
      "uptime",
      service.startedAt
        ? Math.max(0, Math.floor((Date.now() - Date.parse(service.startedAt)) / 1000)) + " s · " + label
        : label,
    );
    serveLogs();
    text("phase", phaseNames[phase] || phase || "未连接");
    text(
      "consent-text",
      flux
        ? "确认工作区安全，授权连接 180Hz 伺服进程（连接后保持待命，点下方「开始第 N 轮」才执行运动）"
        : "确认工作区安全，授权启动 LeRobot 单轮部署并立即执行运动。",
    );
    $("connect").disabled =
      !state.boundStationId ||
      !model ||
      hasJob ||
      busy ||
      !$("authorize").checked ||
      !$("station").value ||
      !$("task").value.trim() ||
      !!cameraError ||
      (flux && (!hydrated || loadingProfile || service.state !== "ready" || isDirty));
    text("connect", flux ? "连接工位并进入待命" : "启动 LeRobot 单轮部署");
    $("disconnect").disabled = !hasJob || job.status === "stopping";
    const cockpit = job?.spec.fluxvlaSpec?.cockpitSession === true;
    $("start").disabled = !cockpit || phase !== "standby" || !!pending || controlBusy;
    $("end").disabled = !cockpit || phase !== "running" || !!pending || controlBusy;
    $("hold").disabled = !cockpit || !["running", "homing"].includes(phase);
    $("update").disabled = !job || !(cockpit || job.spec.fluxvlaSpec?.multiTurn) || !!pending || controlBusy;
    text("start", `▶ 开始第 ${(streamedIndex ?? job?.runtime?.episodeIndex ?? 0) + 1} 轮执行`);
    text(
      "end",
      ((phase === "running" ? job.runtime?.episodeOptions?.returnToZeroOnExit : null) ??
        values()["robot.return_to_zero_on_exit"])
        ? "■ 结束本轮并归零"
        : "■ 结束本轮原地保持",
    );
    for (const id of ["model", "station", "mode", "topology", "address", "device", "profile", "restore"])
      $(id).disabled = hasJob || busy || (!flux && ["mode", "profile", "restore"].includes(id));
    $("fields").inert = busy;
    for (const field of $("fields").querySelectorAll("[data-config]")) {
      field.dataset.locked ??= String(field.disabled);
      const episodeOption = [
        "session.max_steps",
        "robot.return_to_zero_on_exit",
        "robot.open_gripper_on_start",
      ].includes(field.dataset.config);
      field.disabled =
        field.dataset.locked === "true" || (hasJob && !(cockpit && phase === "standby" && episodeOption));
    }
    $("profile").disabled ||= loadingProfile;
    $("reload").disabled = $("profile").disabled || !$("profile").value;
    $("station").disabled ||= hwScanning;
    $("connect").disabled ||= hwScanning;
    $("authorize").disabled = hasJob;
    $("legacy").hidden = flux || !model;
    $("serve").hidden = $("instruments").hidden = $("actions").hidden = $("drawer-toggle").hidden = !flux;
    $("serve-skipped").hidden = flux || !model;
    const failedSession = !hasJob && lastJob?.status === "failed" && lastJob.stationId === $("station").value &&
      lastJob.spec.modelId === model?.id;
    text(
      "notice",
      !model
        ? "暂无已登记的就绪模型"
        : !state.boundStationId
          ? "请在目标工位登录并绑定 Station Agent。"
          : flux && !hydrated
            ? loadingProfile
              ? "正在读取部署 Profile…"
              : "请选择可读取的部署 Profile。"
            : cameraError && !hasJob
              ? cameraError
              : failedSession
                ? `上次会话失败：${lastJob.error?.message || "请查看 Runner 日志"}`
                : "",
    );
  }
  async function pollService(force = false) {
    if (
      !alive() ||
      !isFlux(model) ||
      !hydrated ||
      busy ||
      polling ||
      detached ||
      (!force && Date.now() - lastCheck < 1900)
    )
      return;
    const b = resident || spec(),
      policy = resident ? residentPolicy : policyValues(),
      token = version;
    polling = true;
    lastCheck = Date.now();
    try {
      const result = await api.modelService("status", b);
      if (!alive() || token !== version || busy) return;
      service = result;
      if (result.state === "ready") {
        resident = b;
        residentPolicy = policy;
      } else if (["stopped", "failed"].includes(result.state)) resident = null;
    } catch (e) {
      if (alive() && token === version) service = { state: "failed", message: e.message };
    } finally {
      polling = false;
      if (alive()) drawStatus();
    }
  }
  async function serve(action) {
    if (busy) return;
    const b = spec(),
      old = resident || b;
    const reused = service.managed === false;
    busy = true;
    ++version;
    detached = false;
    if (action !== "stop") {
      $("serve-details").open = true;
      service = { state: "loading", message: b.endpoint ? `正在探测 ${b.endpoint}…` : "正在准备模型服务…" };
    }
    drawStatus();
    try {
      if (action !== "start") {
        service = await api.modelService("stop", old);
        resident = null;
        detached = action === "stop" && reused && old.serveMode === "remote_tcp";
        if (action === "restart") {
          const deadline = Date.now() + 60000;
          while (service.state === "stopping" && alive()) {
            if (Date.now() > deadline) throw new Error("等待模型服务停止超时");
            await new Promise((done) => setTimeout(done, 500));
            service = await api.modelService("status", old);
          }
        }
      }
      if (action !== "stop" && alive()) {
        service = await api.modelService("start", b);
        resident = b;
        residentPolicy = policyValues();
      }
    } catch (e) {
      service = { state: "failed", message: e.message };
      showToast(e.message);
    } finally {
      lastCheck = 0;
      busy = false;
      if (alive()) summary();
    }
  }
  function activeProfile(path = $("profile").value) {
    const registered = model?.fluxvlaSpec?.profile || model?.deploymentProfile?.relativePath;
    return (
      profiles.get(path) ||
      (model?.deploymentProfile && (!path || registered === path) ? model.deploymentProfile : null)
    );
  }
  function applyServingDefaults(profile = activeProfile()) {
    const target = resolveServingTarget({ model, profile, profilePath: $("profile").value });
    $("topology").value = target.serveMode;
    $("address").value = target.endpoint;
  }
  function chooseProfile(profile, resetTask = true) {
    const path = $("profile").value;
    hydrated = !!profile?.sections;
    if (hydrated && !job) profiles.set(path, profile);
    loadedProfileSha = profile?.sha256;
    $("yaml-stale").hidden = true;
    const defaultTask = base["session.instruction"] || model?.taskName || "";
    base = { ...flatten(profile?.sections), ...registrationPolicy(model, profile, path) };
    base["policy.checkpoint"] = model?.checkpointPath || base["policy.checkpoint"];
    if (resetTask) edits = {};
    else {
      for (const [key, value] of Object.entries(edits)) setEdit(key, value);
    }
    if (resetTask || (!job && $("task").value === defaultTask)) {
      $("task").value = base["session.instruction"] || model?.taskName || "";
    }
    if (!selectionTouched && !resident && !job) applyServingDefaults(profile);
    ++version;
    lastCheck = 0;
    drawFields();
  }
  function profileOptions(selected) {
    const paths = [
      ...new Set([selected, model?.fluxvlaSpec?.profile, ...profiles.keys()].filter(Boolean)),
    ];
    $("profile").innerHTML = paths.map((p) => option(p, p, p === selected)).join("");
  }
  function selectModel(id) {
    ++profileRequest;
    loadingProfile = false;
    previousPollSha = null;
    model = ready().find((m) => m.id === id);
    resident = null;
    service = { state: "stopped" };
    detached = false;
    $("model").value = id || "";
    $("authorize").checked = false;
    const fx = model?.fluxvlaSpec || {};
    $("mode").value = fx.dryRun ? "dry-run" : fx.mode || "rollout";
    selectionTouched = false;
    const path = fx.profile || model?.deploymentProfile?.relativePath || fallbackProfile;
    profileOptions(path);
    chooseProfile(model?.deploymentProfile || activeProfile(path));
    drawer(false);
  }
  function stationOptions() {
    const list = state.stations.filter(
      (s) =>
        (!state.boundStationId || s.id === state.boundStationId) &&
        (stationStatus(s) !== "offline" ||
          state.jobs.some(
            (j) => j.stationId === s.id && j.kind === "model.deployment" && activeJobStatuses.has(j.status),
          )) &&
        s.capabilities?.some((c) => ["lerobot.deployment", "lerobot.rollout", "fluxvla.deployment"].includes(c)),
    );
    const signature = JSON.stringify(list.map((s) => [s.id, s.name]));
    if (signature === stationSignature) return;
    stationSignature = signature;
    const selected = $("station").value || state.boundStationId || state.selectedStationId;
    $("station").innerHTML = list.map((s) => option(s.id, s.name + " · " + s.id, s.id === selected)).join("");
  }
  const archiveTargetJob = () =>
    job ||
    lastJob ||
    state.jobs.find(
      (j) =>
        j.kind === "model.deployment" &&
        (!model || j.spec?.modelId === model.id) &&
        (!$("station").value || j.stationId === $("station").value),
    ) ||
    null;
  function syncModeTabs() {
    const onHistory = state.evalCockpitTab === "history";
    $("live-tab").classList.toggle("active", !onHistory);
    $("live-tab").setAttribute("aria-selected", String(!onHistory));
    $("history-tab").classList.toggle("active", onHistory);
    $("history-tab").setAttribute("aria-selected", String(onHistory));
    $("live").hidden = onHistory;
    $("history").hidden = !onHistory;
  }
  function episodes() {
    const targetJob = archiveTargetJob();
    const rows = (lastJob || targetJob)?.runtime?.episodes || [];
    const gradeJob = lastJob || targetJob;
    const grade = (ep) =>
      gradeJob &&
      state.evalRuns.find(
        (run) => run.parameters?.deploymentJobId === gradeJob.id && run.parameters?.episodeIndex === ep.episodeIndex,
      );
    const remaining = rows.filter((ep) => !grade(ep));
    const opts = remaining
      .map((ep) => option(ep.episodeIndex, "#" + ep.episodeIndex))
      .reverse()
      .join("");
    if ($("grade-episode").dataset.options !== opts) {
      $("grade-episode").dataset.options = opts;
      $("grade-episode").innerHTML = opts;
    }
    $("grade").hidden = !remaining.length;
    $("success").disabled = $("failure").disabled = gradeBusy;
    $("episodes").innerHTML = rows
      .map((ep) => {
        const g = grade(ep);
        return `<span>#${esc(ep.episodeIndex)} ${g ? (g.successRate ? "成功" : "失败") + " · " + esc(stages[g.parameters.stage] || "") : "待标记"} (${esc(ep.durationS)}s)</span>`;
      })
      .join("");
    const canManage = ["admin", "operator"].includes(state.currentUser?.role);
    const hasSession = Boolean(targetJob) || rows.length > 0;
    const defaultDir = hasSession ? deriveCockpitArchiveSourceDir({ job: targetJob, values: values() }) : "";
    $("archive-row").hidden = !hasSession;
    $("archive-eval").hidden = !canManage;
    $("archive-eval").disabled = archiveBusy || !canManage || !hasSession || !(targetJob?.spec?.modelId || model?.id);
    text("archive-eval", archiveBusy ? "正在生成复盘…" : "生成 6 帧复盘报告");
    text(
      "archive-hint",
      defaultDir
        ? `录制目录：${defaultDir}${rows.length ? ` · 已记录 ${rows.length} 轮` : ""}`
        : rows.length
          ? `已记录 ${rows.length} 轮实测轨迹`
          : "",
    );
  }
  function paintLog(kind, lines) {
    const element = $(kind + "-log");
    const follow = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
    const value = lines.filter(Boolean).join("\n") || "暂无日志";
    if (element.textContent === value) return;
    element.textContent = value;
    if (follow) element.scrollTop = element.scrollHeight;
  }
  function watchLog(kind, id) {
    if (!$(kind + "-details").open || !globalThis.EventSource) id = null;
    if ((streams[kind]?.id ?? null) === id) return streams[kind];
    streams[kind]?.source.close();
    streams[kind] = null;
    text(kind + "-feed", "");
    if (!id) return null;
    const source = api.logStream(kind === "runner" ? "jobs" : "model-services", id);
    const stream = { id, source };
    streams[kind] = stream;
    source.onmessage = ({ data }) => {
      if (!alive() || streams[kind] !== stream) return;
      stream.lines = JSON.parse(data);
      text(kind + "-feed", "· 实时");
      if (kind === "serve") serveLogs();
      else paintLog(kind, stream.lines);
    };
    source.onerror = () => {
      if (!alive() || streams[kind] !== stream) return;
      stream.lines = null;
      text(kind + "-feed", "· 轮询更新");
      // A closed stream falls back to status/events until the panel is reopened.
    };
    return stream;
  }
  function serveLogs() {
    const stream = watchLog("serve", service.logId && ["loading", "ready"].includes(service.state) ? service.logId : null);
    paintLog("serve", [...(stream?.lines || service.logs || []), service.message]);
  }
  async function logs() {
    const stream = watchLog("runner", job?.id || null);
    if (stream?.lines || logBusy || !$("runner-details").open) return;
    if (!lastJob) return paintLog("runner", []);
    const id = lastJob.id;
    logBusy = true;
    try {
      const events = await api.getJobEvents(id);
      if (alive() && lastJob?.id === id && !streams.runner?.lines)
        paintLog("runner", events.map((e) => e.message || e.type));
    } catch (e) {
      if (alive() && lastJob?.id === id && !streams.runner?.lines) paintLog("runner", [e.message]);
    } finally {
      logBusy = false;
    }
  }
  function sync() {
    if (!alive()) return;
    stationOptions();
    const active = state.jobs.find(
      (j) => j.kind === "model.deployment" && j.stationId === $("station").value && activeJobStatuses.has(j.status),
    );
    const attaching = active && active.id !== job?.id;
    const leavingSnapshot = !active && job?.spec.effectiveConfig?.sections;
    if (attaching || !active) streamedPhase = streamedIndex = undefined;
    job = active;
    if (job) lastJob = job;
    else if (lastJob) lastJob = state.jobs.find((j) => j.id === lastJob.id) || lastJob;
    const current = ready().find((m) => m.id === model?.id);
    if (
      !active &&
      !selectionTouched &&
      !busy &&
      !resident &&
      ((!model?.servingDefaults && current?.servingDefaults) || (!model?.deploymentProfile && current?.deploymentProfile))
    ) {
      model = current;
      applyServingDefaults();
      ++version;
      lastCheck = 0;
    }
    if (attaching) {
      if (model?.id !== job.spec.modelId) selectModel(job.spec.modelId);
      const fx = job.spec.fluxvlaSpec || {};
      const path = fx.profile || $("profile").value;
      profileOptions(path);
      $("mode").value = fx.dryRun ? "dry-run" : fx.mode || "rollout";
      const frozen = job.spec.effectiveConfig;
      const profile = frozen?.sections ? { sections: frozen.sections, sha256: frozen.profileSha256,
        explicitPolicyKeys: Object.keys(frozen.sections.policy) } : activeProfile(path);
      chooseProfile(profile);
      if (!profile?.sections && isFlux(model)) {
        const id = job.id;
        api.getFluxvlaProfiles({profile:path}).then(({selected}) => {
          if (alive() && job?.id === id && selected) chooseProfile(selected, false);
        }).catch((err) => { if (alive() && job?.id === id) showToast(err.message); });
      }
      edits = { ...fx.configOverrides };
      const deployed = {
        "robot.control_hz": fx.configOverrides?.["robot.control_hz"] ?? job.spec.fps,
        "session.max_steps": fx.configOverrides?.["session.max_steps"] ?? Math.round(job.spec.fps * job.spec.duration),
        "robot.return_to_zero_on_exit": fx.configOverrides?.["robot.return_to_zero_on_exit"] ?? fx.returnToZeroOnExit,
        "trajectory.inference_mode": fx.configOverrides?.["trajectory.inference_mode"] ?? fx.inferenceMode,
        "trajectory.rtc_method": fx.configOverrides?.["trajectory.rtc_method"] ?? fx.rtcMethod,
        "trajectory.rtc_use_vjp": fx.configOverrides?.["trajectory.rtc_use_vjp"] ?? fx.rtcUseVjp,
        "cameras.head_serial": job.spec.resolvedCameras?.head,
        "cameras.wrist_serial": job.spec.resolvedCameras?.wrist,
      };
      for (const [k, v] of Object.entries(deployed)) if (v != null) setEdit(k, v);
      const ep = job.runtime?.episodeOptions || {};
      for (const [k, v] of [
        ["session.max_steps", ep.maxSteps],
        ["robot.return_to_zero_on_exit", ep.returnToZeroOnExit],
        ["robot.open_gripper_on_start", ep.openGripperOnStart],
      ]) {
        if (v !== undefined) setEdit(k, v);
      }
      lastTask = job.runtime?.currentTask || job.spec.task;
      $("task").value = lastTask;
      $("topology").value = job.spec.serveMode && job.spec.serveMode !== "local_ipc" ? "remote_tcp" : "local_ipc";
      $("address").value = fx.endpoint || "";
      $("device").value = job.spec.device || "";
      drawer(false);
      drawFields();
    } else if (leavingSnapshot && activeProfile()) {
      chooseProfile(activeProfile(), false);
    } else if (
      !hydrated &&
      current?.deploymentProfile?.sections &&
      !loadingProfile &&
      $("profile").value === (current.fluxvlaSpec?.profile || current.deploymentProfile.relativePath)
    ) {
      model = current;
      chooseProfile(current.deploymentProfile, !job);
    }
    const disk = current?.deploymentProfile;
    if (!job && !loadingProfile && disk?.sha256 && $("profile").value === (current.fluxvlaSpec?.profile || disk.relativePath)) {
      // A manual read can be newer than the last /models poll. Wait for it to catch up.
      if (disk.sha256 !== previousPollSha) {
        previousPollSha = null;
        const changed = disk.sha256 !== loadedProfileSha;
        $("yaml-stale").hidden = !changed;
        if (changed && !resident && !busy && !Object.keys(edits).length) {
          model = current;
          chooseProfile(disk, false);
          showToast("检测到磁盘 YAML 已更新，已自动同步");
        }
      }
    } else if (job) $("yaml-stale").hidden = true;
    if (job?.runtime?.currentTask && job.runtime.currentTask !== lastTask) {
      if (document.activeElement !== $("task") && $("task").value === lastTask) $("task").value = job.runtime.currentTask;
      lastTask = job.runtime.currentTask;
    }
    const sig = JSON.stringify(serials().sort());
    if (serialSignature !== sig) {
      serialSignature = sig;
      for (const role of ["head", "wrist"]) {
        const key = "cameras." + role + "_serial";
        const field = $("fields").querySelector(`[data-config="${key}"]`);
        if (!field) continue;
        const current = values()[key];
        const choices = [...new Set([current, ...serials()].filter(Boolean))];
        field.innerHTML = choices.map((v) => option(v, v, v === current)).join("");
      }
    }
    // Agent 领取任务前还没有可订阅的预览，等 Runner 连接成功再打开实时流。
    r.preview.attach(job?.spec.fluxvlaSpec?.cockpitSession && job.status === "running" ? job.id : null);
    syncModeTabs();
    episodes();
    drawStatus();
    void pollService();
    void logs();
    text("history-tab", `评测分析与历史复盘 (${state.evalRuns.length})`);
    const historySig = JSON.stringify([
      state.evalRuns,
      state.jobs.filter((j) => ["model.deployment", "eval.analysis"].includes(j.kind)),
    ]);
    if (!$("history").hidden && lastHistory !== historySig && !$("history").contains(document.activeElement)) {
      lastHistory = historySig;
      $("history").innerHTML = renderEvalReviewSection();
      bindEvalReviewEvents({ refreshData, renderAndBind });
    }
  }
  async function control(command) {
    if (!job) return;
    const b = spec(),
      payload =
        command === "start_episode"
          ? {
              task: b.task,
              maxSteps: b.maxSteps,
              returnToZeroOnExit: b.fluxvlaSpec.returnToZeroOnExit,
              openGripperOnStart: values()["robot.open_gripper_on_start"],
            }
          : command === "update_task"
            ? { task: b.task }
            : {};
    controlBusy = true;
    drawStatus();
    try {
      await api.controlLerobotJob(job.id, command, payload);
      await refreshData({ silent: true });
    } finally {
      controlBusy = false;
      if (alive()) drawStatus();
    }
  }
  async function grade(success) {
    if (gradeBusy) return;
    const ep = lastJob?.runtime?.episodes?.find((e) => e.episodeIndex === +$("grade-episode").value);
    if (!ep) return;
    const stage = $("stage").value,
      fx = lastJob.spec.fluxvlaSpec;
    gradeBusy = true;
    episodes();
    try {
      await api.createEvalRun({
        modelId: lastJob.spec.modelId,
        stationId: lastJob.stationId,
        taskName: ep.task,
        name: `${lastJob.spec.modelName} · #${ep.episodeIndex}`,
        mode: fx.dryRun ? "sim" : fx.mode === "dagger" ? "dagger" : "real",
        parameters: {
          deploymentJobId: lastJob.id,
          episodeIndex: ep.episodeIndex,
          stage,
          directory: ep.directory,
          durationS: ep.durationS,
        },
        funnelSummary: { [stage]: 1 },
        rollouts: [
          {
            episodeIndex: ep.episodeIndex,
            task: ep.task,
            success,
            humanSteps: ep.humanSteps,
            zeroInterventionSuccess: success && (ep.humanSteps === 0 || fx.mode === "rollout"),
            totalSteps: ep.steps,
            funnelStage: stage,
          },
        ],
      });
      await refreshData({ silent: true });
    } finally {
      gradeBusy = false;
      if (alive()) episodes();
    }
  }
  $("model").onchange = () => {
    lastJob = null;
    sessionStorage.setItem(storageKey, $("model").value);
    selectModel($("model").value);
    sync();
  };
  async function readProfile(refresh) {
    const path = $("profile").value,
      token = ++profileRequest;
    ++version;
    loadingProfile = true;
    if (!refresh) hydrated = false;
    drawStatus();
    try {
      const result = await api.getFluxvlaProfiles({ profile: path });
      if (alive() && profileRequest === token && !job) {
        const changed = result.selected.sha256 !== loadedProfileSha;
        const polled = ready().find((m) => m.id === model.id)?.deploymentProfile?.sha256;
        previousPollSha = polled !== result.selected.sha256 ? polled : null;
        if (!refresh && !resident) selectionTouched = false;
        chooseProfile(result.selected, !refresh);
        detached = false;
        if (refresh) showToast(changed ? "已重新读取最新 YAML 配置" : "YAML 内容未变化");
      }
    } catch (e) {
      if (alive() && profileRequest === token) {
        if (!refresh && !job) chooseProfile(null);
        showToast(e.message);
      }
    } finally {
      if (alive() && profileRequest === token) {
        loadingProfile = false;
        sync();
      }
    }
  }
  $("profile").onchange = () => readProfile(false);
  on("reload", () => readProfile(true));
  $("fields").onclick = ({ target }) => {
    if (!target.dataset.syncFrom || job || busy || !hydrated) return;
    try {
      const changes = syncCameraExposure(cameraSettings(values(), devices()), target.dataset.syncFrom);
      for (const [key, value] of Object.entries(changes)) setEdit(key, value);
      drawFields();
      showToast("已同步曝光时长和增益，下次连接生效");
    } catch (error) {
      showToast(error.message);
    }
  };
  $("fields").onchange = ({ target }) => {
    const { config: k, type } = target.dataset;
    if (!k) return;
    const v =
      target.value === "" && type === "number"
        ? k === "cameras.power_line_frequency"
          ? base[k]
          : null
        : type === "number"
          ? Number(target.value)
          : type === "boolean"
            ? target.value === "true"
            : target.value;
    setEdit(k, v);
    // Keep the sync button mounted when clicking it commits a camera input on blur.
    if (k.startsWith("cameras.")) summary();
    else drawFields();
  };
  $("mode").onchange = () => {
    $("authorize").checked = false;
    drawFields();
  };
  for (const key of ["station", "device", "topology", "address"])
    $(key).onchange = () => {
      version++;
      selectionTouched = true;
      resident = null;
      service = { state: "stopped" };
      detached = false;
      lastCheck = 0;
      $("authorize").checked = false;
      sync();
      summary();
    };
  $("authorize").onchange = drawStatus;
  $("task").oninput = summary;
  root.querySelectorAll("[data-tab]").forEach(
    (b) =>
      (b.onclick = () => {
        tab = +b.dataset.tab;
        displayTab();
      }),
  );
  on("drawer-toggle", () => drawer($("drawer").hidden));
  on("hw-check", checkHardware);
  on("hw-autofill-cams", () => {
    const mapping = hardwareStatus().autofill;
    if (!mapping || $("hw-autofill-cams").disabled) return;
    for (const [role, serial] of Object.entries(mapping)) setEdit("cameras." + role + "_serial", serial);
    drawFields();
  });
  on("restore", () => {
    edits = {};
    drawFields();
  });
  on("serve-start", () => serve("start"));
  on("serve-stop", () => serve("stop"));
  on("restart", () => serve("restart"));
  async function archiveEval() {
    if (archiveBusy) return;
    const targetJob = archiveTargetJob();
    const defaultDir = deriveCockpitArchiveSourceDir({ job: targetJob, values: values() });
    const prompted = window.prompt(
      "确认用于生成 6 帧复盘报告的本地 Rollout 目录路径（若创建了子目录可在此修改）：",
      defaultDir,
    );
    if (prompted === null) return;
    const sourceDir = prompted.trim();
    if (!sourceDir) {
      showToast("请填写有效的本地 Rollout 目录路径");
      return;
    }
    const targetModel =
      state.modelAssets.find((m) => m.id === (targetJob?.spec?.modelId || model?.id)) || model;
    const payload = buildCockpitArchivePayload({
      sourceDir,
      job: targetJob,
      model: targetModel,
      station: station(),
    });
    if (!payload.modelId) {
      showToast("请先选择对应的已登记模型");
      return;
    }
    archiveBusy = true;
    episodes();
    try {
      const created = await api.analyzeEvalRun(payload);
      if (created?.id) {
        state.jobs = [created, ...state.jobs.filter((j) => j.id !== created.id)];
      }
      state.evalDetailId = "";
      state.evalCockpitTab = "history";
      if (alive()) {
        syncModeTabs();
        sync();
      }
      await refreshData({ silent: true });
      if (alive()) sync();
      showToast(`已启动 6 帧复盘分析任务${created?.id ? ` ${created.id}` : ""}，完成后将自动生成评测批次`);
    } finally {
      archiveBusy = false;
      if (alive()) episodes();
    }
  }
  on("live-tab", () => {
    state.evalCockpitTab = "live";
    syncModeTabs();
  });
  on("history-tab", () => {
    state.evalCockpitTab = "history";
    syncModeTabs();
    sync();
  });
  on("connect", async () => {
    const b = spec();
    if (!b.confirmMotion || job || busy) return;
    busy = true;
    drawStatus();
    try {
      const created = await api.createDeployment(
        isFlux(model)
          ? b
          : {
              modelId: b.modelId,
              stationId: b.stationId,
              task: b.task,
              confirmMotion: true,
              fps: Number($("legacy-fps").value),
              duration: Number($("legacy-duration").value),
            },
      );
      state.jobs = [created, ...state.jobs.filter((j) => j.id !== created.id)];
      $("authorize").checked = false;
      if (alive()) sync();
      await refreshData({ silent: true });
    } finally {
      busy = false;
      if (alive()) drawStatus();
    }
  });
  on("disconnect", async () => {
    if (job) await api.stopJob(job.id);
    await refreshData({ silent: true });
  });
  for (const [id, cmd] of [
    ["start", "start_episode"],
    ["end", "end_episode"],
    ["hold", "emergency_hold"],
    ["update", "update_task"],
  ])
    on(id, () => control(cmd));
  on("success", () => grade(true));
  on("failure", () => grade(false));
  on("archive-eval", archiveEval);
  $("runner-details").ontoggle = logs;
  $("serve-details").ontoggle = serveLogs;
  const presets = [
    ...new Set(
      [
        ...ready().map((m) => m.taskName),
        "Pick up the apple and place it on the white plate.",
        "Pick the white cylindrical bottle up and set it onto the blue pad",
      ].filter(Boolean),
    ),
  ];
  $("presets").innerHTML = presets.map((t) => `<button data-task="${esc(t)}">${esc(t)}</button>`).join("");
  $("presets").onclick = (e) => {
    if (e.target.dataset.task) {
      $("task").value = e.target.dataset.task;
      summary();
    }
  };
  stationOptions();
  const id = sessionStorage.getItem(storageKey);
  selectModel(ready().some((m) => m.id === id) ? id : ready()[0]?.id);
  sync();
  api
    .getFluxvlaProfiles()
    .then((result) => {
      if (!alive()) return;
      for (const item of result.profiles) if (!profiles.has(item.profile)) profiles.set(item.profile, item);
      const path = $("profile").value;
      profileOptions(path);
      const profile = activeProfile(path);
      if (!hydrated && !loadingProfile) chooseProfile(profile, !job);
      else if (!selectionTouched && !resident && !busy && !job && profile) applyServingDefaults(profile);
      sync();
    })
    .catch((e) => {
      if (alive()) showToast(e.message);
    });
}
