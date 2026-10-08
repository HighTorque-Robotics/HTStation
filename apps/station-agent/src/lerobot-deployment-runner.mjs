import { access, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

const wait = (durationMs) => new Promise((resolveWait) => setTimeout(resolveWait, durationMs));
const waitForChild = (child) => new Promise((resolveExit, rejectExit) => {
  child.once("error", rejectExit);
  child.once("close", (code, signal) => resolveExit({ code, signal }));
});

export const buildDeploymentArgs = ({ job, followerConfig }) => [
  "-u",
  "-m",
  "lerobot.scripts.lerobot_rollout",
  "--strategy.type=base",
  `--policy.path=${job.spec.checkpointPath}`,
  "--robot.type=panthera_follower",
  ...(followerConfig ? [`--robot.param_path=${followerConfig}`] : []),
  `--task=${job.spec.task}`,
  `--duration=${job.spec.duration}`,
  `--fps=${job.spec.fps}`,
  ...(job.spec.device ? [`--device=${job.spec.device}`] : []),
  "--display_data=false",
  "--play_sounds=false",
  "--return_to_initial_position=true",
];

export const runLerobotDeploymentJob = async ({
  job,
  config,
  report,
  getControls = async () => [],
  spawnImpl = spawn,
  signal = null,
} = {}) => {
  const python = config.lerobotPython || "python3";
  const lerobotRoot = config.lerobotRoot && resolve(config.lerobotRoot);
  let child = null;
  let controlTimer = null;
  let lastControlSequence = 0;
  let stopRequested = false;
  let lineBuffer = "";

  const log = (value) => {
    lineBuffer += String(value || "");
    const lines = lineBuffer.split(/\r?\n/);
    lineBuffer = lines.pop() || "";
    lines.filter(Boolean).forEach((message) => void report(job.id, { type: "deployment.log", message: message.slice(0, 2000) }).catch(() => undefined));
  };

  const pollControls = async () => {
    if (!child || stopRequested) return;
    try {
      const controls = await getControls(job.id, lastControlSequence);
      for (const control of controls || []) {
        lastControlSequence = Math.max(lastControlSequence, Number(control.sequence) || 0);
        if (control.command === "stop_deployment") {
          stopRequested = true;
          await report(job.id, { type: "deployment.phase.updated", phase: "stopping", message: "已收到停止部署命令，正在停止 LeRobot" }).catch(() => undefined);
          child.kill("SIGTERM");
        }
      }
    } catch {
      // 控制轮询短暂失败时继续等待进程退出；最终状态仍由进程结果决定。
    } finally {
      if (child && !stopRequested) controlTimer = setTimeout(() => void pollControls(), Number(config.lerobotControlPollIntervalMs) || 200);
    }
  };

  try {
    if (job.spec?.motionAuthorized !== true) throw Object.assign(new Error("部署任务未通过运动授权门禁"), { code: "MOTION_NOT_AUTHORIZED" });
    if (!lerobotRoot || !(await stat(join(lerobotRoot, "lerobot")).catch(() => null))) throw new Error("未配置有效的 HTSTATION_LEROBOT_ROOT");
    if (!job.spec?.checkpointPath || !(await access(job.spec.checkpointPath).then(() => true).catch(() => false))) throw new Error("模型权重路径不存在");
    await report(job.id, { type: "deployment.phase.updated", phase: "preflight", runtime: { phase: "preflight", executorStatus: "preparing" }, message: "部署前检查通过，准备连接 Panthera Follower 和相机" });
    const args = buildDeploymentArgs({ job, followerConfig: config.pantheraFollowerConfig });
    child = spawnImpl(python, args, {
      cwd: lerobotRoot,
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const abort = () => { stopRequested = true; child.kill?.("SIGTERM"); };
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout?.on("data", log);
    child.stderr?.on("data", log);
    child.on("error", (error) => log(`部署进程启动失败：${error.message}\n`));
    await report(job.id, { status: "running", type: "deployment.phase.updated", phase: "running", runtime: { phase: "running", executorStatus: "running" }, message: "LeRobot 推理已启动，机械臂将按授权任务执行" });
    controlTimer = setTimeout(() => void pollControls(), 0);
    const exit = await waitForChild(child);
    signal?.removeEventListener("abort", abort);
    if (lineBuffer) log(`${lineBuffer}\n`);
    if (stopRequested) {
      await report(job.id, { status: "cancelled", runtime: { phase: "stopped", executorStatus: "stopped", exitCode: exit.code, signal: exit.signal }, message: "模型部署已停止" });
    } else if (exit.code === 0) {
      await report(job.id, { status: "completed", runtime: { phase: "completed", executorStatus: "completed", exitCode: exit.code }, message: "模型部署已完成" });
    } else {
      await report(job.id, { status: "failed", code: "LEROBOT_DEPLOYMENT_FAILED", runtime: { phase: "failed", executorStatus: "failed", exitCode: exit.code, signal: exit.signal }, message: `LeRobot 部署进程失败（退出码 ${exit.code ?? "未知"}）` });
    }
  } catch (error) {
    await report(job.id, { status: "failed", code: error.code || "LEROBOT_DEPLOYMENT_FAILED", runtime: { phase: "failed", executorStatus: "failed" }, message: error.message || String(error) }).catch(() => undefined);
  } finally {
    if (controlTimer) clearTimeout(controlTimer);
    if (child && !child.killed && stopRequested) child.kill("SIGTERM");
    await wait(0);
  }
};
