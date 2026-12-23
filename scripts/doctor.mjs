#!/usr/bin/env node
import { execFile } from "node:child_process";
import { access, constants, readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { loadDotEnv } from "./load-env.mjs";

const execFileAsync = promisify(execFile);
const scriptDir = dirname(fileURLToPath(import.meta.url));
export const repositoryRoot = resolve(scriptDir, "..");

const exists = async (targetPath, type = "any") => {
  if (!targetPath) return false;
  try {
    const info = await stat(targetPath);
    if (type === "file") return info.isFile();
    if (type === "dir") return info.isDirectory();
    return true;
  } catch {
    return false;
  }
};

const isExecutable = async (targetPath) => {
  if (!targetPath) return false;
  if (!targetPath.includes("/")) return true; // resolved via PATH (e.g. "python3")
  try {
    await access(targetPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export const probePythonModules = async (pythonBin, modules = [], { timeoutMs = 8000 } = {}) => {
  if (!pythonBin || !(await isExecutable(pythonBin))) {
    return {
      ok: false,
      executable: false,
      version: null,
      present: [],
      missing: [...modules],
      error: pythonBin ? `不可执行或不存在: ${pythonBin}` : "未配置 Python 路径",
    };
  }
  const probeCode = [
    "import importlib.util, json, sys",
    `mods = ${JSON.stringify(modules)}`,
    "present = [m for m in mods if importlib.util.find_spec(m) is not None]",
    "missing = [m for m in mods if m not in present]",
    'print(json.dumps({"version": sys.version.split()[0], "present": present, "missing": missing}))',
  ].join("; ");
  try {
    const { stdout } = await execFileAsync(pythonBin, ["-c", probeCode], { timeout: timeoutMs });
    const parsed = JSON.parse(String(stdout || "").trim().split(/\r?\n/).at(-1) || "{}");
    const present = Array.isArray(parsed.present) ? parsed.present : [];
    const missing = Array.isArray(parsed.missing) ? parsed.missing : [...modules];
    return {
      ok: missing.length === 0,
      executable: true,
      version: parsed.version || null,
      present,
      missing,
      error: null,
    };
  } catch (error) {
    return {
      ok: false,
      executable: false,
      version: null,
      present: [],
      missing: [...modules],
      error: error?.message || "Python 探测失败",
    };
  }
};

const pickFirstExecutablePython = async (candidates = []) => {
  const unique = candidates.filter((item, idx, arr) => item && arr.indexOf(item) === idx);
  for (const bin of unique) {
    if (await isExecutable(bin)) return bin;
  }
  return null;
};

export const runDoctor = async ({ env = process.env, root = repositoryRoot, probePython = probePythonModules } = {}) => {
  const checks = [];

  // 1. Core Node.js + npm dependencies + dataRoot
  const nodeMajor = Number(process.versions.node.split(".")[0] || 0);
  const hasNodeModules = await exists(join(root, "node_modules"), "dir");
  const dataRoot = resolve(root, env.HTSTATION_DATA_ROOT || "HTStationData");
  const hasEnvFile = await exists(join(root, ".env"), "file");
  checks.push({
    id: "core",
    title: "核心平台 (Web / API / 存储)",
    required: true,
    status: nodeMajor >= 18 && hasNodeModules ? "ready" : "error",
    details: [
      `Node.js v${process.versions.node} ${nodeMajor >= 18 ? "✓" : "(需要 18+)"}`,
      `node_modules ${hasNodeModules ? "✓" : "缺失（请运行 npm install）"}`,
      `.env ${hasEnvFile ? "已配置" : "未创建（可运行 npm run setup:env -- --write）"}`,
      `数据目录 ${dataRoot}`,
    ],
    fix: !hasNodeModules
      ? "npm install"
      : (!hasEnvFile ? "npm run setup:env -- --write" : null),
  });

  // 2. Track A / B / C Analysis & LeRobot v2.1 Conversion Python
  const analysisPython = await pickFirstExecutablePython([
    env.HTSTATION_ANALYSIS_PYTHON,
    env.HTSTATION_LEROBOT_PYTHON,
    env.HTSTATION_ROBOTWIN_PYTHON,
    env.PYTHON,
    "python3",
  ]);
  const analysisProbe = await probePython(analysisPython, ["numpy", "h5py", "pyarrow", "PIL", "cv2", "av", "safetensors", "yaml"]);
  const hasVideoLib = analysisProbe.present.includes("cv2") || analysisProbe.present.includes("av");
  const trackAMissing = ["numpy", "h5py", "pyarrow", "PIL"].filter((m) => !analysisProbe.present.includes(m));
  if (!hasVideoLib) trackAMissing.push("cv2 或 av");
  const trackBMissing = ["numpy", "safetensors"].filter((m) => !analysisProbe.present.includes(m));
  const trackCMissing = ["numpy", "PIL"].filter((m) => !analysisProbe.present.includes(m));
  if (!hasVideoLib) trackCMissing.push("cv2 或 av");

  const analysisInstallCmd = `python3 -m venv .venv-analysis && .venv-analysis/bin/pip install -r requirements-analysis.txt`;
  checks.push({
    id: "track_a",
    title: "Track A · 入库质检 & LeRobot v2.1 转换",
    required: true,
    status: analysisProbe.executable && trackAMissing.length === 0 ? "ready" : "warn",
    details: [
      `Python: ${analysisPython || "未找到"}${analysisProbe.version ? ` (${analysisProbe.version})` : ""}`,
      trackAMissing.length === 0
        ? `核心依赖齐全 (numpy/h5py/pyarrow/PIL/${analysisProbe.present.includes("cv2") ? "cv2" : "av"})`
        : `缺少依赖: ${trackAMissing.join(", ")}`,
    ],
    fix: trackAMissing.length ? analysisInstallCmd : null,
  });

  checks.push({
    id: "track_b",
    title: "Track B · 外部模型权重审计 (Safetensors/Orbax)",
    required: false,
    status: analysisProbe.executable && trackBMissing.length === 0 ? "ready" : "warn",
    details: [
      `Python: ${analysisPython || "未找到"}`,
      trackBMissing.length === 0
        ? "核心依赖齐全 (numpy/safetensors)"
        : `缺少依赖: ${trackBMissing.join(", ")}`,
    ],
    fix: trackBMissing.length ? analysisInstallCmd : null,
  });

  checks.push({
    id: "track_c",
    title: "Track C & Phase 2 · 评测复盘 / 6 帧墙 / 分布包络",
    required: false,
    status: analysisProbe.executable && trackCMissing.length === 0 ? "ready" : "warn",
    details: [
      `Python: ${analysisPython || "未找到"}`,
      trackCMissing.length === 0 ? "核心依赖齐全 (numpy/PIL/视频解码)" : `缺少依赖: ${trackCMissing.join(", ")}`,
      `HTSTATION_REPORTER_TOKEN: ${env.HTSTATION_REPORTER_TOKEN ? "已配置（支持远端 CLI 仅写上报）" : "未配置（仅限本地/登录态上报）"}`,
    ],
    fix: trackCMissing.length ? analysisInstallCmd : null,
  });

  // 3. RoboTwin Simulation Collection
  const rtRoot = env.HTSTATION_ROBOTWIN_ROOT || "";
  const rtPy = env.HTSTATION_ROBOTWIN_PYTHON || "";
  const rtCollect = rtRoot && await exists(join(rtRoot, "collect_data.sh"), "file");
  const rtPyOk = rtPy ? (await probePython(rtPy, ["numpy", "h5py"])).executable : false;
  checks.push({
    id: "robotwin",
    title: "RoboTwin 仿真数据采集",
    required: false,
    status: rtCollect && rtPyOk ? "ready" : (rtRoot || rtPy ? "warn" : "optional"),
    details: [
      `HTSTATION_ROBOTWIN_ROOT: ${rtRoot || "未配置"}${rtRoot ? (rtCollect ? " ✓" : " (缺少 collect_data.sh)") : ""}`,
      `HTSTATION_ROBOTWIN_PYTHON: ${rtPy || "未配置"}${rtPy ? (rtPyOk ? " ✓" : " (不可执行)") : ""}`,
      `HTSTATION_AGENT_RUNNER: ${env.HTSTATION_AGENT_RUNNER || "mock"}`,
    ],
    fix: !(rtCollect && rtPyOk) ? "在 .env 中设置 HTSTATION_ROBOTWIN_ROOT 与 HTSTATION_ROBOTWIN_PYTHON，或运行 npm run setup:env -- --write" : null,
  });

  // 4. Panthera LeRobot Real-Robot Collection & Hardware Probe
  const lrRoot = env.HTSTATION_LEROBOT_ROOT || "";
  const lrPy = env.HTSTATION_LEROBOT_PYTHON || "";
  const pantheraRoot = env.HTSTATION_PANTHERA_ROOT || "";
  const hasLrRoot = lrRoot && await exists(join(lrRoot, "lerobot"), "dir");
  const hasPantheraSdk = pantheraRoot && (
    await exists(join(pantheraRoot, "Panthera-HT_SDK"), "dir")
    || await exists(join(pantheraRoot, "panthera_python"), "dir")
  );
  const lrProbe = lrPy ? await probePython(lrPy, ["lerobot", "pyrealsense2"]) : { executable: false, present: [], missing: ["lerobot", "pyrealsense2"] };
  const lrReady = Boolean(hasLrRoot && hasPantheraSdk && lrProbe.executable && lrProbe.missing.length === 0);
  checks.push({
    id: "lerobot_real",
    title: "Panthera LeRobot 真机采集与硬件探测",
    required: false,
    status: lrReady ? "ready" : (lrRoot || lrPy || pantheraRoot ? "warn" : "optional"),
    details: [
      `HTSTATION_LEROBOT_ROOT: ${lrRoot || "未配置"}${lrRoot ? (hasLrRoot ? " ✓" : " (未找到 lerobot/)") : ""}`,
      `HTSTATION_PANTHERA_ROOT: ${pantheraRoot || "未配置"}${pantheraRoot ? (hasPantheraSdk ? " ✓" : " (未找到 Panthera-HT_SDK)") : ""}`,
      `HTSTATION_LEROBOT_PYTHON: ${lrPy || "未配置"}${lrProbe.executable ? (lrProbe.missing.length ? ` (缺少 ${lrProbe.missing.join(", ")})` : " ✓") : (lrPy ? " (不可执行)" : "")}`,
      `HTSTATION_AGENT_HARDWARE_PROBE: ${env.HTSTATION_AGENT_HARDWARE_PROBE || "false"}`,
    ],
    fix: !lrReady ? "安装 Panthera-HT_lerobot 与 Panthera-HT_SDK，并在 .env 配置 HTSTATION_LEROBOT_ROOT / HTSTATION_LEROBOT_PYTHON / HTSTATION_PANTHERA_ROOT" : null,
  });

  // 5. FluxVLA 3-Step Eval Cockpit
  const fxRoot = env.HTSTATION_FLUXVLA_ROOT || "";
  const fxPy = env.HTSTATION_FLUXVLA_PYTHON || "";
  const fxPantheraPy = env.HTSTATION_PANTHERA_PYTHON || fxPy;
  const hasFxRoot = fxRoot && await exists(join(fxRoot, "deploy", "panthera"), "dir");
  let yamlCount = 0;
  if (fxRoot && await exists(join(fxRoot, "deploy", "configs"), "dir")) {
    const entries = await readdir(join(fxRoot, "deploy", "configs")).catch(() => []);
    yamlCount = entries.filter((name) => /\.ya?ml$/i.test(name)).length;
  }
  const fxPyProbe = fxPy ? await probePython(fxPy, ["zmq", "yaml"]) : { executable: false, present: [], missing: ["zmq", "yaml"] };
  const fxReady = Boolean(hasFxRoot && fxPyProbe.executable && fxPyProbe.missing.length === 0);
  checks.push({
    id: "fluxvla",
    title: "FluxVLA 三步真机执行舱 (STEP 0 → 1 → 2)",
    required: false,
    status: fxReady ? "ready" : (fxRoot || fxPy ? "warn" : "optional"),
    details: [
      `HTSTATION_FLUXVLA_ROOT: ${fxRoot || "未配置"}${fxRoot ? (hasFxRoot ? ` ✓ (发现 ${yamlCount} 个 YAML Profile)` : " (未找到 deploy/panthera)") : ""}`,
      `HTSTATION_FLUXVLA_PYTHON: ${fxPy || "未配置"}${fxPyProbe.executable ? (fxPyProbe.missing.length ? ` (缺少 ${fxPyProbe.missing.join(", ")})` : " ✓") : (fxPy ? " (不可执行)" : "")}`,
      `HTSTATION_PANTHERA_PYTHON: ${fxPantheraPy || "未配置"}`,
      `推理模式: ${env.HTSTATION_FLUXVLA_SERVE_MODE || "local_ipc"}${env.HTSTATION_FLUXVLA_TCP_ENDPOINT ? ` (${env.HTSTATION_FLUXVLA_TCP_ENDPOINT})` : ""}`,
    ],
    fix: !fxReady ? "在 .env 中设置 HTSTATION_FLUXVLA_ROOT / HTSTATION_FLUXVLA_PYTHON / HTSTATION_PANTHERA_PYTHON，并登记训练框架为 FluxVLA 的模型" : null,
  });

  const summary = {
    ready: checks.filter((c) => c.status === "ready").length,
    warn: checks.filter((c) => c.status === "warn").length,
    optional: checks.filter((c) => c.status === "optional").length,
    error: checks.filter((c) => c.status === "error").length,
    total: checks.length,
  };
  return { root, summary, checks };
};

const statusBadge = (status) => ({
  ready: "[READY]",
  warn: "[WARN ]",
  optional: "[OPT  ]",
  error: "[FAIL ]",
}[status] || "[INFO ]");

const printReport = (report) => {
  console.log(`\nHTStation 全功能环境自检 (${report.root})\n${"=".repeat(64)}`);
  for (const item of report.checks) {
    console.log(`\n${statusBadge(item.status)} ${item.title}`);
    for (const line of item.details) {
      console.log(`        - ${line}`);
    }
    if (item.fix) {
      console.log(`        -> 建议: ${item.fix}`);
    }
  }
  console.log(`\n${"=".repeat(64)}`);
  console.log(
    `汇总: ${report.summary.ready}/${report.summary.total} 就绪, `
    + `${report.summary.warn} 项待补齐, ${report.summary.optional} 项未启用(可选), ${report.summary.error} 项错误\n`,
  );
};

const isEntryPoint = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntryPoint) {
  loadDotEnv();
  const args = new Set(process.argv.slice(2));
  const report = await runDoctor();
  if (args.has("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }
  if (report.summary.error > 0 || (args.has("--strict") && report.summary.warn > 0)) {
    process.exitCode = 1;
  }
}
