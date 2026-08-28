# HTStation 技术规划

版本：v0.4

日期：2026-08-25

状态：基础平台第一版进行中

## 当前实现状态（2026-08-29）

第一阶段的真实 RoboTwin 采集闭环已经接通：Station Agent 可以领取采集任务，读取任务配置
对应的 RoboTwin YAML 预设，覆盖 Episode 数量、GPU 和可选 `overrides`，启动真实
`script/collect_data.py`，监控本地输出，校验 `data/`、`_traj_data/`、`instructions/` 和
`seed.txt`，再通过 manifest 上传并登记数据集和 Episode。默认仍保留 mock runner，方便没有
RoboTwin 环境的开发测试。当前尚未覆盖高级参数编辑界面、断点续传、真实 SAPIEN 回放和
完整的跨进程停止/重试控制。

## 14. 本轮架构决策补充

本轮确认总体方向不变，但补充以下约束：

- Station Agent 与 HTStation 放在同一代码仓库，通过统一脚本按配置启动。
- admin 可以在未注册为执行工位的 Mac/Linux 电脑上登录和创建任务，但必须指定已注册且在线的目标工位；真正的 RoboTwin 进程由目标工位上的 Station Agent 启动。
- operator 如果当前电脑无法证明属于已注册工位，可以登录查看和监控，但不能创建采集任务；operator 只能停止和上报其绑定工位上的任务。
- 浏览器不负责读取 GPU、启动 RoboTwin 或直接访问工位文件；浏览器只调用中心服务 API。
- 第一版采用 Agent 主动拉取任务的 HTTP 模型，避免中心服务器主动连接工位电脑。
- 任务由服务端创建并锁定目标工位，Agent 领取后在本地启动进程、上报状态、扫描文件并上传结果。

### 第一阶段数据存储

当前没有 NAS 或对象存储设备，因此中心服务器使用 Linux 本地磁盘保存已校验数据：

```text
/srv/htstation-data/
├── db/              # SQLite 或当前过渡 JSON 元数据
├── datasets/        # 已校验的数据集和 Episode 文件
├── uploads/         # 上传临时目录
└── logs/            # 服务端和 Agent 日志
```

工位电脑先写本地暂存目录，采集结束后由 Agent 生成 `manifest.json`，计算 SHA-256，
再分块上传到中心服务器。服务端完成校验后，文件才从 `uploads/` 原子移动到
`datasets/`，并将数据库中的数据集标记为 `ready`。数据库只保存用户、工位、任务、
Episode、Artifact、上传进度和校验状态，不保存大型 HDF5 二进制内容。

### Station Agent 目标职责

- 使用 Agent Token 证明工位身份并发送心跳。
- 上报主机名、IP、GPU、负载和磁盘信息。
- 主动拉取目标任务并确认接收。
- 使用固定 adapter 根据结构化参数启动 RoboTwin/SAPIEN。
- 管理本地进程、日志、停止和异常恢复。
- 扫描 HDF5、`_traj_data`、`seed.txt` 并生成 manifest。
- 上传文件、缓存断线期间的事件，并在恢复后重试。

Station Agent 的心跳和硬件信息上报骨架已经实现；任务领取、进程管理、文件扫描和上传
仍属于后续真实采集阶段，当前 Prototype 仍使用 mock 适配器。

## 1. 项目目标

HTStation 是面向公司内部的机械臂数据采集管理平台，用于统一管理不同工位上的仿真采集、摇操采集、数据集、轨迹回放以及后续的数据处理流程。

当前开发阶段以 RoboTwin 仿真采集为第一优先级。平台运行在局域网内，由一台电脑作为中心服务器，其他工位电脑通过同一个 Wi-Fi 访问平台。

第一阶段需要实现：

- 用户登录并选择当前工位。
- 查看所有工位的在线、空闲、执行中和离线状态。
- 创建 RoboTwin 仿真采集任务。
- 确保同一工位不能同时运行多个任务。
- 查看任务进度、日志状态和任务结果。
- 管理数据集和轨迹元数据。
- 选择轨迹并启动 RoboTwin/SAPIEN 回放。
- 查看服务器和工位的磁盘、CPU、内存、GPU 等资源信息。
- 允许其他用户看到任务正在其他工位执行。
- 为后续云服务器、NAS、MinIO、S3 和 Panthera 摇操采集预留接口。

当前暂不实现：

- Panthera 摇操采集。
- 真机轨迹回放。
- 模型训练和模型部署。
- 企业 SSO、LDAP/AD、企业微信或飞书等正式身份系统。
- 完整的组织级角色、数据权限和审计系统。
- 直接将所有原始数据实时写入中心服务器。

## 2. 已确定的部署方式

### 2.1 开发前期部署

一台电脑同时承担中心服务器和一个本地工位的角色：

```text
服务器电脑
├── HTStation Web/API 服务
├── 任务和工位状态服务
├── 数据集元数据服务
├── 中央数据暂存目录
├── 本机浏览器用户端
└── 可选：本机 RoboTwin 工位代理和 RoboTwin 实例
```

其他工位通过服务器的局域网 IP 访问：

```text
http://服务器局域网IP:4173
```

本机访问：

```text
http://127.0.0.1:4173
```

服务端必须监听 `0.0.0.0`，防火墙只允许局域网访问 `4173` 端口，不进行公网端口映射。

### 2.2 后续部署

当工位数量、数据量或并发量增加后，将中心服务迁移到独立服务器：

```text
云服务器或内网服务器
├── HTStation API
├── PostgreSQL/SQLite 元数据库
├── MinIO/S3/NAS 数据存储
└── Web 前端

各工位电脑
└── Station Agent + RoboTwin/Panthera 环境
```

平台接口不应绑定当前这台服务器的本地路径，所有文件都通过数据集、轨迹和 artifact ID 引用。

## 3. 总体架构

```mermaid
flowchart LR
    U1[浏览器用户 A] --> S[HTStation 中心服务器]
    U2[浏览器用户 B] --> S
    U3[浏览器用户 C] --> S

    S --> API[REST API]
    S --> META[元数据存储]
    S --> STORE[中心数据存储]
    S <--> A1[Station Agent ST-01]
    S <--> A2[Station Agent ST-02]

    A1 --> R1[RoboTwin 实例]
    A2 --> R2[RoboTwin 实例]
    A1 --> L1[ST-01 本地暂存]
    A2 --> L2[ST-02 本地暂存]

    STORE -.未来.-> CLOUD[云对象存储]
```

### 3.1 控制面和数据面分离

控制面负责：

- 用户和工位。
- 任务创建、停止和状态。
- 工位占用锁。
- 采集进度。
- 数据集和轨迹索引。
- 日志和审计事件。
- 回放任务。

数据面负责：

- HDF5 文件。
- `_traj_data` 轨迹文件。
- 图像、视频和传感器数据。
- `seed.txt`。
- 任务日志。
- manifest 和校验文件。

数据库或 JSON 文件只保存元数据，不直接保存大型二进制数据。

## 4. 当前代码现状

当前项目目录：

```text
/home/sunteng/Documents/HTStation
```

当前主要文件：

- `server.mjs`：服务启动入口。
- `server/app.mjs`：静态文件和 API 服务组合。
- `server/api.mjs`：HTTP 路由和统一错误返回。
- `server/auth-service.mjs`：个人账户、角色和服务端会话。
- `server/job-service.mjs`：任务状态、工位占用和数据集逻辑。
- `server/store.mjs`：本地 JSON 持久化。
- `server/seed.mjs`：初始工位、RoboTwin 任务目录和默认状态。
- `server/adapters/robotwin.mjs`：当前 RoboTwin/SAPIEN 模拟适配器。
- `src/api.js`：前端 API 请求封装。
- `src/app.js`：页面渲染、任务创建和状态刷新。
- `tests/job-service.test.mjs`：任务和回放契约测试。
- `tests/auth-station.test.mjs`：登录、角色、工位注册和心跳凭证测试。
- `docs/api.md`：当前接口说明。

当前已经完成：

- Node.js ESM 服务端。
- `/api/v1` API 基础结构。
- 个人账户登录、`HttpOnly` 会话 Cookie 和退出登录。
- `admin`、`operator`、`viewer` 三种基础角色。
- 工位注册时签发独立 Agent Token，心跳按 Token 校验。
- 工位列表和工位占用状态。
- RoboTwin 采集任务的模拟生命周期。
- 模拟轨迹生成和数据集元数据登记。
- SAPIEN 回放任务的模拟生命周期。
- 服务器数据根目录的真实磁盘空间读取。
- 服务器 CPU、内存和 NVIDIA GPU 资源读取接口。
- 前端每 2 秒从服务端轮询状态。
- 工位管理页面：工位概览、列表、详情、当前任务和基础资源信息。
- 数据资产 Prototype 页面：数据集概览、状态筛选、关键词搜索、数据集详情和 Episode 列表。
- 数据资产列表显式展示采集人和采集工位。
- 同一个工位只能运行一个活动任务。
- 服务端重启后将未完成任务标记为中断失败。
- 单元测试和接口级黑盒测试。

当前尚未完成：

- 真实启动 RoboTwin 进程。
- Station Agent。
- 真实 HDF5 和 `_traj_data` 扫描。
- Agent 驱动的真实数据扫描、自动上传和任务结果关联。
- 断点续传、异步上传和失败重试。
- 数据资产页面的高级文件管理、校验状态展示和批量操作。

当前使用模拟适配器，不会启动真实 RoboTwin：

```text
/home/sunteng/Desktop/Panthera-HT_RoboTwin/RoboTwin/collect_data.sh
/home/sunteng/Desktop/Panthera-HT_RoboTwin/RoboTwin/script/replay_data.py
```

当前版本的明确限制：

- 用户数据保存在本地 JSON 状态中，会话保存在服务端内存中；服务重启后需要重新登录。
- 账户是内网开发账号，尚未接入企业身份系统。
- 工位管理页面已经完成，但工位 Agent 进程尚未实现；当前心跳接口用于后续 Agent 接入和接口验证。
- 工位状态目前根据服务端登记状态、心跳更新和任务占用计算，自动心跳超时策略留到 Station Agent 阶段。
- RoboTwin 和 SAPIEN 目前只走模拟适配器，页面不会启动真实仿真进程。

当前开发配置固定为三个用户和三个仿真工位：

| 类型 | 标识 | 说明 |
| --- | --- | --- |
| 用户 | `operator` | 采集操作员，可创建和停止任务 |
| 用户 | `admin` | 平台管理员，可注册工位和执行操作 |
| 用户 | `viewer` | 只读用户 |
| 工位 | `ST-01` | 仿真工位 01，RTX 4090 |
| 工位 | `ST-02` | 仿真工位 02，RTX 4090 |
| 工位 | `ST-03` | 仿真工位 03，RTX 3090 |

`ST-04` 摇操工位暂不加入当前开发状态，等 Panthera 摇操采集阶段再启用。

## 5. 功能规划

### 5.1 登录和用户

第一阶段：

- 个人开发账号登录。
- 服务端内存会话和 `HttpOnly` Cookie。
- 保存当前用户和当前工位；用户与工位身份相互独立。
- 用户退出登录。
- 管理员、操作员和只读角色的基础权限校验。

后续：

- 使用数据库持久化用户、审计和会话。
- 企业单点登录、LDAP/AD、企业微信或飞书身份接入。
- 增加研发人员等组织角色。
- 按工位、数据集和任务控制权限。
- 任务操作审计。

身份边界：用户账户回答“谁在操作”，工位身份回答“哪台电脑执行”。工位使用
稳定的 `stationId + Agent Token` 识别；IP 和主机名会变化，只作为心跳上报的诊断信息，
不作为工位主键。

### 5.2 工位管理

工位状态：


```text
offline       工位未连接
online        工位在线且空闲
busy          工位正在执行任务
maintenance   工位维护中
error         工位代理异常
```

工位信息包括：

- 工位 ID。
- 工位名称。
- 主机名。
- 局域网 IP。
- GPU 型号和数量。
- CPU 和内存信息。
- 工位能力。
- 当前任务。
- 最后心跳时间。
- 本地数据目录和可用空间。

工位代理每 5 秒发送一次心跳。服务端超过 15 秒未收到心跳时，将工位标记为离线或失联。

这是 Station Agent 阶段的目标行为。当前基础版已经完成工位列表、工位详情、任务占用
展示、工位注册接口和带 Token 的心跳接口；尚未运行真实 Agent，也尚未启用 15 秒超时
自动离线判定。

### 5.3 仿真采集任务

当前状态：任务创建、参数校验、工位占用、进度、停止和终态流转已经通过模拟适配器验证；
真实进程启动、日志读取和文件扫描尚未接入。

创建任务的核心参数：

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

任务流程：

```text
创建任务
  ↓
校验工位、任务、配置和 GPU
  ↓
锁定工位
  ↓
生成任务级 RoboTwin 配置
  ↓
Station Agent 启动进程
  ↓
扫描轨迹和读取日志
  ↓
登记 Episode
  ↓
采集完成或用户停止
  ↓
生成 manifest 和校验信息
  ↓
数据集进入 ready、partial 或 failed 状态
```

任务停止必须使用优雅停止流程：

```text
SIGINT
  ↓ 等待 10 秒
SIGTERM
  ↓ 再次等待
SIGKILL（最后手段）
```

停止任务不能直接删除已经采集的数据。

### 5.4 RoboTwin 任务配置

已确认 RoboTwin 采集入口：

```text
/home/sunteng/Desktop/Panthera-HT_RoboTwin/RoboTwin/collect_data.sh
```

脚本的主要参数是：

```text
task_name
task_config
gpu_id
```

目标轨迹数量 `episode_num` 位于配置文件中，而不是当前命令行参数中。因此平台不能直接将任意数量拼进 Shell 命令。

推荐实现：

1. 只允许使用平台登记过的 RoboTwin 任务和配置。
2. 读取原始 YAML 配置。
3. 为每个任务生成一份临时配置副本。
4. 修改副本中的 `episode_num`、`save_path` 等任务级字段。
5. 原始配置只读，不直接覆盖。
6. 使用任务 ID 作为临时配置和输出目录的一部分。
7. 任务结束后保留配置快照和命令 manifest，便于复现。

RoboTwin 进程必须在 RoboTwin 根目录启动，并使用指定的 Python 环境。平台不允许用户从前端输入任意解释器、脚本路径或命令。

### 5.5 轨迹和数据集管理

当前状态：数据集和 Episode 元数据模型已经存在，模拟采集完成后可以登记模拟轨迹；前端
数据资产页面已支持数据集概览、状态筛选、搜索、详情和 Episode 列表。当前已实现浏览器
选择完整数据集目录上传、`.cache` 排除、manifest、SHA-256 校验、服务端本地磁盘存储、
文件清单查询、单文件下载和完整数据集 ZIP 下载。ZIP 下载保留原目录结构，且不包含 `.cache`。
真实 RoboTwin 生成的 HDF5、`_traj_data`、`seed.txt` 自动扫描和任务结果关联仍待 Agent 接入。

数据集需要记录：

- 数据集 ID。
- 所属任务。
- 所属工位。
- RoboTwin 任务名。
- RoboTwin 配置名。
- 采集数量。
- 当前已完成数量。
- 数据集状态。
- 数据根目录。
- 存储后端。
- 创建人和创建时间。
- 文件校验状态。

Episode 需要记录：

- Episode ID。
- 顺序编号。
- HDF5 文件 URI。
- `_traj_data` 文件 URI。
- `seed.txt` URI。
- 帧数。
- 时长。
- 文件大小。
- SHA-256。
- HDF5 schema。
- 图像流和传感器通道。
- 数据质量状态。

### 5.6 SAPIEN 回放

当前状态：已完成模拟回放任务接口和状态生命周期；真实 `replay_data.py` 启动前的文件
依赖校验和 Viewer 管理尚未实现。

真实回放入口：

```text
/home/sunteng/Desktop/Panthera-HT_RoboTwin/RoboTwin/script/replay_data.py
```

回放前必须校验：

- HDF5 文件存在。
- 轨迹属于已登记数据集。
- 文件路径位于允许的数据根目录内。
- `_traj_data/episodeN.pkl` 存在。
- `seed.txt` 存在。
- HDF5 schema 正确。
- 任务配置与轨迹匹配。

回放任务至少需要：

```json
{
  "episodeId": "DS-260821-001-EP-000001",
  "stationId": "ST-02",
  "renderFrequency": 5,
  "holdViewer": true
}
```

第一阶段只做 SAPIEN 仿真回放，不执行真机动作。

## 6. 存储策略

### 6.1 已确定方案

采用：

```text
工位本地高速暂存
  ↓
采集完成后异步上传
  ↓
中心服务器保存已校验数据
  ↓
后续可迁移到 NAS、MinIO、S3 或云对象存储
```

不采用所有工位直接通过 Wi-Fi 实时写中心服务器的方案，原因是：

- Wi-Fi 带宽和延迟不稳定。
- 网络抖动可能造成文件写入失败。
- 图像和 HDF5 持续写入容易拖慢采集。
- 中心服务器故障会同时影响所有工位。
- 网络文件系统对大量小文件的性能不稳定。

### 6.2 工位本地目录

建议：

```text
/data/htstation/staging/{jobId}/
├── data/
│   ├── episode0.hdf5
│   └── episode1.hdf5
├── _traj_data/
│   ├── episode0.pkl
│   └── episode1.pkl
├── seed.txt
├── task-config.yaml
├── manifest.json
└── logs/
```

### 6.3 中心服务器目录

建议：

```text
/data/htstation/datasets/{datasetId}/
├── dataset.json
├── manifest.json
├── episodes/
│   ├── {episodeId}/
│   │   ├── episode.hdf5
│   │   ├── trajectory.pkl
│   │   ├── seed.txt
│   │   └── manifest.json
└── logs/
```

平台配置中使用环境变量指定数据根目录：

```text
HTSTATION_DATA_ROOT=/data/htstation
```

开发初期如果没有独立数据盘，可以暂时使用仓库根目录下的：

```text
/home/sunteng/Desktop/HTStation/HTStationData
```

其中 `state.json` 保存平台元数据，上传文件、数据集和归档也统一放在该数据根目录下。如果后续挂载独立数据盘，只需将 `HTSTATION_DATA_ROOT` 指向挂载点。

### 6.4 文件上传流程

```text
local_only
  ↓
uploading
  ↓
uploaded
  ↓
verifying
  ↓
available
```

异常状态：

```text
upload_failed
corrupted
partial
```

上传规则：

- 使用临时后缀，例如 `.partial`。
- 上传完成后再原子重命名。
- 使用 SHA-256 校验文件完整性。
- 支持断点续传。
- 上传失败不能破坏本地源文件。
- 中心服务器校验成功后再将 Episode 标记为 `available`。
- 默认保留工位本地副本 3～7 天。
- 第一阶段不自动删除原始数据。

### 6.5 存储抽象

后续统一抽象为：

```text
StorageProvider
├── LocalStorage
├── SmbStorage
├── MinioStorage
└── S3Storage
```

业务层只处理：

- 上传。
- 下载。
- 校验。
- 删除。
- 文件存在性检查。
- 文件 URI。

业务层不直接依赖具体的本地路径或云厂商 SDK。

## 7. 系统资源接口

基础版本已经实现，后续继续增加工位级资源上报和历史趋势。

已实现接口：

```text
GET /api/v1/system/storage
GET /api/v1/system/resources
```

磁盘接口示例：

```json
{
  "rootPath": "/data/htstation",
  "totalBytes": 5497558138880,
  "usedBytes": 3113851289,
  "usedPercent": 0.0566,
  "freeBytes": 4398046511104,
  "filesystemUsedBytes": 1099511627776,
  "filesystemUsedPercent": 20,
  "warning": false,
  "critical": false
}
```

`usedBytes` 和 `usedPercent` 只表示 `HTSTATION_DATA_ROOT` 中由 HTStation 管理的文件；`filesystemUsedBytes` 和 `filesystemUsedPercent` 表示整个磁盘分区的占用。页面展示前者，磁盘告警和任务阻止规则使用后者。

基础资源信息包括：

- CPU 使用率。
- 内存总量、已用和剩余。
- GPU 数量。
- GPU 利用率。
- GPU 显存使用率。
- 采集进程数量。
- 回放进程数量。
- 数据根目录磁盘使用量。

当前磁盘策略：

```text
< 80%      正常
80%～90%   警告
> 90%      高风险
> 95%      禁止创建新采集任务
```

系统资源读取失败时，接口返回 `null` 或空数组，不能把失败值当成 0。GPU 查询失败时不会阻塞磁盘、CPU 和内存接口。

## 8. API 规划

### 8.1 系统

```text
GET /api/v1/health
GET /api/v1/system/storage
GET /api/v1/system/resources
```

### 8.2 工位

| 状态 | 方法 | 路径 | 用途 |
| --- | --- | --- | --- |
| 已实现 | `GET` | `/api/v1/stations` | 查询工位列表、状态、能力和当前任务 |
| 规划 | `GET` | `/api/v1/stations/:stationId` | 查询单个工位详情 |
| 已实现 | `POST` | `/api/v1/stations/register` | 管理员注册工位并签发 Agent Token |
| 已实现 | `POST` | `/api/v1/stations/:stationId/heartbeat` | 工位 Agent 上报状态和资源 |

### 8.3 身份

```text
POST /api/v1/auth/login
GET  /api/v1/auth/me
POST /api/v1/auth/logout
```

当前开发账号：`operator / htstation`、`admin / htstation-admin`、
`viewer / htstation-viewer`。登录成功后使用 `HttpOnly` Cookie 维持会话，浏览器端
只保存当前用户和当前工位的界面选择，不把密码保存到前端。

### 8.4 任务

```text
GET  /api/v1/catalog/robotwin
GET  /api/v1/jobs
POST /api/v1/jobs
GET  /api/v1/jobs/:jobId
POST /api/v1/jobs/:jobId/stop
POST /api/v1/jobs/:jobId/events
GET  /api/v1/jobs/:jobId/logs
```

### 8.5 数据集和轨迹

```text
GET  /api/v1/datasets
GET  /api/v1/datasets/:datasetId
GET  /api/v1/datasets/:datasetId/episodes
GET  /api/v1/episodes/:episodeId
POST /api/v1/datasets/:datasetId/import
```

### 8.6 文件

```text
GET  /api/v1/episodes/:episodeId/files
POST /api/v1/episodes/:episodeId/upload
GET  /api/v1/artifacts/:artifactId/download
```

### 8.7 回放

```text
POST /api/v1/replays
GET  /api/v1/replays/:jobId
POST /api/v1/replays/:jobId/stop
```

统一错误格式：

```json
{
  "error": {
    "code": "STATION_OCCUPIED",
    "message": "工位 ST-01 正在执行任务 COL-...",
    "details": {
      "activeJobId": "COL-..."
    }
  }
}
```

## 9. Station Agent 设计

每台工位电脑运行一个 Station Agent。Agent 不负责页面，只负责本机资源和进程。

当前阶段只完成了服务端注册接口、Agent Token 模型和心跳接口，尚未创建独立 Agent
进程；下列职责属于后续接入真实工位时的实现目标。

### 9.1 Agent 职责

- 启动时向服务器注册。
- 每 5 秒发送心跳。
- 上报主机、GPU、磁盘和能力。
- 接收服务端分配的任务。
- 生成任务运行目录。
- 启动 RoboTwin 或 SAPIEN。
- 监控 PID、退出码和日志。
- 扫描本地 Episode。
- 上报任务事件。
- 上传数据文件。
- 接收停止、重试和重新上传指令。

### 9.2 Agent 安全边界

- 不接受任意 Shell 字符串。
- 只接受已经登记的 adapter 类型。
- 只允许访问配置过的数据根目录。
- 任务命令由 adapter 根据结构化参数生成。
- 记录完整的 command manifest，但不允许前端修改完整命令。
- 真实机械臂相关动作未来必须增加本地安全确认。

### 9.3 Agent 断线行为

如果服务器短暂断线：

- 当前 RoboTwin 任务默认继续运行。
- Agent 本地继续记录数据和日志。
- Agent 缓存任务事件。
- 网络恢复后补发事件和 manifest。

如果 Agent 进程退出：

- 服务端在心跳超时后标记工位失联。
- 正在运行的任务标记为 `unknown` 或 `agent_lost`。
- 恢复后由 Agent 上报实际进程和文件状态。

## 10. 数据一致性和故障处理

### 10.1 服务端重启

- 正在运行的服务端任务不能直接假设仍然存在。
- 启动时扫描任务状态。
- 没有 Agent 确认的活动任务标记为中断。
- 已生成文件的数据集保留为 `partial`。

### 10.2 工位断电

- 中心服务器保留最后一次心跳。
- 任务标记为 `agent_lost`。
- 工位重新上线后扫描本地任务目录。
- 用户选择恢复登记或放弃任务。

### 10.3 文件不完整

- 文件后缀为 `.partial` 时不进入可回放列表。
- manifest 中记录文件大小和 SHA-256。
- 校验失败时标记为 `corrupted`。
- 文件校验失败不能自动覆盖原始文件。

## 11. 开发阶段

### 当前执行顺序

为了先稳定平台地基，当前不提前接入真实 RoboTwin 或 Station Agent，按以下顺序推进：

1. 数据资产基础页面：数据集、Episode、文件状态和元数据详情。
2. 采集中心基础流程：任务配置、进度、停止、异常和跨用户同步。
3. 轨迹回放基础页面：轨迹选择、模拟回放任务和状态展示。
4. Station Agent：工位注册、心跳、资源上报和任务生命周期。
5. 真实 RoboTwin/SAPIEN 适配器：只替换执行层，不改变上层数据协议。
6. Panthera 摇操采集、真实文件上传和云端存储。

### M0：接口和方案冻结（基础版已完成）

当前阶段：

- 定义服务端、前端和适配器边界。
- 定义任务状态机。
- 定义数据集、Episode 和 Artifact 模型。
- 完成模拟适配器。
- 完成基础 API 和契约测试。
- 完成个人账户、基础角色和服务端会话。
- 完成工位 ID、Agent Token 和心跳接口设计。
- 完成工位管理页面的第一版。
- 固化本文档。

### M1：服务器资源监控（基础版已完成）

- [x] 实现服务器磁盘总量、已用、剩余和占用率。
- [x] 实现 CPU、内存和 GPU 查询。
- [x] 接入首页资源卡片。
- [x] 工位管理页面展示工位基础资源和最近心跳。
- [x] 配置 `HTSTATION_DATA_ROOT`。
- [ ] 增加磁盘告警和禁止创建任务规则。
- [ ] 增加工位级资源上报和历史趋势。

### M2：Station Agent（接口已预留，尚未开始实现进程）

- [x] 工位注册 API。
- [x] 带 Agent Token 的心跳 API。
- [ ] 独立 Agent 进程。
- [ ] 资源上报客户端。
- [ ] 任务领取。
- [ ] 进程生命周期管理。
- [ ] 日志和事件上报。

### M3：接通真实 RoboTwin 采集

- 校验真实环境和 Python 解释器。
- 生成任务级临时配置。
- 设置 `episode_num` 和 `save_path`。
- 启动 `collect_data.sh` 或等效 Python 入口。
- 扫描 HDF5 和 `_traj_data`。
- 处理正常完成、用户停止和异常退出。

### M4：数据上传和管理

- [x] 本地暂存目录和服务端正式数据目录。
- [x] manifest。
- [x] SHA-256 校验。
- [x] 浏览器选择完整数据集目录并逐文件上传。
- [x] 服务端文件清单查询。
- [x] 单文件下载接口。
- [x] 完整数据集 ZIP 下载，保留目录结构并排除 `.cache`。
- [x] 数据集页面展示采集人、采集工位、任务、场景、轨迹数量、大小和存储后端。
- [ ] 异步上传。
- [ ] 断点续传和失败重试。
- [ ] Station Agent 自动扫描和上传真实采集结果。
- [ ] 真实采集结果关联到任务、Episode 和数据集。
- [ ] 数据集详情页的高级文件操作和校验状态管理。

### M5：SAPIEN 回放

- 选择 Episode。
- 选择执行工位。
- 校验回放依赖文件。
- 启动 `replay_data.py`。
- Viewer 状态。
- 停止和异常处理。

### M6：多工位稳定运行

- 多用户并发。
- 任务锁和租约。
- 服务端重启恢复。
- Agent 断线重连。
- 日志查询。
- 权限基础版本（已完成第一版角色校验，仍需补充组织级权限）。

### M7：云端和大容量存储

- PostgreSQL。
- MinIO/S3。
- 分片上传。
- 断点续传。
- 云端备份。
- 数据生命周期和归档。

### M8：Panthera 扩展

- Panthera 摇操采集 adapter。
- Panthera 数据记录脚本管理。
- 摇操数据格式登记。
- 真机回放安全确认。
- 真机回放前置检查和急停策略。

## 12. 测试计划

当前已验证：

- `npm run check` 通过。
- `npm test` 通过，覆盖登录、角色、工位凭证、任务占用、轨迹生成、回放和系统资源读取。
- HTTP 冒烟验证通过：未登录返回 401，正确登录返回 200，`viewer` 写操作返回 403。
- 浏览器验证通过：登录、工位选择、工位管理导航、工位详情切换和会话恢复。
- 浏览器控制台无 HTStation 应用错误。

### 单元测试

- 状态转换是否合法。
- 同一工位占用冲突。
- 任务参数校验。
- 数据集状态转换。
- 文件 manifest 校验。
- 磁盘阈值判断。

### 集成测试

- 创建任务后 Agent 是否收到任务。
- Agent 启动和停止进程。
- 进程退出后服务端状态是否正确。
- 轨迹扫描是否登记 Episode。
- 上传失败后是否可以重试。
- SAPIEN 回放依赖缺失时是否阻止启动。

### 多客户端测试

- 本机普通窗口和无痕窗口同时访问。
- 两个用户竞争同一工位。
- 一个用户停止任务，另一个用户是否同步。
- 服务端重启后页面是否恢复。
- 多个工位并行采集。

### 压力和故障测试

- Wi-Fi 短暂断开。
- 工位电脑断电。
- 服务端重启。
- GPU 不可用。
- 磁盘空间不足。
- HDF5 文件损坏。
- RoboTwin 进程异常退出。

## 13. 当前阶段验收标准

当前基础版已达到：

- 本机可以启动 HTStation 服务。
- 本机浏览器可以使用个人账户登录。
- 用户可以选择当前工位并进入工位管理页面。
- 工位列表可以展示状态、任务、资源和最近心跳信息。
- 一个工位执行模拟任务时不能被重复占用。
- 服务器数据目录使用量可以真实显示。
- 基础 API、角色校验和工位 Agent Token 接口已经具备。

后续第一阶段完整验收标准：

- 本机可以启动 HTStation 服务。
- 本机浏览器可以作为普通用户访问。
- 其他工位可以通过局域网 IP 访问。
- 两个浏览器可以看到同一个任务状态。
- 一个工位执行任务时不能被重复占用。
- 任务停止后所有客户端最终看到一致状态。
- 服务器磁盘剩余空间可以真实显示。
- RoboTwin 任务参数可以通过结构化 API 传递给 Agent。
- 采集完成后 Episode、文件大小和校验值可以登记。
- SAPIEN 回放前可以检查依赖文件。
- 不允许通过页面执行任意 Shell 命令。

其中真实 RoboTwin 启动、Episode 文件扫描、文件校验、跨机器 Agent 通信和 SAPIEN
真实回放尚未完成，不能将当前模拟适配器验证结果视为真实采集验收结果。

## 14. 主要风险和决策

### 存储风险

服务器硬盘容量不足时，不能将所有工位原始数据无限集中保存。必须实现：

- 磁盘监控。
- 任务创建前空间检查。
- 本地暂存配额。
- 上传失败重试。
- 明确的保留和清理策略。

### Wi-Fi 风险

Wi-Fi 适合控制消息和异步上传，不适合在高频采集过程中作为实时数据总线。重要采集环境最好使用有线网络，至少保证服务器和主要工位之间的稳定连接。

### 单点故障风险

开发前期一台电脑作为服务器是可行的，但它同时承担：

- 平台服务。
- 元数据存储。
- 中心数据存储。
- 可能的 RoboTwin 工位。

因此它是单点故障。重要数据必须有外部备份，后续迁移到独立服务器或 NAS。

### RoboTwin 配置风险

采集目标数量位于配置文件中，真实接入时不能简单依赖当前网页参数，必须使用任务级配置副本并保存配置快照。

### 路径兼容风险

工位本地路径不同，不能把绝对路径作为跨机器协议。协议必须使用：

- `datasetId`。
- `episodeId`。
- `artifactId`。
- 存储后端类型。
- 可访问 URI。
