# Runtime 三层分层（SSOT）

> **状态**：runtime 分层现行 SSOT——三层边界规则 + ports 依赖倒置 + services→infra 受控例外登记（活跃文档，新增例外在此登记）。2026-06 迁移期的 67 文件归位表与 R0–R5 分阶段步骤已删除（git 可追溯；迁移已完成）。原文件名 `runtime-layering.md`，2026-09-13 改名。适用范围：`packages/runtime/`（Main 进程不在范围）；plugin-service 自洽黑盒保留在 services/。
>
> **取代关系**：取代 design.md D4 的「transport/services/adapters/infra 四层」。工程入口速查见根 [ARCHITECTURE.md](../../ARCHITECTURE.md)；模块与接口落点见 [context.md](context.md)「Agent Runtime」词条。

---

## 1. 决策：为什么三层 + ports 依赖倒置

runtime 是 pi 引擎的 Node.js 宿主 + 协议适配层，**领域逻辑非常薄**（真正 AI 业务规则在 pi 进程内部）——provider/skill/agent CRUD 是纯转发、格式映射是翻译不是规则、多数「逻辑」是编排不变量。强行做 Clean Architecture 的 domain 层会退化成「把 service 方法签名抄一遍」的空壳。

### 为什么放弃 design.md D4 的四层（transport/services/adapters/infra）

D4 本意是区分「怎么连外部系统」(infra) 与「怎么翻译外部格式」(adapters)，实证暴露 3 个问题：

| 问题 | 证据 |
|------|------|
| **adapters 名存实亡** | pi-config-bridge 是 pi 模块的聚合 re-export，不是翻译层；翻译职责漏到 service |
| **PiXxx 类型四处泄漏** | 根级 types.ts 全是 `Pi*` 类型；config/session/tree-service 直接吃 Pi 类型 |
| **infra 反依赖 adapters** | infra/rpc-client import adapters/pi-config-bridge——四层声称的单向依赖不成立 |

**根因**：pi 的「路径配置」与「协议传输」被切到不同层，但后者需要前者，adapters 退化成「公共工具层」。

### 终态：方案 C——三层 + ports 依赖倒置

```
transport/  ← 协议入口：server + router + handlers（纯路由，零业务）
services/   ← 业务编排：定义 ports（依赖接口），零 infra 直连
infra/      ← pi/外部系统适配：实现 ports；连接 + 翻译合并；PiXxx 类型仅在此层
```

C 一次解决三个问题：adapters/infra 边界不再存在；ports 接口用内部类型签名，service 摸不到 PiXxx；没有 adapters，infra 是最底层。D4 仍生效的部分全部保留：transport 纯路由、services 按域切、session 拆分（lifecycle/dispatcher/scanner）、plugin-service 自治切片。

**依赖方向**：`transport → services ← infra`（services 定义 ports，infra 实现 ports，箭头都指向接口）。**无环**。

### 现行结构速览

```
packages/runtime/src/
├── index.ts          # 组合根（DI 接线 + 信号）
├── interfaces.ts     # service → transport 契约（ISessionService 等）
├── transport/        # server / router / handlers/
├── services/         # session/ config/ model/ git/ terminal/ quota/ ... + plugin-service/（黑盒）
│   └── ports/        # ★ 依赖倒置载体：pi-engine / config / model / installer / git-* / workspace 等
└── infra/            # pi/（rpc-client、process-manager、event-adapter、message-converter、session-store）
                      # subagent-control/ git/ fs/ installers/ system/ logger crash-log mem-pressure watchdog
                      # remote-access（remote token 热读） mobile-static（移动壳静态范围）...
```

> 命名注记：设计期曾用 pi-client/process-pool 等目标名，实际落地保留 `infra/pi/rpc-client.ts` / `process-manager.ts` 原名（实现 IPiEngine / IProcessManager）。

---

## 2. 三层边界规则

| 层 | 可依赖 | 禁止 | 核心约束 |
|----|--------|------|---------|
| **transport** | services(接口) + shared；纯投影装配单点的值导入例外（见下） | 不碰 node: 内置；不做业务决策 | 纯路由：参数提取→调 service→组装响应 |
| **services** | ports(自己定义的接口) + shared + 内部类型 | **不 import infra**（受控例外见 §3）；**不出现 PiXxx 类型** | 业务编排，经 ports 访问外部能力 |
| **infra** | 外部系统 + node: 内置 + shared | 不知道 WS 协议；不知道 session 业务语义 | 实现 ports；**PiXxx 类型仅在此层内部** |

transport 的 `services(接口)` 依赖以 `interfaces.ts` 契约与 `services/ports/` 的 type-only 端口为常态，实例由 `ctx` / 组合根注入。已登记的值导入例外：`services/session/session-snapshot.ts` 的 `buildSessionSnapshotReply`——`session.history` reply、`session.subscribe` 快照与 `session.snapshot` 推送共用的装配单点，纯字段投影、无业务判定（与本节末「两个现行落点」同口径）。新增 transport→services 值导入按此判据登记：无业务判定的纯投影 / 纯常量 / 错误类可为例外，引入业务判定的改走端口。

机器防线：`.githooks/check_services_infra_import.py` 拦截 services→infra 方向的 value import（白名单与基线模块清单见该脚本 docstring；约束登记 C-comm-03）。

transport 层的磁盘读侧居 infra、经组合根注入：remote-access 的 remote token 热读（`infra/remote-access.ts`）与移动壳静态托管（`infra/mobile-static.ts`）由组合根以 `remoteTokenProvider` / `mobileStaticHandler` 注入 ConnectionManager——transport 层零 `node:fs` 直用（transport→infra 不建立 import，handler 边界类型在消费侧本地声明、装配点 typecheck 对账）。环境读侧同构居组合根：auth 应答 hostInfo 的主机环境三字段由组合根以 node:os 解析并经 `hostEnvironment` 选项注入 ConnectionManager（appVersion / runtimeId 同为注入）——transport 层零 `node:os` 直用。组合根 `index.ts` 自身的 `resolveRuntimeToken` 文件读取属装配点本地 IO，不在三层约束内。

两个现行落点（判断「代码该放哪层」时照此对齐）：chat-log 活跃路径核对（parentId 祖先链、导航 vs 良性竞争判定、pathVersion 递增、重建快照广播）归 services 层会话服务（`services/session/session-leaf-verify.ts`，经 `SessionChatLogPort` + `getPiEntries` 端口注入；端口入口 = `SessionChatLogPort.verifyLeafAfterReply`，由 `FileLogService` 实装、组合根注入 pi 叶子读 / 广播出口 / 活跃判定），transport 的 `session.history` 路径只交请求快照与窗口参数；快照 reply / `session.snapshot` 推送共用的装配单点（`services/session/session-snapshot.ts`，纯字段投影）由 transport 组装响应与组合根推送时消费（transport 侧按依赖表登记的纯投影值导入例外），不吃业务判定。

---

## 3. 跨切面例外（受控违背「services 不 import infra」）

两类模块可不经 port 直接静态依赖 infra：**logger 类横切关注点**（无业务语义、process-wide 单例）与 **kernel 类纯函数**（无状态、无副作用、无 IO，与 shared 同性质）。为它们定义 port 并注入只会复制无意义间接层。**新增 services→infra import 时的判断准则**：符合上述两类可直接 import 并在本节登记；其余 infra 模块（pi 协议类型、RPC 子进程、有状态/有 IO 的文件操作、安装器）一律经 port。

| # | 模块 | 性质 | services 层消费方 |
|---|------|------|------------------|
| ① | `infra/logger.ts` | 全局日志落盘 + 轮转 + console monkey-patch（terminal-tee），纯横切单例 | quota 族 / migration / rename-session-config 等 8 处 |
| ② | `infra/pi/pi-paths.ts` | kernel 纯路径函数（getSessionsDir/getPiAgentDir/encodeCwd 等，无 IO） | config / extension / session 族 6 处 |
| ③ | `infra/git/git-status-parser.ts` + `infra/fs/ignore-parser.ts` | kernel 纯解析/匹配函数 | git-service / file-service |
| ③b | `infra/crash-log.ts` | 崩溃登记 writer（append-only JSONL + 轮转，best-effort），logger 同类横切 | 死亡/自愈决策点双写登记行 |
| ③c | `infra/mem-pressure.ts` | os 级内存压力即时查询（无状态只读，永不 reject） | startup-reattach（watchdog 链） |
| ③d | `infra/system/git-repo-resolver.ts` | 无状态只读 walk-up 路径解析（fs 只读遍历，无副作用、查询不 reject）；IGitRepoResolver port 已存在，value import 仅为注入缺省实例（sharedRepoObserver 单例 + git-state-service fallback） | git/repo-observer、git/git-state-service |
| ③e | `infra/pi/argv-redact.ts` | **kernel 类纯函数**（无状态、无 IO、无副作用，纯字符串/数组遮蔽）：spawn 日志行与 crash log 摘要出口共用的「日志回显前蔽值」变换 | reap-orphan-pi（crash log 摘要；另一消费方 `infra/pi/rpc-client.ts` 本就在 infra 层） |
| ③f | `infra/crash-correlation.ts` | 崩溃时刻的机器检查侧只读取证查询（无状态只读、best-effort 永不 reject），mem-pressure 同款横切关注点——定义 port 只会增加无意义间接层 | session-service pi crash 登记行（另一消费方 `infra/pi/rpc-client.ts` 本就在 infra 层） |
| ③g | `infra/pi/pi-protocol.ts` + `infra/pi/pi-rejection.ts` + `infra/pi/event-adapter.ts` + `infra/pi/thinking-levels.ts` | **kernel 类纯函数/纯常量门面族**（无状态、无 IO、无副作用）：协议常量与解析（PI_EVENT 事件名词表 + 命令清单解析 + disposition 归一）、拒绝分型文案、结构化字段派生、thinking 档位词表——pi 1.0 对齐设计的 pi 词汇合法持有点清单（翻译层本体），为纯常量/纯函数定义 port 只会增加无意义间接层 | session-delivery-registry（命令识别/拒绝分型/disposition）、event-interpreter（事件名常量）、handoff-service（turn-end 帧）、model-capability（档位词表） |
| ③h | `infra/pi/entry-tree-builder.ts` | **kernel 类纯函数**（无状态、无 IO、无副作用，输入全参数注入的内存数组变换）：entry 树 → Message[] 重建与 segments.json sidecar 回填（backfillConvertedSegments 窗口级组合，单源复用全量路径 backfillSegments 三件套防双轨漂移），为纯内存变换定义 port 只会增加无意义间接层，argv-redact 同裁决形态 | session-history 尾读窗口与 `session/tail-reader-snapshot.ts`（聊天快照 reload 转换链的 segments 回填——`applyReloadTransforms` 调 `backfillConvertedSegments`，2026-12-08 dev-merge-gates branch-review 第 1 轮 dmg-r1-11 补登记；另一消费方全量路径 rebuildHistoryFromEntries 本就在 `infra/pi/entry-tree-builder.ts` 内部） |
| ③i | `infra/pi/turn-index-types.ts` | **kernel 类纯常量 + 纯函数 + 契约类型**（无状态、无 IO、无副作用，文件零 import 语句）：TURN_INDEX_VERSION 常量、turn 边界索引契约接口三件、parseTurnIndexContent 字符串收窄 guard / snapshotToTurnIndexFile / turnIndexFileToSnapshot 纯对象变换 / isUserMessageBoundary turn 边界判定谓词 / exceedsTurnByteBudget 首 turn 豁免+字节预算超界判定，为纯函数定义 port 只会增加无意义间接层，argv-redact / pi-protocol 门面族同裁决形态；同域扫描原语 turn-index-scanner 含文件 IO 不属本豁免，走 ITurnIndexScanner port（services/ports/turn-index-scanner.ts）经构造注入 | turn-index-store（sidecar 读写时的收窄与序列化变换）；session-history + session/history-reader（尾读与索引窗两读链共用的 turn 边界判定与首 turn 豁免+字节预算判定单点） |
| ③j | `infra/pi/prompt-template.ts` | **pi 镜像 kernel 族 + 只读模板文件读取**：parseCommandArgs / substituteArgs 逐字窄镜像 pi dist/core/prompt-templates.js（pi 词汇合法持有点须居 infra/pi，AGENTS.md 规则 5），expandPromptTemplateIfNeeded 仅按 sourceInfo.path 做 readFileSync 只读（与 ③d git-repo-resolver 同族只读形态，无写/无副作用），为镜像纯函数定义 port 只会增加无意义间接层；golden 探针 pi-semantics-bundle-3.test.ts（PS-119 段，原独立文件已并簇）对拍 node_modules 实装 | message-dispatcher（受理段提示模板展开） |

### ④ node:fs 直用——基线债登记（非合规例外）

services 层存量生产文件 value import `node:fs`（实测 45+ 处），与 C-comm-03 目标态存在长期差距——**是未收编的基线债，不是合规形态**。已显式列入清单的代表性文件：`background-task-reaper.ts`、`startup-reattach.ts`、`runtime-checkpoint.ts`；2026-09-20 起增补本分支新增文件：`plan-state-extractor.ts`（session JSONL statSync/readFileSync，同 subagent/workflow-extractor 同族形态）、`gen-stats-store.ts`（stats 存储 existsSync/mkdirSync/readFileSync/readdirSync/rmSync + atomicWrite 落盘）、`import-service.ts`（导入产物目录 mkdir + tmp 落盘 rename + 失败 unlink）、`import-source-external-file.ts`（外部文件扫描 existsSync/readdir + 字节级 copyFile）、`import-source-zcode.ts`（zcode 源存在性 existsSync + 转换产物 writeFile）、`ui-preferences-helper.ts`（ui-preferences.json 读写 existsSync/mkdirSync/readFileSync + atomicWrite 落盘）——同属基线债扩容登记，随 ports 收编统一迁移，不构成新合规形态。2026-09-22 起增补 btw 线会话文件族两文件：`btw-service.ts`（线目录 existsSync/readdirSync/statSync + rmSync 删线目录，删除范围经 isInsideSessionBtwDir 谓词限定该线自己的线目录内）、`btw-fork-exec.ts`（fork 源/线文件 readFileSync + mkdirSync 线目录预建 + 线目录 readdirSync 残留枚举 + rmSync 失败残留删除——删除范围边界 = 基线快照外新增 ∪ pi 握手声明路径（声明须线目录内且非既有文件，三条件详见 data-source-registry §4 ㉓）；RPC 传输机制——LF-only 行分帧 / pending 请求-响应配对表 / get_state 命令帧组装 / stdin 裸写——import 自 @zhushanwen/pi-rpc 跨包协议公共层，协议机制零独立副本：@zhushanwen/pi-rpc 不属 runtime infra 目录、不受三层 port 裁决约束（services 消费先例 = reap-orphan-pi 的 spawn argv 常量单源），消费形态与主 agent rpc-client 同构 + node:child_process spawn）。btw-fork-exec 是 services 层第 5 个进程创建点，且为首次直接 spawn pi 二进制不经 IProcessManager——显式裁决：一次性 fork bootstrap（RPC 握手交付后 stdin EOF 自退，秒级生命周期；全程无信号——issue #80 修复起删除原「`--fork` 落盘后 SIGTERM 收掉」，平台安全由构造保证，不依赖任何平台的信号语义）与进程池的长驻会话模型不匹配，独立 spawn 是有意取舍而非遗漏；出站 env 经 buildOutboundChildEnv（C-proc-09），承载线的进程仍经 IProcessManager 惰性 spawn。长期方案同上：文件操作与 spawn 改经 services/ports 接口注入，随 ports 收编统一迁移。2026-10-02 起增补 workflow 可视化读侧一文件：`session/workflow-run-events-reader.ts`（record JSONL readFileSync/statSync 只读 + 坏行宽容跳过计 warn，同 plan-state-extractor 同族只读形态）。2026-10-05 起增补 运行日志 push channel 读侧一文件：`session/events-projection.ts`（运行日志 事件目录 readdirSync 只读扫目录，attach 冷读全目录路径，同 workflow-run-events-reader 同族只读形态）。2026-10-07 增补模型切换覆盖查询一文件：`session/model-override-query.ts`（覆盖记账磁盘派生视图查询：openSync/readSync/closeSync/statSync 尾块倒序只读 record 事件文件与 run log 的覆盖帧——record 域独立文件非 pi session `.jsonl`，无树结构无活跃路径需求，手写尾读为合理形态；同族 model_change 尾读已随 dmg-r1-5 下沉 `infra/pi/session-model-tail-read.ts`（services 消费经 check_services_infra_import BASELINE_MODULES 登记），本文件因读对象与定位链不同（需 sessionStore 注入解析路径）保留 services 层直读）。同批 `subagent-engine-history.ts` 新增的 node:fs import 已随 model_change 尾读实现下沉 infra 消除，不入登记。2026-10-12 起增补本分支新增文件三个：`session/session-message-count.ts`（session JSONL createReadStream + readline 流式只读消息计数，同 plan-state-extractor / workflow-run-events-reader 同族只读形态）、`session/session-content-cascade.ts`（删主会话级联删除范围：sessionsRoot 全池引用扫描 readdirSync/readFileSync + 子代理族 unlinkSync/rmSync/existsSync，同 btw-service 同族删除范围——删除域直用是级联事务性「删前枚举、失败汇总」形态的载体，ports 收编前维持）、`zcode-provider-sync.ts`（provider 同步副本配置落盘，同 gen-stats-store 同族；该文件已随 provider 镜像同步退役删除，条目随之失效移除）——同属基线债扩容登记，随 ports 收编统一迁移，不构成新合规形态。2026-10-19 起增补本分支新增文件一个：`network-proxy-config.ts`（网络代理配置域：fs 侧 appendFileSync/closeSync/mkdirSync/openSync/readFileSync/readSync/statSync 七个同步函数——ext-config 读侧 readFileSync（RMW 写侧经共享 ext-config-rmw）+ stats JSONL 重置水位追加 / 超限保尾截断的锁内尾读 / 落盘前目录预建，逆序分块冷读经 utils/history-reverse-read，gen-stats-store 同族落盘形态；net 侧 node:net 测试连接两段 TCP 探测——http/https 代理 CONNECT 隧道 + socks5 RFC 1928/1929 握手）。net 是本登记此前未覆盖的新 IO 维度（登记范围原为 node:fs），显式裁决：探测是设置页「测试连接」触发的一次性控制侧诊断动作（单段秒级超时、全路径结束即销毁 socket，非长驻连接），经 port 注入 net 依赖的间接层收益不抵成本，随 ports 收编统一迁移时再评估下沉；fs 侧同属基线债扩容登记，不构成新合规形态。2026-10-20 起增补本分支归档域生产文件三个：`services/archive/archive-paths.ts`（归档单元路径推导 + 簿记扫描与簿记原子写原语：existsSync/readdirSync/readFileSync 只读扫描 + writeFileSync/renameSync/unlinkSync 的 tmp+rename 簿记写入口 writeLedgerAtomic，gen-stats-store 同族落盘形态）、`services/archive/archive-service.ts`（归档域三操作服务：existsSync/mkdirSync/readFileSync/renameSync/rmSync/statSync/unlinkSync/writeFileSync 八函数——归档搬移 renameSync 序列 + 压缩/解压写盘 + 处置删除 + 簿记读写；node:zlib 同文件伴生）、`services/archive/archive-self-heal.ts`（启动自愈：existsSync/readdirSync/readFileSync/renameSync/rmSync/statSync/unlinkSync/writeFileSync 八函数——readdirSync 扫描 + readFileSync/node:zlib 解压回明文位 tmp+rename + 归位删除序列）。三文件同族形态裁决：归档域 = 搬移+原子写+自愈的删除/事务域，事务性「搬移 → 簿记 → 处置」序列的载体，同 btw-service / session-content-cascade 同族理由——文件操作改经 ports 注入会把事务序列拆散进各注入点，ports 收编统一迁移时一并处理。2026-10-22 起增补本分支 workspace 域生产文件两个：`workspace/workspace-service.ts`（defaultSessionDir 幂等 ensureDir mkdirSync——landing「默认会话」固定入口的目录自愈兜底（启动序列已 ensure 一次，此处再 ensure 覆盖启动失败残留 / --data-dir 切换后新目录场景），ensure 失败降级返回空串由前端隐藏入口，非落盘存储形态）、`workspace/recent-workspaces-store.ts`（recent-workspaces.json 持久化存储：loadFromFile existsSync/readFileSync 读 + persistToFile existsSync/mkdirSync 目录预建 + atomicWrite 落盘，gen-stats-store / ui-preferences-helper 同族 JSON 存储落盘形态）——同属基线债扩容登记，随 ports 收编统一迁移，不构成新合规形态。2026-10-23 起增补画布域存储一文件：`canvas/canvas-service.ts`（画布状态唯一权威的持久化载体：events.jsonl 领域事件流 appendFileSync（唯一持久权威 append）+ canvas.json 加速快照 atomicWrite 落盘与读侧 readFileSync/existsSync + events.jsonl 重放读侧 readFileSync + exports 导出产物 writeFileSync + 启动扫描 ext-sessions 树 readdirSync + 画布/exports 目录 mkdirSync + canvasId 碰撞预检 existsSync，node:path join 同文件伴生，gen-stats-store 同族存储落盘形态）——同属基线债扩容登记，随 ports 收编统一迁移，不构成新合规形态。2026-10-25 起增补 retry-rules 域配置读写一文件：`remote-config/remote-retry-rules.ts`（retry-rules ext-config 读侧 existsSync/readFileSync（形状 guard 拒载回落空集）+ atomicWrite 落盘（withFileLockSync 锁内整文件写，该文件唯一写方），gen-stats-store / network-proxy-config 同族配置存储落盘形态）——同属基线债扩容登记，随 ports 收编统一迁移，不构成新合规形态。同目录 `archive-fixture.ts` 为测试 helper（写点全在 mkdtemp tmp 树，vitest 防线白名单内），不计入生产登记。登记期清单中的 `zcode-import/sqlite-access.ts`（db 路径 existsSync 预检）已随 session-reader-shared-core 实施整包迁出 runtime（现居 `packages/zcode-session-source/src/sqlite-access.ts`，脱离本登记域），条目随之移除。`provider-write-proxy.ts` 的插件 manifest 判定数据（npm 包名 / capabilities）经 registry descriptor 透传注入（`PluginDescriptor.pkgName`，scan 装配点直读 package.json 的同源单读——services 层零 node:fs 二次直读），不属本登记域。2026-11-02 起增补本分支新增文件两个：`session/event-interpreter-silence.ts`（静默判定矩阵配置读侧：readFileSync + node:path join——base-tool-enhance ext-config / pi settings 全局+项目 / mcp.json 三配置源只读，缺档与坏值 best-effort 回落，同 plan-state-extractor / workflow-run-events-reader 同族只读形态）、`session/message-dispatcher.ts`（判死强杀死因取证：logs 目录 mkdir + node:path join + node:child_process execFile 进程创建点）。message-dispatcher 的 `execFile('sample', [pid, '2', '-file', path])` 是 services 层不经 IProcessManager 的新进程创建点——显式裁决（btw-fork-exec 先例同型）：sample 是一次性秒级取证（本体 2s 采样 + execFile 10s 墙钟超时，落盘即退），与进程池的长驻会话模型不匹配，独立 execFile 是有意取舍而非遗漏；出站 env 经 buildOutboundChildEnv（C-proc-09），承载会话的进程仍经 IProcessManager，取证失败只 warn 留痕不阻断强杀编排（AX4）。两文件的 config 读侧与 sample 取证随 ports 收编统一迁移，不构成新合规形态。2026-11-03 起增补本分支新增文件两个：`session/turn-index-store.ts`（turn 边界索引 sidecar 存储落盘：mkdirSync/readFileSync/renameSync/statSync/writeFileSync 五函数——turns.json 原子提交（目录预建 mkdirSync + 固定名 turns.json.tmp 写入 writeFileSync + renameSync）与主 JSONL stat 判定 statSync / 索引读侧 readFileSync，gen-stats-store / archive-paths 同族存储落盘形态；同步 fs 是设计「无 await 同步提交段」的内在要求——目录创建、tmp 写与 renameSync 必须在同一同步执行段内完成（取消复检与提交之间不能插入 await），port 化异步注入会破坏该形态）——同属基线债扩容登记，随 ports 收编统一迁移（迁移时须保持无 await 提交段语义），不构成新合规形态。同批另一文件 `session/history-reader.ts`（session 历史读编排的文件读侧：node:fs existsSync（btw 线文件与 segments sidecar 存在性预检）+ fs/promises open+handle.read（索引窗口字节区间有限读）+ readFile（segments sidecar 读），同 plan-state-extractor / workflow-run-events-reader 同族只读形态；承接被删 history-rebuild-cache.ts 的旧文件读侧形态）——同属基线债扩容登记，随 ports 收编统一迁移，不构成新合规形态。2026-12-08 起增补本分支新增文件三个（filelog 尾读族，2026-12-08 dev-merge-gates branch-review 第 1 轮 dmg-r1-11 补登记）：`session/tail-reader.ts`（per-session 尾读器编排：pi 会话 JSONL 的 statSync 文件长度与身份探测、游标推进与快照装配）、`session/tail-reader-file.ts`（尾读文件原语：statSync 预检 + openSync(O_RDONLY|O_NONBLOCK) + fstatSync 复核 + 按游标 readSync 增量读 + closeSync，并导出 readRegularFileSync 共享只读原语）、`session/tail-reader-snapshot.ts`（快照装配：segments.json sidecar 的 statSync 新鲜度判定 + node:path join 定位）——形态一致：pi 会话文件只读尾随（活会话 JSONL + attachment sidecar），写侧零触碰（三文件无任何写 / 删 / 改名 / 建目录调用，无写模式 open），O_NONBLOCK 打开 + fstat 复核是「渲染端可控路径被 FIFO / 设备 / 目录占位时不阻塞事件循环」的守卫；同步逐拍读是该形态的内在要求（每拍游标推进与快照装配在同一同步段内完成，中间不能插入 await），port 化异步注入会破坏该形态。迁移去向 = 随 ports 收编经文件读 port 注入，或整体下沉 `infra/pi`（与 `infra/pi/session-model-tail-read.ts` 尾读族同形态）；迁移完成前本登记作为豁免依据。同族纯解析件 `tail-reader-scan.ts` / `tail-reader-records.ts` / `tail-reader-frame.ts`（node:crypto randomUUID 仅标记行身份）/ `tail-reader-file-index.ts` / `tail-reader-types.ts` / `tail-reader-registry.ts` 无 node:fs 直用，不入登记。判定理由与收编路线：新增 services 代码优先经 port 访问文件系统；存量随 ports 收编统一迁移；迁移完成前，本登记作为架构审查对该形态的豁免依据（防误报为「新增违规」）。2026-12-22 起增补 workflow-next 域一文件：`session/workflow-run-facts.ts`（新域 run log 事实源：runs 目录白名单枚举 readdirSync 只读 + barrel readRunLogEvents/replayRun 折叠，同 workflow-run-events-reader 同族只读形态）——同属基线债扩容登记，不构成新合规形态；收编去向 = runs 目录枚举下沉 infra 经 port 注入（形态同本轮已下沉的 `infra/workflow-next/projection-io.ts`；调用链在 SessionLifecycle / SessionService，随 ports 收编时经构造注入透传）。同批 workflow-next 投影默认 IO（原 `defaultWorkflowNextProjectionIo`）与控制面回执文件读写已下沉 `infra/workflow-next/projection-io.ts` / `infra/workflow-next/action-reply-io.ts`，services 侧只持端口接口（`services/ports/workflow-next-projection-io.ts` / `services/ports/workflow-next-action-reply-io.ts`）由组合根注入，不属本登记域。2026-12-23 起增补本分支新增 fs 只读文件两个：`session/prompt-template.ts`（提示模板展开的正文读侧：readFileSync 只读 client.getCommands() source:'prompt' 条目 `sourceInfo.path` 指向的 .md 模板文件，读失败 fail-open 返回原文按普通消息投递，同 skill-injector 同族只读形态）、`session/session-file-extraction.ts`（record 族异步扫描新增 fs/promises open（openAsync）/stat（statAsync）只读驱动：主线程仅在每块到达后走同一份 LineChunkScanState 切行，await handle.read 即事件循环让出点，只以 'r' 打开、文件无任何写/删/改名/建目录调用，同文件 sync 侧 readFileSync/openSync/readSync/closeSync/statSync 为存量既有形态）——同属基线债扩容登记，随 ports 收编统一迁移，不构成新合规形态；收编去向 = prompt 模板正文读经文件读 port 注入（或随 skill-injector 同族一并下沉 infra/pi），record 族异步只读随文件读 port 收编统一迁移（异步与同步驱动共用同一份切行状态机，迁移须保持该单状态机形态）。逐文件裁决记录 git 可追溯。

---

## 4. ports 接口清单（依赖倒置的载体）

ports 是 services 定义「我需要什么能力」、infra 实现的契约。**实际落点 = `services/ports/` 目录**（pi-engine / config / model / installer / git-executor / git-info / file-change-diff / extension-settings / workspace 等 19 个接口文件），接口签名只用内部类型或 shared 类型，绝不出现 PiXxx。

代表接口（完整定义以 ports/ 目录为准）：

- `IPiEngine`（ports/pi-engine.ts）：pi 引擎交互——prompt/abort/steer/followUp/compact/setModel/getHistory 等；`sendCommand/sendRaw` 逃生口已删除（响应归一下沉）。
- `IProcessManager`：pi 进程池——createSession/destroySession/getClient/onExit。
- `IConfigStore` / `IModelSource` / `IInstaller`：Provider/Skill/Agent CRUD、模型发现、npm/git 安装。

**与 interfaces.ts 的分工**：`interfaces.ts` 是 service 对 transport 暴露的契约（ISessionService 等）；ports 是反方向的——service 对 infra 要求的能力契约。两者并存不冲突。

**内部事件类型**：service 只见翻译后的内部事件（`PiTranslatedEvent` 等），由 infra/pi/event-adapter 从 pi 原始事件翻译而来——这是「断开 PiXxx 泄漏」的关键。子代理原始 stdout 的 tee 与流枢纽（SubagentTee / SubagentStreamHub）同属 pi 行解析与 event-adapter 消费，居 `infra/pi/subagent-tee.ts`（不属 services 白名单）；快照契约 `SubagentTeeStreamState` 定义在 `services/ports/subagent-stream.ts` 纯类型文件，供 `SessionService` type-only 消费并由组合根（`index.ts`）注入 hub 查询闭包。

---

## 5. 验证口径（收尾检查）

- `rg "Pi[A-Z]" services/ transport/` → 应为空（PiXxx 不泄漏出 infra）
- `rg "from '.*infra/" services/` → 仅 §3 登记的受控例外（机器防线 check_services_infra_import.py）
- `pnpm run build:runtime` + `bash scripts/validate-runtime-bundle.sh` + vitest

---

## 一句话总结

runtime 是 pi 引擎的 Node.js 宿主，领域薄、适配重：三层（transport/services/infra）+ ports 依赖倒置断开 PiXxx 泄漏，横切关注点与 kernel 纯函数是仅有的 services→infra 直连例外且须本文件登记。
