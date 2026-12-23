import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runDoctor } from "../scripts/doctor.mjs";
import { discoverEnvironment, parseEnvContent, renderEnvFile } from "../scripts/setup-env.mjs";

const makeExecutableStub = async (filePath) => {
  await mkdir(join(filePath, ".."), { recursive: true });
  await writeFile(filePath, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(filePath, 0o755);
};

test("setup-env 自动探测同级 RoboTwin / LeRobot / Panthera / FluxVLA 目录与虚拟环境并生成完整 .env", async (t) => {
  const workspaceParent = await mkdtemp(join(tmpdir(), "htstation-env-setup-"));
  t.after(() => rm(workspaceParent, { recursive: true, force: true }));

  const fakeRepo = join(workspaceParent, "HTStation");
  const fakeHome = join(workspaceParent, "home");
  await mkdir(fakeRepo, { recursive: true });
  await mkdir(join(workspaceParent, "Panthera-HT_RoboTwin", "RoboTwin"), { recursive: true });
  await writeFile(join(workspaceParent, "Panthera-HT_RoboTwin", "RoboTwin", "collect_data.sh"), "#!/bin/bash\n");
  await mkdir(join(workspaceParent, "Panthera-HT_lerobot", "lerobot"), { recursive: true });
  await mkdir(join(workspaceParent, "Panthera-HT", "Panthera-HT_SDK"), { recursive: true });
  await mkdir(join(workspaceParent, "Panthera-HT_FluxVLA", "deploy", "panthera"), { recursive: true });

  await makeExecutableStub(join(fakeRepo, ".venv-analysis", "bin", "python"));
  await makeExecutableStub(join(fakeHome, ".conda", "envs", "RoboTwin", "bin", "python"));
  await makeExecutableStub(join(fakeHome, ".conda", "envs", "panthera-lerobot-v061", "bin", "python"));
  await makeExecutableStub(join(fakeHome, ".conda", "envs", "fluxvla", "bin", "python"));

  const discovered = await discoverEnvironment({ root: fakeRepo, home: fakeHome });
  assert.equal(discovered.robotwinRoot, join(workspaceParent, "Panthera-HT_RoboTwin", "RoboTwin"));
  assert.equal(discovered.lerobotRoot, join(workspaceParent, "Panthera-HT_lerobot"));
  assert.equal(discovered.pantheraRoot, join(workspaceParent, "Panthera-HT"));
  assert.equal(discovered.fluxvlaRoot, join(workspaceParent, "Panthera-HT_FluxVLA"));
  assert.equal(discovered.analysisPython, join(fakeRepo, ".venv-analysis", "bin", "python"));
  assert.equal(discovered.robotwinPython, join(fakeHome, ".conda", "envs", "RoboTwin", "bin", "python"));
  assert.equal(discovered.lerobotPython, join(fakeHome, ".conda", "envs", "panthera-lerobot-v061", "bin", "python"));
  assert.equal(discovered.fluxvlaPython, join(fakeHome, ".conda", "envs", "fluxvla", "bin", "python"));

  const rendered = renderEnvFile({ root: fakeRepo, role: "all", discovered });
  const parsed = parseEnvContent(rendered);
  assert.equal(parsed.get("HTSTATION_ANALYSIS_PYTHON"), discovered.analysisPython);
  assert.equal(parsed.get("HTSTATION_FLUXVLA_ROOT"), discovered.fluxvlaRoot);
  assert.ok(parsed.get("HTSTATION_REPORTER_TOKEN")?.startsWith("htr_"));
  assert.ok(parsed.get("HTSTATION_AGENT_CAPABILITIES")?.includes("fluxvla.dagger"));
});

test("doctor 逐模块核对核心平台、Track A/B/C 与 FluxVLA 就绪状态并报告缺失项", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "htstation-doctor-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(join(root, "node_modules"), { recursive: true });
  await writeFile(join(root, ".env"), "HTSTATION_PORT=4173\n", "utf8");
  const fakePy = join(root, "py", "python");
  await makeExecutableStub(fakePy);

  const fxRoot = join(root, "FluxVLA");
  await mkdir(join(fxRoot, "deploy", "panthera"), { recursive: true });
  await mkdir(join(fxRoot, "deploy", "configs"), { recursive: true });
  await writeFile(join(fxRoot, "deploy", "configs", "demo.yaml"), "policy: {}\n", "utf8");

  const report = await runDoctor({
    root,
    env: {
      HTSTATION_DATA_ROOT: join(root, "data"),
      HTSTATION_ANALYSIS_PYTHON: fakePy,
      HTSTATION_FLUXVLA_ROOT: fxRoot,
      HTSTATION_FLUXVLA_PYTHON: fakePy,
      HTSTATION_REPORTER_TOKEN: "htr_test_token",
    },
    probePython: async (_bin, mods) => ({
      ok: true,
      executable: true,
      version: "3.12.4",
      present: [...mods],
      missing: [],
      error: null,
    }),
  });

  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  assert.equal(byId.core.status, "ready");
  assert.equal(byId.track_a.status, "ready");
  assert.equal(byId.track_b.status, "ready");
  assert.equal(byId.track_c.status, "ready");
  assert.equal(byId.fluxvla.status, "ready");
  assert.equal(byId.robotwin.status, "optional");
  assert.equal(report.summary.error, 0);
});
