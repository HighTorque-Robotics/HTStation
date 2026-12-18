// Scalar wire values are validated before either host constructs a process argv.
const choice = (...options) => (v) => options.includes(v);
const number = (min, max) => (v) => Number.isFinite(v) && v >= min && v <= max;
const integer = (min, max = Number.MAX_SAFE_INTEGER) => (v) => Number.isSafeInteger(v) && v >= min && v <= max;
const nullable = (check) => (v) => v === null || check(v);
const bool = (v) => typeof v === "boolean";
const policy = {
  "policy.param_dtype": choice("checkpoint", "bf16", "fp32"),
  "policy.denoise_steps": integer(1, 100), "policy.warmup_runs": integer(1, 20),
  "policy.kernel_backend": choice("", "cublas", "triton_legacy", "fp8", "fp8_prefill", "mxfp8", "nvfp4"),
  "policy.moe_backend": choice("", "torch", "triton", "triton_ordered"),
  "policy.norm_type": (v) => typeof v === "string" && /^[a-zA-Z0-9_-]{0,128}$/.test(v),
};
const runner = {
  "trajectory.inference_mode": choice("sync", "async"), "trajectory.rtc_method": choice("none", "prefix", "guidance"),
  "trajectory.rtc_use_vjp": bool, "trajectory.horizon": integer(1, 256), "trajectory.execute_steps": integer(1, 256),
  "trajectory.rtc_guidance_weight": number(0, 50), "trajectory.rtc_decay_steps": integer(0, 256),
  "trajectory.rtc_delay_steps": integer(0, 128), "trajectory.prefill_interval": integer(1, 64),
  "robot.control_mode": choice("pos_vel", "mit_all"), "robot.control_hz": (v) => integer(1, 60)(v) && 180 % v === 0,
  "robot.command_velocity": number(.01, 5), "robot.command_acceleration": number(.01, 20),
  "robot.max_joint_step": number(.001, 1), "robot.max_tracking_error": number(.01, 2),
  "robot.return_to_zero_on_exit": bool, "robot.open_gripper_on_start": bool,
  "cameras.power_line_frequency": nullable(integer(0, 3)),
  "session.max_steps": integer(1, 108000), "session.state_source": choice("previous-target", "measured"),
  "session.seed": Number.isSafeInteger, "recorder.save_observations": bool, "recorder.recording_video_crf": integer(0, 51),
  "dagger.shadow_track": bool, "dagger.auto_takeover": bool, "dagger.trigger_backend": choice("keyboard", "evdev", "none"),
  "dagger.follower_teleop_mode": choice("pos_vel", "mit", "mit_all"),
};
for (const camera of ["head", "wrist"]) {
  runner[`cameras.${camera}_hue`] = nullable(integer(-180, 180));
  for (const field of ["exposure", "gain", "white_balance"]) {
    runner[`cameras.${camera}_${field}`] = nullable(integer(field === "gain" ? 0 : 1));
  }
}
export const SERVE_OVERRIDE_KEYS = Object.freeze(Object.keys(policy));
export const RUNNER_OVERRIDE_KEYS = Object.freeze(Object.keys(runner));
const rules = { ...policy, ...runner };
export function normalizeFluxvlaConfigOverrides(input = {}) {
  const invalid = () => Object.assign(new Error("无效的 FluxVLA 配置覆盖"), { status: 400, code: "INVALID_FLUXVLA_SPEC" });
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid();
  const result = {};
  for (const key of Object.keys(input).sort()) {
    const value = input[key];
    if (!Object.hasOwn(rules, key) || (typeof value === "string" && /[\x00-\x1f\x7f-\x9f]/.test(value)) || !rules[key](value)) throw invalid();
    result[key] = value;
  }
  return result;
}
