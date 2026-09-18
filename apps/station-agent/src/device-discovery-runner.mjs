import { realDeviceProbe } from "./device-probe.mjs";

const errorMessage = (error) => error instanceof Error ? error.message : String(error);

export const runHardwareDiscoveryJob = async ({ job, config = {}, report, probe = null } = {}) => {
  try {
    await report(job.id, { status: "running", message: "正在扫描工位机械臂和相机" });
    const selectedProbe = probe || (() => realDeviceProbe({
      python: config.lerobotPython,
      sdkScripts: config.pantheraSdkScripts,
      followerConfig: config.pantheraFollowerConfig,
      leaderConfig: config.pantheraLeaderConfig,
    }));
    const hardware = await selectedProbe({ stationId: job.stationId, spec: job.spec });
    await report(job.id, {
      type: "hardware.discovery.completed",
      status: "completed",
      hardware,
      message: `硬件扫描完成：${hardware.summary?.connectedArmCount || 0}/${hardware.summary?.armCount || 0} 台机械臂已连接`,
    });
    return hardware;
  } catch (error) {
    await report(job.id, {
      status: "failed",
      code: error.code || "HARDWARE_DISCOVERY_FAILED",
      message: errorMessage(error),
    }).catch(() => undefined);
    throw error;
  }
};
