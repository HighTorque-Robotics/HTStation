import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL("./device_probe.py", import.meta.url));

const firstExisting = (candidates) => candidates.find((candidate) => candidate && existsSync(candidate)) || null;
const normalizeOptionalPath = (value, baseDir) => {
  if (!value) return null;
  return isAbsolute(value) ? value : resolve(baseDir, value);
};
const normalizeExecutable = (value, baseDir) => {
  if (!value) return null;
  return value.includes("/") ? normalizeOptionalPath(value, baseDir) : value;
};

export const resolveHardwareProbeConfig = ({ env = process.env, cwd = process.cwd() } = {}) => {
  const lerobotRoot = normalizeOptionalPath(env.HTSTATION_LEROBOT_ROOT, cwd);
  const pantheraRoot = normalizeOptionalPath(env.HTSTATION_PANTHERA_ROOT, cwd);
  const sdkRoot = normalizeOptionalPath(env.HTSTATION_PANTHERA_SDK_ROOT, cwd)
    || (pantheraRoot ? join(pantheraRoot, "Panthera-HT_SDK") : null)
    || (lerobotRoot ? resolve(lerobotRoot, "..", "Panthera-HT_SDK") : null);
  const sdkScripts = normalizeOptionalPath(env.PANTHERA_SDK_SCRIPTS, cwd)
    || (sdkRoot ? join(sdkRoot, "panthera_python", "scripts") : null);
  const followerConfig = normalizeOptionalPath(env.HTSTATION_PANTHERA_FOLLOWER_CONFIG, cwd)
    || (sdkRoot ? join(sdkRoot, "panthera_python", "robot_param", "Follower.yaml") : null);
  const leaderConfig = normalizeOptionalPath(env.HTSTATION_PANTHERA_LEADER_CONFIG, cwd)
    || (sdkRoot ? join(sdkRoot, "panthera_python", "robot_param", "Leader.yaml") : null);
  const python = normalizeExecutable(env.HTSTATION_LEROBOT_PYTHON, cwd)
    || firstExisting([
      lerobotRoot ? join(lerobotRoot, ".venv", "bin", "python") : null,
      lerobotRoot ? join(lerobotRoot, "lerobot", ".venv", "bin", "python") : null,
      env.CONDA_PREFIX ? join(env.CONDA_PREFIX, "bin", "python") : null,
    ])
    || "python3";
  const root = resolve(cwd, env.HTSTATION_FLUXVLA_ROOT || "../Panthera-HT_FluxVLA");
  const fluxvlaRoot = statSync(join(root, "deploy/panthera"), { throwIfNoEntry: false })?.isDirectory() ? root : null;
  return { python, sdkScripts, followerConfig, leaderConfig, lerobotRoot, pantheraRoot, sdkRoot, fluxvlaRoot,
    fluxvlaPython: normalizeExecutable(env.HTSTATION_FLUXVLA_PYTHON, cwd) || python,
    pantheraPython: normalizeExecutable(env.HTSTATION_PANTHERA_PYTHON, cwd) || python,
    headCameraSerial: env.HTSTATION_PANTHERA_HEAD_CAMERA_SERIAL?.trim() || null,
    wristCameraSerial: env.HTSTATION_PANTHERA_WRIST_CAMERA_SERIAL?.trim() || null,
  };
};

const unavailableResult = (error) => ({
  schemaVersion: 1,
  scannedAt: new Date().toISOString(),
  devices: [],
  summary: {
    armCount: 0,
    connectedArmCount: 0,
    armConnectionStatus: "unknown",
    cameraCount: 0,
    readyCameraCount: 0,
    hardwareReady: false,
  },
  errors: [{ code: "HARDWARE_PROBE_UNAVAILABLE", message: error.message || String(error), cause: error.code || null }],
});

export const realDeviceProbe = async ({ python, pantheraPython, sdkScripts, followerConfig, leaderConfig, timeoutMs = 12000, env = process.env, cwd = process.cwd() } = {}) => {
  const resolved = resolveHardwareProbeConfig({ env: { ...env, ...(python ? { HTSTATION_LEROBOT_PYTHON: python } : {}), ...(pantheraPython ? { HTSTATION_PANTHERA_PYTHON: pantheraPython } : {}), ...(sdkScripts ? { PANTHERA_SDK_SCRIPTS: sdkScripts } : {}), ...(followerConfig ? { HTSTATION_PANTHERA_FOLLOWER_CONFIG: followerConfig } : {}), ...(leaderConfig ? { HTSTATION_PANTHERA_LEADER_CONFIG: leaderConfig } : {}) }, cwd });
  try {
    const { stdout } = await execFileAsync(resolved.python, ["-u", scriptPath], {
      timeout: timeoutMs,
      env: {
        ...env,
        ...(resolved.pantheraPython ? { HTSTATION_PANTHERA_PYTHON: resolved.pantheraPython } : {}),
        ...(resolved.sdkScripts ? { PANTHERA_SDK_SCRIPTS: resolved.sdkScripts } : {}),
        ...(resolved.followerConfig ? { HTSTATION_PANTHERA_FOLLOWER_CONFIG: resolved.followerConfig } : {}),
        ...(resolved.leaderConfig ? { HTSTATION_PANTHERA_LEADER_CONFIG: resolved.leaderConfig } : {}),
      },
      maxBuffer: 4 * 1024 * 1024,
    });
    const line = stdout.trim().split("\n").at(-1);
    const result = JSON.parse(line);
    if (!result || !Array.isArray(result.devices) || !result.summary) throw new Error("硬件探测器返回了无效结果");
    return result;
  } catch (error) {
    return unavailableResult(error);
  }
};
