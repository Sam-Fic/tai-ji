# API 交付面：桌面端远程互连 M1（desktop-remote-connect）

> 交付物 = 分支 feat-remote-connect 的盘上实现。新增面有五类：rl:* IPC 通道族、preload 桥 8 个方法、runtime WS 协议增量、连接串格式、主机存档文件；另有快照扩展字段与共享类型、两个纯函数。无新增用户面向 CLI 命令、配置项或环境变量。

## 1. rl:* IPC 通道（常量 SSOT = packages/shared/src/ipc-channels.ts）

生产点在 Electron main（RuntimeLink 组件），消费点是 preload 桥与 renderer 远程连接界面。校验失败的载荷一律抛错（invoke rejection，归 renderer 编程错误）；语义失败（连不上、重启被拒）走结构化结果对象，不抛错。

| 常量 | 通道名 | 方向 | 载荷与结果 |
|---|---|---|---|
| RL_GET_STATUS | rl:get-status | renderer → main（invoke） | 无入参；返回 RemoteLinkStatus（与推送同形） |
| RL_STATUS_UPDATED | rl:status-updated | main → renderer（推送） | RemoteLinkStatus；相位变化与重试次数变化即时推，纯 RTT 变化按约 5 秒节流 |
| RL_CONNECT | rl:connect | renderer → main（invoke） | 入参二选一：`{ subagentId }`（按存档连，token 由 main 从存档取）或 `{ host, port, token, name?, save? }`（直连；save 缺省 false，为 true 时连接成功落存档，name 缺省取 hostInfo.hostname、截到 100 字符上界；落档成功时新建记录回写为当前连接记录（rl:hosts:list 据此标「已连接」，重连热取同源）；存档落盘失败降级为响亮告警，不影响已建立的连接语义）。返回 `{ ok: true }` 或 `{ ok: false, failure: RemoteLinkFailureKind, detail: string }`；Promise 在首连终态（connected 或 failed）resolve，进度经 rl:status-updated 推送。两种形态都先清当前远程态再发起 |
| RL_DISCONNECT | rl:disconnect | renderer → main（invoke） | 无入参；本端主动断开，不产生 failed 态；idle 态幂等。取消立即生效：连接进行中发起断开（或改连）时，在途握手 socket 被同步终止，不等连接 / 握手超时（各 10s）收敛 |
| RL_RESTART_RUNTIME | rl:restart-runtime | renderer → main（invoke） | 无入参；返回 `{ ok: true }` 或 `{ ok: false, detail }`。路由：remote 活跃且上游就绪 → 发 runtime.restart 帧等 ack；remote 活跃但上游未就绪 → `ok:false`，不回落本机；非 remote 活跃 → 委托本机 supervisor 既有 restartRuntime 语义（本机 runtime 存活且已就绪时只广播当前目标快照、不重启进程），失败透传真因 |
| RL_HOSTS_LIST | rl:hosts:list | renderer → main（invoke） | 无入参；返回 RemoteHostView[]（已剥离 token）。`connected` 布尔标记由 main 在 list 时刻按当前连接记录计算：按存档连、或直连 save=true 落档成功时，当前所连记录在连接期（connected / reconnecting）标 true；直连未保存或落档失败时全部记录不标 |
| RL_HOSTS_SAVE | rl:hosts:save | renderer → main（invoke） | 入参 `{ id?, name, host, port, token? }`：无 id 为新建（token 必填，id 由 main 生成）；有 id 为编辑（name / host / port 替换，token 缺省保留原值；id 不存在抛错，不静默转新建）。返回更新后的 RemoteHostView |
| RL_HOSTS_REMOVE | rl:hosts:remove | renderer → main（invoke） | 入参 `{ id }`；删除幂等（id 不存在为空操作）。不触碰已建立的连接；但按存档连的会话在下次重连时因凭据缺失进 failed 终态（detail 指向主机记录已删除） |

入参判据（apps/electron/main/remote-link/validators.ts）：host 为非空字符串且不含空白、冒号、斜杠，另有 253 字符长度上界（RFC 1035 域名最大表示长度）；name / subagentId / id 非空且 ≤100 字符；port 为 1 到 65535 的整数；token 匹配 `/^[0-9a-f]{64}$/`（与 server 侧 remote token 生成判据同源）。

## 2. preload 桥（ apps/electron/preload/preload.ts，electronAPI 新增 8 个方法）

| 方法 | 签名 |
|---|---|
| rlGetStatus | `() => Promise<RemoteLinkStatus>` |
| rlOnStatusUpdated | `(callback: (status: RemoteLinkStatus) => void) => () => void`（返回取消订阅函数） |
| rlConnect | `(payload: { subagentId?: string; host?: string; port?: number; token?: string; name?: string; save?: boolean }) => Promise<{ ok: true } \| { ok: false; failure: RemoteLinkFailureKind; detail: string }>` |
| rlDisconnect | `() => Promise<void>` |
| rlRestartRuntime | `() => Promise<{ ok: true } \| { ok: false; detail: string }>` |
| rlHostsList | `() => Promise<RemoteHostView[]>` |
| rlHostsSave | `(payload: { id?: string; name: string; host: string; port: number; token?: string }) => Promise<RemoteHostView>` |
| rlHostsRemove | `(payload: { id: string }) => Promise<void>` |

renderer 侧统一经 packages/renderer/src/lib/ipc.ts 的同名封装调用（无 IPC 环境降级：读返回 idle 空态或空清单，写一律拒绝；唯一例外 rlDisconnect 无 IPC 时 resolve 为 no-op——断开目标本就不存在）。M1 无界面入口调用 rlRestartRuntime（范围裁决裁剪了重启入口 UI）。

## 3. 共享类型与快照扩展（SSOT = packages/shared/src/remote-link.ts、protocol.ts）

- `RuntimeHostInfo`：`hostname`、`platform`、`osVersion`、`appVersion`（展示用）、`protocolVersion`（server 侧协议版本，版本协商的回答）、`runtimeId`（重启感知锚：值变化即远端换了实例）、`uptime`（服务端进程已运行秒数，server 侧单调计时，握手时快照——「服务端已运行」时长的推算基准）、`startedAt`（进程启动时刻，epoch ms；契约预留字段，M1 无展示点）。
- `RemoteLinkPhase`：`idle`、`resolving`、`connecting`、`authenticating`、`loading`、`connected`、`reconnecting`、`failed`。
- `RemoteLinkFailureKind`：`timeout`、`auth-rejected`、`version-incompatible`、`protocol-error`、`closed`、`record-not-found`（存档无该记录 id——首连与按存档重连热取两条路径的「记录已被删除」同归此类，提示刷新主机列表后重连）。
- `RemoteLinkStatus`：`phase` 必有；`target`（resolving 起有）、`hostInfo`（握手成功后有）、`rttMs`（有样本后有）、`reconnectAttempt`（仅 reconnecting 态）、`failure`（仅 failed 态）按相位可选；进 failed 时清 `target` / `hostInfo`（远端重启终局路径同清 `rttMs`）——推送与 rl:get-status 拉取同口径（契约：idle / failed 无连接目标）。
- `RemoteHostRecord`：`id`、`name`、`host`、`port`、`token`、`lastConnectedAt?`、`createdAt`；`RemoteHostView = Omit<RemoteHostRecord, 'token'> & { connected?: boolean }`（renderer 可见面的唯一形态；`connected` 语义见 rl:hosts:list 行）。
- `RuntimeTargetSnapshot` 新增三个可选字段：`mode?: 'local' \| 'remote-proxy'`、`hostInfo?`、`linkStatus?`。本机目标恒缺省（存量产出与消费零改动）；remote 活跃期由 main 装饰：`port` 换为本地代理端口，`seq`、`runtimeId`、`token` 原样透传。
- `CRASH_JOURNAL_KNOWN_REASONS` 新增 `requested-restart`。

## 4. WS 协议增量

server 侧（runtime，packages/runtime/src/transport/connection-manager.ts）：

| 帧 | 方向 | 形态与语义 |
|---|---|---|
| auth.result（扩展） | runtime → 客户端 | 握手成功的载荷在 `ok`、`runtimeId` 之外新增 `hostInfo?: RuntimeHostInfo`（嵌套在 payload.hostInfo）。裸跑形态（未注入实例标识 env）`runtimeId` 为 null 且不回传 hostInfo。存量客户端只读 ok 不受影响 |
| runtime.restart（新增） | 客户端 → runtime | `{ type: 'runtime.restart', id, payload: {} }`，须在已认证连接上发送。传输层在路由分发之前拦截（与 auth 同位），不进业务 handler。未认证连接发送按既有策略丢弃：不回 ack、不退出 |
| runtime.restart.ack（新增） | runtime → 客户端 | `{ type: 'runtime.restart.ack', id, payload: {} }`，id 原样回填。只表示受理；发出后 100ms runtime 经 graceful shutdown 链（与 SIGTERM 同一条链：flush / 子进程收尾 / 日志落盘）以退出码 193 受控退出，server 侧 supervisor 按退出码分类为 requested-restart 并立即重新拉起 |
| 协议层 ping（新增） | runtime → 客户端 | 每 10s 一次；连续 2 次 ping 无 pong 即 terminate 该连接（僵尸连接的终结信号）。覆盖未认证连接 |

客户端侧（Electron main 的本地代理，apps/electron/main/remote-link/proxy-server.ts；renderer 是它的下游）：

| 帧或事件 | 方向 | 形态与语义 |
|---|---|---|
| auth → auth.result | 下游 → 代理 → 下游 | 下游首帧必须是 `{ type: 'auth', payload: { token } }`，token 为当前本机 spawn token（热读 supervisor 快照）。通过回 `{ type: 'auth.result', payload: { ok: true, runtimeId } }`（与本机 runtime 回执逐字段同形，不带 hostInfo——远端身份归快照装饰面）；token 错误或本机 runtime 未启动回 `{ ok: false, reason: 'bad_token' }` 并以 1008 关闭；首帧非 auth 直接以 1008 关闭 |
| 业务帧 | 双向 | 上游就绪时原样透传（代理不理解业务协议）；一条上游广播到全部已认证下游 |
| error（新增错误码） | 代理 → 下游 | 上游未就绪（重连中，含 CLOSING 窗口——关闭帧已到、TCP 未断）时，带 id 的请求帧回 `{ type: 'error', id, payload: { code: 'upstream_unavailable', message } }`；无 id 的帧静默丢弃 |
| 关闭 | 代理 → 下游 | 上游断开时下游连接保持打开（代理 server 本身不停，下游重连目标稳定；outage 期带 id 请求走 error 信封、无 id 帧静默丢弃，上游重连后透传自然续接）；代理停止时才以 1000 关闭全部下游 |

main 对上游的心跳：每 5s `ws.ping()`，pong 往返即 rttMs。

## 5. 存储：存档文件 remote-hosts.json

- 路径：`<数据目录>/remote-hosts.json`（数据目录由 `getDataDir()` 动态推导；文件名常量在 apps/electron/main/remote-link/host-store.ts）。main 是唯一读写方，runtime 不读。
- 权限与写入：文件 0600 是唯一防线（token 等同远程控制凭据，禁 group/other 读取），原子写 + fsync（apps/electron/main/utils/atomic-write-json.ts）。写盘失败抛给调用方（invoke rejection 显形），内存表保持改前状态。读侧复检：明文形态（token 在盘上无 safeStorage 保护）读路径发现权限偏离 0600 即归位（归位失败只告警，不改变读取结果；密文形态内容有 safeStorage 加密保护，不做归位）。
- 文件形态两种，同一 envelope 按 `encrypted` 分流：
  - 加密可用（macOS Keychain / Windows DPAPI）：`{ "version": 1, "encrypted": true, "payload": "<base64>" }`，payload 为 safeStorage 加密后的 `JSON.stringify({ hosts })`；盘上无明文 token。
  - 加密不可用（如 Linux 无 keyring）：`{ "version": 1, "encrypted": false, "hosts": [...] }`，明文兜底，每次进程首次遇到时响亮告警；下次保存若加密恢复可用则自动转加密形态。
- 记录形态即 `RemoteHostRecord`（见第 3 节）。
- 读侧容错（all-or-nothing）：文件不存在 → 空表；其他读失败、非法 JSON、envelope 字段不合法、任一记录字段不合法、解密失败 → 空表 + 响亮告警（含恢复指引：重新保存主机记录将重写文件），不崩溃、不部分放行。内容损坏降级前把原文件另存同目录副本 `remote-hosts.json.corrupt.bak`（0600，每次损坏覆盖上一次；副本位被换 FIFO 等非常规文件时跳过副本并告警，不读取）——降级后的空表一保存就会覆盖原存档，副本是手工抢救记录的唯一来源；盘上是密文而 safeStorage 变为不可用（重装 / 换户）按解密失败同路径降级。
- 格式演进处置：envelope 带 `version: 1`；不迁移——版本不等的文件按损坏处理降级空表，重建代价 = 用户重录全部主机。

## 6. 连接串

- 格式：`taiji-connect://<host>:<port>/<token>`（用户裁决：内嵌 token 明文；兜底 = server 端轮换 token 令旧串失效）。
- `parseConnectionString(s): RemoteConnectParts | null`（packages/shared/src/remote-link.ts）：前缀不符、缺斜杠、缺冒号、host 为空或含空白 / 斜杠、端口非纯数字或不落 1 到 65535、token 不匹配 64 位小写 hex——任一不合法整体返回 null，不部分放行。host 判据从宽（.local mDNS 名与 hosts 文件名都合法）。IPv6 括号形式不支持。
- `formatConnectionString(parts): string`：逆运算，纯拼接不校验（合法性归 parse，保存侧已验证）。
- 消费入口：连接对话框「粘贴连接串」（读剪贴板）与设置页「添加主机」粘贴框，两处解析后预填地址与令牌。
- 格式化单源：runtime 侧 `formatConnectionHints`（packages/runtime/src/utils/connection-hints.ts）复用 shared `formatConnectionString` 逐条拼接（格式恒等，测试锁定），无第二套手拼实现。

### 服务端发现路径：连接串输出面（M1 唯一入口）

- 输出形态：remote-access 开态的 runtime 启动时，完整连接串经 `process.stdout.write` 直写终端（常规网卡地址一条 + 无匹配网卡时 hostname 回退一条）；不进 runtime 自身日志——logger tee 经 `patchConsole` 只拦 `console.*`，stdout 直写绕过该通道（见 packages/runtime/src/index.ts 启动输出段）。
- 持久化日志一律掩码：桌面形态 supervisor 把子进程 stdout 逐行转写进 main 日志前，`taiji-connect://` 串的 token 段被掩码（保留前 4 位 + `…`，不可复原，`maskConnectionTokens`，apps/electron/main/supervisor/process-control.ts）；runtime 侧 runtime-*.log 不经 tee 收串。诊断包（导出日志尾部）因此不含完整 token。
- 依据与恢复：凭据只进一次性 stdout（面向当前用户的终端，与 Jenkins 初始密码 / Grafana / Postgres 同款惯例），持久化日志不落明文凭据。错过输出的恢复 = 重启 runtime（每次启动都重新输出）。
- 「复制连接串」UI 入口归 M2；客户端词条已指向服务端启动输出。

## 7. 常量与时序参数

| 项 | 值 | 出处 |
|---|---|---|
| REMOTE_PROTOCOL_VERSION | 1（客户端整值相等比对） | packages/shared/src/remote-link.ts |
| REMOTE_RESTART_EXIT_CODE | 193 | 同上 |
| 帧字面量 | `runtime.restart` / `runtime.restart.ack`（已登记进 ClientMessageType 与 CLIENT_MESSAGE_TYPES、ServerMessageType） | packages/shared/src/protocol.ts |
| 连接 / 握手 / ack 超时 | 各 10s（远程网络调用超时，ADR-0190 白名单①；测试可注入） | apps/electron/main/remote-link/controller.ts |
| main 心跳 | 5s 一次 ping；纯 RTT 推送按 5s 节流 | 同上 |
| 重连退避 | 1s 起步倍增、8s 封顶；attempt 不设上限，终止入口是 rl:disconnect 与不可收敛失败 | 同上 |
| server 心跳 | 10s 一次 ping；连续 2 次无 pong terminate | packages/runtime/src/transport/connection-manager.ts |
| restart 受理到退出 | 100ms（只为 ack 落线） | 同上 |
| 裸跑 appVersion | `0.0.0-dev` | 同上 |
| 代理监听 | 127.0.0.1，内核分配临时端口；非 upgrade 的 HTTP 请求一律 404 | apps/electron/main/remote-link/proxy-server.ts |

## 8. 探针脚本用法（docs/remote-connect/probes/）

运行前置：`pnpm --filter @taiji/runtime run build`；cwd = 任务仓根。全部探针成功时末行 `RL-PROBE PASS <探针名>/<子命令>`、退出 0；失败时 `RL-PROBE FAIL <探针名>/<子命令>: <原因>`、退出 1；被测代码的未捕获异常同样转成 FAIL 行。

- `node docs/remote-connect/probes/runtime-upstream.mjs <子命令>`（纯 node；直起 runtime 构建产物，裸 ws 客户端扮演远程客户端）：`handshake-restart`、`auth-rejected`、`restart-preauth`、`heartbeat-terminate`、`bare-no-hostinfo`。
- `node --import tsx docs/remote-connect/probes/controller-e2e.mjs <子命令>`（经 tsx 加载 main 侧真实源码，注入生产装配端口：存档、本机快照源、广播出口、迁移回调、时序参数；上游为真实 runtime）：`connect-restart-disconnect`、`first-connect-failures`、`reconnect-backoff-terminal`、`restart-local-delegation`、`rtt-ping`。
- `lib.mjs` 是公共件（runtime 起动、端口与握手助手、断言与结果输出），不单独运行。路径全部由文件位置运行时推导，不写本机绝对路径。探针公共件在一切退出路径（含失败与未捕获异常）先清扫再退出，不残留 runtime 进程与临时目录。

与 acceptance.md 的对应：T1 至 T5 = runtime-upstream 五个子命令；B1 至 B5 = controller-e2e 五个子命令。

## 9. 不适用的小节

- **命令 / 工具**：不适用——无新增 CLI、registerTool 或 workflow。
- **配置 / 环境变量**：不适用——无新增配置项；本特性新增的环境变量键为 0（探针注入的 `TAIJI_AGENT_DATA_DIR`、`TAIJI_RUNTIME_ID`、`TAIJI_RUNTIME_TOKEN` 都是 runtime 既有键）。
- **挂点**：不适用——无插件贡献点；改动面在 main 网关、runtime 传输层、renderer 组件与 locale。

### 编号对照

| 编号 | 含义 |
|---|---|
| T1 至 T5、B1 至 B5 | acceptance.md 的 case 编号（主干 / 枝） |
