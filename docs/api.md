# HTStation API v1

当前 API 由 HTStation 服务端提供。未配置 `DATABASE_URL` 时，开发环境使用
`HTStationData/state.json`；配置 `DATABASE_URL` 后使用 PostgreSQL，并将用户、会话、注册申请、
工位绑定和审计日志写入规范化表。`manual` 任务和回放仍使用服务端模拟适配器；设置
`HTSTATION_EXECUTION_MODE=agent` 并在工位 Agent 配置 `HTSTATION_AGENT_RUNNER=robotwin` 后，
采集任务由 Agent 主动领取并启动真实 RoboTwin。

使用 Docker Compose 部署到新服务器时，空 PostgreSQL 会在首次初始化时从
`/srv/htstation-data/state.json` 导入平台状态；已有数据库状态优先，不会被该文件覆盖。
数据目录和 PostgreSQL 数据卷都必须放在持久化存储上，换服务器时需要分别迁移。

除健康检查、登录和工位 Agent 心跳外，接口都要求浏览器持有服务端签发的
`HttpOnly` 会话 Cookie。会话元数据（包括登录设备、来源 IP 和当前工位上下文）随平台状态持久化，服务重启后仍可恢复未过期会话。

普通 `operator` 账号登录后由本机 Station Agent 绑定当前会话工位，只能在该工位创建、
停止和上报任务事件；`admin` 登录后可以使用当前本机工位，也可以切换并调度其他已注册
工位。没有成功绑定当前工位的操作员仍可查看和监控，但不能创建任务。工位刚登记时默认
离线，收到有效 Station Agent 心跳后才变为在线。

## 登录与权限

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `POST` | `/api/v1/auth/login` | 使用个人账户登录并写入会话 Cookie |
| `POST` | `/api/v1/auth/station-context/challenge` | 为当前登录会话创建一次性工位绑定挑战 |
| `POST` | `/api/v1/auth/station-context/bind` | 由 Agent 使用 Token 完成当前会话工位绑定 |
| `POST` | `/api/v1/auth/register` | 提交普通用户注册申请，默认进入 pending |
| `GET` | `/api/v1/auth/registration-status` | 按申请 ID 查询注册审核状态 |
| `GET` | `/api/v1/auth/me` | 获取当前登录用户 |
| `GET` | `/api/v1/auth/sessions` | 管理员查询当前在线会话及其设备、来源 IP 和工位上下文 |
| `POST` | `/api/v1/auth/logout` | 注销当前会话 |
| `POST` | `/api/v1/auth/password` | 修改当前用户密码并撤销旧会话 |

管理员账户接口：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/v1/auth/registration-requests` | 查询注册申请 |
| `POST` | `/api/v1/auth/registration-requests/:id/review` | 审核申请，可授予 viewer/operator/admin；仅 operator 绑定工位 |
| `GET` | `/api/v1/auth/users` | 查询用户状态和角色 |
| `POST` | `/api/v1/auth/users/:id/status` | 启用或停用用户 |
| `POST` | `/api/v1/auth/users/:id/role` | 修改用户身份和操作员工位绑定 |
| `DELETE` | `/api/v1/auth/users/:id` | 删除其他用户及其会话和注册申请 |

用户管理保护：管理员不能删除当前登录账户，不能删除或降级最后一个有效管理员；修改用户
身份会撤销该用户现有会话，要求其重新登录并加载新权限。

本地开发账号：

| 账户 | 密码 | 角色 |
| --- | --- | --- |
| `operator` | `htstation` | 可查看、创建和停止任务 |
| `admin` | `htstation-admin` | 包含工位注册权限 |
| `viewer` | `htstation-viewer` | 只读 |

干净环境默认不登记任何工位、任务、数据集和轨迹；开发环境会初始化本地测试账户，正式环境应使用 PostgreSQL 和安全的管理员初始化密码。

这些凭证只用于内网原型验证，部署前必须通过环境初始化或企业身份系统替换。

## 基础接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/v1/health` | 服务和适配器状态 |
| `GET` | `/api/v1/system/storage` | 服务器数据根目录的磁盘容量 |
| `GET` | `/api/v1/system/resources` | 服务器 CPU、内存、GPU 和磁盘资源 |
| `GET` | `/api/v1/catalog/robotwin` | 已登记的 RoboTwin 任务和配置 |
| `GET` | `/api/v1/stations` | 工位状态、能力和当前任务 |
| `POST` | `/api/v1/stations/register` | 管理员登记工位，返回一次性 Agent Token |
| `DELETE` | `/api/v1/stations/:stationId` | 管理员删除或安全停用工位 |
| `POST` | `/api/v1/stations/:stationId/heartbeat` | 工位代理上报心跳 |

删除规则：没有关联任务、数据集或 Episode 的工位会被物理删除；已有历史数据的工位会被
标记为停用并从当前工位列表隐藏，历史记录保留；存在活动任务时返回 `STATION_OCCUPIED`。

Station Agent 入网和任务接口：

```text
POST /api/v1/agent/enroll
GET  /api/v1/agent/jobs/next
POST /api/v1/agent/jobs/:jobId/accept
POST /api/v1/agent/jobs/:jobId/events
```

Agent 首次启动时不要求预置 `stationId` 或 Agent Token。用户登录后，浏览器请求一次性
挑战并转发到本机 Agent 的 `POST /enroll-session` 接口；Agent 携带硬件指纹调用
`POST /api/v1/agent/enroll`。服务端按硬件指纹匹配已有工位，或自动创建新工位，并向
Agent 返回新的凭证。浏览器不会看到 Agent Token，也不需要管理员手动登记 Token。

当 Agent 与 API 服务不在同一台主机时，登录页面会通过本机接口请求的 `Origin` 自动
把当前 HTStation 服务地址传给 Agent；Agent 会使用该地址完成首次入网并发送后续心跳，
不再默认把远程设备上的 `127.0.0.1:4173` 当作服务端。

完成入网后，Agent 使用 `X-HTStation-Agent-Token` 主动拉取目标任务，在本地执行 adapter，
并通过事件接口回报状态；浏览器不直接连接或启动工位电脑上的进程。Agent runner 支持
mock 和真实 RoboTwin 两种模式。真实 Agent 需要设置 `HTSTATION_AGENT_RUNNER=robotwin`、
`HTSTATION_ROBOTWIN_ROOT`、`HTSTATION_ROBOTWIN_PYTHON` 和本地暂存目录；采集结束后会扫描
RoboTwin 输出并通过上传接口登记数据集。

登录后的自动匹配流程：浏览器先使用登录会话请求一次性挑战，再将挑战转发到本机
Station Agent 的 `POST /enroll-session` 接口。Agent 携带硬件指纹调用
`POST /api/v1/agent/enroll`；服务端按指纹匹配已有工位，或自动创建新工位，并将
Agent 凭证安全返回给本机 Agent。Agent 再发送心跳并将工位写入当前会话。挑战默认
60 秒有效且只能使用一次；浏览器无法访问本机 Agent 时不影响登录，但操作员不能创建
需要 Agent 执行的任务。

Station Agent 本机状态接口：

```text
GET  http://127.0.0.1:4174/status
POST http://127.0.0.1:4174/enroll-session
```

本机接口只监听回环地址；`/status` 只返回进程、工位 ID 和心跳状态，`/enroll-session`
只接受一次性挑战，不返回 Agent Token，也不提供启动或执行任意命令的能力。

## 数据集文件上传与下载

当前已实现基于 manifest 的文件上传。真实 RoboTwin 采集完成后，Agent 会扫描并上传完整目录；
上传时必须排除 `.cache/`，保留
`data/`、`instructions/`、`_traj_data/`、`video/`、`scene_info.json` 和 `seed.txt`。

```text
POST /api/v1/uploads
PUT  /api/v1/uploads/:uploadId/files/:relativePath
POST /api/v1/uploads/:uploadId/complete
GET  /api/v1/uploads/:uploadId
GET  /api/v1/datasets/:datasetId/files
GET  /api/v1/datasets/:datasetId/files/:relativePath
GET  /api/v1/datasets/:datasetId/archive
```

服务端先将文件写入 `HTSTATION_DATA_ROOT/uploads/`，逐文件校验大小和 SHA-256，全部
通过后再原子移动到 `HTSTATION_DATA_ROOT/datasets/`。浏览器可使用登录会话上传，Station
Agent 可使用自身 Agent Token 上传；Agent 只能为自己的 stationId 创建和完成上传会话。

`/archive` 会根据 manifest 将完整数据集打包为 ZIP，保留原目录结构并排除 `.cache/`。

`/api/v1/system/storage` 中的 `usedBytes`、`usedPercent` 只统计 `HTSTATION_DATA_ROOT` 目录；`filesystemUsedBytes`、`filesystemUsedPercent` 表示整个磁盘分区。页面展示 HTStation 自身用量，磁盘告警使用整个分区占用率。

工位不是通过 IP 唯一识别，而是通过稳定的 `stationId` 和独立 Agent Token 识别。工位
最后一次有效心跳超过 15 秒后，列表会自动显示为离线；页面轮询不需要 Agent 额外发送
“停止通知”。
IP、主机名和 GPU 信息由心跳更新，只用于连接诊断。Agent Token 放在
`X-HTStation-Agent-Token` 请求头中，服务端不会在工位列表返回其哈希值。

干净环境不会预置工位 Token。服务端只保存 Agent Token 哈希；首次登录绑定和后续重新
绑定由一次性登录挑战和本机 Agent 自动完成。

## 采集任务

创建 `robotwin.collection`：

```json
{
  "kind": "robotwin.collection",
  "name": "抓取药瓶测试",
  "stationId": "ST-01",
  "spec": {
    "taskName": "move_pillbottle_pad",
    "taskConfig": "move_pillbottle_pad_panthera_single",
    "gpuId": 0,
    "episodeCount": 50
  }
}
```

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/v1/jobs?stationId=ST-01` | 查询任务 |
| `POST` | `/api/v1/jobs` | 创建仿真采集任务，返回 `202` |
| `GET` | `/api/v1/jobs/:jobId` | 查询任务详情和进度 |
| `POST` | `/api/v1/jobs/:jobId/stop` | 请求停止任务 |
| `POST` | `/api/v1/jobs/:jobId/events` | 适配器上报状态或 `episode.completed` 事件 |

任务状态为：

`queued → preparing → running → stopping → completed / cancelled / failed`

同一工位只允许一个处于 `queued`、`preparing`、`running` 或 `stopping` 状态的任务。

## 数据和回放

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/v1/datasets` | 查询数据集 |
| `GET` | `/api/v1/episodes?jobId=...` | 查询采集轨迹 |
| `DELETE` | `/api/v1/datasets/:datasetId` | 删除数据集和其 Episode 元数据 |
| `DELETE` | `/api/v1/episodes/:episodeId` | 删除单条轨迹元数据 |
| `POST` | `/api/v1/replays` | 创建 SAPIEN 回放任务 |
| `POST` | `/api/v1/replays/:jobId/stop` | 停止回放任务 |

创建回放：

```json
{
  "episodeId": "DS-...-EP-000001",
  "stationId": "ST-02",
  "renderFrequency": 5,
  "holdViewer": true
}
```

所有错误统一返回：

```json
{
  "error": {
    "code": "STATION_OCCUPIED",
    "message": "工位 ST-01 正在执行任务 ..."
  }
}
```

## 采集模式和采集配置

创建采集任务时，在 `spec.collectionMode` 指定：

```json
{
  "collectionMode": "manual"
}
```

`manual` 由中心服务直接处理，不要求 Agent 在线；`agent` 进入目标工位队列，由
Station Agent 主动领取。管理员可使用 `PUT /api/v1/catalog/robotwin` 修改任务创建页
的采集方式、仿真场景和任务配置。删除数据集/轨迹需要 admin 或 operator 权限，并会
记录审计事件；活动任务关联的数据集不能删除。
