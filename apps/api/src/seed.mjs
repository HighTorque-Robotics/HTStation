import { hashPassword } from "./auth-service.mjs";

export const createInitialState = () => ({
  version: 2,
  // 工位、任务、数据集和轨迹必须通过真实 API 创建，干净环境默认全部为空。
  stations: [],
  jobs: [],
  datasets: [],
  episodes: [],
  events: [],
  quotaReservations: [],
  recycleBin: [],
  consistencyReports: [],
  users: [
    {
      id: "USR-OPERATOR",
      username: "operator",
      displayName: "采集操作员",
      role: "operator",
      assignedStationId: null,
      passwordHash: hashPassword("htstation"),
      status: "active",
      active: true,
    },
    {
      id: "USR-ADMIN",
      username: "admin",
      displayName: "平台管理员",
      role: "admin",
      assignedStationId: null,
      passwordHash: hashPassword("htstation-admin"),
      status: "active",
      active: true,
    },
    {
      id: "USR-VIEWER",
      username: "viewer",
      displayName: "只读用户",
      role: "viewer",
      assignedStationId: null,
      passwordHash: hashPassword("htstation-viewer"),
      status: "active",
      active: true,
    },
  ],
  sessions: [],
  registrationRequests: [],
  auditLogs: [],
});

export const robotwinCatalog = {
  provider: "robotwin",
  collection: {
    adapter: "mock",
    methods: [
      { id: "agent", label: "Agent 采集", requiresAgent: true },
      { id: "manual", label: "人工采集", requiresAgent: false },
    ],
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
