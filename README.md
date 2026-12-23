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

### 运行环境与依赖矩阵

HTStation 主体使用 **Node.js 18+** 原生 ESM（无需前端编译步骤）。不同业务模块依赖各自独立的 Python 环境与外部仓库，**强烈建议按功能隔离虚拟环境，不要把 RoboTwin、LeRobot、FluxVLA 装进同一个 conda 环境**：

| 功能模块 | 必需外部仓库 | 对应 Python 变量 | 核心依赖说明 |
| :--- | :--- | :--- | :--- |
| **核心平台（Web / API / 3D 回放）** | 无（URDF 已内置） | 无需 Python | Node.js 18+、`npm install` |
| **Track A/B/C 质检、v2.1 转换、权重审计、评测复盘** | 无（脚本内置） | `HTSTATION_ANALYSIS_PYTHON`（回退至 `LEROBOT`/`ROBOTWIN`） | `pip install -r requirements-analysis.txt`（`numpy`/`h5py`/`pyarrow`/`Pillow`/`opencv-python-headless`/`safetensors`/`PyYAML`） |
| **RoboTwin 仿真采集** | [`Panthera-HT_RoboTwin`](https://github.com/HighTorque-Robotics/Panthera-HT_RoboTwin) | `HTSTATION_ROBOTWIN_PYTHON` | CUDA、SAPIEN、CuRobo、任务资产（按 RoboTwin 仓库文档安装） |
| **FluxVLA 三步真机执行舱** | [`Panthera-HT_FluxVLA`](https://github.com/cuber726579/Panthera-HT_FluxVLA) + `Panthera-HT_SDK` | `HTSTATION_FLUXVLA_PYTHON`（推理 `serve`）<br>`HTSTATION_PANTHERA_PYTHON`（机械臂 `run`） | `pyzmq`、`PyYAML`、模型推理依赖（Serve 侧）+ `Panthera-HT_SDK`、`pyrealsense2`（工位机械臂侧） |
| **LeRobot 真机示教 / 主从摇操** | [`Panthera-HT_lerobot`](https://github.com/HighTorque-Robotics/Panthera-HT_lerobot) + `Panthera-HT_SDK` | `HTSTATION_LEROBOT_PYTHON` | `lerobot`、`Panthera-HT_robot_lerobot`、`pyrealsense2`、CAN 驱动 |

> **关键约定**：
> - `HTSTATION_ROBOTWIN_ROOT` 必须指向包含 `collect_data.sh` 的内层 `RoboTwin/` 目录（不是外层 `Panthera-HT_RoboTwin/`）。
> - `HTSTATION_FLUXVLA_ROOT` 必须指向包含 `deploy/panthera/` 与 `deploy/configs/` 的仓库根目录。
> - `HTSTATION_PANTHERA_ROOT` 指向包含 `Panthera-HT_SDK/` 的父目录（或直接指向 `Panthera-HT_SDK/`）；`Panthera-HT_FluxVLA` 的 YAML 默认通过 `${ROOT}/../Panthera-HT_SDK` 查找 `Follower.yaml` / `Leader.yaml`。
> - 端口同时支持 `PORT` 与 `HTSTATION_PORT`（默认 `4173`，命令行环境变量优先于 `.env`）。

推荐统一放在同一父目录下（目录名可按需调整，在 `.env` 中指向实际绝对路径即可）：

```text
/opt/htstation/
├── HTStation/                        # 本仓库
│   └── .venv-analysis/               # 轻量分析环境（requirements-analysis.txt）
├── Panthera-HT_RoboTwin/             # 仿真采集仓库
│   └── RoboTwin/                     # HTSTATION_ROBOTWIN_ROOT 指向这一层
├── Panthera-HT_FluxVLA/              # FluxVLA 推理与三步执行舱仓库（HTSTATION_FLUXVLA_ROOT）
│   └── deploy/
│       ├── panthera/
│       └── configs/                  # 部署 YAML Profile (SSOT)
├── Panthera-HT_lerobot/              # 真机 LeRobot 采集仓库（HTSTATION_LEROBOT_ROOT）
│   ├── lerobot/
│   └── Panthera-HT_robot_lerobot/
└── Panthera-HT/                      # 真机 SDK 父目录（HTSTATION_PANTHERA_ROOT）
    └── Panthera-HT_SDK/
        └── panthera_python/
            ├── scripts/
            └── robot_param/          # Follower.yaml / Leader.yaml
```

安装依赖、自动探测生成 `.env` 并执行全功能环境自检：

```bash
cd /opt/htstation/HTStation
npm install

# 1. 创建独立轻量分析环境（覆盖 Track A 质检 & LeRobot v2.1 转换、Track B 权重审计、Track C 评测解析）
python3 -m venv .venv-analysis
.venv-analysis/bin/pip install -r requirements-analysis.txt

# 2. 自动探测本机 RoboTwin / LeRobot / Panthera SDK / FluxVLA 与 conda 环境并生成 .env（已有 .env 会自动备份为 .env.bak）
npm run setup:env -- --write
# 如仅作中心服务器或普通工位，可指定角色：
# npm run setup:env -- --role server --write
# npm run setup:env -- --role station --server-url http://服务器局域网IP:4173 --write

# 3. 运行全功能环境体检，逐项核对各模块就绪状态与缺失依赖
npm run doctor
```

服务器和每台工位电脑应分别维护各自的 `.env`，不要直接复制后不修改。也可直接参考 [`.env.example`](.env.example) 手工微调。

### 外部运行时获取

HTStation 自身不打包重型仿真器与真机推理引擎，按需在同级目录拉取以下配套仓库（随后运行 `npm run setup:env -- --write` 即可自动识别路径）：

1. **`Panthera-HT_RoboTwin`（仿真数据采集）**：

```bash
cd /opt/htstation
git clone https://github.com/HighTorque-Robotics/Panthera-HT_RoboTwin.git
test -f Panthera-HT_RoboTwin/RoboTwin/collect_data.sh
```

RoboTwin 的 CUDA、SAPIEN、CuRobo、任务资产和独立 Python 环境安装步骤以该仓库的 [安装说明](https://github.com/HighTorque-Robotics/Panthera-HT_RoboTwin/blob/main/README.md) 为准。

2. **`Panthera-HT_FluxVLA`（三步真机执行舱：ZMQ Serving + 多轮 Rollout / DAgger）**：

```bash
cd /opt/htstation
git clone https://github.com/cuber726579/Panthera-HT_FluxVLA.git
test -d Panthera-HT_FluxVLA/deploy/panthera
```

- 推理进程（`deploy.panthera.serve`）使用 `HTSTATION_FLUXVLA_PYTHON`，机械臂控制进程（`deploy.panthera.run`）使用 `HTSTATION_PANTHERA_PYTHON`（若同机同环境可指向同一个 Python）。
- 真机执行时，`Panthera-HT_FluxVLA` 的 YAML Profile 默认按 `${ROOT}/../Panthera-HT_SDK` 定位 `Follower.yaml` / `Leader.yaml`，因此建议将 `Panthera-HT_SDK` 放在同级目录，或通过 `HTSTATION_PANTHERA_ROOT` 显式指定。
- 中心 GPU 主机 + 工位工控机分机部署时，在 `.env` 设置 `HTSTATION_FLUXVLA_SERVE_MODE=remote_tcp` 与 `HTSTATION_FLUXVLA_TCP_ENDPOINT=tcp://GPU主机IP:15550`；单机工控机推理则保持默认的 `local_ipc`。

3. **`Panthera-HT_lerobot` 与 `Panthera-HT_SDK`（真机单臂示教 / 主从摇操采集）**：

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

若使用真机采集或硬件探测，还需准备 `Panthera-HT/Panthera-HT_SDK` 并安装 RealSense 驱动（完整说明见 [`Panthera-HT_lerobot` README](https://github.com/HighTorque-Robotics/Panthera-HT_lerobot)）。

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

## `.env` 配置模板（按部署拓扑）

> 原则：中心服务器与每台工位机各自维护独立 `.env`；工位机连接中心服务时必须填写**中心服务器的局域网 IP**，绝不能填 `127.0.0.1`（除非服务与 Agent 跑在同一台机器上）。

### 场景 A：单机全功能（中心服务 + 工位 Agent 同机）

直接运行 `npm run setup:env -- --role all --write` 自动生成，再通过 `npm run doctor` 校验即可；启动用 `npm run start:all`。

### 场景 B：独立中心服务器（只运行 `./start.sh`）

```dotenv
HTSTATION_PORT=4173
HTSTATION_EXECUTION_MODE=agent
HTSTATION_DATA_ROOT=/srv/htstation-data
# 独立中心服务器无同机 Agent，关闭同源 Agent 中转
HTSTATION_COLOCATED_AGENT=false

# 可选：正式环境 PostgreSQL 与远端训练机 / deployPC CLI 仅写上报凭证
# DATABASE_URL=postgresql://htstation:密码@127.0.0.1:5432/htstation
# HTSTATION_REPORTER_TOKEN=请替换为随机高强度密钥

# 轻量分析环境（支撑 Track A 质检 / v2.1 转换、Track B 审计、Track C 评测解析）
HTSTATION_ANALYSIS_PYTHON=/opt/htstation/HTStation/.venv-analysis/bin/python

# 可选：若由中心 GPU 主机集中托管 FluxVLA 推理服务（remote_tcp 模式）
# HTSTATION_FLUXVLA_ROOT=/opt/htstation/Panthera-HT_FluxVLA
# HTSTATION_FLUXVLA_PYTHON=/opt/conda/envs/fluxvla/bin/python
# HTSTATION_FLUXVLA_SERVE_MODE=remote_tcp
# HTSTATION_FLUXVLA_ADVERTISE_HOST=192.168.1.100
# HTSTATION_FLUXVLA_PORT_RANGE=15550-15580
```

### 场景 C：独立工位机 / `deployPC`（只运行 `./start-agent.sh`）

```dotenv
# 必须填写中心服务器局域网地址
HTSTATION_AGENT_SERVER_URL=http://192.168.1.100:4173
HTSTATION_AGENT_ENABLE_JOB_POLLING=true
HTSTATION_AGENT_DATA_ROOT=/srv/htstation-agent-staging

# 1. RoboTwin 仿真工位（无仿真任务时可设为 mock）
HTSTATION_AGENT_RUNNER=robotwin
HTSTATION_ROBOTWIN_ROOT=/opt/htstation/Panthera-HT_RoboTwin/RoboTwin
HTSTATION_ROBOTWIN_PYTHON=/opt/conda/envs/RoboTwin/bin/python

# 2. Panthera 真机 LeRobot 采集与周期硬件探测
HTSTATION_LEROBOT_ROOT=/opt/htstation/Panthera-HT_lerobot
HTSTATION_LEROBOT_PYTHON=/opt/conda/envs/panthera-lerobot/bin/python
HTSTATION_PANTHERA_ROOT=/opt/htstation/Panthera-HT
HTSTATION_AGENT_HARDWARE_PROBE=true

# 3. FluxVLA 三步真机执行舱（声明 fluxvla.deployment / fluxvla.dagger）
HTSTATION_AGENT_CAPABILITIES=hardware.discovery,lerobot.collection,lerobot.deployment,robotwin.collection,robotwin.replay,fluxvla.deployment,fluxvla.dagger
HTSTATION_FLUXVLA_ROOT=/opt/htstation/Panthera-HT_FluxVLA
HTSTATION_FLUXVLA_PYTHON=/opt/conda/envs/fluxvla/bin/python
HTSTATION_PANTHERA_PYTHON=/opt/conda/envs/panthera/bin/python
# 工位本机 GPU 推理用 local_ipc；连接独立 GPU 推理机改为 remote_tcp 并填写端点
HTSTATION_FLUXVLA_SERVE_MODE=local_ipc
# HTSTATION_FLUXVLA_SERVE_MODE=remote_tcp
# HTSTATION_FLUXVLA_TCP_ENDPOINT=tcp://192.168.1.108:15550
```

若 `Panthera-HT_SDK` 目录布局非默认结构，可显式覆盖 `PANTHERA_SDK_SCRIPTS`、`HTSTATION_PANTHERA_FOLLOWER_CONFIG` 与 `HTSTATION_PANTHERA_LEADER_CONFIG`。配置完成后运行 `npm run doctor` 确认所有启用模块显示 `[READY]`。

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
