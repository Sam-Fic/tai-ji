# API 文档（usage-ledger 交付物自身对外接口）

与 fact-check.md 无冲突：本文写「我们提供什么」，fact-check 写「宿主给我们的东西长什么样、依据在哪」（D2 填写）。

## 命令

WS RPC（runtime transport 层，均无 sessionId 归属——全局聚合统计，沿用 `taste:allow-outbound-without-session-id` 豁免位面，锚 packages/runtime/src/transport/usage-message-handler.ts 的 sendError 位面）：

| 命令 | 请求 | 响应 | 语义 |
|---|---|---|---|
| `usage.getAnalysis` | `UsageAnalysisFilter`（下表） | `UsageAnalysisResult`（下表） | 拉取驱动入账（ingestSync 单飞）后返回聚合分析视图（含 `statsRows` 对比行） |
| `usage.clearLedger` | `{}` | `{ clearedAt: number }` | 删 ledger.jsonl + cursors.json + 内存态重置；已删会话统计永久消失、存活会话下次查询重新回填 |

统计页数据单源 = 账本（上述两 RPC）；会话 JSONL 直扫的 `usage.getStats` 读路径已退役，不再有第二条口径。

**UsageAnalysisFilter**（shared 单源；range / offProv / isolate / project 四维 + 来源筛选 + 思考/工具两项）：

| 字段 | 型 | 语义 |
|---|---|---|
| rangeDays | `7 \| 30 \| 90 \| 0` | 时间窗，0=全部 |
| offProv | `string[]` | 关闭的 provider 集合 |
| isolate | `string \| null` | 单看模型，复合键 `${provider}/${model}`（沿用现 isolate 键语义） |
| project | `string \| null` | 项目过滤（basename） |
| withThinking | `boolean` | 仅含思考事件的调用 |
| withTools | `boolean` | 仅含工具调用的调用 |
| sources | `('main'\|'subagent'\|'workflow'\|'zcode')[]` | 消耗来源筛选，默认全选；四类=主会话 / subagent 会话 / workflow 派发（归入 subagent 会话并按 run 归因）/ zcode 引擎库 |

**UsageAnalysisResult**（原始记录不出 runtime——无事件数组、无 sid）：

| 字段 | 型 | 语义 |
|---|---|---|
| generatedAt / ingestedAt | number | 聚合时点 / 最后入账时点 |
| ingest | `{ files, failedFiles, skippedLines, errors }` | 入账可观测计数（对齐现 failedFiles 语义） |
| groups | 行数组，粒度=day×provider×model×project×src | 标量 metrics（UsageMetrics 同构）+ calls；新增 src 维度供来源筛选与图表分组 |
| perSource | Record，键=src | `{ calls, tokens: {i,o,cr,cw,r}, costUSD }` —— 四类来源各自汇总（主会话/subagent/workflow/zcode） |
| perRun | Record，键=runId，可选 | workflow 派发的按 run 汇总（仅当 sources 含 workflow 时） |
| perModel | Record，键=`${provider}/${model}` | calls、tokens、`thinking: {count, chars:{p50,p95,min,max,avg}}`、`duration:{p50,p95,min,max,avg}`、`tools: {[名]: {count, completed, errors, dur:{p50,p95,max}}}` |
| totals / perProvider / perDay | 聚合视图 | 供图表直用 |
| statsRows | `UsageStatsRow[]` | 统计行，粒度=日×provider×model×来源：`calls` / `durationMs`（m 型 du 累加，缺失按 0）/ `thinkingChars` / `thinkingCount`（`tc>0` 块存在数）/ `toolCalls` / `tools: [{name,count}]`（count desc, name asc）/ token 四维 + costUSD / 行为特征字段 `thinkTurns`（`th>0` 非空思考回复数）+ `thinkingCharsSq`（m 行 `th` 平方和，供跨桶精确合并总体标准差）+ `toolCallTurns`（含工具调用的回复数，`tw===true`）+ `toolErrors`（t 行 `err` 数）+ 配对观测子集四量 `textCalls`/`textChars`/`textThinkChars`/`textTokens`（只统计 `tx !== undefined` 的 m 行，供输出字符/Token 比与思考/正文比，不混入未观测旧行）+ 回复形态四象限 `replyTextOnly`/`replyThinkOnly`/`replyToolOnly`/`replyThinkTool`（互斥且 Σ=calls：按 `th>0` × `tw===true` 落入纯文本/仅思考/仅工具/思考+工具；画像侧只取非 zcode 行计占比）；排序 date/provider/model/src 升序；对比页按任意区间/维度在前端二次聚合（`packages/core/src/domain/usage/stats-compare.ts`），模型使用特征卡按模型聚合行为画像（`packages/core/src/domain/usage/stats-behavior.ts`），不扩 filter 字段 |

分位数口径 = nearest-rank（字段注释写公式）；n=0 → null（不产假 0）。filter 变更 → 重新 RPC。

## 工具

不适用：本交付物无 pi 工具面（runtime RPC only，不注册 registerTool，无 snake_case 工具名诉求）。

## 配置

不适用：v1 无配置项、无启停开关（显式不做表登记）。唯一「位置」由 `getUsageLedgerDir()` 从 getDataDir() 动态推导，不可配、禁硬编码（pre-commit 路径白名单检查口径）。

## 存储

| 项 | 契约 |
|---|---|
| 位置 | `<dataDir>/usage-ledger/`（`getUsageLedgerDir(dataDir?)`， packages/shared/src/paths.ts 新增具名函数；不入 ADR-0141 session 树，实施时同 commit 登记豁免清单） |
| 文件 | `ledger.jsonl`（事件行 append-only，UTF-8，`\n` 分隔，一条记录对应一个事件）+ `cursors.json`（游标，tmp+rename 原子写） |
| 行格式 | v1 schema 见 design.md「账本存储格式」；字段名压缩、omit-absent；行型 `m/t/c/r/u` 五类；SSOT= packages/shared/src/usage-ledger.ts （类型+常量表+字段注释，记录类型字母与五分类判定一一对应） |
| 去重键 | `k = ${fk}:${g}:${lineNo}`；fk=源文件相对路径 16-hex sha256（案B 无 sid 的弱留痕已声明）；g=世代号（源文件重写时 +1） |
| 原子性 | ledger=追加语义（崩溃窗口由记录键 k + 游标可从账本内容重建兜底，无两文件强一致需求）；cursors=tmp+rename |
| 损坏行为 | 撕裂尾（末尾记录无 `\n` 或 parse 失败）→ 丢弃 + 下次追加前截断；cursors 损坏/缺失 → 视空全量回填按 k 去重；源文件重写 → 世代翻新全文件重解；全部恢复通道事件/拉取驱动，无时间判死（ADR-0190 合规） |
| 版本演进 | 行带 `v` 字段；新增维度字段=新版本号增量写，读侧向后兼容窗口声明，无需迁移旧账本 |
| 清除 | `usage.clearLedger` 直接 unlink 两文件 + 内存态重置（无废纸篓，设计已定默认可推翻） |

## 挂点

| 挂点 | 职责边界 | 降级行为 |
|---|---|---|
| 统计页打开（usage.getAnalysis 到达） | ingestSync 单飞互斥 → 增量扫描/回填 → 内存态聚合 → 回包 | 入账局部失败：计数字段留痕照常回包；账本写失败：ingest 中止、错误计数 + hint 回传（fail-visible）；首次建账/重启 rebuild 长耗时：响应前完成，UI 侧呈现进度态（人工验收点） |
| 源会话删除 | 无挂点——不订阅删除事件，下次拉取扫描时发现（ADR-0122 拉取纪律）：剪游标、用量记录保留 | — |
| runtime 重启 | 无常驻恢复任务——首个分析 RPC 触发 rebuild（流式读账本重建内存态） | rebuild 发现撕裂尾按存储契约恢复 |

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
