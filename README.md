# HTStation · 具身数据采集、质检与真机评测闭环平台

HTStation 是面向机械臂数据采集与 VLA 模型评测团队的轻量全栈平台，打通 **多源数据采集 → 入库客观质检与 LeRobot v2.1 清洗导出 → 外部训练模型血缘与权重审计 → FluxVLA 真机执行舱、多模态归因复盘与 DAgger 数据回流** 的完整工程飞轮。

<p align="center">
  <img src="assets/homepage.png" alt="HTStation 工位与总览" width="960" />
</p>

## 核心能力闭环

<p align="center">
  <img src="docs/htstation-v2-architecture-flow.svg" alt="HTStation v2 数据与评测闭环架构" width="960" />
</p>

- **工位总览与多源数据采集**：统一管理多角色工位（仿真 / 真机采集 / 真机评测 / DAgger 协同）、RoboTwin 仿真采集、Panthera LeRobot 单臂手动示教与主从摇操采集，以及基于 `Panthera-HT_description_V1.1.0` 的 3D URDF + 多视角视频同步轨迹回放。
- **Track A · 入库质检与 LeRobot v2.1 清洗导出**：
  - 针对仿真 HDF5 与真机 LeRobot v3 / v2.1 数据集输出 100% 客观可验证的 L1–L3 质检报告：结构与时间戳对齐、URDF 关节物理限位与 `[q01, q99]` 分位覆盖、夹爪实测行程与开合幅值、Action-Chunk 有效锚点比例、真机帧率抖动、主从跟踪偏差与跨集 `norm_stats` 分布对比（不做主观抓取语义猜测）。
  - 自动生成 **Contact Sheet 关键帧巡检墙**；支持在页面标记排除异常轨迹后，一键清洗并重算 `meta/stats.json`、导出标准 **LeRobot v2.1** 训练数据集（内置语言指令字段与 Episode 索引连续性校验）。
- **Track B · 外部模型资产血缘与权重审计**：
  - 平台不托管重型训练集群，专注登记外部训练产出的 FluxVLA、OpenPI（JAX Orbax）、LeRobot ACT / Diffusion 等模型权重及训练数据集血缘。
  - 支持本地或远端训练机流式执行权重体检：张量数值健康（`NaN` / `Inf` / `dtype` / SHA-256）、相对于基座权重的模块级 **Weight Diff**（支持 BF16 Safetensors / PyTorch / Orbax）、**SigLIP / Vision Backbone 冻结门控**核验及 `norm_stats` 一致性核对。
- **Track C & Phase 2 · FluxVLA 三步真机执行舱、归因复盘与 DAgger 回流**：
  - **三步真机执行舱**：`STEP 0` 基于磁盘 YAML Profile（SSOT）完成工位硬件就绪校验与 D435i/D405 双相机等效曝光同步 → `STEP 1` 启动或自动复用本机 IPC / 远端 TCP ZMQ 推理服务 → `STEP 2` 多轮 Rollout / DAgger 协同执行（实时双路画面、7 轴实测/目标曲线与紧急保持），结束后可一键连同 YAML `effectiveConfig`（含 SHA-256 快照）沉淀至复盘工作台。
  - **全宽评测复盘工作台**：提供客观执行结果与人工接管步数统计、`parameters.json` / 指令多维切片对比、**6 帧时间点对比墙**（支持在线无刷新判定成败与归因标注）、**单条多模态同步回放器**（双路相机 HTTP Range 206 视频流 + 7 轴高分屏 Canvas 曲线 + DAgger `HUMAN` 接管色带 + 逐帧遥测读数）、**实测轨迹 vs 训练集 `q01–q99` 分布包络对比**（支持整批聚合与单条 Rollout 叠加），以及 DAgger 纠偏目录一键回流入库。
  - 所有本地分析子进程任务（`dataset.qc`、`model.audit`、`eval.analysis`）均支持在运行中随时取消终止。

详细的 FluxVLA 部署、同机 Agent 中转与评测复盘 HTTP 接口说明见 [`docs/api.md`](docs/api.md)。

---

## 仓库目录结构

```text
HTStation/
├── apps/
│   ├── api/            # 中心 HTTP/WebSocket 服务、鉴权、存储、质检/审计/评测/分布对比与 FluxVLA Serving 管理
│   ├── web/            # 原生 ESM 浏览器控制台（无需前端打包编译）
│   └── station-agent/  # 工位侧 Agent、硬件探测、RoboTwin/LeRobot/FluxVLA Runner 及 Python 质检/转换/审计/评测脚本
├── packages/
│   ├── contracts/      # 前后端共享领域契约与 YAML 覆盖参数校验
│   └── fluxvla/        # FluxVLA 进程编排与端点工具
├── scripts/            # 本地服务与 Agent 联合编排、管理员初始化、备份恢复与日常维护脚本
├── deploy/systemd/     # Ubuntu/Debian 内网 systemd 与 PostgreSQL 部署模板
├── docs/               # API 文档与架构流程图
└── tests/              # Node 内置自动化测试集（node:test）
```

---

## 快速开始

HTStation 由一个中心服务和若干工位侧 Station Agent 组成：中心服务提供网页、账户、任务、数据资产与模型评测管理；Station Agent 运行在实际执行任务的工位电脑上，负责连接机械臂、相机、RoboTwin、LeRobot 或 FluxVLA Runner。

### 运行环境

- **Node.js 18+** 和 npm（项目采用原生 ESM，无需前端编译步骤）。
- 仅运行中心服务浏览既有数据时，不需要机械臂 SDK 或仿真环境。
- 运行 Track A 数据集质检、HDF5 / LeRobot v3 → **LeRobot v2.1** 清洗转换、Track B 权重审计与 Track C Rollout 解析脚本时，需要 Python 3.10+ 环境（建议安装 `numpy`、`h5py`、`pyarrow`、`opencv-python` 或 `av`、`safetensors`）。
- 运行 RoboTwin 仿真采集时，需要 RoboTwin 根目录和对应 Python 环境。
- 运行 Panthera 真机 LeRobot 采集时，需要 `Panthera-HT_lerobot`、`Panthera-HT_SDK`、RealSense 驱动和对应 Python 环境。
- 运行 FluxVLA 真机推理与 DAgger 执行舱时，需要 `Panthera-HT_FluxVLA` 仓库及对应推理/控制 Python 环境。

推荐外部运行时目录布局（目录名可按需调整，在 `.env` 中指向实际路径即可）：

```text
/opt/htstation/
├── HTStation/
├── Panthera-HT_RoboTwin/             # 仿真采集可选：从仓库克隆
│   └── RoboTwin/                     # HTSTATION_ROBOTWIN_ROOT 指向这里
├── Panthera-HT_lerobot/              # 真机采集 / LeRobot 转换环境
│   ├── lerobot/
│   └── Panthera-HT_robot_lerobot/
├── Panthera-HT/                      # 真机可选：Panthera SDK
│   └── Panthera-HT_SDK/
└── Panthera-HT_FluxVLA/              # 真机推理与 DAgger 执行舱可选
```

安装依赖并初始化配置：

```bash
cd /opt/htstation/HTStation
npm install
cp .env.example .env
```

服务器和每台工位电脑应分别维护各自的 `.env`，不要直接复制后不修改。可从 [`.env.example`](.env.example) 开始配置。

### 外部运行时获取

1. **RoboTwin 仿真环境**（仿真工位按需配置）：

```bash
cd /opt/htstation
git clone https://github.com/HighTorque-Robotics/Panthera-HT_RoboTwin.git
test -f Panthera-HT_RoboTwin/RoboTwin/collect_data.sh
```

RoboTwin 的 CUDA、SAPIEN、CuRobo、任务资产和 Python 环境安装步骤以该仓库的 [安装说明](https://github.com/HighTorque-Robotics/Panthera-HT_RoboTwin/blob/main/README.md) 为准。

2. **LeRobot 与数据质检 / v2.1 转换环境**（独立 Python 环境，不要与 RoboTwin 混用）：

```bash
cd /opt/htstation
tar -xzf Panthera-HT_lerobot-clean.tar.gz
conda create -n panthera-lerobot python=3.12 -y
conda activate panthera-lerobot
cd /opt/htstation/Panthera-HT_lerobot
python -m pip install -e lerobot
python -m pip install -e Panthera-HT_robot_lerobot
python -m pip install h5py pyarrow opencv-python safetensors
```

若使用真机采集或执行舱，还需准备 `Panthera-HT/Panthera-HT_SDK` 并安装 RealSense 驱动（完整说明见 [`Panthera-HT_lerobot` README](https://github.com/HighTorque-Robotics/Panthera-HT_lerobot)）。

### 设备角色与启动方式

**中心服务器设备**只运行 HTStation API（默认监听 `http://127.0.0.1:4173`，不启动工位 Agent，也不占用 `4174`）：

```bash
./start.sh
# 或
npm run start:server
```

**工位设备**运行 Station Agent，并连接中心服务器的局域网地址（本机只读状态接口位于 `http://127.0.0.1:4174/status`）：

```bash
HTSTATION_AGENT_SERVER_URL=http://服务器局域网IP:4173 ./start-agent.sh
# 或
npm run start:agent
```

### 本地开发与测试

同机联调中心服务与 Station Agent 时可执行 `npm run start:all`。所有脚本均读取根目录 `.env`，命令行显式传入的环境变量优先：

```bash
npm install
npm run dev        # 仅启动中心服务（默认 http://127.0.0.1:4173）
npm run start:all  # 同时启动中心服务与本机 Station Agent
npm run check      # 全仓 ESM 与脚本语法检查
npm test           # 运行 tests/*.test.mjs 自动化测试集
```

默认运行时数据目录为仓库根目录下的 `HTStationData/`（含状态文件、上传分片、数据集、质检/审计/评测产物与抽帧缩略图），也可通过 `HTSTATION_DATA_ROOT` 与 `HTSTATION_STATE_FILE` 指定持久化磁盘路径；该目录不提交 Git。

---

## 远端训练机与 `deployPC` CLI 直推上报

当模型训练服务器或真机部署主机（`deployPC`）与中心平台分机部署时，无需手工拷贝大型权重或原始视频，可直接在目标机器运行内置脚本计算客观指标与轻量关键帧，一键推送至平台（在中心 `.env` 配置 `HTSTATION_REPORTER_TOKEN` 后可通过 `--token` 走仅写受限凭证）：

```bash
# 1. Track A：在数据机执行离线质检并推送报告 + Contact Sheet
python apps/station-agent/src/dataset_qc.py /path/to/dataset \
  --dataset-id DS-XXXXXX \
  --push-url http://服务器局域网IP:4173 \
  --token "$HTSTATION_REPORTER_TOKEN"

# 2. Track B：在训练机流式审计 Checkpoint（含 Weight Diff / SigLIP 冻结核验）并推送
python apps/station-agent/src/model_audit.py /path/to/checkpoint \
  --model-id MDL-XXXXXX \
  --base-checkpoint /path/to/base_model \
  --expect-frozen siglip \
  --push-url http://服务器局域网IP:4173 \
  --token "$HTSTATION_REPORTER_TOKEN"

# 3. Track C：在 deployPC 解析 FluxVLA deploy/runs/<batch> 并推送切片 + 6 帧对比墙
python apps/station-agent/src/rollout_analyze.py /path/to/deploy/runs/pi05-fruit-dagger \
  --model-id MDL-XXXXXX \
  --station-id ST-04 \
  --push-url http://服务器局域网IP:4173 \
  --token "$HTSTATION_REPORTER_TOKEN"
```

（各工作台内均内置带当前模型 ID 与服务地址的一键命令复制面板。）

---

## 账号、鉴权与数据库

开发环境默认初始化三个本地测试账号：

- `admin / htstation-admin`：管理员，可审核注册申请、管理工位、数据、模型与系统治理。
- `operator / htstation`：操作员，账号不绑定固定工位；在运行 Station Agent 的工位电脑登录并完成会话挑战匹配后即可操作该工位硬件任务。
- `viewer / htstation-viewer`：只读查看者，可浏览数据质检报告、模型审计、评测复盘与多模态同步回放。

正式环境应配置 PostgreSQL、关闭示例账号（生产模式会自动拦截默认示例账号），并通过 `npm run bootstrap:admin` 初始化管理员。

未配置 `DATABASE_URL` 时默认使用 `JsonStore`；配置后自动启用 PostgreSQL：

```bash
DATABASE_URL=postgresql://htstation:password@127.0.0.1:5432/htstation \
HTSTATION_DATA_ROOT=/srv/htstation-data npm run dev
```

---

## `.env` 关键配置

### 中心服务器设备

```dotenv
HTSTATION_PORT=4173
HTSTATION_EXECUTION_MODE=agent
HTSTATION_DATA_ROOT=/srv/htstation-data
# 中心服务器独立部署（无同机 Agent）时可关闭同机代理
HTSTATION_COLOCATED_AGENT=false

# 可选：正式环境 PostgreSQL 与远端 CLI 仅写上报 Token
# DATABASE_URL=postgresql://htstation:密码@127.0.0.1:5432/htstation
# HTSTATION_REPORTER_TOKEN=请替换为随机高强度密钥

# 服务器执行本地质检、LeRobot v2.1 清洗转换、权重审计或评测解析时使用的 Python
HTSTATION_LEROBOT_ROOT=/opt/Panthera-HT_lerobot
HTSTATION_LEROBOT_PYTHON=/opt/venvs/panthera-lerobot/bin/python
HTSTATION_ROBOTWIN_PYTHON=/opt/venvs/robotwin/bin/python
```

### 工位设备（仿真 / 真机采集 / FluxVLA 执行舱）

```dotenv
HTSTATION_AGENT_SERVER_URL=http://192.168.1.100:4173
HTSTATION_AGENT_ENABLE_JOB_POLLING=true
HTSTATION_AGENT_DATA_ROOT=/srv/htstation-agent-staging

# RoboTwin 仿真工位
HTSTATION_AGENT_RUNNER=robotwin
HTSTATION_ROBOTWIN_ROOT=/opt/Panthera-HT_RoboTwin/RoboTwin
HTSTATION_ROBOTWIN_PYTHON=/opt/venvs/robotwin/bin/python

# Panthera 真机 LeRobot 采集与硬件探测
HTSTATION_LEROBOT_ROOT=/opt/Panthera-HT_lerobot
HTSTATION_LEROBOT_PYTHON=/opt/venvs/panthera-lerobot/bin/python
HTSTATION_PANTHERA_ROOT=/opt/Panthera-HT
HTSTATION_AGENT_HARDWARE_PROBE=true

# FluxVLA 三步真机执行舱（按本机 IPC 或远端 GPU TCP 拓扑启用）
HTSTATION_FLUXVLA_ROOT=/opt/Panthera-HT_FluxVLA
HTSTATION_FLUXVLA_PYTHON=/opt/conda/envs/fluxvla/bin/python
HTSTATION_PANTHERA_PYTHON=/opt/conda/envs/panthera/bin/python
HTSTATION_FLUXVLA_SERVE_MODE=local_ipc
# 若推理服务部署在独立 GPU 主机：
# HTSTATION_FLUXVLA_SERVE_MODE=remote_tcp
# HTSTATION_FLUXVLA_TCP_ENDPOINT=tcp://192.168.1.108:15550
```

若 `Panthera-HT_SDK` 目录布局非默认结构，可显式指定 `PANTHERA_SDK_SCRIPTS`、`HTSTATION_PANTHERA_FOLLOWER_CONFIG` 与 `HTSTATION_PANTHERA_LEADER_CONFIG`。

---

## 标准闭环工作流

1. **启动与绑定**：中心服务器运行 `./start.sh`，工位运行 `./start-agent.sh`；操作员在工位浏览器登录平台，自动完成工位硬件指纹匹配与会话绑定（使用 VS Code SSH 端口转发时，仅需转发 `4173` 端口即可通过同源代理完成绑定与实时画面预览）。
2. **多源采集**：在「数据采集」创建 RoboTwin 仿真采集、LeRobot 单臂手动示教或主从摇操任务（快捷键：`Space/Enter` 开始本条、`→/N` 结束保存、`←/R` 作废重采、`Esc/Q` 结束任务）。
3. **入库质检与 v2.1 导出**：在「数据资产与质检」运行 L1–L3 质检并通过 Contact Sheet 巡检异常帧，勾选排除问题轨迹后点击「清洗并导出 v2.1」产出干净训练集。
4. **模型登记与权重审计**：外部训练完成后，在「模型与审计」登记 Checkpoint（支持本地目录浏览自动识别框架与步数），运行权重审计核验无 `NaN/Inf`、Weight Diff 正常且冻结层符合预期。
5. **真机执行舱与归因复盘**：从模型详情一键跳入「评测与 DAgger → 推理与真机执行舱」完成多轮 Rollout / DAgger 实测并一键归档（或由 `deployPC` 推送目录），在复盘工作台结合 **6 帧对比墙**、**单条多模态同步回放** 与 **训练集 `q01–q99` 分布包络对比** 定位薄弱切片，并将 DAgger 纠偏数据登记回流至「数据资产与质检」，开启下一轮迭代。

---

## Ubuntu/Debian 小规模内网部署（推荐）

小规模内网推荐使用本机 PostgreSQL + `systemd` 托管 HTStation API，并将数据目录与备份目录挂载在持久化磁盘上：

```text
PostgreSQL（systemd）
HTStation API（systemd）
/srv/htstation-data      # 正式数据、质检/审计/评测产物、上传暂存与回收站
/srv/htstation-backups   # 独立磁盘或 NAS 挂载点
```

详细安装、定时清理、一致性扫描、数据备份、PostgreSQL 备份、升级和恢复步骤见 [`deploy/systemd/README.md`](deploy/systemd/README.md)。若后续需要多实例横向扩展或云端对象存储，可在 `.env` 中将 `HTSTATION_STORAGE_BACKEND` 切换为 `s3`（MinIO / S3 兼容服务）。
