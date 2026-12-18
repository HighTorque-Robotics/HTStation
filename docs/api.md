# FluxVLA 模型与部署 API

所有路径以 `/api/v1` 为前缀。模型登记沿用现有用户、Agent 和 Reporter 鉴权。创建部署使用已绑定目标工位的管理员或操作员会话。

- `GET /models?deploymentDefaults=1` 在就绪的 FluxVLA 模型上附加 `deploymentDefaults`，包含部署 Profile 的任务、控制帧率、按步数换算的运行秒数、相机序列号和 RTC 参数。Profile 不可读时该字段为 `null`。
- `POST /models` 接收 `name`、`checkpointPath`、`lineage` 与 `fluxvlaSpec`。设置 `executor: "fluxvla"` 或 `lineage.framework: "fluxvla"` 即可选择该执行器。普通权重传入文件路径，分片 safetensors 传入包含索引的目录。统计量可填在 `fluxvlaSpec.statistics` 或 `lineage.normStatsPath`。
- `POST /model-services/start` 由管理员或操作员显式启动所选 FluxVLA 模型服务。参数为 `modelId` 及可选的 `serveMode`、`endpoint`、`device` 和 `fluxvlaSpec`。工位本机模式还需 `stationId`。显式覆盖 Profile 需要使用已绑定目标工位的会话。工位 Agent 通过心跳领取请求，单独运行 `deploy.panthera.serve`。未指定 GPU 时，若 Profile 的 IPC 端点已加载相同权重和模型类型，Agent 会接入已有服务并保留其独立生命周期。相同配置的重复请求复用服务。平台开始预热时返回 HTTP 202 和 `state: "loading"`，无需等待模型加载完毕。
- `POST /model-services/status` 使用相同的选择参数，只读返回 `stopped`、`loading`、`ready`、`stopping` 或 `failed`。模型服务就绪后可连续启动多次 Rollout。每个工位同一时刻管理一个本机模型服务；切换服务须等该工位的任务和预热完成。Agent 退出会回收其管理的服务。
- `POST /deployments` 只创建机械臂 Runner 任务。FluxVLA 要求所选配置已有就绪端点；缺少服务时返回 `POLICY_NOT_READY`。接口接收 `modelId`、`stationId`、`task`、`confirmMotion: true`，以及可选的 `serveMode`、`endpoint`、`device`、`fps`、`duration`、`cameraMapping` 和 `fluxvlaSpec`。帧率必须整除 180，DAgger 使用 30 Hz。真机任务的 `head`（兼容 `top`）和 `wrist` 必须对应最近一次探测中两台不同的就绪相机。使用模拟设备时传入 `fluxvlaSpec.dryRun: true`。
- `POST /jobs/{id}/control` 接收 `{"command":"update_task","task":"下一回合的指令"}` 或 `{"command":"stop_deployment"}`。多轮 Rollout 和 dry-run 可更新下一回合指令。Agent 将指令写入 stdin 后上报 `controlAckSequence`，平台随即允许下一条控制命令。
- 工位在 `HTSTATION_AGENT_DATA_ROOT/deployments/{jobId}` 下保存录制文件，部署事件的 `runtime.logRoot` 给出实际位置。

`fluxvlaSpec.profile` 支持任意目录中的 `.yaml` 或 `.yml` 部署配置。例如可填写 `checkpoints/pillbottle_sim70_real30_dagger/deploy_async_mit.yaml` 或 `/mnt/configs/药瓶部署.yml`。相对路径以当前主机的 `HTSTATION_FLUXVLA_ROOT` 为基准，`~/` 指向运行服务或 Agent 的用户主目录。表单预览从平台主机读取文件，工位 Runner 从目标工位读取，中心 GPU 模式也会在中心主机读取。分机部署时请将配置放在各端对应的位置。

登记时建议只填写 `checkpointPath` 和 `fluxvlaSpec.profile`，可选参数留空传 `null`。执行舱按磁盘 YAML 读取参数，以登记权重为准。YAML 显式指定的 `policy.model`、`kernel_backend`、`moe_backend` 优先于旧登记值，STEP 0 手动覆盖优先级最高。切换到其他 Profile 后不继承原 Profile 的推理参数。

登记模型时可提供 `fluxvlaSpec.modelClass`。TCP 部署会与服务上报的模型类型核对，类型不符返回 `409 EXTERNAL_MODEL_MISMATCH`。留空时使用就绪探测返回的类型。部署的 `rtcUseVjp` 可取 `true`、`false` 或 `null`。省略或传 `null` 时沿用模型的 `defaultRtcUseVjp`，两者都为空时沿用 YAML Profile。

## 推理位置和服务归属

可选 `local_ipc`（工位本机）和 `remote_tcp`（TCP）。请求中的 `serveMode` 优先于模型登记值。未指定模式时，有登记地址或请求地址就使用 TCP，否则沿用平台默认值。旧的 `external_tcp` 和 `externalEndpoint` 分别映射到 `remote_tcp` 和 `endpoint`，已有模型无需重新登记。

`start`、`status`、`stop` 和 `deployments` 传入相同的选择参数，例如 `{"modelId":"MDL-EXAMPLE","serveMode":"remote_tcp","endpoint":"tcp://gpu-host:15550","device":"cuda:0"}`。选择 Profile 时，地址优先级从高到低为请求 `endpoint`、YAML 显式配置的 `policy.endpoint`、同一 Profile 的 `fluxvlaSpec.endpoint`、环境变量 `HTSTATION_FLUXVLA_TCP_ENDPOINT`（兼容 `HTSTATION_FLUXVLA_EXTERNAL_ENDPOINT`）。`GET /models?deploymentDefaults=1` 返回 `servingDefaults` 和 `deploymentProfile.tcpEndpoint`。

- 首先探测指定地址。服务已就绪且权重与模型类型匹配时直接复用，中心无需挂载权重。加载中的服务返回 `loading`，由客户端继续查询。权重或类型冲突返回 `409 EXTERNAL_MODEL_MISMATCH`。网络不可达、探测超时或协议异常时不会另启进程。
- 只有 `start` 可以创建推理服务。指定地址拒绝连接且地址属于中心主机时，平台校验本地运行环境和权重，在指定端口启动。独立主机上没有服务时请先在该主机启动。无明确地址时平台探测候选端点，再使用中心端口池。跨机部署应填写工位可达的地址。
- `managed: true` 表示平台或 Agent 拥有该进程。`managed: false` 表示复用，停止操作只断开引用。TCP 断开后重新查询仍可发现原服务。状态查询不会创建进程。

启动中心或工位推理进程时可用 `device` 指定设备。真机 DAgger 需要工位声明 `fluxvla.dagger` 并检测到就绪主臂。

`HTSTATION_FLUXVLA_MAX_INSTANCES` 设置中心 GPU 的驻留推理实例上限，默认为 1。达到上限后，平台优先释放最久未使用的空闲实例。所有实例都在预热或被部署任务占用时，启动新的模型服务返回 `409 GPU_CAPACITY_EXHAUSTED`。同一工位正在派发 Rollout 时再次创建部署返回 `409 STATION_OCCUPIED`。Agent 关闭时等待正在执行的 FluxVLA 任务最多 `HTSTATION_FLUXVLA_STOP_TIMEOUT_MS` 毫秒，默认为 65000。

## FluxVLA 三步执行舱

- `POST /stations/{stationId}/hardware-discovery` 创建一次新的物理探测任务，返回 HTTP 202 和任务 ID。管理员可指定工位，操作员须已绑定请求的工位。工位被任务占用时返回 HTTP 409。通过 `GET /jobs/{id}` 查询进度，完成后读取 `GET /stations` 中该工位的 `hardwareSummary.checkedAt`、`hardwareDevices` 和 `hardwareErrors`。设备可包含电机数 `motorCount`、首帧状态 `frameVerified` 和设备诊断 `error`。
- `GET /fluxvla/profiles` 枚举部署配置。附加 `?profile=<path>` 可读取发现的、已登记的或授权目录下的配置。响应含 `profiles` 和 `selected`。`GET /models?deploymentDefaults=1` 也返回 `deploymentProfile`，其中 `sections` 包含合并 YAML 后的七个配置节。列表和详情均含原文件 `sha256`、显式策略字段 `explicitPolicyKeys` 和原始端点 `yamlEndpoint`（未指定时为 `null`）。
- `fluxvlaSpec.configOverrides` 使用点分键和 JSON 标量，例如 `{"policy.param_dtype":"fp32","robot.control_mode":"mit_all","cameras.power_line_frequency":1}`。策略参数用于 Serve，控制、相机、会话、录制和 DAgger 参数用于 Runner。
- 双路相机支持独立的 `cameras.head_hue` 和 `cameras.wrist_hue`（整数 −180 到 180，`0` 设为中性，`null` 不写入设备）。需使用支持这两个字段的 Panthera Runner。相机参数在下一次连接时生效。
- 配置页按所选序列号匹配 D435i 和 D405。双向同步按钮只复制手动增益和等效曝光时长，保留两路独立的白平衡与色相。例如 D435i 的 `head_exposure: 200` 与 D405 的 `wrist_exposure: 20000` 均表示 20 ms。目标设备无法精确表示时不覆盖参数。同步不涉及硬件触发或帧时间戳。
- `POST /model-services/status` 返回就绪状态、端点、模型类、启动时间和日志尾部。`POST /model-services/stop` 使用相同请求体。工位通过心跳确认释放本机服务，停止期间状态为 `stopping`。部署占用服务时返回 `409 MODEL_SERVICE_IN_USE`。外部端点由其宿主管理。
- 在 `POST /deployments` 中传入 `fluxvlaSpec.cockpitSession: true` 后，Runner 连接设备并进入 `standby`。向 `POST /jobs/{id}/control` 发送 `{"command":"start_episode","task":"pick up the bottle","maxSteps":600,"returnToZeroOnExit":true,"openGripperOnStart":false}` 开始一轮。发送 `update_task` 即可切换指令，`end_episode` 按当前策略停放，`emergency_hold` 请求原地制动保持。每轮清理完成后，`runtime.episodes` 追加摘要并回到待命。`POST /jobs/{id}/stop` 断开会话。
- Step 2 在部署进入 `running` 后订阅当前任务的预览，接收双路 JPEG、实测关节位置和目标轨迹。`GET /jobs/{id}/events` 提供最近 100 条 Runner 事件。`POST /eval-runs` 将操作者选择的漏斗阶段与回合结果归档。
- 部署创建时将合并后的 `sections`、权重、端点、相机绑定、`configOverrides` 和 YAML 版本保存在 `job.spec.effectiveConfig`。平台无法读取工位配置时，`sections` 和 `profileSha256` 为 `null`。评测传入 `parameters.deploymentJobId` 时，`report.json` 保存关联部署的 `effectiveConfig`，评测索引的 `parameters` 补充 `profilePath` 和 `profileSha256`。

## 同机 Agent 与会话绑定

管理员和操作员可通过控制台的会话 Cookie 使用以下同源接口。服务端默认连接 `HTSTATION_COLOCATED_AGENT_URL=http://127.0.0.1:4174`。使用 VS Code SSH 时只需转发控制台端口。设置 `HTSTATION_COLOCATED_AGENT=false` 可关闭中转。

- `GET /local-agent/status` 返回 Agent 的工位 ID、身份及心跳状态。无法连接时返回 `503 LOCAL_AGENT_UNAVAILABLE`。
- `POST /local-agent/enroll-session` 和 `POST /local-agent/bind-session` 均接收 `{"challenge":"…"}`。挑战由 `POST /auth/station-context/challenge` 签发。注册时 Agent 使用服务端配置的 `HTSTATION_AGENT_SERVER_URL`，默认连接控制台监听端口的回环地址。
- WebSocket `/api/v1/local-agent/preview?jobId=<id>` 转发当前任务的预览。浏览器优先使用同源预览，收到首帧前断开时再尝试直连本机 Agent。直连时 Agent 校验控制台来源。
- 若设置了 `HTSTATION_AGENT_DATA_ROOT`，Agent 将注册身份保存至该目录下的 `agent-identity.json`（权限 `0600`）。重启后 Agent 使用保存的凭证恢复心跳。

## 实时日志

管理员和操作员登录后可使用 `EventSource` 订阅下列接口。响应为 `text/event-stream`，每条 `data` 是当前日志尾部的 JSON 字符串数组。首次连接和重连时会发送最新快照，前端用快照替换原内容。

- `GET /model-services/{logId}/logs` 使用 `start` 或 `status` 返回的 `logId`。中心服务推送最近 40 行 stdout 和 stderr。工位 Agent 合并短时间内的输出，约每 200 ms 上报有变更的最近 30 行。复用外部进程时只能显示探测结果，进程输出在原启动终端查看。
- `GET /jobs/{jobId}/logs` 推送最近 100 条部署事件的消息，包含 Runner 标准输出、错误和阶段变化。操作员限当前绑定工位。日志流不可用时，执行舱回退到状态和事件接口轮询。

## 评测复盘、多模态同步回放与分布包络对比

- `POST /jobs/{id}/stop` 同时支持终止进行中的本地分析子进程任务（`dataset.qc`、`model.audit`、`eval.analysis`），将其标记为 `cancelled` 并跳过后续报告写入。
- `GET /eval-runs/{evalRunId}/rollouts/{rolloutId}/telemetry` 解析单条 Rollout 的 `rollout.jsonl`、`episode_meta.json`、`parameters.json` 及 `cam_*/frames.jsonl`，返回 7 轴目标/实测关节序列、跟踪偏差、控制来源区间（`policy` / `human` / `braking` / `hold`）、异步推理预测锚点与可用相机列表。
- `GET /eval-runs/{evalRunId}/rollouts/{rolloutId}/video/{cameraId}` 安全校验路径不越出 `sourceDir` 后，以 `video/mp4` 和 HTTP `Range` (`206 Partial Content`) 流式传输对应相机（如 `cam_high`、`cam_left_wrist`、`main`）的录制视频。
- `GET /eval-runs/{evalRunId}/distribution-overlay?datasetId=<optional>` 将评测批次实测关节状态（`measured_positions`）与参照训练集统计量（`meta/stats.json`、质检 `normStatsAudit.current` 或模型 `dataset_statistics.json` / `norm_stats.json`）的 `[q01, q99]`（或 `[min, max]`）区间做逐轴客观分位数与越界步数对比，支持按单条 Rollout 叠加查看。
