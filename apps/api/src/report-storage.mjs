import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, normalize, resolve, sep } from "node:path";
import { invariant } from "./errors.mjs";

const safeId = (value, label = "报告 ID") => {
  const id = String(value || "").trim();
  invariant(/^[A-Za-z0-9_-]{1,128}$/.test(id), 400, "INVALID_REPORT_ID", `${label}格式无效`);
  return id;
};

const safeRelativePath = (value) => {
  invariant(typeof value === "string" && value.trim(), 400, "INVALID_FILE_PATH", "文件路径不能为空");
  const normalized = normalize(value).replaceAll("\\", "/");
  invariant(!normalized.startsWith("/") && normalized !== "." && !normalized.split("/").includes(".."), 400, "INVALID_FILE_PATH", "文件路径不安全");
  return normalized;
};

const isPathWithin = (target, root) => target === root || target.startsWith(`${root}${sep}`);

export class ReportStorage {
  constructor(dataRoot) {
    this.dataRoot = resolve(dataRoot);
  }

  dirFor(category, reportId) {
    const dir = resolve(join(this.dataRoot, safeId(category, "报告目录"), safeId(reportId)));
    invariant(isPathWithin(dir, this.dataRoot), 400, "INVALID_REPORT_PATH", "报告目录超出允许范围");
    return dir;
  }

  async writeJson(category, reportId, filename, payload) {
    const dir = this.dirFor(category, reportId);
    const relativePath = safeRelativePath(filename);
    const filePath = resolve(join(dir, relativePath));
    invariant(isPathWithin(filePath, dir), 400, "INVALID_FILE_PATH", "文件路径超出报告目录");
    await mkdir(dir, { recursive: true });
    await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    return { dir, filePath, relativePath };
  }

  async readJson(category, reportId, filename) {
    const filePath = this.resolveArtifactPath(category, reportId, filename);
    const content = await readFile(filePath, "utf8");
    return JSON.parse(content);
  }

  resolveArtifactPath(category, reportId, relativePath) {
    const dir = this.dirFor(category, reportId);
    const safePath = safeRelativePath(relativePath);
    const filePath = resolve(join(dir, safePath));
    invariant(isPathWithin(filePath, dir), 400, "INVALID_FILE_PATH", "文件路径超出报告目录");
    return filePath;
  }

  async removeReportDir(category, reportId) {
    const dir = this.dirFor(category, reportId);
    await rm(dir, { recursive: true, force: true });
  }
}
