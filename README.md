# HTStation 数据采集平台

HTStation 是面向机械臂数据采集团队的轻量控制台，负责账户、工位、RoboTwin 采集任务、Station Agent、数据集上传校验和 SAPIEN 回放元数据。

## 本地开发

```bash
npm install
npm run dev
npm test
npm run check
```

默认访问 `http://127.0.0.1:4173`。干净环境不会预置工位、任务、数据集或轨迹；开发环境仅初始化用于登录测试的本地账户。页面所有动态列表均来自 API，服务端不可用时保持空态，不回退到演示数据。

默认运行数据目录为仓库根目录下的 `HTStationData/`：状态文件、上传临时文件、数据集和归档都会写入这里。也可以通过 `HTSTATION_DATA_ROOT` 和 `HTSTATION_STATE_FILE` 指定其他位置；该目录属于运行时数据，不提交 Git。

## 账号和注册

- `admin / htstation-admin`：开发管理员，可审核注册申请和登记工位。
- `operator / htstation`：开发操作员，默认不绑定工位，需管理员审核/绑定后创建任务。
- `viewer / htstation-viewer`：开发只读账户。

正式环境应设置 PostgreSQL、关闭示例密码，并通过安全的管理员初始化流程创建首个管理员。普通用户可以在登录页提交注册申请，管理员在“账户管理”中审核。

## 数据库

未配置 `DATABASE_URL` 时使用 JsonStore，适合本地测试；配置后使用 PostgreSQL：

```bash
DATABASE_URL=postgresql://htstation:password@127.0.0.1:5432/htstation HTSTATION_DATA_ROOT=/srv/htstation-data npm run dev
```

PostgreSQL Store 会创建 `users`、`sessions`、`registration_requests`、`user_station_bindings`、`audit_logs` 和平台状态表。账号密码使用 scrypt 摘要，会话保存摘要并可跨服务重启恢复。

## Station Agent

工位侧先启动 Agent。首次登录平台时，浏览器会把一次性挑战交给本机 Agent；Agent 根据
硬件指纹自动创建或匹配工位并取得凭证，不需要手工配置工位 ID 或 Token：

```bash
HTSTATION_AGENT_SERVER_URL=http://服务器局域网IP:4173 \
HTSTATION_AGENT_ENABLE_JOB_POLLING=true \
npm run agent
```

服务端设置 `HTSTATION_EXECUTION_MODE=agent` 后，采集任务会进入队列，由对应工位 Agent 主动领取并上报进度。将 Agent 的 `HTSTATION_AGENT_RUNNER` 设为 `robotwin` 后，会在目标工位读取 RoboTwin 预设 YAML，启动真实 `script/collect_data.py`，校验输出并上传到平台；未设置时仍使用 mock runner。

真实 RoboTwin 工位需要额外配置 Agent：

```bash
HTSTATION_AGENT_RUNNER=robotwin \
HTSTATION_ROBOTWIN_ROOT=/home/sunteng/Desktop/Panthera-HT_RoboTwin/RoboTwin \
HTSTATION_ROBOTWIN_PYTHON=/home/sunteng/.conda/envs/RoboTwin/bin/python \
HTSTATION_AGENT_DATA_ROOT=/home/sunteng/Desktop/HTStation/HTStationData/agent-staging \
npm run agent
```

Agent 会读取选中的 RoboTwin 预设，使用任务中的 Episode 数量和 GPU 编号覆盖运行参数，输出先写入工位本地暂存目录，采集完成后再扫描、校验并上传到中心服务。未配置 `HTSTATION_AGENT_RUNNER=robotwin` 时仍使用 mock runner。

每台工位电脑第一次使用时，先在仓库根目录创建本机配置文件：

```bash
cp .env.example .env
# 编辑 .env，填写本机的 HTSTATION_ROBOTWIN_ROOT 和 HTSTATION_ROBOTWIN_PYTHON
```

配置完成后，可以直接使用根目录的一键脚本启动服务端和真实 Agent：

```bash
./start.sh
# 或
npm run start:robotwin
```

脚本会读取本机 `.env`，默认使用仓库下的 `HTStationData` 持久化目录；按 `Ctrl+C` 会同时停止服务端和 Agent。`.env` 已被 Git 忽略，不会把本机路径提交到仓库。

## Docker Compose

```bash
cp .env.example .env
# 修改 .env 中的 POSTGRES_PASSWORD
docker compose up -d --build
```

默认只暴露 HTStation API 端口，PostgreSQL 仅供 API 容器访问。原始 HDF5、轨迹和视频数据写入 `HTSTATION_DATA_ROOT`，不提交 Git。
`HTSTATION_DATA_VOLUME` 和 Compose 中的 `htstation-postgres` 都必须使用持久化磁盘或卷，不能依赖容器临时层。首次启动一个空 PostgreSQL 时，Compose 会从
`HTSTATION_DATA_ROOT/state.json` 导入本地 JsonStore 的平台状态；已有 PostgreSQL 状态不会被覆盖。

迁移到云服务器时，需要同时迁移两部分：将 `HTStationData/` 复制到云服务器的数据盘，并迁移 PostgreSQL 数据卷或使用 `pg_dump`/恢复。只重新拉取代码不会包含运行数据。
