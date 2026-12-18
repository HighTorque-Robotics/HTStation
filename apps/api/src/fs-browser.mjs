import { execFile } from "node:child_process";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const CHECKPOINT_FILE_RE = /^(config\.(?:py|json)|norm_stats\.json|dataset_statistics\.json|model\.safetensors(?:\.index\.json)?|params|SHA256SUMS|.*\.(safetensors|pt|pth|ckpt|onnx))$/i;

const parseStepFromSegment = (segment) => {
  const value = String(segment || "").trim();
  if (/^\d{3,8}$/.test(value)) return Number(value);
  const kMatch = value.match(/(?:^|[_-])(\d+(?:\.\d+)?)k(?:$|[_-])/i);
  if (kMatch) return Math.round(Number(kMatch[1]) * 1000);
  const stepMatch = value.match(/(?:step|ckpt|iter)[_-]?(\d{2,8})/i);
  if (stepMatch) return Number(stepMatch[1]);
  return null;
};

export const inspectCheckpointDirectory = async (dirPath) => {
  const resolved = resolve(dirPath);
  const entries = await readdir(resolved, { withFileTypes: true }).catch(() => []);
  const fileNames = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  const dirNames = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const markers = fileNames.filter((name) => CHECKPOINT_FILE_RE.test(name)).sort();
  if (dirNames.includes("pretrained_model")) markers.push("pretrained_model/");
  if (dirNames.includes("params")) markers.push("params/");
  if (fileNames.includes("_METADATA") || fileNames.includes("manifest.ocdbt")) markers.push("orbax");
  let detectedNormStatsPath = fileNames.includes("norm_stats.json") ? join(resolved, "norm_stats.json") : null;
  if (!detectedNormStatsPath && dirNames.includes("assets")) {
    const assetEntries = await readdir(join(resolved, "assets"), { withFileTypes: true }).catch(() => []);
    for (const sub of assetEntries) {
      if (!sub.isDirectory()) continue;
      const cand = join(resolved, "assets", sub.name, "norm_stats.json");
      if (await stat(cand).then((s) => s.isFile()).catch(() => false)) {
        detectedNormStatsPath = cand;
        markers.push(`assets/${sub.name}/norm_stats.json`);
        break;
      }
    }
  }

  let policyType = null;
  let suggestedFramework = null;
  if (fileNames.includes("config.json")) {
    try {
      const config = JSON.parse(await readFile(join(resolved, "config.json"), "utf8"));
      if (typeof config?.type === "string" && config.type.trim()) {
        policyType = config.type.trim();
        suggestedFramework = "lerobot";
      }
      if (config?.model_type && /pi0|paligemma|fluxvla/i.test(String(config.model_type))) {
        suggestedFramework = "fluxvla";
      }
    } catch {
      // 忽略非标准 config.json
    }
  }
  const nearby = async (...names) => {
    for (const dir of [resolved, dirname(resolved)]) {
      for (const name of names) {
        const candidate = join(dir, name);
        if ((await stat(candidate).catch(() => null))?.isFile()) return candidate;
      }
    }
    return null;
  };
  const modelConfig = markers.length ? await nearby("config.py") : null;
  if (modelConfig || fileNames.includes("dataset_statistics.json")) suggestedFramework = "fluxvla";
  if (!suggestedFramework) {
    if (dirNames.includes("params") || markers.includes("orbax")) {
      suggestedFramework = "openpi";
    } else if (detectedNormStatsPath) {
      suggestedFramework = /openpi/i.test(resolved) || dirNames.includes("assets") ? "openpi" : "fluxvla";
    } else if (fileNames.some((name) => /\.safetensors$/i.test(name))) {
      suggestedFramework = "lerobot";
    }
  }

  const leaf = basename(resolved);
  const parent = basename(dirname(resolved));
  const grandParent = basename(dirname(dirname(resolved)));
  const suggestedStep = parseStepFromSegment(leaf) ?? parseStepFromSegment(parent);
  const suggestedName = ["pretrained_model", "params", "last"].includes(leaf) || /^\d+$/.test(leaf)
    ? [grandParent, parent, leaf].filter((part) => part && part !== "checkpoints" && part !== "pretrained_model").slice(-2).join("-") || leaf
    : leaf;

  return {
    detected: markers.length > 0,
    markers: markers.slice(0, 12),
    policyType,
    suggestedFramework,
    ...(suggestedFramework === "fluxvla" && {
      suggestedCheckpointPath: fileNames.includes("model.safetensors") && !fileNames.includes("model.safetensors.index.json")
        ? join(resolved, "model.safetensors") : resolved,
      suggestedFluxvlaSpec: { modelConfig, normStatsPath: await nearby("dataset_statistics.json", "norm_stats.json") },
    }),
    suggestedStep,
    suggestedName,
    normStatsPath: detectedNormStatsPath,
  };
};

export const browseDirectory = async (requestedPath = "", { extraShortcuts = [] } = {}) => {
  const home = homedir();
  const raw = typeof requestedPath === "string" && requestedPath.trim()
    ? requestedPath.trim().replace(/^~(?=\/|$)/, home)
    : home;
  const currentPath = resolve(raw);
  const info = await stat(currentPath);
  if (!info.isDirectory()) {
    throw Object.assign(new Error(`路径不是目录：${currentPath}`), { code: "NOT_A_DIRECTORY", status: 400 });
  }

  const rawEntries = await readdir(currentPath, { withFileTypes: true });
  const directories = [];
  const files = [];

  for (const entry of rawEntries) {
    if (entry.name.startsWith(".")) continue;
    const fullPath = join(currentPath, entry.name);
    if (entry.isDirectory()) {
      const childNames = await readdir(fullPath).catch(() => []);
      const childMarkers = childNames.filter((name) => CHECKPOINT_FILE_RE.test(name) || name === "pretrained_model" || name === "params").slice(0, 4);
      directories.push({
        name: entry.name,
        path: fullPath,
        kind: "directory",
        isCheckpoint: childMarkers.length > 0,
        markers: childMarkers,
      });
    } else if (entry.isFile() && CHECKPOINT_FILE_RE.test(entry.name)) {
      files.push({
        name: entry.name,
        path: fullPath,
        kind: "file",
      });
    }
  }

  directories.sort((left, right) => Number(right.isCheckpoint) - Number(left.isCheckpoint) || left.name.localeCompare(right.name));
  files.sort((left, right) => left.name.localeCompare(right.name));

  const candidateShortcuts = [
    { label: "主目录 (~)", path: home },
    { label: "桌面", path: join(home, "Desktop") },
    ...extraShortcuts,
    { label: "/mnt", path: "/mnt" },
  ];
  const shortcuts = [];
  const seen = new Set();
  for (const shortcut of candidateShortcuts) {
    if (!shortcut?.path) continue;
    const resolvedShortcut = resolve(shortcut.path);
    if (seen.has(resolvedShortcut)) continue;
    const exists = await stat(resolvedShortcut).then((s) => s.isDirectory()).catch(() => false);
    if (exists) {
      seen.add(resolvedShortcut);
      shortcuts.push({ label: shortcut.label, path: resolvedShortcut });
    }
  }

  const parentPath = dirname(currentPath);
  return {
    path: currentPath,
    parent: parentPath !== currentPath ? parentPath : null,
    shortcuts,
    directories: directories.slice(0, 200),
    files: files.slice(0, 50),
    checkpointMeta: await inspectCheckpointDirectory(currentPath),
  };
};

export const pickLocalDirectory = async ({ initialPath = "", title = "选择模型权重目录" } = {}) => {
  const home = homedir();
  const startPath = typeof initialPath === "string" && initialPath.trim()
    ? resolve(initialPath.trim().replace(/^~(?=\/|$)/, home))
    : home;
  const validStart = await stat(startPath).then((s) => (s.isDirectory() ? startPath : dirname(startPath))).catch(() => home);

  if (process.platform === "darwin") {
    try {
      const script = `POSIX path of (choose folder with prompt "${title.replaceAll('"', '\\"')}")`;
      const { stdout } = await execFileAsync("osascript", ["-e", script], { timeout: 120_000 });
      const selected = stdout.trim().replace(/\/+$/, "") || "/";
      return { cancelled: false, path: selected, checkpointMeta: await inspectCheckpointDirectory(selected) };
    } catch (error) {
      if (String(error?.stderr || "").includes("-128")) return { cancelled: true, path: null };
      throw Object.assign(new Error("当前环境无法打开系统目录选择器"), { code: "NATIVE_PICKER_UNAVAILABLE", status: 503 });
    }
  }

  if (process.platform === "linux") {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      throw Object.assign(new Error("当前为无界面环境，请使用内置目录浏览器"), { code: "NATIVE_PICKER_UNAVAILABLE", status: 503 });
    }
    const filenameArg = validStart.endsWith("/") ? validStart : `${validStart}/`;
    const hasZenity = await access("/usr/bin/zenity").then(() => true).catch(() => false);
    if (hasZenity) {
      try {
        const { stdout } = await execFileAsync("zenity", [
          "--file-selection",
          "--directory",
          `--title=${title}`,
          `--filename=${filenameArg}`,
        ], { timeout: 120_000 });
        const selected = stdout.trim();
        if (!selected) return { cancelled: true, path: null };
        return { cancelled: false, path: selected, checkpointMeta: await inspectCheckpointDirectory(selected) };
      } catch (error) {
        if (error?.code === 1) return { cancelled: true, path: null };
        throw Object.assign(new Error("系统目录选择器调用失败，请使用内置目录浏览器"), { code: "NATIVE_PICKER_UNAVAILABLE", status: 503 });
      }
    }
    const hasKdialog = await access("/usr/bin/kdialog").then(() => true).catch(() => false);
    if (hasKdialog) {
      try {
        const { stdout } = await execFileAsync("kdialog", ["--getexistingdirectory", validStart, "--title", title], { timeout: 120_000 });
        const selected = stdout.trim();
        if (!selected) return { cancelled: true, path: null };
        return { cancelled: false, path: selected, checkpointMeta: await inspectCheckpointDirectory(selected) };
      } catch (error) {
        if (error?.code === 1) return { cancelled: true, path: null };
        throw Object.assign(new Error("系统目录选择器调用失败，请使用内置目录浏览器"), { code: "NATIVE_PICKER_UNAVAILABLE", status: 503 });
      }
    }
  }

  throw Object.assign(new Error("当前系统不支持原生目录选择器，请使用内置目录浏览器"), { code: "NATIVE_PICKER_UNAVAILABLE", status: 503 });
};
