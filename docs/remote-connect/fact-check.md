# 事实核查文档：桌面端远程互连 M1（运行 rl-m1）

分类三值：**事实**（已核实，证据 = 文件:行号 或探针输出）、**推断**（合理推导未核实，须登记进「未核实风险」）、**虚构**（无依据臆断——须写明处置并删除依赖它的方案分支）。
纪律：最终设计只准建立在事实上；推断须升级为事实或进「未核实风险」；虚构作废。

本稿状态：扎根第 2 步（D2）定稿。核实方式 = 两路深评核实者并行（甲：外部接口簇 19 条；乙：环境与方案前提簇 9 条）+ 宿主两道亲核（① A5 引用行与源码机械比对一致；② 修正替身后重跑 B2/B1 探针与登记结论一致）。逐条完整证据在运行目录：`.run/tree-plant/rl-m1/d2-甲.md`（含 `d2-甲/source-excerpts.txt` 行号源码摘录与 35 个取证文件）、`.run/tree-plant/rl-m1/d2-乙.md`（含探针日志、ADR 与规则原文粘贴、git 取证）。本表证据列为压缩引用，行号口径 = HEAD 0349b1924（修复前对照行号单独标 `^`）。

## 环境盘点

| 项 | 内容 | 依据 |
|---|---|---|
| 测试入口 | `pnpm test`（node scripts/run-daily-tests.mjs，按域分流） | package.json:17 |
| 类型检查入口 | `bash scripts/pr-pre-merge.sh --skip-tests --quiet`（typecheck 三处 + lint 全仓；lint 步覆盖 docs/ 下的 .mjs，探针已被覆盖实证：eslint.config.mjs 全局 ignores 无 docs/ 条目） | scripts/pr-pre-merge.sh:309 与 eslint.config.mjs:23-89 |
| 真机验证入口 | 项目入口 = verify-taiji 技能（dev 实例后台启动 + CDP 体检 + 证据三件套）；本特性实机 case 的直接入口 = docs/remote-connect/probes/ 探针（直起 runtime 构建产物，main 侧组件经 tsx 进程内驱动），运行前置 `pnpm --filter @taiji/runtime run build` | .agents/skills/verify-taiji/SKILL.md 与 docs/remote-connect/probes/lib.mjs |
| 登记清单（新增测试或探针文件须登记的清单） | 新增 vitest 测试文件登记到域切片（本特性所在域：docs/testing/domain-slices/remote-access.json，同域另含 settings.json 与 sidebar.json 的界面测试；pre-commit 强制）；playwright e2e 登记 docs/testing/e2e-map.json；docs/remote-connect/probes/ 下的探针不在登记看护范围内（e2e 看护根 121 个中 docs/ 下仅 docs/testing/domain-slices/，实跑 `select-affected-e2e.mjs --check --base dev-0.13.8` PASS） | docs/testing/domain-slices/remote-access.json 与 scripts/select-affected-e2e.mjs:70-94 |

## 论据三分类表

论据全文见 design.md「方案依赖的论据清单」。分布：事实 22 条（其中 2 条带部分不符、3 条为「缺陷已修复」的复核）、待裁决 6 条（三要素草案在 `.run/tree-plant/rl-m1/d2-乙.md` 第三节，最终裁决权在用户）。虚构 0 条。证据列 = 可解析引用（全路径:行号），说明列承载结论与偏差；逐条完整取证见 `.run/tree-plant/rl-m1/d2-甲.md` 与 `d2-乙.md`。行号口径 = HEAD 0349b1924（修复前对照行号单独标 `^`）。

| 编号 | 论据 | 分类 | 证据 | 说明 |
|---|---|---|---|---|
| A1 | 桌面 renderer CSP 的 connect-src 硬编码为 self + ws://localhost:*，禁止连非 localhost 的 WS | 事实 | packages/renderer/index.html:37 | 全仓仅此一处应用 CSP；分支未改该文件。B8 已把「CSP 原值未放宽」固化为静态断言 |
| A2 | 桌面 renderer 恒走本地（resolveConnectionMode 按 ipc 注入裁决），远程模式下 core 装配层零改动 | 事实 | packages/core/src/transport/use-connection.ts:478, packages/renderer/src/composables/useConnection.ts:46 | 裁决顺序 mock 优先于 ipc；桌面壳无条件注入 ipc，恒走本地；分支对 packages/core 的 diff 为空。B1 即 renderer 经 localhost 代理端口连接的实机形态 |
| A3 | runtime 是纯 Node 程序，可脱离 Electron 以 --remote-access --port 裸跑 | 事实 | packages/runtime/src/utils/runtime-args.ts:79, docs/remote-connect/probes/lib.mjs:138 | runtime-upstream 五探针全绿（输出存 d2-乙/）；构建产物对 electron 模块的命中仅 1 处注释。边界：插件目录与移动壳托管在裸跑形态未验证 |
| A4 | server 侧鉴权只认 token 不认客户端形态（isAcceptedToken） | 事实 | packages/runtime/src/transport/connection-manager.ts:349, packages/runtime/src/transport/connection-manager.ts:384 | 鉴权只比对 spawn token 与 remote token；无 verifyClient、无 origin 判别。持有有效 token 的任意 WS 客户端可连 |
| A5 | core 快照仲裁以 supervisor seq 为幂等基准（seq ≤ 期望即跳过） | 事实 | packages/core/src/transport/use-connection.ts:297, packages/core/src/transport/__tests__/use-connection-target-arbiter.test.ts | 仲裁原文与宿主亲核①比对一致；仲裁单测通过。例外：failed 态豁免、auth 拒绝抑制态。「迁移 = 窗口重载」依赖同 seq 被跳过 |
| A6 | webContents.send 是 main 到 renderer 推送的唯一出口，可按通道拦截装饰 | 事实 | apps/electron/main/supervisor/runtime-supervisor.ts:366, apps/electron/main/main.ts:333, apps/electron/main/remote-link/send-decorator.ts:47 | RUNTIME_PORT 广播点与装饰器实现 + 4 条单测。推断（已登记）：真实 Electron webContents 上覆盖 send 属性需 GUI 人工验收 |
| A7 | Electron safeStorage 在 macOS 加密可用，密钥由 OS keychain 托管 | 事实 | node_modules/electron/electron.d.ts:11835, apps/electron/main/remote-link/host-store.ts:270 | 官方文档为条件句：macOS 上 Keychain 可用才返回 true；密钥由 keychain 托管。实现有不可用分支（明文兜底 + 告警）。真实 keychain 路径人工验收 |
| A8 | ws 库接收侧自动回 pong，ws.ping() 为协议层帧 | 事实 | node_modules/ws/lib/websocket.js:1251, node_modules/ws/lib/websocket.js:388 | ws 8.21.0 接收侧 autoPong、ping 走协议层帧 + 微探针（ping 一次收 pong 一次）+ 实机 T4/B5 |
| A9 | classifyRuntimeExit 可新增 requested-restart，优先级在 suppressed 之后 | 事实 | apps/electron/main/supervisor/runtime-supervisor.ts:81, apps/electron/main/test/runtime-supervisor.test.ts | requested-restart 分类已落地并接线（消费侧 509-525）；真值表单测 6 条通过，含 stopping/appQuitting 维持 suppressed |
| A10 | REMOTE_TOKEN_HEX64 判据与 server 侧 remote token 生成判据同源 | 事实 | packages/shared/src/remote-access.ts:52, apps/electron/main/remote-access/store.ts:43, apps/electron/main/remote-link/validators.ts:48 | 生成（randomBytes(32).hex）与两处消费引用同一正则；2000 次生成全部匹配，大写/位数/非 hex 反例被拒。大写 hex 被拒见 R13 |
| A11 | atomicWriteJsonFile 支持 mode 与 fsync 选项 | 事实 | apps/electron/main/utils/atomic-write-json.ts:60, apps/electron/main/remote-link/host-store.ts:277 | 签名支持 mode 与 fsync；host-store 以 0600+fsync 调用，实跑产物权限 0600。存量偏差：该工具缺省调用固定 0666（本分支未改，见风险） |
| A12 | auth.result 的 hostInfo 为嵌套形态且是协议 SSOT；main 侧曾读平铺致首连必败（缺陷 F1） | 事实 | packages/shared/src/protocol.ts:2851, packages/runtime/src/transport/connection-manager.ts:363, apps/electron/main/remote-link/frames.ts:46 | 缺陷 F1 已修复（0349b1924）：协议 SSOT 为嵌套 hostInfo，runtime 按嵌套发送，controller 修复后读嵌套；修复前平铺读法见 0349b1924^。修复后 T1/B1 全绿 |
| A13 | ws 的 close/terminate 在连接未建立时异步派发 error；terminateQuietly 摘光监听致未捕获异常（缺陷 F2） | 事实 | node_modules/ws/lib/websocket.js:304, node_modules/ws/lib/websocket.js:1121, apps/electron/main/remote-link/controller.ts:694 | 缺陷 F2 已修复（0349b1924）：CONNECTING 态 close/terminate 走 nextTick 异步 emit error，摘光监听致 uncaught；修复后挂常驻 no-op error 消费者 + readyState 分支（proxy-server 同款）。微探针复现与验证存证 |
| A14 | controller 单测替身发送平铺 hostInfo，与真实 runtime 不一致 | 事实 | apps/electron/main/test/fake-remote-runtime.ts:75 | 替身已嵌套化（0349b1924），与真 runtime 对齐；「替身未从真实源生成」修复后仍成立（手写字面量、无机械对账）——修剪 card-07 的对账点 |
| A15 | 断线退避重连（不限次）是否属 ADR-0190 禁令中的「退避自动恢复」，需裁决 | 事实 | AGENTS.md:85, docs/adr/decisions.md:1331, apps/electron/main/remote-link/controller.ts:567 | 禁令原文在项目 AGENTS.md（非全局）；白名单①只放行「远程网络调用超时」不放行「重试」；仓内先例 6ede17cc1 删除 core ws-client 自动重连。归属待裁决（三要素草案 d2-乙.md 第三节） |
| A16 | requested-restart 的自动重新拉起是否与 ADR-0122 及「意外退出不自动重启」规则冲突，需裁决 | 事实 | AGENTS.md:120, docs/adr/decisions.md:654, apps/electron/main/supervisor/runtime-supervisor.ts:81 | 规则为绝对句「不再有任何自动重启」；盘上 = 有请求的单次拉起（无时间判定、无重试循环）；例外只在代码注释，规则与 ADR 无登记。归属待裁决（三要素草案 d2-乙.md）。另记：本机 restartRuntime 幂等不重启、远端 restart 总杀健康 runtime |
| A17 | e2e 登记表的看护目录不含 docs/ | 事实 | scripts/select-affected-e2e.mjs:70 | 实跑门禁 PASS、对照组未登记文件被红。措辞收窄：docs/ 不是看护根；docs/ 下唯一看护根是 docs/testing/domain-slices/。探针落 docs/remote-connect/probes/ 不触发登记门禁 |
| A18 | 全仓 lint 覆盖 docs/ 下的 .mjs | 事实 | eslint.config.mjs:23, eslint.config.mjs:701 | 全局 ignores 无 docs/ 条目、覆盖 .mjs；实跑探针目录 eslint 退出 0 + 反向对照报错退出 1 |
| A19 | runtime 构建产物是 gitignore 的构建产物，探针运行前须先构建 | 事实 | .gitignore:10, packages/runtime/tsup.config.ts:22 | 构建产物被 gitignore；缺产物对照（沙箱拷贝）五探针全 FAIL。本次已构建（d2-甲/00-runtime-build.txt） |
| A20 | 设计原句的 hostInfo 字段 uptime 与实现的 startedAt 不一致 | 事实 | packages/shared/src/remote-link.ts:60, packages/runtime/src/transport/connection-manager.ts:411 | 设计原句 6 字段（含 uptime）、实现 7 字段（startedAt 且多出 osVersion）；startedAt 消费方仅 frames 校验透传，renderer 零引用；「语义等价」不成立（瞬时值 vs 时长，跨机时钟差进差值）。归属待裁决（三要素草案 d2-乙.md） |
| A21 | 设计原句的「在线/离线状态」在设置页未实现 | 事实 | packages/renderer/src/components/settings/remote-link/RemoteLinkPage.vue:26, docs/remote-connect/baseline/taiji-remote-connect-prototype.html:763 | 设置页行内只有 name/host:port/lastConnectedAt；基准语义 = 当前连接态（点断开即变离线），design.md 目标15 读成可达性——两种读法相反。归属待裁决（三要素草案 d2-乙.md）；基准该行还带延迟 |
| A22 | 服务端「复制连接串」入口的归属是边界歧义 | 事实 | packages/shared/src/remote-link.ts:187, packages/renderer/src/components/settings/remote-access/ConnectionEntrySection.vue:137 | 分支未改服务端面板；M1 清单与裁剪清单均漏登记；8 条新增词条指向不存在的入口，服务端现有「复制链接」产出 http 形态会被客户端 parse 拒绝。归属待裁决（三要素草案 d2-乙.md） |
| A23 | runtime.status RPC 的归属需裁决 | 事实 | packages/shared/src/ipc-channels.ts:293, apps/electron/main/gateway/remote-link-handlers.ts:40 | 盘上无 runtime.status 帧；rl:get-status 是 main 侧链路状态缓存，非 server 侧实时状态；设计文档 §3 标题与 §6/§7 及用户原话不一致。归属待裁决（三要素草案 d2-乙.md） |
| A24 | 需求来源清单登记的第 4 笔提交 SHA 与盘上不一致 | 事实 | .run/tree-plant/rl-m1/d2-乙/git-amend-evidence-A24.txt:1 | reflog 实证为 amend（951d46a55 → 0ef612659，diff 仅 fake-remote-runtime.ts +153）；需求清单已更正（本运行）。宿主裁决「amend 所致、以盘上为准」与盘上事实一致 |
| A25 | 代理与控制器的告警出口是 console.warn，未注入 mainLogger | 事实 | apps/electron/main/remote-link/controller.ts:260, apps/electron/main/remote-link/proxy-server.ts:94, apps/electron/main/logs/main-logger.ts:4 | 告警走裸 console（无成文约定要求 mainLogger——eslint no-console 不辖 main、constraints.json 无规则）；打包版 stdout 无人收集，告警不可追溯（风险 R8）。host-store 另有 8 处 console.error 同性质 |
| A26 | dev-0.13.8 已领先分支 1 笔，评审范围应以合并基为基线（分支真实改动 55 个文件） | 事实 | .run/tree-plant/rl-m1/d2-甲/a26-git-baseline.txt:1 | dev-0.13.8 领先 1 笔；合并基 58ce8429c；三点 diff 63 文件（论据写 55 为修复提交前口径）；两点 diff 混入 dev 侧 10 文件。范围核对按合并基 |
| A27 | config.getTimeout 与 runtime.readiness 有登记无 handler（存量，与本特性无关） | 事实 | packages/shared/src/protocol.ts:486, packages/runtime/test/route-coverage.test.ts:42 | config.getTimeout 与 runtime.readiness 有登记无 handler（豁免注释注明存量与清理待裁）；实机发帧回 unknown_type。登记来自 9caddc1dc6（2026-11-10），本分支仅新增 runtime.restart 一行 |
| A28 | tsx 可在 node 内加载 main 侧无 electron 依赖的 TS 源；runtime-supervisor.ts 不能 | 事实 | docs/remote-connect/probes/controller-e2e.mjs:48, apps/electron/main/remote-link/proxy-server.ts | 七个 main 侧 TS 源 tsx 加载成功；runtime-supervisor.ts 经 mobile-dist.ts 引入链报 electron 无 app 导出。末句不符：classifyRuntimeExit 是导出纯函数，vitest mock electron 后可直接驱动且已有 6 条用例 |

## 外部接口核实表

| 接口 | 形态 | 依据 | case |
|---|---|---|---|
| WS auth 握手（客户端 → server） | 首帧 `{type:'auth', payload:{token}}` → `auth.result` 载荷 `{ok, reason?, runtimeId?, hostInfo?}`，hostInfo 嵌套 RuntimeHostInfo（7 字段） | packages/shared/src/protocol.ts:2851, packages/runtime/src/transport/connection-manager.ts:363, apps/electron/main/remote-link/frames.ts:46 | T1,T2,T5,B1,B2 |
| runtime.restart 帧 | 已认证受理回 ack（id 回填）→ 100ms 后 exit(193)；未认证静默丢弃 | packages/runtime/src/transport/connection-manager.ts:319, packages/runtime/src/transport/connection-manager.ts:455 | T1,T3,B1 |
| WS 心跳（server 判死 + client RTT） | server 每 10s ping、连续 2 次无 pong terminate；client 每 5s ping 测 RTT 入状态推送 | packages/runtime/src/transport/connection-manager.ts:424, apps/electron/main/remote-link/controller.ts:664 | T4,B5 |
| close code 语义（renderer 侧 core ws-client） | 任何关闭码 → failed 终态、不自动重连；1001 额外触发计划内关停文案信号（下游保持连接语义的依据） | packages/core/src/transport/ws-client.ts:495 | B1,B3 |
| upstream_unavailable envelope | 上游未就绪时带 id 的下游 RPC 回 error 信封（id 回填）；无 id 帧静默丢弃 | apps/electron/main/remote-link/proxy-server.ts:315 | B3 |
| safeStorage 三方法 | isEncryptionAvailable / encryptString / decryptString；macOS 条件可用，不可用走明文兜底 + 告警（B1 经 host-store 真实加解密分支，替身注入；真实 keychain 人工验收） | apps/electron/main/remote-link/host-store.ts:270 | B1 |
| webContents.send 装饰挂点 | RUNTIME_PORT 通道拦截装饰（替身 webContents 断言；真实例人工验收） | apps/electron/main/remote-link/send-decorator.ts:47, apps/electron/main/main.ts:333 | B1 |
| classifyRuntimeExit | 纯函数分类（stopping/appQuitting → suppressed；exitCode=193 → requested-restart；否则 crash）；193 的 wire 产生点由 T1/B1 覆盖，函数本身单测 6 条、真实 main 进程行为人工验收 | apps/electron/main/supervisor/runtime-supervisor.ts:81 | T1,B1 |
| atomicWriteJsonFile | (path, data, {mode, fsync}) 原子写（B1 save 路径经 host-store 走真实调用；0600 权限单测断言） | apps/electron/main/utils/atomic-write-json.ts:60, apps/electron/main/remote-link/host-store.ts:277 | B1 |
| parseConnectionString / formatConnectionString | 纯函数；taiji-connect://<host>:<port>/<token>，任一段不合法整串拒绝 | packages/shared/src/remote-link.ts:175, packages/shared/src/remote-link.ts:186 | B7 |
| resolveConnectionMode | mock → ipc → remote 三级裁决；桌面壳恒注入 ipc 故恒 local（B1 的 renderer 经 localhost 代理端口连接即该形态） | packages/core/src/transport/use-connection.ts:478, packages/renderer/src/composables/useConnection.ts:46 | B1 |

每行至少被一条 case 覆盖；safeStorage 真实 keychain 与 webContents 真实例的例外写明并指向人工验收点（design.md 用户可见结果清单）。

## 未核实风险

已消除（留档，修剪攻击者勿重复上报）：

- ~~R1~~（F1、F2、F3 三处缺陷）已修复并有回归：F1/F2 见 0349b1924，F3（上游断开关下游致 renderer 一腿停摆）见 96d1ce482；修复后探针 13 条全绿、main 套件 1475+ 全绿。修复本身经 D2 甲路复核（修复后行号与探针输出存证）。
- ~~R16~~（runProbe 清理不执行）已修复（0349b1924：先清扫再退出），连续多轮探针运行实测进程与目录零残留。
- ~~R7~~（需求清单 SHA 不一致）清单已更正（amend 实证 + 提交序列补全）。
- ~~R10~~（论据未核实）D2 已完成：28 条全部三分类（事实 22、待裁决 6、虚构 0）。

现行未核实风险（评审方与后续里程碑关注点）：

- R2（A15，待裁决）：断线退避重连不限次与 ADR-0190「退避自动恢复」禁令字面冲突；server 心跳判死（2 次无 pong terminate）同时命中「无响应探测判死」形态与白名单①。三要素草案：d2-乙.md 第三节 A15。触发条件：ADR-0190 形态扫描或评审方对规则适用范围提出异议。
- R3（A16，待裁决）：requested-restart 的单次自动拉起与「不再有任何自动重启」绝对句字面冲突，例外未登记进规则或 ADR；退出码作为意图载体使「token 持有者可重启 server runtime」成为 M1 新增的远程可触发中断路径。三要素草案：d2-乙.md A16。触发条件：ADR 审计按形态扫描命中 auto-respawn 事件词。
- R4（A20，待裁决）：hostInfo 的 startedAt 与设计原句 uptime 不一致（另有实现多出 osVersion）；M1 两者都无消费方。三要素草案：d2-乙.md A20。触发条件：连接确认页需要「已运行多久」展示。
- R5（A21，待裁决）：设置页主机列表无「在线/离线」标记；基准语义 = 当前连接态（非可达性），补做需状态快照暴露 activeRecordId + 双侧词条 + 行渲染。三要素草案：d2-乙.md A21。触发条件：用户在设置页找不到当前连接的主机标记。
- R6（A22，待裁决 + 一处 M1 内实际问题）：服务端「复制连接串」入口归属（三收法代价已列）；**M1 内实际问题**：新增 8 条词条指引「在服务器「设置 → 远程访问」复制连接串」，但该入口不存在且服务端现有「复制链接」的 http 形态会被客户端 parse 拒绝——照文案操作必然失败，M1 内至少要把词条改为「手动填写地址与令牌」。三要素草案：d2-乙.md A22。触发条件：用户照词条操作找不到入口。
- R7（A23，待裁决）：runtime.status 是否属「已裁决进 M1」；rl:get-status 是 main 侧缓存、回答不了「server 现在活着吗」。三要素草案：d2-乙.md A23。触发条件：评审方要求状态查询走 server 侧帧。
- R8（A25）：remote-link 告警走裸 console，打包版不可追溯（无成文约定违反，是可追溯性缺口）；改接 mainLogger 是小改动。触发条件：打包版排障需要 remote-link 告警。
- R9（甲-3，推断未复现）：装饰器挂点晚于窗口进入广播名单（main.ts:329-335 在 loadWindowContent 之后挂），远程活跃期若本机 runtime 重启与建窗重叠，窗口可能先收本地快照、后到的同 seq 装饰快照被 core 幂等跳过。触发条件：远程活跃期新建窗口且本机 runtime 恰在重启。恢复动作：复现探针（建窗与 spawn 竞争窗）或把装饰器挂点前移到 webContents 创建即包装。
- R10（甲-4，取舍登记）：裸跑 runtime（无 TAIJI_RUNTIME_ID）不回 hostInfo，controller 判 version-incompatible——开发时手起的 runtime 不能作为桌面端连接目标（connection-manager.ts:358-360 注明的不造残缺形态取舍）。触发条件：开发者困惑手起 runtime 连不上。
- R11（乙-9，文档级）：safeStorage 同步 API Electron 46 起移除（锁定 42.3.3）；macOS 同步调用可能阻塞 main 线程；未签名构建的 keychain 授权反复弹窗——均未在本机实证。触发条件：Electron 升级 / 打包签名变化。
- R12（验收缺口，登记非风险）：存档行为由 host-store 单测覆盖未升格实机 case；外观逐值与 GUI 行为（重载、supervisor 分类、keychain 实加密）为 11 处人工验收点（acceptance.md「人工验收点」）。
- R13（基准口径）：基准第 2 屏表单校验接受大写 hex（正则带 i），实现判据只收小写——细微差异已登记；若用户贴大写 token 被拒，属登记过的判据口径（A10）。

### 编号对照

| 编号 | 含义 |
|---|---|
| A1 至 A28 | 方案依赖的论据（全文在 design.md「方案依赖的论据清单」；分类与证据见本稿三分类表） |
| F1、F2 | 缺陷发现（D1 探针复现）：F1 = hostInfo 嵌套契约漂移致首连必败；F2 = terminateQuietly 异步 error 未捕获。均已修复（0349b1924） |
| F3 | 缺陷发现（D2 乙路）：上游断开时代理关下游致 renderer 一腿停摆。已修复（96d1ce482） |
| R1 至 R13 | 本节「未核实风险」条目（含已消除段引用的旧 R1/R7/R10/R16） |
| T1 至 T5、B1 至 B8 | acceptance.md 的 case 编号（主干真机 / 枝轻量） |
| 目标1 至 目标19 | design.md 目标清单行号 |
| D1、D2 | 扎根阶段两步：D1 出卷（种子种下）、D2 论据核实 |
