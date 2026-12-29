# 五领域 diff 评审 P2 backlog（行为/契约类，不随手修）

状态：待排期——来源 = `.tmp/domain-model-rollout/reflections/` 五份 diff 评审（2026-12-29）中涉及行为或契约变更的 P2/P1 候选；能一行改的已随手修（见 diff-review-fixes.md），本文件只登记「动了会改行为/契约，需设计或裁决」的项。一行一条：现象 / 位置 / 建议 / 优先级。

1. 合并时移植 main-tip live-sync 设置页对账能力（P1 级，main-tip-drift）：main tip 在已删路径 `provider-live-sync/src/{index,instances-bridge}.ts` 落了「设置页单 provider 刷新后 instances reconcile」+120 行与 `model-refresh-command-reconcile.test.ts`，分支已删该包，合并为 modify/delete。位置：main 提交 `0de74c13d5` / `8966998f7e` / `8d60446a9e` / `a4aa389d79`；落点 `extensions/universal/provider/src/live-sync/`。建议：合并前手工移植三处改动 + 测试，并在 merge-parity 加「刷新命令先对账再刷新」断言。优先级：高（合并阻断级能力丢失点）。

2. 合并后验证 stall abort × plan.abort 双转移（P1 级验证项）：main tip 新增 `AbortSource` `'stall'`（output-stall-guard，ADR-0190 例外⑧）与分支新增 `plan.abort` bridge 反向方法（`session-service.ts` 经 `callPiBridge('plan.abort')`）是两条独立触发链，合并后若同时触发，plan 状态机可能收到两次 transition（表外 fail-fast）。位置：main-tip `message-dispatcher.ts:101` × 分支 `plan.abort` 链。建议：合并后用 mock pi 复放「plan 模式下输出停滞」验证并锁定单一 transition。优先级：高（合并后首验项）。

3. agent resume 清 noProgressTurns 可绕 no-ask 硬阈值（P1 候选，goal）：`goal-control-adapter.ts` handleResume 清 `noProgressTurns`，no-ask 托管下 agent 可在 report_blocked 后立即 resume 形成「无进展→blocked→resume」抖动，C4 双阈值失去收终意义。建议：`noAsk` 生效时 handleResume 保留 noProgressTurns（或要求 reason）。优先级：中；需用户裁决（涉及 agent 自主权边界）。

4. 幂等键材料过窄（session）：`stableIdempotencyKey`（`session/src/manager/index.ts:195-220`）只取 sessionId/prompt/notifyId/name/cwd，`message.manage` 判别字段（messageId 等）不进键——同会话两次并发在途的不同 manage 调用同键被 `method-router.ts:113-129` 在途合并。建议：键材料 = action 全部语义字段归一化，或 manage 策略改 `idempotency:'none'`。优先级：中（当前 bootstrap 单发无触发路径，属防御性收口）。

5. `removeAllListeners("exit")` 越权（pi-subagent-cli）：`host-bridge-bootstrap.ts:183,189` 移除子进程全部 exit 监听而非自身 listener；当前无受害方（`spawn-run-pump.ts:563` 用 close 事件），属脆弱写法。建议：持有并 removeListener 自身 listener。优先级：低。

6. principal-registry issueChild 无去重：`runtime/infra/host-bridge/principal-registry.ts:89-141` 同 (parent, subagentId, runId) 多次签发各建 binding，子进程从未 connect 即退出的 binding 只随 parent revoke 清理。票据随机非安全问题，属内存卫生。建议：签发前同键旧 binding 置换或登记「一次性语义」注释。优先级：低。

7. 子开关依赖不可表达（provider）：routes 关则 quotaWatch 随子工厂缺席，但 `ExtensionFeatureDeclaration` 无 `requires` 维度，UI 派生视图仍显示 quotaWatch enabled。位置：`packages/shared/src/extension-features.ts` + mandatory-extensions.json。建议：增 `requires?: string[]`，`extensionFeaturesOf` 派生纳入依赖，quotaWatch 声明 `requires:["routes"]`，validate 脚本同批更新。优先级：中（涉及声明契约面，需设计）。

8. 【已修 766e740c8】zcode family 端口键与 SessionRef 契约矛盾：family 路由 fileName 已改为契约形态锚 dbPath（SessionRef.file zcode 语义），树构建 root sessionFile 改执行时现查（MF-1 行为保持）；`dispatchPortAction` 只调 `port.read` 不调 `resolve` 的「契约超前于实现」部分维持登记（resolve() 仍无生产消费方）。

9. 【已修】Host Bridge 客户端复用判定：`installPiBridgeClient` 复用 READY 实例前判 `processInstanceId` 相等（不等则 close 旧实例并重建，新票据不再被旧连接吞掉）；同 pid 的重复 bootstrap 幂等复用不变。

10. 【已修 2d9c7a7d4 + 门控测试补齐 f870c512e】`runId: params.subagentId` 失真：EngineRunContext/SpawnRunParams 增 additive `runId` 字段（wire EngineRunParams.runId 由 server 帧入口注入），spawn-runner 7b bootstrap 改传真 runId，ctx.runId 缺失 fail-fast；grant runId 与锚解耦有测试锁定。教训：`pi-engine-bundle.test.ts` 在 fs 集成池（默认档不收集），首版漏补该文件两处局部 ctx 字面量的 runId 致门控档 2 红——fs 池文件必须门控档定点实跑验证，默认档绿不等于门控档绿。

11. 测试期 fs 噪声（session 门控档）：stdout 多条 `[subagents] sessions-index write failed`（fs-guard 拦截非 tmp 写入），1026 例仍全绿。建议：该写点测试期注入 tmp 路径。优先级：低。

12. e2e-map `E2E-PIPE-42` scope 41 条仅 27 唯一：合包时旧 rule scope 并集未去重（provider ×4 / session ×3 / permission ×2 / base-tools ×2），功能等价但不整洁、掩盖旧 rule 并入痕迹。位置：`docs/testing/e2e-map.json`。建议：去重并在 note 登记并入来源。优先级：低。

13. 【已修】test-budgets 合包键位补齐：`scripts/test-budgets.json` 补登记 `extensions/shared/ext-kit`、`extensions/taiji/host-bridge`、`extensions/universal/base-tools|notify|provider|session` 六条 `pending-calibration` 键位（现 11 个带测试脚本的扩展目录全覆盖，24→30 条）；`docs/design/high-time-consume-tasks-optimization-and-guardrails.md` P2-5 方案 B（终态仅 5 键）仍为待用户裁决的设计稿口径，裁决实施时随全表一并收口。优先级：低。

14. 【plan 侧已修 5efa49dc5，其余维持】goal logger 名与 customType 前缀旧包名：plan 域 logger 已改 `goal/plan`（4 文件 + 测试 spy + SKILL.md + 日志契约登记表 pi-plan:log → goal/plan:log）；scheduler 的 `DISPATCH_CUSTOM_TYPE_PREFIX='pi-scheduler:'` 是磁盘契约冻结维持；scheduler/todo 现有裸名 logger（'scheduler'/'todo'）与 exec-skills（'pi-exec-skills'）未改，按包 grep 需求再议。

15. `file-lock-unification-and-reaper-sink.md` 16 处现状提法指向已删包：`@zhushanwen/pi-file-lock` / `extensions/shared/file-lock` / `pi-ext-guards` 现状提法（非 S/T 情境叙述）。建议：按终态模式重写该文档现状段（file-lock 已入 ext-kit）。优先级：低。

16. plan.json/goal.json domain-slices 跨域导航：`docs/testing/domain-slices/plan.json` summary 已注明扩展侧并入 goal，但 goal.json 未显式引用 plan 域。建议：goal.json contracts/sharedBy 增一条指向（导航性，非功能）。优先级：低。

17. renderer `ExtensionActions.vue` testid 含 `@zhushanwen/` 前缀：`extension-feature-@zhushanwen/pi-goal-plan` 形态，Playwright 可用但不如 basename 稳。建议：改 basename（涉及既有 e2e 选择器面，需同步改 spec）。优先级：低。

18. 生效时机注释两处口径 + restartHint i18n 未核实：`ExtensionActions.vue:42` 与 `ExtensionPage.vue:34` 对「子开关生效时机」表述不一（实际机制 = spawn 期写 extension-features.json，新 pi 进程即生效）；restartHint i18n 文案与机制一致性未核实。建议：核实后统一注释与文案口径。优先级：低。

19. ExtensionFeatureDeclaration 之外的 canvas mutate 广播序断言（provider 评审建议固化）：「连续两次 mutate 广播序保持」建议在 runtime canvas transport 补显式断言。优先级：低。

20. bte 独立安装形态与 goal/scheduler 等其他包的 README 依赖声明：base-tools 已补「需与 pi-notify 同装」（本批随手修），其余吸收包的独立安装形态声明未盘点。建议：README 面一次性盘点。优先级：低。

## 第二轮 diff 评审新增（2026-12-29 返工批）

21. 【已修 723ea4653】goal 边表无 `paused→complete`（第二轮 P2-F，用户裁决「都修复」）：用户 pause 后 agent 判定目标已达成时可直接 complete（终态化≠恢复推进），边表补 `[active, paused] --complete--> complete`；blocked 不加边（先 resume 或 cancel）。测试锁定：5×5 穷举基线 9 条合法边 + adapter「pause 后 complete 成功且 history/appendState 落盘」。
22. 【已修 af5081452】E3 revising 恢复口径不统一（第二轮 P2-C，用户裁决「都修复」）：revising 分支恢复改为先落盘收窄值（revising→planning）再 steer，与 dispatching 分支同口径（恢复只消费一次，S16 无重复打扰）；测试锁定首次落盘 + 二次 session_start 零 steer 零落盘。
23. 【已修 e508e7e5b】zcode 真库 schema 版本门拒绝（第二轮 N-1，环境事实非分支引入）：`KNOWN_ZCODE_SCHEMA_VERSIONS` 扩至 ['0.16.5','0.17.3','0.18.4']——真库探针逐项核验后准入（宿主 0.18.4 全链 307 候选/1387 行/4554 parts 零坏行/role 直方图正常；隔离 0.17.3 open+版本读+空库不抛）；版本门超出已知集仍 fail-visible。provider F3 no-candidate 提醒（第二轮 P2-2c）已裁决维持代码现状，登记在 `docs/todo/phase10-pending-rulings.md` 第 2 条（d2d5a6659）。
24. 【已修 e0cce227b】子开关 label 英文未本地化（第二轮 P1①）：15 键约定键方案（`extensionFeatureLabelKey` 单源 + ui locale zh/en 各 15 键 + renderer te 回落 manifest label），locale 全量锁测试防回潮；restartHint 同批补「子开关」措辞（backlog #18 的 restartHint 部分完成）。
25. 【已修 be53744e3】rename manual=false × mode=agent-tool 静默无能力组合（第二轮 N-4）：load 期 warn 一次（工具未注册 + handler 跳过的组合说明 + 恢复动作），显式全关不提示。
26. Host Bridge 断连撤销子孙 binding 但不 drop 子孙连接（第二轮 N-2，P3）：孙进程在自然退出前仍可持 stale binding 发起 allow:'any'/'subagent' 方法；`host.issue_child_bootstrap` 因 parent binding 已删而 not_authorized（安全）。修法一行：`dropConnection` 内对 revoke 返回的 doomed 列表逐个 dropConnection。优先级：低。
27. subagent 重连后失权（第二轮 N-3，P3 零触发路径）：同 processInstanceId 新 hello 替换旧连接时旧 binding 已被 revoke，`issueChild` 必 not_authorized；`client.ts` 无重连逻辑当前不可达，将来加 pi 侧重连须把 revoke 限定在非替换断连。优先级：低。
28. marker 表可补注 SESSION_MANAGER_MARKER 共生产者（第二轮 surface P3-③）：`docs/plugins/architecture.md` / `extension-points.md` 的 marker 生产者表可加一句注记——`subagent-workflow/src/interface/tool/message-manage-tool.ts` 经 callMarkerRpc 也发 SESSION_MANAGER_MARKER 帧（main 既有，非分支引入）。优先级：低。
