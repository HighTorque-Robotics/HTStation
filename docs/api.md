# HTStation API v1

当前 API 由 HTStation 服务端提供。未配置 `DATABASE_URL` 时，开发环境使用
`.data/state.json`；配置 `DATABASE_URL` 后使用 PostgreSQL，并将用户、会话、注册申请、
工位绑定和审计日志写入规范化表。当前默认适配器是模拟适配器，不会启动真实 RoboTwin
进程；设置 `HTSTATION_EXECUTION_MODE=agent` 后由 Station Agent 主动领取任务。

除健康检查、登录和工位 Agent 心跳外，接口都要求浏览器持有服务端签发的
`HttpOnly` 会话 Cookie。当前是局域网第一版身份实现，服务重启后会话失效。

普通 `operator` 账号使用服务端返回的 `assignedStationId` 绑定工位，只能在该工位创建、
停止和上报任务事件；`admin` 可以从非工位电脑登录，并选择、调度其他已注册工位。没有
绑定工位的操作员仍可查看和监控，但不能创建任务。工位刚登记时默认离线，收到有效
Station Agent 心跳后才变为在线。

## 登录与权限

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `POST` | `/api/v1/auth/login` | 使用个人账户登录并写入会话 Cookie |
| `POST` | `/api/v1/auth/register` | 提交普通用户注册申请，默认进入 pending |
| `GET` | `/api/v1/auth/registration-status` | 按申请 ID 查询注册审核状态 |
| `GET` | `/api/v1/auth/me` | 获取当前登录用户 |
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

Station Agent 任务接口：

```text
GET  /api/v1/agent/jobs/next
POST /api/v1/agent/jobs/:jobId/accept
POST /api/v1/agent/jobs/:jobId/events
```

Agent 使用 `X-HTStation-Agent-Token` 主动拉取目标任务，在本地执行 adapter，并通过
事件接口回报状态；浏览器不直接连接或启动工位电脑上的进程。当前内置 Agent runner
用于完整链路验证，真实 RoboTwin adapter 仍需按工位环境接入。

## 数据集文件上传与下载

当前已实现基于 manifest 的文件上传骨架。上传时必须排除 `.cache/`，保留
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

干净环境不会预置工位 Token。管理员通过注册接口生成一次性 Agent Token；服务端只保存
哈希，Token 应通过安全渠道交给对应工位 Agent。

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
