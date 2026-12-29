# 阶段 10 移交待裁决项（5 条，不代裁）

状态：第 2 条已裁决（维持代码现状），其余待裁决——来源 = 领域模型落地阶段 9 桶④「模型硬契约冲突待用户裁决」+ 阶段 10 验收新增，2026-12-29 落幕落盘入 git（防收官清理即丢）。每条附冲突双方与建议；裁决后按常规交付线处理并更新本文件状态行。

1. **canvas·C10 宿主门控形态**：pi 1.8.0 `agent-loop.js:574-582` 原生支持 `execute` 返回 `{isError:true}`（与 throw 的差别在 content/details 保留）。现状 = throw（`extensions/taiji/host-bridge/src/artifact/index.ts` execute 门族）；改结构化返回需先对拍 agent 可见错误文案与 GUI marker 错误通道。二选一：改代码 / 维持 throw 并登记理由。

2. **provider·F3 no-candidate 提醒**：MVP 08:277/:460/:482 要求抛错前注入提醒且标「不可裁（契约注册）」；代码 `extensions/universal/provider/src/aggregation/hint.ts:75` 有意不注入（错误文案已承载 /quota-wait 指引，design.md 裁决）。二选一：改代码补注入 / MVP 删「不可裁」标注改「no-candidate 不注入（有意裁决）」。**已裁决：维持代码现状**（2026-12-29 用户裁决采纳「不注入」——hint.ts:75 有意不注入、错误文案已承载 /quota-wait 指引；MVP 08:277/:460/:482 的「抛错前注入提醒」措辞按本裁决修正，MVP 侧修订不再追）。

3. **goal·resume 权限边**：模型 4.18 `paused→active` 泛化 resume 允许 agent 撤销用户 `/goal pause`（无 suspension.kind 区分）——产品安全面。建议模型把 user-pause 拆独立边（仅用户或显式授权可 resume）；实现侧 `handleResume` 已补「user-pause 不得擅撤」提示词纪律（阶段 9 MF-3），状态机边未拆。

4. **provider·RouteDecision/RouteOutput 撞名消解**：MVP 类型名 `RouteOutput`（route() 返回类型）与源码符号 `RouteDecision`（`agg/router.ts:326`）撞名。二选一：源码改名 RouteDecision→RouteSelectionResponse（跨 5 包 churn）/ MVP 类型注明源码别名（包 json 卡已带注，2026-12-29 回写）。

5. **`M.features[].default` 双源（R-PKG-11）**：M 声明层 `default` 与扩展侧硬传 `true` 双源并存（未来改默认即可能漂移）。推荐②删字段（enabled = !disabled.has(key)，本轮 10 子开关全默认开零语义损失）；若未来需默认关再按需加回。
