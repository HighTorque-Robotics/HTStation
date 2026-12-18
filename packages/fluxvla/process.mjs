import { realpath } from "node:fs/promises";
import { basename, dirname, normalize, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const exec = promisify(execFile);
const probeScript = `
import json, sys, msgpack, zmq
with zmq.Context() as context, context.socket(zmq.REQ) as sock:
    sock.linger = 0
    sock.connect(sys.argv[1])
    sock.send(msgpack.packb({"endpoint": "get_status", "data": {}}, use_bin_type=True))
    if not sock.poll(int(sys.argv[2]), zmq.POLLIN):
        raise TimeoutError("get_status timed out")
    reply = msgpack.unpackb(sock.recv(), raw=False)
    print(json.dumps({k: reply.get(k) for k in ("status", "checkpoint_dir", "checkpoint", "model")}))
`;

export const probeFluxvlaStatus = async ({ python, endpoint, timeoutMs = 3000, signal }) => {
  const { stdout } = await exec(python, ["-c", probeScript, endpoint, String(timeoutMs)], { timeout: timeoutMs + 500, signal });
  return JSON.parse(stdout);
};

export const waitForFluxvlaPolicyReady = async ({
  python, endpoint, timeoutMs = 180000, probeImpl = probeFluxvlaStatus, signal,
}) => {
  const deadline = Date.now() + timeoutMs;
  let reason;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    try {
      const status = await probeImpl({ python, endpoint, timeoutMs: Math.min(3000, deadline - Date.now()), signal });
      if (status?.status === "ready") return status;
      reason = status?.status;
    } catch (error) {
      reason = error.message;
    }
    await delay(Math.min(500, Math.max(0, deadline - Date.now())), undefined, { signal });
  }
  throw new Error(`等待 FluxVLA 推理端点 ${endpoint} 超时：${reason || "未就绪"}`);
};

// Register immediately after spawn, before reporting phases or probing readiness.
export const trackChild = (child) => {
  const process = { child, finished: false };
  process.closed = new Promise((resolve) => {
    const finish = (result) => { process.finished = true; resolve(result); };
    child.once("error", (error) => finish({ error }));
    child.once("close", (code, signal) => finish({ code, signal }));
  });
  return process;
};

export const terminateChild = async (process) => {
  if (!process || process.finished) return;
  if (process.stopping) return process.stopping;
  process.child.kill("SIGTERM");
  const timer = setTimeout(() => { if (!process.finished) process.child.kill("SIGKILL"); }, 5000);
  process.stopping = process.closed.finally(() => clearTimeout(timer));
  await process.stopping;
};

// Match deploy.panthera.policy_client._same_checkpoint across different mount points.
export const sameCheckpoint = (expected, reported) => {
  if (!expected || typeof reported !== "string" || !reported.trim()) return false;
  const left = normalize(expected).replace(/\/$/, "");
  const right = normalize(reported).replace(/\/$/, "");
  if (left === right) return true;
  const containers = ["checkpoint", "checkpoints", "ckpts", "weights", "hf_ckpt"];
  const width = containers.includes(basename(dirname(left))) ? 3 : 2;
  const suffix = left.split("/").filter(Boolean).slice(-width);
  return suffix.length === width && !containers.includes(suffix[0]) && suffix[0] !== ".."
    && suffix.join("/") === right.split("/").slice(-width).join("/");
};

// IPC servers share the station filesystem. Resolve symlinks without matching path suffixes.
export const sameLocalCheckpoint = async (root, expected, reported) => {
  if (!expected || typeof reported !== "string" || !reported) return false;
  const paths = await Promise.all([expected, reported].map((path) => realpath(resolve(root, path)).catch(() => null)));
  return Boolean(paths[0]) && paths[0] === paths[1];
};
