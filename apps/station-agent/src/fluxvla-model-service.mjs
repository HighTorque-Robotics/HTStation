import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parse } from "yaml";
import { createInterface } from "node:readline";
import { buildFluxvlaServeArgs } from "../../../packages/contracts/src/index.mjs";
import { locateFluxvlaProfile } from "../../../packages/fluxvla/profile-path.mjs";
import { probeFluxvlaStatus, sameLocalCheckpoint, terminateChild, trackChild, waitForFluxvlaPolicyReady } from "../../../packages/fluxvla/process.mjs";

// One resident policy per station. Only an explicit service request replaces it.
export class StationModelService {
  constructor(config, { spawnImpl = spawn, waitReady = waitForFluxvlaPolicyReady, probe = probeFluxvlaStatus, onChange = () => {} } = {}) {
    this.config = config;
    this.onChange = onChange;
    this.spawnImpl = spawnImpl;
    this.waitReady = waitReady;
    this.probe = probe;
    this.current = null;
    this.closed = false;
  }

  get status() { return this.current?.status || this.stopStatus || null; }

  apply(request) {
    if (!request || this.closed || this.status?.id === request.id) return;
    const previous = this.current;
    if (request.action === "stop") {
      this.stopStatus = { id: request.id, state: "stopping" };
      this.current = null;
      this.releasing = this.release(previous).then(() => {
        if (this.stopStatus?.id === request.id) {
          this.stopStatus.state = "stopped";
          this.onChange();
        }
      });
      return;
    }
    this.stopStatus = null;
    const entry = { status: { id: request.id, startedAt: new Date().toISOString(), logs: [], state: "loading" }, abort: new AbortController() };
    this.current = entry;
    entry.task = this.run(entry, previous, request);
  }

  async release(entry) {
    if (!entry) return;
    entry.abort.abort();
    await terminateChild(entry.process);
    await entry.task;
  }

  async run(entry, previous, request) {
    const tail = entry.status.logs;
    try {
      await this.releasing;
      await this.release(previous);
      const { fluxvlaRoot, fluxvlaPython, pantheraPython, lerobotPython } = this.config;
      const python = fluxvlaPython || pantheraPython || lerobotPython || "python3";
      const { path: profile } = await locateFluxvlaProfile(fluxvlaRoot, request.fluxvlaSpec);
      await access(resolve(fluxvlaRoot, request.checkpointPath));
      // A manually started policy may already be listening on the profile's socket.
      // A device override requires a managed process on the explicitly selected GPU.
      const configured = !request.device && !Object.keys(request.fluxvlaSpec.configOverrides || {}).some(k => k.startsWith("policy.")) && parse(await readFile(profile, "utf8"))?.policy?.endpoint;
      if (typeof configured === "string" && configured.startsWith("ipc:///")
          && (await stat(configured.slice(6)).catch(() => null))?.isSocket()) {
        const inspect = () => this.probe({ python, endpoint: configured, timeoutMs: 3000, signal: entry.abort.signal });
        const matches = async (status) => status?.status === "ready" && await sameLocalCheckpoint(fluxvlaRoot, request.checkpointPath, status.checkpoint_dir || status.checkpoint)
          && (!request.fluxvlaSpec.modelClass || status.model === request.fluxvlaSpec.modelClass);
        const status = await inspect().catch(() => null);
        if (await matches(status)) {
          entry.status = { ...entry.status, id: request.id, state: "ready", managed: false, endpoint: configured, modelClass: status.model, message: "已连接已有服务，进程日志请在启动终端查看" };
          this.onChange();
          while (!entry.abort.signal.aborted) {
            await delay(10000, undefined, { signal: entry.abort.signal });
            if (!await matches(await inspect())) throw new Error("配置中的模型服务已断开或权重已更换");
          }
          return;
        }
      }
      entry.directory = await mkdtemp(join(tmpdir(), "htstation-fluxvla-"));
      const endpoint = "ipc://" + join(entry.directory, "policy.sock");
      entry.abort.signal.throwIfAborted();
      const args = buildFluxvlaServeArgs({ ...request, policyEndpoint: endpoint, fluxvlaSpec: { ...request.fluxvlaSpec, profile } });
      const child = this.spawnImpl(python, args, { cwd: fluxvlaRoot, env: { ...process.env, PYTHONUNBUFFERED: "1" }, stdio: ["ignore", "pipe", "pipe"] });
      entry.status.managed = true;
      entry.process = trackChild(child);
      for (const stream of [child.stdout, child.stderr]) {
        if (stream) createInterface({ input: stream }).on("line", (line) => {
          if (!line.trim()) return;
          tail.push(line.slice(-2000));
          if (tail.length > 30) tail.shift();
          this.onChange();
        });
      }
      entry.process.closed.then(({ error, code }) => entry.abort.abort(error || new Error(`模型服务已退出 (${code})`)));
      const result = await this.waitReady({ python, endpoint, signal: entry.abort.signal });
      entry.abort.signal.throwIfAborted();
      if (request.fluxvlaSpec.modelClass && result.model !== request.fluxvlaSpec.modelClass) throw new Error("模型服务返回的类型与登记模型不一致");
      entry.status = { ...entry.status, id: request.id, state: "ready", endpoint, modelClass: result.model };
      this.onChange();
      await entry.process.closed;
      entry.abort.signal.throwIfAborted();
    } catch (error) {
      entry.status = { ...entry.status, id: request.id, state: "failed", message: entry.abort.signal.reason?.message || error.message };
    } finally {
      this.onChange();
      await terminateChild(entry.process);
      if (entry.directory) await rm(entry.directory, { recursive: true, force: true });
    }
  }

  shutdown() {
    this.closed = true;
    return Promise.all([this.releasing, this.release(this.current)]);
  }
}
