# 事实核查文档

> tree-plant 具名运行 `edit-resend` 的 D2 事实核查汇总。核实执行记录（逐条核实表 + 逐字源码 + 探针输出原样粘贴）= 三簇核实产物（D2 阶段）（簇 A 外部接口 / 簇 B 环境 / 簇 C 方案前提）；本文为裁决后的登记面。
> 任务仓 `fix-edit-resend-context` @ `6448062db`（= main）；pi 实装 `@earendil-works/pi-coding-agent@1.0.0`。多仓证据别名 `node_modules/@earendil-works/pi-coding-agent/dist/` = `node_modules/@earendil-works/pi-coding-agent/dist`（ edit-resend 运行配置 的 `evidenceRoots.pi`）。
> 分类三值：**事实**（已核实，证据 = 文件:行号或探针输出文件）、**推断**（合理推导未核实，进「未核实风险」）、**虚构**（无依据臆断，写明处置并删除依赖它的方案分支）。分类只升不降：原文虚构的行以更正后论据登记并注明；已删除行保留编号不重排。

## 环境盘点

| 项 | 内容 | 依据 |
|---|---|---|
| 测试入口 | `pnpm --filter @taiji/shared test && pnpm --filter @taiji/ui exec vitest run src/features/chat && pnpm --filter @taiji/core exec vitest run src/domain/chat && pnpm --filter @taiji/runtime exec vitest run src/services/session src/transport && pnpm --filter @zhushanwen/pi-host-internals test`（五段均经 `vitest list` 验证可跑：76 文件 / 13 文件 188 用例 / 25 文件 975 用例 / 51 文件 1713 用例 / 3 文件 27 用例） | edit-resend 运行配置 packages/shared/package.json:57 packages/ui/package.json:121 packages/core/package.json:137 packages/runtime/package.json:11 extensions/taiji/host-internals/package.json:34 |
| 类型检查入口 | `pnpm --filter @taiji/shared --filter @taiji/core --filter @taiji/ui --filter @taiji/runtime --filter @taiji/frontend typecheck`（五包 typecheck 脚本均在，frontend = `packages/renderer` vue-tsc） | edit-resend 运行配置 packages/shared/package.json:56 packages/core/package.json:136 packages/ui/package.json:120 packages/runtime/package.json:10 packages/renderer/package.json:10 |
| 真机验证入口 | verify-taiji 技能（ AGENTS.md 指定唯一入口）：隔离实例 `createInstance({repo, name, llm:{responses, tps}, background:true})`（mock-http 通道，与 faux 互斥）；请求记录 `instance.mockLlm.requests`；CDP 页 `instance.page()`；WS 协议 `instance.protocol()`（call / subscribe / send / waitTurnEnd / history）；剧本 runner `node verify-taiji runner 入口 <scenario 绝对路径或技能内相对路径>`；隔离靠自建数据目录 `~/.taiji-dev/verify-*`（`dispose` 删）或 `--data-dir` + --fresh | 任务仓 AGENTS.md:79 verify-taiji 技能说明（ AGENTS.md 真机验收行登记）:34-38 `:49`、`:83-101` verify-taiji runner 库 instance 件:271 `:279-283`、`:301-310`、`:483-485`、`:700`、`:729`、`:821-836` |
| 登记清单 | ① docs/testing/e2e-map.json——**强制**：`scripts/` 是看护根（当前 90 个 asset 直接落在 `scripts/`） scripts/probes/edit-resend/ 探针目录（逐文件登记） 不登记则 pre-commit `--staged` 必红；登记与探针文件同一 commit（asset ref 校验磁盘存在）。② docs/architecture/session-readers-census.md——C-proc-28：`readTreeSnapshot` 搬到 packages/runtime/src/services/session/session-tree-snapshot.ts 后 N13 行必须改登记（读点文件变更 + 新消费方）。③ docs/testing/01-chat-panel-composer.md——编辑按钮新增 `data-testid` 的 testid 登记（现无条目）。④ docs/constraints.json——新约束登记（Q9 已裁决采纳，review 类合法）。无需登记：packages/shared/src/execution/main-session-entry-baseline.json（label entry 按 `pi-label` 类型放行，新 label 值不触发 S2 差分门禁） | scripts/select-affected-e2e.mjs:70-88 `:160-164` .githooks/install-hooks.sh:2648-2668 `:2679-2689` scripts/validate-e2e-map.mjs:108-110 docs/constraints.json:3132-3145 docs/architecture/session-readers-census.md:184 packages/shared/src/execution/main-session-entry-baseline.json:55-61 |

## 论据三分类表

36 条全覆盖（E-33 为已删除条目，保留编号登记删除原因）。逐字源码与探针输出见 三簇核实产物（D2 阶段） 对应小节；本表证据列登记主锚（文件:行号）。

| 编号 | 论据 | 分类 | 证据 | 说明 |
|---|---|---|---|---|
| E-01 | pi `navigateTree(targetId, {summarize:false, label})`：user 目标 newLeafId = parentId；label 非空追加 LabelChange 锚并推进 leaf；无 label 只 branch 不落盘；isStreaming/isCompacting 抛错；同 id no-op；目标不存在抛错。三分支枚举（R1-13 补全）：user 目标 = 前述主路径；非 user 目标（assistant/label/custom）= leaf 移到目标自身并照常落 label 锚（taiji 侧 role=user 校验拒绝，不进此分支）；目标不存在 = 抛 Entry not found。custom_message 形态气泡在 core 为 system 角色、无编辑入口，role 校验自然拒绝——该取舍经 wave-3 登记闭环 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3161-3321 锚落盘 node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:1034-1046 _appendEntry :815-819 探针 probes/pi-nav-label-anchor.real.out.txt 44/44；三分支枚举 = c08-real-pi-identity 24/24 与 r1 复审 R1-13 | 行号订正 3161-3309 → 3161-3321；「根消息 parentId=null → resetLeaf」分支常规会话不可达——首条 user 的 parent 是 message/system setup entry（探针 P11），编辑首条走 branch(U1.parentId)，setup entry 留在链上 |
| E-02 | pi 扩展命令 args = 命令名后首空格起原样余串；handler 自行按空白切分 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1600-1604 探针 synthetic P-args | 行号订正（原锚 `:956-958` 为 pi 0.84.4 旧值）；pi 不 trim 不折叠多空格，handler 须 `args.trim().split(/\s+/)` |
| E-03 | handler 抛错只发 extension error 事件（errorEvent='command'），prompt 照常 resolve；结果须事后 `get_entries` 复核 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1610-1622 :1491-1496 node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:259-261 core 消费 packages/core/src/domain/chat/useChat.ts:391-429 | 成功与抛错回执同形（disposition:handled）；双 toast（「命令 /__taiji_nav__ 失败」）为撤回同款已知行为，设计失败收敛表已登记不新增处理 |
| E-04 | `ExtensionCommandContext.navigateTree` 签名与 `RegisteredCommand.handler` 类型 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1653-1660 navigateTree :1128-1134 handler 在 :1133 rpc 包装 node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:240-248 | 行号订正（原写 `:307-314` 实为 navigateTree 声明）；rpc 包装只透出 `{cancelled}`；handler 返回值被 pi 丢弃 |
| E-05 | `get_entries` RPC 返回 `{entries, leafId}` 全文件不过滤；无 `navigate_tree` case | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:503-514 packages/runtime/src/services/ports/pi-engine.ts:171 packages/runtime/src/infra/pi/rpc-client.ts:1041-1042 | 行号订正 503-517 → 503-514（`:515-518` 是 `get_tree`）；另有可选 `since` 增量过滤（编排走无参全量） |
| E-06 | revoking hold 期受理条目出站挂起到 `endRevokeHold` 边沿；laneOf 不计 revoking | 事实 | packages/runtime/src/services/session/session-delivery-registry.ts:2107-2118 置位/释放 :1025-1027 挂起点 :841-862 waitDeliverable / currentHold :810-812 notifyWaiters :425-443 lane 不自锁前提 packages/runtime/src/services/session/message-dispatcher.ts:227-237 探针 probes/e06-revoking-hold.out.txt 12/12 | 派生命题「新 prompt 是回退后第一条」收窄：边界 B（cancel 后受理的并发条目按受理序先出，探针 B 场景）、边界 D（已过 waitDeliverable、卡在 ensureActive/inject 的条目 cancel 后仍出站，探针 D 场景）；设计难点 1 已按此收窄落稿 |
| E-07 | `sendSystemCommand` 返回 SystemCommandOutcome 四态不 throw | 事实 | packages/runtime/src/services/session/message-dispatcher.ts:82-86 :285-314 | `'sent'` 蕴含命令已执行（pi 回执在 handler 结束后才发）；`requireCommand` 为可选第三参 |
| E-08 | `sendMessage` = BeforeSend hook + submitToKernel；per-session 受理串行链 | 事实 | packages/runtime/src/services/session/message-dispatcher.ts:182 :207-210 :359-362 packages/runtime/src/interfaces.ts:175-186 | 形态补全：第 5 参 `requireCommand?`、返回含 `rejected?`/`reason?`；「内核未接线」形态 = `blocked:false + receipt:undefined`（编排须显式处理）；编辑重发不传 requireCommand（command-missing 不可达） |
| E-09 | `delivery.submit` reply 形态与 error envelope 码；segments 经 attachSegments 登记 | 事实 | packages/runtime/src/transport/session-message-handler.ts:1363-1406 | error envelope 实为三码：`message_blocked`（`:1379`）、`delivery_unsupported`（`:1383`，覆盖注册表未注入与 receipt 空 `:337-344`）、`invalid_payload`（`:1368-1370`） |
| E-10 | SessionService 对 RevokeOrchestrator 的 deps 装配与 revokeMessage 转发；handler 侧可选成员 | 事实 | packages/runtime/src/services/session/session-service.ts:598-613 :1245-1247 packages/runtime/src/transport/session-message-handler.ts:108 :258 | 计数订正：七件（原文「六件」为笔误，列举本身是 7 项） |
| E-11 | RevokeOrchestrator 待共享函数现状（readTreeSnapshot / walkActiveChain / locateTarget 双通道 / isOccupiedForRevoke / verifyRewind 三判定） | 事实 | trunk 重构后落共享模块 packages/runtime/src/services/session/session-tree-snapshot.ts：readTreeSnapshot:58 walkActiveChain:81 locateTarget:177 isOccupiedForTreeRewind:199 verifyTreeRewind:225（2026-12-01 宿主核对 packages/runtime/src/services/session/revoke-orchestrator.ts 仅存编排与信令段） | `verifyRewind` 为 private 且带 `invalidateDerived` 失效副作用（非纯函数）——C-09 采纳：三判定抽纯函数进共享模块，失效副作用留两编排各自调用点；「共享后撤回行为不变」为改造后性质 → RF-13 |
| E-12 | 派生态失效两路恒配对；按 (sessionId, customType) 双匹配派发 | 事实 | packages/runtime/src/services/session/revoke-orchestrator.ts:73-76 packages/runtime/src/index.ts:1165-1166 packages/runtime/src/services/plugin-service/plugin-entry-invalidation-dispatch.ts:17-18 scripts/check-cross-process-literals.mjs:11-13 | scheduler-manager 插件订阅已退役、现无订阅方（`grep onEntriesInvalidated resources/plugins` 零命中）；结论保留——沿用同一串保持单一失效信号串，未来订阅方零改动；行号随 trunk 重构（纯函数搬 session-tree-snapshot.ts）更新 |
| E-13 | hasRunningWorkflow 判定与 session_tree 终止后台 run | 事实 | packages/runtime/src/services/session/session-service.ts:601-602 extensions/universal/subagent-workflow/src/workflow-events.ts:666-690 |  |
| E-14 | `__taiji_nav__` 现状注册（显式 await navigateTree）与参数三件套单测 | 事实 | extensions/taiji/host-internals/src/host-commands.ts:63-69 extensions/taiji/host-internals/src/__tests__/agent-ext.test.ts:148-160 探针 real P4/P6c | 现状单参 handler 收两参命令 → 整串当 entryId 抛错、树不动（N1 落地前 fail-safe） |
| E-15 | TAIJI_NAV_COMMAND、六码闭集、SessionRevokeMessageReply；新增 RPC 登记点 | 事实 | packages/shared/src/protocol.ts:2434 :2441-2452 :2464-2466 :238 :460-557 :560-562 :1128 :1820 :2688 :2952 :4005 packages/runtime/src/transport/session-message-handler.ts:258 packages/runtime/test/route-coverage.test.ts:15,93-119 | 第 5 处接口名订正为 `ServerMessageMapBase`（`ServerMessageMap` 是其派生类型 `:3836`）；登记点共七处（+runtime 分发表 `:258`）；`:536` 清单 = `CLIENT_MESSAGE_TYPES`，用途已查明（完备性断言 + route-coverage 对账，登记硬性） |
| E-16 | `DeliverySubmitReply` 形态可嵌入 editAndResend reply 成功臂 | 事实 | packages/shared/src/protocol.ts:2550-2562 | state/lane 是 `DeliveryFrameEntry` 索引访问类型，嵌入不引入新类型依赖 |
| E-17 | revokeMessage 四件先例（端口 → transport → 装配 → mock 门面） | 事实 | packages/core/src/domain/chat/api-port.ts:74 packages/core/src/transport/api/domains/session.ts:442-444 packages/renderer/src/composables/features/chat/useChat.ts:72 packages/core/src/transport/mock/index.ts:1049-1052 | mock 先例如实回 `no-mapping`；`AssertExact`（ packages/core/src/transport/mock/index.ts:1056）要求参数表逐字一致 |
| E-18 | useChat 现状（editAndResend / submitNewMessage 记账尾段 / handleRevokeMessage / REVOKE_ERROR_TOAST_KEYS） | 事实 | packages/core/src/domain/chat/useChat.ts:1408-1411 :1034-1048 :531-536 :68 |  |
| E-19 | truncateFrom 不可变切片；reconcileHistory 服务端基线优先；appendUser 无条件尾插 | 事实 | packages/core/src/domain/chat/mutations.ts:75-86 packages/core/src/domain/chat/store.ts:161 :761-787 :822-845 | appendUser 锚点订正「约 :812」→ `:822` |
| E-20 | message_end(user) 先于 reply 的极端时序已有处理 | 事实 | packages/core/src/domain/chat/useChat.ts:1029-1043 packages/core/src/domain/chat/effects/registry.ts:112-156 |  |
| E-21 | UI 入口现状（canEdit / 无 testid / isSessionEditable / 返回值被忽略） | 事实 | packages/renderer/src/components/panel/message-stream/stream-view-items.ts:200 packages/ui/src/features/chat/UserBubble.vue:174-183 packages/ui/src/features/chat/UserBubble.vue:437-453 packages/ui/src/features/chat/Turn.vue:603 | `isSessionEditable` 变量名反义：真值 = 生成中，模板以 `!isSessionEditable` 放行 |
| E-22 | history 读侧按 leafId 活跃链裁剪；编辑重发后 session.history 不含旧消息 | 事实 | packages/runtime/src/infra/pi/session-entry-mapper.ts:185-246 :243-246 packages/runtime/src/services/session-history.ts:464-485 verify-taiji 撤回剧本 p1-chat-revoke:88-100 探针 real P7/P12 | D1 的「history 引擎具体文件」定位缺口已解决（文件如左列）；裁剪按 parentId 链、与 label 值无关；游标翻页窗口边界 → RF-2 |
| E-23 | appendMessage 把新 user 挂当前 leaf 之下；回退后 leaf = label 锚 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:827-837 node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:738-751 node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:51-55 探针 real P3/P7 |  |
| E-24 | LabelEntry 消费按 type 分派不按 label 值分流；taiji:revoked 生产写入点两处 | 事实 | packages/core/src/domain/chat/apply-entry.ts:780-783 no-op packages/core/src/domain/session-trace/trace-rows.ts:289-294 仅展示 extensions/taiji/host-internals/src/host-commands.ts:67 packages/runtime/src/services/session/revoke-orchestrator.ts:44 scripts/check-cross-process-literals.mjs:28 :54-60 | 两增量：① `:28` 头注要求新增跨进程契约串在 GROUPS 登记（`taiji:edited` 须登记 packages/shared/src/protocol.ts + extensions/taiji/host-internals/src/host-commands.ts 双文件）；② `:54-60` 钉死 `'taiji:revoked'` 双文件（抽纯函数时常量留 revoke-orchestrator.ts）。引证订正：原引 census 文档无 label 字样，换 packages/core/src/domain/chat/apply-entry.ts:780 + packages/runtime/src/infra/pi/pi-session-data.ts:168 |
| E-25 | verify-taiji 能力面（createInstance / mockLlm.requests / page / protocol / ui / 退出码） | 事实 | verify-taiji runner 库 instance 件:271 :279-283 :395-397 :483-485 :700 verify-taiji runner 库 mock-llm 件:248-256 verify-taiji runner 库 protocol 件:76 :446-462 verify-taiji runner 库 ui 件:68 verify-taiji runner 入口:562 :564 | 「scenario runner 输出含 verdict=pass 行」为虚构：stdout 只有 `JSON.stringify(result)`（含 `"verdict":"pass"`） 字面 `verdict=` 串只进 verdict.json（ runner 输出（:504））；R1 预期已改为 `contains:"verdict":"pass"` |
| E-26 | e2e-map 登记字段与 tsx 直 import 源码可行性 | 事实 | docs/testing/e2e-map.json _meta.fields scripts/validate-e2e-map.mjs:42 :104-110 scripts/select-affected-e2e.mjs:151-157 tsx 实测 runtime/core/host-internals 三包 exit 0 | `.agents/skills/verify-taiji/**` 不入 git，不得作 asset（只能出现在 run 字串） |
| E-27 | 新增 session 内容读者须在 census 登记归类 | 事实 | docs/constraints.json:3132-3145 C-proc-28 docs/architecture/session-readers-census.md:55 R4 锚 :184 N13 行 | 触发形态修正：`readTreeSnapshot` 搬家后 N13 行文件指针失效（R4 命中文件名变化），须同 commit 改登记并补消费方 |
| E-28 | host-internals 为 npm 发布包，源码改动需 changeset；builtin 随应用打包 | 事实 | extensions/taiji/host-internals/package.json:2-3 1.6.1 无 private scripts/changeset-versionable.mjs:1-10 | 漏 changeset 是 WARN 不是 FAIL（`:10`）——「需」为纪律要求而非机器门禁 |
| E-29 | occupancy 四维是忙闲唯一存储；isOccupiedForRevoke 直读四维 | 事实 | packages/runtime/src/services/session/types.ts:51-58 :78 :124 packages/runtime/src/services/session/revoke-orchestrator.ts:251-255 | occupancy 为可选字段（缺省按空闲，ensureActive 失败可见） |
| E-30 | 既有 delivery.edit 是在途队列条目原位编辑，与编辑重发是两个功能 | 事实 | packages/runtime/src/transport/session-message-handler.ts:1489 :1497 packages/runtime/src/services/session/session-delivery-registry.ts:1997-2000 :2466 editEntry 只动活跃条目 packages/shared/src/protocol.ts:1318 | 命名依据：`session.editAndResend` 维持（Q3 已裁决） 区别在 api.md 写明 |
| E-31 | toast i18n 键位置与 restoreDraft 纯文本通道 | 事实 | packages/ui/src/locale/zh-CN/composable.ts:20-25 packages/ui/src/locale/en-US/composable.ts:22-27 packages/renderer/src/i18n/locales/zh-CN.ts:13 转出口 .githooks/check_i18n_locale_sync.py:7-8 packages/core/src/domain/chat/useChat.ts:576-580 | 键实体在 ui locale（非 renderer locale，renderer 仅 re-export）；对账脚本覆盖两棵树；任务根已补 `packages/ui/src/locale/` |
| E-32 | turn 失败后 leaf 形态与同 id no-op 风险 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3170-3172 node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:307-320 error 落 assistant entry 探针 pi-kill-midturn-leaf.out.txt 6/6 e32-failed-turn-assistant-entry.out.txt 3/3 real P10 | 触发条件收窄：失败 turn（流错误 / abort）恒写 assistant(error/aborted) entry，不触发；唯一可达路径 = turn 中途强杀（SIGKILL/崩溃）后重放 leaf = user entry，navigateTree 同 id 静默 no-op → nav-failed（撤回同款，Q7 登记 docs/todo） |
| E-33 | （原）typecheckCommand 不含 @taiji/frontend，renderer 类型检查只能靠 pre-commit 兜底 | 虚构 | edit-resend 运行配置 :4 typecheckCommand 已含 @taiji/frontend :3 testCommand 已含 pnpm --filter @taiji/shared test | 删除原因：运行配置已含 frontend typecheck 与 shared test，前提失效；Q2 / Q10 一并关闭；编号保留不重排 |
| E-34 | （原）`scripts/` 不是 e2e-map 看护根 | 事实 | scripts/select-affected-e2e.mjs:81-85 目录资产 ≥2 即成根 :91-94 startsWith 判定 .githooks/install-hooks.sh:2684 --staged 拒绝 探针 e34-e2e-map-watch-root.out.txt | 结论反转：`scripts/` 是看护根（90 条资产直接登记），`scripts/probes/edit-resend/` 新探针未登记无法提交——登记为硬性（Q4） |
| E-35 | 编辑目标为未送达内核条目时 UI 接线可达 | 事实 | packages/core/src/domain/chat/useChat.ts:465 morph 跳过 direct packages/core/src/domain/chat/queue-projection.ts:26-28 过滤 direct 失败条目无队列区重试行 packages/runtime/src/services/session/session-delivery-registry.ts:1584-1587 受理失败广播 message.error packages/core/src/domain/chat/effects/registry.ts:326 finalizeSession 清 pendingSend | C-04 采纳双态路由（难点 8）：未送达条目 → `delivery.cancel` + 普通发送（保持现状语义），已送达/无条目 → 树回退编排；消除相对现状的回退；case B12 |
| E-36 | 是否新增 constraints 条目「已送达消息的树变更必须经 runtime 树回退编排」 | 事实 | docs/constraints.json _meta.fields.enforcement review/machine/none 三型 scripts/validate-constraints.mjs:57 :97-104 | review 类合法（先例 C-proc-28 用 review-data-governance；现仓 review 124 / machine 60 / none 8）；Q9 已裁决采纳（edit-label 枝登记并跑 scripts/validate-constraints.mjs） |

## 外部接口核实表

外部接口簇形态级条目（形态 = 调用形态与设计依赖字段；case 列指 acceptance.md 编号）。

| 接口 | 形态 | 依据 | case |
|---|---|---|---|
| pi `navigateTree`（扩展命令上下文动作） | `(targetId, options?: {summarize?, customInstructions?, replaceInstructions?, label?}) → Promise<{cancelled}>`；user 目标 leaf=parentId、label 非空落 LabelChange 锚并推进 leaf、isStreaming/isCompacting 抛错、同 id no-op、目标不存在抛错；rpc 包装只透出 `{cancelled}` | node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1653-1660 node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3161-3321 node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:240-248 | T1、T2 |
| `RegisteredCommand.handler` | `(args: string, ctx: ExtensionCommandContext) => Promise<void>`，返回值被 pi 丢弃 | node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1128-1134 :1133 | B11 |
| 扩展命令 args 通道 | args = 命令名后首空格起原样余串，不 trim；命令执行结果只能事后复核 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1600-1604 :1610-1622 | B11、T1 |
| handler 抛错通道 | 只发 `extension_error`（extensionPath=command:<名>、event=command、error=message），prompt 照常 resolve handled；core 对 errorEvent='command' 弹命令失败 toast | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1610-1622 node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:259-261 packages/core/src/domain/chat/useChat.ts:391-429 | B5 |
| `get_entries` RPC | 返回 `{entries, leafId}`（全文件不过滤，滤 session header；可选 `since`）；pi 33 个 RPC case 无 `navigate_tree` | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:503-514 packages/runtime/src/services/ports/pi-engine.ts:171 | T1 |
| `MessageDispatcher.sendSystemCommand` | `(sessionId, commandLine, requireCommand?) → SystemCommandOutcome` 四态（sent / extension-missing / pi-reclaimed / error）不 throw；'sent' 蕴含命令已执行 | packages/runtime/src/services/session/message-dispatcher.ts:82-86 :285-314 | B3、B4 |
| `MessageDispatcher.sendMessage` | 五参（…, requireCommand?）→ `{blocked, rejected?, receipt?, reason?}`；hook 否决已广播 message.error；受理串行链保证到达序=提交序；未接线形态 = blocked:false + receipt:undefined | packages/runtime/src/services/session/message-dispatcher.ts:182-238 :352-374 packages/runtime/src/interfaces.ts:175-186 | B7、B9 |
| `delivery.submit` handler | reply `{clientUuid, state, lane, isCommand?}`；error envelope 三码 `message_blocked` / `delivery_unsupported` / `invalid_payload`；segments 经 `registry.attachSegments` | packages/runtime/src/transport/session-message-handler.ts:1363-1406 | B7 |
| `__taiji_nav__` 注册（现状） | 单参 handler，`await ctx.navigateTree(entryId, { summarize:false, label:'taiji:revoked' })`；既有单测断言参数三件套逐字 | extensions/taiji/host-internals/src/host-commands.ts:63-69 extensions/taiji/host-internals/src/__tests__/agent-ext.test.ts:148-160 | B11 |
| 协议登记点（新增 RPC 七处） | ClientMessage 联合 / `CLIENT_MESSAGE_TYPES` 清单 / ClientMessageMap / ServerMessage 联合 / `ServerMessageMapBase` / `ReplyPayloadMap` / runtime 分发表；漏登记红在完备性断言与 route-coverage | packages/shared/src/protocol.ts:238 :460-557 :560-562 :1128 :1820 :2688 :2952 :4005 packages/runtime/src/transport/session-message-handler.ts:258 packages/runtime/test/route-coverage.test.ts:15,93-119 | T1 |
| `DeliverySubmitReply` | `{clientUuid, state, lane, isCommand?}`，可嵌入新 reply 成功臂 | packages/shared/src/protocol.ts:2550-2562 | T1 |
| history 读侧活跃链裁剪 | `computeActivePathEntries` 按 leafId 沿 parentId 回溯裁剪；与 label 值无关；游标翻页窗口 leaf = 窗口末条（边界见 RF-2） | packages/runtime/src/infra/pi/session-entry-mapper.ts:185-246 packages/runtime/src/services/session-history.ts:464-485 packages/runtime/src/services/session/history-reader.ts:398 | T1、T2 |
| pi `appendMessage` | 新 message entry 挂当前 leafId 之下；user 的 message_end 在 agent loop 起步即发 | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:827-837 node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:738-751 node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:51-55 | T1 |
| occupancy 四维 | `SessionOccupancy {turn, compacting, bash, handingOff}` 是忙闲唯一存储与广播源；可选字段缺省按空闲 | packages/runtime/src/services/session/types.ts:51-58 :78 :124 packages/runtime/src/services/session/revoke-orchestrator.ts:251-255 | B1 |
| turn 失败 / 强杀落盘形态 | 失败 turn 恒写 assistant entry（stopReason error/aborted）；turn 中途强杀后重放 leaf = 最后一条 user entry，navigateTree 同 id 静默 no-op | node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:307-320 探针 pi-kill-midturn-leaf.out.txt e32-failed-turn-assistant-entry.out.txt | T2 |

## 未核实风险

登记不采信（推断级） 编号为三簇去重合并后的统一编号。finish 时进结束报告。

- RF-1（簇A R1）：在 pi `agent_settled` 扩展事件发射窗口内发出 nav 信令时命令被 pi 延迟执行；扩展 handler 耗时超过 runtime RPC 等待上限时 `client.prompt` 先超时 → `sendSystemCommand` 回 error → nav-failed，而延迟的 nav 随后仍执行（树回退但未投递）——触发条件：agent_settled 窗口内发起编辑；与撤回同款暴露，后果 = 界面按 nav-failed 重拉时树已回退、编辑稿回填输入框（不丢数据、不双发）
- RF-2（簇A R2）：history 游标翻页窗口以窗口末条为 leaf，翻到旧分支所在页时该页按旧分支回溯、旧 user/assistant 可能出现——触发条件：编辑/撤回后翻页加载旧分支所在页；尾读/重开/重启路径不受影响（探针 P12 已证）；撤回同款（ADR-0076 已登记口径）
- RF-3（簇A R3）：真机主会话是否确实走 mock-http 通道未在实机验证（模板残留 provider 会导致 requests 为空）——触发条件：实例装配异常；缓解已落稿：T1 前置断言 `requests.length > 0`（acceptance 断言清单 T1 行）
- RF-4（簇B R-B1）：T2 重启实例后 mock server 重建，`instance.mockLlm.requests` 变成新数组、剧本游标归零——触发条件：T2 在 stop() 之后读重启前请求记录，或重启后再发消息；缓解：重启前保存 requests 引用，重启后不发新消息
- RF-5（簇B R-B2）：真机 case 就绪/turnEnd 等待缺省各 180s，冷启动或首次 vite 编译慢可能超预算——触发条件：冷启动慢；缓解已落稿：T2 超时已放宽至 600000，探针内按需传 `waitReady({timeoutMs})`
- RF-6（簇B R-B3）：真机探针依赖 .agents symlink（不入 git）与桌面环境——触发条件：无 .agents 的 clone 或 CI 环境；缓解：登记 L2 + serial，不进 CI 消费面（先例 E2E-ACCEPT-01 同形态）；R2-06 wave-4 补记：B13 / B14 / B15 / B17 四条轻量 case 同样依赖 `.agents/` verify-taiji lib 与 pi 二进制（worktree 初始化即备 非 git 跟踪） acceptance.md 各行场景列已尾注声明
- RF-7（簇B R-B4）：`FILE_APPEND_ONLY` 判据依赖 pi 不重写既有 session 文件（`_rewriteFile` 只在空文件初始化/版本迁移/分支写新文件时触发）——触发条件：探针实例用旧版本 session 文件模板或触发 fork/branch；缓解：探针自建会话即规避
- RF-8（簇B R-B5）：scripts/select-affected-e2e.mjs 缺省 base `origin/main` 是残留 ref（落后 main）——触发条件：不传 `--base` 跑 `--check`；缓解：S1 与人工复跑显式 `--base main`（S1 命令已写死）
- RF-9（簇B R-B6）：既有登记 `E2E-PLUGINPROBE-01` 的 run 字串用技能内相对路径（与 R1 同错误形态）——触发条件：有人按登记的 run 从仓库根执行；既有登记问题不属本任务，只记录不改
- RF-10（簇C R-01）：E-06 边界 B 在真实 UI 的可达概率（编辑 RPC 在途窗口内用户再点发送，或 WS 命令通道直达）未实测——触发条件：编辑在途窗口内并发发送；内核行为已探针证实，UI 频度靠时序推算
- RF-11（簇C R-02）：E-06 边界 D 在生产的可达概率（beginRevokeHold 时条目正卡在 ensureActive/inject）未实测——触发条件：ensureActive+inject 窗口内发起编辑；登记 docs/todo（内核既有暴露面，撤回同款）
- RF-12（簇C R-03）：direct lane 受理失败的现实频度（需 pi 在 idle 态拒绝 prompt，如 respawn 竞态）未知——触发条件：pi idle 态 prompt 抛错；C-04 双态路由采纳后影响面 = B12 cancel 分支的触发频度
- RF-13（簇C R-04）：E-11「共享后撤回行为不变」只能由改造后回归证实——触发条件：纯函数搬家引入回归；缓解：既有撤回段单测（ message-dispatcher.test.ts）+ R1 回归兜底
- RF-14（簇C R-05）：E-22 对 `taiji:edited` 锚的实机复核（T2）未跑——触发条件：T2 实机执行前；缓解：机制按 parentId 链与 label 值无关（事实），T2 在 trunk 落地后跑
- 已消解（登记备查）：簇B R-B7（core `useChat` 的 `t()` 能否解析 renderer locale——Q6 已裁决键落 ui locale，前提消失）；簇C R-06（`reconcile('abort-idle')` 与编辑稿续走的到达序——空闲态队列为空，前提互斥，无需升级）

## 探针清单

全部在 `<repo>/.run/tree-plant/edit-resend/probes/`，自建临时数据目录（`mkdtempSync`，显式设 `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` / `TAIJI_AGENT_DATA_DIR`，不触 `~/.pi` 与 `~/.taiji`） 幂等可重跑。磁盘实际为 5 个脚本 / 6 份输出（ pi-nav-label-anchor.mjs 有 synthetic / real 两种模式各一份输出；派单 brief 所记「8 个探针脚本」与磁盘不符，按磁盘事实登记）。

| 脚本 | 输出 | 断言 | 覆盖论据 |
|---|---|---|---|
| pi-nav-label-anchor.mjs（synthetic 模式：`node scripts/probes/edit-resend/pi-nav-label-anchor.mjs "$PWD" synthetic`） | `pi-nav-label-anchor.synthetic.out.txt` | 45/45 | E-01、E-02（P-args：原样余串 + 尾随空格不 trim）、E-05、E-23 |
| pi-nav-label-anchor.mjs（real 模式：真 pi 1.0.0 + 仓内 host-internals，`node … "$PWD" real`） | `pi-nav-label-anchor.real.out.txt` | 44/44 | E-01（P4/P5/P11）、E-03（P6/P6b/P6c）、E-05（P3）、E-07（P4 回执时序）、E-14（P4/P6c）、E-23（P3/P7）、E-25（P8）、E-32（P10）、G01/G04/G06/G07 |
| pi-kill-midturn-leaf.mjs（真 pi SIGKILL 中途） | `pi-kill-midturn-leaf.out.txt` | 6/6 | E-32（K1-K4：文件尾 = user entry、重放 leaf = user、同 id no-op、目标仍在链） |
| e06-revoking-hold.mts（真实 `createSessionDeliveryRegistry` + 内核） | `e06-revoking-hold.out.txt` | 12/12 | E-06（A：F1 形态全链；B：边界 B 受理序先出；C：cancel 生效；D：边界 D 仍出站） |
| `e32-failed-turn-assistant-entry.mts`（真实 `@earendil-works/pi-agent-core` Agent 三失败形态） | `e32-failed-turn-assistant-entry.out.txt` | 3/3 | E-32（抛异常 / error 流事件 / abort 均产出 assistant entry） |
| e34-e2e-map-watch-root.mjs（真实 scripts/select-affected-e2e.mjs 判定函数） | `e34-e2e-map-watch-root.out.txt` | exit 0（信息型：看护根 = true、未登记命中非零） | E-34 |

亲核记录：宿主复跑 e06 12/12 一致、pi-nav-label-anchor real 44/44 一致。

## 标红处置记录

三簇全部标红项与处置去向（已采纳进设计 / 已关闭 / 登记风险）。

| 簇 | 项 | 处置 |
|---|---|---|
| A | N1 引入新跨进程契约串 `taiji:edited`，机检登记落点在任务根外（E-24 增量 1） | 已采纳：任务根补 scripts/check-cross-process-literals.mjs；Q1 裁决 GROUPS 登记 `taiji:edited` 双文件，edit-label 枝同 commit |
| A | E-32 风险表述与真实触发条件不同（失败 turn 不触发，中途强杀才触发） | 已采纳：E-32 行改写 + Q7 按 E-32 新触发条件改写（登记 docs/todo，缓解列入显式不做） |
| A | E-01「根消息 null → resetLeaf」分支常规会话不可达 | 已采纳：E-01 行补注（探针 P11 证实；「expectedParentId 为 null」短路分支为无害死支） |
| B | A1：R1 命令 scenario 相对路径不可行（runner 按 cwd 解析，实测 exit 2） | 已采纳：acceptance R1 命令补 `.agents/skills/verify-taiji/` 前缀 |
| B | A2：R1 预期 `contains:verdict=pass` 必红（stdout 只有 JSON.stringify(result)） | 已采纳：改 `contains:"verdict":"pass"`；E-25 论据行删虚构子句 |
| B | A3：B11 命令 `../../scripts/probes` 相对包目录解析错误（必红） | 已采纳：改 `../../../scripts/probes/…`（cwd = extensions/taiji/host-internals） |
| B | A4：B1 可观测来源 `get_tree` RPC 不存在于 runtime WS 协议 | 已采纳：改读实例数据目录 session JSONL 活跃链（`findSessionFile` 先例）或 `session.history`；B1 断言清单已改写 |
| B | A5：core toast 键在 `packages/ui/src/locale/`，不在任务根（E-31） | 已采纳：任务根补 `packages/ui/src/locale/`；E-31 更正；Q6 新键集落 ui locale |
| B | A6：`scripts/` 是看护根，探针不登记 pre-commit 必红（E-34） | 已采纳：E-34 结论反转改写；Q4 升级为强制登记（`E2E-EDITRESEND-01`，探针与登记同 commit） |
| B | A7：E-33 / Q2 / Q10 与当前任务配置不符（配置已含 frontend typecheck 与 shared test） | 已采纳：E-33 删除（编号保留标删除原因）；Q2 / Q10 关闭 |
| C | C-01：E-06 派生命题两处探针实证边界（B / D） | 已采纳：难点 1 / 表 2 F1 / ADR-0076 对照表 cancel 行措辞收窄；B 登记取舍、D 登记 docs/todo；T1 场景注记落 acceptance |
| C | C-02：E-34 虚构（同 B/A6） | 已采纳（同上） |
| C | C-03：E-31 部分虚构（同 B/A5） | 已采纳（同上） |
| C | C-04：E-35 可达且新设计回 no-mapping 是相对现状的回退 | 已采纳：core `editAndResend` 双态路由（难点 8 / 表 5 I1 范围注记 / 状态转移表新行 / 枝表 / api.md）；case B12 新增 |
| C | C-05：E-12 订阅方退役，「面板残留」理由不成立 | 已采纳：难点 6 / E-12 行理由改为「单一失效信号串」；结论保留 |
| C | C-06：scripts/check-cross-process-literals.mjs 钉死 taiji:revoked 双文件 + taiji:edited 登记义务 | 已采纳：E-24 行补两增量；实现要点 2 明确常量留 revoke-orchestrator.ts；Q1 落 GROUPS 登记 |
| C | C-07：E-33 / Q10 虚构（同 B/A7） | 已采纳（同上） |
| C | C-08：E-32 收窄（同 A 第 2 项） | 已采纳（同上） |
| C | C-09：verifyRewind 为 private 且带失效副作用，「只共享纯函数」需让步 | 已采纳：实现要点 2 / api.md `verifyTreeRewind` 行——三判定抽纯函数，失效副作用留两编排各自调用点 |
| C | C-10：锚点勘误（E-04 `:1133`、E-02 1.0.0 实装行号、E-19 `:822`、E-10 七件） | 已采纳：论据清单对应行已按簇产物更正 |

### 编号对照

| 编号 | 含义 |
|---|---|
| D2 | 论据核实阶段（tree-plant 扎根 D2） |
| S2 / P7 / P11 | 探针场景编号：S2 = 非 user 目标信令形态、P7 = label 锚落盘形态、P11 = 首条消息 parent 形态 |
| R1-* / R2-* | 定向复审轮 1 / 轮 2 发现编号（台账见 prune-findings.json） |
| P-xx / A-xx / E-xx | 修剪发现编号（三组攻击）/ 攻击组 A 发现编号 / 论据清单编号 |
| C-09 / C-proc-28 | 复审加固条目编号 / 读者普查约束编号 |
