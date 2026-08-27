const schedule = (runtime, callback, delay) => {
  const timer = setTimeout(() => {
    runtime.timers.delete(timer);
    if (!runtime.finished) callback();
  }, delay);
  timer.unref?.();
  runtime.timers.add(timer);
};

const clearRuntime = (runtime) => {
  runtime.finished = true;
  runtime.timers.forEach(clearTimeout);
  runtime.timers.clear();
};

export class MockRoboTwinAdapter {
  constructor({ collectionTickMs = 1500, replayDurationMs = 8000 } = {}) {
    this.collectionTickMs = collectionTickMs;
    this.replayDurationMs = replayDurationMs;
    this.runtimes = new Map();
  }

  async startCollection(job, report) {
    const runtime = this.#createRuntime(job.id, "collection", report);

    await report({ status: "preparing", message: "正在准备 RoboTwin 模拟采集环境" });
    schedule(runtime, () => {
      void report({ status: "running", message: "RoboTwin 模拟采集已启动" })
        .then(() => this.#scheduleCollectionTick(runtime, job))
        .catch((error) => this.#fail(runtime, error));
    }, 120);
  }

  async startReplay(job, report) {
    const runtime = this.#createRuntime(job.id, "replay", report);

    await report({ status: "preparing", message: "正在准备 SAPIEN 模拟回放环境" });
    schedule(runtime, () => {
      void report({ status: "running", message: "SAPIEN 模拟回放已启动" })
        .then(() => {
          schedule(runtime, () => {
            void report({ status: "completed", message: "SAPIEN 模拟回放已完成" })
              .finally(() => this.#removeRuntime(runtime));
          }, this.replayDurationMs);
        })
        .catch((error) => this.#fail(runtime, error));
    }, 120);
  }

  async stop(jobId) {
    const runtime = this.runtimes.get(jobId);
    if (!runtime) return false;

    clearRuntime(runtime);
    this.runtimes.delete(jobId);
    await runtime.report({ status: "cancelled", message: "任务已由用户停止" });
    return true;
  }

  async shutdown() {
    const jobIds = [...this.runtimes.keys()];
    await Promise.all(jobIds.map((jobId) => this.stop(jobId)));
  }

  #createRuntime(jobId, kind, report) {
    if (this.runtimes.has(jobId)) throw new Error(`Runtime already exists for ${jobId}`);
    const runtime = { jobId, kind, report, timers: new Set(), finished: false };
    this.runtimes.set(jobId, runtime);
    return runtime;
  }

  #scheduleCollectionTick(runtime, job) {
    schedule(runtime, () => {
      void runtime.report({ type: "episode.completed" })
        .then((updatedJob) => {
          if (updatedJob.status === "completed") {
            this.#removeRuntime(runtime);
            return;
          }
          this.#scheduleCollectionTick(runtime, job);
        })
        .catch((error) => this.#fail(runtime, error));
    }, this.collectionTickMs);
  }

  #removeRuntime(runtime) {
    clearRuntime(runtime);
    this.runtimes.delete(runtime.jobId);
  }

  #fail(runtime, error) {
    void runtime.report({
      status: "failed",
      message: error instanceof Error ? error.message : String(error),
    }).finally(() => this.#removeRuntime(runtime));
  }
}
