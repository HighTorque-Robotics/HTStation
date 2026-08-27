import { spawn } from "node:child_process";

const children = [];

const start = (label, command, args, env = {}) => {
  const child = spawn(command, args, {
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  child.on("exit", (code, signal) => {
    if (code && !signal) console.error(`[${label}] 已退出，状态码 ${code}`);
  });
  children.push(child);
  return child;
};

start("HTStation", process.execPath, ["apps/api/src/server.mjs"]);

if (process.env.HTSTATION_AGENT_DISABLE !== "true") {
  start("Station Agent", process.execPath, ["apps/station-agent/src/agent.mjs"]);
} else {
  console.log("[Station Agent] 已通过 HTSTATION_AGENT_DISABLE=true 禁用");
}

const stop = () => {
  children.forEach((child) => child.kill("SIGTERM"));
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
