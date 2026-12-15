# HTStation Ubuntu/Debian 裸机部署

该方案面向一台中心服务器和少量内网工位。PostgreSQL 保存元数据，
`/srv/htstation-data` 保存数据集文件，`/srv/htstation-backups` 必须位于独立磁盘或 NAS 挂载点。

## 1. 安装依赖

```bash
sudo apt update
sudo apt install -y postgresql postgresql-client nodejs npm rsync
node --version
```

项目要求 Node.js 18+；如果发行版仓库提供的版本过旧，应先使用组织批准的软件源安装受支持版本。

## 2. 创建服务账号和目录

```bash
sudo useradd --system --home /opt/htstation --shell /usr/sbin/nologin htstation
sudo mkdir -p /opt/htstation /etc/htstation /srv/htstation-data /srv/htstation-backups
sudo chown -R htstation:htstation /opt/htstation /srv/htstation-data /srv/htstation-backups
sudo chmod 750 /etc/htstation /srv/htstation-data /srv/htstation-backups
```

将项目复制到 `/opt/htstation`，然后安装生产依赖：

```bash
sudo rsync -a --delete --exclude .git --exclude node_modules ./ /opt/htstation/
sudo chown -R htstation:htstation /opt/htstation
sudo -u htstation npm --prefix /opt/htstation ci --omit=dev
```

## 3. 初始化 PostgreSQL

先生成独立的强密码，再创建数据库和账号：

```bash
sudo -u postgres psql
```

在 `psql` 中执行，并替换示例密码：

```sql
CREATE USER htstation WITH PASSWORD 'replace-with-a-strong-password';
CREATE DATABASE htstation OWNER htstation;
\q
```

## 4. 配置服务

```bash
sudo cp /opt/htstation/deploy/systemd/htstation.env.example /etc/htstation/htstation.env
sudo chmod 640 /etc/htstation/htstation.env
sudo chown root:htstation /etc/htstation/htstation.env
sudo editor /etc/htstation/htstation.env
```

至少修改 `DATABASE_URL`、逻辑配额和安全余量。生产环境应通过 HTTPS 访问，并保持
`HTSTATION_SESSION_COOKIE_SECURE=true`；如果只是临时在本机 HTTP 联调，才可显式改为 `false`。

首次启动空数据库前，先用一次性环境变量创建管理员；密码不会写入状态文件：

```bash
sudo -u htstation env NODE_ENV=production \
  DATABASE_URL='postgresql://htstation:密码@127.0.0.1:5432/htstation' \
  HTSTATION_BOOTSTRAP_USERNAME=admin \
  HTSTATION_BOOTSTRAP_PASSWORD='至少12位且含字母和数字的强密码' \
  npm --prefix /opt/htstation run bootstrap:admin
```

初始化成功后再启动 `htstation.service`，并从 shell 历史和临时环境中清除密码。

## 5. 安装并启动 systemd 单元

```bash
sudo cp /opt/htstation/deploy/systemd/*.service /etc/systemd/system/
sudo cp /opt/htstation/deploy/systemd/*.timer /etc/systemd/system/
sudo chmod 755 /opt/htstation/scripts/backup-postgres.sh
sudo systemctl daemon-reload
sudo systemctl enable --now htstation.service
sudo systemctl enable --now htstation-cleanup.timer htstation-consistency.timer
sudo systemctl enable --now htstation-backup.timer htstation-postgres-backup.timer
```

验证：

```bash
systemctl status htstation.service
systemctl list-timers 'htstation-*'
curl -fsS http://127.0.0.1:4173/api/v1/health
journalctl -u htstation.service -n 100 --no-pager
```

## 6. 首次手动验收定时任务

```bash
sudo systemctl start htstation-cleanup.service
sudo systemctl start htstation-consistency.service
sudo systemctl start htstation-backup.service
sudo systemctl start htstation-postgres-backup.service
journalctl -u htstation-backup.service -u htstation-postgres-backup.service -n 100 --no-pager
```

备份目录应同时出现数据目录副本和 `postgres/*.dump`。校验 PostgreSQL 备份：

```bash
sha256sum --check /srv/htstation-backups/postgres/*.dump.sha256
pg_restore --list /srv/htstation-backups/postgres/htstation-*.dump | head
```

不要直接覆盖生产数据库做恢复演练。应恢复到临时数据库和新的数据目录，验证后再删除临时环境。

## 7. 升级与回滚

升级前先手动执行两类备份，然后停止 API：

```bash
sudo systemctl start htstation-backup.service htstation-postgres-backup.service
sudo systemctl stop htstation.service
```

复制新版本、执行 `npm ci --omit=dev` 和测试后再启动。保留上一版代码目录或发布包，发生问题时恢复旧代码、
数据库备份和对应的数据目录备份。不要只回滚数据库或只回滚文件目录。

## 8. 内网安全边界

- 防火墙只允许受信任网段访问 4173 或 Nginx 的 HTTPS 端口；PostgreSQL 5432 不对工位开放。
- `/etc/htstation/htstation.env` 不进入 Git，权限保持 `640 root:htstation`。
- 备份目录不能与数据目录位于同一块物理磁盘；条件允许时再增加一份离线或异机副本。
- 当前方案是单机生产基线，不提供数据库主从、API 多实例或跨机自动故障切换。

## FluxVLA 推理服务

在 `htstation.env` 中按拓扑启用示例变量。中心托管模式使用 `remote_tcp`，需要将 `HTSTATION_FLUXVLA_ADVERTISE_HOST` 设为工位可访问的地址，并向工位网段开放配置的 TCP 端口池。通过服务 drop-in 设置 `SupplementaryGroups=video render`，在环境文件中指定 `CUDA_VISIBLE_DEVICES` 和 FluxVLA Python。服务账号需能读取仓库、权重、模型配置和 Tokenizer。将允许读取的外部模型根目录写入 `HTSTATION_FLUXVLA_MODEL_ALLOWLIST`，使用冒号分隔。

TCP 统一使用 `remote_tcp`。在执行舱、模型登记或 `HTSTATION_FLUXVLA_TCP_ENDPOINT` 中指定可从中心和工位访问的地址，也可以使用 YAML 的 `policy.endpoint`。平台先探测并复用权重、类型匹配的服务。中心主机端口空闲时可在该端口创建进程，独立主机需先自行启动。未指定地址时，平台尝试发现已有服务，再从端口池分配端口。老配置 `external_tcp` 和 `HTSTATION_FLUXVLA_EXTERNAL_ENDPOINT` 仍可读取。中心的探针解释器需要安装 pyzmq 和 msgpack。

工位本机托管使用 `local_ipc`。Agent 启动的服务可以跨回合复用，在显式停止或 Agent 退出时回收。工位侧的解释器、SDK 与双相机序列号配置见根目录的 `.env.example`。

Serve 和 Runner 日志通过同源 SSE 推送。使用反向代理时，请对 `/api/v1/model-services/{logId}/logs` 和 `/api/v1/jobs/{jobId}/logs` 关闭响应缓冲，并允许长连接。复用的外部进程仍在原主机输出日志。
