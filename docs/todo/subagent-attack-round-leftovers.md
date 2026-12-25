# subagent 攻击轮遗留（F1/F2/F2b 收尾后未修项，待裁决/待补测）

状态：未修复——2026-12-15 F2b 批登记。行为缺陷（视角三 MF-1…MF-7、视角二 M1…M6）已在 fcf406c39 / ef1db9fe2 / 83f367ab6 与 F2b 批清零，本文件承载各攻击回复 suggestion 段仍未处理的部分。逐条附证据锚点；修复或裁决后按条删除，全条清零即删本文件。

来源：攻击视角一（会话内交付，报告正文未落盘；条目名经 F2b 任务转述，锚点为本批现状核对）· 视角二（临时报告 `attack-rename-residue-report`，`.tmp` 不入 git，登记时点摘录）· 视角三（临时报告 `attack-report-test-quality` §二 suggestion，同上）。

## 视角一（4 条）

### A1 rebuild 静默少员（组对账读侧宽容无上报）

- 锚点：`packages/subagent-core/src/execution/notify/group-tracker.ts:360-410` `rebuildGroupMembers`——读失败（ENOENT/权限）、坏行、无 groupId、parentSubagentId 不匹配全部静默 `continue`（:358 注释自述「漏员不炸对账」）。
- 风险：组交付判定对丢文件/坏事件成员静默少员，缺员组可能被当「全员已交付」提前结清；无显式上报通道（违反事实驱动⑧「失败显式上报」的张力点）。
- 处置方向（需裁决）：读侧失败计数 + 交付载荷携带「少员」事实，或裁决宽容边界的显式登记。

### A2 port 重取补偿（rejected 后重取端口单次重提）

- 锚点：`packages/subagent-core/src/execution/notify/notifier.ts:528-529,585-587`（投递 rejected 后 `getDeliveryPort()` 重取当前实例单次重提）+ `packages/subagent-core/src/execution/notify/group-delivery.ts:263`（同款当场重提）。
- 疑点：与 ADR-0122 事实驱动⑦「内核不建自动重试/自动恢复」的归类张力——注释自辩「一次投递尝试的同步收尾，非重试循环非定时器（RL10）」；视角一定性为补偿形态。待裁决：归「同步收尾」（保留）或「补偿性重试」（改事件驱动上报）。

### A3 fork 提示文案对 pi 原生 fork 的假陈述

- 锚点：`extensions/universal/subagent-workflow/src/injectors/fork-notice.ts:55-59` `FORK_NOTICE_CONTENT`（"Subagent tasks dispatched earlier run in the main session, which owns them. This fork will never receive their completions or results…"）+ :7 注释（taiji fork = 两个 pi 进程，主会话持有 record）。
- 疑点：文案按 taiji 双进程形态作普适断言；注入判据 `isForkHeader` 只看 header 的 parentSession/forkEntryId，pi 原生 fork 形态的会话同样命中并收到与其实际语义不符的「永远收不到结果」陈述。待裁决：注入判据收窄（只认 taiji fork 写侧特征）或措辞中性化。

### A4 markReopened 不发射组边沿

- 锚点：`packages/subagent-core/src/execution/persistence/subagent-store.ts:682` `emitMemberEdge` 调用面 = register / archived / round-started / round-idle / settled / settled-out 六种；reopen（`subagent-store-terminal.ts` markReopenedImpl，subagent-reopened 事件写点）不发边沿。
- 风险：组内成员 reopen 后组对账只靠 session_start 兜底边沿，实时面少一次 upsert 触发（due 判定延迟到下一边沿）。
- 处置方向：边沿枚举加 "reopened" 并接 group-tracker upsert 消费，或裁决 reopen 归 register 族语义（复用现有边沿）。

## 视角三 suggestion 未修条目

### B1 伪绿断言残留（S1 剩余）

- `packages/subagent-core/src/execution/__tests__/group-delivery-pure.test.ts:75` `expect(Buffer.byteLength(...)).toBeGreaterThanOrEqual(0)` 恒真空断言（上一行的「文件字节 ≥ Σ 成员正文」意图没有落成真实比较）。
- `packages/subagent-core/src/execution/__tests__/group-delivery.test.ts:65` `not.toContain("task prompt of member")` 结构性恒真——task 原文不在 `GroupDeliveryDeps.fullRecordOf` 输入面，永不泄漏。
- （同 S1 的其余恒真断言已随 F2 修：taskSentence 现已进入输入面。）

### B2 tracker 假体：deliver 抛错后未断言下一边沿重投（S2 剩余）

「deliver 抛错不炸边沿」用例只断言不抛 + logger.error，未断言下一边沿触发重投（重试语义未被钉住）。假体同步写回账本的形态保留（`group-tracker-fixtures.ts` 注释已如实声明模拟 port 受理 + notify 落账）；直投双条（outbox+notify）形态由 MF-1 专项用例承保，假体本身不模拟。

### B3 20 上限缺真实 register 链边界用例（S3 剩余）

`group-behavior.test.ts:195` 用 stub `groupStats` size=MAX 钉判定（:109 已钉 `GROUP_MAX_MEMBERS` 常量），缺「真 register 链 19→20→21」用例（第 20 成员拒绝、释放后恢复）。`GROUP_MAX_MEMBERS` 落点在 `shared/run-vocabulary.ts`（非设计稿的 domain/group-types.ts），语义等价。

### B4 组纪律文案无锚词（S4 剩余）

`tool-prompt-contract.test.ts` 锚词表无 A6 组纪律条目——`subagent-tool.ts` 组纪律文案可漂移不红；回执 `rule` 仅 `toMatch(/every member/)`（group-behavior.test.ts:226）同族弱锚。

### B5 并发池公式镜像（S5 剩余）

`concurrency-pool.test.ts:326` 测试内逐字复制 `effectiveMaxConcurrentFor` 公式（run-orchestration.ts 真函数未被调用——公式改动不红）；`subagent-service.ts` 的 `readMaxConcurrent(getAgentDir())` 接线位同缺断言（readMaxConcurrent 函数本体已有 read-max-concurrent.test.ts 承保）。

### B6 U5 收尾弱点（S6 剩余）

`packages/subagent-core/src/execution/__tests__/subagent-created-write-failure.test.ts:242` `rejects.toThrow()` 无 pattern（任何 reject 都绿）；`chat-rounds.ts:615` / `subagent-store-terminal.ts:241` 的 register 不 await，依赖「冷路径磁盘必有创建事件」假设（legacy 无事件形态未核实）。

### B7 冷路径组身份端到端缺用例（S7 剩余）

`group-tracker-fs.test.ts` 用手写 created 事件 JSON 直灌 fold，缺「真 `store.register` 带 groupId → `rebuildGroupMembers` 读出」端到端用例；G5 指纹对 undefined epoch/round 无归一直接用例（生产 `?? 0` 兜住，低风险）。

### B8 parseSubagentGroupNotifyDetails 零用例（S8）

`packages/shared/src/message.ts` 的 `parseSubagentGroupNotifyDetails`（bg-notify details 解析）全仓零测试；消费方 core notify-summary 亦无组用例。

### B9 fork-notice 接线零用例（S9 剩余）

`extensions/universal/subagent-workflow/src/index.ts` 的 `setupForkNoticeInjector` 注册行（`injectors/fork-notice.ts:118-132` before_agent_start handler）无测试——删行不红。判定纯函数面已有 fork-notice.test.ts 承保。

### B10 提交纯净度观察（S10，既成事实）

M2 提交（3b45ae519）夹带 `eslint.config.mjs` max-lines 520→545，commit message 未提。流程观察项，无法追溯修复；登记备查。

## 视角二 suggestion 未修条目

### C1 改名批次验证口径未机器化（S5）

「必跑面」应含 chat-engine-routing / conversation-continuation / logger-quiet-suite（本轮 21 红全部集中在这三个文件，验收口径未覆盖）；夹具扫描口径应扩为 `\} as (Partial<)?SubagentState\b`（单 cast 族）而非只 `as unknown as`。两口径均为流程约定，暂以本条目承载；若后续出现改名批次配套机器检查，应落进检查脚本（约定进代码原则）而非停留在登记。

### C2 e2e-map 一致性未对账（S6）

视角二 S6：B3/B4 改过 `docs/testing/e2e-map.json` 与 domain-slices，攻击未核对；F2a（83f367ab6）随门控池拆分又更新过 e2e-map。待一次按改动范围的 `node scripts/select-affected-e2e.mjs --base <ref>` 对账（待办，非缺陷断言）。

## 本批清扫排除项（F2b commit 逐出，待并发域收尾一并处理）

### D1 constraints.json 旧名 token 同步未提交（C-ext-23 authority 死链连带阻塞）

- 锚点：`docs/constraints.json` :2088（C-proc-13 summary：`doFinalizeRoundToIdle`→`settleRoundToIdle` / `markSettledOut`→`settleOut` / `markSettledOut` 补发段→`settleOut`）/ :2195（C-data-20 summary：`markSettled`→`settleSession`、`markRoundIdle`→`settleRound`、`markRoundStarted`→`startRound`、`markBatchFinalized`/`tryEnterRunning`/`adoptEngineDeath` 移出清单、`markCancelled`→legacy 桥接族措辞）——F2b D 清扫已落工作树，随整文件逐出暂存未提交。
- 连带阻塞：同文件 C-ext-23 两条 authority 与 C-sw-02 authority/scope 指向 24aa44a52 已删文件（workflow-events.test.ts / adoption.test.ts / script-analysis.ts），`node scripts/validate-constraints.mjs` 基线红 3 处——并发 wave 域（B13/B14）登记漂移，机制是否幸存 / 锁定测试落哪需该域裁决，不归本批代修。
- 处置：待对方 wave 域收尾后一并处理（死链修正 + 2 处旧名 token 同步同 commit 提交；届时跑 `node scripts/validate-constraints.mjs` 确认绿再入库）。

### D2 install-hooks.sh 摘要行同步未提交（:2464 / :3496）

- 锚点：`.githooks/install-hooks.sh` :2464（record 写点检查 ERROR 文案 `RecordStore`→`SubagentStore`）/ :3496（改名冻结白名单摘要 22 条→23 条）——两处与本批 B/C/D 同源的暂存半边已存在，但该文件被并发会话整片持有（工作树另有组身份契约检查段未暂存），按暂存保护纪律整文件排除出本 commit。
- 处置：待并发会话组身份契约改动落定提交后，两处清扫随其后 commit 重做暂存带上。
