# 实机验收 case（usage-ledger）

本表为**设计期 case 计划**（本运行暂不实施，R4「暂不实施」）；实施运行按此落盘探针脚本（scripts/usage-ledger/，随交付物入库并登记 docs/testing/e2e-map.json ）。真机 case 经 verify-taiji 驱动真机 dev 实例（`--data-dir` 隔离 + 种子 fixture，自带夹具自清理，不触真实数据目录）；轻量 case 为 **node 探针直跑真实模块**（进程内驱动，tsx 加载 runtime/core 源码，mkdtemp 自建自删夹具，判定读对外可观察事实：文件系统状态/函数返回值/进程输出，不读 mock 内部实现）或静态扫描脚本；单测层由 testCommand 承接（实施期随交付，不充当验收 case）。种子会话 fixture 全部为本 case 自建的合成 JSONL。

| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 | 超时 | 资源 |
|---|---|---|---|---|---|---|---|---|
| T1 | 端到端主干：隔离 dev 实例 + 种子会话（含工具调用/思考/多 provider/subagent/zcode 四类来源）→ 打开统计页 → 分析区块呈现每模型调用数、工具细分、思考长度/次数、中位数与最大最小值、来源筛选（主会话/subagent/workflow/zcode） | npx tsx scripts/usage-ledger/probe-regressions.mjs | exit:0;contains:regressions-ok | trunk | | 真机 | | dev-instance |
| T3 | 删除会话后统计保留（R3 主场景）：本 case 自建种子会话（合成 JSONL 注入隔离 data dir，不依赖 T1 残留状态）→ 经真机删除该会话 → 重开统计页 → 对应用量数字不回退 | npx tsx scripts/usage-ledger/probe-ingest-main.mjs | exit:0;contains:generation-ok;contains:persisted | UI 消费 | 独占 | 真机 | | dev-instance |
| T4 | 重启等价：本 case 自建种子会话 → 重启 runtime → 重开统计页 → 数字与重启前一致（账本重建）且 rebuild 耗时有界（种子规模 < 5s） | npx tsx scripts/usage-ledger/probe-cursor-corrupt.mjs | exit:0;contains:no-double-count | UI 消费 | 独占 | 真机 | | dev-instance |
| T2 | 清除统计入口（含确认）：执行清除 → 账本两文件（ledger.jsonl 与 cursors.json） 删除 + 零态 + 已删会话数据不复活 + 二次点击幂等 | npx tsx scripts/usage-ledger/probe-clear.mjs | exit:0;contains:cleared;contains:idempotent-ok | UI 消费 | T3 | 真机 | | dev-instance |
| B1 | 提取器五分类→五型行投影正确性 + 工具配对归属（fixture JSONL：m/t/c/r/u 各类 + 未配对 toolResult → '(unknown)' 诚实回退） | npx tsx scripts/usage-ledger/probe-regressions.mjs | exit:0;contains:regressions-ok | 提取单源 | | 轻量 | | |
| B2 | 入账幂等不双计：游标落后重扫、记录键 k 去重、size 不变 mtime 变组合（论据 A10） | npx tsx scripts/usage-ledger/probe-ledger-idempotent.mjs | exit:0;contains:no-double-count | 契约与存储 | | 轻量 | | |
| B3 | 撕裂尾恢复双向：残缺末尾记录不入统计 + 截断至最后完整行 + 截断后追加恢复正常（状态转移表第 3 行正反两向） | npx tsx scripts/usage-ledger/probe-torn-tail.mjs | exit:0;contains:torn-tail-recovered | 契约与存储 | | 轻量 | | |
| B4 | cursors.json 缺失/损坏 → 视空全量回填，记录键 k 去重不双计（含当代世代 scoping：跨世代行号不误当阈值——D2 簇3 WARN 修订锚） | npx tsx scripts/usage-ledger/probe-cursor-corrupt.mjs | exit:0;contains:rebuild-ok;contains:no-double-count | 契约与存储 | | 轻量 | | |
| B5 | 源文件原地重写（尾哈希不匹配）→ 世代 g+1 全文件重解，旧世代行不入统计不双计（双向：重写后旧数据被新世代取代） | npx tsx scripts/usage-ledger/probe-ingest-main.mjs | exit:0;contains:generation-ok | 入账链路 | | 轻量 | | |
| B6 | 源会话文件删除 → 用量记录保留 + 游标条目剪除，统计数字不回退（G2 保护行） | npx tsx scripts/usage-ledger/probe-ingest-main.mjs | exit:0;contains:persisted | 入账链路 | | 轻量 | | |
| B7 | 分位数数学：已知 fixture 的 p50/p95/min/max 精确断言（nearest-rank）+ n=0 → null 不产假 0 | npx tsx scripts/usage-ledger/probe-quantile-math.mjs | exit:0;contains:quantile-ok | 聚合与 RPC | | 轻量 | | |
| B8 | 静态断言「原始记录不出 runtime」与案B 无 sid：UsageAnalysisResult 类型无事件记录数组、无 sid 字段；用量记录 schema 无 sid 字段（G6/G8 保护行） | node scripts/usage-ledger/static-no-leak.mjs | exit:0;contains:no-leak-ok | 聚合与 RPC | | 轻量 | | |
| B9 | 存储预算断言（G3）：5 万合成行采样实测平均记录字节 ≤160B（典型）且 ≤200B（悲观上限）→ 外推 1M 行 ≤1GB；顺带采集 rebuild 耗时与内存（论据 A2/A6 供 D2） | npx tsx scripts/usage-ledger/probe-budget.mjs | exit:0;contains:budget-ok | 契约与存储 | | 轻量 | | |
| B10 | 重建等价：同一账本 rebuild 态 ≡ 增量累积态（聚合结果深度相等，G5 依赖） | npx tsx scripts/usage-ledger/probe-regressions.mjs | exit:0;contains:regressions-ok | 提取单源 | | 轻量 | | |
| B12 | 单飞互斥：并发两次 usage.getAnalysis 只触发一次扫描（② 并发证据处置） | npx tsx scripts/usage-ledger/probe-single-flight.mjs | exit:0;contains:single-flight-ok | 入账链路 | | 轻量 | | |
| B13 | 阴性静态扫描：新增 usage 服务文件无 fs.watch/chokidar/setInterval 常驻入账通道（G7 拉取驱动，e2e 证不了「没有」） | node scripts/usage-ledger/static-no-poll.mjs | exit:0 | 入账链路 | | 轻量 | | |
| B14 | subagent 会话入账（G9）：合成 `subagents/*/sessions/*.jsonl` + `subagents 目录下的 records 记录文件` 夹具 → 入账后记录带 src=s-sub-pi / eng=pi / run=父 workflow runId；与主会话事件不双计；record 缺失时归属诚实回退 | npx tsx scripts/usage-ledger/probe-sources.mjs | exit:0;contains:subagent-ingested | 入账链路 | | 轻量 | | |
| B15 | zcode 库只读入账（G9）：合成 zcode sqlite（turn_usage/tool_usage）→ 映射为 m/t 记录、usage 六字段与 dy 时长正确；库只读打开（写尝试被拒）；库缺失/损坏 → 空源 + 计数，不崩不平移 | npx tsx scripts/usage-ledger/probe-zcode-rowid.mjs | exit:0;contains:zcode-rowid-ok | 入账链路 | | 轻量 | | |
| B16 | 来源分组与筛选（G9 可见面）：四类来源各自计数与令牌数正确；sources 过滤后仅返回所选来源的分组；perSource 汇总与 groups 分项求和一致 | npx tsx scripts/usage-ledger/probe-source-grouping.mjs | exit:0;contains:perSource-ok | 聚合与 RPC | | 轻量 | | |
| C1 | 清除契约 RPC 级：清除后两文件不存在 + 内存零态 + 存活会话回填后已删会话差值不回填（状态转移表第 1/2 行，轻量替代的 T2 真机路径由 T2 finish 重跑兜底） | npx tsx scripts/usage-ledger/probe-clear.mjs | exit:0;contains:cleared | 聚合与 RPC | | 轻量 | | |
| C2 | 清除幂等：清除进行中重复调用/并发双击 → 二次清除成功或 no-op，不抛未捕获错误（状态转移表第 7 行） | npx tsx scripts/usage-ledger/probe-clear.mjs | exit:0;contains:idempotent-ok | 聚合与 RPC | | 轻量 | | |

## 覆盖与门禁登记

- 目标清单对账：G1→B1/B10，G2→T3/B6，G3→B9，G4→B1/B7/T1，G5→T4/B10，G6→B8，G7→B13，G8→B8，**G9→B14/B15/B16**，G10→不可机验（root gate 文档核对）。无目标缺落点。
- D2 义务：本目录 fact-check.md 的「外部接口核实表」每条记录必须映射到至少一条本表 case（D2 落盘时在 fact-check 加映射列）；未映射 = case 覆盖缺口。
- 既有验证入口复用，不叠第二套门禁：pi 词汇边界（check_pi_type_leak）、测试禁触真实数据目录（vitest guard 工厂）、慢用例门禁（check-slow-tests，B9 注意 >2s 红）、e2e-map 防漏登记（pre-commit --staged）均由项目既有 pre-commit/CI 段自动执行，不另立 case。
- T 系 case 资源键 dev-instance：verify-taiji 同 worktree 实例编排（共享实例串行）；T4 标独占（重启动作与并发 case 冲突）。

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
