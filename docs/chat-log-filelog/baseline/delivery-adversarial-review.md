# chat-log（fix-chat-duplicate-msg）delivered 终态对抗式核验

- 核验对象：HEAD `4762589f7`（finish.gitHead `4ed661c58`，finish.json 2026-12-01T09:39:37Z，terminal=delivered）
- 核验方式：只读；读了 AGENTS.md / TEST-STRATEGY.md / test-quality / code-domain-review / tree-plant 门禁契约；核了 finish/prune/root/trunk/branch 记录、29 条 case 的探针与剧本源码、exec 证据、全部历史 run 的 verdict；实跑了轻量探针 C4 / S4 / 三条不在 testCommand 内的测试文件与两包 typecheck；未启动真机、未跑全量套件、未改任何仓内文件（`git status` 仍 clean）。
- 结论：**有条件通过**。核心目标（删除合并启发式、单一日志 + 水位、切回 / 重连 / 重启零重复）有真实证据支撑；但完成声明有 6 处 P1 缺口（其中 1 处是 core 状态机的已 witness 缺陷），P2 若干。

## 一、对用户 6 个问题的直接回答

1. **29/29 是否真实覆盖原始目标**：核心目标 G1/G2/G3/G7 有有效证据（`mergeBaselineWithLive` 等三函数生产代码零命中——本次 grep 复核；T1/T2 真机断言为具体计数与哨兵序；K1/I2/C2/C3 断言精确到值）。但 4 处验收文本与证据不符：R1 声称覆盖 4 族 custom_message 通知（剧本自己标 notProvable，只覆盖 background-bash）；S4 声称 btw-replay 头注已修正（第 7 行仍写 `mergeBaselineWithLive`，探针把该断言降级为 WITNESS）；C2/C3 写「脱敏 fixture ②/③」（不存在文件，数据是探针内联常量）；design「切回/重连首屏延迟不劣于改造前 → P1」P1 根本不测这项。
2. **三个复现 fixture / 性质测试 / 切回 / 重连 / 重启 / seq-gap / identity / watermark 证据**：只有 fixture ① 是文件（`e2e/fixtures/chat-log/midturn-7plus7.json`，手写合成、`eventOrder` 是散文，非录制；C5 已 registered）；②③ 无文件。修复前「红」的复现脚本已删（rootcause-review.md:5「临时复现文件已删」），同一产物红→绿链未保留。性质测试 C4 真实有效（0.6s、2000 步、120 次 epoch 翻转、80 次陈旧快照拒绝、每步投影对拍 + entryId 唯一），但参照系是探针自建的快照镜像，且明确不含「runtime 重启 seq 归零」形态。切回/重连/重启：T1/T2 真机断言扎实（历史 28/31、36/36 稳定）。seq-gap：C2 断言 `content.length===3` + appliedSeq 收敛，有效。identity：I2 断言到 warn 次数与具体值，有效。watermark：S5/T1/SNAPSHOT_FROM_LOG 有效。**但 S3 的 runtime-restart 形态用的是单调 W（13≥10），真正 seq 归零形态只是 WITNESS（见 P1-1）。**
3. **prune 18/18 mutation**：数字虚高。`.run/tree-plant/chat-log/exec/prune-mutation-audit-final/` 的 red log 显示：C1、C9 被 esbuild `TransformError`（删 `case`/`if` 行造成语法错）杀死，探针根本没跑；C7 的变异对象是探针自身（`C7-review-fix.mts` 的 `const uiDeps = read(...)`，删后 `ReferenceError`）；A2/B4/B3 是 `ReferenceError` 崩溃杀死；C4 只保护 api.md 一行文案（正则匹配）。真正行为级击杀约 10/18（A1、B1、B2、B5、B7、C2、C3、C8 + B6/C6/B8 的「AST 检查确实执行了」）。coverage：51 条（HOST-NOTES 写 59），30 条 not-applicable，card-05/5、5a–5e 六条共用一句理由；B6 与 C6 文本、reproCmd、mutation 完全相同（同一发现记两条，「fixed 18」实为 17）。
4. **delivery.md 的 undefined 行 / 人工验收点 / notProvable**：5 行 `undefined：✗ 越界或未核` 是 tree-plant 生成器 bug（`readBranchRecordsTolerant` 正则 `/^branch-.*\.json$/` 把 `*.problems.json` 当枝记录读，tree-plant.mjs:2879-2889、3006-3008），finish 自身的范围核对（extraChecks「改动 ⊆ 任务根」）是通过的；本次独立核对 `git diff --name-only 32cde783e..HEAD` 158 个文件全部落在 design.md 任务根内。人工验收点 3 项（流式视觉、渐隐视觉、mobile 动作通知）未执行且如实声明——其中 mobile 的 B5 修复（`appendActionNotice` → `notice.append` RPC + 回执）只有探针/单测，无真机。notProvable 里 R1 的 4 族通知与 acceptance 文本直接矛盾（见 P1-4）。
5. **单测数量 / typecheck 被当行为证明**：finish 的 testCommand / typecheckCommand 只覆盖 shared/core/runtime(4 子目录)/ui；renderer、mobile-renderer、extensions/taiji/host-internals 三包有 9 个源码改动 + 5 个测试文件改动却不在终裁里（本次实跑：host-internals 25 passed、mobile-renderer 25 passed、两包 typecheck exit 0——是证明缺口，不是红灯）。7070 这类数字只是套件绿，不构成行为证明；行为证明来自探针与真机。
6. **flake 被重跑掩盖**：存在。finish 第 2 回合（17:24:40）三项红：I1 侧栏超时、prune 输入陈旧、工作区不干净（`.run/tree-plant/chat-log/finish.problems.json`）；HOST-NOTES 把该回合记为「仅 K1 旧探针与任务根漏登记」，漏记 I1。I1 失败现场：`.session-item:has-text("chatlog-IB")` 20s 不可见，而侧栏已渲染（visibleTestIds 含 `session-list-header`、`default-project-*`）；dataDir 随后清理，根因不可追。另有 `instance.dispose` 45s 超时 9 次（switch-back ×4、offscreen-turns ×3、revoke-refresh ×1、thinking-on-demand ×1），HOST-NOTES 称「stash A/B 证实环境性」但无留痕。

## 二、P0

未发现 P0。

## 三、P1（must-fix）

### P1-1 core 状态机：epoch 记录先到 + 新纪元低 W 快照被规则③ 拒收，且新纪元记录全部被 no-op 门丢弃（已 witness，未闭合）

- 证据：
  - `packages/core/src/domain/chat/store.ts:731-740`——`message.epoch` 分支只改 `st.epoch`、清 `records`，**不复位 `st.watermark` / `st.appliedSeq`**。
  - `store.ts:548-560` 规则③：`replyEpoch === st.epoch && snapshot.watermark < st.watermark → 整张丢弃`。epoch 记录把 `st.epoch` 置 2 后，新进程的低 W（seq 从 1 起）快照恰好命中。
  - `store.ts:768-769`：`seq <= st.watermark || seq <= st.appliedSeq → return`——旧水位 500 仍在，新纪元 seq 1..500 的全部记录被丢弃。
  - `packages/core/probes/chat-log/epoch-flip.mts:198-212`（S3 `witnessRecordFirstLowWatermark`）进程内实证：epoch=2、watermark 仍 500、快照 W=3 被拒、投影保持 `w-old-u1`，打印「not a FAIL, semantics unchanged」。
  - `docs/chat-log/t1-rootcause.md:458-466`：登记为「分析推断，未实证……交宿主与 T2 一并裁决」，T2 通过后无闭环行。
  - 可达窗口：`packages/runtime/src/index.ts:1891-1896`「WS listen 后独立并行任务」`runStartupReattach`——渲染端可先于 reattach 完成订阅（`resubscribeAll` 把 `lastSeenSeq` 置 0、RPC 在途窗内 live 帧走兼容路径，subscription-state.ts:535-553），此时 `runtime-restart` 翻转广播的 epoch 记录先于任何快照到达消费方。T2 的时序固定（快照先到）所以恒绿，不能反证该窗口不存在。
- 缺口场景：runtime 重启后该 session 投影不整体替换、新纪元记录静默丢弃，直到下一次纪元事件——直接违反用户可见结果「WS 重连 / runtime 重启后对话流不重复、isGenerating 正确」。
- 建议：① `message.epoch` 分支同步复位 `watermark`/`appliedSeq`（或把规则③ 的比较基线按 epoch 作用域保存），S3 witness 改硬断言（红→绿留证）；② 补一条 transport 级探针：已订阅连接 → 翻转广播 → 新纪元低 W 快照 → 断言整体替换；或给出「翻转广播恒早于任何客户端订阅」的顺序契约证明并登记。

### P1-2 mutation 证据虚高：C1/C9 为语法错误击杀、C7 变异探针自身、A2/B4/B3 崩溃击杀、C4 仅文档正则

- 证据：`.run/tree-plant/chat-log/exec/prune-mutation-audit-final/C1.mutation-red.log`（`ERROR: Expected "case" but found "const"` … `EXIT=1`）、`C9.mutation-red.log`（`Expected ";" but found "entry"`）、`C7.mutation-red.log`（`ReferenceError: uiDeps is not defined`，mutant file = `packages/runtime/probes/chat-log/C7-review-fix.mts`）、`A2.mutation-red.log` / `B4.mutation-red.log`（`ReferenceError: pendingEpoch / selectedNotices is not defined`）、`B3.mutation-red.log`（子进程 `ReferenceError: entryStat` 被 catch 成另一种 skip 文案，FIFO 仍被跳过——没有证明「不阻塞」被探住）、`C4.mutation-red.log`（`The input did not match the regular expression`）。`prune.json` 却记 `killed: 18, survived: 0`。
- 缺口场景：C1 是 perf-batch 引入的真回归（batch 模式 inflight 为空 → 切回丢在飞正文），其探针 `C1-prune-wave2.mts` 的 `assert.deepEqual(inflight.blocks, [...'ABCDEF'])` 没有被证明能抓住回归；C9 同理（`assert.equal(epoch, 2)`）。
- 建议：改用语义变异重跑 prune——C1 把 `case 'message.delta_batch'` 改名、C9 把 `if (pending !== undefined)` 改 `===` 或删 `queued` 分支、A2 把守卫条件取反、B4 把预算常量改 `Infinity`、C7 的变异目标改为生产侧（如 `packages/ui/src/features/chat/chat-view-deps.ts` 的 `unsubscribeBody` 行）；C4 的变异应指向 `record-kinds.json`/shared 类型里的 hint 契约而非 api.md 文案。

### P1-3 finish 终裁的 testCommand / typecheckCommand 漏掉三包改动

- 证据：`.tree-plant/chat-log.json`（四包）；`finish.json.suite.tail` 只列 shared/core/runtime/ui；`git diff --name-only 32cde783e..HEAD | grep -E '^(packages/renderer|packages/mobile-renderer|extensions)/'` = `extensions/taiji/host-internals/src/{identity-bind,msg-id-mapper,index}.ts` + 2 测试、`packages/mobile-renderer/src/shell/app-runtime.ts` + 2 测试 + 2 locales、`packages/renderer/src/composables/{features/chat/useChat,panel/useChatViewDeps}.ts`。
- 本次实跑：`extensions/taiji/host-internals` vitest 2 文件 25 passed；`packages/mobile-renderer` vitest 2 文件 25 passed；两包 typecheck exit 0——当前无红灯，但完成证明不含它们。
- 建议：testCommand/typecheckCommand 补 `@taiji/renderer`、`@taiji/mobile-renderer`、host-internals（或在 finish 记录里附三包运行日志），重跑 finish。

### P1-4 acceptance R1 声称覆盖的 4 族 custom_message 通知实际未覆盖，api.md 对账表对应行无 case

- 证据：`docs/chat-log/acceptance.md:23`（R1 行「覆盖面含 custom_message 通知族（subagent-bg-notify / workflow-result / managed-session-notify / subagent-directive）」）；`.agents/skills/verify-taiji/scenarios/chat-log-export-equiv.mjs:124` notProvable「四族……faux 在孙进程不可达——custom_message 通知族覆盖面取可得的 background-bash」；最终 run `verdict.json` notProvable 同句；`docs/chat-log/api.md:111-112` 两行（隐藏完成通知折叠行 / 子代理定向气泡）的 case 列写 R1。
- 缺口场景：用户裁决「所有对话流会显示的内容都要纳入」中最常见的三类（subagent 完成、workflow 结果、managed session 通知）只有机制级覆盖（同为 custom_message entry 路径），没有族级重同步证据；finish 的 `contains:EXPORT_EQUIV_OK` 看不见。
- 建议：补轻量探针——用 `entry_appended` fixture 注入三类 custom_message entry（含 `display:false` 与 `subagent-directive`），断言日志折叠 ≡ `replayEntries`、切快照后仍可得；或把 api.md 两行改为「人工验收点 / registered」并同步 acceptance 文本。

### P1-5 I1 侧栏超时 flake 被重跑掩盖，且宿主笔记漏记

- 证据：`.run/tree-plant/chat-log/finish.problems.json`（17:24:40，三条含「case I1（identity-bind）终态重跑未通过」）；`.run/chat-log-artifacts/identity-bind/20261201-172219/chat-log-identity-bind/summary.jsonl` scenario.run `waiting for locator('.session-item:has-text("chatlog-IB")')`，visibleTestIds 含 `session-list-header`、`default-project-current-chip`、`session-mode-groups`；随后 `dataDir.cleanup gone:true`。`HOST-NOTES.md`「finish 第 2 回合失败仅 K1 旧探针与任务根漏登记」漏记 I1。
- 缺口场景：`session.create` 回包后侧栏项已出现但文本不含 label（label 回写晚于列表渲染？groups 模式折叠？）；无日志无法归因。同类脆弱性已有先例（t1-rootcause.md:543 R3 的 `:has-text` 子串误中 fork 项）。
- 建议：I1 激活改 testid/按 sid 激活（verify-taiji `ui.activate` 已有此能力，其他剧本在用）；scenario 失败时保留 dataDir 与 renderer 日志；连续跑 I1 ≥3 次登记结果；在 t1-rootcause 或 verify-taiji 已知问题里登记该 flake。

### P1-6 绿 case 内的 WITNESS 与过期登记

- 证据：S4——`packages/renderer/src/stores/btw-replay.ts:7` 仍写「内部 mergeBaselineWithLive」，`acceptance.md:41` 写「头注已按文件直读语义修正（B#1 顺手修复）」，`shell-entries.mts:102-110` 把该断言降级为 WITNESS；`t1-rootcause.md:472-478` F-2026-11-30-6 的根因行「该枝生产改动未合入本 worktree」已过期（枝已合入，文件没改）。C4——`property-fold.mts` `witnessNoticeGap` 仍打印「known gap F-2026-11-30-3」，而 F-3 已由 T-f F7 快照 `notices` 段修复（`store.ts:600`），登记行 `t1-rootcause.md:443-450` 无闭环。S3——见 P1-1。
- 缺口场景：读「29/29 绿」的人无法得知 3 条 case 各带一条未过的观察项。
- 建议：修 btw-replay 头注一行并把 S4 断言恢复为硬断言；C4 witness 改为断言带 `notices` 段的快照后提示行仍在；F-3/F-5/F-6 三条登记落闭环行。

## 四、P2（suggestion）

- **P2-1 delivery.md 五行 `undefined`**：tree-plant 生成器 bug（见一.4）；建议向 tree-plant 报 `readBranchRecordsTolerant` 正则排除 `.problems.json`，修后重跑 finish 让完成证明不再带假 ✗。
- **P2-2 C5 ② 的扫描范围是手抄的过期子集**：`packages/core/probes/chat-log/static-scan.mjs:41-76` `TASK_ROOTS` 缺 `packages/runtime/src/services/ports`、`packages/renderer/src/composables/features/chat`、`packages/renderer/src/composables/panel`、`packages/runtime/src/index.ts`（均有生产改动）。本次 `git diff … | grep -E '^\+.*set(Timeout|Interval)\('` 全 diff 零命中，性质成立但 case 覆盖小于声明；建议从 design.md 任务根解析或按 `git diff --name-only <baseCommit>` 取范围（单数据源）。
- **P2-3 fixture 证据链**：fixture ① 手写合成却标 `sanitized`，②③ 无文件；修复前红未留证。建议 acceptance 文本改「内联场景」，补一条用真实 pi 帧录制的生成脚本（C5 registered 的代价已知），或在 T-a1 的测试里保留「旧实现复现 8604」的对照说明。
- **P2-4 性能目标对账**：P1 的 longTasks 指标 before=0→after=0（`~/.agents/skill-data/verify-taiji/fix-chat-duplicate-msg/20261201-173744/chat-log-perf-compare/report.md`），无判别力；design.md:49「切回 / 重连首屏延迟不劣于改造前 → P1」P1 不测（指标只有 longTasks/refAssignments/layerPeak）；后端 CPU 无 case（U6 ③ 随 L13a 删除、tee 采样显式不做）。建议 P1 加重同步耗时采样，或把该行改「人工验收点 / 显式不做」。
- **P2-5 C4 性质测试不进 CI**：仅探针（e2e-map E2E-CHATLOG-03 `runnable:false`），vitest 无 property 测试；0.6s 的进程内资产应升 R1（TEST-STRATEGY「e2e 逐步单测化」）。
- **P2-6 验收修订 8/12 无原因**：`acceptance-revisions.json` 4 条「未注明」+ 4 条「--run」（参数误传）；本次核对 acceptance.md 最后一次改动（4ed661c58）只加「编号对照」节、未改断言，但记录本身无法自证。
- **P2-7 发现去重与覆盖表计数**：B6≡C6（文本/reproCmd/mutation 相同）、「fixed 18」实为 17；coverage 51 条非 59；card-05/5、5a–5e 六条同理由。
- **P2-8 `instance.dispose` 45s 超时**：9 次失败全部「进程未停」且当回合产品断言全 PASS；A/B stash 证据无留痕。建议把 A/B 记录落 `exec/`，并在 verify-taiji 已知问题登记。
- **P2-9 K1 探针在终裁前改语义**（4ed661c58）：case ③ 从「闭合块迟到 delta 放行一帧」改为「被权威体回收、零帧」——与 C8 per-client 语义一致、可接受，但 api.md `client.ack`/delta_batch 行与 ADR 未写明该语义。
- **P2-10 skill 提示行 DOM 面不可证**：T1/T2/R3 的 notProvable 均指向 `skill-input-marker-pollution` 使含 `<taiji-skill/>` 的发送文本无 clientUuid 锚 → 内联行结构性不可达，只能断在 notice 记录侧；建议用不带标记的 prompt 走 `skill_missing` 分支补 DOM 断言。
- **P2-11 tree-plant finish 不写结束报告**：`tree-plant.mjs` v5.1.1 无 `report.md` 写入路径（gates-cli.md:54 承诺的 `.run/report.md` 不存在），残余风险只剩 delivery.md 的人工验收点与 C5 registered 两处落点（技能问题，非本任务）。

## 五、复核过的「真证据」（不复述清单，只列锚点）

- 合并启发式确已退役：`grep -rn "mergeBaselineWithLive\|consumeBaselineUserText\|protectedSeg" packages/*/src` 生产代码零命中。
- T1 终态：`switch-back/20261201-172622` 断言含 outputTokens=各 step 之和、哨兵序、切回无 `get_entries`、`reason=switch-back` 诊断行、`logDump` 非空。
- T2 终态：`reconnect-restart/20261201-172701` 27 条断言含 `first=epoch@1 total=13`、`epoch=2`、RST-TEXT-2=0（未落盘内容不复活）、无 `Restart succeeded on port`。
- 历史稳定性：reconnect-restart 自 2026-11-30 09:12 起 17 连绿；switch-back 自 21:23 起 5 连绿（18:00-18:12 的 4 红在 gpu 枝开发窗口）；export-equiv 17:51 起仅 1 次 `TAIJI_AGENT_SUBAGENT` 环境守卫红。
- 10 份真机剧本实体与 `refs/skills-snapshot` 哈希一致（`git hash-object` 对拍 10/10 SAME），仓外资产可复现。
- `git status` 核验后仍 clean。
