import { escapeHtml as esc } from "../ui-helpers.js";

export const tabs = [
  "全部参数",
  "① Policy 推理",
  "② Trajectory & RTC",
  "③ Robot & MIT 控制",
  "④ 双路相机与曝光",
  "⑤ 录制 & DAgger",
  "等效 CLI 预览",
];
const groups = [
  [
    "policy.model",
    "policy.kernel_backend",
    "policy.param_dtype",
    "policy.denoise_steps",
    "policy.warmup_runs",
    "policy.checkpoint",
    "policy.moe_backend",
    "policy.norm_type",
  ],
  [
    "trajectory.inference_mode",
    "trajectory.rtc_method",
    "trajectory.rtc_use_vjp",
    "trajectory.horizon",
    "trajectory.execute_steps",
    "trajectory.rtc_guidance_weight",
    "trajectory.rtc_decay_steps",
    "trajectory.rtc_delay_steps",
    "trajectory.prefill_interval",
  ],
  [
    "robot.control_mode",
    "robot.control_hz",
    "robot.command_velocity",
    "robot.command_acceleration",
    "robot.max_joint_step",
    "robot.max_tracking_error",
    "robot.return_to_zero_on_exit",
    "robot.open_gripper_on_start",
  ],
  "cameras",
  [
    "session.max_steps",
    "session.state_source",
    "session.seed",
    "recorder.save_observations",
    "recorder.recording_video_crf",
    "dagger.shadow_track",
    "dagger.auto_takeover",
    "dagger.trigger_backend",
    "dagger.follower_teleop_mode",
  ],
];
const options = {
  kernel_backend: ["", "cublas", "triton_legacy", "fp8", "fp8_prefill", "mxfp8", "nvfp4"],
  moe_backend: ["", "torch", "triton", "triton_ordered"],
  inference_mode: ["sync", "async"],
  control_mode: ["mit_all", "pos_vel"],
  follower_teleop_mode: ["pos_vel", "mit", "mit_all"],
  state_source: ["previous-target", "measured"],
  trigger_backend: ["keyboard", "evdev", "none"],
  power_line_frequency: ["", 1, 2, 3, 0],
};
const labels = { mit_all: "mit_all (关节阻抗全力矩)", pos_vel: "pos_vel (位置速度模式)", true: "开启", false: "关闭" };
const lineFrequency = { "": "Profile 默认", 0: "关闭", 1: "50 Hz", 2: "60 Hz", 3: "自动" };
export const option = (value, label = value, selected = false) =>
  `<option value="${esc(value)}" ${selected ? "selected" : ""}>${esc(label)}</option>`;

export const flatten = (sections) =>
  Object.fromEntries(
    Object.entries(sections || {}).flatMap(([group, values]) =>
      Object.entries(values).map(([key, v]) => [group + "." + key, v]),
    ),
  );
const sameProfile = (model, path) => {
  const registered = model?.fluxvlaSpec?.profile || model?.deploymentProfile?.relativePath;
  return !path || !registered || path === registered;
};

export function registrationPolicy(model, profile, path) {
  if (!sameProfile(model, path)) return {};
  const fx = model?.fluxvlaSpec || {};
  const fields = {
    model: fx.modelClass, model_config: fx.modelConfig, statistics: fx.statistics || model?.lineage?.normStatsPath,
    tokenizer_root: fx.tokenizerRoot, kernel_backend: fx.kernelBackend, moe_backend: fx.moeBackend,
  };
  return Object.fromEntries(Object.entries(fields)
    .filter(([key, value]) => value && !profile?.explicitPolicyKeys?.includes(key))
    .map(([key, value]) => [`policy.${key}`, value]));
}

export function resolveServingTarget({ model, profile, profilePath } = {}) {
  const registered = sameProfile(model, profilePath);
  if (registered && profile === undefined) profile = model?.deploymentProfile;
  const fx = registered ? model?.fluxvlaSpec || {} : {};
  const raw = profile?.sections?.policy?.endpoint;
  const yamlEndpoint = profile?.yamlEndpoint || profile?.tcpEndpoint ||
    (profile?.explicitPolicyKeys?.includes("endpoint") && typeof raw === "string" ? raw.trim() : "");
  if (yamlEndpoint.startsWith("tcp://")) return { serveMode: "remote_tcp", endpoint: yamlEndpoint };
  if (yamlEndpoint.startsWith("ipc://") || (typeof raw === "string" && raw.trim().startsWith("ipc://")))
    return { serveMode: "local_ipc", endpoint: "" };
  const fxEndpoint = fx.endpoint || fx.externalEndpoint;
  const endpoint = fxEndpoint || model?.servingDefaults?.endpoint || "";
  const serveMode = (fxEndpoint && "remote_tcp") || fx.serveMode || model?.servingDefaults?.serveMode || (endpoint ? "remote_tcp" : "local_ipc");
  return { serveMode, endpoint: serveMode === "remote_tcp" ? endpoint : "" };
}
export function constraints(values, mode) {
  const changes = {};
  if (mode === "dagger") changes["robot.control_hz"] = 30;
  if (values["trajectory.inference_mode"] === "sync") changes["trajectory.prefill_interval"] = 1;
  if (values["trajectory.inference_mode"] === "sync" || values["policy.model"] === "PI05FlowMatchingInference")
    changes["trajectory.rtc_method"] = "none";
  if (values["policy.model"] === "PI05FlowMatchingRTCInference" && values["trajectory.rtc_method"] === "guidance")
    changes["trajectory.rtc_method"] = "prefix";
  if ((changes["trajectory.rtc_method"] ?? values["trajectory.rtc_method"]) !== "guidance")
    changes["trajectory.rtc_use_vjp"] = false;
  return changes;
}

export function configFields(values, mode, serials) {
  const model = values["policy.model"];
  function field(key, label = key) {
    const name = key.split(".")[1],
      v = values[key];
    const boolean = typeof v === "boolean";
    const camera = name.endsWith("_serial");
    const isPi = model?.startsWith("PI05"),
      lingbot = model === "LingBotVLAV2";
    const choices = {
      ...options,
      control_hz: [...new Set([30, 15, 60, v])],
      rtc_method: model === "PI05FlowMatchingRTCInference" ? ["prefix", "none"] : ["prefix", "guidance", "none"],
      param_dtype: isPi ? ["checkpoint", "fp32"] : lingbot ? ["bf16", "fp32"] : ["checkpoint", "bf16", "fp32"],
    };
    const items = camera ? [...new Set([v, ...serials].filter(Boolean))] : boolean ? [true, false] : choices[name];
    const locked =
      ["model", "checkpoint"].includes(name) ||
      (name === "control_hz" && mode === "dagger") ||
      (name === "rtc_method" &&
        (values["trajectory.inference_mode"] === "sync" || model === "PI05FlowMatchingInference")) ||
      (name === "rtc_use_vjp" && values["trajectory.rtc_method"] !== "guidance") ||
      (name === "kernel_backend" && model !== "PI05FlowMatchingRTCInference") ||
      (name === "moe_backend" && !lingbot) ||
      (name === "denoise_steps" && lingbot);
    const type = camera ? "string" : boolean ? "boolean" : typeof v === "number" || v === null ? "number" : "string";
    const attrs = `data-config="${key}" data-type="${type}" ${locked ? "disabled" : ""}`;
    const placeholder = v === null ? (name.endsWith("_hue") ? "保持设备值" : "自动") : "";
    const control = items
      ? `<select ${attrs}>${items.map((x) => option(x, name === "power_line_frequency" ? lineFrequency[x] : labels[x] || x || "默认", String(x) === String(v ?? ""))).join("")}</select>`
      : `<input ${attrs} type="${type === "number" ? "number" : "text"}" step="any" value="${esc(v ?? "")}" placeholder="${placeholder}">`;
    return `<label title="${esc(key)}"><span>${esc(label)}</span>${control}</label>`;
  }
  const cameraFields = () => {
    const labels = { serial: "相机", exposure: "曝光", gain: "增益", white_balance: "白平衡 (K)", hue: "色相 (−180 至 180)" };
    const row = (role, name) => Object.entries(labels).map(([param, label]) => {
      const key = `cameras.${role}_${param}`;
      return Object.hasOwn(values, key) ? field(key, `${name} · ${label}`) : "";
    }).join("");
    return `<div class="fx-fields fx-cameras">${row("head", "High")}${row("wrist", "Wrist")}</div>
      <div class="fx-toolbar fx-camera-sync">${field("cameras.power_line_frequency", "双路防频闪")}
      <button type="button" data-sync-from="wrist">Wrist → High</button>
      <button type="button" data-sync-from="head">High → Wrist</button>
      <small>同步曝光时长和增益，保留各自的白平衡与色相。</small></div>
      <small id="fx-exposure-info" role="status"></small>`;
  };
  return groups.map((keys, i) => {
    const content = keys === "cameras" ? cameraFields() : `<div class="fx-fields">${keys.map((k) => field(k)).join("")}</div>`;
    return `<fieldset data-group="${i + 1}"><legend>${tabs[i + 1]}</legend>${content}</fieldset>`;
  }).join("");
}

export function cliPreview(body, model, endpoint, selectedProfile = model.deploymentProfile) {
  const fx = body.fluxvlaSpec,
    quote = (s) => (/^[\w./:+-]+$/.test(String(s)) ? String(s) : "'" + String(s).replaceAll("'", "'\\''") + "'");
  const flags = (obj) =>
    Object.entries(obj)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => "--set " + quote(k + "=" + v))
      .join(" ");
  const policy = { "policy.checkpoint": model.checkpointPath, "policy.endpoint": endpoint,
    ...registrationPolicy(model, selectedProfile, fx.profile) };
  const runner = {
    "policy.endpoint": endpoint,
    "policy.checkpoint": model.checkpointPath,
    "policy.model": policy["policy.model"],
    "session.instruction": body.task,
    "robot.control_hz": body.fps,
    "session.max_steps": body.maxSteps,
    "recorder.log_root": "<job-log-root>",
    "cameras.head_serial": body.cameraMapping?.head,
    "cameras.wrist_serial": body.cameraMapping?.wrist,
    "trajectory.inference_mode": fx.inferenceMode,
    "trajectory.rtc_method": fx.rtcMethod,
    "trajectory.rtc_use_vjp": fx.rtcUseVjp,
    "robot.return_to_zero_on_exit": fx.returnToZeroOnExit,
    "dagger.enabled": fx.mode === "dagger" && !fx.dryRun,
  };
  if (fx.dryRun) Object.assign(runner, { "robot.simulated": true, "cameras.simulated": true });
  for (const [k, v] of Object.entries(fx.configOverrides || {})) (k.startsWith("policy.") ? policy : runner)[k] = v;
  const profile = "--config " + quote(fx.profile);
  return `python -u -m deploy.panthera.serve ${profile} --device ${quote(body.device || "cuda:0")} ${flags(policy)}\n\npython -u -m deploy.panthera.runner ${fx.dryRun ? "dry-run" : fx.mode} ${profile} --control-socket '<job-control-socket>' ${flags(runner)}`;
}
