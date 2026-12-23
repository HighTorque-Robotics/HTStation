#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { access, constants, copyFile, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

const isExecutableFile = async (targetPath) => {
  if (!targetPath) return false;
  try {
    const info = await stat(targetPath);
    if (!info.isFile()) return false;
    await access(targetPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export const parseEnvContent = (content) => {
  const entries = new Map();
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    entries.set(key, val);
  }
  return entries;
};

const findFirstMatchingPath = async (candidates, validator) => {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (await validator(candidate)) return candidate;
  }
  return null;
};

const listCondaAndVenvPythons = async (root, home) => {
  const envRoots = [
    join(home, ".conda", "envs"),
    join(home, "miniconda3", "envs"),
    join(home, "anaconda3", "envs"),
    join(home, "mambaforge", "envs"),
    "/opt/conda/envs",
    "/opt/venvs",
  ];
  const found = [];

  const localVenv = join(root, ".venv-analysis", "bin", "python");
  if (await isExecutableFile(localVenv)) {
    found.push({ name: ".venv-analysis", python: localVenv });
  }

  for (const envRoot of envRoots) {
    if (!(await exists(envRoot, "dir"))) continue;
    const dirs = await readdir(envRoot, { withFileTypes: true }).catch(() => []);
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const py = join(envRoot, d.name, "bin", "python");
      if (await isExecutableFile(py)) {
        found.push({ name: d.name, python: py });
      }
    }
  }
  return found;
};

const matchEnvPython = (envs, patterns) => {
  for (const pattern of patterns) {
    const hit = envs.find((e) => pattern.test(e.name));
    if (hit) return hit.python;
  }
  return null;
};

export const discoverEnvironment = async ({ root = repositoryRoot, home = homedir(), existing = new Map() } = {}) => {
  const parent = dirname(root);
  const searchBases = [parent, "/opt/htstation", join(home, "project"), join(home, "projects"), join(home, "Desktop")]
    .filter((item, idx, arr) => item && arr.indexOf(item) === idx);

  const robotwinRoot = await findFirstMatchingPath(
    [
      existing.get("HTSTATION_ROBOTWIN_ROOT"),
      ...searchBases.flatMap((base) => [
        join(base, "Panthera-HT_RoboTwin", "RoboTwin"),
        join(base, "RoboTwin"),
      ]),
    ],
    (dir) => exists(join(dir, "collect_data.sh"), "file"),
  );

  const lerobotRoot = await findFirstMatchingPath(
    [
      existing.get("HTSTATION_LEROBOT_ROOT"),
      ...searchBases.map((base) => join(base, "Panthera-HT_lerobot")),
    ],
    (dir) => exists(join(dir, "lerobot"), "dir"),
  );

  const pantheraRoot = await findFirstMatchingPath(
    [
      existing.get("HTSTATION_PANTHERA_ROOT"),
      ...searchBases.map((base) => join(base, "Panthera-HT")),
    ],
    async (dir) => (await exists(join(dir, "Panthera-HT_SDK"), "dir")) || (await exists(join(dir, "panthera_python"), "dir")),
  );

  const fluxvlaRoot = await findFirstMatchingPath(
    [
      existing.get("HTSTATION_FLUXVLA_ROOT"),
      ...searchBases.map((base) => join(base, "Panthera-HT_FluxVLA")),
    ],
    (dir) => exists(join(dir, "deploy", "panthera"), "dir"),
  );

  const envs = await listCondaAndVenvPythons(root, home);

  const analysisPython = (await isExecutableFile(existing.get("HTSTATION_ANALYSIS_PYTHON")))
    ? existing.get("HTSTATION_ANALYSIS_PYTHON")
    : matchEnvPython(envs, [/^\.venv-analysis$/i, /htstation[-_]?analysis/i]);

  const robotwinPython = (await isExecutableFile(existing.get("HTSTATION_ROBOTWIN_PYTHON")))
    ? existing.get("HTSTATION_ROBOTWIN_PYTHON")
    : matchEnvPython(envs, [/^robotwin$/i, /robotwin/i]);

  const lerobotPython = (await isExecutableFile(existing.get("HTSTATION_LEROBOT_PYTHON")))
    ? existing.get("HTSTATION_LEROBOT_PYTHON")
    : matchEnvPython(envs, [/panthera[-_]?lerobot/i, /lerobot/i]);

  const fluxvlaPython = (await isExecutableFile(existing.get("HTSTATION_FLUXVLA_PYTHON")))
    ? existing.get("HTSTATION_FLUXVLA_PYTHON")
    : matchEnvPython(envs, [/^fluxvla$/i, /fluxvla/i, /openpi/i]);

  const pantheraPython = (await isExecutableFile(existing.get("HTSTATION_PANTHERA_PYTHON")))
    ? existing.get("HTSTATION_PANTHERA_PYTHON")
    : (matchEnvPython(envs, [/^panthera$/i, /panthera[-_]?sdk/i]) || lerobotPython || fluxvlaPython);

  return {
    robotwinRoot,
    lerobotRoot,
    pantheraRoot,
    fluxvlaRoot,
    analysisPython,
    robotwinPython,
    lerobotPython,
    fluxvlaPython,
    pantheraPython,
    discoveredEnvs: envs,
  };
};

export const renderEnvFile = ({ root = repositoryRoot, role = "all", serverUrl = "http://127.0.0.1:4173", discovered = {}, existing = new Map() } = {}) => {
  const get = (key, fallback = "") => existing.get(key) || fallback;
  const capabilities = ["hardware.discovery"];
  if (discovered.lerobotRoot) capabilities.push("lerobot.collection", "lerobot.deployment");
  if (discovered.robotwinRoot) capabilities.push("robotwin.collection", "robotwin.replay");
  if (discovered.fluxvlaRoot) capabilities.push("fluxvla.deployment", "fluxvla.dagger");

  const reporterToken = get("HTSTATION_REPORTER_TOKEN") || `htr_${randomBytes(18).toString("hex")}`;
  const lines = [
    "# HTStation 环境配置（由 scripts/setup-env.mjs 生成，勿提交 Git）",
    `# 设备角色: ${role}`,
    "",
  ];

  if (role === "all" || role === "server") {
    lines.push(
      "# --- 中心服务端 ---",
      `HTSTATION_PORT=${get("HTSTATION_PORT", "4173")}`,
      `HTSTATION_DATA_ROOT=${get("HTSTATION_DATA_ROOT", join(root, "HTStationData"))}`,
      `HTSTATION_EXECUTION_MODE=${get("HTSTATION_EXECUTION_MODE", "agent")}`,
      `HTSTATION_COLOCATED_AGENT=${get("HTSTATION_COLOCATED_AGENT", role === "all" ? "true" : "false")}`,
      `HTSTATION_COLOCATED_AGENT_URL=${get("HTSTATION_COLOCATED_AGENT_URL", "http://127.0.0.1:4174")}`,
      `HTSTATION_REPORTER_TOKEN=${reporterToken}`,
      "",
    );
  }

  lines.push(
    "# --- 质检 / 转换 / 模型审计 / 评测解析 Python（推荐轻量独立环境） ---",
    discovered.analysisPython
      ? `HTSTATION_ANALYSIS_PYTHON=${discovered.analysisPython}`
      : `# HTSTATION_ANALYSIS_PYTHON=${join(root, ".venv-analysis", "bin", "python")}`,
    "",
  );

  if (role === "all" || role === "station") {
    lines.push(
      "# --- Station Agent ---",
      `HTSTATION_AGENT_SERVER_URL=${get("HTSTATION_AGENT_SERVER_URL", serverUrl)}`,
      `HTSTATION_AGENT_RUNNER=${get("HTSTATION_AGENT_RUNNER", discovered.robotwinRoot ? "robotwin" : "mock")}`,
      `HTSTATION_AGENT_STATUS_HOST=${get("HTSTATION_AGENT_STATUS_HOST", "127.0.0.1")}`,
      `HTSTATION_AGENT_STATUS_PORT=${get("HTSTATION_AGENT_STATUS_PORT", "4174")}`,
      `HTSTATION_AGENT_ENABLE_JOB_POLLING=${get("HTSTATION_AGENT_ENABLE_JOB_POLLING", "true")}`,
      `HTSTATION_AGENT_DATA_ROOT=${get("HTSTATION_AGENT_DATA_ROOT", join(root, "HTStationData", "agent-staging"))}`,
      `HTSTATION_AGENT_CAPABILITIES=${get("HTSTATION_AGENT_CAPABILITIES", capabilities.join(","))}`,
      `HTSTATION_AGENT_HARDWARE_PROBE=${get("HTSTATION_AGENT_HARDWARE_PROBE", discovered.pantheraRoot ? "true" : "false")}`,
      `HTSTATION_AGENT_HARDWARE_INTERVAL_MS=${get("HTSTATION_AGENT_HARDWARE_INTERVAL_MS", "15000")}`,
      `HTSTATION_LEROBOT_CONTROL_POLL_INTERVAL_MS=${get("HTSTATION_LEROBOT_CONTROL_POLL_INTERVAL_MS", "200")}`,
      "",
    );
  }

  lines.push(
    "# --- RoboTwin 仿真采集 ---",
    discovered.robotwinRoot ? `HTSTATION_ROBOTWIN_ROOT=${discovered.robotwinRoot}` : "# HTSTATION_ROBOTWIN_ROOT=/opt/htstation/Panthera-HT_RoboTwin/RoboTwin",
    discovered.robotwinPython ? `HTSTATION_ROBOTWIN_PYTHON=${discovered.robotwinPython}` : "# HTSTATION_ROBOTWIN_PYTHON=/opt/conda/envs/RoboTwin/bin/python",
    "",
    "# --- Panthera LeRobot 真机采集与转换 ---",
    discovered.lerobotRoot ? `HTSTATION_LEROBOT_ROOT=${discovered.lerobotRoot}` : "# HTSTATION_LEROBOT_ROOT=/opt/htstation/Panthera-HT_lerobot",
    discovered.lerobotPython ? `HTSTATION_LEROBOT_PYTHON=${discovered.lerobotPython}` : "# HTSTATION_LEROBOT_PYTHON=/opt/conda/envs/panthera-lerobot/bin/python",
    discovered.pantheraRoot ? `HTSTATION_PANTHERA_ROOT=${discovered.pantheraRoot}` : "# HTSTATION_PANTHERA_ROOT=/opt/htstation/Panthera-HT",
    "",
    "# --- FluxVLA 三步真机执行舱 ---",
    discovered.fluxvlaRoot ? `HTSTATION_FLUXVLA_ROOT=${discovered.fluxvlaRoot}` : "# HTSTATION_FLUXVLA_ROOT=/opt/htstation/Panthera-HT_FluxVLA",
    discovered.fluxvlaPython ? `HTSTATION_FLUXVLA_PYTHON=${discovered.fluxvlaPython}` : "# HTSTATION_FLUXVLA_PYTHON=/opt/conda/envs/fluxvla/bin/python",
    discovered.pantheraPython ? `HTSTATION_PANTHERA_PYTHON=${discovered.pantheraPython}` : "# HTSTATION_PANTHERA_PYTHON=/opt/conda/envs/panthera/bin/python",
    `HTSTATION_FLUXVLA_SERVE_MODE=${get("HTSTATION_FLUXVLA_SERVE_MODE", "local_ipc")}`,
  );

  if (existing.get("HTSTATION_FLUXVLA_TCP_ENDPOINT")) {
    lines.push(`HTSTATION_FLUXVLA_TCP_ENDPOINT=${existing.get("HTSTATION_FLUXVLA_TCP_ENDPOINT")}`);
  } else {
    lines.push("# HTSTATION_FLUXVLA_TCP_ENDPOINT=tcp://192.168.1.108:15550");
  }
  if (existing.get("DATABASE_URL")) {
    lines.push("", `DATABASE_URL=${existing.get("DATABASE_URL")}`);
  }
  lines.push("");
  return lines.join("\n");
};

const parseCliArgs = (argv) => {
  const opts = { write: false, role: "all", serverUrl: "http://127.0.0.1:4173" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--write") opts.write = true;
    else if (arg === "--role" && argv[i + 1]) {
      opts.role = argv[i + 1];
      i += 1;
    } else if (arg === "--server-url" && argv[i + 1]) {
      opts.serverUrl = argv[i + 1];
      i += 1;
    }
  }
  return opts;
};

const isEntryPoint = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntryPoint) {
  const opts = parseCliArgs(process.argv.slice(2));
  const envPath = join(repositoryRoot, ".env");
  const existing = (await exists(envPath, "file"))
    ? parseEnvContent(await readFile(envPath, "utf8"))
    : new Map();
  const discovered = await discoverEnvironment({ root: repositoryRoot, existing });
  const rendered = renderEnvFile({
    root: repositoryRoot,
    role: opts.role,
    serverUrl: opts.serverUrl,
    discovered,
    existing,
  });

  if (opts.write) {
    if (await exists(envPath, "file")) {
      await copyFile(envPath, `${envPath}.bak`);
      console.log(`已备份原配置至 ${envPath}.bak`);
    }
    await writeFile(envPath, rendered, "utf8");
    console.log(`已写入 ${envPath}（角色: ${opts.role}）。接下来请运行 npm run doctor 验证全功能环境。`);
  } else {
    console.log("# 预览模式（未修改 .env；传入 --write 即可写入并自动备份原文件）\n");
    console.log(rendered);
  }
}
