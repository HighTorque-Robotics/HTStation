import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { scanDatasetDirectory } from "../../api/src/data-service.mjs";

const execFileAsync = promisify(execFile);
const scannerPath = fileURLToPath(new URL("./lerobot_dataset_scan.py", import.meta.url));

export const readLerobotProgress = async (datasetRoot) => {
  const { readFile } = await import("node:fs/promises");
  try {
    const info = JSON.parse(await readFile(`${datasetRoot}/meta/info.json`, "utf8"));
    return Number.isInteger(info.total_episodes) ? info.total_episodes : 0;
  } catch {
    return 0;
  }
};

export const scanLerobotDataset = async ({ root, expectedEpisodes, python }) => {
  const { stdout } = await execFileAsync(python, ["-u", scannerPath, root, String(expectedEpisodes)], {
    timeout: 30000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const metadata = JSON.parse(stdout.trim().split("\n").at(-1));
  const manifest = await scanDatasetDirectory(root);
  return { ...manifest, ...metadata, episodeNumbers: metadata.metadata.episodes.map((episode) => episode.episodeIndex) };
};
