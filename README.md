# 巡展体验舱离线网关

现场电脑保存门磁、人数和虚拟播放控制器的上报，值班员可以开场、停场、办理维护及查看交班记录。示例是合成的巡展场地。虚拟控制器用于软件联调，真实设备接入需要各自的本地保护和经过验证的驱动。

## 运行

运行时为 Node.js 24.22.2、npm 11.19.1，使用内置 HTTP、SQLite 和测试运行器。

```sh
npm test
npm run build
npm run acceptance
```

验收命令在临时目录建立网关库、设备队列和本地 HTTP 服务，实际执行配对、开场、门磁变化、重开数据库、停场确认和交班查询。正常服务启动方式如下。

```sh
npm start -- --layout samples/layout.json --credentials /path/to/local-credentials.json --database var/venue.sqlite
```

服务监听 127.0.0.1，默认端口 9400。凭据文件由场地管理方保管，包含 `operators` 数组和 `devices` 对象。每个工作人员提供 `id`、`role` 和独立的 `token`，每台设备的令牌以设备 ID 为键，覆盖布局内的全部设备。令牌应随机生成，使用 24–128 个 URL 安全字符。运行中修改布局前应先保存旧场馆的交班记录，新布局使用独立数据库。

## 日常操作

所有业务接口使用 `Authorization: Bearer <token>`。POST 请求体使用 JSON，工作人员的写请求另带 `Idempotency-Key`。一次成功写入可以用原身份、原请求键和相同内容重试，返回当时确认的结果，客户端另用 GET 查询当前状态。

| 使用者 | 方法和路径 | 请求或读取内容 |
| --- | --- | --- |
| 主管 | POST /v1/devices/{device}/pair | 提供 `expectedGeneration`、本次启动的 `boot` |
| 设备 | GET /v1/devices/{device} | 查看本设备的绑定、下一序号和观测 |
| 设备 | POST /v1/devices/{device}/frames | 上报单帧 |
| 设备 | POST /v1/devices/{device}/batch | 提供最多 64 帧的 `frames` |
| 控制器 | POST /v1/devices/{device}/poll | 提供 `generation`、`boot`，空闲时返回空指令 |
| 值班员 | POST /v1/zones/{zone}/sessions | 提供 `program`、`guests`、`durationMs` |
| 值班员 | POST /v1/groups | 登记编组：`program`、`durationMs`、`latestStartAt`、`coordinator`、`zones`（各舱 `zone`、`guests`）、`idleReleaseMs` |
| 值班员 | POST /v1/groups/{group}/retry | 提供 `idleReleaseMs`，在原时限内重试仍可用的原编组 |
| 值班员 | POST /v1/sessions/{session}/stop | 提供现场 `reason` |
| 主管 | POST /v1/zones/{zone}/maintenance | 提供 `enabled` 和 `reason` |
| 值班员 | POST /v1/zones/{zone}/holds/{hold}/ack | 提供 `reason`，登记接手处理 |
| 主管 | POST /v1/zones/{zone}/holds/{hold}/clear | 提供 `reason`，检查恢复条件 |
| 工作人员 | GET /v1/zones 和 GET /v1/zones/{zone} | 查看当前场次、阻断原因、所属编组和设备证据 |
| 工作人员 | GET /v1/groups 和 GET /v1/groups/{group} | 查看编组状态、仍缺的确认、已退回的舱、待确认的舱和能否重试 |
| 工作人员 | GET /v1/sessions/{session} | 追踪场次、指令和结束结果 |
| 工作人员 | GET /v1/events | 可按 `zone`、`device`、`session`、`kind` 过滤，以 `after` 和 `limit` 翻页 |
| 工作人员 | GET /v1/handoff | 必填毫秒参数 `from`、`to`，可选 `zone` |

主管可办理值班员操作。观察员有工作人员查询权限。设备凭据只能用于本设备，控制器单独具有取令能力。API 细节和节点端启动方式见 [现场设备协议](docs/protocol.md)。

编组让一位讲解员把相邻两舱作为一场办理：登记时各舱人数、节目和统一的最晚开场时刻一起写入，编组内的舱在准备期间不能被其他工作人员另开单场。每个参与编组的舱仍用自己的门磁、人数和控制器回执确认准备，网关只有在全部舱都确认后才把各舱的开始指令放给控制器；准备较快的舱在此之前不会成为对客场次。准备失败或等不到共同开场时，网关释放未发出指令的舱，把可能仍在准备或播放的舱单独留置待确认，并允许在原 `latestStartAt` 之前重试仍有空的舱。值班员可从编组记录辨认 `waitingOn`、`released`、`pendingConfirmation` 与 `canRetry`，编组交接事件计入 `/v1/handoff` 的 `groupsAssigned`、`groupsOpened`、`groupsAbandoned`。

交班窗口按网关记录时间采用左闭右开区间，最长 12 小时。请求、运行、结束分别归入发生转换的窗口。已确认运行时长取运行确认到最早的停场请求或计划结束时刻；未确认场次另计。报告中的当前舱况取查询当时的同一数据库读快照，`eventThrough` 对应该次读快照的事件上界。
