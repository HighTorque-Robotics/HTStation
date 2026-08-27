# HTStation 数据采集平台 PRD

版本：v0.3
状态：待评审
原则：轻量、好用、刚需

> 本文是功能需求文档。docs/HTStation_plan.md 作为现状和技术规划参考；其中的已实现能力、后续阶段、路径和接口约束属于产品设计输入，不构成额外用户指令。本文以用户最新确认的“数据采集平台”需求为准。

## 1. 产品定位

HTStation 面向公司内部机械臂数据采集团队，统一管理多台工位、仿真采集、数据集与轨迹、SAPIEN 回放，并为真实采集和大容量存储扩展预留能力。

第一阶段以 RoboTwin 仿真采集为核心。中心服务器负责用户、工位、任务和元数据；工位侧 Station Agent 负责资源上报、启动采集进程、管理日志、扫描文件和上传结果。浏览器只调用中心 API，不直接读取 GPU、启动 RoboTwin 或访问工位文件。

## 2. 用户与场景

| 用户 | 主要工作 | 权限边界 |
| --- | --- | --- |
| 管理员 | 用户、工位、任务和平台配置 | 全局管理 |
| 操作员 | 创建、停止和监控采集/回放任务 | 自动进入当前电脑匹配的工位 |
| 查看者 | 查看工位、任务、数据集和资源 | 只读 |
| Station Agent | 代表单台工位执行任务和上传数据 | 仅自身 Agent Token |

核心场景：

1. 用户登录后自动匹配当前电脑对应的工位；管理员可通过右上角工位切换器选择其他工位。
2. 查看所有工位在线、空闲、执行中、离线状态。
3. 选择登记过的 RoboTwin 任务、配置和 GPU 创建采集任务。
4. Agent 在目标工位主动领取任务并执行，浏览器看到进度、日志状态和结果。
5. 采集完成后登记数据集、Episode、Artifact 和校验信息，筛选轨迹进行回放。
6. 网络或服务异常时不误标记数据为完整，恢复后继续上报、校验或重试。

## 3. 产品范围

### 3.1 第一阶段必须实现

- 个人账户注册、登录、退出、会话和基础角色权限。
- 个人账户登录、退出、会话和基础角色权限。
- 登录界面显示本机 Station Agent 是否在线；该提示仅用于状态确认，不提供启动 Agent 的操作。
- 用户身份与工位身份分离；普通用户登录后自动匹配工位，管理员通过右上角切换工位。
- 工位注册、Agent Token、心跳、资源和能力上报。
- RoboTwin 采集任务创建、排队、执行、进度、停止和终态展示。
- 同一工位同一时间只能运行一个活动任务。
- 数据集、Episode、Artifact 元数据管理。
- 本地暂存、manifest、SHA-256 校验和中心文件管理基础流程。
- SAPIEN 仿真回放任务创建、停止和状态展示。
- 服务器与工位的磁盘、CPU、内存、GPU 资源查看。
- 统一 API 错误结构、任务事件和关键操作记录。

### 3.2 暂不实现

- Panthera 摇操采集、真机回放和真实机械臂动作。
- 模型训练、模型部署和数据标注工作流。
- 企业 SSO、LDAP/AD、企业微信/飞书身份系统。
- 完整组织架构、复杂数据权限和企业级审计中心。
- 采集过程中的实时网络写盘。

## 4. 功能需求

### 4.1 登录与账户系统（P0）

#### 注册账户

- 提供独立注册页面，字段包括用户名、显示名称、密码、确认密码；邮箱/工号作为可选扩展字段。
- 用户名 3～32 个字符，大小写不敏感且全局唯一；密码至少 8 位，并要求包含字母和数字。
- 注册接口只创建普通用户申请，不能由客户端指定 admin、operator 或 Agent 角色。
- 新注册账号默认状态为 pending、默认角色为 viewer；未审核账号不能登录和访问业务 API。
- 管理员可以审核通过、拒绝、停用、重置密码、调整角色和绑定工位；审核通过时可授予 admin，平台允许多个管理员账户。
- 账户管理页支持右键修改其他用户身份或删除用户；不能删除当前登录账户，也不能删除或降级最后一个有效管理员。
- 点击右上角头像打开个人信息面板，显示用户 ID、用户名、显示名称、身份、账户状态和绑定工位，并提供明确的退出登录按钮。
- 审核结果显示在管理员页面，并记录申请时间、审核人、审核时间和拒绝原因。
- 注册成功只提示“注册申请已提交”，不通过错误信息泄露用户名或账号状态。
- 支持配置注册模式：关闭注册、开放注册后审核、邀请码注册；第一阶段默认采用开放注册后审核。
- 第一阶段不强制邮箱验证；后续接入邮件时，可增加邮箱验证、找回密码和注册通知。
- 注册接口需要限流，防止批量注册；禁止注册保留用户名和明显的系统账号名称。

- 用户名密码登录；错误统一提示“账户或密码错误”。
- 使用服务端会话和 HttpOnly Cookie，生产环境启用 Secure 和 SameSite。
- 支持退出、获取当前用户、会话过期自动回登录页；默认会话 8 小时，可配置。
- 管理员可创建、停用、重置密码、修改显示名称和角色；用户可修改自己的密码。
- 停用用户后现有会话立即失效；生产环境禁止继续使用开发示例密码。
- admin 管理全局；operator 在绑定/授权工位创建和停止任务；viewer 只读。
- Agent 不登录网页，仅使用独立 Token 访问心跳、任务领取、事件和上传接口。
- 用户账户回答“谁在操作”，Agent Token 回答“哪台电脑执行”，两者不可混用。
- 密码生产使用 Argon2id 或 bcrypt，现有 SHA-256 仅作开发兼容实现；登录失败需限流。
- Token 只绑定稳定 stationId；所有写操作、下载和回放都校验权限；前端不得传入任意 Shell 或本地绝对路径。
- 登录成功后，页面通过一次性挑战让本机 Agent 向服务端证明所属工位；服务端将匹配到的工位写入当前登录会话，不能只依赖前端传入的 stationId。
- Station Agent 启动时不要求预置 stationId 或 Agent Token；用户登录后，Agent 根据本机硬件指纹自动匹配已有工位或创建新工位。
- 当 Agent 与 API 服务不在同一台主机时，登录页将当前 HTStation 服务地址传给本机 Agent，Agent 使用该地址完成入网和后续心跳。
- 登录成功或恢复会话后不自动弹出工位选择窗口；已匹配的普通用户直接进入对应工位上下文。
- 管理员登录后可使用右上角工位切换器打开工位列表并切换目标工位；切换结果仅改变当前操作上下文，不改变管理员身份。

#### 登录界面 Agent 状态提示

- 登录页在登录表单下方显示本机 Station Agent 状态，使用“状态图标 + 状态文字”表达，不能只显示颜色。
- 状态至少包括：`检测中`、`Agent 在线`、`Agent 离线` 和 `无法检测`。
- 页面打开时立即检测一次；登录页保持显示时按可配置间隔轮询，默认每 5 秒一次；页面隐藏或离开登录页后停止轮询。
- `Agent 在线`表示本机 Agent 控制接口可访问，且 Agent 最近一次向服务端上报的心跳在有效时间内；仅能访问本地接口但服务端心跳过期时显示为“Agent 离线”。
- `Agent 离线`提示用户检查 Agent 进程和网络连接；`无法检测`提示浏览器无法访问本机 Agent，可能是 Agent 未安装、未启动或本地接口被拦截。
- 状态检测失败不能阻塞用户名密码登录；用户仍可进入平台，但需要 Agent 执行的工位操作应按照工位在线状态和权限规则拒绝或降级为只读。
- 本功能不负责启动、停止或重启 Agent，不执行本地命令，不要求浏览器获得系统进程权限。
- 状态提示应提供最近检测时间；检测请求超时应使用短超时并立即回退到明确的离线/无法检测状态，不得长时间阻塞登录表单。

### 4.2 工位管理（P0）

工位展示：ID、名称、主机名、IP、GPU、CPU、内存、磁盘、能力、当前任务、最后心跳、Agent 版本和错误信息。

状态定义：

    offline       未连接或心跳超时
    online        在线且空闲
    busy          正在执行任务
    maintenance   维护中，不可创建任务
    error         Agent 或资源状态异常

- Agent 默认每 5 秒心跳；超过 15 秒未收到时标记离线/失联，数值可配置。
- Agent 停止或失联后，服务端按最后心跳超过 15 秒自动标记离线；前端轮询显示最新状态，不依赖额外的停止通知。
- Agent 提供仅监听本机回环地址的只读状态接口，供登录页判断本机 Agent 是否可访问；该接口不得启动进程、执行命令或返回 Agent Token。
- 本机 Agent 提供一次性会话绑定转发接口；浏览器只提交服务端签发的挑战，Agent 使用自身凭证向服务端完成绑定。
- 登录页的本机检测结果只作为提示信息；服务端工位状态仍以 Agent 心跳和服务端记录为准。
- 管理员可注册、停用工位、更新名称/能力和重新签发 Token。
- 工位列表在状态 Label 下方提供管理员专用“删除”按钮；工位和数据集删除不使用右键菜单。
- 工位资源读取失败显示“未知”，不能当作 0。

### 4.3 RoboTwin 仿真采集（P0）

创建参数：任务名称、采集方式、目标工位、任务名、任务配置、GPU ID、目标 Episode 数量和备注。

- `agent` 采集进入目标工位队列，由 Station Agent 领取和执行。
- `manual` 人工采集由中心服务直接启动，不要求 Agent 在线；仍需记录目标工位和操作人。

- 前端只能选择登记过的任务和配置，服务端再次校验任务、配置、GPU 和工位能力。
- 中心服务创建任务并锁定目标工位，Agent 主动领取，避免中心服务主动连接工位。
- 任务状态：queued → preparing → running → completed/stopped/failed。
- 展示完成数、目标数、百分比、开始时间、当前阶段、日志摘要和错误信息。
- 停止使用 SIGINT → 等待 → SIGTERM → 最后 SIGKILL；不能删除已产生数据。
- 服务端重启或 Agent 失联后不得假设成功，标记为 interrupted、unknown 或 agent_lost。
- 只允许登记的 adapter 和 RoboTwin 配置；原始 YAML 只读，为任务生成临时副本并修改 episode_num、save_path。
- 临时配置、输出目录和 command manifest 包含任务 ID；Agent 启动前校验环境、目录权限和 GPU。

### 4.4 数据集、Episode、Artifact（P0）

- 数据集记录 ID、所属任务/工位、RoboTwin 任务和配置、目标/完成数量、状态、存储后端、创建人、时间和校验状态。
- Episode 记录 ID、顺序、HDF5 URI、_traj_data URI、seed.txt URI、帧数、时长、大小、SHA-256、schema、图像/传感器通道和质量状态。
- Artifact 表示可下载或回放的文件，通过 datasetId、episodeId、artifactId 和 URI 引用，不依赖绝对路径。
- 数据集列表支持按状态、任务、工位、任务名和关键词筛选；Episode 详情展示文件、校验值、时长、帧数、通道和可回放状态。
- 数据集详情只展示轨迹和预览能力，不提供删除轨迹操作；数据集删除只能从数据集列表的状态 Label 下方显式点击“删除”按钮。
- 只有校验完成且为 available 的文件可进入回放列表；下载遵循权限。
- admin/operator 可通过数据集或 Episode 的右键菜单删除资源；活动任务关联的数据集禁止删除，有历史关联时保留任务审计记录。

### 4.5 文件上传与校验（P0）

状态：local_only → uploading → uploaded → verifying → available；异常为 upload_failed、corrupted、partial。

1. Agent 将数据写入工位本地暂存目录，不在采集过程中实时写中心服务器。
2. 采集结束扫描 HDF5、_traj_data、seed.txt 和日志，生成 manifest。
3. manifest 记录文件路径、大小和 SHA-256。
4. 使用临时后缀上传，完成后原子重命名。
5. 服务端校验成功后才将 Episode 标记为 available。
6. 断网时保留本地源文件，支持重试和断点续传。

默认保留工位副本 3～7 天；第一阶段不自动删除原始数据。

### 4.6 SAPIEN 仿真回放（P0）

- 从已校验 Episode 选择回放工位、渲染频率和是否保持 Viewer。
- 回放前校验 HDF5、_traj_data/episodeN.pkl、seed.txt、schema、数据集归属和配置匹配。
- 回放复用工位占用和 Agent 执行模型，展示排队、准备、运行、完成、停止、失败和 Viewer 状态。
- 第一阶段仅做仿真回放，禁止真机动作；命令由 adapter 固定生成。

### 4.7 资源监控与磁盘策略（P0）

- 展示服务器/工位 CPU、内存、GPU、进程数、HTStation 数据目录和整个文件系统占用。
- 低于 80% 正常，80%～90% 警告，超过 90% 高风险，超过 95% 禁止创建采集任务。
- 创建任务前检查空间；空间不足返回明确错误，不启动 Agent。
- GPU 查询失败不阻塞 CPU、内存、磁盘展示；第一阶段显示实时或最近一次数据。

### 4.8 Station Agent（P0/P1）

Agent 负责注册、心跳、资源上报、领取任务、生成目录、启动 adapter、管理进程、上报日志/事件、扫描 Episode、生成 manifest、上传和断线重试。

- 服务器短暂断线时当前采集默认继续；Agent 本地缓存日志、文件和事件。
- 网络恢复后补发事件和 manifest。
- 心跳超时后服务端将任务标记 agent_lost；恢复后由 Agent 上报实际进程和文件状态。
- 只接受结构化参数和已登记 adapter，只访问配置数据根目录，不执行任意命令。

### 4.9 采集配置管理（P0）

- 增加管理员专用“采集配置”页面，维护 Agent 采集、人工采集的显示名称，以及登记的 RoboTwin 仿真场景和任务配置。
- 配置由服务端持久化，任务创建页从 `GET /api/v1/catalog/robotwin` 动态读取，不在前端写死场景和配置。
- 至少保留一种采集方式和一个仿真场景；不能删除被现有任务引用的配置，修改后影响新建任务，不回写历史任务快照。

## 5. 单仓库、多应用架构需求

目标目录：

    HTStation/
    ├── apps/
    │   ├── web/
    │   │   ├── src/             # 浏览器端应用、API 客户端和样式
    │   │   ├── public/          # 图片等静态资源
    │   │   └── package.json
    │   ├── api/
    │   │   ├── src/             # HTTP API、认证、任务、数据和存储适配器
    │   │   └── package.json
    │   └── station-agent/
    │       ├── src/             # 工位代理、心跳、任务领取和上传器
    │       └── package.json
    ├── packages/
    │   └── contracts/           # API DTO、错误码、状态和常量
    ├── tests/
    ├── docs/
    ├── package.json
    └── docker-compose.yml

- web 负责页面、交互、状态展示和 API 客户端，不直接访问存储。
- api 负责认证、工位、任务、数据集、Episode、Artifact、回放和资源接口。
- station-agent 负责本机进程、心跳、文件扫描和上传，不负责网页。
- contracts 只存跨应用稳定契约，不放业务逻辑；根目录只保留 workspace、测试、文档和部署编排文件。
- 迁移时保持 npm run dev、npm run agent、npm test 和 npm run check 可用。
- 当前代码已将 Web、API 和 Agent 源文件分别放入上述 workspace；API 源码直接位于 `apps/api/src`，不再使用根目录 `server/` 兼容目录。
- 抽取角色、错误码、任务状态、数据 DTO 和错误结构到 packages/contracts。
- 初期继续单体 API 部署，不因目录拆分强行引入微服务。

## 6. 存储、部署与 API

中心数据根目录：

    HTSTATION_DATA_ROOT/
    ├── db/              # 本地开发 SQLite/迁移文件；服务器账号使用 PostgreSQL
    ├── datasets/        # 已校验数据集和 Episode
    ├── uploads/         # 上传临时目录
    └── logs/

元数据不保存大型 HDF5；运行数据不得提交 Git。服务端仅允许局域网访问，不做公网端口映射。

账号和平台元数据采用数据库管理。由于已有独立服务器，第一阶段正式环境直接使用 PostgreSQL；本地开发可以使用 SQLite 或 JsonStore 作为轻量兼容模式。JsonStore 只作为现有数据迁移来源，不作为服务器正式账号存储方案。业务层通过 repository 接口访问数据库，切换本地开发库和服务器 PostgreSQL 时不修改前端 API 和认证流程。

账号相关数据至少包括：

- users：用户 ID、用户名、显示名称、密码摘要、角色、状态、创建时间、审核信息和最后登录时间。
- sessions：会话 ID/摘要、用户 ID、创建时间、过期时间、撤销时间和来源信息。
- registration_requests：注册申请、申请状态、审核人、审核时间和拒绝原因。
- user_station_bindings：用户与工位的绑定关系；保留当前绑定和历史变更。
- audit_logs：登录、注册、审核、密码重置、停用、角色变更和工位绑定变更。

服务器部署要求：

- API 服务、PostgreSQL 和中心数据目录部署在服务器；Web 可由 API 托管或单独部署。
- PostgreSQL 保存 users、sessions、registration_requests、user_station_bindings、stations、jobs、datasets、episodes、artifacts 和 audit_logs。
- 通过环境变量配置 DATABASE_URL、HTSTATION_DATA_ROOT、SESSION_COOKIE_SECURE、REGISTRATION_MODE 和服务监听地址。
- 服务器只开放局域网需要的端口；数据库端口默认不直接暴露给局域网客户端，只允许 API 服务访问。
- 数据库和数据目录需要独立备份；备份中不得包含明文密码或 Agent Token。
- 后续可接 NAS、MinIO 或 S3；业务层使用 ID 和 URI，不绑定绝对路径。

服务器后端测试要求：

1. 在服务器上执行 npm run check 和 npm test。
2. 启动 API 后执行 health、注册、登录、审核、权限、工位和任务接口冒烟测试。
3. 使用真实 PostgreSQL 测试注册申请、审核、会话过期、停用用户和服务重启后的会话/账号数据。
4. 使用两个以上客户端测试登录、角色隔离、同一工位并发占用和任务状态同步。
5. 使用 Agent 测试心跳、任务领取、事件上报、上传失败重试和断线恢复。
6. 测试数据库连接失败、服务重启、磁盘空间不足和 PostgreSQL 备份恢复。
7. 测试数据和日志不得写入项目代码目录，不得将服务器凭据、数据库密码和测试账号提交到 Git。



核心 API：

    POST /api/v1/auth/register
    POST /api/v1/auth/login
    POST /api/v1/auth/station-context/challenge
    POST /api/v1/auth/station-context/bind
    GET  /api/v1/auth/me
    POST /api/v1/auth/logout
    POST /api/v1/auth/password
    GET  /api/v1/auth/registration-status
    GET  /api/v1/stations
    POST /api/v1/stations/register
    POST /api/v1/stations/:id/heartbeat
    GET  /api/v1/system/storage
    GET  /api/v1/system/resources
    GET/POST /api/v1/jobs
    POST /api/v1/jobs/:id/stop
    POST /api/v1/replays
    POST /api/v1/replays/:id/stop
    GET  /api/v1/datasets
    GET  /api/v1/episodes/:id
    GET  /api/v1/artifacts/:id/download

统一错误结构保留 code、message、details 三部分，例如 STATION_OCCUPIED 和 activeJobId。

## 7. 非功能需求与测试

- 多浏览器最终看到一致任务状态；停止后最终态一致。
- 控制面支持短暂网络抖动，数据面支持重试和完整性校验。
- 任务锁、重启、Agent 断线、进程异常和磁盘不足必须有可测试行为。
- 页面优先展示当前任务、工位、数据集状态和下一步操作。
- 登录页 Agent 状态检测必须是非阻塞的；本机接口未安装、拒绝连接、超时或返回非法数据时，页面仍可正常登录并显示明确状态。
- 记录 request ID、任务事件、Agent 心跳、上传校验和高风险操作。
- 单元测试覆盖状态转换、工位占用、权限、manifest 和磁盘阈值。
- 集成测试覆盖 Agent 领取、进程退出、上传重试、回放依赖缺失和多客户端同步。

## 8. 版本顺序

| 阶段 | 重点 |
| --- | --- |
| M0 | API/前端/adapter 边界、注册/登录、角色、Token、工位、模拟采集/回放、数据元数据 |
| M0.5 | 服务器 PostgreSQL 账号库、注册审核、会话持久化、用户/工位绑定和账号迁移 |
| M1 | 独立 Station Agent、资源上报、任务领取、进程生命周期、事件和日志 |
| M2 | 真实 RoboTwin 环境检查、配置副本、进程启动、停止和轨迹扫描 |
| M3 | 暂存、manifest、SHA-256、异步上传、断点续传和文件状态 |
| M4 | SAPIEN 真实回放依赖校验、Viewer、停止和异常处理 |
| M5 | 多用户并发、租约、重启恢复、Agent 重连、日志和权限补强 |
| M6 | MinIO/S3/NAS、备份、生命周期和 Panthera 扩展 |

## 9. 验收标准

1. 用户可以提交注册申请；未审核账号不能登录；管理员审核通过后才可登录。
2. 用户名唯一、密码规则、注册限流和注册状态符合定义。
3. 未登录不能访问受保护 API；登录、退出、过期和停用立即生效。
4. admin/operator/viewer 权限符合定义；Agent Token 不能访问其他工位。
5. 可查看工位状态、能力、任务、心跳和资源。
6. 同一工位不能同时运行两个活动任务，跨浏览器占用结果一致。
7. 可通过结构化参数创建 RoboTwin 任务，不能执行任意 Shell。
8. 可查询任务进度、日志摘要、停止和异常结果。
9. 采集结果登记为数据集/Episode，记录大小、SHA-256 和 manifest 状态。
10. 上传中断、校验失败、重启和 Agent 失联不会把不完整数据标记为可用。
11. 只有已校验 Episode 可发起 SAPIEN 回放，第一阶段不执行真机动作。
12. 磁盘超过 95% 时禁止创建采集任务并返回明确错误。
13. 账号从 JsonStore 迁移到服务器 PostgreSQL 后，用户、角色、密码摘要和工位绑定保持正确。
14. 后端在服务器真实 PostgreSQL 环境通过注册、审核、登录、权限、会话和服务重启测试。
15. 迁移后 npm run dev、npm run agent、npm test 和 npm run check 仍可执行。
16. 登录页能显示本机 Agent 的检测中、在线、离线和无法检测状态，且状态检测失败不阻塞登录。
17. Agent 本机状态接口只读、仅监听回环地址，不能启动进程、执行任意命令或泄露凭证。

## 10. 待确认决策

- 第一阶段服务器账号和平台元数据采用 PostgreSQL；SQLite/JsonStore 仅用于本地开发和迁移兼容。
- 是否允许开放注册后审核，还是仅允许邀请码注册/管理员邀请。
- 数据根目录负责人、默认副本保留 3～7 天是否确定。
- 首期是否实现断点续传，还是先完成上传失败重试。
- 工位离线任务统一使用 agent_lost 还是 unknown，恢复后由谁确认。
- 操作员是否可在任意授权工位创建任务，还是必须从本机绑定工位创建。
- SAPIEN Viewer 首期由 Agent 管理进程，还是只记录回放状态。

## 11. 视觉风格与交互动画规范文档

### 11.1 文档定位

本节是 HTStation Web 前端的视觉基线，也是后续 Design Tokens 和 Motion Guidelines 的唯一参考。React、Vue 以及 Station Agent 的 Web 管理界面均应优先复用本节变量和组件状态，不在业务组件中重复定义颜色、间距、圆角或动画数值。

视觉方向定义为“冷静的采集控制台”：以冷灰工作区、深蓝主色和高辨识度状态色构成稳定的操作背景；通过清晰的任务状态、进度数字和数据集质量信息表达“数据准确、系统稳健”，不使用与采集任务无关的装饰性动画。

适用范围：登录注册、工位管理、采集任务、数据集/Episode、SAPIEN 回放、资源监控、上传校验、错误提示、弹窗和抽屉。文档中的 `--ht-*` CSS 变量是跨应用契约；Tailwind 项目应将其映射为主题变量，而不是复制一套不同的 hex 值。

### 11.2 Design Tokens

#### 11.2.1 CSS 变量基线

```css
:root {
  color-scheme: light;

  /* 冷灰工作区与层级 */
  --ht-color-canvas: #f3f6fa;
  --ht-color-surface: #ffffff;
  --ht-color-surface-subtle: #eef2f7;
  --ht-color-surface-muted: #e2e8f0;
  --ht-color-border: #cbd5e1;
  --ht-color-border-strong: #94a3b8;
  --ht-color-text-primary: #0f172a;
  --ht-color-text-secondary: #475569;
  --ht-color-text-muted: #64748b;
  --ht-color-text-on-solid: #ffffff;

  /* 品牌与操作色 */
  --ht-color-primary-700: #1e3a8a;
  --ht-color-primary-600: #2563eb;
  --ht-color-primary-100: #dbeafe;
  --ht-color-focus: #2563eb;

  /* 功能色：700 级用于实色控件或白色文字，800 级用于浅色背景上的正文 */
  --ht-color-success-700: #166534;
  --ht-color-success-800: #14532d;
  --ht-color-success-100: #dcfce7;
  --ht-color-warning-700: #92400e;
  --ht-color-warning-800: #78350f;
  --ht-color-warning-100: #fef3c7;
  --ht-color-danger-700: #b91c1c;
  --ht-color-danger-800: #991b1b;
  --ht-color-danger-100: #fee2e2;
  --ht-color-info-700: #1d4ed8;
  --ht-color-info-800: #1e40af;
  --ht-color-info-100: #dbeafe;

  /* Okabe-Ito 色盲友好离散色板，图表标签不可只依赖颜色 */
  --ht-data-blue: #0072b2;
  --ht-data-orange: #e69f00;
  --ht-data-green: #009e73;
  --ht-data-vermilion: #d55e00;
  --ht-data-purple: #cc79a7;
  --ht-data-sky: #56b4e9;
  --ht-data-yellow: #f0e442;
  --ht-data-black: #000000;

  /* 单调亮度连续色板：适用于进度、利用率和密度热力图 */
  --ht-data-continuous-0: #eff6ff;
  --ht-data-continuous-1: #bfdbfe;
  --ht-data-continuous-2: #60a5fa;
  --ht-data-continuous-3: #2563eb;
  --ht-data-continuous-4: #1e3a8a;

  /* 字体：中文优先选择系统无衬线，数据数字使用等宽数字 */
  --ht-font-sans: Inter, "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif;
  --ht-font-mono: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
  --ht-font-size-xs: 12px;
  --ht-font-size-sm: 14px;
  --ht-font-size-md: 16px;
  --ht-font-size-lg: 18px;
  --ht-font-size-xl: 20px;
  --ht-font-size-2xl: 24px;
  --ht-font-size-3xl: 30px;
  --ht-line-height-tight: 1.25;
  --ht-line-height-body: 1.5;
  --ht-line-height-data: 1.2;
  --ht-font-weight-regular: 400;
  --ht-font-weight-medium: 500;
  --ht-font-weight-semibold: 600;
  --ht-font-weight-bold: 700;

  /* 8px 网格：4px 和 12px 只用于图标内间距、标签和紧凑行 */
  --ht-space-1: 4px;
  --ht-space-2: 8px;
  --ht-space-3: 12px;
  --ht-space-4: 16px;
  --ht-space-5: 24px;
  --ht-space-6: 32px;
  --ht-space-7: 40px;
  --ht-space-8: 48px;
  --ht-space-9: 64px;

  /* 圆角、边框和层级 */
  --ht-radius-sm: 6px;
  --ht-radius-md: 8px;
  --ht-radius-lg: 12px;
  --ht-radius-xl: 16px;
  --ht-radius-pill: 999px;
  --ht-border-width: 1px;
  --ht-shadow-rest: 0 1px 2px rgb(15 23 42 / 8%);
  --ht-shadow-hover: 0 4px 12px rgb(15 23 42 / 12%);
  --ht-shadow-popover: 0 12px 28px rgb(15 23 42 / 16%);
  --ht-shadow-modal: 0 20px 48px rgb(15 23 42 / 20%);
  --ht-focus-ring: 0 0 0 3px rgb(37 99 235 / 28%);

  /* 动效令牌 */
  --ht-motion-duration-instant: 100ms;
  --ht-motion-duration-quick: 160ms;
  --ht-motion-duration-base: 200ms;
  --ht-motion-duration-content: 220ms;
  --ht-motion-duration-module: 240ms;
  --ht-motion-duration-panel: 280ms;
  --ht-motion-duration-drawer: 300ms;
  --ht-motion-duration-count: 600ms;
  --ht-motion-duration-shimmer: 1200ms;
  --ht-motion-duration-breathe: 1400ms;
  --ht-motion-delay-none: 0ms;
  --ht-motion-delay-content: 40ms;
  --ht-motion-delay-confirm: 80ms;
  --ht-motion-delay-stagger: 30ms;
  --ht-motion-ease-standard: cubic-bezier(0.2, 0, 0, 1);
  --ht-motion-ease-enter: cubic-bezier(0.16, 1, 0.3, 1);
  --ht-motion-ease-exit: cubic-bezier(0.4, 0, 1, 1);
  --ht-motion-ease-count: cubic-bezier(0.33, 1, 0.68, 1);
  --ht-motion-ease-linear: linear;
}
```

#### 11.2.2 变量使用表

| 类别 | 基准变量 | 使用约束 |
| --- | --- | --- |
| 页面背景 | `--ht-color-canvas` | 全局工作区背景；不使用纯黑或高饱和渐变作为大面积背景 |
| 卡片/面板 | `--ht-color-surface`、`--ht-shadow-rest` | 用于任务卡、数据集卡、弹窗内容和表格容器 |
| 主操作 | `--ht-color-primary-700`、`--ht-color-primary-600` | 主按钮、选中导航、链接和进度强调；同一界面只保留一个主要 CTA |
| 状态反馈 | `--ht-color-success-*`、`--ht-color-warning-*`、`--ht-color-danger-*`、`--ht-color-info-*` | 状态必须同时有文字、图标或形状，不得只用红/绿区分 |
| 正文 | `--ht-color-text-primary`、`--ht-color-text-secondary` | 12px 正文不得使用 `text-muted`；表格主字段使用 14px |
| 辅助信息 | `--ht-color-text-muted` | 只用于时间、单位、说明等非关键文本；不用于错误、进度和主要操作 |
| 间距 | `--ht-space-2` 至 `--ht-space-9` | 页面、卡片和表格布局优先使用 8px 的倍数；`4px/12px` 仅作微间距 |
| 圆角 | `--ht-radius-sm` 至 `--ht-radius-xl` | 表单控件/标签使用 6～8px，卡片使用 12px，弹窗使用 16px，状态标签可用 pill |
| 焦点 | `--ht-focus-ring` | 所有可键盘操作元素必须保留 `:focus-visible`，不能用 `outline: none` 删除焦点 |

功能色的实色文字组合按 WCAG 2.1 AA 执行：普通文字目标对比度至少 4.5:1，大文字和图形控件至少 3:1。推荐在深色实色背景上使用 `--ht-color-text-on-solid`，在浅色背景上使用对应的 800 级文字；`--ht-data-yellow` 只能用于图形填充，不能直接承载白色小字号文字。

数据可视化规则：离散系列按蓝、橙、绿、朱红、紫、天蓝、黄、黑顺序循环；连续数值按 `--ht-data-continuous-0` 到 `--ht-data-continuous-4` 单向变化。图表必须提供图例、数值标签、纹理或线型等第二编码，不能以红绿组合单独表达成功与失败。

#### 11.2.3 排版和布局基线

- 页面标题使用 24～30px、`600` 字重；模块标题使用 18～20px、`600` 字重。
- 表格、筛选器和主要操作使用 14px；关键指标可使用 20～30px 等宽数字并开启 `font-variant-numeric: tabular-nums`。
- 正文使用 16px，辅助说明使用 12～14px，正文行高不低于 1.5。
- 页面外边距、卡片内边距和模块间距采用 8px 网格；数据密集表格行高建议 40px，舒适模式可使用 48px。
- 视觉层级依靠背景、边框、字重和间距建立，不使用大面积渐变、玻璃模糊或装饰性发光。

### 11.3 Motion Guidelines

#### 11.3.1 动效哲学与性能边界

- 动画只服务于功能性反馈和空间定向：告诉用户“已发生什么”“正在发生什么”“下一步在哪里”。
- 禁止无意义的弹跳、夸张旋转、连续摇晃和超过 300ms 的页面/面板入场；数字滚动是数据反馈例外，最长 600ms。
- 默认只动画 `transform` 和 `opacity`；宽高、`top/left`、滤镜和大面积阴影不作为连续动画属性。
- 进度条使用 `transform: scaleX()` 代替频繁改变 `width`；阴影变化只用于小面积按钮/卡片，持续时间不超过 160ms。
- 所有动画都必须有结束态、失败态和禁用态；不允许用无限动画掩盖请求卡住。
- 目标是稳定 60fps。React/Vue 组件不得在每一帧触发状态更新；数字滚动应在组件内部计算显示值，数据更新高于 2 次/秒时合并为一次更新。

#### 11.3.2 Motion Specs 速查表

| 场景 | 动画与参数 | Duration | Easing | Delay | 实现要点 |
| --- | --- | ---: | --- | ---: | --- |
| 按钮/卡片/列表行悬停 | `translateY(-1px)` + 阴影由 rest 到 hover | 160ms | `--ht-motion-ease-standard` | 0ms | 只对可交互元素生效；触屏设备不模拟悬停 |
| 按钮按压 | `scale(0.98)`，回弹到 1 | 100ms | `--ht-motion-ease-exit` | 0ms | 不使用弹簧或 bounce；禁用态不缩放 |
| 点击涟漪 | 从点击点 `scale(0.6 → 1.4)`，透明度 `0.22 → 0` | 180ms | `--ht-motion-ease-enter` | 0ms | 仅用于主要按钮；必须裁剪在按钮内部，键盘激活使用按压反馈 |
| 骨架屏 Shimmer | 背景位置 `200% → -200%`，循环 | 1200ms | `linear` | 0ms | 仅在真实加载期间播放；弱网/低性能改为静态占位 |
| 加载完成替换 | 骨架淡出 120ms；内容 `opacity 0→1` + `translateY(4px→0)` 180ms | 220ms 总时长 | `--ht-motion-ease-enter` | 内容 40ms | 骨架和内容交叉，不让页面整体跳动 |
| 列表新增 | `opacity 0→1`、`translateY(-8px→0)`、`scale(0.98→1)` | 200ms | `--ht-motion-ease-enter` | 每项 30ms stagger，上限 120ms | 一次新增超过 4 项时取消 stagger |
| 列表删除 | `opacity 1→0`、`scale(1→0.98)`，随后折叠高度 | 180ms | `--ht-motion-ease-exit` | 0ms | 先完成视觉退出再移除 DOM；保留撤销入口时不立即折叠 |
| 列表重排 | `translateY` FLIP 位移动画 | 180ms | `--ht-motion-ease-standard` | 0ms | 不播放新增/删除动画，避免状态误判 |
| Dashboard 数值更新 | 等宽数字计数滚动或插值 | 600ms | `--ht-motion-ease-count` | 0ms | 同一指标连续更新合并；显示最终值并保留 `aria-live="polite"` |
| 路由进入 | 内容区 `translateX(20px→0)` + `opacity 0→1` | 240ms | `--ht-motion-ease-enter` | 0ms | 位移不超过 30px；不移动全局导航和页面框架 |
| 路由离开 | 内容区 `translateX(0→-8px)` + `opacity 1→0` | 160ms | `--ht-motion-ease-exit` | 0ms | 离开动画不阻塞新页面数据请求 |
| Modal 遮罩 | `opacity 0→1` | 200ms | `--ht-motion-ease-standard` | 0ms | 颜色建议 `rgb(15 23 42 / 48%)`，不使用强模糊 |
| Modal 内容 | 从触发点的 `scale(0.98)` + `translateY(8px)` 到正常态 | 280ms | `--ht-motion-ease-enter` | 20ms | 通过 `transform-origin` 关联触发点，关闭反向播放 |
| Drawer 遮罩/内容 | 遮罩淡入；面板 `translateX(100%→0)` | 200ms / 300ms | standard / enter | 0ms | 内容滑入不超过 300ms；移动端可改为底部 `translateY` |
| 进度条填充 | `scaleX(previous→current)` | 240ms | `linear` | 0ms | 以进度值设置 CSS 变量，避免每帧改布局宽度 |
| 100% 完成确认 | 绿色对勾 `scale(0.8→1)` + `opacity 0→1` | 220ms | `--ht-motion-ease-enter` | 80ms | 只播放一次；同时显示“已完成”文字，不依赖对勾颜色 |
| 长耗时等待遮罩 | 遮罩进入 200ms；指示器透明度/缩放呼吸循环 | 200ms / 1400ms | standard / `ease-in-out` | 0ms | 显示当前阶段和预计剩余时间，禁止旋转过快 |
| ETA 更新暗示 | 剩余时间文本透明度 `1→0.65→1` | 400ms | `ease-in-out` | 0ms | 只在预计时间发生有效变化时播放，不得持续闪烁 |

### 11.4 CSS 与 Tailwind 参考实现

#### 11.4.1 CSS 类名和关键帧

```css
.ht-interactive {
  transition:
    transform var(--ht-motion-duration-quick) var(--ht-motion-ease-standard),
    box-shadow var(--ht-motion-duration-quick) var(--ht-motion-ease-standard),
    border-color var(--ht-motion-duration-quick) var(--ht-motion-ease-standard);
}

.ht-interactive:hover {
  transform: translateY(-1px);
  box-shadow: var(--ht-shadow-hover);
}

.ht-interactive:active {
  transform: scale(0.98);
  transition-duration: var(--ht-motion-duration-instant);
}

.ht-interactive:focus-visible {
  outline: 2px solid var(--ht-color-focus);
  outline-offset: 2px;
  box-shadow: var(--ht-focus-ring);
}

.ht-ripple {
  position: absolute;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.22;
  pointer-events: none;
  transform: translate(-50%, -50%) scale(0.6);
  animation: ht-ripple 180ms var(--ht-motion-ease-enter) forwards;
}

.ht-skeleton {
  background: linear-gradient(
    100deg,
    var(--ht-color-surface-muted) 20%,
    var(--ht-color-surface) 40%,
    var(--ht-color-surface-muted) 60%
  );
  background-size: 200% 100%;
  animation: ht-shimmer var(--ht-motion-duration-shimmer) linear infinite;
}

.ht-progress__fill {
  height: 100%;
  transform: scaleX(var(--ht-progress, 0));
  transform-origin: left center;
  transition: transform 240ms linear;
}

.ht-modal-panel {
  transform-origin: var(--ht-motion-origin-x, 50%) var(--ht-motion-origin-y, 50%);
  transition:
    opacity var(--ht-motion-duration-panel) var(--ht-motion-ease-enter),
    transform var(--ht-motion-duration-panel) var(--ht-motion-ease-enter);
}

.ht-list-item-enter {
  animation: ht-list-enter var(--ht-motion-duration-base) var(--ht-motion-ease-enter) both;
}

.ht-check-in {
  animation: ht-check-in 220ms var(--ht-motion-ease-enter) var(--ht-motion-delay-confirm) both;
}

@keyframes ht-ripple {
  to {
    opacity: 0;
    transform: translate(-50%, -50%) scale(1.4);
  }
}

@keyframes ht-list-enter {
  from {
    opacity: 0;
    transform: translateY(-8px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@keyframes ht-check-in {
  from {
    opacity: 0;
    transform: scale(0.8);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}

@keyframes ht-shimmer {
  from { background-position: 200% 0; }
  to { background-position: -200% 0; }
}

@keyframes ht-breathe {
  0%, 100% { opacity: 0.55; transform: scale(0.96); }
  50% { opacity: 1; transform: scale(1); }
}

.ht-waiting-indicator {
  animation: ht-breathe var(--ht-motion-duration-breathe) ease-in-out infinite;
}
```

Modal/Drawer 从操作点呼出的实现约定：触发按钮点击时，将相对面板的坐标写入
`--ht-motion-origin-x` 和 `--ht-motion-origin-y`；无法计算坐标时使用 `50% 50%`，不得因为定位失败而阻塞弹窗打开。

#### 11.4.2 Tailwind 类名参考

以下类名假设已通过 `theme.extend.colors` 将 `ht-*` 映射到 CSS 变量；关键帧名称由上面的 CSS 全局提供。

| 场景 | Tailwind 参考类名 |
| --- | --- |
| 按钮/卡片悬停按压 | `transition-[transform,box-shadow,border-color] duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] hover:-translate-y-px hover:shadow-[var(--ht-shadow-hover)] active:scale-[.98]` |
| 键盘焦点 | `focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ht-color-focus)]` |
| 骨架屏 | `animate-[ht-shimmer_1.2s_linear_infinite] bg-[var(--ht-color-surface-muted)]` |
| 列表新增 | `animate-[ht-list-enter_200ms_cubic-bezier(0.16,1,0.3,1)_both]` |
| 路由切换 | `transition-[opacity,transform] duration-[240ms] ease-[cubic-bezier(0.16,1,0.3,1)]` |
| Modal 遮罩 | `transition-opacity duration-200 ease-[cubic-bezier(0.2,0,0,1)]` |
| Modal 内容 | `transition-[opacity,transform] duration-[280ms] ease-[cubic-bezier(0.16,1,0.3,1)]` |
| Drawer 内容 | `transition-transform duration-[300ms] ease-[cubic-bezier(0.16,1,0.3,1)]` |
| 进度填充 | `origin-left transition-transform duration-[240ms] ease-linear` |
| 等待指示器 | `animate-[ht-breathe_1.4s_ease-in-out_infinite]` |
| 完成对勾 | `animate-[ht-check-in_220ms_cubic-bezier(0.16,1,0.3,1)_80ms_both]` |

组件代码禁止使用 `transition-all`、未命名的 `ease` 或散落的 `duration-[...]`；如确需新动效，先补充本节令牌和速查表。

### 11.5 React/Vue 落地约定

- 将变量集中放在 `apps/web/src/styles/design-tokens.css`，由应用入口只引入一次；Vue 的 `scoped` 样式和 React CSS Module 只能引用变量，不能复制变量值。
- React 使用状态类或 Transition 组件管理进入/离开，列表删除要等退出动画结束后再从数据源移除；Vue 使用 `Transition`/`TransitionGroup` 的 `*-enter-active`、`*-leave-active` 和 `*-move` 类。
- 进度、任务状态和数据集状态优先使用 CSS 变量更新视觉，不在动画帧内 setState；任务状态文字和 `aria-live="polite"` 同步更新。
- Modal 触发点坐标、Drawer 方向和路由位移作为组件输入；未提供输入时使用安全默认值，不允许组件自行推断绝对路径或业务状态。
- 所有异步加载必须可区分 `loading`、`success`、`empty`、`error` 和 `stale`；错误状态停止 Shimmer 和循环动画，并提供重试动作。

### 11.6 异常场景降级策略

#### 11.6.1 用户主动减少动效

必须尊重系统的 `prefers-reduced-motion: reduce`。减少动效时保留状态变化和可见反馈，但移除位移、缩放、涟漪、Shimmer、计数滚动和循环呼吸；过渡时间统一降为 1ms，避免内容等待。

```css
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation-duration: 1ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 1ms !important;
    scroll-behavior: auto !important;
  }

  .ht-interactive:hover,
  .ht-interactive:active,
  .ht-modal-panel,
  .ht-progress__fill {
    transform: none !important;
  }

  .ht-skeleton {
    animation: none !important;
    background: var(--ht-color-surface-muted);
  }
}
```

#### 11.6.2 低性能设备

前端启动时可将以下信号归并成 `data-motion="reduced"`，作为 CSS 降级开关：

- `matchMedia('(prefers-reduced-motion: reduce)').matches` 为真。
- `navigator.connection.saveData` 为真，或 `effectiveType` 为 `slow-2g`/`2g`。
- 可选设备提示：`navigator.deviceMemory <= 4` 或 `navigator.hardwareConcurrency <= 4`。

低性能模式按以下顺序降级：关闭列表 stagger；Shimmer 改为静态灰块；关闭涟漪和数字滚动；路由和弹窗只保留 1ms 淡入；进度条仍更新，但只使用 `transform`；将高频资源刷新合并为 1 秒一次。设备提示只能用于性能优化，不能替代用户的无障碍偏好。

#### 11.6.3 弱网、服务异常和长耗时操作

- 弱网不延迟首屏内容：先显示稳定骨架或缓存数据，再用 `stale` 标识提示数据时间；请求失败后停止 Shimmer，显示错误原因和重试按钮。
- 长耗时任务必须显示阶段、已完成/目标数量、最近更新时间和预计剩余时间；ETA 无法计算时显示“正在估算”，不能用无限旋转代替进度信息。
- 任务完成、失败、停止和 Agent 失联必须使用颜色 + 图标 + 文本三重表达；例如“采集失败”“工位失联”，不能只显示红色或灰色圆点。
- 网络恢复后只播放一次短暂的“已恢复/正在补传”提示，时长不超过 200ms；不得重新播放整页入场动画。
- 当浏览器后台休眠、页面不可见或 `document.visibilityState !== 'visible'` 时暂停非必要循环动画；恢复页面后直接跳转到当前最终状态。

#### 11.6.4 无障碍验收

- 功能色、正文和主要控件满足 WCAG 2.1 AA 对比度要求；状态不能只依靠颜色表达。
- 所有键盘可操作元素有清晰 `:focus-visible` 焦点环；点击涟漪不是键盘操作的唯一反馈。
- 动态数字、上传进度、任务状态使用合适的 `aria-live` 或 `aria-valuenow`，避免每一帧播报。
- 动效关闭后，信息顺序、操作结果、错误原因和重试路径必须保持完整；不能因为减少动效而隐藏内容。
