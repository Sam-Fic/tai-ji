# D2 论据核实（合并稿）

> 运行 `chat-log-filelog`。基线 = 合并提交 `61d36addd`（dev-0.13.8 并入 `fix-chat-duplicate-msg`）；pi 实装 = `node_modules/@earendil-works/pi-coding-agent` 1.0.0（下文 `dist/` 均指该包的 `dist/`，省略前缀）。核实日 2026-12-01。
> 本文是 D2 的结论正典：每条论据的分类、每条虚构的处置、每条未核实风险的去向都以本文为准；原文粘贴与探针输出在分册。设计文档（`design.md` / `api.md` / `acceptance.md`）已按本文 §4 / §5 的处置修订，逐条登记在 `design.md` 文末「修订记录」。

## §0 文档地位

| 项 | 内容 |
|---|---|
| 本文 | `fact-check.md` = D2 核实结论的正典（canonical）：分类、计数、处置、冲突清单以本文为准 |
| 证据正文 | 三份分册 `fact-check.parts/interfaces.md`（接口簇）、`fact-check.parts/environment.md`（环境簇）、`fact-check.parts/premises.md`（前提簇）。本文引用格式「见分册 §N」= 对应分册的章节号；行级编号（I-xx / V-xx / E-xx / FL-xx / R-x）与分册一致 |
| 探针输出 | `fact-check.parts/probe-{interfaces,environment,premises}/`，已被 `.gitignore` 忽略（含本机绝对路径，不入库）；探针脚本与输出索引见各分册末尾 |
| 分册与本文冲突时 | 以本文为准；本文未覆盖的分册内容（原文粘贴、完整探针数字）仍有效 |
| 下游读者 | `design.md`「方案依赖的论据清单」备注列、`design.md`「修订记录」、root 门禁（宿主跑）、修剪与实现环节 |

三分类口径（三簇一致）：**事实 / 已核实**（读到源码或跑过探针）/ **推断**（合理推导未核实，单列 §5）/ **虚构 / 推翻**（无依据或与现状相反，处置见 §4）。环境簇的「隐含主张」= 登记原文没有逐字这样写，是其表述自然带出的读法。

## §1 环境盘点四行

转录自 `sources.md` §四（2026-12-01 于合并提交 `61d36addd` 后核实；runner 调用形态一行宿主已按环境簇实测改写），每行附 D2 环境簇实测结论（见分册 environment §1）。

| 行 | 登记内容（转录） | D2 环境簇实测结论 |
|---|---|---|
| 1 测试入口 | 子包 vitest：`pnpm --filter @taiji/shared\|@taiji/core\|@taiji/runtime\|@taiji/ui exec vitest run src`（运行配置 testCommand 已装配）；运行配置另有 testTimeoutMs 900000 | 「已装配」只对命令形态成立。配置原样的第 5 分片 `@taiji/renderer` 是空操作（包名实为 `@taiji/frontend`，pnpm 打印「No projects matched the filters」后 exit 0），renderer 测试被静默跳过——宿主已修正为实名（E-02）。七分片实测 passed 数与耗时（探针 `shards-summary.log`）：shared 68 文件 / 1065 用例 / 2.12 s；core 119 / 3116（+4 todo）/ 5.12 s；runtime 三目录 76 / 2327（+8 skipped）/ 7.47 s；ui 46 / 664 / 6.95 s；renderer（包名修正对照）151 文件 / 3489 用例 / 24.35 s；mobile-renderer 40 文件 / 384 用例 / 8.12 s；host-internals 4 / 35 / 0.95 s。修正后整链约 55 s，远小于 testTimeoutMs。环境簇实测时 renderer 2 例、mobile-renderer 1 例失败，均为陈旧断言（`useSidebar.test.ts:173`、`useGlobalShortcuts-forward-keys.test.ts:480`、`chat-screen.test.ts:282`），已由宿主修复转绿〔renderer 3489/3489、mobile 384/384〕。runtime 分片原三前缀漏 `src/transport/`（11 个测试文件）——宿主已追加 `src/transport`；`src/__tests__/`（65 个）未纳入。**已知残余**：每段 `\| tail -n 6` 在 runtime 分片看不到 `Test Files / Tests` 汇总行（汇总后仍有 `A1 PASS…A24 PASS` 与 JUNIT 行占满窗口），仅观测性，不阻断（E-04） |
| 2 类型检查入口 | 子包 `typecheck` 脚本（shared/core/runtime 用 tsc，ui/renderer/mobile-renderer 用 vue-tsc）；运行配置 typecheckCommand 装配四包 | 脚本形态 = 事实（E-07）。「装配四包」与配置不符：配置有 7 个过滤名（六过滤链 + host-internals），renderer 同样因包名错被跳过——宿主已修正为 `@taiji/frontend`（E-08 / E-09）。基线全绿（E-10）。耗时三个数字：配置原样链 27.31 s + host-internals 3.77 s；包名修正链 29.5 s。逐包分解：shared 1.85 s / core 3.77 s / runtime 15.42 s / ui 5.21 s / renderer 8.43 s / mobile-renderer 4.23 s / host-internals 3.77 s。任务书记「三段」，配置实际两段（一条六过滤链 + host-internals `exec tsc`）。`sources.md` 本行「装配四包」未同步（不在本次可写范围） |
| 3 真机验证入口 | `.agents/skills/verify-taiji/`（剧本经 runner 驱动：`node <verify-taiji>/run.mjs` 或仓内薄壳 `e2e/chat-log/*.mjs`；直接 `node <scenario>.mjs` 是假绿——剧本只导出 meta 与 run(ctx)，直跑退出码 0 零断言〔D2 环境簇实测〕；退出码 fail=1 / degraded=0，verdict.json 落 artifactsDir）+ `select-affected-e2e` 选择受影响 case；原运行已交付 10 个 chat-log 真机场景（e2e/chat-log/ ↔ verify-taiji/scenarios/chat-log-*.mjs ↔ e2e-map 登记） | 目录、退出码主语义、verdict 落点、10 场景三向对应均为事实（E-12～E-15）。原登记「`node <scenario>.mjs`」= 虚构：直跑 exit 0、输出 0 字节（E-11），宿主已改写本行（runner 假绿修正）。补全：`--strict` 时 degraded=2，参数非法 / scenario 不存在 = 2；`select-affected-e2e` 默认 base `origin/main` 是陈旧 ref（仓库只有 `github` remote），范围核对须显式 `--base`；e2e-map CHATLOG 域实为 12 条 rule（10 条 L2.5 + 2 条 L1，第 12 条唯一 `ci.runnable: true`），10 指真机场景数 |
| 4 新增测试或探针文件须登记的清单 | `docs/testing/e2e-map.json`（校验 `node scripts/validate-e2e-map.mjs`；pre-commit `--staged` 防漏登记）、`docs/constraints.json`（`node scripts/validate-constraints.mjs`）、`docs/architecture/data-source-registry.md`、`scripts/check-session-hidden-surface.mjs`（hidden 字段登记）、`.githooks/check_platform_divergences.py`（平台分支登记）；pre-commit 全量门禁在提交时强制 | 六项全部在场且基线绿（E-20～E-26）。四登记脚本实测：`validate-e2e-map.mjs` exit 0 / 0.052 s（245 条 rule）；`validate-constraints.mjs` exit 0 / 0.047 s（168 条）；`check-session-hidden-surface.mjs` exit 0 / 0.371 s；`check_platform_divergences.py` exit 0 / 0.056 s；另 `select-affected-e2e.mjs --staged` 0.055 s、`--check` 0.175 s（117 / 245）。pre-commit 接线位置已定位，生效钩子与 HEAD 的 `install-hooks.sh` 内嵌主体逐字节一致（E-26）。两处语义精确化：`--staged` 防漏登记归属 `select-affected-e2e.mjs`（E-21）；`check-session-hidden-surface.mjs` 的职责是会话 `hidden` 字段退场 + `surface` 读取点白名单，新增代码出现名为 `hidden` / `surface` 的键或属性访问即红（E-24）。清单外三项与设计直接相关的机检：`check-pi-semantics.mjs`（新增四条登记须过门禁）、`check-chat-log-completeness.mjs`（C-state-24 的 hook）、`check-cross-process-literals.mjs`（U1 恢复写入必经）（E-31） |

环境事实（root 应带上）：pi 1.0.0 三重一致（`node_modules` 包版本 = `1.0.0`；`<workspace>/.pi-binary-cache/` 含 `pi-1.0.0-darwin-arm64`；`scripts/prepare-pi-resources.sh:17` `PI_VERSION="${1:-1.0.0}"`；根 `package.json:41` 与 `packages/runtime/package.json:37` 均精确版本）（E-27）。

## §2 外部接口核实表

转录接口簇 §1 全表（46 条，全部为事实；原文粘贴见分册 interfaces §1 同编号行）。路径约定：`dist/` = `node_modules/@earendil-works/pi-coding-agent/` 下；taiji 源码省略仓库根。覆盖 case 引 `acceptance.md` 的 F-* 编号。

| # | 接口 | 形态 | 证据（文件:行号） | 覆盖 case |
|---|---|---|---|---|
| I-01 | pi 公开事件 `message_end`（stdout 帧） | `_handleAgentEvent` 先发扩展事件，再同步调用全部监听者 | `dist/core/agent-session.js:736`、`:638-639` | F-C5, F-C1, F-I1 |
| I-02 | stdout 帧序列化 | RPC 模式监听者调用 `output(toJsonEvent(event))`；`message_end` 原样透传 | `dist/modes/rpc/rpc-mode.js:266`、`:29`；`dist/modes/rpc/jsonl.js:10`；`dist/modes/json-event.js:17-18` | F-C5 |
| I-03 | stdout 写入时序 | 字符串同步生成；写入管道经 promise 链延后 | `dist/core/output-guard.js:71` | F-C5, F-C3 |
| I-04 | pi 文件追加（普通消息） | `appendMessage(event.message)` 同步落盘 | `dist/core/agent-session.js:750`；`dist/core/session-manager.js:812`、`:803`、`:827-836` | F-C5, F-R1 |
| I-05 | pi 文件追加（custom 消息） | 四个字段被复制进另一形状的 entry；文件行无 `message` | `dist/core/agent-session.js:743`；`dist/core/session-manager.js:947-957` | F-C5, F-R1 |
| I-06 | pi 静默追加的 `message` 行（bashExecution） | 直接 `appendMessage`，不发 `message_end`；流式期间缓存到级联结束 | `dist/core/agent-session.js:3102`、`:3130`、`:3086` | F-R1, F-R3, F-C5 |
| I-07 | pi 会话文件 entry 类型全集 | 11 种联合成员 + `session` header 共 12 种 type；不存在 `bash_execution` 类型 | `dist/core/session-manager.d.ts:128`；`dist/core/session-manager.js:866` | F-R1, F-R2 |
| I-08 | pi entry id 形态 | 8 位十六进制随机串；`uuidv7` 只用于会话 id | `dist/core/session-manager.js:23`、`:13` | F-I1 |
| I-09 | pi RPC `get_entries` | 先全量过滤复制，再 `findIndex`，再 `slice`；返回含 `leafId`；`since` 找不到即报错 | `dist/modes/rpc/rpc-mode.js:505-513`；`dist/core/session-manager.js:1108`、`:1098` | F-C5, F-N1 |
| I-10 | runtime 调 `get_entries` 的入口 | 现成方法，`since` 可选；撤回流程已无 `since` 全量调用 | `packages/runtime/src/infra/pi/rpc-client.ts:1041-1042`；`packages/runtime/src/services/session/revoke-orchestrator.ts:124` | F-C5, F-S3 |
| I-11 | pi RPC `message_update` 形态 | 出口只留 `usage` 与 `assistantMessageEvent`，`partial` 被剥离 | `dist/modes/json-event.js:23-27`、`:13` | F-C10 |
| I-12 | runtime 消费 `message_update` 的字段 | 只读 `event.assistantMessageEvent` 的 `type` / `delta` / `contentIndex`；顶层 `usage` 未读 | `packages/runtime/src/infra/pi/event-adapter.ts:191`、`:199`；`packages/runtime/src/infra/pi/pi-protocol.ts:217-218` | F-C10, F-P1 |
| I-13 | 在途内容是否经 RPC 可得 | 不可得：循环上下文是状态数组的拷贝；`get_state` 不含 `streamingMessage`；`get_messages` 只含已完成消息 | `node_modules/@earendil-works/pi-agent-core/dist/agent.js:299`、`:403-405`；`dist/modes/rpc/rpc-mode.js:357`（字段 `:346-358`）、`:535`；`dist/core/agent-session.js:1176` | F-C10 |
| I-14 | pi 树导航入口 | RPC 命令清单无导航；仅扩展命令上下文 `ctx.navigateTree`，`label` 可选 | `dist/modes/rpc/rpc-mode.js:240-245`、`case` 清单 `:298-540`；`dist/core/extensions/types.d.ts:306-312` | F-C5, F-S3 |
| I-15 | pi 无标签导航的文件与事件表现 | 只改内存 `leafId`；`session_tree` 只发扩展运行器，不进公开事件 | `dist/core/session-manager.js:1165`；`dist/core/agent-session.js:3297`、`:3308` | F-C5 |
| I-16 | pi 带标签导航 | `appendLabelChange` 追加 `label` 行，`parentId` = 导航后的叶子 | `dist/core/session-manager.js:1038-1046`；`dist/core/agent-session.js:3301` | F-S3, F-C5 |
| I-17 | pi 整文件改写 `_rewriteFile` | 三处调用点：空文件初始化、版本迁移、派生新会话文件 | `dist/core/session-manager.js:678`、`:723`、`:1283` | F-C5 |
| I-18 | pi 扩展装载范围 | taiji 启动 pi 恒带 `--no-extensions` + 白名单 `--extension` | `packages/pi-rpc/src/spawn-args.ts:39`；`packages/runtime/src/services/reap-orphan-pi.ts:210` | F-S1, F-C5 |
| I-19 | host-internals `__taiji_nav__` | 全仓唯一 `ctx.navigateTree` 调用，带标签 | `extensions/taiji/host-internals/src/host-commands.ts:67` | F-S3 |
| I-20 | runtime transport `session.history` | async；两条路径：日志快照同步回复 / 文件直读 `await getHistory` | `packages/runtime/src/transport/session-message-handler.ts:838`、`:852`、`:886`、`:898-914`、`:866-883`；`packages/shared/src/protocol.ts:1159` | F-T1, F-C3, F-N1 |
| I-21 | WS 请求分发方式 | 逐帧并发，不等待上一条处理完 | `packages/runtime/src/transport/connection-manager.ts:252`；`packages/runtime/src/transport/server.ts:765` | F-C3, F-T1 |
| I-22 | runtime transport `session.subscribe` | 请求 `{ sessionId, fromSeq?, reason? }`；reply 含 `snapshot / stateSnapshot / lastSeq / gap / records / epoch / watermark / inflight / notices / noticeDiagnostics / fileChanges`；方法体现状无 await | `packages/runtime/src/transport/session-message-handler.ts:1122`、`:1136`、`:1155-1156`、`:1181-1196` | F-T2, F-C2, F-C7 |
| I-23 | runtime transport `notice.append` | 仅允许 `mobile-action`；要求日志已建立（epoch > 0）；reply `{ sessionId, seq, epoch, key }` | `packages/runtime/src/transport/session-message-handler.ts:1223`、`:1241`、`:1253-1258` | F-R3 |
| I-24 | runtime transport `client.ack` | 水位 = 总线 seq；转给 bus 出站合并层 | `packages/runtime/src/transport/session-message-handler.ts:1275`；`packages/core/src/coordination/subscription-state.ts:47` | F-K1 |
| I-25 | runtime transport `body.subscribe` | 读 `chatLog.blockText`（待删除模块的 `InflightTracker`） | `packages/runtime/src/transport/session-message-handler.ts:1288` | F-P4 |
| I-26 | runtime transport `session.logDump` | 请求只有 `sessionId`；reply = `chatLog.dump()` | `packages/runtime/src/transport/session-message-handler.ts:1206-1207` | F-R1 |
| I-27 | runtime 翻译层 `handleMessageEnd` | 允许 role 集合不含 custom（custom 走 `customType` 判定）；不改消息体，只加外层 `entry` 包装与 payload 字段 | `packages/runtime/src/infra/pi/event-adapter.ts:1304`、`:1366-1371`、`:1378`；`packages/runtime/src/services/session/event-interpreter.ts:897` | F-C5, F-C6, F-I1 |
| I-28 | runtime 翻译层 `handleEntryAppended` | 两种产物：`chat-log-entry`（入日志，不广播）+ `record-entry-appended`（仅 `type:"custom"`，触发派生缓存失效） | `packages/runtime/src/infra/pi/event-adapter.ts:1705`、`:1706-1707`；`packages/runtime/src/services/session/event-interpreter.ts:946` | F-R1, F-R2 |
| I-29 | runtime `handleMessageStart` | user / system / toolResult / custom 的分流点 | `packages/runtime/src/infra/pi/event-adapter.ts:1211` | F-T1（适用性表 ③） |
| I-30 | 交互层对 `session-log/` 的依赖 | `delta-batch-bus.ts` 值引用 `session-log/config.js`；`InflightTracker` 定义在 `session-log.ts`；`BlockTextTracker` 在 `session-log/` 之外 | `packages/runtime/src/services/message-bus/delta-batch-bus.ts:12`；`packages/runtime/src/services/session-log/session-log.ts:172`；`packages/runtime/src/services/session/event-interpreter-block-tracker.ts:13` | F-S1, F-P1, F-C10 |
| I-31 | core store `applySnapshotTo` | 快照五规则；行区间 537-615 | `packages/core/src/domain/chat/store.ts:537`；规则行区间：prepend 542-547 / ③ 548-560 / ② 561-567 / ④ 568-575 / ①簿记 576-582 / inflight 583 / 回合在途 587 / fileChanges 592-594 / notices 599-601 / ⑤ 602-612 | F-C3, F-C1, F-M1 |
| I-32 | core store `applyRecord` / `applyRecordAt` | 门控在 `applyRecord`（716-778）；`applyRecordAt`（781-785）只做派发 + 登记 + 推进 | `packages/core/src/domain/chat/store.ts:781-785`、`:731`、`:747`、`:769` | F-C4, F-M1 |
| I-33 | core 折叠状态类型 | 六字段；无待缺缓冲字段 | `packages/core/src/domain/chat/store-types.ts:58-63`、`:51` | F-C4 |
| I-34 | core `reconcileHistory` | 四参（第四参可选） | `packages/core/src/domain/chat/store.ts:856` | F-C11 |
| I-35 | core 入站缺口判定三函数 | 以总线 seq 为基线 | `packages/core/src/coordination/route-inbound.ts:207`；`packages/core/src/coordination/subscription-state.ts:227`、`:327`、`:535` | F-C2, F-S2 |
| I-36 | core `Message` 类型关键字段 | `id` / `timestamp` / `piEntryId` / `durableKey` | `packages/shared/src/message.ts:802-803`、`:826`、`:926`、`:938` | F-I1 |
| I-37 | 重载路径 `Message.id` 来源 | `baseId` = entryId 或下标派生；`taijiMsgId` 只进 `durableKey` | `packages/core/src/domain/chat/apply-entry-convert.ts:396`、`:383-385` | F-I1 |
| I-38 | `taiji.client-msg-id` 读者 | 旧形态兼容读：`buildClientUuidMap`；新形态：`buildClientUuidMapFromMessages`；合并后只喂 `backfillSegments`（改 `content`） | `packages/runtime/src/infra/pi/entry-tree-builder.ts:89-92`、`:117-124`、`:214-219`；`packages/runtime/src/services/session/revoke-orchestrator.ts:187` | F-I1, F-R3 |
| I-39 | host-internals msg-id-mapper（当前合并版） | custom entry 写入已退役；只留 `input` 钩子与待处理槽 | `extensions/taiji/host-internals/src/msg-id-mapper.ts:15-16`、`:48` | F-I1, F-S1 |
| I-40 | host-internals msg-id-mapper（dev-0.13.8 版） | 写入延后到 user `message_end` 之后的下一个钩子；`userEntryId` 取那时的 `getLeafId()` | `git show dev-0.13.8:extensions/taiji/host-internals/src/msg-id-mapper.ts` 第 104-107 行、第 52 行、第 102 行 | F-I1 |
| I-41 | 身份写入侧静态扫描 | 两项检查断言零写入；恢复 `taiji.client-msg-id` 写入会转红 | `packages/core/probes/chat-log/static-scan.mjs:259`、`:261`、`:300` | F-S1 |
| I-42 | renderer 重同步入口 | 桌面侧栏四处注册、`startEntryHistoryPull`、`refreshHistory`；mobile `connected` watch；btw 回放 | `packages/renderer/src/composables/features/sidebar/useSidebar.ts:568`（另 `:573` / `:580` / `:587`）；`packages/core/src/domain/session/use-session.ts:435`、`:374`、`:513`；`packages/mobile-renderer/src/App.vue:217-218`；`packages/renderer/src/stores/btw-replay.ts:7` | F-T1, F-T2, F-C11 |
| I-43 | 回合在途相位集合 / occupancy | 相位类型在 shared 协议；message-bus 该区间只是键映射登记 | `packages/core/src/domain/chat/derive-status.ts:54`；`packages/shared/src/protocol.ts:3094`；`packages/runtime/src/services/message-bus/message-bus.ts:285` | F-C8, F-R3 |
| I-44 | runtime 启动 reattach | WS listen 后并行启动，不等待 | `packages/runtime/src/index.ts:1896`、`:1812` | F-T2（适用性表 ②） |
| I-45 | runtime 既有文件活跃路径读取 | 假设文件尾即叶子；`computeActivePathEntries` 需要全量 entry | `packages/runtime/src/infra/pi/session-file-utils.ts:632`、`:648` | F-C5 |
| I-46 | `notice.append` RPC 注册行 | 适用性表 ③ 引用 | `packages/runtime/src/transport/session-message-handler.ts:281` | F-R3（适用性表 ③） |

## §3 论据核实记录

按簇三小节汇总，每行：编号 / 分类 / 结论一句话 / 证据指针。原文粘贴与完整数字见分册对应章节。

### §3.1 接口簇（分册 interfaces §2，V-01～V-46）

计数：核实 46 条——事实 39 / 推断 0 / 虚构 7（V-02、V-08、V-09、V-15、V-22、V-41、V-42）；推断类单列分册 §3（INF-01～10，合并表见本文 §5）。

| 编号 | 分类 | 结论一句话 | 证据指针 |
|---|---|---|---|
| V-01 | 事实（静态断言 + 探针） | FL-10 对 role ∈ {user, assistant, toolResult, system} 成立：stdout 帧 `message` 与文件行 `message` 是同一对象在同一同步段内的两次 `JSON.stringify`，文本相同 | 分册 §2 V-01；`agent-session.js:736` → `:638-639` → `rpc-mode.js:266` → `:29` → `jsonl.js:10` → `agent-session.js:750` → `session-manager.js:812`；探针输出第 6-26 行 |
| V-02 | **虚构** | `custom_message` 文件行没有 `message` 字段，不能按「role + 内容摘要」配对；须按 `{customType, content}` 两侧分别取值 | 分册 §2 V-02；`agent-session.js:743`、`session-manager.js:948-957`；探针输出第 28-36 行 |
| V-03 | 事实 | runtime 在 `handleMessageEnd` 出口不改写消息体；摘要取原始解析态消息体即与文件行一致 | 分册 §2 V-03；`event-adapter.ts:1366-1371`、`event-interpreter.ts:897` |
| V-04 | 事实（形态 + 成本探针） | `get_entries{since}` 开销与条目数基本无关：万条会话 `getEntries()` p50 0.069 ms / p99 0.153 ms，返回体恒 108 字节；全量序列化万条 5.99 MB / 4.86 ms | 分册 §2 V-04；探针输出第 41-79 行 |
| V-05 | 事实 | `message_update` 在出口被改写成纯增量，`partial` 被剥离 | 分册 §2 V-05；`json-event.js:23-27`、`:13` |
| V-06 | 事实 | runtime 只读 `event.assistantMessageEvent` 的 `type` / `delta` / `contentIndex`，顶层 `usage` 未读 | 分册 §2 V-06；`event-adapter.ts:191`、`:198-235` |
| V-07 | 事实 | 在途内容不经任何 RPC 暴露，三态中的「未知」有必要 | 分册 §2 V-07；`agent.js:299`、`:403-405`；`rpc-mode.js:346-358`、`:535`；`agent-session.js:1176` |
| V-08 | **虚构** | FL-23 调用点清单里除 `host-commands.ts:67` 外全是注释命中；实际调用仅一处，带标签 `taiji:revoked` | 分册 §2 V-08；全仓 grep `\.navigateTree(` 只两处（调用 + 其单测 `__tests__/agent-ext.test.ts:15`） |
| V-09 | **虚构** | pi 1.0.0 RPC 无导航命令（`case` 清单 33 个命令无 navigate）；`navigateTree` 只经扩展命令上下文，`label` 可选 | 分册 §2 V-09；`rpc-mode.js:298-540`、`:240-248` |
| V-10 | 事实 | `navigateTree` 对每个扩展命令上下文都暴露（`options` 原样透传）；已装载集合 = taiji 白名单 | 分册 §2 V-10；`rpc-mode.js:230`、`agent-session.js:2627`、`runner.js:343`、`:739-741` |
| V-11 | 事实 | 导航结束只向扩展运行器发 `session_tree`，无 `this._emit`，stdout 无事件 | 分册 §2 V-11；`agent-session.js:3307-3313`、`:3315` |
| V-12 | 事实 | dev-0.13.8 以 `pi.appendEntry` 写映射，写入时点在 user `message_end` 之后的下一个钩子，`userEntryId` 取 `getLeafId()` | 分册 §2 V-12；`git show dev-0.13.8:…/msg-id-mapper.ts` 第 104-107 行、第 114-122 行、第 126-129 行、第 102 行 |
| V-13 | 事实 | 当前合并版已删写入路径，只含 `input` 钩子与 `takePendingClientUuid` | 分册 §2 V-13；`msg-id-mapper.ts:13-16`、`:87-102`、`:73-77` |
| V-14 | 事实 | `buildClientUuidMap` 读两源并合并（后者优先）；读者四处；投递回执的匹配依据未核 | 分册 §2 V-14；`entry-tree-builder.ts:89-106`、`:117-127`、`:133`、`:196-222`；`revoke-orchestrator.ts:182-195`；`apply-entry.ts:775` |
| V-15 | **虚构** | 「经现有 `buildClientUuidMap` 得 `u-<clientUuid>`」不是现有行为：映射只回填 `content` 不改 `Message.id`；映射值自带 `u-` 前缀，再拼会成 `u-u-` | 分册 §2 V-15；`entry-tree-builder.ts:219`、`apply-entry-convert.ts:396`、`:458`、`msg-id-mapper.ts:48` |
| V-16 | 事实（→ INF-06） | 恢复 `taiji.client-msg-id` 写入后 `static-scan.mjs:259` / `:300` 两项零写入检查必红 | 分册 §2 V-16；I-41 |
| V-17 | 事实（32） | 原运行 `api.md` 第 102～133 行为 32 个数据行；新 `api.md` 同为 32 行；基线「31 行」为误计 | 分册 §2 V-17 |
| V-18 | 事实 | `handleSessionHistory` 为 async，窗口读经 `getHistory`；请求另含可选 `reason` | 分册 §2 V-18；`session-message-handler.ts:838`、`:886`；`protocol.ts:1159` |
| V-19 | 事实（可达） | 连接层逐帧并发分发；新设计每次快照都有 await，reply 乱序成为主路径，规则 1 陈旧快照拒绝是主防线 | 分册 §2 V-19；`connection-manager.ts:252`、`server.ts:765` |
| V-20 | 事实（→ INF-05） | `session.subscribe` 现状「注册到 reply 无 await」不变量被共用装配函数里的 `await get_entries` 打破 | 分册 §2 V-20；`session-message-handler.ts:1155-1156`、`:1136`、`:1181` |
| V-21 | 事实 | `applySnapshotTo`（537-615）承载快照五规则 | 分册 §2 V-21；I-31 |
| V-22 | **虚构**（两点） | 待缺缓冲不存在（已删除）；记录门控与纪元分支在 `applyRecord`（716-778），`applyRecordAt`（781-785）只有派发 + 登记 + 推进 | 分册 §2 V-22；`store-types.ts:51`、`:58-63`；`store.ts:709`（过期注释）、`:716-778` |
| V-23 | 事实（四处全部命中） | 适用性表四处证据引用全部命中 | 分册 §2 V-23 |
| V-24 | 事实（代码序）/ 推断（端到端，→ INF-01） | stdout 写入回调在同步段结束后才执行，文件追加在同一同步段内同步完成；runtime 实际观测先后未做运行期探针 | 分册 §2 V-24；`output-guard.js:71`、`session-manager.js:812` |
| V-25 | 事实 | `_rewriteFile` 三处调用点均不在流式过程中 | 分册 §2 V-25；I-17 |
| V-26 | 事实（一处表述不准） | `event-adapter.ts:1311` / `:1314` 原文一致；「uuidv7」是源码注释漂移，entry id 实为 `randomUUID().slice(0, 8)` | 分册 §2 V-26；`session-manager.js:23`、`:13` |
| V-27 | 事实（行号）；共用性未核实（→ INF-07） | `turn-index-store.ts:146` / `:275` / `:317` 行号一致 | 分册 §2 V-27 |
| V-28 | 事实 | `pickWindowRange` 按 limitTurns / maxBytes 选窗 | 分册 §2 V-28；`history-reader.ts:159` |
| V-29 | 事实（调用行）；窗口未核实（→ INF-08） | `runStartupReattach` 在 WS listen 后并行启动 | 分册 §2 V-29；`index.ts:1896`、`:1812` |
| V-30 | 事实（行号） | 三个入站缺口函数以总线 seq 为基线，第二参名为 `fromSeq` | 分册 §2 V-30；I-35 |
| V-31 | 事实 | runtime 已 import core `apply-entry` 群（类型引用） | 分册 §2 V-31；`message-converter.ts:33` |
| V-32 | 事实（产点与消费点枚举；→ INF-09） | 四个 live 专任帧各自的产点、消费点与对应文件行类型已枚举；退役清单定稿属设计裁决 | 分册 §2 V-32；`event-adapter.ts:1270`、`registry.ts:780` / `:817` / `:844` / `:776`、`event-interpreter.ts:863`、`event-interpreter-model-change-record.ts:79`、`event-interpreter-compaction-record.ts:93`、`event-interpreter-compaction.ts:184`、`bash-dispatcher.ts:410`、`useChat.ts:879` |
| V-33 | 事实 | `entry_appended` 在 runtime 的三项职责中，chat 记录退役后其余两项不受影响 | 分册 §2 V-33；`event-adapter.ts:1699-1709`、`event-interpreter.ts:946`、`:948-954`、`:1832` |
| V-34 | 事实 | toolResult 双喂的幂等由 `deliveredToolResultIds` 承接 | 分册 §2 V-34；`apply-entry.ts:136`、`:152` |
| V-35 | 事实（关键字段行号；全量逐字段未做） | `Message` 关键字段行号确认 | 分册 §2 V-35；I-36 |
| V-36 | 事实（→ INF-06 同类：迁移是删除的前置条件） | `InflightTracker` 在待删模块内；`BlockTextTracker` 在模块外；`body.subscribe` 依赖前者 | 分册 §2 V-36；I-30 |
| V-37 | 事实（行号） | 重同步入口全集行号确认 | 分册 §2 V-37；I-42 |
| V-38 | 事实 | `reconcileHistory` 四参（`meta?` 可选）；两壳调用在 3 / 4 参间切换 | 分册 §2 V-38；`store.ts:856`；`useChat.ts:546-547`；`use-session.ts:359-360` |
| V-39 | 事实 | `TURN_IN_FLIGHT_STATUSES` 在 `derive-status.ts:54` | 分册 §2 V-39；`:54`、`:61-62` |
| V-40 | 事实（引用区间与论据不符） | `message-bus.ts:269-288` 是 `STATE_TYPE_KEY_MAP` 登记，不是相位集合；相位类型在 `protocol.ts:3094` | 分册 §2 V-40；`:285` |
| V-41 | **虚构** | 不存在 `bash_execution` entry 类型；bash 结果落盘形态是 `type:"message"` + `message.role:"bashExecution"` | 分册 §2 V-41；`session-manager.d.ts:128`；`agent-session.js:3086`、`:3102`、`:3130`；`packages/shared/src/pi-entry.ts:30` |
| V-42 | **虚构**（两点） | `notice.append` 现状 reply 含 `sessionId`；现状有「日志已建立」前置，新设计必须改写该条件 | 分册 §2 V-42；`session-message-handler.ts:1253-1258`、`:1241` |
| V-43 | 事实（两处遗漏） | `session.history` 请求已有可选 `reason`；现状 reply 的 `noticeDiagnostics` 未出现在新清单也未列入退役字段，设计须二选一写明 | 分册 §2 V-43；`protocol.ts:1159`；`session-message-handler.ts:879` |
| V-44 | 事实（→ C-05） | 「删除 `session-log/` 全部」与交互层复用冲突：`delta-batch-bus.ts:12` 值引用 `config.js`；模块外共 9 个文件引用该目录 | 分册 §2 V-44；`delta-batch-bus.ts:12`、`message-bus.ts:39`、`index.ts:14` |
| V-45 | 事实（首行不是 entry）→ INF-04 边界项 | 文件首行是 `type:"session"` header，`getEntries()` 过滤掉它；`since` 指向它即 `Entry not found`；只有 header 的空会话文件真实存在 | 分册 §2 V-45；`session-manager.js:697-704`、`:1108`、`:671-680`；`rpc-mode.js:508-510`；探针第 52 / 65 / 78 行 |
| V-46 | 事实（漏一种） | 非消息类行清单未列 `usage` 类型，尾读会读到，须纳入立即确认分支 | 分册 §2 V-46；`session-manager.js:864-878` |

### §3.2 环境簇（分册 environment §2，E-01～E-33）

计数：33 条——事实 22 / 推断 2（E-32、E-33）/ 虚构 9（E-02、E-03、E-04、E-05、E-08、E-09、E-11、E-16、E-28）。root 前修正项 8 条见分册 §4；其中配置与测试三例宿主已当场修掉，本文只登记。

| 编号 | 分类 | 结论一句话 | 证据指针 |
|---|---|---|---|
| E-01 | 事实 | 运行配置 testCommand 含七个分片，以 `&&` 串联、每段 `\| tail -n 6` | 分册 §2 E-01；`.tree-plant/chat-log-filelog.json` 第 3 行 |
| E-02 | **虚构** | renderer 包名是 `@taiji/frontend`；按 `@taiji/renderer` 过滤空匹配、exit 0（宿主已修正配置） | 分册 §2 E-02；`packages/renderer/package.json` 第 2 行 |
| E-03 | **虚构**（隐含主张） | 七分片在基线上并非全绿：renderer 2 例、mobile-renderer 1 例确定性失败（宿主已修复转绿） | 分册 §2 E-03；§1 第 1 行表 |
| E-04 | **虚构**（隐含主张） | `tail -n 6` 看不到 runtime 分片汇总行（汇总后仍有 17 行输出）；已知残余，仅观测性 | 分册 §2 E-04；`shard-03-runtime.log` 第 2594-2597 行与其后 17 行 |
| E-05 | **虚构**（隐含主张） | runtime 三前缀分片不覆盖 `src/transport/`（11 个测试文件）、`src/__tests__/`（65 个）（宿主已追加 `src/transport`） | 分册 §2 E-05 |
| E-06 | 事实 | testTimeoutMs = 900000；另有 caseConcurrency 1、caseTimeoutMs 300000 | 分册 §2 E-06 |
| E-07 | 事实 | 七包 `scripts.typecheck` 形态与登记一致 | 分册 §2 E-07 |
| E-08 | **虚构** | typecheckCommand 不是「四包」：配置有 7 个过滤名；design FL-40「只含 … ui」同样过时（宿主已修正配置） | 分册 §2 E-08 |
| E-09 | **虚构** | 配置原样的 typecheck 跳过 renderer（宿主已修正） | 分册 §2 E-09；`tc-A-configured-chain.log` 第 1 行 |
| E-10 | 事实 | typecheck 基线全绿（含修正后 renderer） | 分册 §2 E-10 |
| E-11 | **虚构** | 剧本直跑 `node <scenario>.mjs` = exit 0、输出 0 字节（假绿）；可用形态 = 经 runner / `--scenario` / env（宿主已改写 sources.md §四第 3 行） | 分册 §2 E-11；`run.mjs:56-80` |
| E-12 | 事实 | 退出码 fail=1 / degraded=0；补全 `--strict` degraded=2、参数非法 = 2 | 分册 §2 E-12；`run.mjs:562` |
| E-13 | 事实 | `verdict.json` / `report.md` / `summary.jsonl` / `assertions.jsonl` 四件镜像到 runBase 根 | 分册 §2 E-13；`run.mjs:527-541` |
| E-14 | 事实 | `select-affected-e2e` 模式与退出码；默认 base `origin/main` 是陈旧 ref | 分册 §2 E-14 |
| E-15 | 事实 | 10 个 chat-log 真机场景三向一一对应 | 分册 §2 E-15 |
| E-16 | **虚构** | CHATLOG 域 e2e-map 实为 12 条 rule（10 L2.5 + 2 L1）；U6「01～11」漏第 12 条（唯一 `ci.runnable: true`）（宿主已在 U6 补记） | 分册 §2 E-16；§1「e2e-map chat-log 域 rule 清单」 |
| E-17 | 事实 | 剧本实体备份 `refs/skills-snapshot` = `e662d246c`，blob 与工作副本相同 | 分册 §2 E-17 |
| E-18 | 事实 | faux 脚本支持 `thinking` / `toolCalls` / `text` / `stopReason` / `error`；无 `usage` 字段 | 分册 §2 E-18；`faux-llm-ext.ts:67-74`；`pi-fixture.ts:224-235` |
| E-19 | 事实 | faux 旋钮 `TAIJI_FAUX_TPS` / `TAIJI_FAUX_TTFT_MS`，另 `TAIJI_FAUX_SCRIPT` / `TAIJI_FAUX_RESEED_ON_RELOAD` | 分册 §2 E-19；`faux-llm-ext.ts:148`、`:217`、`:143-146`、`:204` |
| E-20 | 事实 | `validate-e2e-map.mjs` 基线绿（245 条 rule） | 分册 §2 E-20 |
| E-21 | 事实 | pre-commit `--staged` 防漏登记归属 `select-affected-e2e.mjs --staged`（钩子第 2616 行） | 分册 §2 E-21 |
| E-22 | 事实 | `validate-constraints.mjs` 基线绿（168 条）；改写 C-state-24 时其 hook `check-chat-log-completeness.mjs` 须同步，否则校验即红 | 分册 §2 E-22 |
| E-23 | 事实 | 数据源登记 #99～#104 在第 218～224 行，与 design FL-35 行号一致 | 分册 §2 E-23 |
| E-24 | 事实（语义需精确化） | `check-session-hidden-surface.mjs` = 会话 `hidden` 字段退场 + `surface` 读取点白名单，不是泛指「hidden 字段登记」 | 分册 §2 E-24 |
| E-25 | 事实 | `check_platform_divergences.py` 无 staged 改动时零成本放行 | 分册 §2 E-25 |
| E-26 | 事实 | pre-commit 生效钩子与 HEAD 的 `install-hooks.sh` 内嵌主体逐字节一致 | 分册 §2 E-26 |
| E-27 | 事实 | pi 实装版本 1.0.0 三重一致 | 分册 §2 E-27 |
| E-28 | **虚构** | dev-0.13.8 的写入函数不在「第 98～117 行」这一区间内单独可用：常量第 52 行、闭包状态第 61 / 63 行、置标志钩子第 85～95 行、`writeMapping` 第 98～110 行、`flush` 第 114～122 行、触发钩子第 126～129 行；当前分支已结构分化，不能逐行回滚 | 分册 §2 E-28；§「dev-0.13.8 msg-id-mapper 第 90～130 行」与差异表 |
| E-29 | 事实 | `docs/constraints.json` 的 C-state-21 / 23 / 24 / C-data-30 在场，原文留底 | 分册 §2 E-29；§「constraints 四条原文」 |
| E-30 | 事实 | `select-affected-e2e --check` 基线通过（117 / 245） | 分册 §2 E-30 |
| E-31 | 事实（清单外发现） | 三项与设计直接相关的机检未列入登记清单：`check-pi-semantics.mjs`、`check-chat-log-completeness.mjs`、`check-cross-process-literals.mjs` | 分册 §2 E-31 |
| E-32 | 推断 | 三例红测是陈旧断言而非产品缺陷（依据 = 断言差异形态与提交定位 `e8be5155b`） | 分册 §2 E-32 |
| E-33 | 推断 | vitest 位置参数为子串匹配，`src/infra/pi` 会连带命中 `src/infra/pi-*`（`pi-*` 连带范围未枚举） | 分册 §2 E-33 |

### §3.3 前提簇（分册 premises §2，FL-01～FL-40 与 R-1～R-12）

计数：FL-01～FL-40 共 40 行——已核实 25 / 复核一致 7（FL-01～06、FL-11）/ 部分核实 1（FL-29）/ 推翻 2（FL-23、FL-40）/ 归属分流 5（接口簇 FL-10、FL-30；环境簇 FL-37、FL-38、FL-39）。任务书口径「27 条核实」= 已核实 25 + 推翻 2。R-1～R-12 见本节末表。

| 编号 | 分类 | 结论一句话 | 证据指针 |
|---|---|---|---|
| FL-01 | 复核一致 | `message_end` 先扩展事件，再公开事件，之后 `appendMessage` | 分册 §2.2；`agent-session.js:734-753` |
| FL-02 | 复核一致 | 落盘三形态与登记一致 | 分册 §2.2；`session-manager.js:794-820` |
| FL-03 | 复核一致 | `_appendEntry` 先 `push` 再 `_persist`；`appendMessage` 内 `generateId` | 分册 §2.2；`session-manager.js:815-836` |
| FL-04 | 复核一致 | `entry_appended` 发出点 5 处（179 / 464 / 627 / 835 / 2689） | 分册 §2.2 |
| FL-05 | 复核一致 + 推演补强 | stdout 写入是异步 promise 链；文件先于 stdout 由代码结构决定，不是巧合 | 分册 §2.2、§2.1 第 1 点；`output-guard.js:67-71` |
| FL-06 | 复核一致 | `message_update` 出口改写成纯增量；`message_end` 等原样返回 | 分册 §2.2；`json-event.js:16-27` |
| FL-07 | 已核实（含采样） | `getEntries()` 全量复制；成本见采样结论 §1.2 | 分册 §2.2、§1.2；`rpc-mode.js:503-513`、`session-manager.js:1107-1109` |
| FL-08 | 已核实 | 导航形态与 stdout 无事件均成立 | 分册 §2.2、§2.1 第 6 点；`rpc-mode.js:240-245` |
| FL-09 | 已核实 | `_rewriteFile` 调用 `:678` / `:723` / `:1283`，定义 `:754`，均不在流式中 | 分册 §2.2 |
| FL-10 | 归属接口簇 | 本簇只核下游前提，补一条支持证据（`toJsonEvent` 对 `message_end` 原样返回） | 分册 §2.2、§5；接口簇 V-01 / V-02 |
| FL-11 | 复核一致 | `event-adapter.ts:1311` / `:1314` 原文一致 | 分册 §2.2 |
| FL-12 | 已核实（共用性 = 部分） | `ensureFresh` 是 async 且带 sidecar 落盘；可共用扫描器的切行纯函数，不能共用入口 | 分册 §2.2；`turn-index-store.ts:146-148`、`:375`；`services/ports/turn-index-scanner.ts:18` |
| FL-13 | 已核实（附限制） | `pickWindowRange` 输入是 turn 索引（文件线性序 sidecar），导航后无现成选窗 → PR-05 | 分册 §2.2；`history-reader.ts:159`；`entry-tree-builder.ts:296-309` |
| FL-14 | 已核实（可达性变化） | 新设计主路径新增 await 间隙，reply 乱序从「仅未种子化路径可达」变为「全部可达」 | 分册 §2.2；`session-message-handler.ts:838`、`:886` |
| FL-15 | 已核实（附风险） | reattach 与订阅并行；窗口内 `get_entries` 失败的处置未写 → PR-06 | 分册 §2.2；`index.ts:1896`；`subscription-state.ts:535` |
| FL-16 | 已核实 | `applySnapshotTo` `:537` 与 `applyRecordAt` `:781` 函数行确认（门控位置的勘误归接口簇 V-22） | 分册 §2.2 |
| FL-17 | 已核实 | 三个入站缺口函数以总线 seq 为基线 | 分册 §2.2；`route-inbound.ts:207`、`subscription-state.ts:227`、`:327` |
| FL-18 | 已核实 | `mergeBaselineWithLive` 只命中注释与缺席检查探针自身 | 分册 §2.2；`btw-replay.ts:7` |
| FL-19 | 已核实 | `finalized-rebuild.ts:136-140` 规则 2 已退役 | 分册 §2.2 |
| FL-20 | 已核实 | runtime 值引用 core `apply-entry` 群 | 分册 §2.2；`message-converter.ts:28-33` |
| FL-21 | 已核实 | `buildClientUuidMap` 读两源、新字段优先；读方 15 个非测试文件，U1 恢复后读侧零改动 | 分册 §2.2；`entry-tree-builder.ts:89`、`:61`、`:117`、`:113` |
| FL-22 | 已核实（当前侧） | 当前分支已删写入路径，注释原文确认 | 分册 §2.2；`msg-id-mapper.ts:14-17`、`:19-20` |
| FL-23 | **推翻** | 实际调用 1 处 `host-commands.ts:67`（带标签 `taiji:revoked`）；其余 11 处命中全是注释；无标签调用点 0 处 | 分册 §2.2；`extensions/shared/session-path:38`、`plan:129`、`subagent-workflow:26`、`smart-context:122`、`goal:91`、`host-commands:54/56/60`、`session-entry-mapper:164`、`session-api:339`、`revoke-orchestrator:7/40/375`、`message-dispatcher:278` |
| FL-24 | 已核实（清单可定稿） | 四帧产点与消费点已列；前两帧已与重放同 reducer，后两帧退役需确认 `applyEntry` 产出同一 Message | 分册 §2.2；`effects/registry.ts:776` / `:780` / `:817` / `:844`、`store.ts:1323-1327`、`:999`、`apply-entry.ts:762-766` |
| FL-25 | 已核实 | `entry_appended` 三项职责，①退役后 ②③ 不受影响 | 分册 §2.2；`event-adapter.ts:1699`、`:1832` |
| FL-26 | 已核实 | `deliveredToolResultIds` 承接 toolResult 双喂 | 分册 §2.2；`apply-entry.ts:136`、`:130-134` |
| FL-27 | 已核实 | `Message` 字段全集 `:802-948`；`durableKey` / `liveOnly` 随 `message.bind` 退役删除 | 分册 §2.2 |
| FL-28 | 已核实（附迁移要求） | `InflightTracker` 是 `session-log.ts:172` 的文件内 class，必须先抽到 `services/session/`；`session-log/` 在包外的唯一 importer 是 `index.ts` | 分册 §2.2 |
| FL-29 | 部分核实 | 四类入口在场；「撤回后 `useChat.ts` 刷新」在 renderer 下无命中，路径待核 → PR-09 | 分册 §2.2；`useSidebar.ts:568`、`:573`；`App.vue:43` |
| FL-30 | 归属接口簇 | 两壳都是四参，`meta` 已在 | 分册 §2.2；`useSidebar.ts:184`、`app-runtime.ts:267` |
| FL-31 | 已核实 | `TURN_IN_FLIGHT_STATUSES` 原文一致；「唯一输入」措辞不准（`compacting` 例外） | 分册 §2.2、§2.3 R-3；`derive-status.ts:54-58`；`useSessionActive.ts:69-88` |
| FL-32 | 已核实（引用修正） | 相位类型在 `packages/shared/src/session-occupancy.ts:24`；`message-bus.ts:269-288` 只是 `STATE_TYPE_KEY_MAP` 登记 | 分册 §2.2 |
| FL-33 | 已核实 | `docs/pi-semantics.json` 101 条，格式与三段检查一致；既有探针 6 个 | 分册 §2.2 |
| FL-34 | 已核实 | 八条约束在场；改写 21 / 23 / 24 / 30，22 / 25 / 26 不动，12 保留 | 分册 §2.2 |
| FL-35 | 已核实（范围修正） | #99 / #103 内容不变，改写范围收窄为 #100 / #101 / #102 / #104 | 分册 §2.2；`data-source-registry.md:218-224` |
| FL-36 | 已核实 | e2e-map 含 12 条 CHATLOG rule | 分册 §2.2 |
| FL-37 | 归属环境簇 | — | 环境簇 E-11～E-19 |
| FL-38 | 归属环境簇 | — | 环境簇 E-15 |
| FL-39 | 归属环境簇 | 环境簇核实范围未含此项，未覆盖 | 分册 §5 |
| FL-40 | **推翻（已过时）** | 运行配置已含 renderer / mobile-renderer / host-internals——已落地 2026-12-01（宿主）；renderer 包名修正为 `@taiji/frontend` | 分册 §2.2；环境簇 E-02 / E-08 / E-09 |

| 编号 | 修订 | 核实状态 |
|---|---|---|
| R-1 | role + 内容摘要配对，文件领先进缓冲不告警 | 成立且触发面比「快流式」更广；新缺口：超阈值行无法算摘要（PR-01） |
| R-2 | 快照接受条件三元比较 | 成立；触发来源只剩第三方扩展与未来代码，断链用例须用测试扩展或合成 fixture |
| R-3 | 保留 `turn_complete` 记录与 `turnInFlight` 派生 | 成立（不改源）；「唯一输入」措辞不准 |
| R-4 | `session.subscribe` 的 `entries` 直接读文件 | 成立（序号 = 文件行号，只增不改） |
| R-5 | 同拍配对成功时 `entry` 替换为文件 entry | 成立（`applyEntry` 是 live 与 reload 的唯一喂入入口，`apply-entry.ts:811`、`:827`） |
| R-6 | leafId 取数放在同步段之前 | 可达性变化成立；派生两个未写降级：`Entry not found`（PR-04）、await 间隙内追加的 entry 不在 leafId 回溯链上（PR-03） |
| R-7 | user 消息重载 key 来源 → U1 | 成立（读侧两源都在，恢复写入即可） |
| R-8 | `finalized-rebuild.ts` 规则 2 已删 | 成立 |
| R-9 | 新增 `session.snapshot` 推送帧 | 成立；「leafId ≠ 文件尾」需区分祖先（良性竞争）与旁支（真导航）（PR-03） |
| R-10 | 行号漂移 | 成立（三处与 D1 粘贴一致） |
| R-11 | 保留 leafId 核对 + 尾读断链检测 | 成立；同 R-2 的触发来源修正 |
| R-12 | 对账表「31 行」vs 32 个数据行 | 接口簇 V-17 已核：32 行，基线「31 行」为误计，关闭 |

采样结论（分册 premises §1，三个真实会话文件 F1 / F2 / F3，采样日 2026-12-01；真机最大会话 6,355 行，万条量级为合成外推）：

| 项 | 结论 | 关键数字 |
|---|---|---|
| 尾读耗时（§1.1，每情形 200 拍） | 「每拍 p99 < 2 ms」成立，条件 = 超阈值行不进 `JSON.parse` | 常规行 p99 0.07～0.9 ms；超大行只读 p99 319 µs；读 + `JSON.parse` max 2,306 µs（越线）；省略正文后回到 0.3 ms 内 |
| `get_entries{since}` pi 侧内存成本（§1.2） | 每快照一次可接受，无需降为「导航后才取」 | F1 真实 6,355 条合计 p50 142 µs / p99 193 µs；合成 10,000 条 312 / 956 µs；20,000 条 520 / 1,457 µs |
| 单行字节分布与阈值（§1.3） | `TAIL_READ_INLINE_MAX_BYTES` = 256 KB | 不含图行最大 233 KB（compaction）；128 KB 误伤 15 行、192 KB 误伤 4 行、256 KB 误伤 0 行；现状 `session.history` 无单行上限（`HISTORY_BUDGET.MAX_BYTES = 640 KB` 是整窗预算，`constants.ts:474-482`） |
| 配对摘要成本（§1.4，F1 最大行 2.95 MB） | 对超阈值行算摘要本身越过 2 ms 预算 → PR-01 | `JSON.stringify(message)` p50 1.07 / p99 2.62 ms；+ sha256 2.15 / 4.14 ms；+ FNV-1a 3.16 / 4.66 ms |

前提簇静态推演（分册 §2.1，全部标「推断」）：文件严格先于 stdout 是结构而非巧合；「stdout 领先文件」对五类持久化角色不可达（残余三条路径：无文件 / 路径不符 / pi 升级）；文件领先是常态且触发面不止快流式（工具秒回、U1 custom 行、`_appendCustomMessage`）；静默追加清单与 dist 一致；`navigateTree` 在 `isStreaming` 时抛错（路径变更不发生在流式中）。

### §3.4 三分类合计

| 簇 | 核实行数 | 事实 / 已核实 | 推断 | 复核一致 | 部分核实 | 虚构 / 推翻 | 归属分流 | 未核实风险 |
|---|---|---|---|---|---|---|---|---|
| 接口（interfaces §2） | 46 | 39 | 0 | — | — | 7 | — | INF-01～10 |
| 环境（environment §2） | 33 | 22 | 2 | — | — | 9 | — | 分册 §3 十条 |
| 前提（premises §2.2） | 40 | 25 | — | 7 | 1 | 2 | 5 | PR-01～10 |
| 合计 | 119 | 86 | 2 | 7 | 1 | 18 | 5 | INF 10 + PR 10 |

虚构 / 推翻合计 18 条，处置见 §4。三簇未覆盖项：FL-39（render-sampling 与基线文件）、G6 的 `ChatView.vue` kind 全集、对账表「来源」列行号、`session.history` reply 的 `noticeDiagnostics` 去留（V-43）、「按序号取单条 entry 正文」的消费方读取路径（premises §5 留给接口簇、接口簇未覆盖）、FL-17 改序号后各函数的剩余职责清单。

## §4 虚构处置表

全部虚构 / 推翻条目 18 条（接口 7 + 环境 9 + 前提推翻 2）。「处置」列指向 `design.md`「修订记录」的序号（D-xx）。环境簇的虚构多为原运行登记而非本设计正文，处置按「登记不适用 / 已由宿主修正」。

| 编号 | 虚构内容 | 依赖它的设计位置 | 处置 |
|---|---|---|---|
| V-02（接口） | stdout 帧与文件行的 `message` 对 `custom_message` 也是同一对象，可按 role + 摘要配对 | design.md 尾读器步骤 1、步骤 3「消息类行」 | 已改：配对取值规则按类分两条，`custom_message` 按 `{customType, content}` 两侧分别取值（D-01） |
| V-08（接口） | FL-23 列出的九处都是 `navigateTree` 调用点，是否带标签待 D2 | design.md 层归属取舍「活跃路径核对」行、R-2、R-11、FL-23 | 已改：实际调用仅 `host-commands.ts:67` 一处且带标签 `taiji:revoked`，其余 11 处是注释；核对维持必做，理由改为防未来扩展（D-02、D-14） |
| V-09（接口） | 「pi RPC 暴露的导航入口带标签」 | design.md 状态转移表「无标签树导航、其后无追加」行 | 已改：RPC 无导航命令，导航只经扩展命令上下文 `ctx.navigateTree`（`label` 可选）（D-02） |
| V-15（接口） | 「user 的 key 经现有 `buildClientUuidMap` 得 `u-<clientUuid>`」是现有行为 | design.md 同步段 ④；api.md 命令/对账表 user 行、`ConfirmedEntry` | 已改：`Message.id = alias ?? clientUuidMap.get(entryId) ?? entryId`，映射值自带 `u-` 前缀，写明为新增写点并配单测锁前缀（D-03） |
| V-22（接口） | `applyRecordAt` 承载记录门控与纪元分支；core 有待缺缓冲 | design.md 适用性表 ①、主干内容、派生规则节末句、FL-16；api.md 挂点表 core 投影折叠器行 | 已改：门控与纪元分支标 `applyRecord`（716-778），`applyRecordAt` 不改；删除清单去掉「待缺缓冲」（D-07） |
| V-41（接口） | 非消息类行清单含 `bash_execution` entry 类型 | design.md 尾读器步骤 3、§7 表 bash 行；api.md 帧表、对账表 bash 行 | 已改：形态为 `type:"message"` + `message.role:"bashExecution"`，不进配对，直接确认（D-05、D-18） |
| V-42（接口） | `notice.append` reply `{ key, afterOrdinal }`；无「日志未建立」前置 | design.md 协议表「沿用」行；api.md 命令表 `notice.append` 行 | 已改：reply 补 `sessionId`；前置改写为「会话尾读状态已建立」，不满足即拒绝 + 错误 reply（D-06、D-16） |
| E-02（环境） | renderer 分片按配置可执行到 `packages/renderer` 的测试 | 运行配置 testCommand 第 5 分片；design.md FL-40、U7 | 已由宿主修正（配置改 `@taiji/frontend`）；设计侧 FL-40 改判「已落地 2026-12-01」、U7 补记（D-14） |
| E-03（环境） | 七分片在基线上全绿 | 环境盘点第 1 行 | 登记不适用（基线状态，非设计正文）：三例陈旧断言已由宿主修复转绿（renderer 3489/3489、mobile 384/384）；本文 §1 登记 |
| E-04（环境） | 每分片的 `tail -n 6` 输出足以判读红绿 | 运行配置 testCommand 每段 | 登记不适用（配置观测性）：已知残余，runtime 分片汇总行不可见，不阻断；本文 §1 登记 |
| E-05（环境） | runtime 三目录分片覆盖任务根内全部 runtime 路径 | 运行配置 testCommand 第 3 分片 | 已由宿主修正（追加 `src/transport`）；`src/__tests__/` 是否纳入宿主定；本文 §1 登记 |
| E-08（环境） | typecheckCommand「装配四包」；design FL-40「只含 … ui」 | `sources.md` §四第 2 行；design.md FL-40 | 已由宿主修正配置；设计侧 FL-40 改判已落地（D-14）；`sources.md` 第 2 行文字未同步（不在本次可写范围，报告给宿主） |
| E-09（环境） | 配置原样的 typecheck 覆盖 renderer | 运行配置 typecheckCommand | 已由宿主修正（`@taiji/frontend`）；本文 §1 登记 |
| E-11（环境） | 剧本 runner 的调用形态是「`node <scenario>.mjs`」 | `sources.md` §四第 3 行 | 已由宿主修正（改写为经 runner 或仓内薄壳，并记直跑假绿为反例）；本文 §1 转录 |
| E-16（环境） | U6「保留 E2E-CHATLOG-01～11」覆盖全部 CHATLOG 登记 | design.md U6 | 已由宿主补记（01～12，第 12 条一并就地改造）；design.md U6 行在场；本文 §1 登记 |
| E-28（环境） | dev-0.13.8 的写入函数在「第 98～117 行」，U1 按此恢复 | design.md U1 建议读法；「U1 写入恢复的配套」 | 已改：恢复素材边界按分册逐行区间重写，并写明当前分支结构分化、不按行区间回滚（D-03、D-14） |
| FL-23（前提推翻） | taiji 自带扩展有多处 `navigateTree` 调用点 | 同 V-08 | 同 V-08（D-02、D-14） |
| FL-40（前提推翻） | 运行配置只含 shared / core / runtime / ui | design.md FL-40、U7 | 已改：「已落地 2026-12-01」，包名修正为 `@taiji/frontend`（D-14） |

## §5 未核实风险合并表

INF-01～INF-10（接口簇）与 PR-01～PR-10（前提簇）全量。「处置」列：已采纳 = 设计已改（指向 D-xx）；登记不立即做 = 不改设计正文，写明去向。

| 编号 | 风险 | 已采纳的处置 |
|---|---|---|
| INF-01 | 「文件先于 stdout 被 runtime 读到」只有代码序断言，无运行期探针 | 登记不立即做：D5 条件补核（faux 跑一轮，runtime 在 `message_end` 到达拍立即 `stat`，预期「该行已完整」100%）；前提簇 §2.1 已加强为结构性顺序 |
| INF-02 | `get_entries` 成本是进程内下界，不含 RPC 往返与行分帧 | 已覆盖：F-N1 ③ 的 `session.history` 往返采样含该 RPC；探针数字作对照下界登记（design.md U2 行） |
| INF-03 | `JSON.parse` 后再 `JSON.stringify` 文本不变只在合成消息上验证 | 已采纳：F-C5 素材要求「至少一条真实会话文件的 assistant 消息与对应 stdout 帧」（D-19） |
| INF-04 | 「消息类」判定式未定义：bashExecution 行会滞留未配对缓冲并误报配对失败；只有 header 的文件 `since` 报错 | 已采纳：配对谓词限定「四 role + custom_message」，bashExecution 行直接确认；尾行为 header 不传 `since`；F-C5 补「bash 执行行 + 紧随 assistant 消息」与「仅 header 的会话」（D-05、D-08、D-19） |
| INF-05 | `session.subscribe`「注册到 reply 无事件循环轮次」不变量被共用装配函数的 await 打破 | 已采纳：快照装配两段式，同步段无 await 并即时回复，leafId 核对在异步段（D-08） |
| INF-06 | U1 恢复写入三项未落：(a) 两项静态检查转红；(b) 写入时点与 user `message_end` 之间 pi 是否追加未核实；(c) custom 行成为叶子后的断链判定 | (a) 已采纳：两项断言改为「仅允许 `taiji.client-msg-id` 一种 customType 的 appendEntry」，与写入恢复同枝（D-03）；(b) 登记不立即做：归实现枝补 pi 语义探针（design.md「U1 写入恢复的配套」第 4 点）；(c) 已采纳：断链判定以「上一行 entry id」为链环，`custom` 行无需特判，F-C5 加「custom 映射行后接 assistant 消息」用例（D-03、D-19） |
| INF-07 | `TurnIndexStore` 续扫与残尾处理能否与每拍尾读共用行解析未核实 | 登记不立即做：归 runtime 实现枝，先列 `turn-index-store.ts` 行解析入口签名再决定抽出同步读取函数；设计写明只复用切行纯函数（api.md 既有存储不变项） |
| INF-08 | `resubscribeAll` 先于 reattach 完成的窗口未核实 | 登记不立即做：D5 条件补核，F-T2 真机绿则关闭；该窗口内 `get_entries` 失败的处置已由 PR-06 的降级出口覆盖 |
| INF-09 | live 专任帧逐帧「是否完全由对应 entry 经 `applyEntry` 得出」未判定 | 登记不立即做：归 filelog-retire 枝起点逐帧写对照（帧 → reducer case → 文件行类型），四帧各一条等价测试（design.md §7 已列四帧产点与消费点） |
| INF-10 | `ctx.navigateTree` 对所有已装载扩展开放且 `label` 可选，未来可能引入无标签调用 | 部分采纳：leafId 核对与断链检测保留（D-02）；「`docs/pi-semantics.json` 登记导航只经扩展命令上下文 + grep 探针」登记待宿主裁决是否纳入 F-R4（F-R4 现写「新增四条」，未自行加第五条） |
| PR-01 | 超阈值行无法参与摘要配对，每条含图 toolResult 误报整体快照 | 已采纳：超阈值行免配对，按 role + 字节数量级与待确认队列头弱匹配，不匹配不告警不触发整体快照（D-10） |
| PR-02 | `afterOrdinal` 对尚未确认的锚定消息无值可取 | 已采纳：锚未知时 `afterOrdinal` 取当前 W，提示记录挂到当前持久层尾部，状态转移表补行（D-11） |
| PR-03 | leafId 取数与同步尾读之间的 await 间隙会把良性竞争误判成导航 | 已采纳：尾读在前的两段式；异步段以 `get_entries{since: 文件尾 entry id}` 返回的 `{entries, leafId}` 判定——leafId 与文件尾同链（良性竞争）不动 `pathVersion`，不同链判导航、递增 n、丢前缀页、广播新快照（D-08）。口径说明：分册 PR-03 原文「leafId 是文件尾祖先 = 良性」对应「取数在前、尾读在后」的旧次序；两段式改为尾读在后之后，良性竞争的形态是「返回 `entries` 非空、leafId 在文件尾之后」，而「`entries` 为空且 leafId 是文件尾祖先」只可能是导航到祖先节点，按判导航处理。设计正文按此写「同链 / 不同链」，未沿用「祖先」方向词，宿主如要回到原文口径改一个词即可 |
| PR-04 | `get_entries{since}` 对未知 `since` 返回 `Entry not found`，前段失败无降级 | 已采纳：退回最后一个 pi 已确认 entry id 重试一次（复用 `trace-sync.ts:164-166` 先例），再失败 → 无 leafId 核对 + warn，下一次快照再试（D-08） |
| PR-05 | 导航后的活跃路径没有现成选窗函数 | 已采纳：导航后走整体替换路径，窗口在 `parentId` 链上现算，不依赖 `pickWindowRange`；与「加载更早」前缀页按 pathVersion 丢弃的衔接写明（D-12） |
| PR-06 | reattach 窗口内 `get_entries` 失败的处置未写 | 已采纳：与 PR-04 合并为同一降级出口（RPC 失败 → 不做核对 + warn）（D-08） |
| PR-07 | 重叠重启时消费方在两个 runtime 实例间翻转 | 登记不立即做：显式不做表补行，重审触发 = F-C10「回复只来自当前实例」转红或用户报告（D-13） |
| PR-08 | 尾读耗时采样只含文件侧读取与解析 | 登记不立即做：F-N1 真机补 RPC 往返与 WS 出站，本簇数据作基线下界 |
| PR-09 | FL-29「撤回后 `useChat.ts` 刷新」入口路径未核到 | 登记不立即做：接口簇未补核；归实现枝核对 `packages/core/src/domain/chat/useChat.ts` |
| PR-10 | 万条量级是合成外推（真机最大 6,355 行） | 登记不立即做：会话增长到万条后复跑 `get-entries-cost.mjs`（脚本已留） |

## §6 宿主亲核记录

宿主 2026-12-01 对分册引用的四处源码行逐字比对（接口簇 2 处、前提簇 2 处），分册粘贴与实际一致。

| 簇 | 位置 | 原文（逐字） | 比对结果 |
|---|---|---|---|
| 接口 | `dist/core/agent-session.js:736` | `this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);` | 一致（V-01 静态链起点：公开事件同步发出） |
| 接口 | `dist/core/session-manager.js:947-949` | `appendCustomMessageEntry(customType, content, display, details) {` / `const entry = {` / `type: "custom_message",` | 一致（I-05 / V-02：custom 消息复制进另一形状的 entry，`:947-957` 整段无 `message` 字段） |
| 前提 | `packages/core/src/domain/chat/derive-status.ts:54` | `export const TURN_IN_FLIGHT_STATUSES: ReadonlySet<DerivedStatus> = new Set([`（`:54-58`：`'streaming'` / `'waiting'` / `'retrying'`） | 一致（FL-31 / R-3 原文） |
| 前提 | `packages/runtime/src/services/session/trace-sync.ts:164-166` | ` * 判定 getEntries(since) 的 "Entry not found" 错误（wave:perf-w20 D6-4 fallback 触发条件）。` / ` *` / ` * pi 实测文案（2026-08-16，pi 0.84.0）：`Entry not found: <since-id>`——E 大写 not 小写` | 一致（PR-04 的 fallback 先例：注释块描述的即 `Entry not found` 判定与降级触发条件） |

附带核对：`packages/core/probes/chat-log/static-scan.mjs:259` 与 `:300` 两行原文与 I-41 一致；`dist/core/session-manager.d.ts:128` 的 `SessionEntry` 联合为 11 个成员（`SessionMessageEntry` / `ThinkingLevelChangeEntry` / `ModelChangeEntry` / `UsageEntry` / `CompactionEntry` / `BranchSummaryEntry` / `CustomEntry` / `CustomMessageEntry` / `ContextEditEntry` / `LabelEntry` / `SessionInfoEntry`），加文件首行 `type:"session"` header 共 12 种 type 字面量——与 I-07「12 种」、V-41「联合 11 种加 header 共 12」口径一致；`api.md`「entry 类型登记」表按此登记。

## §7 与基线 / 原运行的冲突清单

### §7.1 接口簇冲突（分册 interfaces §4，C-01～C-09）

| 编号 | 冲突对象 | 一方写法 | 核实结果 | 处置（本文定稿） |
|---|---|---|---|---|
| C-01 | `baseline/filelog-first-principles.md:256` | 「对话流可显示内容对账表 31 行」 | 原运行 `docs/chat-log/api.md` 第 102～133 行为 32 个数据行（V-17） | 全文口径统一 32（design.md R-12、api.md 对账表引言，D-15）；基线该处待修剪环节改 32 |
| C-02 | `design.md:247` | 「pi RPC 暴露的导航入口带标签」 | RPC 无导航命令（V-09） | 改为「pi RPC 无导航命令；导航只经扩展命令上下文，`label` 可选」（D-02） |
| C-03 | `design.md:74`、FL-23 | 九处「`navigateTree` 调用点」 | 实际调用点仅 `host-commands.ts:67` 一处，带标签；其余为注释（V-08） | 改写调用点清单；无标签导航在当前树不可达（D-02、D-14） |
| C-04 | `design.md:165`（FL-10） | stdout 帧与文件行「同一 message 对象」对 custom_message 也成立 | custom_message 文件行无 `message` 字段（V-02） | custom 类改按 `{customType, content}` 取摘要（D-01） |
| C-05 | `design.md:28`、`:288`、`:300`、`:367` | 「删除 `session-log/` 全部」 | `delta-batch-bus.ts:12` 值引用 `session-log/config.js`；`InflightTracker` 在 `session-log.ts:172`（V-36、V-44） | 删除清单改「拆解退役」：两个交互层居民先迁出再删日志核心，落点 `services/session/event-interpreter-inflight-tracker.ts` 与 `services/message-bus/delta-batch-config.ts`（D-04） |
| C-06 | `design.md:288`、FL-16 | 删除「待缺缓冲」 | 该缓冲已删除（`store-types.ts:51`）；记录门控在 `applyRecord`（V-22） | 删除清单去掉该项；改写对象改 `applyRecord`（D-07） |
| C-07 | `design.md:180`、`api.md:106` | 「经现有 `buildClientUuidMap` 得 `u-<clientUuid>`」 | 现有映射只回填 `content`，不改 `Message.id`；映射值已带 `u-` 前缀（V-15） | 写明为新增写点，且不再加前缀（D-03） |
| C-08 | `api.md:44`、`design.md:171` | 非消息类行含「bash_execution」 | 无此 entry 类型；形态为 `message` + `role:"bashExecution"`（V-41） | 改写清单；该类行走直接确认、不进配对（D-05、D-18） |
| C-09 | `api.md:25` | `notice.append` reply `{ key, afterOrdinal }` | 现状 reply 含 `sessionId`、`seq`、`epoch`；现状要求日志已建立（V-42） | reply 补回 `sessionId`；写明前置条件的新形态（D-06、D-16） |

### §7.2 前提簇 R-12

| 编号 | 冲突对象 | 结论 |
|---|---|---|
| R-12 | 基线 §「对账表 31 行」vs design.md「32 个数据行」 | 关闭：接口簇 V-17 核实 32 行；design.md R-12 与 api.md 对账表引言已改「已对账，32」（D-15） |

### §7.3 环境簇登记的原运行冲突（分册 environment §1「就地改造时与设计直接冲突的登记内容」与 §2）

| 编号 | 冲突对象 | 冲突内容 | 去向 |
|---|---|---|---|
| ENV-C1 | e2e-map E2E-CHATLOG-06 | 摘要与 note 断言「pi 文件零 taiji.client-msg-id custom entry」（`ZERO_CUSTOM_ENTRY`），与 U1 恢复写入相反 | 就地改造时断言反转：每条带标记 user 消息至多一条该 custom entry（acceptance.md F-I1 ③） |
| ENV-C2 | e2e-map E2E-CHATLOG-02 / 05 | 摘要与 note 以「epoch 翻转 / 重种子 / 纪元记录」为断言对象，与纪元退役、`pathVersion` 承载相反 | 就地改造时改断 `pathVersion`（acceptance.md F-T2 `not-contains:EPOCH_FRAME_SEEN`、F-S3 `PATH_VERSION_BUMPED`） |
| ENV-C3 | e2e-map E2E-CHATLOG-09 | 以 `session.logDump` + `foldLogRecords` 为日志侧派生，`session-log/` 删除后该函数不存在 | 就地改造：改为 `session.logDump` 确认序列与文件行对照（acceptance.md F-R1） |
| ENV-C4 | e2e-map 12 条 CHATLOG rule 的 `owner` 字段 | 01 / 02 / 04 / 05 / 09 / 12 的 owner = `packages/runtime/src/services/session-log`（即将删除） | 就地改造时换值 |
| ENV-C5 | `docs/constraints.json` C-data-30 末句 | 「零 custom entry——taiji.client-msg-id 的写入路径已退役」与 U1 相反 | 与 U1 同批改写（filelog-retire 枝，design.md 树形拆分） |
| ENV-C6 | `docs/constraints.json` C-state-23 / C-state-24 的 scope 首项 | 都是即将删除的 `packages/runtime/src/services/session-log/**`；C-state-24 的机器副本 `record-kinds.json` 随目录删除 | 改文本时同步换 scope 与 hook（D-21） |
| ENV-C7 | design U6「E2E-CHATLOG-01～11」 | 漏第 12 条（唯一 `ci.runnable: true`，资产在任务根） | 宿主已补记 01～12 |
| ENV-C8 | `sources.md` §四第 2 行「装配四包」、design FL-40 | 与配置不符（7 个过滤名） | 配置与 FL-40 已修正；`sources.md` 第 2 行文字未同步（不在本次可写范围） |

## §8 宿主定稿裁决（2026-12-01，D2 汇总后）

| 项 | 裁决 |
|---|---|
| D-08 口径偏离（PR-03「祖先」→「同链 / 不同链」） | 采纳：尾读在前的两段式下，良性竞争形态 = 返回 `entries` 非空、leafId 在文件尾之后；「`entries` 为空且 leafId 是文件尾祖先」只可能是导航，按判导航处理（§5 PR-03 行口径说明有效） |
| V-43（history 请求 `reason` 与 reply `noticeDiagnostics` 归属） | 均保留沿用：请求可选 `reason`（T-c 重同步诊断）、reply 可选 `noticeDiagnostics`（notices 段裁剪诊断），api.md 已补登记 |
| INF-10 剩余项 | 采纳：pi-semantics 第五条（导航只经扩展命令上下文）+ taiji 调用点 grep 探针，归 filelog-runtime 枝 F-R4（断言已同步为五条） |
| 超阈值行正文读取路径（定稿代理提报的未闭合项） | 不开单条 RPC：图片走 attachment / image-cache，文本随所属 turn 窗口读；显式不做表登记（design D-23） |
| 三簇未覆盖四项（FL-39 / G6 ChatView kind 全集 / 对账表来源列行号 / FL-17 剩余职责清单） | 登记为 D5 生长期条件补核候选（触发即补核并重跑 root） |
| 定稿代理自定落点（InflightTracker → `services/session/event-interpreter-inflight-tracker.ts`；ChatLogDeltaMode → `services/message-bus/delta-batch-config.ts`；U1 恢复 + static-scan 断言改写同枝 filelog-verify；ConfirmedEntry 补 `type?`） | 采纳 |
