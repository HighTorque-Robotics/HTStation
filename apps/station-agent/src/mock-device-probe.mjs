const now = () => new Date().toISOString();

export const mockDeviceProbe = async ({ stationId = null } = {}) => ({
  schemaVersion: 1,
  stationId,
  scannedAt: now(),
  devices: [
    {
      id: "mock-panthera-follower",
      kind: "robot",
      family: "panthera",
      role: "follower",
      model: "panthera-6dof",
      connected: true,
      ready: true,
      motorCount: 6,
      jointNames: ["joint1", "joint2", "joint3", "joint4", "joint5", "joint6"],
    },
    {
      id: "mock-realsense-wrist",
      kind: "camera",
      family: "realsense",
      model: "Intel RealSense D405",
      role: "wrist",
      connected: true,
      ready: true,
      frameVerified: true,
    },
  ],
  summary: {
    armCount: 1,
    connectedArmCount: 1,
    armConnectionStatus: "connected",
    cameraCount: 1,
    readyCameraCount: 1,
    hardwareReady: true,
  },
});
