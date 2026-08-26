# HTStation API v1

当前 API 由 HTStation 服务端提供，数据默认写入 `.data/state.json`。本阶段的
RoboTwin 适配器是模拟适配器，不会启动真实仿真进程；后续只需替换适配器，接口
契约保持不变。

除健康检查、登录和工位 Agent 心跳外，接口都要求浏览器持有服务端签发的
`HttpOnly` 会话 Cookie。当前是局域网第一版身份实现，服务重启后会话失效。

普通 `operator` 账号使用服务端返回的 `assignedStationId` 绑定工位，只能在该工位创建、
停止和上报任务事件；`admin` 可以从非工位电脑登录，并选择、调度其他已注册工位。若
operator 当前电脑没有匹配到已注册工位，仍可查看和监控，但不能创建任务。当前绑定字段
是 Prototype 过渡方案，后续将由工位本地 Station Agent 凭证与浏览器会话共同确认。

## 登录与权限

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `POST` | `/api/v1/auth/login` | 使用个人账户登录并写入会话 Cookie |
| `GET` | `/api/v1/auth/me` | 获取当前登录用户 |
| `POST` | `/api/v1/auth/logout` | 注销当前会话 |

本地开发账号：

| 账户 | 密码 | 角色 |
| --- | --- | --- |
| `operator` | `htstation` | 可查看、创建和停止任务 |
| `admin` | `htstation-admin` | 包含工位注册权限 |
| `viewer` | `htstation-viewer` | 只读 |

当前默认 `operator` 绑定 `ST-01`；`admin` 不绑定固定工位。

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
| `POST` | `/api/v1/stations/:stationId/heartbeat` | 工位代理上报心跳 |

以下 Agent 任务接口属于下一阶段规划，当前尚未实现：

```text
GET  /api/v1/agent/jobs/next
POST /api/v1/agent/jobs/:jobId/accept
POST /api/v1/agent/jobs/:jobId/events
```

Agent 将主动拉取目标任务，在本地启动 RoboTwin，并通过事件接口回报状态；浏览器不
直接连接或启动工位电脑上的进程。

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

工位不是通过 IP 唯一识别，而是通过稳定的 `stationId` 和独立 Agent Token 识别。
IP、主机名和 GPU 信息由心跳更新，只用于连接诊断。Agent Token 放在
`X-HTStation-Agent-Token` 请求头中，服务端不会在工位列表返回其哈希值。

本地示例工位的开发 Token 为 `demo-st-01-agent-token`、`demo-st-02-agent-token`、
`demo-st-03-agent-token` 和 `demo-st-04-agent-token`。它们只用于当前原型，真实部署时
应由管理员通过注册接口生成并安全交给对应工位 Agent。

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
