# 需求来源清单（运行 `chat-log-filelog`）

D1 / D2 / 全部攻击与评审角色的唯一需求输入。原话逐字，不改写。裁决记录按时间序，后裁覆盖前裁。

## 一、需求原话（逐字）

### 2026-11-28（原事故会话 `01a22252-1231`，根治对话流重复消息）

1. 「看看截图里面，是 #01a22231-d95f-761c-9fd3-248b30b31dd7 这个会话，为什么里面有重复的两段消息 text ？这个问题你看看之前的commit，应该修复过好几次了，但是还是没有彻底解决。详细分析下原因。」
2. 「你说的并不是事实，因为每次让 agent 分析修复，每次都说已经修复了，你如何保证你的这次一定是真的修复了根因？派 k3.1-pro subagent 对你的分析进行对抗式审查。要求从根源上进行修复，不考虑预算，有无限 token，可以允许进行重构，甚至全部推翻进行重写，力求整体架构上要解决这个问题。」
3. 「最小原型是什么样？就是立刻会有效，并且是确定性有效的是只有方案 A 吗？」
4. 「为什么不穷举所有可能的情况，难道没有一种可以收口统一所有场景的方案吗？这种有序+消息唯一性的方案，在计算机软件中比比皆是吧」
5. 「不急，继续分析，这种方案有没有性能问题，面对字节流式信息如何处理，比如思考链，有没有办法在保证顺序和唯一性的前提下，优化前后端性能」
6. 「同时降低 cpu 和 gpu 负担」
7. 「理论上所有对话流会显示的内容，都要纳入」

### 2026-12-01（本会话：方案重选与重启动）

8. 「阅读 <pi 会话 jsonl>。这个会话的需求，整体目标是什么？如果基于 dev-0.13.8 这个分支来做，可以完全颠覆整个当前分支的方案，并且有无限预算，可以整体重构和重写，那么什么方案才是最合理的？」
9. 「可以，你这个方案是正确的。将 dev 合并到会话分支，然后继续走 tree-plant 进行设计」——批准 `baseline/filelog-first-principles.md` 的整体方向（文件即日志），并指令把 dev-0.13.8 并入本分支（合并提交 `61d36addd`）后重新走 tree-plant 设计。

## 二、裁决记录

| 日期 | 裁决 | 效力 |
|---|---|---|
| 2026-11-28 | `textFinalized` 作 live-only 判据的短期方案：否决（对抗审查三个反证），不得再提 | 沿用原运行 sources.md，继续绑定 D1 |
| 2026-11-28 | B 族「双日志补身份」路线：不做——本质仍是维护两条日志的一致性，窗口结构性存在 | 沿用，继续绑定 |
| 2026-11-29 | 运行配置裁决：零定时器（ADR-0190 禁令；批节拍由 pipe 分块驱动）、记录进日志 / 提示不进日志的双通道、思考链按需拉取 | 已实现并交付（perf-batch / conflation-ack），成果随合并保留 |
| 2026-12-01 | **整体方向：文件即日志**（pi 会话文件 = 唯一有序事实日志，runtime 不保存日志副本）——批准 `baseline/filelog-first-principles.md`；其附属裁决一并生效：① runtime 内存日志（现行分支 `packages/runtime/src/services/session-log/`）废弃重做；② 放弃向 pi 文件写 `taijiMsgId`（identity-bind 的写入侧退役；对已写字段的处理归设计裁决）；③ ADR-0097 边界解释：「事件触发的确认读文件」不属于「以轮询或监视文件模拟实时」；④ 基线 = dev-0.13.8 并入本分支（`61d36addd`），在合并结果上重做日志架构 | 本运行的总裁决 |
| 2026-12-01 | 交互层已交付成果（delta 拍批 + 偏移幂等 + 思考链按需拉取 + client.ack 合并 + GPU 减负 + notice 记录化 + 全部真机 case 与对账表）与日志位置无关，原样复用 | 约束 D1：设计以「替换日志底座、保留交互层」为前提 |

## 三、已批准基线文档（D1 必读，输入路径）

| 文档 | 内容 | 效力 |
|---|---|---|
| `baseline/filelog-first-principles.md` | 需求回顾、根因再定性、第一性原理（九条已核实事实带 文件:行号）、五套候选方案对比、推荐方案（三层模型 / 六条派生规则 / 协议消息 / 状态机 / 不变量 / 已知缺陷消除 / 资产处置 / 落地顺序 / 风险 / 验收标准） | 用户批准的方向基线；D1 在其上产出正式设计文档，可修订但须写明修订理由 |
| `baseline/delivery-adversarial-review.md` | 对现行分支 delivered 终态的对抗评审全文：P1×6 / P2×11 缺陷（epoch 先到低水位快照被拒、未知 key 回退末位 assistant、懒种子窗口、mutation 证据虚高、finish 漏三包等） | 新设计必须对其中架构类缺陷逐条给出构造性消除或显式登记 |
| `docs/chat-log/design.md`（原运行） | 现行分支的完整设计（方案 A：runtime 内存日志） | 仅作被替换方案的参照与其「对话流可显示内容对账表」的枚举基线；其机制描述不再是本运行的设计依据 |
| `docs/chat-log/api.md`（原运行） | 现行分支的协议帧 / 登记表 / 对账表 / 挂点 | 同上；其交互层设计（delta_batch / body.subscribe / notice / client.ack）是复用部分的契约参考 |
| `docs/chat-log/t1-rootcause.md`（原运行） | 现行分支运行期登记的全部缺陷发现（F1～F8、F-2026-11-30-1～17） | 新设计验证自身是否重新引入同类问题 |
| `docs/chat-log/upstream-facts.md`（原运行） | 25 条已核实上游事实（taiji 13 / pi 8 / 复现 3，带 文件:行号） | D2 复核行号即可采用；pi 语义以 baseline/filelog-first-principles.md 第一至九条事实为准（两者冲突时以后者为准，后者基于 pi 1.0.0 dist 亲核） |

## 四、环境盘点（扎根第 0 步，宿主亲自盘点；2026-12-01 于合并提交 `61d36addd` 后核实）

| 项 | 内容 |
|---|---|
| 测试入口 | 子包 vitest：`pnpm --filter @taiji/shared\|@taiji/core\|@taiji/runtime\|@taiji/ui exec vitest run src`（运行配置 testCommand 已装配）；运行配置另有 testTimeoutMs 900000 |
| 类型检查入口 | 子包 `typecheck` 脚本（shared/core/runtime 用 tsc，ui/renderer/mobile-renderer 用 vue-tsc）；运行配置 typecheckCommand 装配六包 + host-internals tsc（renderer 实名 `@taiji/frontend`，见 D2 环境簇修正） |
| 真机验证入口 | `.agents/skills/verify-taiji/`（剧本经 runner 驱动：`node <verify-taiji>/run.mjs` 或仓内薄壳 `e2e/chat-log/*.mjs`；**直接 `node <scenario>.mjs` 是假绿**——剧本只导出 meta 与 run(ctx)，直跑退出码 0 零断言〔D2 环境簇实测〕；退出码 fail=1 / degraded=0，verdict.json 落 artifactsDir）+ `select-affected-e2e` 选择受影响 case；原运行已交付 10 个 chat-log 真机场景（e2e/chat-log/ ↔ verify-taiji/scenarios/chat-log-*.mjs ↔ e2e-map 登记） |
| 新增测试或探针文件须登记的清单 | `docs/testing/e2e-map.json`（校验 `node scripts/validate-e2e-map.mjs`；pre-commit `--staged` 防漏登记）、`docs/constraints.json`（`node scripts/validate-constraints.mjs`）、`docs/architecture/data-source-registry.md`、`scripts/check-session-hidden-surface.mjs`（hidden 字段登记）、`.githooks/check_platform_divergences.py`（平台分支登记）；pre-commit 全量门禁在提交时强制 |

## 五、派发档位（本运行）

- 深评角色（D1/D2/D3/D4/D5）= `mid-glm`（2026-12-02 用户裁决：分析走 mid-glm；派发不携带模型参数）。
- 执行角色（编码-测试循环）= `lite-glmf`（2026-12-02 用户裁决：模型恢复 glm 系，派发恢复 lite-glmf；期间 lite-ds 过渡实例跑完当前 verify 枝，不中断；派发不携带模型参数）。
