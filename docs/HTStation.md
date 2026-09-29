# HTStation 项目统一文档

版本：v1.0  
更新时间：2026-09-01  
当前主体分支：`stage1`

本文是 HTStation 当前唯一的项目综合文档，合并原技术规划、API 说明、数据管理 PRD、总览 PRD、前端设计规范以及两个外部参考 PDF 的有效结论。文中所有“已实现”内容以当前代码和测试为准；“部分实现/未开始”不会被描述成现成功能。

## 1. 项目定位与事实边界

HTStation 是面向机械臂数据采集团队的内网工作台，负责账户、工位、RoboTwin 仿真采集任务、Station Agent、数据集上传校验、Episode/轨迹元数据和回放任务管理。

当前优先级是先把 RoboTwin 采集和数据资产管理闭环跑通。浏览器只调用中心 API，不读取 GPU、不启动远端进程，也不直接访问工位文件；真正的采集进程由目标工位上的 Station Agent 启动。

本文采用以下标记：

- **已实现**：当前代码已有对应接口/页面/测试，且本地验证通过。
- **部分实现**：已有基础链路，但仍缺少生产使用所需的完整能力。
- **未开始**：仅保留设计或接口方向，当前不能作为可用功能宣传。
- **外部参考**：来自参考材料的启发，不代表 HTStation 已有实体、接口或权限。

两个已归档的外部参考 PDF（“数据管理”“首页概览”）主要描述项目、标签、标注任务、回收站、质量统计、趋势图和媒体在线播放等数据标注平台能力。HTStation 当前没有 Project、Tag、AnnotationTask、RecycleBin 或通用媒体播放器，因此这些内容只作为后续需求线索，不纳入当前完成度。

## 2. 当前进度快照

### 2.1 已完成的第一阶段基础闭环

| 模块 | 当前状态 | 说明 |
| --- | --- | --- |
| 账户与认证 | 已实现 | 注册申请、管理员审核、登录、退出、密码修改、HttpOnly 会话 Cookie、基础角色 |
| 会话工位模型 | 已实现 | 工位属于登录会话，不属于操作员账号；Agent 通过一次性挑战和硬件指纹完成绑定 |
| 工位管理 | 已实现 | Agent 自动登记/匹配、心跳、资源上报、重命名、删除或安全停用 |
| Station Agent | 已实现 | 任务领取、进程管理、事件/日志上报、mock 与真实 RoboTwin Runner |
| 采集任务 | 已实现 | 创建、排队、工位占用、进度、停止、完成/失败状态 |
| 真实 RoboTwin 采集 | 已实现基础闭环 | 读取预设、生成任务级配置、启动 `collect_data.py`、扫描输出、manifest、SHA-256、上传登记 |
| 数据资产 | 已实现 | 数据集/Episode 查询、组合筛选、服务端分页、详情、文件清单、单文件下载、ZIP 归档、删除与审计 |
| LeRobot 数据转换 | 已实现第一阶段 | 支持 ACT、Diffusion、SmolVLA、π0、π0.5、π0_fast；RoboTwin HDF5 会经过 v0.6.1 写入器生成独立 LeRobot v3 产物，并对输出重新读取校验 |
| 模型训练与部署 | 已实现第一阶段闭环 | 训练完成后自动登记模型权重资产；模型页支持填写用途、选择策略权重、目标工位和任务，经过运动确认后由 Station Agent 启动 `lerobot_rollout`，支持停止和事件日志 |
| 采集人追踪 | 已实现 | 数据集保留发起任务的用户和显示名称，Agent 只表示执行工位，不覆盖采集人 |
| 总览 | 已实现基础页 | 工位、任务、Episode、存储和异常概览；底部重复的“快捷入口”已删除 |
| 采集配置 | 已实现基础页 | 管理员维护采集方式、仿真场景和任务配置 |
| 账户管理 | 已实现 | 注册审核、用户状态/角色、在线会话与设备/IP/会话工位 |
| Qt 启动器 | 已构建 | 服务器版和工位版源码及 Linux `.deb` 构建产物均在 `apps/` 下 |

### 2.2 当前验证结果

在当前工作区执行：

```text
npm test       79/79 通过
npm run check  通过
git diff --check 通过
```

上述结果是当前未提交工作区的验证基线，不等同于已经创建 Git 提交。运行时数据位于被 Git 忽略的 `HTStationData/`，不应提交到仓库。

### 2.3 尚未完成或只有基础能力

- 高级相机、随机化、数据模态和 YAML 参数编辑界面。
- 浏览器手动上传的跨页面恢复仍需用户重新选择同一目录；分片续传、暂态错误自动重试、进度提示和刷新前提醒已实现。
- 采集进程级重试、跨进程恢复和更细粒度的断线事件治理。
- 真实 SAPIEN `replay_data.py` 启动、Viewer 管理、依赖文件检查和异常处理；当前回放是服务端模拟生命周期，页面提供回放入口但不代表真实 Viewer 已启动。
- 磁盘治理已具备上传会话配额预留、配额查询和安全余量判断；任务创建前的容量估算、全局/工位并发准入和空间耗尽时的自动降级仍待补齐。
- 生命周期治理已提供过期上传、孤儿暂存目录和回收站项目的清理接口，并支持 dry-run；服务默认每 6 小时运行一次清理，正式数据集按项目保留策略和更细粒度的删除编排仍待补齐。
- 当前默认仍使用本地文件系统；已提供 MinIO/S3 兼容存储适配器和 multipart 接口，尚未完成生产环境的迁移工具、版本策略和高可用部署验证。
- 已提供回收站、数据集恢复和基础孤儿/缺失/哈希不一致扫描；完整提交状态机、启动自动恢复、持续校验和并发上传锁仍属于后续增强。
- 已提供本地状态/数据目录备份与安全恢复脚本；PostgreSQL PITR、异地副本、RPO/RTO 目标、恢复演练和灾备切换仍需结合部署环境建立。
- 数据集跨页批量下载/删除、异步导出、文件和 Episode 详情懒加载优化。
- Project/Tag/AnnotationTask/回收站、质量审核、标注统计、媒体在线播放。
- 企业 SSO、组织级数据权限、生产级密码策略、限流和安全加固。

以上仍未完成的项目作为后续能力储备和生产化方向记录；已经落地的本地治理接口不等同于完成了异地灾备、集群高可用或自动化运维部署。

### 2.4 当前阶段与验收边界

当前项目仍处于功能开发与本地闭环验证阶段。现有测试覆盖核心业务链路和本地 systemd 部署依赖，
但 `npm test` 通过不等同于生产验收，也不代表已经完成大规模、多节点或真实基础设施压测。

在功能继续稳定前，暂不以大规模测试或正式生产上线为目标。后续应在版本范围冻结后，再安排目标 Ubuntu/Debian
服务器上的 systemd 安装、真实 PostgreSQL 初始化与恢复演练、备份目标验证、对象存储连接测试、故障注入和
多工位/大数据量测试，并根据测试结果决定是否进入受控生产或扩大规模。

## 3. 角色、认证与会话工位

### 3.1 角色边界

| 角色 | 能力 |
| --- | --- |
| `admin` | 全局账户、工位、采集配置、任务和数据管理；可从管理终端选择任意在线工位调度 |
| `operator` | 查看并在当前会话工位创建/停止/上报任务；不能手动切换到其他工位 |
| `viewer` | 只读查看工位、任务、数据集和资源 |
| Station Agent | 代表一台工位执行任务、上报心跳和上传文件，只使用 Agent Token，不登录网页 |

### 3.2 操作员的最终工位规则

操作员账号不保存固定工位，`assignedStationId` 不再参与权限判断。工位绑定属于登录会话：

1. 用户登录后，浏览器向服务端申请一次性绑定挑战。
2. 本机 Station Agent 使用硬件指纹和自身凭证完成入网。
3. 服务端把匹配到的 `stationId` 写入当前会话的 `currentStationId`。
4. 操作员只能在该会话工位创建、停止、回放和上报任务，服务端会再次校验任务工位。
5. 操作员不能使用右上角切换器选择其他工位；更换工位必须到另一台工位电脑重新登录。
6. 当前采用同一账号单会话模式，重新登录会使旧会话失效。

管理员可以在 Mac/Linux 管理终端登录，不需要本机 Agent；管理员可选择任意已注册且在线的目标工位进行调度。没有 Agent 的 Mac 可以作为管理终端，但不能作为操作员采集工位。

会话记录用户 ID、会话 ID、设备类型、来源 IP、登录时间、过期时间和当前工位。任务/数据集记录发起用户和执行工位，用于追踪“谁在什么设备/工位执行了什么操作”。

### 3.3 Station Agent 入网与离线

- Agent 首次启动不要求预置 `stationId` 或 Token。
- 服务端按稳定硬件指纹匹配已有工位或创建新工位。
- Agent 每约 5 秒发送心跳；超过约 15 秒无有效心跳，工位显示为离线。
- IP、主机名、GPU 和负载是诊断信息，不作为工位主键。
- Agent 本机只监听回环地址：`GET http://127.0.0.1:4174/status` 和 `POST /enroll-session`。
- 浏览器无法访问 Agent 不阻塞登录，但未绑定的操作员不能创建需要 Agent 执行的任务。

## 4. 系统架构与目录

```text
HTStation/
├── apps/
│   ├── api/                 # HTTP API、认证、任务、数据和存储适配器
│   ├── web/                 # 浏览器页面、API 客户端和样式
│   ├── station-agent/       # 工位心跳、任务领取、Runner、扫描和上传
│   ├── launcher/            # 服务器版 Qt 启动器
│   └── station-launcher/    # 工位版 Qt 启动器
├── packages/                # 跨应用契约（如有）
├── tests/                   # node:test 单元/API/Agent 测试
├── docs/HTStation.md        # 本唯一综合文档
├── README.md                # 快速启动和部署入口
├── start.sh                 # 服务器设备：只启动服务端
└── start-agent.sh           # 工位设备：只启动 Station Agent
```

主要模块：

- `apps/api/src/server.mjs`：服务启动入口。
- `apps/api/src/api.mjs`：路由、认证入口和统一错误返回。
- `apps/api/src/auth-service.mjs`：账户、角色、会话、挑战和会话工位。
- `apps/api/src/job-service.mjs`：任务状态机、工位占用、数据集/Episode 元数据和回放模拟。
- `apps/api/src/data-service.mjs`：文件扫描、上传、校验、归档和删除。
- `apps/station-agent/src/agent.mjs`：Agent 入网、心跳、领取任务、事件和本机状态。
- `apps/station-agent/src/robotwin-runner.mjs`：mock/真实 RoboTwin 执行器。
- `apps/station-agent/src/uploader.mjs`：manifest 文件上传和登记。
- `apps/web/src/app.js`：总览、采集中心、工位、数据资产、采集配置和账户管理页面。

## 5. 核心业务流程

### 5.1 采集任务

采集任务使用结构化参数，不允许从前端传任意 Shell。页面把 RoboTwin 常用参数分成采集频率、领域随机化、相机/数据模态和日志校验几组；暂未结构化的字段可在“高级 JSON 覆盖”中补充，服务端会限制为有限深度和 JSON 基本类型，并拒绝危险键：

```json
{
  "kind": "robotwin.collection",
  "name": "抓取药瓶测试",
  "stationId": "ST-01",
  "spec": {
    "collectionMode": "agent",
    "taskName": "move_pillbottle_pad",
    "taskConfig": "move_pillbottle_pad_panthera_single",
    "gpuId": 0,
    "episodeCount": 50,
    "overrides": {
      "domain_randomization": {
        "random_light": false,
        "clean_background_rate": 0.25
      },
      "camera": {
        "collect_wrist_camera": true
      }
    }
  }
}
```

场景下拉框只显示该场景登记的 `taskConfig`，避免把其他场景的配置误传给 RoboTwin。Agent 会把最终生效的 YAML 保存为数据集根目录中的 `effective-config.yml`，并在上传 manifest 元数据中记录 `configOverrides`，便于复现实验参数。`episode_num`、`save_path` 和 `collect_data` 仍由 Agent 根据任务上下文控制，不接受覆盖。

流程：

```text
创建任务 → 校验任务/配置/GPU/工位 → 锁定工位
→ Agent 主动领取 → 生成任务级配置 → 启动 RoboTwin
→ 上报状态/进度 → 扫描 data、_traj_data、instructions、seed.txt
→ 生成 manifest 和 SHA-256 → Agent 分片上传（可续传/自动重试）→ 上传并登记 Dataset/Episode
→ ready / partial / failed
```

`agent` 模式由目标工位 Agent 执行；`manual` 模式由中心服务模拟处理，不要求 Agent 在线，但仍记录目标工位和操作人。同一工位在 `queued`、`preparing`、`running`、`uploading`、`stopping` 状态只能有一个活动任务。停止任务应优雅终止，不能删除已产生数据。

采集中心会定时刷新活动任务：任务卡片显示当前阶段、采集或上传计数、最近一条 Agent 状态消息和更新时间。上传阶段额外显示当前文件；网络重试时显示重试提示，不计算速度或预计完成时间。

真实 Runner 依赖工位本地配置的 RoboTwin 根目录、Python 解释器和暂存目录；默认保留 mock Runner，便于没有真实环境时测试。

### 5.2 数据集、Episode 与采集人

数据集状态主要包括 `collecting`、`uploading`、`ready`、`partial`、`failed`、`cancelled`。`ready` 只表示登记和 manifest 校验完成，不表示已标注或一定可用于训练。

数据集最重要的来源字段：

- `requestedBy` / `requestedByName`：发起任务的用户及显示名称，即页面“采集人”。
- `stationId`：实际执行采集的工位。
- `jobId`：关联采集任务。
- `taskName` / `taskConfig`：RoboTwin 场景和配置。
- manifest 文件数、总大小、Episode 数量和校验状态。

Agent 上传若带 `jobId`，服务端从任务恢复采集人，不使用 `agent:ST-xx` 覆盖用户；无关联任务的浏览器上传才使用当前登录用户。这样能区分“谁发起采集”和“哪台工位执行”。

上传流程：

1. 数据先写入工位本地暂存目录，不在采集过程中实时写中心服务器。
2. 采集完成后扫描允许的文件，排除 `.cache/`，生成 manifest，并在任务目录保存上传状态。
3. Agent 为每个文件创建分片上传请求，服务端将分片写入 `.partial` 文件并返回已确认偏移；任务状态中的 `uploadProgress.currentPath` 用于显示当前文件。
4. 网络短断、Agent 重启或服务端重启后，Agent 查询上传进度，从已确认偏移继续；暂态 HTTP 错误使用退避重试，校验类错误不盲目重试。
5. 全部文件通过大小和 SHA-256 校验后原子移动到 `datasets/`，数据集和 Episode 才进入可用状态。
6. ZIP 归档保留原目录结构，并排除 `.cache/`。

Agent 分片上传使用 `Content-Range: bytes start-end/total` 和可选的
`X-HTStation-Chunk-Sha256`。`GET /api/v1/uploads/:uploadId` 返回每个文件的
`uploadedBytes`、完成标记和整体进度；重复且内容一致的分片返回当前已确认偏移，
不重复追加。Agent 在工位任务目录保存 `upload-state.json`，其中不保存 Agent Token，
用于 Agent 重启后恢复上传。

浏览器“上传数据集”按钮使用相同的分片接口。上传会话元数据保存在浏览器本地存储，
网络短断时自动退避重试；上传过程中可以暂停，已确认的分片会保留，点击继续即可从
服务端确认偏移恢复。刷新或重新打开页面后，数据资产页会提示未完成上传，用户重新
选择同一目录并通过文件路径、大小和修改时间校验后继续上传。取消上传会删除服务端
临时目录和上传会话，取消后不能恢复。
浏览器关闭后不会在后台访问本地文件，不能承诺无交互自动续传。

### 5.3 工位删除、数据删除与历史保留

- 活动任务占用的工位不能删除，服务端返回 `STATION_OCCUPIED`。
- 没有历史任务/数据的工位可以物理删除。
- 有历史任务、数据集或 Episode 的工位不会抹掉历史：执行安全停用并从当前可用工位列表隐藏。
- 数据集删除会删除文件及其 Episode 元数据并记录审计；活动任务关联的数据集不能删除。
- 当前删除是物理删除，不是可恢复回收站；误删保护和回收站属于后续治理能力。

### 5.4 回放

当前可以从 Episode 创建并停止 SAPIEN 回放任务，页面可显示模拟生命周期。真实 `replay_data.py`、Viewer 进程和依赖文件检查尚未接通，因此不能把当前功能描述成真实仿真回放。

## 6. API 速查

所有受保护接口使用服务端 `HttpOnly` Cookie；Agent 接口使用 `X-HTStation-Agent-Token`。错误统一为：

```json
{
  "error": {
    "code": "STATION_OCCUPIED",
    "message": "工位 ST-01 正在执行任务 ...",
    "details": { "activeJobId": "COL-..." }
  }
}
```

### 6.1 认证与用户

```text
POST /api/v1/auth/register
POST /api/v1/auth/login
GET  /api/v1/auth/me
POST /api/v1/auth/logout
POST /api/v1/auth/password
GET  /api/v1/auth/registration-status
POST /api/v1/auth/station-context/challenge
POST /api/v1/auth/station-context/bind
GET  /api/v1/auth/sessions                 # admin
GET/POST /api/v1/auth/registration-requests[/:id]/review  # admin
GET/POST/DELETE /api/v1/auth/users[/:id]...               # admin
```

### 6.2 工位、Agent 与系统资源

```text
GET    /api/v1/stations
POST   /api/v1/stations/register             # admin
POST   /api/v1/stations/:id/hardware-discovery # admin
POST   /api/v1/stations/:id/hardware          # 对应 Station Agent
POST   /api/v1/jobs                            # robotwin.collection / lerobot.collection / model.deployment
POST   /api/v1/jobs/:id/control                # LeRobot Episode 控制
GET    /api/v1/policies/lerobot               # 当前登记的 LeRobot 策略与数据契约
GET    /api/v1/training
POST   /api/v1/training                        # admin/operator
GET    /api/v1/training/:trainingId
DELETE /api/v1/training/:trainingId           # admin/operator；训练输出移入回收目录
GET    /api/v1/models                          # 已登记的模型权重资产
GET    /api/v1/models/:modelId
DELETE /api/v1/models/:modelId                # admin/operator；权重目录移入回收目录
GET    /api/v1/deployments                     # 模型部署任务
POST   /api/v1/deployments                     # 需要 confirmMotion=true，真实机械臂部署
POST   /api/v1/datasets/:datasetId/rename      # admin/operator；只更新数据集显示名称
POST   /api/v1/stations/:stationId/rename    # admin
DELETE /api/v1/stations/:stationId           # admin
POST   /api/v1/stations/:stationId/heartbeat # Agent
POST   /api/v1/agent/enroll
GET    /api/v1/agent/jobs/next
POST   /api/v1/agent/jobs/:jobId/accept
POST   /api/v1/agent/jobs/:jobId/events
GET    /api/v1/agent/jobs/:jobId/controls?after=:sequence
POST   /api/v1/agent/jobs/:jobId/uploads/resume
GET    /api/v1/system/storage
GET    /api/v1/system/storage/quota             # admin
GET    /api/v1/system/resources
POST   /api/v1/maintenance/cleanup              # admin
POST   /api/v1/maintenance/consistency-scan    # admin
GET    /api/v1/maintenance/recycle-bin         # admin
GET    /api/v1/maintenance/consistency-reports # admin
POST   /api/v1/maintenance/recycle-bin/restore # admin
GET/PUT /api/v1/catalog/robotwin             # PUT 仅 admin
```

### 6.3 任务、数据和回放

```text
GET/POST /api/v1/jobs
GET      /api/v1/jobs/:jobId
POST     /api/v1/jobs/:jobId/stop
POST     /api/v1/jobs/:jobId/events
POST     /api/v1/uploads
GET      /api/v1/uploads/:uploadId
DELETE   /api/v1/uploads/:uploadId
PUT      /api/v1/uploads/:uploadId/files/:relativePath
POST     /api/v1/uploads/:uploadId/complete
GET      /api/v1/datasets
GET      /api/v1/datasets/:datasetId/conversion-preflight?strategy=act&fps=20
POST     /api/v1/datasets/:datasetId/conversions # admin/operator，创建 dataset.conversion 任务
GET      /api/v1/datasets/:datasetId/files
GET      /api/v1/datasets/:datasetId/files/:relativePath
GET      /api/v1/datasets/:datasetId/archive
DELETE   /api/v1/datasets/:datasetId
GET      /api/v1/episodes
DELETE   /api/v1/episodes/:episodeId
POST     /api/v1/replays
POST     /api/v1/replays/:jobId/stop
```

数据集查询支持 `stationId`、`status`、`q`、`jobId`、时间范围、排序和分页；Episode 查询支持 `datasetId`、`jobId`、`stationId`、`quality`、`source=original` 和分页。轨迹检查页面使用 `source=original`，不会展示模型训练生成的转换 Episode。传入 `page`、`pageSize` 时返回 `{ items, total, page, pageSize }`，不传时保留兼容的数组响应。

数据转换先按当前策略重新检查源数据，再创建 `dataset.conversion` 任务。原生 LeRobot v3 数据采用独立副本路径；RoboTwin 原始 HDF5 使用 `apps/station-agent/src/robotwin_lerobot_v3.py` 和 LeRobot v0.6.1 写入器生成 `meta/info.json`、`meta/tasks.parquet`、`meta/stats.json` 及 Parquet 数据。RoboTwin 未显式提供 FPS 时，平台从源视频通过 `ffprobe` 读取真实帧率，不臆测空值；无法读取时才拒绝转换。转换完成后会重新读取元数据、任务表、Parquet 行数、动作/状态有限值、特征和 Episode 数；闭环失败会删除未登记的产物并保留采集源。RoboTwin 的 `observation.state` 采用当前 `joint_action`，`action` 采用下一帧 `joint_action`，该语义会写入转换清单；没有点云、相机或指令时直接不可转换，不会强行生成。

## 7. 存储、部署与运行

### 7.1 数据目录

默认运行目录为仓库根目录下的 `HTStationData/`，可用 `HTSTATION_DATA_ROOT` 覆盖：

```text
HTSTATION_DATA_ROOT/
├── state.json       # JsonStore 平台元数据（开发模式）
├── uploads/         # 上传临时文件
├── datasets/        # 完成校验的数据集
├── derived-datasets/ # 策略转换产物，与采集源目录隔离
├── agent-staging/   # 工位侧暂存/Agent 任务目录（含可恢复上传状态）
└── logs/            # 运行日志（如启用）
```

数据治理配置：`HTSTATION_STORAGE_QUOTA_BYTES` 设置逻辑配额（留空时不启用逻辑配额），
`HTSTATION_STORAGE_MIN_FREE_BYTES` 设置配额安全余量；`HTSTATION_UPLOAD_TTL_MS` 和
`HTSTATION_RECYCLE_TTL_MS` 控制未完成上传与回收站保留时间。管理员可通过
`GET /api/v1/system/storage/quota` 查看当前使用量和预留量，并通过维护接口执行清理和一致性扫描。

生产环境可将 `HTSTATION_STORAGE_BACKEND` 设置为 `s3`，并填写 MinIO/S3 兼容服务的
endpoint、bucket 和凭证。默认 `local` 后端保持现有单机部署行为；对象存储启用后，数据集文件
使用 multipart/对象 API 保存，数据库只记录 bucket、prefix、manifest 和校验元数据。

备份工具：`npm run backup:data [-- <backup-root>]` 将状态和数据目录复制到带时间戳的备份目录并
生成 `backup-manifest.json`；`npm run restore:data -- <backup-dir> [target-data-root]` 仅恢复到
不存在的目标目录，避免意外覆盖现有数据。备份目标仍需配置为独立磁盘、NAS 或对象存储挂载点，
工具本身不替代异地复制和恢复演练。

未设置 `DATABASE_URL` 时使用 JsonStore；设置后使用 PostgreSQL。数据库保存用户、会话、注册申请、工位、任务、数据集、Episode、Artifact 和审计元数据，不保存大型 HDF5 二进制内容。迁移或换服务器时必须同时迁移数据库/状态和数据目录。

### 7.2 一键启动

先准备 `.env`（可从 `.env.example` 复制），真实 RoboTwin 至少需要：

```text
HTSTATION_ROBOTWIN_ROOT=/path/to/RoboTwin
HTSTATION_ROBOTWIN_PYTHON=/path/to/python
HTSTATION_LEROBOT_PYTHON=/path/to/panthera-lerobot-v061/bin/python3.12
HTSTATION_AGENT_RUNNER=robotwin
HTSTATION_EXECUTION_MODE=agent
```

RoboTwin 仿真转换器在 `HTSTATION_LEROBOT_PYTHON` 指定的 LeRobot v0.6.1 环境中运行；该环境还需安装 `apps/station-agent/requirements-conversion.txt` 中的 `h5py`。若未配置 FPS，仿真数据预检查会保持不可转换，平台不会根据经验值猜测采样频率。

服务器设备启动 HTStation 服务端：

```bash
./start.sh
# 或
npm run start:server
```

普通工位设备只启动本机 Station Agent：

```bash
HTSTATION_AGENT_SERVER_URL=http://服务器局域网IP:4173 ./start-agent.sh
# 或
npm run start:agent
```

开发模式也可分开启动：

```bash
npm install
npm run dev
npm run agent
```

默认 Web 地址：`http://127.0.0.1:4173`；Agent 状态地址：`http://127.0.0.1:4174/status`。局域网部署时，Agent 的 `HTSTATION_AGENT_SERVER_URL` 应填写服务器局域网地址，不要把远端工位误写成 `127.0.0.1`。

### 7.4 Ubuntu/Debian systemd 部署

小规模内网推荐不使用 Docker：由本机 PostgreSQL 保存元数据，systemd 管理 HTStation API，
并用 systemd timer 定时执行生命周期清理、一致性扫描、数据目录备份和 PostgreSQL 备份。
完整安装与恢复步骤见 [`deploy/systemd/README.md`](../deploy/systemd/README.md)。
该方案仍是单机生产基线，数据备份必须放在独立磁盘、NAS 或其他异机目标上。

### 7.3 Qt 启动器

- `apps/launcher/`：服务器版，启动 API 和 Station Agent。
- `apps/station-launcher/`：工位版，只启动本机 Agent 并打开中心服务网页。
- `apps/*/build/` 中已有 Linux `.deb` 构建产物；构建环境需要 Qt 6.5+、Core/Widgets/Network 和 CMake。
- 启动器只保存用户选择的目录和地址，不依赖固定仓库路径。`build/` 和 `.qtcreator/` 属于本机构建产物，不应提交。

## 8. Web 页面和交互边界

当前导航：

- 数据采集平台：总览、采集中心、数据资产、轨迹回放入口。
- 系统：工位管理、采集配置（管理员）、账户管理（管理员）。

当前已按 stage1 规则移除左侧“平台设置”菜单；总览底部重复的“快捷入口”也已删除，后续操作直接从左侧导航进入。轨迹回放目前是基础预览/模拟任务入口，真实 Viewer 仍未完成。

总览负责跨模块健康概览：在线工位、进行中任务、Episode、存储、异常和最近数据。采集中心负责创建/跟踪任务；数据资产负责筛选、详情、文件和归档；工位管理负责状态、资源、重命名和删除；账户管理负责注册审核、角色和会话。

前端视觉基线以 `apps/web/src/styles.css` 和 `design-tokens.css` 的当前深色绿工作台为准：状态必须同时显示文字/图标和颜色；轮询不能覆盖正在编辑的表单、弹窗或选中文本；空、错、加载和无权限状态必须区分；ID、路径和 SHA-256 使用等宽字体。

## 9. 安全、审计与数据一致性

- 浏览器不接受任意 Shell、解释器、脚本路径或绝对文件路径；Runner 只使用已登记 adapter 和结构化参数。
- Agent Token 只绑定稳定 `stationId`，服务端仅保存哈希，不在工位列表返回凭证。
- 操作员的创建、停止、上报、回放均由服务端使用 `currentStationId` 再校验，不能依赖前端隐藏字段。
- 账户停用立即撤销现有会话；修改角色会撤销旧会话；管理员不能删除自己或最后一个有效管理员。
- 高风险操作（角色、停用、工位重命名/删除、数据集/Episode 删除）写入审计日志。
- 服务端重启或 Agent 失联时，未确认完成的任务不能被假设为成功；已产生文件按 `partial`/失败路径处理。
- 上传必须通过 manifest、文件大小和 SHA-256 校验后才能进入可用数据目录。

### 9.1 生产级数据治理目标（规划）

以下目标用于记录未来生产化时需要补齐的约束，其中部分已有本地实现，但尚未达到完整生产级：

- **容量安全**：按全局/工位/项目等维度进行空间估算、配额预留、并发准入和分级阈值控制，并把上传暂存、正式数据、归档和安全余量纳入统一核算。
- **生命周期治理**：对未完成上传、失败产物、临时归档、回收站数据和正式数据配置可审计、可暂停、可恢复的保留与清理策略。
- **存储扩展**：通过统一存储适配器支持本地盘、MinIO/S3/NAS 和低成本归档层；对象存储的版本控制或副本不替代独立备份。
- **一致性保障**：建立 `staging → verifying → committing → ready` 等明确状态、元数据与文件的提交/恢复协议、孤儿与缺失文件扫描、持续哈希校验以及并发上传控制。
- **备份与灾备**：同时覆盖数据库/状态、正式数据、必要的暂存状态和配置，明确 RPO/RTO，执行加密、异地/离线保留、完整性验证和定期恢复演练。

## 10. 后续工作顺序（规划储备）

以下顺序是后续规划参考，不表示当前迭代已经开始实施；在功能开发阶段完成前，也不启动大规模生产测试：

1. 真实 SAPIEN 回放依赖检查、Viewer 生命周期和停止异常处理。
2. 浏览器上传的后台无交互续传、Agent 断线事件的细粒度审计以及采集进程级任务恢复。
3. 磁盘阈值、创建任务前空间检查、配额预留、缓存/临时文件清理、孤儿文件扫描和可审计维护入口。
4. 数据资产跨页批量操作、异步导出、文件/Episode 懒加载和质量摘要。
5. PostgreSQL 生产迁移，以及数据库/文件数据备份、MinIO/S3/NAS、对象版本控制与生命周期策略。
6. Project/Tag/标注任务/回收站等治理能力，只有在领域模型和权限规则明确后再实现。
7. 企业身份系统、组织级数据权限和生产安全加固。

## 11. 文档维护规则

- `docs/HTStation.md` 是 `docs/` 下唯一综合文档，新增功能、接口或架构决策先更新这里。
- `README.md` 只承担快速启动、账号和部署入口，不重复完整产品规划。
- 根目录 `HTStation_plan.md` 按本次整理要求保留，但它是历史工作副本；与代码或本文件冲突时，以当前代码和本文件为准。
- 不把 `HTStationData/`、真实账号、Agent Token、服务器路径和采集产物提交到 Git。
- 每次涉及 API、认证、任务状态或数据契约的改动，都至少运行 `npm test`、`npm run check` 和 `git diff --check`。
