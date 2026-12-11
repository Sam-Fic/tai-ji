# subagent 域用语落地残留：账字构词与全局词表裁决冲突待收口

状态：待裁决（2026-12-11 goal-attack-finish 遗留项 P3③ 用语命名落地处置时登记；机械可修部分已落地，本条只剩需要用户裁决的词表冲突）。

## 已落地部分（无需再动）

- CONTEXT.md 五个统一语言词条已注册且带中英对照：轮收条（lastRound）/ 失败分类（FailureCause）/ 债权结清（SettlementReason）/ 失联清点（lost settlement）/ 被接管轮（prompt disposition = handled）——`docs/domain-model.md` subagent 域节头的词条引用不再悬空。
- 「转录」（T014 明令禁用）全仓零命中。
- 消息投递域与 subagent 域的忙时行为分野已写进 docs/domain-model.md（在途执行显式忙拒 vs 投递记录通道排队，R10/D1 裁决）。

## 待裁决：账字构词

subagent 域新术语使用了「账」字构词（记账 / 覆盖记账 / 账本 / 落账 / 计账），其中「覆盖记账」已作为正式词条登记进 docs/CONTEXT.md（模型意图词条）——但全局用语词表（`~/.agents/wording-tables.md`）的用户 2026-11-27 裁决是「『账』字造词禁止」（效率账条目 + 财税隐喻族替换表），两者冲突。词表本体在 `.agents/`（不入 git），本仓无法单方面收口，两条路：

1. 词表放行：把 记账/覆盖记账/账本（及是否含 落账/计账）登记进词表白名单或条件保留表，域术语保持现状；
2. 域术语改写：按词表裁决给替换词（如 覆盖记账→覆盖意图持久化、账本→事件文件），docs/CONTEXT.md 词条与代码注释同批改。

裁决前现状：词表扫描（word-scan.py）对本域命中的违禁账字构词约 50 处（packages/subagent-core/src + docs/domain-model.md + docs/CONTEXT.md，排除白名单「对账」「台账」后）。其余词表存量命中（族/面族/守望等 1600+ 处）为全仓存量债，不属本条范围。
