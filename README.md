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

- `admin / htstation-admin`：开发管理员，可审核注册申请和管理工位。
- `operator / htstation`：开发操作员，账号不绑定固定工位；需在有 Station Agent 的工位电脑登录并完成会话匹配后创建任务。
- `viewer / htstation-viewer`：开发只读账户。

正式环境应设置 PostgreSQL、关闭示例密码，并通过安全的管理员初始化流程创建首个管理员。普通用户可以在登录页提交注册申请，管理员在“账户管理”中审核。

## 数据库

未配置 `DATABASE_URL` 时使用 JsonStore，适合本地测试；配置后使用 PostgreSQL：

```bash
DATABASE_URL=postgresql://htstation:password@127.0.0.1:5432/htstation \
HTSTATION_DATA_ROOT=/path/to/htstation-data npm run dev
```

PostgreSQL Store 会创建 `users`、`sessions`、`registration_requests`、`audit_logs` 和平台状态表。账号密码使用 scrypt 摘要，会话保存摘要并可跨服务重启恢复；工位绑定只保存在登录会话中。

## Station Agent

### 真实硬件状态探测

Station Agent 可以在工位本机周期探测 RealSense 相机和 Panthera Leader/Follower。探测器不依赖固定用户目录：迁移到另一台电脑时，只需配置 Panthera/LeRobot 根目录和 Python 环境，SDK 与 `Leader.yaml`、`Follower.yaml` 会按标准目录自动推导。

```bash
HTSTATION_AGENT_HARDWARE_PROBE=true \
HTSTATION_LEROBOT_ROOT=/opt/Panthera-HT_lerobot \
HTSTATION_PANTHERA_ROOT=/opt/Panthera-HT \
HTSTATION_LEROBOT_PYTHON=/opt/venvs/panthera-lerobot/bin/python \
npm run agent
```

如目录布局不同，可显式设置 `PANTHERA_SDK_SCRIPTS`、`HTSTATION_PANTHERA_FOLLOWER_CONFIG` 和 `HTSTATION_PANTHERA_LEADER_CONFIG`。探测失败会返回结构化未就绪状态，不会让 Agent 进程退出；执行采集任务期间会暂停周期探测，避免与采集进程争用硬件。相机首帧检测会并行执行，最近 5 秒内的探测结果会被复用；Leader/Follower 的 CAN 电机读取仍保持串行。

### LeRobot 单臂手动示教

工位声明 `lerobot.collection` 能力且 Panthera Follower、相机均通过硬件检查后，可以创建单臂手动示教任务。Agent 使用独立的 `HF_LEROBOT_HOME` 和任务目录启动 `lerobot-record`，连接完成后进入 `ready`，收到页面或快捷键命令才开始写入 Episode。

采集页面直接显示 LeRobot observation 中的相机画面，并用同一帧中的关节位置驱动完整 Panthera URDF 模型。预览只通过工位本机 Agent 的回环 WebSocket 提供；切换页面不会结束任务，重新进入时会恢复最新状态。

采集过程中会持续上报 Panthera CAN 读取成功率、连续失败次数和最近响应耗时。RealSense 连续取帧失败时，工位侧只重启对应相机的 pipeline；相机恢复后当前 Episode 会自动作废并进入重采状态，避免把缺帧数据写入数据集。机械臂 CAN 连续故障会停止当前采集进程，平台显示具体链路异常，恢复后需要重新开始 Episode，不会自动继续下发运动指令。

快捷键：`Space/Enter` 开始本条、`→/N` 结束并保存、`←/R` 丢弃当前条重采、`Esc/Q` 按 LeRobot 行为结束任务。

### LeRobot 主从摇操采集

在同一采集中心选择“主从摇操采集”后，Agent 使用 `panthera_leader` 读取 Leader 关节动作，并通过 `panthera_follower` 驱动从臂；相机、Episode 控制、预览、v3 数据校验和上传沿用手动示教流程。主从摇操任务只有在 Leader、Follower 和至少一台相机都通过最近一次硬件检查后才允许创建。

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
HTSTATION_ROBOTWIN_ROOT=/path/to/RoboTwin \
HTSTATION_ROBOTWIN_PYTHON=/path/to/python \
HTSTATION_AGENT_DATA_ROOT=/path/to/HTStationData/agent-staging \
npm run agent
```

Agent 会读取选中的 RoboTwin 预设，使用任务中的 Episode 数量、GPU 编号和页面提交的常用参数覆盖运行参数；页面没有覆盖到的 RoboTwin 字段可以通过高级 JSON 对象补充。输出先写入工位本地暂存目录，采集完成后会保存最终生效的 `effective-config.yml`，再扫描、校验并上传到中心服务。未配置 `HTSTATION_AGENT_RUNNER=robotwin` 时仍使用 mock runner。

每台工位电脑第一次使用时，先在仓库根目录创建本机配置文件：

```bash
cp .env.example .env
# 编辑 .env，填写本机的 HTSTATION_ROBOTWIN_ROOT 和 HTSTATION_ROBOTWIN_PYTHON
```

服务器设备只启动 HTStation 服务端，不需要占用工位 Agent 的 4174 端口：

```bash
./start.sh
# 或
npm run start:server
```

普通工位设备只启动本机 Station Agent，并通过服务器局域网地址连接中心服务：

```bash
HTSTATION_AGENT_SERVER_URL=http://服务器局域网IP:4173 ./start-agent.sh
# 或
npm run start:agent
```

需要真实 RoboTwin 采集时，在工位 `.env` 中配置 `HTSTATION_AGENT_RUNNER=robotwin`、`HTSTATION_ROBOTWIN_ROOT` 和 `HTSTATION_ROBOTWIN_PYTHON`。`start-agent.sh` 会在真实 Runner 模式下检查这些配置；默认 mock Runner 不要求 RoboTwin。`start:robotwin` 仍保留为 `start-agent.sh` 的兼容别名。两个脚本都读取本机 `.env`，按 `Ctrl+C` 只停止当前脚本启动的进程。

## Qt 启动器

Qt 启动器分为服务器版和工位版：`apps/launcher/` 的服务器版启动 API 与 Station Agent；`apps/station-launcher/` 的工位版只启动本机 Station Agent，并打开配置的中心服务网页。两个启动器都只保存用户选择的目录，不依赖固定的仓库路径。

普通使用者不需要安装 Qt 编译环境。Linux amd64 用户可以从 GitHub Releases 下载对应的
`htstation-launcher-版本号-Linux.deb`，然后执行：

```bash
sudo apt install ./htstation-launcher-0.1.0-Linux.deb
```

该安装包已包含 Qt 运行库和平台插件；安装后仍需准备 Node.js、npm，并在 HTStation 根目录执行
`npm install`。启动器中选择包含 `package.json`、`apps/api` 和 `apps/station-agent` 的 HTStation 根目录，配置 Agent 服务地址和 Runner，然后点击“启动服务”。

维护者需要 Qt 6.5+（Core、Widgets、Network）和 CMake 才能从源码构建。在仓库根目录执行：

```bash
cmake -S apps/launcher -B apps/launcher/build -DCMAKE_BUILD_TYPE=Release
cmake --build apps/launcher/build
cd apps/launcher/build
cpack -G DEB
```

工位版构建命令如下：

```bash
cmake -S apps/station-launcher -B apps/station-launcher/build -DCMAKE_BUILD_TYPE=Release
cmake --build apps/station-launcher/build
cd apps/station-launcher/build
cpack -G DEB
```

服务器版和工位版生成的 `.deb` 都位于对应的 `build/` 目录，可作为 GitHub Release 附件上传。工位版启动器中应将“中心服务地址”配置为服务器地址，而不是本机 API 地址。

不要提交两个启动器的 `build/` 或 `.qtcreator/` 目录，这些目录属于本机编译产物和 IDE 配置。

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

## Ubuntu/Debian 小规模内网部署（推荐）

小规模内网不要求 Docker。推荐使用本机 PostgreSQL、systemd 管理 HTStation API，
并将数据目录与备份目录放在持久化磁盘上：

```text
PostgreSQL（systemd）
HTStation API（systemd）
/srv/htstation-data      # 正式数据、上传暂存和回收站
/srv/htstation-backups   # 独立磁盘或 NAS 挂载点
```

详细安装、定时清理、一致性扫描、数据备份、PostgreSQL 备份、升级和恢复步骤见
[`deploy/systemd/README.md`](deploy/systemd/README.md)。该方案适合单台中心服务器和少量工位；
如果未来需要多实例 API、跨主机扩展或云端容量，再考虑 MinIO/S3 或容器编排。
