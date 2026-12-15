import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fluxvlaProfile } from "../contracts/src/index.mjs";

export const isYamlProfilePath = (value) =>
  typeof value === "string" && !/[\x00-\x1f\x7f]/.test(value) && /\.ya?ml$/i.test(value);

// Resolve on the consuming host so each station can have its own checkout and home.
export const locateFluxvlaProfile = async (root, spec) => {
  const input = fluxvlaProfile(spec);
  if (!isYamlProfilePath(input)) {
    throw Object.assign(new Error("部署 Profile 路径必须指向 .yaml 或 .yml 文件"), { code: "MODEL_PATH_UNSAFE" });
  }
  const candidate = input.startsWith("~/") ? resolve(homedir(), input.slice(2)) : resolve(root, input);
  const path = await realpath(candidate);
  if (!isYamlProfilePath(path)) {
    throw Object.assign(new Error("部署 Profile 链接的目标必须是 YAML 文件"), { code: "MODEL_PATH_UNSAFE" });
  }
  const info = await stat(path);
  if (!info.isFile()) throw new Error("部署 Profile 不是普通文件");
  await access(path, constants.R_OK);
  return { path, info };
};
