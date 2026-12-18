import { spawn } from "node:child_process";
import { access, readFile, realpath, lstat, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { homedir, hostname, networkInterfaces } from "node:os";
import { connect, createServer, isIPv6 } from "node:net";
import { createInterface } from "node:readline";
import { basename, dirname, join, resolve, sep } from "node:path";
import { parse } from "yaml";
import { ACTIVE_JOB_STATUSES, buildFluxvlaServeArgs, FLUXVLA_SERVE_MODES, fluxvlaProfile, normalizeFluxvlaServeMode } from "../../../packages/contracts/src/index.mjs";
import { sameCheckpoint, probeFluxvlaStatus, trackChild, terminateChild, waitForFluxvlaPolicyReady } from "../../../packages/fluxvla/process.mjs";
import { locateFluxvlaProfile } from "../../../packages/fluxvla/profile-path.mjs";
import { invariant, ServiceError } from "./errors.mjs";
import { listFluxvlaProfiles, readFullDeploymentProfile, readDeploymentProfile } from "./deployment-profile.mjs";

export { probeFluxvlaStatus };

const canonical = async (path) => {
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    // Reject dangling symlinks. For missing files validate the nearest existing ancestor.
    if (await lstat(path).catch(() => null)) throw error;
    return join(await canonical(dirname(path)), basename(path));
  }
};
const within = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const servingIdentity = (model, endpoint, status) => {
  const expected = model.fluxvlaSpec?.modelClass;
  invariant(!expected || !status?.model || status.model === expected,
    409, "EXTERNAL_MODEL_MISMATCH", "推理服务加载的模型类型与登记的 modelClass 不一致");
  return { endpoint, modelClass: expected || status?.model || null };
};
const portAvailable = (port) => new Promise((done) => {
  const server = createServer();
  server.once("error", () => done(false));
  server.listen(port, "0.0.0.0", () => server.close(() => done(true)));
});
const DEFAULT_TERMINAL_ENDPOINTS = ["tcp://127.0.0.1:5555", "tcp://127.0.0.1:5556"];
const tcpAddress = (value) => {
  const match = /^tcp:\/\/(\[[\da-f:]+\]|[\w.-]+):(\d{1,5})$/i.exec(value);
  invariant(match && +match[2] > 0 && +match[2] <= 65535 && (!match[1].startsWith("[") || isIPv6(match[1].slice(1, -1))),
    422, "INVALID_TCP_ENDPOINT", "推理地址必须为 tcp://主机:端口");
  const host = match[1] === "0.0.0.0" ? "127.0.0.1" : match[1].toLowerCase();
  return { host: host.replace(/^\[|\]$/g, ""), port: +match[2], endpoint: `tcp://${host}:${+match[2]}` };
};
// A ZMQ timeout alone cannot distinguish an unused port from a busy policy.
const checkConnection = ({ host, port }) => new Promise((done, fail) => {
  const socket = connect({ host, port });
  socket.setTimeout(1500, () => socket.destroy(new Error("连接超时")));
  socket.once("connect", () => { socket.destroy(); done(); });
  socket.once("error", fail);
});

export class FluxvlaServingManager {
  constructor({ dataRoot, store, env = process.env, spawnImpl = spawn, probeImpl = probeFluxvlaStatus, timeoutMs = 180000 }) {
    this.dataRoot = resolve(dataRoot);
    this.store = store;
    this.profileCache = new Map();
    this.root = resolve(env.HTSTATION_FLUXVLA_ROOT || "../Panthera-HT_FluxVLA");
    this.python = env.HTSTATION_FLUXVLA_PYTHON || "python3";
    this.defaultServeMode = normalizeFluxvlaServeMode(env.HTSTATION_FLUXVLA_SERVE_MODE) || "local_ipc";
    this.tcpEndpoint = env.HTSTATION_FLUXVLA_TCP_ENDPOINT || env.HTSTATION_FLUXVLA_EXTERNAL_ENDPOINT || null;
    this.liveLogs = new EventEmitter();
    this.liveLogs.setMaxListeners(0);
    this.advertiseHost = env.HTSTATION_FLUXVLA_ADVERTISE_HOST || hostname();
    this.localHosts = new Set(["127.0.0.1", "::1", "localhost", hostname().toLowerCase(), this.advertiseHost.toLowerCase(),
      ...Object.values(networkInterfaces()).flat().map((address) => address.address)]);
    this.allowlistRoots = (env.HTSTATION_FLUXVLA_MODEL_ALLOWLIST || "").split(":").filter(Boolean);
    this.portRange = env.HTSTATION_FLUXVLA_PORT_RANGE || "15550-15580";
    this.ttl = Number(env.HTSTATION_FLUXVLA_IDLE_TTL_MS || 1800000);
    this.maxInstances = Number(env.HTSTATION_FLUXVLA_MAX_INSTANCES || 1);
    invariant(Number.isSafeInteger(this.maxInstances) && this.maxInstances > 0,
      500, "INVALID_MAX_INSTANCES", "中心 GPU 推理实例上限必须为正整数");
    this.spawnImpl = spawnImpl;
    this.probeImpl = probeImpl;
    this.discoverTerminal = env.HTSTATION_FLUXVLA_DISCOVER_TERMINAL !== undefined
      ? env.HTSTATION_FLUXVLA_DISCOVER_TERMINAL !== "false"
      : probeImpl === probeFluxvlaStatus;
    this.terminalEndpoints = (env.HTSTATION_FLUXVLA_TERMINAL_ENDPOINTS || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    this.timeoutMs = timeoutMs;
    this.instances = new Map();
    this.failed = new Map();
    this.ports = new Set();
    this.closed = false;
    this.timer = setInterval(() => void this.reapIdle(), Math.max(100, Math.min(this.ttl, 60000)));
    this.timer.unref();
  }

  getDeploymentDefaults(model) {
    return readDeploymentProfile(this.root, model.fluxvlaSpec || {}, this.profileCache);
  }

  getDeploymentProfile(model) {
    return readFullDeploymentProfile(this.root, model.fluxvlaSpec || {}, this.profileCache);
  }

  async profiles(profile, models) {
    const profiles = await listFluxvlaProfiles(this.root, this.profileCache);
    if (!profile) return { profiles, selected: null };
    const { path } = await locateFluxvlaProfile(this.root, { profile }).catch(() => {
      throw new ServiceError(422, "MODEL_PATH_UNSAFE", "无法读取所选 YAML");
    });
    const registered = models.some((m) => m.fluxvlaSpec?.profile === profile);
    const roots = await Promise.all([this.dataRoot, ...this.allowlistRoots].map((r) => canonical(resolve(r))));
    const discovered = profiles.some((p) => p.profile === profile)
      || (await Promise.all(profiles.map((p) => realpath(resolve(this.root, p.profile)).catch(() => null)))).includes(path);
    invariant(discovered || registered || roots.some((r) => within(path, r)), 422, "MODEL_PATH_UNSAFE", "Profile 不在授权目录内");
    const selected = await readFullDeploymentProfile(this.root, { profile: path }, this.profileCache);
    invariant(selected, 422, "INVALID_FLUXVLA_SPEC", "无效的部署 Profile");
    return { profiles, selected };
  }

  async selection(model, { serveMode, device, endpoint } = {}) {
    const fx = model.fluxvlaSpec || {};
    const explicit = endpoint ?? fx.endpoint ?? fx.externalEndpoint;
    const mode = normalizeFluxvlaServeMode(serveMode || fx.serveMode || (explicit && "remote_tcp") || this.defaultServeMode);
    invariant(FLUXVLA_SERVE_MODES.includes(mode), 400, "INVALID_SERVE_MODE", "不支持的推理拓扑");
    if (mode === "local_ipc") return { serveMode: mode };
    const target = explicit || this.tcpEndpoint || (await this.getDeploymentProfile(model))?.tcpEndpoint;
    const address = target ? tcpAddress(target) : null;
    const args = buildFluxvlaServeArgs({ checkpointPath: model.checkpointPath, device, fluxvlaSpec: fx, normStatsPath: model.lineage?.normStatsPath });
    return { serveMode: mode, device: device || "cuda:0", address, key: JSON.stringify([model.id, address?.endpoint, args]) };
  }

  async probeExisting(model, address, { optional = false, wait = false } = {}) {
    const { endpoint, host } = address;
    const options = { python: this.python, endpoint, timeoutMs: 3000 };
    let status;
    try {
      if (this.probeImpl === probeFluxvlaStatus) await checkConnection(address);
      status = await this.probeImpl(options);
    } catch (error) {
      if (error.code === "ECONNREFUSED") return null;
      if (optional && error.code === "ENOTFOUND") return null;
      throw new ServiceError(503, "POLICY_NOT_READY", `无法确认推理服务 ${endpoint} 的状态，未启动新进程：${error.message}`);
    }
    if (["loading", "warming_up", "initializing"].includes(status?.status)) {
      if (!wait) return { state: "loading", managed: false, endpoint, message: "已有服务正在加载，等待就绪" };
      try {
        status = await waitForFluxvlaPolicyReady({ ...options, timeoutMs: this.timeoutMs, probeImpl: this.probeImpl });
      } catch (error) {
        throw new ServiceError(503, "POLICY_NOT_READY", error.message);
      }
    }
    invariant(status?.status === "ready", 503, "POLICY_NOT_READY", `端点 ${endpoint} 已占用，但未返回就绪状态`);
    invariant(sameCheckpoint(model.checkpointPath, status.checkpoint_dir || status.checkpoint),
      409, "EXTERNAL_MODEL_MISMATCH", `端点 ${endpoint} 加载的权重与所选模型不一致`);
    const identity = servingIdentity(model, endpoint, status);
    return { ...identity, state: "ready", managed: false, message: `已复用 ${endpoint} 的推理服务，进程日志请在${this.localHosts.has(host) ? "启动终端" : "远端主机"}查看` };
  }

  async findExisting(model, selection, wait = false) {
    const { address, key } = selection;
    if (this.instances.has(key)) return null;
    if (address) {
      this.checkPortOwnership(selection);
      return this.probeExisting(model, address, { wait });
    }
    if (!this.discoverTerminal) return null;
    for (const raw of new Set([...this.terminalEndpoints, ...DEFAULT_TERMINAL_ENDPOINTS])) {
      if (!raw.startsWith("tcp://")) continue;
      const candidate = tcpAddress(raw);
      if (this.localHosts.has(candidate.host) && this.ports.has(candidate.port)) continue;
      const result = await this.probeExisting(model, candidate, { optional: true, wait });
      if (result) return result;
    }
    return null;
  }

  checkPortOwnership({ address, key }) {
    if (!address || !this.localHosts.has(address.host)) return;
    for (const [otherKey, entry] of this.instances) {
      invariant(otherKey === key || (entry.port ?? entry.address?.port) !== address.port,
        409, "EXTERNAL_MODEL_MISMATCH", `端点 ${address.endpoint} 已由其他模型或配置占用`);
    }
  }

  logsFor(id) {
    for (const entry of this.instances.values()) if (entry.logId === id) return entry.logs;
    for (const entry of this.failed.values()) if (entry.logId === id) return entry.logs;
    return null;
  }

  recordFailure(key, entry, error) {
    if (this.closed || entry.stopping || this.instances.get(key) !== entry) return;
    // Keep the final tail available for clients connecting just after a failed warmup.
    const message = error.message.split("\n")[0];
    this.failed.set(key, { ...this.managedStatus(entry), state: "failed", message });
    if (this.failed.size > 32) this.failed.delete(this.failed.keys().next().value);
    this.liveLogs.emit(`serve:${entry.logId}`);
  }

  managedStatus(entry) {
    return { state: entry.stopping ? "stopping" : entry.identity ? "ready" : "loading",
      managed: true, logId: entry.logId, endpoint: entry.endpoint || entry.address?.endpoint || null, startedAt: entry.startedAt,
      logs: entry.logs.slice(), ...entry.identity };
  }

  async inspectServing(model, options = {}) {
    const selection = await this.selection(model, options);
    const { serveMode, device, key, address } = selection;
    const result = { state: "stopped", serveMode, endpoint: address?.endpoint || null, device,
      modelClass: model.fluxvlaSpec?.modelClass || null, startedAt: null, logs: [], message: null };
    if (serveMode === "local_ipc") return result;
    const existing = await this.findExisting(model, selection);
    const entry = this.instances.get(key);
    return { ...result, ...(entry ? this.managedStatus(entry) : existing || this.failed.get(key)) };
  }

  async stopServing(model, options = {}) {
    const { serveMode, key, address } = await this.selection(model, options);
    invariant(serveMode === "remote_tcp", 400, "INVALID_SERVE_MODE", "本机模型服务由工位 Agent 管理");
    // Never fall back to another process of the same model: it may be on a different endpoint.
    const entry = this.instances.get(key);
    this.failed.delete(key);
    if (!entry) return { state: "stopped", managed: false, serveMode, endpoint: address?.endpoint || null, message: "已断开连接，未终止已有推理进程" };
    invariant(!(entry.identity && entry.activeRefs) && !this.hasActiveJob(entry, this.store?.snapshot().jobs || []),
      409, "MODEL_SERVICE_IN_USE", "部署正在使用此模型服务");
    await (entry.stopping || this.stopInstance(key, entry));
    return { state: "stopped", managed: true, serveMode, message: "中心 GPU 模型服务已停止并释放显存" };
  }

  async validateModelPaths(model) {
    const fx = model.fluxvlaSpec || {};
    const roots = await Promise.all([this.dataRoot, ...this.allowlistRoots].map((root) => canonical(resolve(root))));
    for (const value of [model.checkpointPath, fx.modelConfig, fx.statistics, model.lineage?.normStatsPath, fx.tokenizerRoot].filter(Boolean)) {
      // DeployConfig expands templates and resolves paths relative to the FluxVLA checkout.
      const target = !value.includes("$") && !value.startsWith("~") && !value.split("/").includes("..")
        && await canonical(resolve(this.root, value)).catch(() => null);
      invariant(target && roots.some((root) => within(target, root)), 422, "MODEL_PATH_UNSAFE", `模型路径不在授权目录内：${value}`);
    }
    const { path: profile } = await locateFluxvlaProfile(this.root, fx).catch((error) => {
      if (error.code === "MODEL_PATH_UNSAFE") throw new ServiceError(422, error.code, error.message);
      throw new ServiceError(409, "MODEL_ARTIFACT_MISSING", `部署 Profile 不可读取：${fluxvlaProfile(fx)}`);
    });
    invariant((await stat(join(this.root, "deploy/panthera")).catch(() => null))?.isDirectory(),
      503, "SERVING_UNAVAILABLE", "FluxVLA 服务目录不存在");
    for (const path of [model.checkpointPath, fx.modelConfig, fx.statistics || model.lineage?.normStatsPath, fx.tokenizerRoot].filter(Boolean)) {
      await access(resolve(this.root, path)).catch(() => { throw new ServiceError(409, "MODEL_ARTIFACT_MISSING", `模型文件或目录不可访问：${path}`); });
    }
    const servingSpec = { ...fx, profile };
    // Built-in profiles are installed with FluxVLA. Apply the model path policy
    // to inherited artifacts when starting a central GPU from another profile.
    if (!within(profile, await canonical(join(this.root, "deploy/configs")))) {
      const contents = await readFile(profile, "utf8");
      let policy;
      try {
        policy = parse(contents)?.policy || {};
      } catch {
        throw new ServiceError(422, "INVALID_FLUXVLA_SPEC", "部署 Profile 的 YAML 格式无效");
      }
      for (const [key, field] of [["modelConfig", "model_config"], ["statistics", "statistics"], ["tokenizerRoot", "tokenizer_root"]]) {
        if (fx[key] || (key === "statistics" && model.lineage?.normStatsPath) || !policy[field]) continue;
        const value = policy[field];
        invariant(typeof value === "string", 422, "INVALID_FLUXVLA_SPEC", `policy.${field} 必须是路径`);
        const expanded = value.replace(/\$\{ROOT\}|\$ROOT\b/g, () => this.root);
        const target = await realpath(expanded.startsWith("~/") ? resolve(homedir(), expanded.slice(2)) : resolve(this.root, expanded)).catch(() => null);
        invariant(target, 409, "MODEL_ARTIFACT_MISSING", `Profile 引用的文件或目录不存在：${value}`);
        const allowed = key === "modelConfig" ? [...roots, await canonical(join(this.root, "configs"))] : roots;
        invariant(allowed.some((root) => within(target, root)), 422, "MODEL_PATH_UNSAFE", `Profile 引用的模型路径不在授权目录内：${value}`);
        servingSpec[key] = target;
      }
    }
    return servingSpec;
  }

  async reservePort(address) {
    if (address) {
      invariant(!this.ports.has(address.port), 409, "PORT_IN_USE", "指定的 TCP 端口已被占用");
      this.ports.add(address.port);
      if (await portAvailable(address.port)) return address.port;
      this.ports.delete(address.port);
      throw new ServiceError(409, "PORT_IN_USE", `指定端口 ${address.port} 不可用`);
    }
    const [first, last] = this.portRange.split("-").map(Number);
    invariant(Number.isInteger(first) && Number.isInteger(last) && first >= 1 && last <= 65535 && last >= first,
      500, "INVALID_PORT_RANGE", "FluxVLA 端口池配置无效");
    for (let port = first; port <= last; port++) {
      if (this.ports.has(port)) continue;
      this.ports.add(port);
      if (await portAvailable(port)) return port;
      this.ports.delete(port);
    }
    throw new ServiceError(503, "PORT_POOL_EXHAUSTED", "FluxVLA 端口池已用尽");
  }

  async ensureServing(model, options) {
    return (await this.resolveServing(model, options)).endpoint;
  }

  async resolveServing(model, options = {}) {
    invariant(!this.closed, 503, "SERVING_CLOSED", "推理服务正在关闭");
    const { retainUntil, readyOnly = false, background = false } = options;
    const selection = await this.selection(model, options);
    const { serveMode, device, key, address } = selection;
    if (serveMode === "local_ipc") return servingIdentity(model, null);
    const existing = await this.findExisting(model, selection, !readyOnly && !background);
    if (existing && !this.instances.has(key)) {
      invariant(!readyOnly || existing.state === "ready", 409, "POLICY_LOADING", "推理服务正在加载");
      return existing;
    }
    let servingSpec;
    if (!this.instances.has(key)) {
      invariant(!readyOnly, 409, "POLICY_NOT_READY", "请先启动所选模型的推理服务");
      invariant(!address || this.localHosts.has(address.host), 503, "POLICY_NOT_READY",
        `请先在独立推理主机上启动 ${address?.endpoint}，平台不能在该主机创建进程`);
      servingSpec = await this.validateModelPaths(model);
    }
    let entry;
    // Recheck the key and capacity after every wait, before reserving a slot.
    while (true) {
      invariant(!this.closed, 503, "SERVING_CLOSED", "推理服务正在关闭");
      this.checkPortOwnership(selection);
      entry = this.instances.get(key);
      if (readyOnly) {
        invariant(entry && !entry.stopping && !entry.process?.finished, 409, "POLICY_NOT_READY", "请先启动模型服务");
        invariant(entry.identity, 409, "POLICY_LOADING", "模型服务正在加载");
      }
      if (entry?.stopping) {
        await entry.stopping;
        continue;
      }
      if (!entry && !servingSpec) return this.resolveServing(model, options);
      if (entry || this.instances.size < this.maxInstances) break;
      const jobs = this.store?.snapshot().jobs || [];
      const [idle] = [...this.instances].filter(([, candidate]) => candidate.identity && !candidate.stopping && !candidate.activeRefs && !this.hasActiveJob(candidate, jobs))
        .sort(([, a], [, b]) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0));
      if (!idle) {
        const stopping = [...this.instances.values()].find((candidate) => candidate.stopping);
        if (stopping) {
          await stopping.stopping;
          continue;
        }
        throw new ServiceError(409, "GPU_CAPACITY_EXHAUSTED", "中心 GPU 推理实例已满，请等待当前任务结束");
      }
      await this.stopInstance(...idle);
    }
    if (!entry) {
      this.failed.delete(key);
      entry = { modelId: model.id, device, address, logId: randomUUID(), startedAt: new Date().toISOString(), logs: [], activeRefs: 0, abort: new AbortController() };
      this.instances.set(key, entry);
      const args = (endpoint) => buildFluxvlaServeArgs({ checkpointPath: model.checkpointPath, policyEndpoint: endpoint,
        device, fluxvlaSpec: servingSpec, normStatsPath: model.lineage?.normStatsPath });
      entry.ready = this.start(key, entry, args, model).then((identity) => (entry.identity = identity)).catch((error) => {
        this.recordFailure(key, entry, error);
        throw error instanceof ServiceError ? error : new ServiceError(503, "POLICY_NOT_READY", error.message);
      }).finally(() => {
        if (!entry.process || entry.process.finished) this.discard(key, entry);
      });
    }
    if (background) {
      entry.ready.catch(() => {});
      return this.managedStatus(entry);
    }
    entry.activeRefs++;
    try {
      const result = await entry.ready;
      entry.lastUsedAt = Date.now();
      if (retainUntil) {
        // A ready endpoint can be in use before the store publishes the queued job.
        entry.activeRefs++;
        retainUntil.then(() => { entry.activeRefs--; });
      }
      return result;
    } finally {
      entry.activeRefs--;
    }
  }

  hasActiveJob(entry, jobs) {
    return jobs.some((job) => job.kind === "model.deployment" && job.spec?.modelId === entry.modelId
      && (!job.spec.policyEndpoint || job.spec.policyEndpoint === entry.endpoint) && ACTIVE_JOB_STATUSES.includes(job.status));
  }

  stopInstance(key, entry) {
    entry.abort.abort(new Error("模型服务已请求停止"));
    entry.stopping = Promise.all([terminateChild(entry.process), entry.ready?.catch(() => {})])
      .finally(() => this.discard(key, entry));
    return entry.stopping;
  }

  discard(key, entry) {
    if (this.instances.get(key) === entry) this.instances.delete(key);
    if (entry.port) this.ports.delete(entry.port);
    entry.port = null;
  }

  async start(key, entry, args, model) {
    entry.port = await this.reservePort(entry.address);
    entry.abort.signal.throwIfAborted();
    entry.endpoint = entry.address?.endpoint || `tcp://${this.advertiseHost}:${entry.port}`;
    const child = this.spawnImpl(this.python, args(entry.endpoint), {
      // deploy.panthera.serve execs a second Python process, so the initial `-u`
      // flag is lost. Keep stdout unbuffered after exec so Serve logs stream live.
      cwd: this.root, env: { ...process.env, PYTHONUNBUFFERED: "1", POLICY_BIND_HOST: "0.0.0.0" }, stdio: ["ignore", "pipe", "pipe"],
    });
    entry.process = trackChild(child);
    const tail = entry.logs;
    for (const stream of [child.stdout, child.stderr]) {
      if (stream) createInterface({ input: stream }).on("line", (line) => {
        if (!line.trim()) return;
        tail.push(line.slice(-2000));
        if (tail.length > 40) tail.shift();
        this.liveLogs.emit(`serve:${entry.logId}`);
      });
    }
    entry.process.closed.then(({ error, code }) => {
      const reason = error || new Error(`FluxVLA 服务已退出 (${code})`);
      entry.abort.abort(reason);
      if (entry.identity) {
        this.recordFailure(key, entry, reason);
        this.discard(key, entry);
      }
    });
    try {
      const status = await waitForFluxvlaPolicyReady({ python: this.python, endpoint: `tcp://127.0.0.1:${entry.port}`,
        timeoutMs: this.timeoutMs, probeImpl: this.probeImpl, signal: entry.abort.signal });
      entry.abort.signal.throwIfAborted();
      entry.lastUsedAt = Date.now();
      return { ...servingIdentity(model, entry.endpoint, status), managed: true };
    } catch (error) {
      const message = entry.abort.signal.reason?.message || error.message;
      await terminateChild(entry.process);
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(503, "POLICY_NOT_READY", [message, ...tail.slice(-20)].join("\n"));
    }
  }

  async reapIdle() {
    if (!this.instances.size) return;
    const jobs = this.store?.snapshot().jobs || [];
    const stopping = [];
    for (const [key, entry] of this.instances) {
      if (entry.stopping || entry.activeRefs || !entry.lastUsedAt) continue;
      if (this.hasActiveJob(entry, jobs)) {
        entry.lastUsedAt = Date.now();
      } else if (Date.now() - entry.lastUsedAt >= this.ttl) {
        stopping.push(this.stopInstance(key, entry));
      }
    }
    await Promise.all(stopping);
  }

  async shutdown() {
    this.closed = true;
    clearInterval(this.timer);
    this.liveLogs.emit("shutdown");
    await Promise.all(Array.from(this.instances.values(), async (entry) => {
      entry.abort.abort();
      await terminateChild(entry.process);
      await entry.ready.catch(() => {});
    }));
  }
}
