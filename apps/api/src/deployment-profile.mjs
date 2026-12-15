import { createHash } from "node:crypto";
import { basename, join, relative } from "node:path";
import { readdir, realpath, stat, readFile } from "node:fs/promises";
import { parse } from "yaml";
import { locateFluxvlaProfile } from "../../../packages/fluxvla/profile-path.mjs";

const serial = (value) => typeof value === "string" || Number.isSafeInteger(value) ? String(value).trim() : "";
const supportedFps = (value) => Number.isInteger(value) && value > 0 && value <= 60 && 180 % value === 0;

export const profileFormDefaults = (profile) => {
  const fps = profile?.robot?.control_hz;
  const steps = profile?.session?.max_steps;
  const seconds = Number.isSafeInteger(steps) && supportedFps(fps) ? steps / fps : null;
  const trajectory = profile?.trajectory || {};
  return {
    task: typeof profile?.session?.instruction === "string" ? profile.session.instruction : null,
    fps: supportedFps(fps) ? fps : null,
    duration: seconds >= 1 && seconds <= 3600 ? Number(seconds.toFixed(3)) : null,
    head: serial(profile?.cameras?.head_serial),
    wrist: serial(profile?.cameras?.wrist_serial),
    inferenceMode: ["sync", "async"].includes(trajectory.inference_mode) ? trajectory.inference_mode : null,
    rtcMethod: ["none", "prefix", "guidance"].includes(trajectory.rtc_method) ? trajectory.rtc_method : null,
    rtcUseVjp: typeof trajectory.rtc_use_vjp === "boolean" ? trajectory.rtc_use_vjp : null,
  };
};

export const readDeploymentProfile = async (root, spec, cache) => {
  try {
    const { path, info } = await locateFluxvlaProfile(root, spec);
    if (info.size > 256 * 1024) return null;
    const stamp = `${info.ctimeMs}:${info.size}:${info.ino}`;
    const cached = cache.get(path);
    if (cached?.stamp === stamp) return cached.defaults;
    const defaults = profileFormDefaults(parse(await readFile(path, "utf8")));
    cache.set(path, { stamp, defaults });
    return defaults;
  } catch {
    return null;
  }
};

// Defaults from deploy.panthera.config.DeployConfig, before path expansion.
const defaults = {
  robot: {
    sdk_root: "${ROOT}/../Panthera-HT_SDK",
    robot_config: "${SDK_ROOT}/panthera_python/robot_param/Follower.yaml",
    simulated: false,
    control_hz: 30,
    control_mode: "pos_vel",
    servo_hz: 180,
    motor_timeout_ms: 500,
    feedback_timeout_s: 0.5,
    return_to_zero_on_exit: true,
    return_zero_velocity: 0.3,
    return_zero_timeout_s: 45,
    return_zero_tolerance: 0.03,
    command_velocity: 0.3,
    command_acceleration: 1.5,
    action_smoothing: "acceleration",
    max_joint_step: 0.04,
    max_target_jump: 1.75,
    max_tracking_error: 0.35,
    max_gripper_step: 0.05,
    gripper_closed: 0.0,
    gripper_open: 1.6,
    gripper_torque: 0.5,
    gripper_velocity: 0.5,
    open_gripper_on_start: true,
    joint_signs: [1.0, 1.0, 1.0, 1.0, 1.0, 1.0],
    joint_offsets: [0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
    max_torque: [21.0, 36.0, 36.0, 21.0, 10.0, 10.0],
    mit_kp: [10.0, 21.0, 21.0, 16.0, 13.0, 2.0],
    mit_kd: [1.0, 2.0, 2.0, 0.9, 0.8, 0.15],
    mit_gripper_kp: 4.0,
    mit_gripper_kd: 0.4,
    mit_gripper_torque: 0.5,
    mit_gravity_torque_limit: [15.0, 30.0, 30.0, 15.0, 5.0, 5.0],
    mit_friction_coulomb: [0.04, 0.01, 0.12, 0.01, 0.04, 0.04],
    mit_friction_viscous: [0.01, 0.01, 0.05, 0.01, 0.02, 0.02],
    mit_friction_vel_threshold: 0.06,
  },
  cameras: {
    head_serial: "153122074552",
    wrist_serial: "260522273111",
    camera_width: 640,
    camera_height: 480,
    camera_fps: 30,
    camera_timeout_ms: 1000,
    camera_warmup_frames: 15,
    max_skew_s: 0.08,
    max_age_s: 0.25,
    head_exposure: null,
    head_gain: null,
    head_white_balance: null,
    head_hue: null,
    wrist_exposure: null,
    wrist_gain: null,
    wrist_white_balance: null,
    wrist_hue: null,
    power_line_frequency: null,
    simulated: false,
  },
  trajectory: {
    inference_mode: "sync",
    execute_steps: 15,
    horizon: 50,
    rtc_method: "none",
    rtc_delay_steps: 0,
    rtc_initial_delay_s: 0.3,
    rtc_margin_steps: 2,
    rtc_decay_steps: 8,
    rtc_guidance_weight: 5,
    rtc_use_vjp: false,
    prefill_interval: 1,
  },
  policy: {
    endpoint: "tcp://127.0.0.1:5555",
    model: "",
    checkpoint: "",
    policy_timeout_s: 60,
    warmup_runs: 2,
    compress: null,
    model_config: "",
    statistics: null,
    tokenizer_root: null,
    param_dtype: "checkpoint",
    moe_backend: "",
    denoise_steps: 10,
    kernel_backend: "",
    norm_type: "",
  },
  recorder: {
    log_root: "${ROOT}/deploy/runs",
    save_observations: true,
    recording_queue_size: 128,
    recording_video_crf: 23,
    recording_flush_timeout_s: 30,
  },
  session: {
    instruction: "pick up the pill bottle",
    state_source: "previous-target",
    seed: 7,
    max_steps: 600,
  },
  dagger: {
    enabled: false,
    leader_config: "${SDK_ROOT}/panthera_python/robot_param/Leader.yaml",
    leader_simulated: false,
    leader_active_in_dry_run: true,
    servo_hz: 180,
    leader_motor_timeout_ms: 150,
    leader_rest_pose: [0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
    shadow_track: true,
    shadow_velocity: 0.5,
    shadow_kp: [4, 8, 8, 4, 3, 0.5],
    shadow_kd: [0.4, 0.8, 0.8, 0.4, 0.3, 0.05],
    align_velocity: 0.5,
    align_tolerance_rad: 0.05,
    align_timeout_s: 5.0,
    align_kp_scale: 1.5,
    teleop_velocity: 0.8,
    teleop_acceleration: 2.0,
    teleop_tracking_error: 0.5,
    divergence_limit_rad: 0.3,
    divergence_time_s: 0.5,
    gravity_torque_limit: [15, 30, 30, 15, 5, 5],
    follower_teleop_mode: "pos_vel",
    follower_teleop_kp: [10.0, 21.0, 21.0, 16.0, 13.0, 1.0],
    follower_teleop_kd: [1.0, 2.0, 2.0, 0.9, 0.8, 0.1],
    follower_teleop_gripper_kp: 4.0,
    follower_teleop_gripper_kd: 0.4,
    follower_teleop_gripper_torque: 0.5,
    follower_gravity_torque_limit: [15.0, 30.0, 30.0, 15.0, 5.0, 5.0],
    friction_coulomb: [0.15, 0.01, 0.12, 0.01, 0.04, 0.04],
    friction_viscous: [0.05, 0.01, 0.05, 0.01, 0.02, 0.02],
    friction_vel_threshold: 0.02,
    gripper_shadow_kp: 0.2,
    gripper_shadow_kd: 0.02,
    gripper_spring_pos: 1.5,
    gripper_spring_kp: 0.0,
    gripper_spring_kd: 0.02,
    leader_gripper_friction_coulomb: 0.06,
    leader_gripper_friction_viscous: 0.0,
    leader_gripper_vel_threshold: 0.15,
    leader_gripper_force_feedback: 0.0,
    leader_gripper_torque_limit: 3.0,
    auto_takeover: false,
    grab_threshold_rad: 0.15,
    grab_time_s: 0.3,
    trigger_backend: "keyboard",
    trigger_device: "",
    trigger_mode: "toggle",
    trigger_key: "space",
  },
};

export async function readFullDeploymentProfile(root, spec, cache = new Map()) {
  try {
    const { path, info } = await locateFluxvlaProfile(root, spec);
    if (info.size > 256 * 1024) return null;
    const stamp = `${info.ctimeMs}:${info.size}:${info.ino}`;
    const key = "full:" + path;
    if (cache.get(key)?.stamp === stamp) return cache.get(key).value;
    const rawText = await readFile(path, "utf8");
    const raw = parse(rawText);
    if (!raw || !["policy", "trajectory", "robot", "session"].some((k) => Object.hasOwn(raw, k))) return null;
    const sections = {};
    for (const [group, fields] of Object.entries(defaults)) {
      const values = raw[group] ?? {};
      if (typeof values !== "object" || Array.isArray(values)) return null;
      sections[group] = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, Object.hasOwn(values, k) ? values[k] : v]));
    }
    // Only an explicitly supplied TCP address pins a port. The preview defaults do not.
    const yamlEndpoint = typeof raw.policy?.endpoint === "string" ? raw.policy.endpoint.trim() || null : null;
    const tcpEndpoint = yamlEndpoint?.startsWith("tcp://") ? yamlEndpoint : null;
    const explicitPolicyKeys = Object.keys(raw.policy || {});
    const sha256 = createHash("sha256").update(rawText).digest("hex");
    const value = { path, relativePath: relative(root, path), sections, tcpEndpoint, yamlEndpoint, explicitPolicyKeys, sha256 };
    cache.set(key, { stamp, value });
    return value;
  } catch {
    return null;
  }
}

export async function listFluxvlaProfiles(root, cache = new Map()) {
  const profiles = [], visited = new Set();
  // Breadth first so an alias at the depth limit cannot hide a shallower subtree.
  const directories = ["deploy/configs", "checkpoints"].map((base) => ({ dir: join(root, base), depth: 0 }));
  for (const { dir, depth } of directories) {
    const actual = await realpath(dir).catch(() => null);
    if (!actual || visited.has(actual)) continue;
    visited.add(actual);
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const file = join(dir, entry.name);
      const type = entry.isSymbolicLink() ? await stat(file).catch(() => null) : entry;
      if (type?.isDirectory() && depth < 3) directories.push({ dir: file, depth: depth + 1 });
      if (!type?.isFile() || !/\.ya?ml$/i.test(entry.name)) continue;
      const profile = relative(root, file);
      const full = await readFullDeploymentProfile(root, { profile }, cache);
      if (!full) continue;
      const { sections, tcpEndpoint, yamlEndpoint, explicitPolicyKeys, sha256 } = full;
      profiles.push({ profile, tcpEndpoint, yamlEndpoint, explicitPolicyKeys, sha256, label: basename(file), modelClass: sections.policy.model, controlMode: sections.robot.control_mode,
        inferenceMode: sections.trajectory.inference_mode, rtcMethod: sections.trajectory.rtc_method, daggerEnabled: sections.dagger.enabled, sections });
    }
  }
  return profiles.sort((a, b) => a.profile.localeCompare(b.profile));
}
