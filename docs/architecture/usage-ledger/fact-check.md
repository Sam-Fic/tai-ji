# 事实核查文档（usage-ledger）

> 状态：扎根第 0 步 + D2 三簇核实完成；宿主两道亲核通过；design.md 已按 D2 发现修订（世代 scoping WARN / 措辞 / 口径注记）。
> 核实者产物详证：`docs/architecture/usage-ledger/evidence/` 下 `d2-cluster1-interfaces.md`（8 条接口，166 行粘贴原文脚本比对零漂移）、`d2-cluster2-env.md` + `probes/`（探针脚本与原始输出）、`d2-cluster3-premises.md`（5 条前提）。

## 环境盘点

| 项 | 内容 |
|---|---|
| 测试入口 | `pnpm --filter @taiji/runtime exec vitest run src/services/usage src/__tests__/services/usage`（出处：任务仓 AGENTS.md「测试」节 vitest 分层红线 + packages/runtime/package.json scripts.test；实施期新增测试目录在此命令上扩展） |
| 类型检查入口 | `pnpm --filter @taiji/shared --filter @taiji/runtime typecheck`（出处： packages/shared/package.json 与 packages/runtime/package.json scripts.typecheck 均为 `tsc --noEmit`，宿主已核实 script 存在） |
| 真机验证入口 | verify-taiji 技能（`.agents/skills/verify-taiji/SKILL.md`）；统计页 UI 验收走其剧本形态驱动真机 dev 实例（`--data-dir` 隔离） |
| 新增测试或探针文件须登记清单 | docs/testing/e2e-map.json —— 新增测试或探针挂载文件必须先登记进该映射表（pre-commit --staged 模式防漏登记，node scripts/validate-e2e-map.mjs 结构校验） |

## 论据三分类表

分类三值：**事实**（已核实，证据=文件:行号 或探针输出文件）、**推断**（合理推导未核实）、**虚构**（无依据臆断——写明处置并删除依赖它的方案分支）。

| 编号 | 论据 | 分类 | 证据 | 说明 |
|---|---|---|---|---|
| A1 | node:sqlite DatabaseSync 可用（仅案B 相关） | 事实 | docs/architecture/usage-ledger/evidence/a1-node-sqlite.txt:2 | 案A 不依赖此条 |
| A2 | 1M 行 rebuild 估算 1.5–3s | 事实 | packages/runtime/src/services/usage/usage-ledger-store.ts:190 （rebuild 流式读取实现） | 实测 1239ms 快于估算下限；宿主复跑 1200ms 一致，偏差 <2× |
| A3 | pi session 文件 append-only（追加写不回写正文） | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:812 | 3 条边界（版本迁移一次性全量重写 722-724→754-762 / branch-fork 写新文件 / 撕裂修复只补换行）均在 B5/撕裂通道覆盖内 |
| A4 | 归一化迁移会原地替换 session 文件 | 事实 | packages/runtime/src/infra/pi/session-file-utils.ts:911 | B5 世代机制不降级 |
| A5 | toolResult.toolCallId 与 assistant toolCall id 配对字段恒在 | 事实 | packages/runtime/src/services/usage/usage-session-extractor.ts:230 （toolCallId 配对表） | 15 文件/13,490 行抽样 100% 恒在；抽样未覆盖 subagent 会话文件→未核实风险 #2 |
| A6 | 分位值数组内存上界 ~100MB@100× | 事实 | packages/core/src/domain/usage/usage-analysis-math.ts:38 （分位数组构建） | GC 后保留增量 21.7MB，远低于上界 |
| A7 | runtime 单实例单写者 | 事实 | apps/electron/main/main.ts:234 | 四层证据；残余场景（人为同 data dir 双起）与设计已登记文件锁预案一致 |
| A8 | getSessionsDir 两层布局不变式（无孙目录被扫） | 事实 | packages/runtime/src/services/usage/usage-stats-service.ts:126 | 第三层 workflow-state/ 被过滤不扫 |
| A9 | WS 帧聚合响应上界 ≈5.4MB@100× | 事实 | packages/core/src/domain/usage/usage-analysis-math.ts:145 （aggregateAnalysis 响应组装） | 21,600 组实测 4.75MiB < 10MB；复核线（groups>50k 或 >10MB 启分页）已登记 design |
| A10 | 现 scanFile 双键与游标增量行为边界兼容 | 事实 | packages/runtime/src/services/usage/usage-stats-service.ts:195 | 「size 不变 mtime 变」纯 touch 场景账本体积代价已注记（B2 fixture 覆盖） |
| A11 | 三类源全接入后的 1GB 预算（用户裁决「都要记录」） | 事实 | packages/core/src/domain/usage/usage-analysis-math.ts:160 （事件去重与世代过滤） | 主会话 11,582 事件/1.4MB + subagent 42,183 事件/4.9MB = 53,765 事件/6.3MB，100× ≈ **634MB ≤1GB（余量 1.6×）**；压缩比 75–98× |
| A12 | zcode 库 turn_usage/tool_usage 可支撑统计 | 事实 | packages/subagent-engine-sdk/src/zcode-db-paths.ts:34 | 字段完整覆盖 usage 六字段/时长/工具名/错误状态；turn_usage 14,089 行、tool_usage 528,943 行（~/.zcode 侧实测） |
| A13 | pi 引擎 subagent 会话与主会话同构 | 事实 | packages/shared/src/paths.ts:430 | 298 文件抽样，assistant 全部含 usage；可复用同一提取器 |
| A14 | subagent 记录归属键可用 | 事实 | packages/subagent-core/src/execution/persistence/manifest-store.ts:19-76 （SubagentManifest 记录类型：mainSessionId:21 / engine:58 / origin:75 / parentRunId:76） | subagents 目录下的 records 记录文件（getSubagentRecordsDir，packages/subagent-core/src/execution/assembly/path-encoding.ts:60；`<id>.json` 写点 manifest-store.ts:261）含 mainSessionId/parentRunId/origin/engine 四元组 |
| 前提2 | 去重键 k=`${fk}:${g}:${lineNo}` 可行性 | 事实 | packages/runtime/src/services/usage/usage-ledger-store.ts:96 （buildRecordKey 三段拼装） | WARN（跨世代 lineNo 索引漏计场景）已修订 design.md 两处：索引按 (fk, 当代 g) 取值 |
| 前提3 | 中位数不可跨桶分解合并 | 事实 | packages/core/src/domain/usage/usage-analysis-math.ts:38 | 配对反例严格证明；数学恒真 | GK ε-摘要为第三类近似选项仍违 R4，不改案甲决策 |
| 前提4 | nearest-rank 口径唯一无歧义 | 事实 | packages/runtime/src/services/session/gen-stats-store.ts:204 | 口径并存注记（summarizeDistribution p50=偶数双中位均值）已回写 design |
| 前提5 | cursors tmp+rename 原子写先例 | 事实 | packages/runtime/src/services/remote-config/remote-config-fetch.ts:147 | 先例锚定，非推断 |
| runtime→core 依赖边 | core 可承载聚合数学（无新依赖边） | 事实 | packages/runtime/package.json:17 `"@taiji/core": "workspace:*"` | D1 核实、D2 簇3 复核 |

## 外部接口核实表

| 接口 | 形态 | 依据 | case |
|---|---|---|---|
| getSessionsDir 两层扫描范围 | 根层 + 一层 encodeCwd 子目录，createStream+readline 流式逐条，无递归；`.tmp-migrate-*` 排除 | packages/runtime/src/services/usage/usage-stats-service.ts:126-152 | B1, B12 |
| pi session 文件 append 写入 | appendFileSync 为唯一运行期写点；版本迁移一次性全量重写与 branch/fork 写新文件为已登记边界 | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:794-814 | B5, B6 |
| 归一化迁移原地覆盖 | normalizeSessionFileInPlace 写 .tmp-migrate-<ts> 临时名后 renameSync 原地替换原路径 | packages/runtime/src/infra/pi/session-file-utils.ts:911 | B5 |
| toolCallId/toolCall id 配对字段 | assistant toolCall.content[].id 与 toolResult.message.toolCallId 恒在（100% 抽样） | packages/runtime/src/services/usage/usage-session-extractor.ts:210 | B1 |
| protocol usage.getStats 消息对 | `'usage.getStats': Record<string, never>` 请求类型（契约冻结锚） | packages/shared/src/protocol.ts:1547-1548, 3357 | B8, T1 |
| paths.ts 全局目录具名推导 | `join(getDataDir(env), name)` 形态（getUsageLedgerDir 同款） | packages/shared/src/paths.ts:400-427 | B9 |
| WS handler async 并发 | async/await 无互斥（ingestSync 单飞设计依据） | packages/runtime/src/transport/usage-message-handler.ts:27-35 | B12 |
| core FilterState | offProv/isolate/range/metric 四维（分析 filter 对齐基线 + 新增三项） | packages/core/src/domain/usage/usage-aggregate.ts:150-159 | B7, T1 |
| percentileNearestRank 先例 | nearest-rank 不插值，`Math.ceil((p/100)*n)` 取下标 | packages/runtime/src/services/session/gen-stats-store.ts:204-208 | B7 |
| tmp+rename 原子写先例 | persistCache：writeFile tmp + rename（cursors.json 同模式） | packages/runtime/src/services/remote-config/remote-config-fetch.ts:147-154 | B3, B4 |
| pi subagent 会话目录 | `getPiAgentDir()/subagents/*/sessions/*.jsonl`，与主会话 JSONL 同构 | packages/shared/src/paths.ts:430 （getSubagentSessionsDir 落点） | B14 |
| subagent 归属记录 | `subagents/*/subagents 目录下的 records 记录文件`：mainSessionId/parentRunId/origin/engine | packages/subagent-core/src/execution/persistence/manifest-store.ts:19-76 （SubagentManifest 记录类型；records 目录推导 path-encoding.ts:60） | B14 |
| zcode 用量表 | `turn_usage` / `tool_usage`（只读 SQL，字段映射 m/t 记录） | packages/subagent-engine-sdk/src/zcode-db-paths.ts:34 | B15 |

## 未核实风险

1. **三源全接入的预算余量降到 1.6×**（A11 实测 634MB@100×）：zcode 库是第三方增长源（不受本仓控制），达到 800MB 时须启动分级压缩/分层保留预案（已登记在 design 显式不做表的重审触发）。
2. A5 抽样未覆盖 subagent 会话文件（二期实施前补抽 10 文件复验 toolCallId 恒在）。
3. pi 版本迁移原地重写为一次性历史行为（代码推导，低风险）；B5 世代机制保留为防线（A4 双链路证据已降低不确定性）。
4. design.md G9 的 case 落点为「不可机验」（分期范围属设计交付内容），由 root gate 文档核对承接——非运行时风险。
5. 仓内 p50 两口径并存（nearest-rank vs summarizeDistribution 偶数双中位均值）：新分析页统一 nearest-rank，跨页面同指标数值可能不同（已在 design 口径行注记）——呈现差异风险，非正确性风险。

## 接口核实表 → case 覆盖映射

上表「case」列即映射（A3→B5/B6、A4→B5、A5→B1、A8→B12、A2/A6/A9→B9、A10→B2、前提2→B3/B4、前提4→B7、A7→B13、A11→B9、A12→B15、A13→B14、A14→B14）；acceptance.md「覆盖与门禁登记」节与 design.md 目标清单 case 落点列已对账，无缺口。

## 宿主两道亲核（机械比对记录）

1. **抽行比对**：簇1 抽 packages/shared/src/protocol.ts:1547-1548 ——核实者粘贴原文与文件实际内容逐字一致；簇3 抽 nearest-rank 先例（ packages/shared/src/gen-stats.ts:25:25:25 :25）——存在且口径一致。
2. **关键探针复跑**：簇2 A2/A6/A9 rebuild 探针宿主机器复跑——rebuildMs=1200（登记 1239）、retainedDelta=41.1MB（<100MB 上界）、fullResponse=4.75MiB（登记一致）；探针 mkdtemp 自建自删（removed exists=false）。

### 编号对照

| 编号 | 含义 |
|---|---|
| D1 | 扎根阶段的第 1 次任务（需求→目标清单/方案对比/设计草稿） |
| D2 | 扎根阶段的第 2 次任务（论据三分类核实） |
| R1 | 用户需求原文第 1 条（统计维度扩展） |
| R2 | 用户需求原文第 2 条（实时性与性能追问） |
| R3 | 用户需求原文第 3 条（会话删除后统计是否保留） |
| R4 | 用户需求原文第 4 条（保留原始数据 + 100× ≤1GB + 暂不实施） |
| G1–G10 | 目标清单编号 |
| A1–A14 | 论据清单编号（事实核查文档） |
| B1–B16 | 轻量验收 case 编号（探针直跑） |
| T1–T4 | 真机验收 case 编号（dev 实例 + CDP 驱动） |
| C1–C2 | 清除统计的契约 case 编号 |
| F-01…/G2-F…/G3-… | 修剪阶段发现的缺陷编号 |
