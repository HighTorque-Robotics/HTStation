import { hashAgentToken, hashPassword } from "./auth-service.mjs";

const now = () => new Date().toISOString();

export const createInitialState = () => ({
  version: 1,
  stations: [
    {
      id: "ST-01",
      name: "仿真工位 01",
      host: "panthera-sim-01",
      ip: "192.168.10.21",
      availability: "online",
      gpu: "RTX 4090",
      gpuCount: 1,
      load: 18,
      capabilities: ["robotwin.collection", "robotwin.replay"],
      agentTokenHash: hashAgentToken("demo-st-01-agent-token"),
      agentTokenHint: "...token",
      registeredAt: now(),
      lastSeenAt: now(),
    },
    {
      id: "ST-02",
      name: "仿真工位 02",
      host: "panthera-sim-02",
      ip: "192.168.10.22",
      availability: "online",
      gpu: "RTX 4090",
      gpuCount: 1,
      load: 24,
      capabilities: ["robotwin.collection", "robotwin.replay"],
      agentTokenHash: hashAgentToken("demo-st-02-agent-token"),
      agentTokenHint: "...token",
      registeredAt: now(),
      lastSeenAt: now(),
    },
    {
      id: "ST-03",
      name: "仿真工位 03",
      host: "panthera-sim-03",
      ip: "192.168.10.23",
      availability: "online",
      gpu: "RTX 3090",
      gpuCount: 1,
      load: 32,
      capabilities: ["robotwin.collection", "robotwin.replay"],
      agentTokenHash: hashAgentToken("demo-st-03-agent-token"),
      agentTokenHint: "...token",
      registeredAt: now(),
      lastSeenAt: now(),
    },
  ],
  jobs: [],
  datasets: [],
  episodes: [],
  events: [],
  users: [
    {
      id: "USR-OPERATOR",
      username: "operator",
      displayName: "采集操作员",
      role: "operator",
      assignedStationId: "ST-01",
      passwordHash: hashPassword("htstation"),
      active: true,
    },
    {
      id: "USR-ADMIN",
      username: "admin",
      displayName: "平台管理员",
      role: "admin",
      assignedStationId: null,
      passwordHash: hashPassword("htstation-admin"),
      active: true,
    },
    {
      id: "USR-VIEWER",
      username: "viewer",
      displayName: "只读用户",
      role: "viewer",
      assignedStationId: null,
      passwordHash: hashPassword("htstation-viewer"),
      active: true,
    },
  ],
});

export const robotwinCatalog = {
  provider: "robotwin",
  collection: {
    adapter: "mock",
    tasks: [
      {
        taskName: "move_pillbottle_pad",
        label: "抓取药瓶并放置到托盘",
        configs: [
          "move_pillbottle_pad_panthera_single",
          "move_pillbottle_pad_panthera",
        ],
      },
    ],
    limits: {
      episodeCount: { min: 1, max: 1000 },
      gpuId: { min: 0, max: 15 },
    },
  },
  replay: {
    adapter: "mock",
    renderFrequency: { min: 1, max: 120, default: 5 },
  },
};
