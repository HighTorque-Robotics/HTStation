# HTStation Ubuntu/Debian 裸机部署

该方案面向一台中心服务器和少量内网工位，不依赖 Docker。PostgreSQL 保存元数据，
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

至少修改 `DATABASE_URL`、逻辑配额和安全余量。若不配置 HTTPS，
`HTSTATION_SESSION_COOKIE_SECURE` 必须保持 `false`；通过 Nginx 配置 HTTPS 后应改为 `true`。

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
