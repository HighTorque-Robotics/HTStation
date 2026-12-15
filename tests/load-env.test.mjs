import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../apps/station-agent/src/agent.mjs";
import { loadDotEnv } from "../scripts/load-env.mjs";

test("Agent 从 .env 启用相机探测并优先使用命令行指定的 Python", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "htstation-env-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, ".env");
  const env = { HTSTATION_LEROBOT_PYTHON: "/custom/python" };
  loadDotEnv(file, env);
  assert.equal(loadConfig(env).hardwareProbe, false);
  await writeFile(file, [
    'HTSTATION_AGENT_HARDWARE_PROBE="true"',
    'HTSTATION_LEROBOT_PYTHON="/env/python"',
  ].join("\n"));
  loadDotEnv(file, env);
  assert.equal(loadConfig(env).hardwareProbe, true);
  assert.equal(loadConfig(env).lerobotPython, "/custom/python");
});
