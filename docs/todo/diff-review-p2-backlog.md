# 五领域 diff 评审 P2 backlog（行为/契约类，不随手修）

状态：待排期——来源 = `.tmp/domain-model-rollout/reflections/` 五份 diff 评审（2026-12-29）中涉及行为或契约变更的 P2/P1 候选；能一行改的已随手修（见 diff-review-fixes.md），本文件只登记「动了会改行为/契约，需设计或裁决」的项。一行一条：现象 / 位置 / 建议 / 优先级。

1. 合并时移植 main-tip live-sync 设置页对账能力（P1 级，main-tip-drift）：main tip 在已删路径 `provider-live-sync/src/{index,instances-bridge}.ts` 落了「设置页单 provider 刷新后 instances reconcile」+120 行与 `model-refresh-command-reconcile.test.ts`，分支已删该包，合并为 modify/delete。位置：main 提交 `0de74c13d5` / `8966998f7e` / `8d60446a9e` / `a4aa389d79`；落点 `extensions/universal/provider/src/live-sync/`。建议：合并前手工移植三处改动 + 测试，并在 merge-parity 加「刷新命令先对账再刷新」断言。优先级：高（合并阻断级能力丢失点）。

2. 合并后验证 stall abort × plan.abort 双转移（P1 级验证项）：main tip 新增 `AbortSource` `'stall'`（output-stall-guard，ADR-0190 例外⑧）与分支新增 `plan.abort` bridge 反向方法（`session-service.ts` 经 `callPiBridge('plan.abort')`）是两条独立触发链，合并后若同时触发，plan 状态机可能收到两次 transition（表外 fail-fast）。位置：main-tip `message-dispatcher.ts:101` × 分支 `plan.abort` 链。建议：合并后用 mock pi 复放「plan 模式下输出停滞」验证并锁定单一 transition。优先级：高（合并后首验项）。

3. agent resume 清 noProgressTurns 可绕 no-ask 硬阈值（P1 候选，goal）：`goal-control-adapter.ts` handleResume 清 `noProgressTurns`，no-ask 托管下 agent 可在 report_blocked 后立即 resume 形成「无进展→blocked→resume」抖动，C4 双阈值失去收终意义。建议：`noAsk` 生效时 handleResume 保留 noProgressTurns（或要求 reason）。优先级：中；需用户裁决（涉及 agent 自主权边界）。

4. 幂等键材料过窄（session）：`stableIdempotencyKey`（`session/src/manager/index.ts:195-220`）只取 sessionId/prompt/notifyId/name/cwd，`message.manage` 判别字段（messageId 等）不进键——同会话两次并发在途的不同 manage 调用同键被 `method-router.ts:113-129` 在途合并。建议：键材料 = action 全部语义字段归一化，或 manage 策略改 `idempotency:'none'`。优先级：中（当前 bootstrap 单发无触发路径，属防御性收口）。

5. `removeAllListeners("exit")` 越权（pi-subagent-cli）：`host-bridge-bootstrap.ts:183,189` 移除子进程全部 exit 监听而非自身 listener；当前无受害方（`spawn-run-pump.ts:563` 用 close 事件），属脆弱写法。建议：持有并 removeListener 自身 listener。优先级：低。

6. principal-registry issueChild 无去重：`runtime/infra/host-bridge/principal-registry.ts:89-141` 同 (parent, subagentId, runId) 多次签发各建 binding，子进程从未 connect 即退出的 binding 只随 parent revoke 清理。票据随机非安全问题，属内存卫生。建议：签发前同键旧 binding 置换或登记「一次性语义」注释。优先级：低。

7. 子开关依赖不可表达（provider）：routes 关则 quotaWatch 随子工厂缺席，但 `ExtensionFeatureDeclaration` 无 `requires` 维度，UI 派生视图仍显示 quotaWatch enabled。位置：`packages/shared/src/extension-features.ts` + mandatory-extensions.json。建议：增 `requires?: string[]`，`extensionFeaturesOf` 派生纳入依赖，quotaWatch 声明 `requires:["routes"]`，validate 脚本同批更新。优先级：中（涉及声明契约面，需设计）。

8. zcode family 端口键与 SessionRef 契约矛盾 + `resolve()` 生产零调用：family 路由返回 `{harness:'zcode', sessionId, file:<pi .jsonl>}` 与 `session-core/src/port.ts:100-106` SessionRef.file（zcode = sqlite 库）矛盾；`dispatchPortAction` 只调 `port.read` 不调 `resolve`，一旦接线必 invalid_input。位置：`session/reader/tool-handler.ts:384-402`。建议：family ref 按契约带 sqlite 库路径，或 resolve() 接线前登记「契约超前于实现」。优先级：中。

9. Host Bridge 客户端复用判定与注释不符：`host-bridge/src/bridge/client.ts:447-457` 注释「同 processInstanceId → 复用」，代码只查 `state==='ready'`；将来重发 bootstrap 带新票据会被静默忽略、runtime `bridgeReady` 永挂。建议：补 processInstanceId 相等判定。优先级：低。

10. `runId: params.subagentId` 失真：spawn-runner 7b 以 subagentId 充 Host Bridge 主体 runId（`wiring.ts:78,115` 仅透传非空校验）；按 runId 做归属时会错。建议：改名或拆 actor/runId 两字段（wire 契约变更，需设计）。优先级：低。

11. 测试期 fs 噪声（session 门控档）：stdout 多条 `[subagents] sessions-index write failed`（fs-guard 拦截非 tmp 写入），1026 例仍全绿。建议：该写点测试期注入 tmp 路径。优先级：低。

12. e2e-map `E2E-PIPE-42` scope 41 条仅 27 唯一：合包时旧 rule scope 并集未去重（provider ×4 / session ×3 / permission ×2 / base-tools ×2），功能等价但不整洁、掩盖旧 rule 并入痕迹。位置：`docs/testing/e2e-map.json`。建议：去重并在 note 登记并入来源。优先级：低。

13. test-budgets 5 新包未登记键位：`scripts/test-budgets.json` 49→24 条，`host-bridge` / `notify` / `provider` / `session` / `base-tools` 无键位（pending-calibration 不判定）；与 `docs/design/high-time-consume-tasks-optimization-and-guardrails.md` P2-5「终态仅 5 键」口径不一。建议：跑一轮校准补登记，或 design 稿改口径。优先级：低。

14. goal logger 名与 customType 前缀旧包名：`goal/src/plan/*` `getLogger("pi-plan")`、scheduler `DISPATCH_CUSTOM_TYPE_PREFIX='pi-scheduler:'`。customType 是磁盘契约禁改；logger 名可改 `goal/plan` / `goal/scheduler` 便于按包 grep（涉及日志消费约定，改名前核对 logging-conventions）。优先级：低。

15. `file-lock-unification-and-reaper-sink.md` 16 处现状提法指向已删包：`@zhushanwen/pi-file-lock` / `extensions/shared/file-lock` / `pi-ext-guards` 现状提法（非 S/T 情境叙述）。建议：按终态模式重写该文档现状段（file-lock 已入 ext-kit）。优先级：低。

16. plan.json/goal.json domain-slices 跨域导航：`docs/testing/domain-slices/plan.json` summary 已注明扩展侧并入 goal，但 goal.json 未显式引用 plan 域。建议：goal.json contracts/sharedBy 增一条指向（导航性，非功能）。优先级：低。

17. renderer `ExtensionActions.vue` testid 含 `@zhushanwen/` 前缀：`extension-feature-@zhushanwen/pi-goal-plan` 形态，Playwright 可用但不如 basename 稳。建议：改 basename（涉及既有 e2e 选择器面，需同步改 spec）。优先级：低。

18. 生效时机注释两处口径 + restartHint i18n 未核实：`ExtensionActions.vue:42` 与 `ExtensionPage.vue:34` 对「子开关生效时机」表述不一（实际机制 = spawn 期写 extension-features.json，新 pi 进程即生效）；restartHint i18n 文案与机制一致性未核实。建议：核实后统一注释与文案口径。优先级：低。

19. ExtensionFeatureDeclaration 之外的 canvas mutate 广播序断言（provider 评审建议固化）：「连续两次 mutate 广播序保持」建议在 runtime canvas transport 补显式断言。优先级：低。

20. bte 独立安装形态与 goal/scheduler 等其他包的 README 依赖声明：base-tools 已补「需与 pi-notify 同装」（本批随手修），其余吸收包的独立安装形态声明未盘点。建议：README 面一次性盘点。优先级：低。
